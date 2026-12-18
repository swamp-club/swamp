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

import type { Logger } from "@logtape/logtape";
import { Definition } from "../domain/definitions/definition.ts";
import { InFlightDataWrites } from "../domain/data/in_flight_data_writes.ts";
import type { DefinitionRepository } from "../domain/definitions/repositories.ts";
import {
  InProcessExecutor,
  type MethodExecutor,
} from "../domain/models/in_process_executor.ts";
import { buildMethodContext } from "../domain/models/method_context.ts";
import { DefaultMethodExecutionService } from "../domain/models/method_execution_service.ts";
import type { ModelDefinition } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { VaultService } from "../domain/vaults/vault_service.ts";
import { createExtensionCelEnvironment } from "../infrastructure/cel/cel_evaluator.ts";
import { createEphemeralStore } from "../infrastructure/persistence/ephemeral_store.ts";

export const NODE_LOCAL_RUN_TIMEOUT_MS = 5 * 60_000;
/** the in-memory budget of one run's resource writes */
export const NODE_LOCAL_RUN_MAX_BYTES = 64 * 1024 * 1024;

export class NodeLocalRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NodeLocalRunError";
  }
}

export interface NodeLocalMethodRunOptions {
  readonly modelType: string;
  readonly method: string;
  /** names the synthetic definition the method sees */
  readonly definitionName: string;
  readonly repoDir: string;
  readonly instanceId: string;
  readonly lookupModel: (
    type: ModelType,
  ) => Promise<ModelDefinition | undefined>;
  readonly logger: Logger;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** given the method's own run, which can outlive the timeout when it ignores its signal */
  readonly onRunStarted?: (run: Promise<unknown>) => void;
}

export interface NodeLocalResource {
  readonly specName: string;
  readonly name: string;
  /** the written content, parsed */
  readonly content: unknown;
}

/** what the method wrote, in write order */
export interface NodeLocalRunResult {
  readonly resources: readonly NodeLocalResource[];
}

function refusal(what: string): NodeLocalRunError {
  return new NodeLocalRunError(
    `${what} is not available in a node-local run, which keeps only its resource writes, in memory`,
  );
}

function refusingProxy<T>(what: string): T {
  return new Proxy({}, {
    get: (_target, prop) =>
      prop === "then" ? undefined : () => {
        throw refusal(`${what}.${String(prop)}`);
      },
  }) as T;
}

/**
 * runs one method of a model type in this process, against an in-memory data
 * repository it drops afterwards: no definition, run record, log file, datastore
 * commit or vault write, and never the scheduler, the leader or a worker
 */
export async function runMethodOnThisNode(
  options: NodeLocalMethodRunOptions,
): Promise<NodeLocalRunResult> {
  options.signal?.throwIfAborted();
  const modelType = ModelType.create(options.modelType);
  const modelDef = await options.lookupModel(modelType);
  if (modelDef === undefined) {
    throw new NodeLocalRunError(
      `No installed extension provides type ${modelType.normalized}`,
    );
  }
  const method = modelDef.methods[options.method];
  if (method === undefined) {
    throw new NodeLocalRunError(
      `Type ${modelType.normalized} has no method ${options.method}`,
    );
  }
  const definition = Definition.create({
    name: options.definitionName,
    type: modelType.normalized,
    typeVersion: modelDef.version,
  });

  const timeoutMs = options.timeoutMs ?? NODE_LOCAL_RUN_TIMEOUT_MS;
  const abort = new AbortController();
  const signals = options.signal === undefined
    ? [abort.signal]
    : [abort.signal, options.signal];
  const signal = AbortSignal.any(signals);
  const store = createEphemeralStore(undefined, {
    maxBytes: options.maxBytes ?? NODE_LOCAL_RUN_MAX_BYTES,
  });

  const context = buildMethodContext({
    dataRepository: store.repo,
    definitionRepository: refusingProxy<DefinitionRepository>(
      "definitionRepository",
    ),
    vaultService: refusingProxy<VaultService>("vaultService"),
    createCelEnvironment: createExtensionCelEnvironment,
  }, {
    signal,
    repoDir: options.repoDir,
    modelType,
    modelId: definition.id,
    globalArgs: {},
    definition: {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      tags: {},
    },
    methodName: options.method,
    logger: options.logger,
    inFlightDataWrites: new InFlightDataWrites(),
    serve: { instanceId: options.instanceId },
    extensionFilesRoot: modelDef.extensionFilesRoot,
  });

  const inner = new DefaultMethodExecutionService();
  const refusing: MethodExecutor = {
    execute: (def, m, ctx) =>
      inner.execute(def, m, {
        ...ctx,
        createFileWriter: () => {
          throw refusal("context.createFileWriter()");
        },
        runModel: () =>
          Promise.resolve({
            ok: false as const,
            error: { message: refusal("context.runModel()").message },
          }),
        approveWorkflowGate: () =>
          Promise.resolve({
            ok: false as const,
            error: {
              message: refusal("context.approveWorkflowGate()").message,
            },
          }),
        rejectWorkflowGate: () =>
          Promise.resolve({
            ok: false as const,
            error: {
              message: refusal("context.rejectWorkflowGate()").message,
            },
          }),
      }),
  };

  const executor = new InProcessExecutor(
    refusing,
    definition,
    method,
    modelDef,
    context,
    options.method,
  );

  const run = (async (): Promise<NodeLocalRunResult> => {
    const result = await executor.execute({
      protocolVersion: 1,
      modelType: modelType.normalized,
      modelId: definition.id,
      methodName: options.method,
      globalArgs: {},
      methodArgs: {},
      definitionMeta: context.definition,
    });
    if (result.status === "error") {
      throw new NodeLocalRunError(result.error ?? "the method failed");
    }
    const resources: NodeLocalResource[] = [];
    for (const output of result.outputs) {
      if (output.kind !== "persisted" || output.handle.kind !== "resource") {
        continue;
      }
      const bytes = await store.repo.getContent(
        modelType,
        definition.id,
        output.handle.name,
        output.handle.version,
      );
      if (bytes === null) continue;
      resources.push({
        specName: output.handle.specName,
        name: output.handle.name,
        content: JSON.parse(new TextDecoder().decode(bytes)),
      });
    }
    return { resources };
  })();
  options.onRunStarted?.(run);
  // a method that ignores its signal runs on past the timeout; its store goes when it ends
  run.then(() => store.dispose(), () => store.dispose())
    .catch((error) => {
      options.logger.warn(
        "A node-local run's store was not released: {error}",
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
    });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cutOff = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(
        new NodeLocalRunError(
          `${modelType.normalized} ${options.method} did not finish within ${timeoutMs} ms`,
        ),
      );
    }, timeoutMs);
    onAbort = () => reject(new NodeLocalRunError("the run was stopped"));
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([run, cutOff]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) {
      options.signal?.removeEventListener("abort", onAbort);
    }
    abort.abort();
    cutOff.catch(() => {});
  }
}
