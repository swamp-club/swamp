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

/**
 * byte-heavy routes only, bearer-authenticated with the worker's session
 * credential and authorized against its active dispatch; persistence uses the
 * same data writers as a local run
 */

import type { z } from "zod";
function validRequestId(value: string | null): boolean {
  return value !== null &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value,
    );
}
import {
  dispatchTraceCarrier,
  observeExecutionWork,
} from "../domain/remote/observability.ts";
import { isAbsolute, join, normalize, resolve } from "@std/path";
import { grantCreator } from "../domain/models/access/grant_model.ts";
import { isGrantModelType } from "../domain/models/control_plane_types.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { ExecutionOutputNames } from "../domain/models/execution_output_names.ts";
import {
  type DataHandle,
  type DataWriter,
  FileWriterOverridesSchema,
  ResourceWriteOverridesSchema,
} from "../domain/models/model.ts";
import type { WrittenVersion } from "../domain/datastore/datastore_sync_service.ts";
import {
  createFileWriterFactory,
  createResourceWriter,
  referencedChecksum,
  repoResourceSizePolicy,
  STAMP_CONTENT_REF,
  stampsContentRef,
} from "../domain/models/data_writer.ts";
import { FileMaskingError } from "../domain/models/stored_file_masking.ts";
import type { MethodExecutionEvent } from "../domain/models/method_events.ts";
import {
  ContentRefError,
  isContentRef,
  logicalSizeOf,
  parseContentRef,
  type ResolvedLog,
  serializeContentRef,
} from "../domain/data/log_content_ref.ts";
import { CONTENT_REF_STAMPED } from "../domain/remote/protocol.ts";
import { SHELL_MODEL_TYPE } from "../domain/models/command/shell/shell_model.ts";
import {
  describeByteCount,
  ResourceSizePolicy,
} from "../domain/data/resource_size_policy.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import { VaultService } from "../domain/vaults/vault_service.ts";
import { runWithVaultAccess } from "../domain/vaults/run_vault_access.ts";
import type { ActiveDispatch, DispatchRegistry } from "./dispatch_registry.ts";
import { isHiddenFromWorker } from "./worker_control_plane_visibility.ts";
import { type BundleRegistry, hashAssetBytes } from "./bundle_registry.ts";
import { parseUntrusted } from "../domain/untrusted_parse.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  extractTraceContext,
  runWithParentTrace,
  withSpan,
} from "../infrastructure/tracing/mod.ts";
import type { UnifiedDataRepository } from "../domain/data/repositories.ts";
import { resolveIfReferenced } from "../domain/data/resolved_content.ts";
import {
  DispatchSecretLoads,
  type DispatchSecretLoadsAudit,
  isDispatchSecretsRoute,
} from "./dispatch_secret_loads.ts";
import {
  MAX_WORKER_READ_BODY_BYTES,
  type QueryDataParams,
  QueryDataParamsSchema,
  type ReadOutputParams,
  ReadOutputParamsSchema,
  SOURCE_CONFIG_PATH,
  WORKER_OUTPUTS_PATH,
  WORKER_QUERY_PATH,
  WRITE_OPEN_FROM_HEADER,
  WRITE_SEQ_HEADER,
} from "../domain/remote/protocol.ts";
import {
  DispatchWrites,
  WriteOutcomeUnknownError,
  type WriteReply,
} from "./dispatch_writes.ts";
import { readBodyWithLimit } from "./webhook.ts";
import { sanitizeRpcError } from "./capability_service.ts";
import type { SourceRun, SourceRuns } from "./source_runs.ts";

const logger = getSwampLogger(["serve", "data-plane"]);

export interface DataPlaneOptions {
  repoDir: string;
  repoContext: RepositoryContext;
  sessions: {
    verify(
      credential: string,
    ): { workerId: string; dispatchId?: string } | null;
  };
  dispatches: DispatchRegistry;
  bundles: BundleRegistry;
  /** absent, no source credential opens anything */
  sourceRuns?: Pick<SourceRuns, "forCredential">;
  onFirstWrite?: (dispatch: ActiveDispatch) => Promise<void>;
  createVaultService?: () => Promise<VaultService>;
  /**
   * the capability verbs whose replies are too large for a control frame;
   * the routes call these so both transports apply one visibility rule
   */
  workerReads: WorkerReads;
}

export interface WorkerReads {
  streamQueryData(
    workerName: string,
    params: QueryDataParams & { dispatchId?: string },
  ): AsyncIterable<unknown[]>;
  streamOutputList(
    workerName: string,
    params: ReadOutputParams & { dispatchId?: string },
  ): AsyncIterable<unknown[]>;
}

const UNKNOWN_SOURCE_IP = "unknown";

interface WriterSession {
  writer: DataWriter;
  workerName: string;
  dispatchId: string;
  warnings: WriteWarnings;
  maskUnfinished: () => Promise<void>;
}

