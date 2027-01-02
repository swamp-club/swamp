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

import { principalToString } from "../../domain/access/principal.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { ambiguousBehavior } from "../../libswamp/errors.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  createDataDeleteDeps,
  dataDelete,
} from "../../libswamp/data/delete.ts";
import { createDataGcDeps, dataGc } from "../../libswamp/data/gc.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetDeps,
  type DataOwnerInfo,
  resolveWorkflowData,
  type WorkflowDataPin,
} from "../../libswamp/data/get.ts";
import { createDataListDeps, dataList } from "../../libswamp/data/list.ts";
import { createDataPruneDeps, dataPrune } from "../../libswamp/data/prune.ts";
import {
  createDataRenameDeps,
  dataRename,
} from "../../libswamp/data/rename.ts";
import {
  createDataVersionsDeps,
  dataVersions,
} from "../../libswamp/data/versions.ts";
import {
  createRunGcDeps,
  DEFAULT_OUTPUT_RETENTION_DAYS,
  DEFAULT_WORKFLOW_RUN_RETENTION_DAYS,
  runGc,
  type RunGcGarbageCollectionPolicy,
  type RunGcInput,
  runGcRetentionFromPolicy,
  runGcWorkflowNotFoundMessage,
} from "../../libswamp/data/run_gc.ts";
import { serveAutoDefinitionRetentionSources } from "../deps.ts";
import {
  createSummariseDeps,
  summarise,
} from "../../libswamp/summary/summarise.ts";
import {
  dataQuery,
  type DataQueryData,
  type DataQueryDeps,
} from "../../libswamp/data/query.ts";
import {
  describeQueryItem,
  queryItems,
  queryPartBatches,
  withQueryItems,
} from "../data_query_parts.ts";
import { contentPieces } from "../data_get_parts.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import {
  dataSearch,
  type DataSearchDeps,
  parseDuration,
} from "../../libswamp/data/search.ts";
import { validationFailed } from "../../libswamp/errors.ts";
import { workflowsDirFor } from "../../libswamp/workflows/broken_workflow.ts";
import type {
  DataDeletePayload,
  DataGcPayload,
  DataGetInPartsPayload,
  DataGetPayload,
  DataListPayload,
  DataPrunePayload,
  DataQueryInPartsPayload,
  DataRenamePayload,
  DataSearchPayload,
  DataVersionsPayload,
  RunGcPayload,
  SummarisePayload,
} from "../protocol.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { findLatestItemsFromCatalog } from "../../infrastructure/persistence/catalog_search_adapter.ts";
import type { Principal } from "../../domain/access/principal.ts";
import {
  authorizeAllOrReject,
  authorizeAnyOrReject,
  authorizeOrReject,
  clientErrorDetails,
  type ConnectionContext,
  DEFAULT_QUERY_LIMIT,
  filterByResources,
  handlerLibSwampContext,
  isAuthorized,
  LibSwampStreamError,
  MAX_QUERY_RESULTS,
  pushChangedToRemote,
  recordAuditedResource,
  resourceDecider,
  resourceReadability,
  sanitizeErrorForClient,
  send,
  sendError,
} from "./shared.ts";
import {
  authorizeResolved,
  canonicalResources,
  grantHistoryRefusal,
  modelAccessResource,
  type RecordedOwner,
  resolveModelTarget,
  resolveModelTargetOfType,
  resolveWorkflowTarget,
  type ResourceResolution,
  restrictedModelAuthorization,
  targetArgument,
  unresolvedAccessResource,
} from "./resource_resolution.ts";
import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import type {
  LatestWorkflowRunResolver,
  ModelReferenceResolver,
} from "../../domain/data/data_query_service.ts";
import {
  findWorkflowByIdOrName,
  latestRunForWorkflow,
} from "../../domain/workflows/workflow_lookup.ts";
import { UserError } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import { runInRootUnitOfWork } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { resolveLockfilePath } from "../extension_reload.ts";

export function resolveRunGcInput(
  payload: RunGcPayload | undefined,
  policy?: RunGcGarbageCollectionPolicy,
): RunGcInput {
  // resolved as the CLI's: a request value, then the kind's own key, then
  // `retention`, then the built-in default
  const configuredRetention = runGcRetentionFromPolicy(policy);
  const workflowRunRetentionDays = payload?.workflowRunRetentionDays ??
    configuredRetention.workflowRunRetentionDays ??
    DEFAULT_WORKFLOW_RUN_RETENTION_DAYS;
  // a request's run retention overrides the snapshot retention too: the
  // snapshots then go with their runs, as `--older-than` does
  const evaluatedSnapshotRetentionDays =
    payload?.workflowRunRetentionDays === undefined
      ? configuredRetention.evaluatedSnapshotRetentionDays
      : undefined;

  return {
    dryRun: payload?.dryRun ?? false,
    workflowRunRetentionDays,
    ...(payload?.workflowRunRetentionDays === undefined
      ? {}
      : { oneOffRetention: true }),
    outputRetentionDays: payload?.outputRetentionDays ??
      configuredRetention.outputRetentionDays ?? DEFAULT_OUTPUT_RETENTION_DAYS,
    ...(evaluatedSnapshotRetentionDays === undefined
      ? {}
      : { evaluatedSnapshotRetentionDays }),
    // serve's own setting only: a request cannot remove definitions
    ...(configuredRetention.autoDefinitionRetentionDays === undefined ? {} : {
      autoDefinitionRetentionDays:
        configuredRetention.autoDefinitionRetentionDays,
    }),
  };
}

