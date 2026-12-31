// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { ExecutionOutputNames } from "./execution_output_names.ts";
import type { CallerAccess } from "../vaults/run_scope_ports.ts";
import {
  type AsCaller,
  type AsCallerOptions,
  currentCallerAccessPort,
  currentConfinement,
  runConfined,
} from "./caller_access.ts";
import { confineContext } from "./confined_context.ts";
import { runWithVaultAccess } from "../vaults/run_vault_access.ts";
import { errorPaths, UserError, userErrorCode } from "../errors.ts";
import type { Logger } from "@logtape/logtape";
import type {
  ExecutionRequest,
  ExecutionResult,
} from "./execution_envelope.ts";
import type { Definition } from "../definitions/definition.ts";
import {
  isOutputBackpressure,
  type MethodExecutionEvent,
  PENDING_OUTPUT_BACKPRESSURE,
} from "./method_events.ts";
import type {
  DataWriter,
  MethodContext,
  MethodDefinition,
  MethodResult,
  ModelDefinition,
  ResourceWriteOverrides,
  RunModelOptions,
  RunModelResult,
  WorkflowGateApproveOptions,
  WorkflowGateRejectOptions,
} from "./model.ts";
import type { WorkflowGateService } from "./workflow_gate_service.ts";
import type { SecretRedactor } from "../secrets/mod.ts";
import {
  carryContentRefStamp,
  createFileWriterFactory,
  createResourceDeleter,
  createResourceIterator,
  createResourcePathReader,
  createResourceReader,
  createResourceWriter,
  repoResourceSizePolicy,
  stampedTagWarningsOnce,
} from "./data_writer.ts";
import { DataAccessService } from "../data/data_access_service.ts";
import type { DataQueryService } from "../data/data_query_service.ts";
import type { DataRecord } from "../data/data_record.ts";
import { logSpecCollisionWarning } from "../data/spec_collision.ts";
import {
  type FindResourceQuery,
  findResources,
} from "../data/resource_lookup.ts";
import {
  type InFlightDataWrites,
  processDataWrites,
} from "../data/in_flight_data_writes.ts";
import { withConsoleGuard } from "./console_guard.ts";
import { carryLongTextStreaming } from "./long_text_source.ts";
import { runMethodCode } from "./method_scope.ts";
import { processTraceEnv } from "./process_trace_env.ts";
import {
  RESOURCE_ATTRIBUTE_CAP_BYTES,
  ResourceAttributeBudget,
} from "./resource_attribute_budget.ts";

/**
 * without props a single-brace span is left as written so plain output such as
 * JSON displays verbatim; a template with no opening brace is not parsed, so }}
 * stays doubled
 */
function renderMessageTemplate(
  tpl: string,
  props: Record<string, unknown> | undefined,
): string {
  if (!tpl.includes("{")) return tpl;
  return tpl.replace(
    /\{\{|\}\}|\{(\w+)\}/g,
    (match, key: string | undefined) => {
      if (match === "{{") return "{";
      if (match === "}}") return "}";
      return props ? String(props[key!] ?? "") : match;
    },
  );
}

// a service without queryPage (a stand-in that only queries) reads without the check
async function queryDataWarningOfSpecCollisions(
  dataQueryService: DataQueryService,
  logger: Logger,
  predicate: string,
  select: string | undefined,
): Promise<DataRecord[] | unknown[]> {
  if (typeof dataQueryService.queryPage !== "function") {
    return await dataQueryService.query(predicate, { select });
  }
  const page = await dataQueryService.queryPage(predicate, { select });
  logSpecCollisionWarning(logger, page.specCollisions ?? []);
  return page.results;
}