/** the worker raises these itself: a served writer has no run to report to */
class WriteWarnings {
  readonly #specChanges: string[] = [];
  readonly #vaultValues: string[] = [];
  readonly onEvent = (event: MethodExecutionEvent): void => {
    if (event.type === "data_spec_change_warning") {
      this.#specChanges.push(event.message);
    } else if (event.type === "vault_value_stored_warning") {
      this.#vaultValues.push(event.message);
    }
  };
  /** the warnings no reply has carried yet */
  takeVaultValues(): string[] {
    return this.#vaultValues.splice(0);
  }
  reply(body: Record<string, unknown>): Record<string, unknown> {
    const vaultValueWarnings = this.takeVaultValues();
    return {
      ...body,
      ...(this.#specChanges.length > 0
        ? { specChangeWarnings: [...this.#specChanges] }
        : {}),
      ...(vaultValueWarnings.length > 0 ? { vaultValueWarnings } : {}),
    };
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// the write body wraps the resource with its spec, name and overrides, so it
// runs a little past the resource's own serialized length
const RESOURCE_BODY_ENVELOPE_BYTES = 64 * 1024;

function contentRefStatus(error: ContentRefError): number {
  switch (error.reason) {
    case "missing":
      return 404;
    case "cross-model":
    case "sensitive":
      return 403;
    default:
      return 409;
  }
}

function bearerOf(req: Request): string | null {
  const header = req.headers.get("authorization");
  return header !== null && header.startsWith("Bearer ")
    ? header.slice("Bearer ".length)
    : null;
}

function errorResponse(status: number, message: string): Response {
  return json({ error: message }, status);
}

async function replyOf(response: Response): Promise<WriteReply> {
  return {
    status: response.status,
    body: response.body === null ? null : await response.text(),
  };
}

function responseOf(reply: WriteReply): Response {
  return new Response(reply.body, {
    status: reply.status,
    headers: reply.body === null ? {} : { "content-type": "application/json" },
  });
}

/** undefined for a worker that numbers none of its writes */
function writeNumberOf(
  req: Request,
): { seq: number; openFrom: number } | undefined {
  const seq = req.headers.get(WRITE_SEQ_HEADER);
  const openFrom = req.headers.get(WRITE_OPEN_FROM_HEADER);
  if (seq === null && openFrom === null) return undefined;
  const read = (value: string | null) => {
    const number = value !== null && /^[1-9][0-9]{0,15}$/.test(value)
      ? Number(value)
      : NaN;
    if (!Number.isSafeInteger(number)) {
      throw new DataPlaneError(400, "Invalid write number");
    }
    return number;
  };
  return { seq: read(seq), openFrom: read(openFrom) };
}

/**
 * pulls the next page only once the current one is sent, so one page is held;
 * a failure after the first byte closes the body without its trailer, which
 * the worker reads as a cut-off reply
 */
function pagedNdjsonResponse(
  pages: AsyncIterator<unknown[]>,
  first: IteratorResult<unknown[]>,
  onFailure: (error: unknown) => void,
): Response {
  const encoder = new TextEncoder();
  let current = first;
  let index = 0;
  let count = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!current.done && index >= current.value.length) {
          // drop the sent page before awaiting, so only one page is held
          current = { done: false, value: [] };
          index = 0;
          current = await pages.next();
        }
      } catch (error) {
        onFailure(error);
        await pages.return?.().catch(() => undefined);
        controller.close();
        return;
      }
      if (current.done) {
        controller.enqueue(encoder.encode(JSON.stringify({ count }) + "\n"));
        controller.close();
        return;
      }
      controller.enqueue(
        encoder.encode(
          JSON.stringify({ item: current.value[index++] }) + "\n",
        ),
      );
      count++;
    },
    async cancel() {
      await pages.return?.();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

function isOutputListRead(params: ReadOutputParams): boolean {
  return params.outputId === undefined && params.methodName === undefined &&
    params.latestOnly !== true;
}

function parseOverrides<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): { ok: true; value: T | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = parseUntrusted(schema, raw);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  const issue = parsed.error.issues[0];
  const field = ["overrides", ...issue.path.map(String)].join(".");
  return { ok: false, error: `Invalid ${field}: ${issue.message}` };
}

/**
 * how long a failed dispatch waits for its running write requests before
 * reporting finalized versions; the step holds its model lock meanwhile
 */
export const DISPATCH_WRITES_SETTLE_TIMEOUT_MS = 10_000;

class DataPlaneError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "DataPlaneError";
    this.status = status;
  }
}

function handleToJson(handle: DataHandle): Record<string, unknown> {
  return {
    dataId: handle.dataId,
    name: handle.name,
    specName: handle.specName,
    kind: handle.kind,
    version: handle.version,
    size: handle.size,
    ...(handle.sha256 !== undefined ? { sha256: handle.sha256 } : {}),
    tags: handle.tags,
  };
}

/**
 * a follower passes these requests on to the leader: a worker's session
 * credentials live only in the leader's memory
 */
export function isDataPlaneRequest(req: Request): boolean {
  const root = new URL(req.url).pathname.split("/").find((s) => s.length > 0);
  return root === "data" || root === "bundle";
}

export class DataPlane {
  readonly #options: DataPlaneOptions;
  readonly #writers = new Map<string, WriterSession>();
  readonly #dispatchesWithWrites = new Set<string>();
  /**
   * versions each dispatch's writes finalized, so a failed dispatch can still
   * hand them to its lock's push
   */
  readonly #writtenByDispatch = new Map<string, WrittenVersion[]>();
  /** shared by a dispatch's writers */
  readonly #outputNamesByDispatch = new Map<string, ExecutionOutputNames>();
  readonly #writesByDispatch = new Map<string, DispatchWrites>();
  readonly #inFlight = new Map<
    string,
    { count: number; idle: PromiseWithResolvers<void> }
  >();
  #vaultService: Promise<VaultService> | null = null;
  #audit: (() => DispatchSecretLoadsAudit | undefined) | undefined;
  readonly #secretLoads: DispatchSecretLoads;