type RecordedOwnerAccess =
  | { kind: "unrecorded" }
  | { kind: "refused" }
  | { kind: "owner"; owner: RecordedOwner };

/**
 * a name no definition holds is read through the owner its data records,
 * authorized on that owner as data.query authorizes items; an owner the caller
 * cannot read is never named, and the read acts on exactly the owner allowed
 */
async function authorizeRecordedOwner(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  target: ResourceResolution,
  idOrName: string,
  dataName: string | undefined,
  failedCode: string,
  modelType?: ModelType,
): Promise<RecordedOwnerAccess> {
  if (target.status !== "missing") return { kind: "unrecorded" };
  const queryService = ctx.repoContext.dataQueryService;
  // a read can reach any version of the owner's data, written under any name
  const identitiesOf = async (owner: RecordedOwner) => {
    const names = await queryService.findRecordedNames(
      owner.modelType,
      owner.modelId,
    );
    return names.length === 0
      ? [owner]
      : names.map((modelName) => ({ ...owner, modelName }));
  };
  let readable: Array<{ owner: RecordedOwner; identities: RecordedOwner[] }>;
  try {
    const owners = (await queryService.findRecordedOwners(idOrName, dataName))
      .filter((owner) =>
        !modelType || ModelType.create(owner.modelType).equals(modelType)
      );
    const canRead = ownerReadCheck(socket, ctx, principal);
    readable = [];
    for (const owner of owners) {
      const identities = await identitiesOf(owner);
      let all = true;
      for (const identity of identities) {
        if (!(await canRead(identity))) {
          all = false;
          break;
        }
      }
      if (all) readable.push({ owner, identities });
    }
  } catch (error) {
    // as a failed resolution: answered only after the name as sent is allowed
    if (
      authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        idOrName,
        "data",
        ctx,
        failedCode,
      )
    ) {
      sendError(socket, requestId, failedCode, sanitizeErrorForClient(error));
    }
    return { kind: "refused" };
  }
  if (readable.length === 0) return { kind: "unrecorded" };
  if (readable.length > 1) {
    const error = new LibSwampStreamError(
      ambiguousBehavior(idOrName, readable.map((r) => r.owner)),
    );
    sendError(
      socket,
      requestId,
      failedCode,
      error.message,
      clientErrorDetails(error),
    );
    return { kind: "refused" };
  }
  const { owner, identities } = readable[0];
  const canonical = canonicalResources(ctx);
  const resources = (await Promise.all(
    identities.map((identity) => canonical.dataOwners(identity)),
  )).flat();
  for (const resource of resources) {
    if (
      !authorizeOrReject(socket, requestId, principal, "read", resource, ctx)
        .allowed
    ) return { kind: "refused" };
  }
  recordAuditedResource(
    socket,
    requestId,
    "data",
    [...new Set(resources.map((resource) => resource.name))].join(", "),
    ctx,
  );
  return { kind: "owner", owner };
}

// parsed before any lookup: an invalid type says nothing about a resource
function requestedModelType(
  socket: WebSocket,
  requestId: string,
  raw: string | undefined,
  failedCode: string,
): { ok: true; modelType?: ModelType } | { ok: false } {
  if (raw === undefined) return { ok: true };
  try {
    return { ok: true, modelType: ModelType.create(raw) };
  } catch {
    const error = new LibSwampStreamError(
      validationFailed(`Not a behavior type: ${raw}`),
    );
    sendError(
      socket,
      requestId,
      failedCode,
      error.message,
      clientErrorDetails(error),
    );
    return { ok: false };
  }
}

// a request by id or by type is never ambiguous; only one that named the
// behavior without a type is checked
function requestedNameOf(
  target: ResourceResolution,
  idOrName: string,
  requestedType: string | undefined,
): string | undefined {
  return requestedType === undefined && target.status === "found" &&
      target.name === idOrName
    ? idOrName
    : undefined;
}

// the read looks the owner up by the type serve resolved, so a name another
// type shares can never answer for its id
function resolvedTypeOf(
  target: ResourceResolution,
  requestedType: string | undefined,
): string | undefined {
  return requestedType ??
    (target.status === "found" ? target.modelType : undefined);
}