// the line is masked before it becomes an event, so every renderer and the
// serve stream receive it scrubbed; the run file sink masks the record itself
export function wrapLoggerWithOutput(
  logger: Logger,
  onEvent: ((event: MethodExecutionEvent) => void) | undefined,
  redactor?: SecretRedactor,
): Logger {
  if (!onEvent) return logger;
  let pending: Promise<void> | undefined;
  return new Proxy(logger, {
    get(target, prop, receiver) {
      if (prop === PENDING_OUTPUT_BACKPRESSURE) return () => pending;
      if (
        prop === "info" || prop === "warn" || prop === "warning" ||
        prop === "error"
      ) {
        return (...args: unknown[]) => {
          const original = Reflect.get(target, prop, receiver) as (
            ...a: unknown[]
          ) => void;
          original.call(target, ...args);
          const masked = redactor?.hasSensitiveJson
            ? args.map((value, index) =>
              index === 0 && Array.isArray(value)
                ? value
                : redactor.maskLogValue(value)
            )
            : args;
          const tpl = masked[0];
          let line: string;
          if (typeof tpl === "string") {
            line = renderMessageTemplate(
              tpl,
              masked[1] as Record<string, unknown> | undefined,
            );
          } else if (Array.isArray(tpl)) {
            const values = masked.slice(1);
            line = (tpl as string[]).reduce(
              (acc, str, i) =>
                acc + str + (i < values.length ? String(values[i]) : ""),
              "",
            );
          } else {
            line = String(tpl);
          }
          const delivered: unknown = onEvent({
            type: "output",
            line: redactor?.redactLog(line) ?? line,
            stream: prop === "warn" || prop === "warning" || prop === "error"
              ? "stderr"
              : "stdout",
            level: prop === "info"
              ? "info"
              : prop === "error"
              ? "error"
              : "warning",
          });
          // a settled one costs a producer only a microtask, so it is never cleared
          if (isOutputBackpressure(delivered)) pending = delivered;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * lets InProcessExecutor delegate validation and execution without a circular
 * dependency on the full service
 */
export interface MethodExecutor {
  execute(
    definition: Definition,
    method: MethodDefinition,
    context: MethodContext,
  ): Promise<MethodResult>;
}

/** each call that persists a version counts as a started write */
function trackedDataWriter(
  writer: DataWriter,
  dataWrites: InFlightDataWrites,
): DataWriter {
  return carryContentRefStamp(writer, {
    get dataId() {
      return writer.dataId;
    },
    get name() {
      return writer.name;
    },
    writeAll: (content) => dataWrites.track(writer.writeAll(content)),
    writeText: (text) => dataWrites.track(writer.writeText(text)),
    writeLine: (line) => writer.writeLine(line),
    writeStream: (stream, options) =>
      dataWrites.track(writer.writeStream(stream, options)),
    getFilePath: () => writer.getFilePath(),
    finalize: () => dataWrites.track(writer.finalize()),
  });
}

type NestedRunner = (
  options: RunModelOptions,
  signal?: AbortSignal,
) => Promise<RunModelResult>;

interface HeldAccess {
  readonly open: Set<CallerAccess>;
  ended: boolean;
}

/**
 * runs every step without remote placement from live in-process objects given
 * at construction, ignoring the serialized parts of ExecutionRequest
 */
export class InProcessExecutor {
  contextWithWriters?: MethodContext;

  constructor(
    private readonly executor: MethodExecutor,
    private readonly definition: Definition,
    private readonly method: MethodDefinition,
    private readonly modelDef: ModelDefinition,
    private readonly context: MethodContext,
    private readonly methodName: string,
    private readonly modelInvocationService?: {
      invoke: (
        options: Parameters<NonNullable<MethodContext["runModel"]>>[0],
        callerContext: MethodContext,
      ) => ReturnType<NonNullable<MethodContext["runModel"]>>;
    },
    private readonly workflowGateService?: WorkflowGateService,
    private readonly resourceAttributeCapBytes = RESOURCE_ATTRIBUTE_CAP_BYTES,
  ) {}

  async #asCaller(
    options: AsCallerOptions,
    held: HeldAccess,
    runNested: NestedRunner | undefined,
  ): Promise<AsCaller> {
    const port = currentCallerAccessPort();
    if (port === undefined) {
      throw new UserError(
        "context.asCaller is not available in this run: nothing here says who started it, as on a serve with no authentication or a worker",
        "caller_access_unavailable",
      );
    }
    const closed = new AbortController();
    const signal = AbortSignal.any([
      this.context.signal,
      closed.signal,
      ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    const access = await port.open({
      behavior: {
        name: this.definition.name,
        version: this.definition.version,
      },
      ceiling: options.ceiling,
      signal,
    });
    // the method may have ended while this opened
    if (held.ended) {
      access.close();
      throw new UserError(
        `context.asCaller was still opening when ${this.methodName} ended`,
        "caller_access_unavailable",
      );
    }
    held.open.add(access);
    return {
      request: (type, payload = {}) => access.request(type, payload),
      tools: () => access.tools(),
      callTool: (name, args) => access.callTool(name, args),
      runModel: async (target) => {
        if (
          runNested === undefined || !("definition" in target) ||
          // a target with both runs by type, which can create a behavior
          "modelType" in target
        ) {
          return {
            ok: false,
            error: {
              message:
                "asCaller.runModel needs an existing behavior: pass { definition, method }",
            },
          };
        }
        if (signal.aborted) {
          return { ok: false, error: { message: "This run was stopped" } };
        }
        const result = await runConfined(
          access,
          () =>
            runWithVaultAccess(
              access.runScope,
              () => runNested(target, signal),
            ),
        );
        access.ran(target, result.ok);
        return result;
      },
      close: () => {
        held.open.delete(access);
        access.close();
        closed.abort(new UserError("context.asCaller was closed"));
      },
    };
  }

  async execute(
    request: ExecutionRequest,
  ): Promise<ExecutionResult> {
    const start = performance.now();
    const logs: string[] = [];
    const resources = this.modelDef.resources ?? {};
    const files = this.modelDef.files ?? {};

    const deferred = this.method.rollbackOnFailure === true;
    const outputNames = new ExecutionOutputNames();
    const writerEvents = stampedTagWarningsOnce(this.context.onEvent);

    const {
      writeResource,
      getHandles: getResourceHandles,
      getDeferredReceipts: getResourceReceipts,
    } = createResourceWriter(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
      resources,
      this.context.tagOverrides,
      this.context.dataOutputOverrides,
      this.definition.tags,
      this.context.runtimeTags,
      this.definition.name,
      this.context.vaultService,
      this.methodName,
      writerEvents,
      this.context.redactor,
      deferred,
      Deno.build.os,
      outputNames,
      new ResourceAttributeBudget(this.resourceAttributeCapBytes),
      repoResourceSizePolicy(this.context.dataRepository),
      undefined,
      this.context._onVaultValueStored ?? writerEvents,
    );

    const {
      createFileWriter,
      getHandles: getFileHandles,
      getDeferredReceipts: getFileReceipts,
      getAllDeferredReceipts: getAllFileReceipts,
      getUnfinalizedReceipts: getUnfinalizedFileReceipts,
      maskUnfinished,
    } = createFileWriterFactory(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
      files,
      this.context.tagOverrides,
      this.context.dataOutputOverrides,
      { onEvent: writerEvents },
      this.definition.tags,
      this.context.runtimeTags,
      this.definition.name,
      deferred,
      Deno.build.os,
      outputNames,
      { redactor: () => this.context.redactor },
    );

    const readResource = createResourceReader(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
      this.context.vaultService,
      this.context.redactor,
      this.modelDef.resources,
    );

    const readResourcePaths = createResourcePathReader(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
      this.context.vaultService,
      this.context.redactor,
      this.modelDef.resources,
    );

    const iterateResource = createResourceIterator(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
      this.context.vaultService,
      this.context.redactor,
      this.modelDef.resources,
    );

    const deleteResource = createResourceDeleter(
      this.context.dataRepository,
      this.context.modelType,
      this.context.modelId,
    );

    const dataAccessService = new DataAccessService(
      this.context.definitionRepository,
      this.context.dataRepository,
      this.context.vaultService,
      this.context.redactor,
      this.context.dataQueryService,
    );
    const readModelData = (modelName: string, specName?: string) =>
      dataAccessService.readModelData(modelName, specName, {
        modelType: this.context.modelType,
        modelId: this.context.modelId,
        modelName: this.definition.name,
      });

    const methodLogger = wrapLoggerWithOutput(
      this.context.logger,
      this.context.onEvent,
      this.context.redactor,
    );

    // a context that already carries these, as a remote worker's does, keeps its own
    const dataQueryService = this.context.dataQueryService;
    const queryData = this.context.queryData ??
      (dataQueryService
        ? (predicate: string, select?: string) =>
          queryDataWarningOfSpecCollisions(
            dataQueryService,
            methodLogger,
            predicate,
            select,
          )
        : undefined);
    const findResource = this.context.findResource ??
      (dataQueryService
        ? (query: FindResourceQuery) =>
          findResources(query, {
            query: (predicate) =>
              dataQueryService.query(predicate, {
                loadAttributes: true,
              }) as Promise<DataRecord[]>,
            callerModelType: this.context.modelType,
            callerResources: this.modelDef.resources,
          })
        : undefined);

    const dataWrites = this.context.inFlightDataWrites ?? processDataWrites;

    this.contextWithWriters = {
      ...this.context,
      methodName: this.methodName,
      traceHeaders: request.traceHeaders,
      logger: methodLogger,
      writeResource: carryLongTextStreaming(
        writeResource,
        (
          specName: string,
          name: string,
          data: Record<string, unknown>,
          overrides?: ResourceWriteOverrides,
        ) => dataWrites.track(writeResource(specName, name, data, overrides)),
      ),
      readResource,
      readResourcePaths,
      iterateResource,
      deleteResource,
      readModelData,
      queryData,
      findResource,
      createFileWriter: (specName, name, overrides) =>
        trackedDataWriter(
          createFileWriter(specName, name, overrides),
          dataWrites,
        ),
    };

    const nestedRuns = new Set<Promise<unknown>>();
    let callerEnded = false;
    let runNested: NestedRunner | undefined;
    if (this.modelInvocationService?.invoke) {
      const svc = this.modelInvocationService;
      const callerCtx = this.contextWithWriters;
      runNested = (options, signal) => {
        if (callerEnded) {
          return Promise.resolve({
            ok: false,
            error: {
              message:
                `runModel was called after ${this.definition.name} ${this.methodName} ended; start nested runs before the method returns`,
            },
          });
        }
        const nested = svc.invoke(
          options,
          signal === undefined ? callerCtx : { ...callerCtx, signal },
        );
        const settled = () => void nestedRuns.delete(nested);
        nestedRuns.add(nested);
        nested.then(settled, settled);
        return nested;
      };
      const run = runNested;
      this.contextWithWriters.runModel = (options) => run(options);
    }

    if (this.workflowGateService) {
      const gateSvc = this.workflowGateService;
      const callerInfo = {
        definitionName: this.definition.name,
        methodName: this.methodName,
      };
      const { signal, logger } = this.context;
      this.contextWithWriters.approveWorkflowGate = (
        options: WorkflowGateApproveOptions,
      ) => gateSvc.approve(options, callerInfo, signal, logger);
      this.contextWithWriters.rejectWorkflowGate = (
        options: WorkflowGateRejectOptions,
      ) => gateSvc.reject(options, callerInfo, signal, logger);
    }

    const confinedBy = currentConfinement();
    const held: HeldAccess = { open: new Set(), ended: false };
    if (confinedBy !== undefined) {
      this.contextWithWriters = confineContext(
        this.contextWithWriters,
        confinedBy,
      );
    } else {
      this.contextWithWriters.asCaller = (options) =>
        this.#asCaller(options, held, runNested);
    }

    try {
      const result = await processTraceEnv.run(
        request.traceHeaders,
        () =>
          withConsoleGuard(
            async () => {
              try {
                return await runMethodCode(() =>
                  this.executor.execute(
                    this.definition,
                    this.method,
                    this.contextWithWriters!,
                  )
                );
              } finally {
                // a runModel call the method did not await still ends inside its caller
                while (nestedRuns.size > 0) {
                  await Promise.allSettled(nestedRuns);
                }
                callerEnded = true;
                held.ended = true;
                for (const access of held.open) access.close();
              }
            },
            logs,
          ),
      );

      const durationMs = performance.now() - start;

      await maskUnfinished();
      if (deferred) {
        const receipts = [
          ...getResourceReceipts(),
          ...getFileReceipts(),
        ];
        await this.context.dataRepository.advanceLatestMarkers(receipts);
      }

      const writerHandles = [
        ...getResourceHandles(),
        ...getFileHandles(),
      ];
      const handles = result.dataHandles?.length
        ? result.dataHandles
        : writerHandles;
      const outputs = handles.map((handle) => ({
        kind: "persisted" as const,
        handle,
      }));

      return {
        status: "success",
        outputs,
        logs,
        durationMs,
      };
    } catch (error) {
      const durationMs = performance.now() - start;
      // never put in place of the method's own error
      const maskLeftOver = async () => {
        try {
          await maskUnfinished();
        } catch (maskingError) {
          this.context.logger
            .warn`Masking the unfinished files of a failed method failed: ${maskingError}`;
        }
      };

      if (deferred) {
        const receipts = [
          ...getResourceReceipts(),
          ...await getAllFileReceipts(),
        ];
        await this.context.dataRepository.rollbackVersions(receipts);
        await maskLeftOver();

        return {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
          errorPaths: errorPaths(error),
          errorCode: userErrorCode(error),
          outputs: [],
          logs,
          durationMs,
        };
      }

      // a file writer handed a path but never finalised leaves a version no
      // commit or write claims, so roll it back; a rollback error is logged,
      // never put in place of the method's
      const unfinalized = getUnfinalizedFileReceipts();
      if (unfinalized.length > 0) {
        try {
          await this.context.dataRepository.rollbackVersions(unfinalized);
        } catch (rollbackError) {
          this.context.logger
            .warn`Rolling back the unfinalised file writes of a failed method failed: ${rollbackError}`;
        }
      }
      await maskLeftOver();

      // collect handles for data already written before the throw, so a method
      // that writes then throws stays visible to workflow queries
      const writerHandles = [
        ...getResourceHandles(),
        ...getFileHandles(),
      ];
      const outputs = writerHandles.map((handle) => ({
        kind: "persisted" as const,
        handle,
      }));

      return {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        errorPaths: errorPaths(error),
        errorCode: userErrorCode(error),
        outputs,
        logs,
        durationMs,
      };
    }
  }
}