  constructor(options: DataPlaneOptions) {
    this.#options = options;
    this.#secretLoads = new DispatchSecretLoads({
      sessions: options.sessions,
      dispatches: options.dispatches,
      vault: () => this.#vault(),
      repoFor: (dispatch) =>
        this.#repoForWorker(dispatch.workerName, dispatch.dispatchId),
      audit: () => this.#audit?.(),
    });
  }

  /**
   * serve creates its audit emitter after the data plane, so it is read per
   * request
   */
  setAudit(audit: () => DispatchSecretLoadsAudit | undefined): void {
    this.#audit = audit;
  }

  get openWriterCount(): number {
    return this.#writers.size;
  }

  /**
   * called when a dispatch ends so an abandoned line-writer cannot leak across
   * dispatches; settles once what such writers left on disk is masked, with the
   * warnings that no reply carries any more
   */
  async releaseDispatch(dispatchId: string): Promise<readonly string[]> {
    const left: WriterSession[] = [];
    for (const [id, session] of [...this.#writers.entries()]) {
      if (session.dispatchId === dispatchId) {
        this.#writers.delete(id);
        left.push(session);
      }
    }
    this.#dispatchesWithWrites.delete(dispatchId);
    this.#writtenByDispatch.delete(dispatchId);
    this.#outputNamesByDispatch.delete(dispatchId);
    this.#writesByDispatch.delete(dispatchId);
    for (const session of left) {
      try {
        await session.maskUnfinished();
      } catch (error) {
        logger.error(
          "Could not mask or remove a file that a dispatch left unfinished: {error}",
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
    }
    return left.flatMap(({ warnings }) => warnings.takeVaultValues());
  }

  #writesOf(dispatch: ActiveDispatch): DispatchWrites {
    const held = this.#writesByDispatch.get(dispatch.dispatchId);
    if (held !== undefined) return held;
    // a request that read its body while its dispatch ended must not run
    this.#activeDispatch(dispatch.workerName, dispatch.dispatchId);
    const writes = new DispatchWrites();
    this.#writesByDispatch.set(dispatch.dispatchId, writes);
    return writes;
  }

  /** call with the request's body already read; see DispatchWrites.run */
  async #once(
    req: Request,
    dispatch: ActiveDispatch,
    write: () => Promise<Response>,
  ): Promise<Response> {
    const number = writeNumberOf(req);
    if (number === undefined) return await write();
    try {
      return responseOf(
        await this.#writesOf(dispatch).run(
          number.seq,
          number.openFrom,
          async () => await replyOf(await write()),
        ),
      );
    } catch (error) {
      if (error instanceof WriteOutcomeUnknownError) {
        throw new DataPlaneError(409, error.message);
      }
      throw error;
    }
  }

  #outputNames(dispatch: ActiveDispatch): ExecutionOutputNames {
    const held = this.#outputNamesByDispatch.get(dispatch.dispatchId);
    if (held !== undefined) return held;
    const names = new ExecutionOutputNames();
    // a dispatch released while this request awaited keeps no entry
    if (
      this.#options.dispatches.forDispatch(
        dispatch.workerName,
        dispatch.dispatchId,
      ) !== null
    ) {
      this.#outputNamesByDispatch.set(dispatch.dispatchId, names);
    }
    return names;
  }

  /**
   * waits for running write requests or timeoutMs so a failed dispatch reports
   * a version still being finalized; a request outliving the wait is not
   * reported
   */
  async writtenVersions(
    dispatchId: string,
    timeoutMs: number,
  ): Promise<readonly WrittenVersion[]> {
    const pending = this.#inFlight.get(dispatchId);
    if (pending !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      });
      const timedOut = await Promise.race([
        pending.idle.promise.then(() => false),
        expired,
      ]);
      clearTimeout(timer);
      if (timedOut) {
        logger.warn(
          "Write requests of dispatch {dispatchId} still running after {timeoutMs}ms; reporting the versions finalized so far",
          { dispatchId, timeoutMs },
        );
      }
    }
    return [...(this.#writtenByDispatch.get(dispatchId) ?? [])];
  }

  #beginWrite(dispatch: ActiveDispatch): () => void {
    const dispatchId = dispatch.dispatchId;
    const leave = dispatch.progress?.enter("persisting", {
      worker: dispatch.workerName,
    });
    let entry = this.#inFlight.get(dispatchId);
    if (entry === undefined) {
      entry = { count: 0, idle: Promise.withResolvers<void>() };
      this.#inFlight.set(dispatchId, entry);
    }
    entry.count++;
    const counted = entry;
    return () => {
      leave?.();
      counted.count--;
      if (counted.count === 0) {
        this.#inFlight.delete(dispatchId);
        counted.idle.resolve();
      }
    };
  }

  #recordVersion(dispatch: ActiveDispatch, handle: DataHandle): void {
    // Only durable writes can be published after a failed dispatch.
    if (handle.metadata.lifetime === "ephemeral") return;
    const versions = this.#writtenByDispatch.get(dispatch.dispatchId) ?? [];
    versions.push({
      modelType: dispatch.modelType.normalized,
      modelId: dispatch.modelId,
      dataName: handle.name,
      version: handle.version,
      // a publish lock tells this write from another clone's of the same number
      // by it
      dataId: handle.dataId,
    });
    this.#writtenByDispatch.set(dispatch.dispatchId, versions);
  }

  async handle(
    req: Request,
    sourceIp: string = UNKNOWN_SOURCE_IP,
  ): Promise<Response | null> {
    if (!isDataPlaneRequest(req)) return null;
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter((s) => s.length > 0);
    const [root] = segments;

    // First, and with every other route refused, so a source's credential
    // never reaches a dispatch's data
    const sourceRun = this.#sourceRun(req);
    if (sourceRun !== undefined) {
      return await withSpan(
        "swamp.serve.data_plane",
        {
          "swamp.data_plane.operation": dataPlaneOperation(
            req.method,
            segments,
          ),
        },
        async (span) => {
          const response = await this.#handleSource(req, segments, sourceRun);
          span.setAttribute("http.response.status_code", response.status);
          return response;
        },
      );
    }

    // The protected secret route authenticates the dispatch credential
    // itself, with no sole-dispatch fallback, and needs no unit of work.
    if (isDispatchSecretsRoute(segments)) {
      return await this.#secretLoads.handle(
        req,
        sourceIp,
        (caller, fn) =>
          this.#inDispatchTrace(
            req,
            caller.workerName,
            caller.dispatchId,
            dataPlaneOperation(req.method, segments),
            fn,
          ),
      );
    }

    const auth = this.#authenticate(req);
    if (auth === null) {
      return errorResponse(401, "Missing or invalid session credential");
    }

    try {
      // The work runs in the dispatch's own trace, taken from serve's record
      // of the dispatch. The request's SERVER span stays a root, and an
      // authenticated worker context is constrained to that dispatch's trace.
      return await this.#inDispatchTrace(
        req,
        auth.workerName,
        auth.dispatchId,
        dataPlaneOperation(req.method, segments),
        () =>
          root === "bundle"
            ? this.#handleBundle(req, segments)
            // writes run in a root unit of work with no push, so they stage
            // into it instead of signalChange's fallback; the dispatching run's
            // push carries them
            : runInRootUnitOfWork(
              this.#options.repoContext,
              { flush: undefined },
              () =>
                this.#handleData(
                  req,
                  segments,
                  auth.workerName,
                  auth.dispatchId,
                ),
            ),
      );
    } catch (error) {
      if (error instanceof DataPlaneError) {
        return errorResponse(error.status, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Data-plane request failed: {method} {path}: {error}", {
        method: req.method,
        path: url.pathname,
        error: message,
      });
      return errorResponse(500, "Internal server error");
    }
  }

  #sourceRun(req: Request): SourceRun | undefined {
    const credential = bearerOf(req);
    return credential === null
      ? undefined
      : this.#options.sourceRuns?.forCredential(credential);
  }

  async #handleSource(
    req: Request,
    segments: string[],
    run: SourceRun,
  ): Promise<Response> {
    if (segments[0] === "bundle" && segments[1] === run.bundleFingerprint) {
      return await this.#handleBundle(req, segments);
    }
    if (
      req.method === "POST" && `/${segments.join("/")}` === SOURCE_CONFIG_PATH
    ) {
      return new Response(JSON.stringify(run.config), {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    }
    return errorResponse(
      403,
      "An event source's credential opens only its own bundle and config",
    );
  }

  #authenticate(
    req: Request,
  ): { workerName: string; dispatchId?: string } | null {
    const credential = bearerOf(req);
    if (credential === null) {
      return null;
    }
    const result = this.#options.sessions.verify(credential);
    if (result === null) return null;
    return { workerName: result.workerId, dispatchId: result.dispatchId };
  }

  /**
   * joins the dispatch's recorded trace when it has one, so the runner's reads
   * and writes appear in the dispatching run; otherwise nests under the
   * request's span
   */
  #inDispatchTrace(
    req: Request,
    workerName: string,
    dispatchId: string | undefined,
    operation: string,
    fn: () => Response | Promise<Response>,
  ): Promise<Response> {
    const dispatch = dispatchId
      ? this.#options.dispatches.forDispatch(workerName, dispatchId)
      : soleDispatch(this.#options.dispatches.forWorker(workerName));
    const run = () =>
      withSpan(
        "swamp.serve.data_plane",
        {
          "swamp.data_plane.operation": operation,
          ...(dispatch
            ? {
              "swamp.dispatch.id": dispatch.dispatchId,
              "swamp.lease.id": dispatch.leaseId,
            }
            : {}),
          ...(validRequestId(req.headers.get("x-swamp-request-id"))
            ? { "swamp.request.id": req.headers.get("x-swamp-request-id")! }
            : {}),
        },
        async (span) => {
          const response = await fn();
          span.setAttribute("http.response.status_code", response.status);
          return response;
        },
      );
    // a dispatch's writes, sensitive fields included, are held to the
    // dispatching run's vault scope
    const scope = dispatch?.vaultAccess;
    const scoped = scope ? () => runWithVaultAccess(scope, run) : run;
    const parent = dispatchTraceCarrier(dispatch?.traceHeaders, {
      traceparent: req.headers.get("traceparent"),
      tracestate: req.headers.get("tracestate") ?? undefined,
    });
    if (!parent) return scoped();
    return runWithParentTrace(
      extractTraceContext({ ...parent }),
      scoped,
    );
  }

  #activeDispatch(
    workerName: string,
    dispatchId?: string,
  ): ActiveDispatch {
    if (dispatchId) {
      const dispatch = this.#options.dispatches.forDispatch(
        workerName,
        dispatchId,
      );
      if (dispatch === null) {
        throw new DataPlaneError(
          400,
          `Dispatch '${dispatchId}' not found for worker '${workerName}'`,
        );
      }
      return dispatch;
    }
    const dispatches = this.#options.dispatches.forWorker(workerName);
    if (dispatches.length === 0) {
      throw new DataPlaneError(
        400,
        `Worker '${workerName}' has no active dispatch — reads and writes are lease-scoped`,
      );
    }
    if (dispatches.length === 1) return dispatches[0];
    throw new DataPlaneError(
      400,
      `Worker '${workerName}' has ${dispatches.length} active dispatches — dispatch credential required`,
    );
  }

  async #recordWrite(dispatch: ActiveDispatch): Promise<void> {
    if (this.#dispatchesWithWrites.has(dispatch.dispatchId)) {
      return;
    }
    this.#dispatchesWithWrites.add(dispatch.dispatchId);
    const onFirstWrite = this.#options.onFirstWrite;
    if (onFirstWrite === undefined) return;
    // the lease hook waits its turn on serve's transition tail, so the span
    // separates that wait from the write
    await withSpan(
      "swamp.serve.data_plane.mark_writes",
      {},
      () => onFirstWrite(dispatch),
    );
  }

  #vault(): Promise<VaultService> {
    this.#vaultService ??= (this.#options.createVaultService ??
      (() => VaultService.fromRepository(this.#options.repoDir)))().catch(
        (error) => {
          this.#vaultService = null;
          throw error;
        },
      );
    return this.#vaultService;
  }

  #repoForWorker(
    workerName: string,
    dispatchId?: string,
  ): UnifiedDataRepository {
    if (dispatchId) {
      const dispatch = this.#options.dispatches.forDispatch(
        workerName,
        dispatchId,
      );
      if (dispatch?.dataRepo) return dispatch.dataRepo;
    }
    const dispatches = this.#options.dispatches.forWorker(workerName);
    if (dispatches.length === 1 && dispatches[0].dataRepo) {
      return dispatches[0].dataRepo;
    }
    return this.#options.repoContext.unifiedDataRepo;
  }

  async #handleData(
    req: Request,
    segments: string[],
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    if (req.method === "GET" && segments.length === 5) {
      return await this.#readArtifact(req, segments, workerName, dispatchId);
    }
    const path = `/${segments.join("/")}`;
    if (req.method === "POST" && path === WORKER_QUERY_PATH) {
      return await this.#queryData(req, workerName, dispatchId);
    }
    if (req.method === "POST" && path === WORKER_OUTPUTS_PATH) {
      return await this.#readOutputList(req, workerName, dispatchId);
    }
    if (req.method === "POST" && segments[1] === "resource") {
      return await this.#writeResource(req, workerName, dispatchId);
    }
    if (req.method === "DELETE" && segments[1] === "resource") {
      return await this.#deleteResource(req, workerName, dispatchId);
    }
    if (req.method === "POST" && segments[1] === "writers") {
      if (segments.length === 2) {
        return await this.#openWriter(req, workerName, dispatchId);
      }
      if (segments.length === 4) {
        return await this.#writerAction(
          req,
          segments[2],
          segments[3],
          workerName,
          dispatchId,
        );
      }
    }
    if (
      segments[1] === "writers" && segments.length === 3 &&
      (req.method === "GET" || req.method === "DELETE")
    ) {
      return await this.#upload(
        req.method,
        segments[2],
        workerName,
        dispatchId,
      );
    }
    return errorResponse(404, "Unknown data-plane route");
  }

  async #workerReadBody<S extends z.ZodType>(
    req: Request,
    schema: S,
  ): Promise<z.infer<S>> {
    const bytes = await readBodyWithLimit(req, MAX_WORKER_READ_BODY_BYTES);
    if (bytes === null) {
      throw new DataPlaneError(
        413,
        `Request body exceeds ${MAX_WORKER_READ_BODY_BYTES} bytes`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new DataPlaneError(400, "Invalid JSON body");
    }
    const parsed = parseUntrusted(schema, raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new DataPlaneError(
        400,
        `Invalid ${
          issue.path.map(String).join(".") || "body"
        }: ${issue.message}`,
      );
    }
    return parsed.data;
  }

  async #workerRead<T>(
    verb: string,
    workerName: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      logger.warn("Worker read {verb} for worker {worker} failed: {error}", {
        verb,
        worker: workerName,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DataPlaneError(400, sanitizeRpcError(error));
    }
  }

  async #queryData(
    req: Request,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const params = await this.#workerReadBody(req, QueryDataParamsSchema);
    return await this.#streamWorkerRead(
      "queryData",
      workerName,
      () =>
        this.#options.workerReads.streamQueryData(workerName, {
          ...params,
          dispatchId: dispatch.dispatchId,
        }),
    );
  }

  async #readOutputList(
    req: Request,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const params = await this.#workerReadBody(req, ReadOutputParamsSchema);
    if (!isOutputListRead(params)) {
      throw new DataPlaneError(
        400,
        "Only list reads (modelType, optionally with definitionId) go through this route",
      );
    }
    return await this.#streamWorkerRead(
      "readOutput",
      workerName,
      () =>
        this.#options.workerReads.streamOutputList(workerName, {
          ...params,
          dispatchId: dispatch.dispatchId,
        }),
    );
  }

  /** the first page is read before the response, so a refusal is still a 400 */
  async #streamWorkerRead(
    verb: string,
    workerName: string,
    open: () => AsyncIterable<unknown[]>,
  ): Promise<Response> {
    const { iterator, first } = await this.#workerRead(
      verb,
      workerName,
      async () => {
        const iterator = open()[Symbol.asyncIterator]();
        return { iterator, first: await iterator.next() };
      },
    );
    return pagedNdjsonResponse(iterator, first, (error) => {
      logger.warn(
        "Worker read {verb} for worker {worker} failed after its reply began: {error}",
        {
          verb,
          worker: workerName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    });
  }

  async #readArtifact(
    req: Request,
    segments: string[],
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const [, rawType, rawModelId, rawDataName, rawVersion] = segments;
    const type = ModelType.create(decodeURIComponent(rawType));
    const modelId = decodeURIComponent(rawModelId);
    const dataName = decodeURIComponent(rawDataName);
    const version = Number(rawVersion);
    if (!Number.isInteger(version) || version < 1) {
      return errorResponse(400, `Invalid version '${rawVersion}'`);
    }
    const notFound = () =>
      errorResponse(404, `No data '${dataName}' version ${version}`);

    // control-plane record bytes are never served to a worker (except the fleet
    // probe reading its own); judged before the lookup and ETag, answered as
    // missing so the response reveals nothing
    const dispatch = dispatchId
      ? this.#options.dispatches.forDispatch(workerName, dispatchId)
      : soleDispatch(this.#options.dispatches.forWorker(workerName));
    if (isHiddenFromWorker(type.normalized, dispatch)) return notFound();

    // every other read is held to the dispatch's own behavior type, judged on
    // the normalized type before the lookup and ETag, so a refused read learns
    // nothing about the record
    const active = dispatch ?? this.#activeDispatch(workerName, dispatchId);
    if (type.normalized !== active.modelType.normalized) {
      return errorResponse(
        403,
        `Behavior type '${type.normalized}' is outside the active dispatch scope`,
      );
    }

    const repo = this.#repoForWorker(workerName, dispatchId);
    const data = await repo.findByName(
      type,
      modelId,
      dataName,
      version,
    );
    if (data === null) return notFound();

    // resolved and checked before any header, so a gone result is a status,
    // never a truncated body
    let resolved: ResolvedLog | undefined;
    if (isContentRef(data.tags)) {
      const stored = await repo.getStoredContent(
        type,
        modelId,
        dataName,
        version,
      );
      if (stored === null) return notFound();
      try {
        resolved = await resolveIfReferenced(
          { type, modelId, dataName, version },
          data.tags,
          stored,
          repo,
        );
      } catch (error) {
        if (error instanceof ContentRefError) {
          return errorResponse(contentRefStatus(error), error.message);
        }
        throw error;
      }
    }

    // the -r1 suffix keeps a cache filled with the stored pointer from
    // answering for a resolved body
    const etag = resolved
      ? `"${data.id}-v${data.version}-r1"`
      : `"${data.id}-v${data.version}"`;
    if (req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }

    const headers = new Headers({
      "content-type": data.contentType,
      etag,
      "cache-control": "immutable, max-age=31536000",
    });
    if (resolved) {
      headers.set("content-length", String(logicalSizeOf(data)));
      return new Response(resolved.stream(), { headers });
    }
    const stream = repo.stream(
      type,
      modelId,
      dataName,
      version,
    );
    if (data.size !== undefined) {
      headers.set("content-length", String(data.size));
    }
    return new Response(ReadableStream.from(stream), { headers });
  }

  async #writeResource(
    req: Request,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const declaredLength = req.headers.get("content-length");
    const declaredBytes = Number(declaredLength);
    if (declaredLength !== null && Number.isSafeInteger(declaredBytes)) {
      const { maxBytes } = await (this.#repoForWorker(workerName, dispatchId)
        .resolveResourceSizePolicy?.() ??
        Promise.resolve(ResourceSizePolicy.DEFAULT));
      if (
        maxBytes !== undefined &&
        declaredBytes > maxBytes + RESOURCE_BODY_ENVELOPE_BYTES
      ) {
        return errorResponse(
          413,
          `Refused a resource write from ${dispatch.definitionName}.${dispatch.methodName}: its body is ${
            describeByteCount(declaredBytes)
          }, past resourceSize.maxBytes of ${
            describeByteCount(maxBytes)
          } set in .swamp.yaml. ` +
            `Write less per resource (split it, or keep bulk content in a file), or raise resourceSize.maxBytes.`,
        );
      }
    }
    const body = await observeExecutionWork(
      "data.body",
      {},
      () => req.json(),
    ) as {
      specName?: string;
      name?: string;
      data?: Record<string, unknown>;
      overrides?: unknown;
    };
    return await this.#once(
      req,
      dispatch,
      () => this.#saveResource(dispatch, body, workerName, dispatchId),
    );
  }

  async #saveResource(
    dispatch: ActiveDispatch,
    body: {
      specName?: string;
      name?: string;
      data?: Record<string, unknown>;
      overrides?: unknown;
    },
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const { specName, name, data } = body;
    if (!specName || !name || data === undefined) {
      return errorResponse(400, "Expected { specName, name, data }");
    }
    // Only serve knows the authenticated initiator, including for older workers.
    const resource = dispatch.methodName === "create" &&
        isGrantModelType(dispatch.modelType.normalized)
      ? { ...data, createdBy: grantCreator(dispatch.initiatedBy) }
      : data;
    // Validated before the lease is marked: a refused body writes nothing.
    const overrides = parseOverrides(
      ResourceWriteOverridesSchema,
      body.overrides,
    );
    if (!overrides.ok) {
      return errorResponse(400, overrides.error);
    }

    const repo = this.#repoForWorker(workerName, dispatchId);
    const warnings = new WriteWarnings();
    const { writeResource } = createResourceWriter(
      repo,
      dispatch.modelType,
      dispatch.modelId,
      dispatch.modelDef.resources ?? {},
      dispatch.tagOverrides,
      dispatch.dataOutputOverrides,
      dispatch.definitionTags,
      dispatch.runtimeTags,
      dispatch.definitionName,
      await this.#vault(),
      dispatch.methodName,
      warnings.onEvent,
      dispatch.redactor,
      false,
      Deno.build.os,
      this.#outputNames(dispatch),
      undefined,
      repoResourceSizePolicy(repo),
      dispatch.readValueWarned ??= new Set(),
    );
    // Mark the lease BEFORE persisting: a lease may over-report writes
    // (safe, conservative) but must never under-report them.
    await this.#recordWrite(dispatch);
    const done = this.#beginWrite(dispatch);
    let handle: DataHandle;
    try {
      handle = await withSpan(
        "swamp.serve.data_plane.persist",
        {},
        async (span) => {
          const saved = await writeResource(
            specName,
            name,
            resource,
            overrides.value,
          );
          span.setAttributes({
            "swamp.data.id": String(saved.dataId),
            "swamp.data.version": saved.version,
            "swamp.commit.state": "committed",
            "swamp.commit.guarantee": "writer_returned",
            "swamp.response.delivery": "unknown",
          });
          return saved;
        },
      );
      this.#recordVersion(dispatch, handle);
    } catch (error) {
      throw new DataPlaneError(
        400,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      done();
    }
    // a worker's log can reference only a result whose checksum it was told
    const sha256 = await referencedChecksum(
      repo,
      dispatch.modelType,
      dispatch.modelId,
      handle,
    );
    return json(
      warnings.reply(
        handleToJson(sha256 === undefined ? handle : { ...handle, sha256 }),
      ),
    );
  }

  async #deleteResource(
    req: Request,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const body = await req.json() as { name?: string };
    const { name } = body;
    if (!name) {
      return errorResponse(400, "Expected { name }");
    }

    return await this.#once(req, dispatch, async () => {
      await this.#recordWrite(dispatch);
      try {
        const repo = this.#repoForWorker(workerName, dispatchId);
        await repo.delete(
          dispatch.modelType,
          dispatch.modelId,
          name,
        );
      } catch (error) {
        throw new DataPlaneError(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
      return new Response(null, { status: 204 });
    });
  }

  async #openWriter(
    req: Request,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const body = await req.json() as {
      specName?: string;
      name?: string;
      overrides?: unknown;
      contentRef?: unknown;
    };
    return await this.#once(
      req,
      dispatch,
      () =>
        Promise.resolve(
          this.#createWriter(dispatch, body, workerName, dispatchId),
        ),
    );
  }

  #createWriter(
    dispatch: ActiveDispatch,
    body: {
      specName?: string;
      name?: string;
      overrides?: unknown;
      contentRef?: unknown;
    },
    workerName: string,
    dispatchId?: string,
  ): Response {
    if (!body.specName || !body.name) {
      return errorResponse(400, "Expected { specName, name }");
    }
    const overrides = parseOverrides(FileWriterOverridesSchema, body.overrides);
    if (!overrides.ok) {
      return errorResponse(400, overrides.error);
    }
    let contentRef: string | undefined;
    if (body.contentRef !== undefined) {
      const refused = (why: string) =>
        errorResponse(400, `Refused the log's content reference: ${why}`);
      if (typeof body.contentRef !== "string") {
        return refused("it is not a string");
      }
      let ref;
      try {
        ref = parseContentRef(body.contentRef);
      } catch (error) {
        if (error instanceof ContentRefError) return refused(error.message);
        throw error;
      }
      // only a shell log may hold one, so retention reads no other type's tags
      if (!dispatch.modelType.equals(SHELL_MODEL_TYPE)) {
        return refused(
          `only ${SHELL_MODEL_TYPE.normalized} logs reference their result`,
        );
      }
      // a worker stamps only its own behavior's logs, with its own data
      if (
        ref.modelType !== dispatch.modelType.normalized ||
        ref.modelId !== dispatch.modelId
      ) {
        return refused("it names another behavior's data");
      }
      contentRef = serializeContentRef(ref);
    }

    const repo = this.#repoForWorker(workerName, dispatchId);
    const warnings = new WriteWarnings();
    const { createFileWriter, maskUnfinished } = createFileWriterFactory(
      repo,
      dispatch.modelType,
      dispatch.modelId,
      dispatch.modelDef.files ?? {},
      dispatch.tagOverrides,
      dispatch.dataOutputOverrides,
      { onEvent: warnings.onEvent },
      dispatch.definitionTags,
      dispatch.runtimeTags,
      dispatch.definitionName,
      false,
      Deno.build.os,
      this.#outputNames(dispatch),
      { redactor: () => dispatch.redactor },
    );
    // A refused open (an undeclared spec, a reserved name or tag) is the
    // worker's request at fault, reported as the resource path reports it.
    let writer: DataWriter;
    try {
      writer = createFileWriter(body.specName, body.name, overrides.value);
    } catch (error) {
      throw new DataPlaneError(
        400,
        error instanceof Error ? error.message : String(error),
      );
    }
    let stamped = false;
    if (contentRef !== undefined && stampsContentRef(writer)) {
      writer[STAMP_CONTENT_REF](contentRef);
      stamped = true;
    }
    const writerId = crypto.randomUUID();
    this.#writers.set(writerId, {
      writer,
      workerName,
      dispatchId: dispatch.dispatchId,
      warnings,
      maskUnfinished,
    });
    return json({
      writerId,
      dataId: writer.dataId,
      ...(stamped ? { contentRef: CONTENT_REF_STAMPED } : {}),
    });
  }

  async #writerAction(
    req: Request,
    writerId: string,
    action: string,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    if (action === "content") {
      return await this.#receiveContent(req, writerId, workerName);
    }
    if (action !== "line" && action !== "finalize") {
      return errorResponse(404, `Unknown writer action '${action}'`);
    }
    // a repeated finalize finds its writer gone, but its number is still known
    const dispatch = writeNumberOf(req) === undefined
      ? this.#writerSession(writerId, workerName).dispatch
      : this.#activeDispatch(workerName, dispatchId);
    const text = await req.text();
    return await this.#once(req, dispatch, async () => {
      const session = this.#writerSession(writerId, workerName);
      if (action === "line") {
        const lines = text.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        if (lines.length === 0) {
          return json({ ok: true });
        }
        await this.#recordWrite(session.dispatch);
        for (const line of lines) {
          await session.writer.writeLine(line);
        }
        return json({ ok: true });
      }
      return await this.#finishFile(
        session,
        writerId,
        () => session.writer.finalize(),
      );
    });
  }

  #writerSession(
    writerId: string,
    workerName: string,
  ): WriterSession & { dispatch: ActiveDispatch } {
    const session = this.#writers.get(writerId);
    if (!session || session.workerName !== workerName) {
      throw new DataPlaneError(404, `Unknown writer '${writerId}'`);
    }
    return {
      ...session,
      dispatch: this.#activeDispatch(workerName, session.dispatchId),
    };
  }

  async #finishFile(
    session: WriterSession & { dispatch: ActiveDispatch },
    writerId: string,
    finish: () => Promise<DataHandle>,
  ): Promise<Response> {
    const { dispatch } = session;
    await this.#recordWrite(dispatch);
    const done = this.#beginWrite(dispatch);
    try {
      const handle = await withSpan(
        "swamp.serve.data_plane.persist",
        {},
        finish,
      );
      this.#recordVersion(dispatch, handle);
      // lines sent before whole content are in a version of their own
      try {
        await session.maskUnfinished();
        this.#writers.delete(writerId);
      } catch (error) {
        // the file is saved: an error would make the worker save it again
        logger.error(
          "Could not mask or remove an earlier version of file {name}; trying again when the dispatch ends: {error}",
          {
            name: handle.name,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        session.warnings.onEvent({
          type: "vault_value_stored_warning",
          message:
            `File '${handle.name}' was saved, but lines written to it earlier could not be checked for values marked sensitive, or removed.`,
        });
      }
      return json(session.warnings.reply(handleToJson(handle)));
    } catch (error) {
      if (!(error instanceof FileMaskingError)) throw error;
      logger.error("Could not save a file: {error}", { error: error.message });
      throw new DataPlaneError(
        500,
        `File '${error.fileName}' could not be checked for values marked sensitive, so it was not saved; the reason is in serve's log`,
      );
    } finally {
      done();
    }
  }

  async #receiveContent(
    req: Request,
    writerId: string,
    workerName: string,
  ): Promise<Response> {
    const session = this.#writerSession(writerId, workerName);
    const upload = this.#writesOf(session.dispatch).beginUpload(writerId);
    if (upload === undefined) {
      return errorResponse(
        409,
        `Writer '${writerId}' already took its content`,
      );
    }
    const body = upload.body(req.body ?? ReadableStream.from<Uint8Array>([]));
    try {
      const reply = await replyOf(
        await this.#finishFile(
          session,
          writerId,
          () => session.writer.writeStream(body),
        ),
      );
      upload.settle({ reply });
      return responseOf(reply);
    } catch (error) {
      // serve's log has the reason; the worker is told only that it failed
      upload.settle({
        error: error instanceof DataPlaneError
          ? error.message
          : "Serve could not save the file",
      });
      throw error;
    }
  }

  /** how far a file's upload got, or on DELETE its end if it is unfinished */
  async #upload(
    method: "GET" | "DELETE",
    writerId: string,
    workerName: string,
    dispatchId?: string,
  ): Promise<Response> {
    const dispatch = this.#activeDispatch(workerName, dispatchId);
    const writes = this.#writesOf(dispatch);
    const upload = writes.upload(writerId);
    if (upload !== undefined) {
      if (method === "GET") return json(upload.state());
      const ended = await upload.discard();
      this.#writers.delete(writerId);
      return json(ended);
    }
    const session = this.#writerSession(writerId, workerName);
    if (session.dispatchId !== dispatch.dispatchId) {
      return errorResponse(404, `Unknown writer '${writerId}'`);
    }
    if (method === "DELETE") {
      // takes the writer's one upload, so a late original saves nothing
      writes.beginUpload(writerId)?.settle({
        error: "The upload never arrived",
      });
      this.#writers.delete(writerId);
    }
    return json({ state: "unknown", receivedBytes: 0 });
  }

  async #handleBundle(req: Request, segments: string[]): Promise<Response> {
    if (req.method !== "GET") {
      return errorResponse(405, "Bundles are read-only");
    }
    const fingerprint = segments[1];
    const bundle = fingerprint ? this.#options.bundles.get(fingerprint) : null;
    if (!bundle) {
      return errorResponse(404, `Unknown bundle fingerprint`);
    }

    if (segments.length === 2) {
      return new Response(bundle.js, {
        headers: {
          "content-type": "application/javascript",
          etag: `"${fingerprint}"`,
          "cache-control": "immutable, max-age=31536000",
        },
      });
    }

    if (segments.length === 3 && segments[2] === "files") {
      return this.#listDeclaredAssetFiles(bundle);
    }

    if (segments.length >= 4 && segments[2] === "file") {
      if (bundle.filesRoot === undefined) {
        return errorResponse(404, "Bundle has no co-located files");
      }
      const relPath = segments.slice(3).map(decodeURIComponent).join("/");
      const root = resolve(bundle.filesRoot);
      const target = resolve(join(root, normalize(relPath)));
      if (
        isAbsolute(relPath) || relPath.includes("..") ||
        (!target.startsWith(root + "/") && target !== root &&
          !target.startsWith(root + "\\"))
      ) {
        return errorResponse(400, "Asset path escapes the bundle root");
      }
      if (
        !bundle.additionalFiles?.includes(relPath) &&
        !bundle.binaries?.includes(relPath)
      ) {
        return errorResponse(
          404,
          "Asset not declared in manifest additionalFiles or binaries",
        );
      }
      if (bundle.assetHashes && !bundle.assetHashes.has(relPath)) {
        return errorResponse(404, "Asset not shipped with this bundle");
      }
      return await this.#serveAssetFile(
        target,
        fingerprint,
        relPath,
        bundle.assetHashes,
      );
    }

    return errorResponse(404, "Unknown bundle route");
  }

  /**
   * only declared files present on disk are listed, so undeclared repository
   * content such as .git/ and .env is never exposed
   */
  #listDeclaredAssetFiles(
    bundle: import("./bundle_registry.ts").RegisteredBundle,
  ): Response {
    const { filesRoot, assetHashes } = bundle;
    const binaries = new Set(bundle.binaries);
    const declared = new Set([...bundle.additionalFiles ?? [], ...binaries]);
    const withheld = bundle.withheld ?? [];
    if (!filesRoot || declared.size === 0) {
      return json({ files: [], executables: [], withheld });
    }
    const root = resolve(filesRoot);
    const files: string[] = [];
    const executables: string[] = [];
    for (const relPath of declared) {
      // only the files the fingerprint hashed
      if (assetHashes && !assetHashes.has(relPath)) continue;
      const target = resolve(join(root, relPath));
      if (
        !target.startsWith(root + "/") && target !== root &&
        !target.startsWith(root + "\\")
      ) {
        continue;
      }
      try {
        const stat = Deno.lstatSync(target);
        if (stat.isFile) {
          files.push(relPath);
          if (binaries.has(relPath)) executables.push(relPath);
        }
      } catch {
        // gone since dispatch hashed it: the worker cannot fetch it either
      }
    }
    return json({ files, executables, withheld });
  }

  async #serveAssetFile(
    target: string,
    fingerprint: string,
    relPath: string,
    assetHashes: ReadonlyMap<string, string> | undefined,
  ): Promise<Response> {
    let bytes: Uint8Array;
    try {
      bytes = Deno.readFileSync(target);
    } catch {
      return errorResponse(404, `No asset '${relPath}' in bundle`);
    }
    // a fingerprint names the bytes it hashed: an asset changed on disk since
    // is refused rather than shipped under it; the next dispatch fingerprints
    // the new bytes
    if (
      assetHashes &&
      assetHashes.get(relPath) !== await hashAssetBytes(bytes)
    ) {
      return errorResponse(
        409,
        `Asset '${relPath}' changed after this step was dispatched; ` +
          `run the step again to use the changed file`,
      );
    }
    return new Response(bytes.buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/octet-stream",
        etag: `"${fingerprint}-${relPath}"`,
        "cache-control": "immutable, max-age=31536000",
      },
    });
  }
}