function resolveDataTarget(
  ctx: ConnectionContext,
  idOrName: string,
  modelType: ModelType | undefined,
): Promise<ResourceResolution> {
  return modelType
    ? resolveModelTargetOfType(
      ctx.repoContext.definitionRepo,
      modelType,
      idOrName,
      "data",
    )
    : resolveModelTarget(ctx.repoContext.definitionRepo, idOrName, "data");
}

export async function handleDataGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataGetInPartsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // a model-scoped read resolves its model first and authorizes the model's
  // canonical name; a workflow-scoped read authorizes the workflow, then every
  // owner of the item it returns, and reads exactly that item
  let requestedName: string | undefined;
  let readType = payload.modelType;
  let model:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let recordedOwner: RecordedOwner | undefined;
  const requested = requestedModelType(
    socket,
    requestId,
    payload.modelType,
    "data_get_failed",
  );
  if (!requested.ok) return;
  const { modelType } = requested;
  if (!payload.workflowName && !payload.modelIdOrName) {
    // neither: libswamp reports the missing argument. An empty name reads as
    // absent, exactly as libswamp reads it
    if (
      !authorizeAnyOrReject(socket, requestId, principal, "read", "data", ctx)
    ) return;
  } else if (!payload.workflowName) {
    const modelIdOrName = payload.modelIdOrName!;
    const target = await resolveDataTarget(ctx, modelIdOrName, modelType);
    const recorded = await authorizeRecordedOwner(
      socket,
      ctx,
      requestId,
      principal,
      target,
      modelIdOrName,
      payload.dataName,
      "data_get_failed",
      modelType,
    );
    if (recorded.kind === "refused") return;
    if (recorded.kind === "owner") {
      recordedOwner = recorded.owner;
    } else {
      if (
        !authorizeResolved(
          socket,
          requestId,
          principal,
          "read",
          target,
          modelIdOrName,
          "data",
          ctx,
          "data_get_failed",
        )
      ) return;
      model = targetArgument(target, modelIdOrName);
      requestedName = requestedNameOf(target, modelIdOrName, payload.modelType);
      readType = resolvedTypeOf(target, payload.modelType);
    }
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = {
      ...createDataGetDeps(
        ctx.repoDir,
        ctx.datastoreResolver,
        ctx.repoContext.unifiedDataRepo,
        ctx.repoContext.workflowRepo,
        ctx.repoContext.definitionRepo,
        undefined,
        {
          runArtifactCatalog: ctx.repoContext.catalogStore,
          sameNameCatalog: ctx.repoContext.catalogStore,
        },
      ),
      retentionWatermarks: ctx.repoContext.retentionWatermarks,
    };

    let expectedOwner: WorkflowDataPin | undefined;
    if (payload.workflowName) {
      const pinned = await authorizeWorkflowData(
        socket,
        ctx,
        requestId,
        payload,
        deps,
        principal,
      );
      if (!pinned) return;
      expectedOwner = pinned;
    }

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      dataGet(libCtx, deps, {
        modelIdOrName: model?.idOrName ?? payload.modelIdOrName,
        byId: model?.byId,
        expectedName: model?.expectedName,
        requestedName,
        recordedOwner,
        modelType: readType,
        dataName: payload.dataName,
        workflowName: payload.workflowName,
        runId: payload.runId,
        version: payload.version,
        includeContent: payload.includeContent ?? true,
        repoDir: ctx.repoDir,
        expectedOwner,
        canReadOwner: ownerReadCheck(socket, ctx, principal),
      }),
      {
        resolving: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new LibSwampStreamError(e.error);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    if (!result) {
      sendError(socket, requestId, "not_found", "Data not found");
      return;
    }

    if (payload.inParts !== true || typeof result.content !== "string") {
      send(socket, {
        type: "data.get",
        id: requestId,
        payload: { data: result },
      });
      return;
    }
    sendContentInParts(socket, requestId, result, result.content);
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "data_get_failed",
      message,
      clientErrorDetails(error),
    );
  }
}

function sendContentInParts(
  socket: WebSocket,
  requestId: string,
  data: Record<string, unknown>,
  content: string,
): void {
  let contentParts = 0;
  for (const piece of contentPieces(content)) {
    send(socket, {
      type: "data.get.part",
      id: requestId,
      payload: { content: piece },
    });
    contentParts++;
  }
  // emptied, not removed, so the key keeps its place in the printed reply
  send(socket, {
    type: "data.get",
    id: requestId,
    payload: {
      data: { ...data, content: "" },
      contentParts,
      contentLength: content.length,
    },
  });
}

/**
 * by the rules data.list filters items with, so a read's warnings never name a
 * producer the caller could not list
 */
function ownerReadCheck(
  socket: WebSocket,
  ctx: ConnectionContext,
  principal: Principal | null,
): (owner: DataOwnerInfo) => Promise<boolean> {
  if (ctx.authConfig.mode === "none") return () => Promise.resolve(true);
  const canonical = canonicalResources(ctx);
  const readable = resourceDecider(socket, principal, "read", ctx);
  return async (owner) => {
    const resources = await canonical.dataOwners(owner);
    return resources.length > 0 && resources.every(readable);
  };
}

/**
 * the workflow's read is authorized before any run is looked up, so a
 * run-not-found or run id reaches only a caller who may read that workflow's
 * history; then data read on every owner of the returned item
 */
async function authorizeWorkflowData(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataGetPayload,
  deps: DataGetDeps,
  principal: Principal | null,
): Promise<WorkflowDataPin | null> {
  const workflowName = payload.workflowName!;
  const target = await resolveWorkflowTarget(
    ctx.repoContext.workflowRepo,
    workflowName,
    workflowsDirFor(ctx.repoDir),
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      "read",
      target,
      workflowName,
      "workflow",
      ctx,
      "data_get_failed",
    )
  ) return null;
  const workflow = targetArgument(target, workflowName);

  const dataName = payload.modelIdOrName || payload.dataName;
  if (!dataName) {
    throw new LibSwampStreamError(
      validationFailed(
        "A data name is required when using --workflow. Usage: swamp data get --workflow <name> <data_name>",
      ),
    );
  }
  const located = await resolveWorkflowData(deps, {
    workflowId: workflow.idOrName,
    workflowName: workflow.expectedName,
    runId: payload.runId,
    dataName,
    version: payload.version,
  });
  if (located.kind === "error") throw new LibSwampStreamError(located.error);
  const { workflow: found, run, item } = located.location;

  const owners = await canonicalResources(ctx).dataOwners({
    modelType: item.modelType.normalized,
    modelId: item.modelId,
    modelName: item.modelName,
  });
  for (const owner of owners) {
    if (
      !authorizeOrReject(socket, requestId, principal, "read", owner, ctx)
        .allowed
    ) return null;
  }
  // audited as the data read, its owners, not the workflow asked for
  recordAuditedResource(
    socket,
    requestId,
    "data",
    owners.map((owner) => owner.name).join(", "),
    ctx,
  );
  return {
    workflowId: found.id,
    workflowName: found.name,
    runId: run.id,
    modelType: item.modelType.normalized,
    modelId: item.modelId,
    version: item.data.version,
  };
}

/**
 * a copy shares its original's id and runs, so read is checked on every
 * workflow the run is recorded under; a refusal is audited but never replied,
 * and all failures are one not-found naming only the argument
 */
export function servedLatestRunResolver(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  ctx: ConnectionContext,
): LatestWorkflowRunResolver {
  return async (workflow) => {
    const notFound = new UserError(`Workflow not found: ${workflow}`);
    const allowed = (resource: AccessResource) =>
      isAuthorized(socket, requestId, principal, "read", resource, ctx);
    const target = await resolveWorkflowTarget(
      ctx.repoContext.workflowRepo,
      workflow,
      workflowsDirFor(ctx.repoDir),
    );
    if (target.status === "failed") {
      if (!allowed(unresolvedAccessResource("workflow", workflow))) {
        throw notFound;
      }
      throw target.error;
    }
    if (!allowed(target.resource) || target.status !== "found") throw notFound;
    const run = await latestRunForWorkflow(
      ctx.repoContext.workflowRunRepo,
      target.id,
    );
    if (!run) return null;
    const owners = await canonicalResources(ctx).workflowOwners(
      run.workflowId,
      run.workflowName,
    );
    if (!owners.every(allowed)) throw notFound;
    return run.id;
  };
}

/**
 * a refusal is audited but never replied; it, an unknown model and an
 * unreadable definition all fail as one not-found naming only the argument, so
 * the error says nothing about what the caller may not read
 */
export function servedModelResolver(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  ctx: ConnectionContext,
): ModelReferenceResolver {
  return async (reference) => {
    const notFound = new UserError(`Behavior not found: ${reference}`);
    const allowed = (resource: AccessResource) =>
      isAuthorized(socket, requestId, principal, "read", resource, ctx);
    let found;
    try {
      found = await findDefinitionByIdOrName(
        ctx.repoContext.definitionRepo,
        reference,
      );
    } catch (error) {
      if (!allowed(unresolvedAccessResource("data", reference))) {
        throw notFound;
      }
      throw error;
    }
    if (!found) {
      allowed(unresolvedAccessResource("data", reference));
      throw notFound;
    }
    if (!allowed(modelAccessResource(found, "data"))) throw notFound;
    return {
      modelType: found.type.normalized,
      modelId: found.definition.id,
    };
  };
}