function soleDispatch(
  dispatches: readonly ActiveDispatch[],
): ActiveDispatch | null {
  return dispatches.length === 1 ? dispatches[0] : null;
}

/**
 * derived from the route shape only: paths carry data names and are never
 * recorded
 */
export function dataPlaneOperation(
  method: string,
  segments: readonly string[],
): string {
  const [root, kind] = segments;
  if (root === "bundle") return "fetch_bundle";
  if (kind === "secrets" && segments.length === 2) return "load_secrets";
  if (method === "POST" && segments.length === 2) {
    if (kind === "query") return "query_data";
    if (kind === "outputs") return "read_output_list";
    if (kind === "source-config") return "read_source_config";
  }
  if (method === "GET" && segments.length === 5) return "read";
  if (kind === "resource") {
    if (method === "POST") return "write_resource";
    if (method === "DELETE") return "delete_resource";
  }
  if (kind === "writers" && segments.length === 3) {
    if (method === "GET") return "upload_state";
    if (method === "DELETE") return "discard_upload";
  }
  if (method === "POST" && kind === "writers") {
    if (segments.length === 2) return "open_writer";
    if (segments.length === 4) {
      switch (segments[3]) {
        case "line":
          return "writer_line";
        case "content":
          return "writer_content";
        case "finalize":
          return "writer_finalize";
      }
    }
  }
  return "unknown";
}