export async function handleDataQuery(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataQueryInPartsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // matched records are filtered to what the caller may read inside the query,
  // before limit, `limited` and projection, so neither says anything about data
  // the caller may not read
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "data",
      ctx,
    )
  ) return;
  const canonical = canonicalResources(ctx);
  const readable = resourceDecider(socket, principal, "read", ctx);
  const include = async (record: DataRecord) =>
    (await canonical.dataOwners(record)).every(readable);

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const queryService = ctx.repoContext.dataQueryService;
    const latestRunResolver = servedLatestRunResolver(
      socket,
      requestId,
      principal,
      ctx,
    );
    const modelResolver = servedModelResolver(
      socket,
      requestId,
      principal,
      ctx,
    );
    // owners are resolved from current definitions, not catalog completeness,
    // so this read may use the rows already stored instead of stalling
    const deps: DataQueryDeps = {
      query: (pred, opts) =>
        queryService.query(pred, {
          ...opts,
          latestRunResolver,
          modelResolver,
          allowStaleCatalog: true,
        }),
      queryPage: (pred, opts) =>
        queryService.queryPage(pred, {
          ...opts,
          latestRunResolver,
          modelResolver,
          allowStaleCatalog: true,
        }),
      specNameFallback: (pred) => queryService.specNameFallback(pred),
    };

    const limit = Math.min(
      payload.limit ?? DEFAULT_QUERY_LIMIT,
      MAX_QUERY_RESULTS,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      dataQuery(libCtx, deps, {
        predicate: payload.predicate,
        select: payload.select,
        limit,
        include,
        sort: payload.sort,
        cursor: payload.cursor,
      }),
      {
        resolving: () => {},
        match: () => {},
        projected_match: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    const data = result ?? {};

    if (payload.inParts !== true || result === undefined) {
      send(socket, {
        type: "data.query",
        id: requestId,
        payload: { data },
      });
      return;
    }
    sendQueryInParts(socket, requestId, result as unknown as DataQueryData);
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "data_query_failed", message);
  }
}

function sendQueryInParts(
  socket: WebSocket,
  requestId: string,
  data: DataQueryData,
): void {
  let sent = 0;
  for (const items of queryPartBatches(queryItems(data))) {
    try {
      send(socket, {
        type: "data.query.part",
        id: requestId,
        payload: { items },
      });
    } catch (error) {
      if (!(error instanceof RangeError) || items.length !== 1) throw error;
      sendError(
        socket,
        requestId,
        "data_query_failed",
        `Query result ${
          describeQueryItem(items[0], sent)
        } is too large to send as JSON`,
      );
      return;
    }
    sent += items.length;
  }
  send(socket, {
    type: "data.query",
    id: requestId,
    payload: {
      data: withQueryItems(data, []) as unknown as Record<string, unknown>,
      partItems: sent,
    },
  });
}

export async function handleDataList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataListPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // an empty name reads as absent, exactly as libswamp reads it, so it takes
  // the "*" form and its per-item filtering
  const resourceName = payload.modelIdOrName || "*";
  let requestedName: string | undefined;
  let readType = payload.modelType;
  let model:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let workflow:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let recordedOwner: RecordedOwner | undefined;
  const requested = requestedModelType(
    socket,
    requestId,
    payload.modelType,
    "data_list_failed",
  );
  if (!requested.ok) return;
  const { modelType } = requested;
  if (resourceName !== "*") {
    const target = await resolveDataTarget(ctx, resourceName, modelType);
    const recorded = await authorizeRecordedOwner(
      socket,
      ctx,
      requestId,
      principal,
      target,
      resourceName,
      undefined,
      "data_list_failed",
      modelType,
    );
    if (recorded.kind === "refused") return;
    if (recorded.kind === "owner") {
      recordedOwner = recorded.owner;
    } else {
      if (
        !authorizeResolved(
          socket,
          requestId,
          principal,
          "read",
          target,
          resourceName,
          "data",
          ctx,
          "data_list_failed",
        )
      ) return;
      model = targetArgument(target, resourceName);
      requestedName = requestedNameOf(target, resourceName, payload.modelType);
      readType = resolvedTypeOf(target, payload.modelType);
    }
  } else if (payload.workflowName) {
    // a workflow-scoped list reveals the run and its steps, so it needs read on
    // the workflow, resolved as the list resolves it (name, then id), before
    // any run is looked up; items are then filtered on their owners
    const target = await resolveWorkflowTarget(
      ctx.repoContext.workflowRepo,
      payload.workflowName,
      workflowsDirFor(ctx.repoDir),
    );
    if (
      !authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        payload.workflowName,
        "workflow",
        ctx,
        "data_list_failed",
      )
    ) return;
    workflow = targetArgument(target, payload.workflowName);
  } else {
    if (
      !authorizeAnyOrReject(
        socket,
        requestId,
        principal,
        "read",
        "data",
        ctx,
      )
    ) return;
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createDataListDeps(
      ctx.repoDir,
      ctx.datastoreResolver,
      ctx.repoContext.unifiedDataRepo,
      undefined,
      ctx.repoContext.workflowRepo,
      ctx.repoContext.definitionRepo,
      undefined,
      {
        runArtifactCatalog: ctx.repoContext.catalogStore,
        sameNameCatalog: ctx.repoContext.catalogStore,
      },
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      dataList(libCtx, deps, {
        modelIdOrName: model?.idOrName ?? payload.modelIdOrName,
        byId: model?.byId,
        expectedName: model?.expectedName,
        requestedName,
        recordedOwner,
        modelType: readType,
        canReadOwner: ownerReadCheck(socket, ctx, principal),
        workflowName: workflow?.idOrName ?? payload.workflowName,
        workflowById: workflow?.byId,
        expectedWorkflowName: workflow?.expectedName,
        runId: payload.runId,
        typeFilter: payload.typeFilter,
      }),
      {
        resolving: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new LibSwampStreamError(e.error);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    if (!result) {
      sendError(socket, requestId, "not_found", "No data found");
      return;
    }

    if (resourceName === "*") {
      const listData = result as {
        modelId?: string;
        modelName?: string;
        modelType?: string;
        groups?: Array<{ type: string; items: RecordedOwner[] }>;
        total?: number;
      };
      const canonical = canonicalResources(ctx);
      if (listData.modelName) {
        const owner: RecordedOwner = {
          modelId: listData.modelId ?? "",
          modelName: listData.modelName,
          modelType: listData.modelType ?? "",
        };
        const filtered = await filterByResources(
          [owner],
          (item) => canonical.dataOwners(item),
          socket,
          principal,
          "read",
          ctx,
        );
        if (filtered.length === 0) {
          sendError(socket, requestId, "not_found", "No data found");
          return;
        }
      } else if (listData.groups) {
        let total = 0;
        for (const group of listData.groups) {
          group.items = await filterByResources(
            group.items,
            (item) => canonical.dataOwners(item),
            socket,
            principal,
            "read",
            ctx,
          );
          total += group.items.length;
        }
        listData.groups = listData.groups.filter((g) => g.items.length > 0);
        listData.total = total;
      }
    }

    send(socket, {
      type: "data.list",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "data_list_failed",
      message,
      clientErrorDetails(error),
    );
  }
}

export async function handleDataSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: DataSearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "data",
      ctx,
    )
  ) return;
  // a named behavior is authorized before it is looked up, as report.search does
  if (payload?.model) {
    const target = await resolveModelTarget(
      ctx.repoContext.definitionRepo,
      payload.model,
      "data",
    );
    if (
      !authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        payload.model,
        "data",
        ctx,
        "data_search_failed",
      )
    ) return;
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const definitionRepo = ctx.repoContext.definitionRepo;
    const dataQueryService = ctx.repoContext.dataQueryService;
    const catalogStore = ctx.repoContext.catalogStore;
    const canonical = canonicalResources(ctx);

    const deps: DataSearchDeps = {
      findLatestItems: () =>
        findLatestItemsFromCatalog(dataQueryService, catalogStore),
      findDefinitionByIdOrName: (idOrName) =>
        findDefinitionByIdOrName(definitionRepo, idOrName),
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      dataSearch(libCtx, deps, {
        query: payload?.query,
        type: payload?.type,
        lifetime: payload?.lifetime,
        lifecycle: payload?.lifecycle,
        ownerType: payload?.ownerType,
        workflow: payload?.workflow,
        model: payload?.model,
        contentType: payload?.contentType,
        since: payload?.since,
        output: payload?.output,
        run: payload?.run,
        streaming: payload?.streaming,
        tags: payload?.tags,
        limit: payload?.limit ?? 50,
        ...(ctx.authConfig.mode === "none" ? {} : {
          include: resourceReadability(
            (item: RecordedOwner) => canonical.dataOwners(item),
            socket,
            principal,
            "read",
            ctx,
          ),
        }),
      }),
      {
        resolving: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    const data = result ?? { results: [], total: 0 };

    send(socket, {
      type: "data.search",
      id: requestId,
      payload: { data },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "data_search_failed", message);
  }
}

export async function handleDataVersions(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataVersionsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const requested = requestedModelType(
    socket,
    requestId,
    payload.modelType,
    "data_versions_failed",
  );
  if (!requested.ok) return;
  const target = await resolveDataTarget(
    ctx,
    payload.modelIdOrName,
    requested.modelType,
  );
  const recorded = await authorizeRecordedOwner(
    socket,
    ctx,
    requestId,
    principal,
    target,
    payload.modelIdOrName,
    payload.dataName,
    "data_versions_failed",
    requested.modelType,
  );
  if (recorded.kind === "refused") return;
  let requestedName: string | undefined;
  let readType = payload.modelType;
  let model:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let recordedOwner: RecordedOwner | undefined;
  if (recorded.kind === "owner") {
    recordedOwner = recorded.owner;
  } else {
    if (
      !authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        payload.modelIdOrName,
        "data",
        ctx,
        "data_versions_failed",
      )
    ) return;
    model = targetArgument(target, payload.modelIdOrName);
    requestedName = requestedNameOf(
      target,
      payload.modelIdOrName,
      payload.modelType,
    );
    readType = resolvedTypeOf(target, payload.modelType);
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createDataVersionsDeps(
      ctx.repoDir,
      ctx.datastoreResolver,
      ctx.repoContext.unifiedDataRepo,
      ctx.repoContext.definitionRepo,
      undefined,
      { sameNameCatalog: ctx.repoContext.catalogStore },
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      dataVersions(libCtx, deps, {
        modelIdOrName: model?.idOrName ?? payload.modelIdOrName,
        byId: model?.byId,
        expectedName: model?.expectedName,
        requestedName,
        recordedOwner,
        dataName: payload.dataName,
        modelType: readType,
        canReadOwner: ownerReadCheck(socket, ctx, principal),
      }),
      {
        resolving: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new LibSwampStreamError(e.error);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    if (!result) {
      sendError(socket, requestId, "not_found", "Data not found");
      return;
    }

    send(socket, {
      type: "data.versions",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "data_versions_failed",
      message,
      clientErrorDetails(error),
    );
  }
}

export async function handleDataDelete(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataDeletePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const requested = requestedModelType(
    socket,
    requestId,
    payload.modelType,
    "data_delete_failed",
  );
  if (!requested.ok) return;
  const resolved = await resolveDataTarget(
    ctx,
    payload.modelIdOrName,
    requested.modelType,
  );
  // deleting a restricted model's data needs admin
  const { action, resolution: target } = restrictedModelAuthorization(
    resolved,
    "write",
    ctx.authConfig.restrictedModelTypes,
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      action,
      target,
      payload.modelIdOrName,
      "data",
      ctx,
      "data_delete_failed",
    )
  ) return;
  const grantRefusal = grantHistoryRefusal(target);
  if (grantRefusal) {
    sendError(socket, requestId, "data_delete_failed", grantRefusal);
    return;
  }
  const model = targetArgument(target, payload.modelIdOrName);
  const requestedName = requestedNameOf(
    target,
    payload.modelIdOrName,
    payload.modelType,
  );
  const readType = resolvedTypeOf(target, payload.modelType);

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createDataDeleteDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.unifiedDataRepo,
          ctx.repoContext.definitionRepo,
          { sameNameCatalog: ctx.repoContext.catalogStore },
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          dataDelete(libCtx, deps, {
            modelIdOrName: model.idOrName,
            byId: model.byId,
            expectedName: model.expectedName,
            requestedName,
            modelType: readType,
            canReadOwner: ownerReadCheck(socket, ctx, principal),
            dataName: payload.dataName,
            version: payload.version,
            force: payload.force,
          }),
          {
            deleting: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        if (!result) {
          sendError(socket, requestId, "not_found", "Data not found");
          return;
        }

        send(socket, {
          type: "data.delete",
          id: requestId,
          payload: { data: result },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "data_delete_failed", message);
      }
    },
  );
}

export async function handleDataRename(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataRenamePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const requested = requestedModelType(
    socket,
    requestId,
    payload.modelType,
    "data_rename_failed",
  );
  if (!requested.ok) return;
  const resolved = await resolveDataTarget(
    ctx,
    payload.modelIdOrName,
    requested.modelType,
  );
  // renaming a restricted model's data needs admin
  const { action, resolution: target } = restrictedModelAuthorization(
    resolved,
    "write",
    ctx.authConfig.restrictedModelTypes,
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      action,
      target,
      payload.modelIdOrName,
      "data",
      ctx,
      "data_rename_failed",
    )
  ) return;
  const grantRefusal = grantHistoryRefusal(target);
  if (grantRefusal) {
    sendError(socket, requestId, "data_rename_failed", grantRefusal);
    return;
  }
  const model = targetArgument(target, payload.modelIdOrName);
  const requestedName = requestedNameOf(
    target,
    payload.modelIdOrName,
    payload.modelType,
  );
  const readType = resolvedTypeOf(target, payload.modelType);

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createDataRenameDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.unifiedDataRepo,
          ctx.repoContext.definitionRepo,
          { sameNameCatalog: ctx.repoContext.catalogStore },
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          dataRename(libCtx, deps, {
            modelIdOrName: model.idOrName,
            byId: model.byId,
            expectedName: model.expectedName,
            requestedName,
            modelType: readType,
            canReadOwner: ownerReadCheck(socket, ctx, principal),
            oldName: payload.oldName,
            newName: payload.newName,
          }),
          {
            renaming: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        if (!result) {
          sendError(
            socket,
            requestId,
            "rename_failed",
            "Rename operation failed",
          );
          return;
        }

        send(socket, {
          type: "data.rename",
          id: requestId,
          payload: { data: result },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "data_rename_failed", message);
      }
    },
  );
}

export async function handleSummarise(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: SummarisePayload,
): Promise<void> {
  // summarises models, workflows and their data across the repository, so it
  // needs read on every resource of each kind
  for (const kind of ["model", "workflow", "data"] as const) {
    if (
      !authorizeAllOrReject(socket, requestId, principal, "read", kind, ctx)
        .allowed
    ) return;
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createSummariseDeps({
      outputRepo: ctx.repoContext.outputRepo,
      workflowRunRepo: ctx.repoContext.workflowRunRepo,
      dataRepo: ctx.repoContext.unifiedDataRepo,
      definitionRepo: ctx.repoContext.definitionRepo,
      workflowRepo: ctx.repoContext.workflowRepo,
    });

    const sinceLabel = payload?.since ?? "7d";
    const durationMs = parseDuration(sinceLabel);
    const cutoffDate = new Date(Date.now() - durationMs);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      summarise(libCtx, deps, {
        since: cutoffDate,
        sinceLabel,
        limit: payload?.limit,
      }),
      {
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      },
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "summarise",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "summarise_failed", message);
  }
}

export async function handleDataGc(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataGcPayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // reaches every data resource, so any deny for it refuses
  if (
    !authorizeAllOrReject(socket, requestId, principal, "write", "data", ctx)
      .allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createDataGcDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.markDirty,
        );

        // re-read so a retention edited while serve runs applies
        const marker = await new RepoMarkerRepository().read(
          RepoPath.create(ctx.repoDir),
        );
        const dataRetentionMs = RetentionPolicy.fromConfig(
          marker?.garbageCollection,
        ).retentionMs("data");

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          dataGc(libCtx, deps, {
            dryRun: payload?.dryRun ?? false,
            dataRetentionMs,
          }),
          {
            collecting: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(
            socket,
            requestId,
            "cancelled",
            "Operation was cancelled",
          );
          return;
        }

        send(socket, {
          type: "data.gc",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "data_gc_failed", message);
      }
    },
  );
}

export async function handleDataPrune(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DataPrunePayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // reaches every data resource, so any deny for it refuses
  if (
    !authorizeAllOrReject(socket, requestId, principal, "write", "data", ctx)
      .allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const workflowSources = {
          extensionWorkflowRepo: ctx.repoContext.extensionWorkflowRepo,
          lockfilePath: await resolveLockfilePath(
            ctx.repoDir,
            ctx.datastoreResolver,
          ),
        };
        const deps = createDataPruneDeps(
          ctx.repoDir,
          workflowSources,
          ctx.datastoreResolver,
          ctx.repoContext.unifiedDataRepo,
          ctx.repoContext.definitionRepo,
          ctx.repoContext.dataRecorders?.(
            principal === null
              ? {}
              : { throughServe: true, principal: principalToString(principal) },
          ),
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          dataPrune(libCtx, deps, {
            dryRun: payload?.dryRun ?? false,
            includeOthers: payload?.includeOthers ?? false,
          }),
          {
            collecting: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "data.prune",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "data_prune_failed", message);
      }
    },
  );
}

export async function handleRunGc(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: RunGcPayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // reaches every data resource, so any deny for it refuses
  if (
    !authorizeAllOrReject(socket, requestId, principal, "write", "data", ctx)
      .allowed
  ) return;
  // A caller's own cut-off can delete a guarded run's record, which a forwarded
  // first record could then replace; the configured policy is serve's own.
  if (
    ctx.repoContext.takesForwardedRunRecords === true &&
    payload?.dryRun !== true &&
    (payload?.workflowRunRetentionDays !== undefined ||
      payload?.outputRetentionDays !== undefined) &&
    !authorizeAllOrReject(
      socket,
      requestId,
      principal,
      "admin",
      "workflow",
      ctx,
    )
      .allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createRunGcDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.markDirty,
          ctx.repoContext.signalWaits,
          ctx.repoContext.continuationClaims?.store,
          serveAutoDefinitionRetentionSources(
            ctx.repoContext,
            ctx.datastoreConfig,
          ),
          ctx.repoContext.workflowRepo,
        );

        const marker = await new RepoMarkerRepository().read(
          RepoPath.create(ctx.repoDir),
        );
        // resolved once: the ID found here is the one collected and reported
        const workflow = payload?.workflow === undefined
          ? undefined
          : await findWorkflowByIdOrName(
            ctx.repoContext.workflowRepo,
            payload.workflow,
          );
        if (payload?.workflow !== undefined && !workflow) {
          sendError(
            socket,
            requestId,
            "run_gc_failed",
            runGcWorkflowNotFoundMessage(payload.workflow),
          );
          return;
        }
        const gcInput = {
          ...resolveRunGcInput(payload, marker?.garbageCollection),
          ...(workflow
            ? { workflow: { id: workflow.id, name: workflow.name } }
            : {}),
        };

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          runGc(libCtx, deps, gcInput),
          {
            collecting: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(
            socket,
            requestId,
            "cancelled",
            "Operation was cancelled",
          );
          return;
        }

        send(socket, {
          type: "run.gc",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "run_gc_failed", message);
      }
    },
  );
}
