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

import type { ModelMethodRunInput } from "../../libswamp/models/run.ts";
import {
  adminDefinedTypes,
  approveAdminDefinition,
  definitionWriteRestrictions,
  endApproval,
  endApprovalOfChanged,
} from "../admin_defined_types.ts";
import { isPolicyModelType } from "../../domain/models/control_plane_types.ts";
import {
  INTEGRATION_DATA_NAME,
  INTEGRATION_MODEL_TYPE,
  integrationDefinitionId,
  IntegrationSchema,
} from "../../domain/models/access/integration_model.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { listWorkflows } from "../../domain/workflows/workflow_listing.ts";
import {
  isControlPlaneModelType,
  isIntegrationModelType,
} from "../../domain/models/control_plane_types.ts";
import { controlPlaneRecordResource } from "../../domain/access/control_plane_records.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createModelCreateDeps,
  modelCreate,
} from "../../libswamp/models/create.ts";
import {
  createModelDeleteDeps,
  modelDelete,
  modelDeletePreview,
} from "../../libswamp/models/delete.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../../libswamp/models/lifecycle_set.ts";
import {
  createModelLifecycleHistoryDeps,
  modelLifecycleHistory,
} from "../../libswamp/models/lifecycle_history.ts";
import {
  createModelEditDeps,
  modelEdit,
  type ModelEditTarget,
} from "../../libswamp/models/edit.ts";
import {
  createModelEvaluateDeps,
  modelEvaluate,
} from "../../libswamp/models/evaluate.ts";
import { createModelGetDeps, modelGet } from "../../libswamp/models/get.ts";
import {
  createModelMethodDescribeDeps,
  modelMethodDescribe,
} from "../../libswamp/models/method_describe.ts";
import {
  createModelMethodHistoryLogsDeps,
  modelMethodHistoryLogs,
} from "../../libswamp/models/method_history_logs.ts";
import {
  createModelOutputDataDeps,
  modelOutputData,
} from "../../libswamp/models/output_data.ts";
import {
  createModelOutputGetDeps,
  modelOutputGet,
} from "../../libswamp/models/output_get.ts";
import {
  createModelOutputLogsDeps,
  modelOutputLogs,
} from "../../libswamp/models/output_logs.ts";
import {
  createModelValidateDeps,
  modelValidate,
} from "../../libswamp/models/validate.ts";
import {
  createTypeDescribeDeps,
  typeDescribe,
} from "../../libswamp/types/describe.ts";
import { isSwampError } from "../../libswamp/errors.ts";
import {
  modelMethodRun,
  type ResolvedBehavior,
} from "../../libswamp/models/run.ts";
import {
  currentDiagnosticTally,
  observeDiagnosticPhase,
  withDiagnosticArea,
} from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  modelOutputSearch,
  type ModelOutputSearchData,
  type ModelOutputSearchDeps,
  type ModelOutputSearchItem,
  type ModelOutputSearchModel,
} from "../../libswamp/models/output_search.ts";
import {
  modelUsageSummary,
  type ModelUsageSummaryData,
  type ModelUsageSummaryDeps,
} from "../../libswamp/models/usage_summary.ts";
import {
  type NamedWorkflow,
  nestedRunReadDecider,
} from "./nested_run_redaction.ts";
import {
  filterModelSearchItems,
  modelSearch,
  type ModelSearchDeps,
  type ModelSearchItem,
} from "../../libswamp/models/search.ts";
import {
  createLifecycleStatesDeps,
  lifecycleTypes,
  lookUpLifecycleStates,
} from "../../libswamp/models/lifecycle_states.ts";
import { createCurrentWorkspaceLookup } from "../../libswamp/workspace/current_workspace.ts";
import {
  resolveOutputIdReference,
  resolveOutputReference,
} from "../../libswamp/models/output_reference.ts";
import {
  typeSearch,
  type TypeSearchDeps,
} from "../../libswamp/types/search.ts";
import {
  createModelMethodRunDeps,
  createRecordLock,
  createStepLockHook,
  refreshCatalogAfterLockPull,
} from "../deps.ts";
import { withRunSyncGate, withSharedSyncGate } from "../sync_gate.ts";
import { createCommandTelemetry } from "../telemetry.ts";
import { serializeEvent } from "../serializer.ts";
import type {
  ModelCreatePayload,
  ModelDeletePayload,
  ModelEditPayload,
  ModelEvaluatePayload,
  ModelGetPayload,
  ModelLifecycleHistoryPayload,
  ModelLifecycleSetPayload,
  ModelMethodDescribePayload,
  ModelMethodHistoryGetPayload,
  ModelMethodHistoryLogsPayload,
  ModelMethodHistorySearchPayload,
  ModelMethodRunPayload,
  ModelOutputDataInPartsPayload,
  ModelOutputGetPayload,
  ModelOutputLogsPayload,
  ModelOutputSearchPayload,
  ModelSearchPayload,
  ModelTypeDescribePayload,
  ModelTypeSearchPayload,
  ModelUsageSummaryPayload,
  ModelValidatePayload,
} from "../protocol.ts";
import { contentPieces } from "../data_get_parts.ts";
import {
  type DefinitionLookupResult,
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
  findDefinitionsByIdGlobal,
} from "../../domain/models/model_lookup.ts";
import {
  behaviorRunResource,
  methodRunCheck,
} from "./method_run_authorization.ts";
import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import type { Action } from "../../domain/access/action.ts";
import {
  createDefinitionId,
  type Definition,
} from "../../domain/definitions/definition.ts";
import {
  acquireModelLocks,
  acquirePublishLocksOrDefer,
  type ModelLockResult,
  pullModelsUnlocked,
  runUnderModelLocks,
} from "../../cli/repo_context.ts";
import {
  type MethodRunLockMode,
  methodRunLockMode,
} from "../../libswamp/models/method_run_lock_mode.ts";
import {
  extractTraceContext,
  runWithParentTrace,
} from "../../infrastructure/tracing/mod.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type Principal,
  principalToString,
} from "../../domain/access/principal.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { resolveModelType } from "../../domain/extensions/extension_auto_resolver.ts";
import {
  canonicalKeyPath,
  dataArgumentKeys,
  definitionInputsReadAsData,
  dottedKeyPath,
  type KeyPath,
  omitKeyPaths,
} from "../../domain/models/data_field_extractor.ts";
import { UserError } from "../../domain/errors.ts";
import { RegistryCapacityError } from "../active_run_registry.ts";
import { RunEventBuffer } from "../run_event_buffer.ts";
import { deleteActiveRun, writeActiveRun } from "../active_run_tracker.ts";
import {
  accessCallerOf,
  authorizeAnyOrReject,
  authorizeOrReject,
  authorizeRetag,
  checkedInitiator,
  clientErrorDetails,
  confirmRunReplicated,
  type ConnectionContext,
  creationTagResources,
  exceptionTypeForClient,
  filterByResources,
  getConnectionClient,
  handlerLibSwampContext,
  isAdminOnlyModelType,
  isAllowed,
  isAppRequestId,
  isAuthorized,
  isCeilinged,
  LibSwampStreamError,
  linkedInitiator,
  lockTimeoutErrorForClient,
  pushChangedToRemote,
  recordAuditedDetail,
  recordAuditedResource,
  refusedAdmission,
  rejectEditWithoutContent,
  resourceDecider,
  resourceReadability,
  runFailureForClient,
  sanitizeErrorForClient,
  send,
  sendError,
  socketAuthority,
  subscribeUntilDetach,
  wasRequestErrored,
} from "./shared.ts";
import { DRAINING_RETRY_AFTER_SECONDS } from "../serve_admission.ts";
import { requestRunVaultScope } from "../run_vault_access_policy.ts";
import { runGeneratorWithVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import {
  authorizeReferenceAccess,
  authorizeResolved,
  type CanonicalResources,
  canonicalResources,
  grantHistoryRefusal,
  modelAccessResource,
  recordedRunModel,
  resolveModelTarget,
  resolveOutputAccess,
  type ResourceResolution,
  restrictedModelAuthorization,
  targetArgument,
  unresolvedAccessResource,
} from "./resource_resolution.ts";
import {
  runInRootUnitOfWork,
  servesV3Datastore,
} from "../../infrastructure/persistence/repo_unit_of_work.ts";
import {
  mapBounded,
  TimeSlice,
} from "../../infrastructure/persistence/scan_permits.ts";
import { containedLogFileReader } from "./log_file_containment.ts";
import {
  DataVersionConflictError,
  isUnpublishedDataError,
  type WrittenVersion,
} from "../../domain/datastore/datastore_sync_service.ts";
import {
  analyzeContentExpressions,
  definitionRetargetSourcesChanged,
  expressionsAddedByEdit,
} from "../../domain/expressions/expression_references.ts";
import { containsVaultExpression } from "../../domain/expressions/expression_evaluation_service.ts";
import { extractExpressions } from "../../domain/expressions/expression_parser.ts";
import {
  authorizeExpressionReferences,
  authorizeRunInputExpressions,
  shown,
} from "./expression_reference_authorization.ts";

const logger = getSwampLogger(["serve", "connection"]);

const DEFAULT_BUFFER_CAPACITY = 10_000;

type PublishedModel = { modelType: string; modelId: string };

/**
 * a direct type execution can rewrite an existing definition's global arguments
 * whatever the method, so it always locks for the run
 */
async function runLockMode(
  ctx: ConnectionContext,
  target: MethodRunTarget,
  modelType: string,
  methodName: string,
): Promise<MethodRunLockMode> {
  if (target.run !== undefined) return "run";
  return await methodRunLockMode({
    modelType,
    methodName,
    config: ctx.datastoreConfig,
    syncService: ctx.syncService,
    repoContext: ctx.repoContext,
    teamMode: servesV3Datastore(ctx.repoContext),
  });
}

async function pullBeforeUnlockedRun(
  ctx: ConnectionContext,
  model: PublishedModel,
): Promise<void> {
  const synced = await pullModelsUnlocked(
    ctx.datastoreConfig,
    [model],
    ctx.repoDir,
    ctx.syncService,
    { wrapSync: (fn, kind) => withRunSyncGate(ctx.syncGate, fn, kind) },
  );
  if (synced) ctx.repoContext.catalogStore.invalidate();
}

/**
 * a read or list run's lock pulls the model, publishes what the run wrote,
 * refuses versions another clone wrote meanwhile, then releases; the client
 * already has its result, so a failure is logged
 */
async function publishUnlockedRun(
  ctx: ConnectionContext,
  model: PublishedModel,
  written: readonly WrittenVersion[],
): Promise<void> {
  if (written.length === 0) return;
  let publishLocks: ModelLockResult | undefined;
  try {
    // when another run holds the lock, the next run that takes it on this host
    // publishes what this one wrote
    publishLocks = await acquirePublishLocksOrDefer(
      ctx.datastoreConfig,
      model,
      written,
      ctx.repoDir,
      ctx.syncService,
      ctx.repoContext.catalogStore,
      {
        wrapSync: (fn, kind) => withRunSyncGate(ctx.syncGate, fn, kind),
        repoContext: ctx.repoContext,
      },
    );
  } catch (error) {
    logger.warn(
      "Failed to lock {modelType}/{modelId} to publish its data: {error}",
      {
        ...model,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return;
  }
  if (publishLocks === undefined) {
    logger.info(
      "{modelType}/{modelId} is locked by another run; its next run on this host publishes this run's data",
      { ...model },
    );
    return;
  }
  let pushFailure: { error: unknown } | undefined;
  try {
    await publishLocks.pushWritten(written);
  } catch (error) {
    let cause: unknown = error;
    if (error instanceof DataVersionConflictError) {
      // the run's work is done, as the CLI warns for a read or list run; a
      // failure publishing the rest is logged below
      cause = error.publishFailure;
      logger.warn(
        "Another swamp process wrote {versions} of behavior {model} while this run was running: the datastore keeps that copy, and this host now holds it in place of this run's",
        {
          versions: error.versions.map((v) =>
            `${v.dataName} version ${v.version}`
          ).join(", "),
          model: `${model.modelType}/${model.modelId}`,
        },
      );
    }
    if (cause === undefined) {
      // only the conflict: the rest of the run's data was published
    } else if (isUnpublishedDataError(cause)) {
      pushFailure = { error: cause };
    } else {
      logger.error(
        "Failed to publish the data of {modelType}/{modelId}: {error}",
        {
          ...model,
          error: cause instanceof Error ? cause.message : String(cause),
        },
      );
    }
  }
  await releaseModelLocks(publishLocks, pushFailure);
}

interface MethodRunTarget {
  definition: DefinitionLookupResult | null;
  resource: AccessResource;
  modelIdOrName: string;
  byId: boolean;
  expectedName?: string;
  resourceId?: string;
  /**
   * a direct type execution acts on the definition `definitionName` names,
   * which a request may set apart from `modelIdOrName`; absent on the standard
   * path
   */
  run?: { definition: DefinitionLookupResult | null; resource: AccessResource };
}

/** the audit log shows what changed; the credential's hash never appears here */
function integrationAuditDetail(run: unknown): string | undefined {
  const artifacts = (run as {
    dataArtifacts?: readonly { name: string; attributes?: unknown }[];
  }).dataArtifacts;
  const parsed = IntegrationSchema.safeParse(
    artifacts?.find((artifact) => artifact.name === INTEGRATION_DATA_NAME)
      ?.attributes,
  );
  if (!parsed.success) return undefined;
  const { state, ceilingDigest, previousCeilingDigest } = parsed.data;
  return `state=${state} ceiling=${ceilingDigest}${
    previousCeilingDigest ? ` previous=${previousCeilingDigest}` : ""
  }`;
}

/** on both run paths: the audit names what changed, and the reply waits for it */
function integrationRunNotes(
  socket: WebSocket,
  requestId: string,
  ctx: ConnectionContext,
  target: MethodRunTarget,
  payload: { typeArg?: string },
) {
  const isIntegrationRun = isIntegrationModelType(
    executedDefinition(target)?.type.normalized ?? payload.typeArg ?? "",
  );
  return {
    note(run: unknown): void {
      if (!isIntegrationRun) return;
      const detail = integrationAuditDetail(run);
      if (detail) recordAuditedDetail(socket, requestId, detail);
    },
    async settle(): Promise<void> {
      if (isIntegrationRun) await ctx.integrationDirectory?.reload();
    },
  };
}

function executedDefinition(
  target: MethodRunTarget,
): DefinitionLookupResult | null {
  return target.run ? target.run.definition : target.definition;
}

/**
 * a first register has no definition to lock, so it locks the id's deterministic
 * record: two registers of one id then serialize and the second is refused
 */
async function firstIntegrationRegisterLock(
  payload: ModelMethodRunPayload,
): Promise<{ modelType: string; modelId: string } | undefined> {
  if (
    payload.methodName !== "register" ||
    payload.typeArg === undefined ||
    payload.definitionName === undefined ||
    !isIntegrationModelType(payload.typeArg)
  ) return undefined;
  return {
    modelType: INTEGRATION_MODEL_TYPE.normalized,
    modelId: await integrationDefinitionId(payload.definitionName),
  };
}

/**
 * an app's run names the types its grant pinned; a definition of any other type
 * under that name is refused, so a listed name cannot reach `command/shell`
 */
function expectedTypeRefusal(
  payload: ModelMethodRunPayload,
  target: MethodRunTarget,
): string | null {
  if (payload.expectedType === undefined) return null;
  const expected =
    (typeof payload.expectedType === "string"
      ? [payload.expectedType]
      : payload.expectedType).map(normalizedTypeOrRaw);
  const acting = target.run ? target.run.definition : target.definition;
  const actual = acting
    ? acting.type.normalized
    : payload.typeArg !== undefined
    ? normalizedTypeOrRaw(payload.typeArg)
    : null;
  if (actual !== null && expected.includes(actual)) return null;
  const allowed = expected.join(" or ");
  return actual === null
    ? `${payload.modelIdOrName} is not a ${allowed} this run may act on.`
    : `${payload.modelIdOrName} is a ${actual}, not the ${allowed} this run may act on.`;
}

/**
 * the standard path authorizes the model's canonical name and full fields and
 * runs by id; a direct type execution may create its definition, so it runs by
 * name and authorizes name, type and acted-on definition
 */
async function resolveMethodRunTarget(
  ctx: ConnectionContext,
  payload: ModelMethodRunPayload,
): Promise<MethodRunTarget> {
  const definition = await findDefinitionByIdOrName(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
  );
  const methodName = payload.methodName;
  if (payload.typeArg && payload.definitionName) {
    // a definition not created yet has the tags it would get; an
    // existing one's fields are its own, even for a control-plane type whose
    // access resource names the type instead
    const fields: Record<string, unknown> = definition
      ? {
        name: definition.definition.name,
        modelType: definition.type.normalized,
        tags: definition.definition.tags ?? {},
      }
      : {
        name: payload.modelIdOrName,
        modelType: normalizedTypeOrRaw(payload.typeArg),
        tags: { ...payload.definitionTags },
      };
    // the definition the run acts on is the one definitionName names,
    // authorized by canonical name and fields if it exists, else by the name to
    // be created; the run fails if its lookup finds anything else
    const runDefinition = await findDefinitionByIdOrName(
      ctx.repoContext.definitionRepo,
      payload.definitionName,
    );
    const created = payload.definitionName;
    const runResource: AccessResource = runDefinition
      ? modelAccessResource(runDefinition)
      : {
        kind: "model",
        name: created,
        fields: {
          name: created,
          modelType: normalizedTypeOrRaw(payload.typeArg),
          tags: { ...payload.definitionTags },
        },
      };
    return {
      definition,
      resource: {
        kind: "model",
        name: payload.modelIdOrName,
        fields: { ...fields, methodName },
      },
      modelIdOrName: payload.modelIdOrName,
      byId: false,
      resourceId: runDefinition?.definition.id,
      run: {
        definition: runDefinition,
        resource: {
          ...runResource,
          fields: { ...runResource.fields, methodName },
        },
      },
    };
  }
  const resolution: ResourceResolution = definition
    ? {
      status: "found",
      resource: modelAccessResource(definition),
      id: definition.definition.id,
      name: definition.definition.name,
    }
    : {
      status: "missing",
      resource: unresolvedAccessResource("model", payload.modelIdOrName),
    };
  const { idOrName, byId, expectedName } = targetArgument(
    resolution,
    payload.modelIdOrName,
  );
  return {
    definition,
    resource: behaviorRunResource(
      definition,
      payload.modelIdOrName,
      methodName,
    ),
    modelIdOrName: idOrName,
    byId,
    expectedName,
    resourceId: definition?.definition.id,
  };
}

/** the lock of the behavior a direct run created, or found another run had */
async function acquireResolvedLock(
  ctx: ConnectionContext,
  behavior: ResolvedBehavior,
): Promise<ModelLockResult> {
  const locks = await createRecordLock(
    ctx.repoDir,
    ctx.repoContext,
    ctx.datastoreConfig,
    ctx.syncService,
    ctx.syncGate,
  )(behavior.modelType, behavior.modelId);
  if (locks.synced) {
    await refreshCatalogAfterLockPull(
      locks,
      ctx.repoContext.dataQueryService,
      ctx.repoContext.catalogStore,
    );
  }
  return locks;
}

/**
 * a release error replaces the push error, as the combined push-then-release in
 * a `finally` did
 */
async function releaseModelLocks(
  modelLocks: ModelLockResult,
  pushFailure: { error: unknown } | undefined,
): Promise<void> {
  let failure = pushFailure;
  if (isUnpublishedDataError(pushFailure?.error)) {
    // the client got its result before the push; the loss is logged only
    logger.error("{message}", { message: pushFailure.error.message });
    failure = undefined;
  }
  try {
    await modelLocks.release();
  } catch (error) {
    failure = { error };
  }
  if (failure !== undefined) {
    logger.warn("Failed to release locks: {error}", {
      error: failure.error instanceof Error
        ? failure.error.message
        : String(failure.error),
    });
  }
}

function authorizeMethodRun(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  payload: ModelMethodRunPayload,
  target: MethodRunTarget,
  ctx: ConnectionContext,
): boolean {
  const restricted = ctx.authConfig.restrictedModelTypes;
  if (
    isAdminOnlyModelType(
      payload.typeArg,
      target.definition?.type.normalized,
      restricted,
    ) ||
    isAdminOnlyModelType(
      undefined,
      target.run?.definition?.type.normalized,
      restricted,
    )
  ) {
    // judged on the requested model's fields and, for a direct type execution,
    // on those of the definition it acts on, so a condition on the record's
    // name applies
    const check = methodRunCheck(target.resource, true);
    const runCheck = target.run && methodRunCheck(target.run.resource, true);
    return authorizeOrReject(
      socket,
      requestId,
      principal,
      check.action,
      check.resource,
      ctx,
    ).allowed &&
      (!runCheck ||
        authorizeOrReject(
          socket,
          requestId,
          principal,
          runCheck.action,
          runCheck.resource,
          ctx,
        ).allowed);
  }
  const check = methodRunCheck(target.resource, false);
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      check.action,
      check.resource,
      ctx,
    )
      .allowed
  ) return false;
  if (payload.typeArg) {
    const executionTarget = ModelType.create(payload.typeArg).normalized;
    // a type carries no tags; every resource field is present so a conditional
    // deny decides on it rather than failing closed
    if (
      !authorizeOrReject(socket, requestId, principal, "run", {
        kind: "model",
        name: executionTarget,
        fields: {
          name: executionTarget,
          modelType: executionTarget,
          tags: {},
          methodName: payload.methodName,
        },
      }, ctx).allowed
    ) return false;
  }
  // last, so the requested model and the type are reported first
  if (target.run) {
    if (
      !authorizeOrReject(
        socket,
        requestId,
        principal,
        "run",
        target.run.resource,
        ctx,
      ).allowed
    ) return false;
    recordAuditedResource(
      socket,
      requestId,
      "model",
      target.run.resource.name,
      ctx,
    );
  }
  return true;
}

/**
 * a direct run may proceed on a definition other than the one authorized
 * (renamed in between, or created concurrently) only if judged as its own
 * target would be, and as admin for restricted or control-plane types
 */
function resolvedRunAllowed(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  methodName: string,
  found: DefinitionLookupResult,
  ctx: ConnectionContext,
): boolean {
  const resource = modelAccessResource(found);
  const fields = { ...resource.fields, methodName };
  return isAdminOnlyModelType(
      undefined,
      found.type.normalized,
      ctx.authConfig.restrictedModelTypes,
    )
    ? isAuthorized(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields,
    }, ctx)
    : isAuthorized(socket, requestId, principal, "run", {
      ...resource,
      fields,
    }, ctx);
}

function isAccessAdmin(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  ctx: ConnectionContext,
  of?: AccessResource,
): boolean {
  return isAuthorized(
    socket,
    requestId,
    principal,
    "admin",
    { kind: "access", name: "*", fields: of?.fields ?? {} },
    ctx,
  );
}

function directRunSaves(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  ctx: ConnectionContext,
): Required<
  Pick<
    ModelMethodRunInput,
    "authorizeDefinitionSave" | "authorizeRunOnlyArgs" | "definitionSaved"
  >
> {
  const adminDefined = adminDefinedTypes();
  // decided as model.create and model.edit are, whatever run allowed
  const maySetArguments = async (type: ModelType, definition: Definition) => {
    const resource = modelAccessResource({ definition, type });
    if (
      await adminDefined(type.normalized) ||
      isAdminOnlyModelType(
        undefined,
        type.normalized,
        ctx.authConfig.restrictedModelTypes,
      )
    ) {
      return {
        byAdmin: true,
        allowed: isAccessAdmin(socket, requestId, principal, ctx, resource),
      };
    }
    return {
      byAdmin: false,
      allowed: isAuthorized(
        socket,
        requestId,
        principal,
        "write",
        resource,
        ctx,
      ),
    };
  };
  return {
    // nothing is saved, but the run still uses settings its author did not pick
    authorizeRunOnlyArgs: async (type, definition) =>
      (await maySetArguments(type, definition)).allowed,
    authorizeDefinitionSave: async (type, definition, created) => {
      const { byAdmin, allowed } = await maySetArguments(type, definition);
      const resource = modelAccessResource({ definition, type });
      return allowed &&
        (byAdmin || !created ||
          creationTagResources(resource, definition.tags).every((tagged) =>
            isAuthorized(socket, requestId, principal, "tag", tagged, ctx)
          ));
    },
    definitionSaved: (type, definition) =>
      approveAdminDefinition(
        ctx,
        type.normalized,
        definition,
        adminDefined,
        () =>
          isAccessAdmin(
            socket,
            requestId,
            principal,
            ctx,
            modelAccessResource({ definition, type }),
          ),
      ),
  };
}

/**
 * the places in the inputs that are data: the caller's dataInputKeys and values
 * for arguments the type marks data. The run is handed exactly these, so what
 * authorization skips is never evaluated; an unknown type skips nothing
 */
async function runDataInputPaths(
  payload: ModelMethodRunPayload,
  target: MethodRunTarget,
): Promise<KeyPath[]> {
  const paths = (payload.dataInputKeys ?? []).map((key) => {
    const canonical = canonicalKeyPath(
      payload.inputs ?? {},
      dottedKeyPath(key),
    );
    if (canonical === undefined) {
      throw new UserError(
        `dataInputKeys entry ${key} has no matching value in inputs.`,
      );
    }
    return canonical;
  });
  if (payload.literalInputs === true) return paths;
  const definition = target.run?.definition ?? target.definition;
  let modelDef = definition
    ? await resolveModelType(definition.type, null)
    : undefined;
  if (!definition && payload.typeArg) {
    modelDef = await resolveModelType(ModelType.create(payload.typeArg), null);
    if (!modelDef && payload.typeArg.startsWith("@")) {
      modelDef = await resolveModelType(
        ModelType.create(payload.typeArg.slice(1)),
        null,
      );
    }
  }
  const method = modelDef?.methods[payload.methodName];
  if (!method) return paths;
  const inputs = payload.inputs ?? {};
  const definitionInputKeys = Object.keys(
    (definition?.definition.inputs as
      | { properties?: Record<string, unknown> }
      | undefined)?.properties ?? {},
  );
  const spliced = definition
    ? definitionInputsReadAsData(
      method.arguments,
      definition.definition.getMethodArguments(payload.methodName),
      definitionInputKeys,
    ).filter((name) => Object.hasOwn(inputs, name)).map((name) => [name])
    : [];
  return [
    ...paths,
    ...dataArgumentKeys(method.arguments, inputs),
    ...spliced,
  ];
}

/**
 * with `literalInputs` nothing in the inputs is evaluated, so there is nothing
 * to authorize; nor at dataPaths
 */
async function authorizeRunInputs(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  payload: ModelMethodRunPayload,
  target: MethodRunTarget,
  ctx: ConnectionContext,
  dataPaths: readonly KeyPath[],
): Promise<boolean> {
  if (payload.literalInputs === true) return true;
  const evaluated = omitKeyPaths(payload.inputs ?? {}, dataPaths);
  // a vault.get in inputs resolves for any other caller; a ceiling never names
  // a vault, so a ceilinged caller must not reach one this way
  if (isCeilinged(accessCallerOf(socket, principal))) {
    const secret = extractExpressions(evaluated).find((e) =>
      containsVaultExpression(e.celExpression)
    );
    if (secret !== undefined) {
      sendError(
        socket,
        requestId,
        "unauthorized",
        `Access denied: run inputs through an integration cannot read a vault (${
          shown(secret.raw)
        }); a secret has to be referenced in the behavior definition, by someone who may edit it`,
      );
      return false;
    }
  }
  const expressions = analyzeContentExpressions(evaluated);
  if (expressions.length === 0) return true;
  const runOn = target.run?.resource ?? target.resource;
  const refusal = await authorizeRunInputExpressions(
    socketAuthority(socket, requestId, principal, ctx),
    ctx,
    expressions,
    runOn,
  );
  if (!refusal) return true;
  sendError(socket, requestId, "unauthorized", refusal.message);
  return false;
}

/**
 * a grant or group run is enforced before it is answered, in either reload
 * mode; a follower narrows the leader's release instead of replacing it, so a
 * widening waits for the leader's next release
 */
async function rebuildPolicyAfterRun(ctx: ConnectionContext): Promise<void> {
  const loader = ctx.policySnapshotLoader;
  if (loader === undefined) return;
  if (ctx.followerGate?.role === "follower") await loader.narrowRelease();
  else await loader.load();
}

// a ceiling names behaviors, never types, so it cannot vouch for running a type
// directly even when the run would save nothing
function ceilingedRunRefusal(
  socket: WebSocket,
  principal: Principal | null,
  payload: ModelMethodRunPayload,
): string | undefined {
  if (!isCeilinged(accessCallerOf(socket, principal))) return undefined;
  if (payload.typeArg !== undefined || payload.definitionName !== undefined) {
    return "Access denied: a run through an integration can only run an existing behavior; running a type directly creates or changes a definition";
  }
  return undefined;
}

export async function handleModelMethodRun(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelMethodRunPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (refusedAdmission(socket, ctx, requestId)) return;
  const ceilinged = ceilingedRunRefusal(socket, principal, payload);
  if (ceilinged !== undefined) {
    sendError(socket, requestId, "unauthorized", ceilinged);
    return;
  }
  const registry = ctx.activeRunRegistry;
  if (!registry) {
    // assigned in the root below, which control flow analysis cannot see
    let modelLocks = undefined as ModelLockResult | undefined;
    // set when a read or list run takes its model's lock only to publish what
    // it wrote
    let publishModel = undefined as PublishedModel | undefined;
    // whether the run is answered before its root's flush: a lock's push, or a
    // read or list run's publish, waits for no client
    const answersBeforeFlush = () =>
      modelLocks !== undefined || publishModel !== undefined;
    let mutating = true;
    let lockPushFailure: { error: unknown } | undefined;
    const written: WrittenVersion[] = [];
    let answered = false;
    let answeredError: unknown;
    let deregistered = false;
    const initiatedBy = principal ? principalToString(principal) : "ghost";
    const initiatorChecked = checkedInitiator(socket, principal, ctx, payload);
    const initiatorLinked = linkedInitiator(socket, principal, ctx, payload);
    // refusals are audited with the request id: this path has no run id yet,
    // since the run's id is first reported on its completed event, after any
    // refusal; the request id is what the caller and cancel registry know
    const vaultAccess = requestRunVaultScope(ctx, socket, principal, requestId);
    const telemetry = createCommandTelemetry(
      {
        modelName: payload.modelIdOrName,
        methodName: payload.methodName,
      },
      { initiatedBy, client: getConnectionClient(socket) },
    );
    const deregister = () => {
      if (deregistered) return;
      deregistered = true;
      if (ctx.cancelRegistry) {
        ctx.cancelRegistry.deregister("method-run", requestId);
      }
    };
    let integrationRun: ReturnType<typeof integrationRunNotes> | undefined;
    const answer = async (error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") {
        sendError(socket, requestId, "cancelled", "Operation was cancelled");
      } else if (error instanceof LockTimeoutError) {
        const lt = lockTimeoutErrorForClient(error);
        sendError(socket, requestId, lt.code, lt.message, lt.details);
      } else {
        const { code, message } = runFailureForClient(
          error,
          "method_execution_failed",
        );
        const exType = exceptionTypeForClient(error);
        sendError(
          socket,
          requestId,
          code,
          message,
          exType !== undefined ? { exceptionType: exType } : undefined,
        );
      }
      await telemetry?.finish(
        error instanceof Error ? error : new Error(String(error)),
      );
    };
    // the named type counts even when the target then fails to resolve
    telemetry?.hintType(payload.typeArg);
    try {
      const target = await resolveMethodRunTarget(ctx, payload);
      telemetry?.resolveType(
        executedDefinition(target)?.type.normalized ?? payload.typeArg,
      );
      if (
        !authorizeMethodRun(socket, requestId, principal, payload, target, ctx)
      ) return;
      const typeRefusal = expectedTypeRefusal(payload, target);
      if (typeRefusal !== null) {
        sendError(socket, requestId, "method_type_mismatch", typeRefusal);
        return;
      }
      const policyRun = isPolicyModelType(
        executedDefinition(target)?.type.normalized ?? payload.typeArg ??
          payload.modelIdOrName,
      );
      const dataInputPaths = await runDataInputPaths(payload, target);
      if (
        !await authorizeRunInputs(
          socket,
          requestId,
          principal,
          payload,
          target,
          ctx,
          dataInputPaths,
        )
      ) return;
      const preResult = executedDefinition(target);
      integrationRun = integrationRunNotes(
        socket,
        requestId,
        ctx,
        target,
        payload,
      );

      // The root's flush is the model lock's push or a read or list run's
      // publish on every outcome, otherwise the run's push.
      await runInRootUnitOfWork(
        ctx.repoContext,
        {
          flush: async ({ completed }) => {
            if (modelLocks) {
              try {
                await modelLocks.pushWritten(written);
              } catch (error) {
                lockPushFailure = { error };
              }
              return;
            }
            if (publishModel) {
              await publishUnlockedRun(ctx, publishModel, written);
              return;
            }
            if (completed && mutating) {
              await withSharedSyncGate(
                ctx.syncGate,
                () =>
                  pushChangedToRemote(ctx, {
                    onError: (error) =>
                      logger.warn(
                        "Failed to push changes to remote datastore: {error}",
                        { error },
                      ),
                  }),
              );
            }
          },
        },
        async () => {
          try {
            if (preResult) {
              const model = {
                modelType: preResult.type.normalized,
                modelId: preResult.definition.id,
              };
              const lockMode = await runLockMode(
                ctx,
                target,
                model.modelType,
                payload.methodName,
              );
              mutating = lockMode === "run";
              if (lockMode === "publish") {
                await pullBeforeUnlockedRun(ctx, model);
                publishModel = model;
              }
              if (mutating) {
                const lockResult = await acquireModelLocks(
                  ctx.datastoreConfig,
                  [model],
                  ctx.repoDir,
                  ctx.syncService,
                  ctx.repoContext.catalogStore,
                  undefined,
                  {
                    wrapSync: (fn, kind) =>
                      withRunSyncGate(ctx.syncGate, fn, kind),
                    repoContext: ctx.repoContext,
                  },
                );
                if (lockResult.synced) {
                  ctx.repoContext.catalogStore.invalidate();
                }
                modelLocks = lockResult;
              }
            } else {
              const firstRegister = await firstIntegrationRegisterLock(payload);
              if (firstRegister) {
                mutating = true;
                const lockResult = await acquireModelLocks(
                  ctx.datastoreConfig,
                  [firstRegister],
                  ctx.repoDir,
                  ctx.syncService,
                  ctx.repoContext.catalogStore,
                  undefined,
                  {
                    wrapSync: (fn, kind) =>
                      withRunSyncGate(ctx.syncGate, fn, kind),
                    repoContext: ctx.repoContext,
                  },
                );
                if (lockResult.synced) {
                  ctx.repoContext.catalogStore.invalidate();
                }
                modelLocks = lockResult;
              }
            }

            const isDirectExecution = payload.typeArg !== undefined;
            const deps = await createModelMethodRunDeps(
              ctx.repoDir,
              ctx.repoContext,
              {
                directExecution: isDirectExecution,
                runTracker: ctx.runTracker,
                defaultVault: ctx.defaultVault,
              },
            );
            const libCtx = handlerLibSwampContext(ctx, {
              signal: controller.signal,
            });
            const runDeps: typeof deps = {
              ...deps,
              nestedRunLock: createStepLockHook(
                ctx.repoDir,
                ctx.repoContext,
                ctx.datastoreConfig,
                ctx.syncService,
                ctx.syncGate,
              ),
              lockResolved: preResult ? undefined : async (behavior) => {
                if (modelLocks) return undefined;
                const locks = await acquireResolvedLock(ctx, behavior);
                modelLocks = locks;
                return (fn) => runUnderModelLocks(locks, fn);
              },
              onWrittenVersions: (versions) => {
                for (const version of versions) written.push(version);
              },
            };

            if (ctx.cancelRegistry) {
              ctx.cancelRegistry.register("method-run", requestId, controller);
            }

            const runMethod = async () => {
              for await (
                const event of runGeneratorWithVaultAccess(
                  vaultAccess?.access,
                  () =>
                    modelMethodRun(libCtx, runDeps, {
                      modelIdOrName: target.modelIdOrName,
                      byId: target.byId,
                      expectedName: target.expectedName,
                      methodName: payload.methodName,
                      inputs: payload.inputs ?? {},
                      literalInputs: payload.literalInputs === true,
                      dataInputPaths,
                      lastEvaluated: payload.lastEvaluated ?? false,
                      runtimeTags: payload.runtimeTags,
                      typeArg: payload.typeArg,
                      definitionName: payload.definitionName,
                      definitionTags: payload.definitionTags,
                      // a definition removed and created again while the
                      // lock was taken is refused, never run under it
                      ...(modelLocks && preResult
                        ? { lockedDefinitionId: preResult.definition.id }
                        : {}),
                      expectedDefinitionId: target.run
                        ? target.run.definition?.definition.id ?? null
                        : undefined,
                      authorizeResolvedDefinition: (found) =>
                        resolvedRunAllowed(
                          socket,
                          requestId,
                          principal,
                          payload.methodName,
                          found,
                          ctx,
                        ),
                      ...directRunSaves(socket, requestId, principal, ctx),
                      skipAllReports: payload.skipAllReports ||
                        isDirectExecution,
                      skipReportNames: payload.skipReportNames,
                      skipReportLabels: payload.skipReportLabels,
                      reportNames: payload.reportNames,
                      reportLabels: payload.reportLabels,
                      skipAllChecks: payload.skipAllChecks,
                      skipCheckNames: payload.skipCheckNames,
                      skipCheckLabels: payload.skipCheckLabels,
                      traceparent: payload.traceparent,
                      tracestate: payload.tracestate,
                      initiatedBy,
                      initiatorChecked,
                      initiatorLinked,
                      instanceId: ctx.instanceId,
                      onStoredRun: (run) => integrationRun?.note(run),
                    }),
                )
              ) {
                if (socket.readyState !== WebSocket.OPEN) break;
                const serialized = serializeEvent(
                  event as { kind: string; [key: string]: unknown },
                );
                send(socket, {
                  type: "event",
                  id: requestId,
                  event: serialized,
                });
              }
              await integrationRun?.settle();
              if (policyRun) await rebuildPolicyAfterRun(ctx);
              send(socket, { type: "done", id: requestId });
            };

            if (payload.traceparent) {
              const headers: Record<string, string> = {
                traceparent: payload.traceparent,
              };
              if (payload.tracestate) headers.tracestate = payload.tracestate;
              const traceCtx = extractTraceContext(headers);
              await runUnderModelLocks(
                modelLocks,
                () => runWithParentTrace(traceCtx, runMethod),
              );
            } else {
              await runUnderModelLocks(modelLocks, runMethod);
            }
            if (answersBeforeFlush()) await telemetry?.finish(null);
          } catch (error) {
            if (answersBeforeFlush()) {
              answered = true;
              answeredError = error;
              try {
                await answer(error);
              } finally {
                deregister();
              }
            }
            throw error;
          }
          if (answersBeforeFlush()) deregister();
        },
      );
      if (!answersBeforeFlush()) await telemetry?.finish(null);
    } catch (error) {
      await integrationRun?.settle();
      if (!answered) {
        await answer(error);
      } else if (error !== answeredError) {
        throw error;
      }
    } finally {
      deregister();
      if (modelLocks) {
        await releaseModelLocks(modelLocks, lockPushFailure);
      }
    }
    return;
  }

  let target: MethodRunTarget;
  try {
    target = await resolveMethodRunTarget(ctx, payload);
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "method_execution_failed", message);
    return;
  }
  if (
    !authorizeMethodRun(socket, requestId, principal, payload, target, ctx)
  ) return;
  const typeRefusal = expectedTypeRefusal(payload, target);
  if (typeRefusal !== null) {
    sendError(socket, requestId, "method_type_mismatch", typeRefusal);
    return;
  }
  const policyRun = isPolicyModelType(
    (target.run?.definition ?? target.definition)?.type.normalized ??
      payload.typeArg ?? payload.modelIdOrName,
  );
  let dataInputPaths: KeyPath[];
  try {
    dataInputPaths = await runDataInputPaths(payload, target);
  } catch (error) {
    sendError(
      socket,
      requestId,
      "method_execution_failed",
      sanitizeErrorForClient(error),
    );
    return;
  }
  if (
    !await authorizeRunInputs(
      socket,
      requestId,
      principal,
      payload,
      target,
      ctx,
      dataInputPaths,
    )
  ) return;
  const preResult = executedDefinition(target);
  const integrationRun = integrationRunNotes(
    socket,
    requestId,
    ctx,
    target,
    payload,
  );
  const recorded = recordedRunModel(
    preResult,
    target.run?.resource.name ?? target.resource.name,
    payload.typeArg,
  );

  const initiatedBy = principal ? principalToString(principal) : "ghost";
  const initiatorChecked = checkedInitiator(socket, principal, ctx, payload);
  const initiatorLinked = linkedInitiator(socket, principal, ctx, payload);
  const buffer = new RunEventBuffer(DEFAULT_BUFFER_CAPACITY, {
    holdOutcome: ctx.holdRepliesUntilCommitted === true,
  });
  const runController = new AbortController();
  const runId: string = crypto.randomUUID();
  const startedAt = new Date();
  // captured now, while the socket's memberships are at hand: the run's vault
  // operations are decided for this principal
  const vaultAccess = requestRunVaultScope(ctx, socket, principal, runId);

  buffer.push({ kind: "run.accepted", runId });

  let resolveCompletion!: () => void;
  const completion = new Promise<void>((r) => {
    resolveCompletion = r;
  });

  try {
    registry.register({
      runId,
      kind: "method-run",
      resourceName: recorded.name,
      resourceId: target.resourceId,
      methodName: payload.methodName,
      resourceType: recorded.type,
      buffer,
      controller: runController,
      startedAt,
      completion,
      principalId: principal ? principalToString(principal) : null,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.warn("Detached method run rejected: {error}", { error: detail });
    resolveCompletion();
    if (err instanceof RegistryCapacityError) {
      const clientMsg = err.code === "already_registered"
        ? "A run with this ID is already in progress"
        : err.code === "draining"
        ? "Serve is shutting down; try again once it is back"
        : "Too many concurrent runs; wait for active runs to complete";
      sendError(
        socket,
        requestId,
        err.code,
        clientMsg,
        undefined,
        err.code === "draining" ? DRAINING_RETRY_AFTER_SECONDS : undefined,
      );
    } else {
      sendError(socket, requestId, "internal_error", "Run registration failed");
    }
    return;
  }

  const detachedTelemetry = createCommandTelemetry(
    {
      modelName: payload.modelIdOrName,
      methodName: payload.methodName,
    },
    { initiatedBy, client: getConnectionClient(socket) },
  );
  detachedTelemetry?.resolveType(preResult?.type.normalized ?? payload.typeArg);

  const detachedLockMode = preResult
    ? await runLockMode(
      ctx,
      target,
      preResult.type.normalized,
      payload.methodName,
    )
    : "run";
  const detachedMutating = detachedLockMode === "run";

  (async () => {
    // assigned in the root below, which control flow analysis cannot see
    let modelLocks = undefined as ModelLockResult | undefined;
    // set when a read or list run takes its model's lock only to publish what
    // it wrote
    let publishModel = undefined as PublishedModel | undefined;
    // whether the terminal precedes the root's flush: a lock's push, or a read
    // or list run's publish, waits for no client
    const answersBeforeFlush = () =>
      modelLocks !== undefined || publishModel !== undefined;
    let lockPushFailure: { error: unknown } | undefined;
    // what the run wrote, for the lock's push to publish
    const written: WrittenVersion[] = [];
    // the run's error, once it was answered inside the root
    let answered = false;
    let answeredError: unknown;
    const finishWithError = async (error: unknown) => {
      await detachedTelemetry?.finish(
        error instanceof Error ? error : new Error(String(error)),
      );
      if (error instanceof DOMException && error.name === "AbortError") {
        buffer.finish({
          kind: "error",
          code: "cancelled",
          message: "Operation was cancelled",
        });
      } else if (error instanceof LockTimeoutError) {
        const lt = lockTimeoutErrorForClient(error);
        buffer.finish({
          kind: "error",
          code: lt.code,
          message: lt.message,
          details: lt.details,
        });
      } else {
        const exType = exceptionTypeForClient(error);
        buffer.finish({
          kind: "error",
          ...runFailureForClient(error, "method_execution_failed"),
          ...(exType !== undefined && {
            details: { exceptionType: exType },
          }),
        });
      }
    };
    try {
      // the root's flush is the model lock's push or a read or list run's
      // publish on every outcome, after the stream's terminal; otherwise the
      // run's push once completed, before the terminal
      await runInRootUnitOfWork(
        ctx.repoContext,
        {
          flush: async ({ completed }) => {
            if (modelLocks) {
              try {
                await modelLocks.pushWritten(written);
              } catch (error) {
                lockPushFailure = { error };
              }
              return;
            }
            if (publishModel) {
              await publishUnlockedRun(ctx, publishModel, written);
              return;
            }
            if (completed && detachedMutating) {
              await withSharedSyncGate(
                ctx.syncGate,
                () =>
                  pushChangedToRemote(ctx, {
                    onError: (error) =>
                      logger.warn(
                        "Failed to push changes to remote datastore: {error}",
                        { error },
                      ),
                  }),
              );
            }
          },
        },
        async () => {
          try {
            if (preResult && detachedLockMode === "publish") {
              const model = {
                modelType: preResult.type.normalized,
                modelId: preResult.definition.id,
              };
              await pullBeforeUnlockedRun(ctx, model);
              publishModel = model;
            }
            const lockModel = preResult
              ? {
                modelType: preResult.type.normalized,
                modelId: preResult.definition.id,
              }
              : await firstIntegrationRegisterLock(payload);
            if (lockModel && detachedMutating) {
              const lockResult = await acquireModelLocks(
                ctx.datastoreConfig,
                [lockModel],
                ctx.repoDir,
                ctx.syncService,
                ctx.repoContext.catalogStore,
                undefined,
                {
                  wrapSync: (fn, kind) =>
                    withRunSyncGate(ctx.syncGate, fn, kind),
                  repoContext: ctx.repoContext,
                },
              );
              if (lockResult.synced) ctx.repoContext.catalogStore.invalidate();
              modelLocks = lockResult;
            }

            const isDirectExecution = payload.typeArg !== undefined;
            const deps = await createModelMethodRunDeps(
              ctx.repoDir,
              ctx.repoContext,
              {
                directExecution: isDirectExecution,
                runTracker: ctx.runTracker,
                defaultVault: ctx.defaultVault,
              },
            );
            const libCtx = handlerLibSwampContext(ctx, {
              signal: runController.signal,
            });
            const runDeps: typeof deps = {
              ...deps,
              nestedRunLock: createStepLockHook(
                ctx.repoDir,
                ctx.repoContext,
                ctx.datastoreConfig,
                ctx.syncService,
                ctx.syncGate,
              ),
              lockResolved: preResult ? undefined : async (behavior) => {
                if (modelLocks) return undefined;
                const locks = await acquireResolvedLock(ctx, behavior);
                modelLocks = locks;
                return (fn) => runUnderModelLocks(locks, fn);
              },
              onWrittenVersions: (versions) => {
                for (const version of versions) written.push(version);
              },
            };

            const doRun = async () => {
              for await (
                const event of runGeneratorWithVaultAccess(
                  vaultAccess?.access,
                  () =>
                    modelMethodRun(libCtx, runDeps, {
                      modelIdOrName: target.modelIdOrName,
                      byId: target.byId,
                      expectedName: target.expectedName,
                      methodName: payload.methodName,
                      inputs: payload.inputs ?? {},
                      literalInputs: payload.literalInputs === true,
                      dataInputPaths,
                      lastEvaluated: payload.lastEvaluated ?? false,
                      outputId: runId,
                      runtimeTags: payload.runtimeTags,
                      typeArg: payload.typeArg,
                      definitionName: payload.definitionName,
                      definitionTags: payload.definitionTags,
                      // a definition removed and created again while the
                      // lock was taken is refused, never run under it
                      ...(modelLocks && preResult
                        ? { lockedDefinitionId: preResult.definition.id }
                        : {}),
                      expectedDefinitionId: target.run
                        ? target.run.definition?.definition.id ?? null
                        : undefined,
                      authorizeResolvedDefinition: (found) =>
                        resolvedRunAllowed(
                          socket,
                          requestId,
                          principal,
                          payload.methodName,
                          found,
                          ctx,
                        ),
                      ...directRunSaves(socket, requestId, principal, ctx),
                      skipAllReports: payload.skipAllReports ||
                        isDirectExecution,
                      skipReportNames: payload.skipReportNames,
                      skipReportLabels: payload.skipReportLabels,
                      reportNames: payload.reportNames,
                      reportLabels: payload.reportLabels,
                      skipAllChecks: payload.skipAllChecks,
                      skipCheckNames: payload.skipCheckNames,
                      skipCheckLabels: payload.skipCheckLabels,
                      traceparent: payload.traceparent,
                      tracestate: payload.tracestate,
                      initiatedBy,
                      initiatorChecked,
                      initiatorLinked,
                      instanceId: ctx.instanceId,
                      onStoredRun: integrationRun.note,
                    }),
                )
              ) {
                const serialized = serializeEvent(
                  event as { kind: string; [key: string]: unknown },
                );
                buffer.push(serialized);
              }
            };

            if (payload.traceparent) {
              const headers: Record<string, string> = {
                traceparent: payload.traceparent,
              };
              if (payload.tracestate) headers.tracestate = payload.tracestate;
              const traceCtx = extractTraceContext(headers);
              await runUnderModelLocks(
                modelLocks,
                () => runWithParentTrace(traceCtx, doRun),
              );
            } else {
              await runUnderModelLocks(modelLocks, doRun);
            }
            // with replication on, the terminal waits for the root's commit and
            // its confirmation below; on v3 the root commits after this, so it
            // waits too
            if (
              answersBeforeFlush() && ctx.confirmReplicated === undefined &&
              ctx.holdRepliesUntilCommitted !== true
            ) {
              await integrationRun.settle();
              if (policyRun) await rebuildPolicyAfterRun(ctx);
              buffer.finish({ kind: "done" });
              await detachedTelemetry?.finish(null);
            }
          } catch (error) {
            if (answersBeforeFlush()) {
              answered = true;
              answeredError = error;
              await finishWithError(error);
            }
            throw error;
          }
        },
      );
      if (
        !answersBeforeFlush() || ctx.confirmReplicated !== undefined ||
        ctx.holdRepliesUntilCommitted === true
      ) {
        await integrationRun.settle();
        // reported finished only once its commits are replicated; answered
        // here, so a failure is not answered again below
        const unconfirmed = await confirmRunReplicated(
          ctx,
          "method_execution_failed",
        );
        if (unconfirmed === undefined) {
          if (policyRun) await rebuildPolicyAfterRun(ctx);
          buffer.finish({ kind: "done" });
          await detachedTelemetry?.finish(null);
        } else {
          buffer.finish({ kind: "error", ...unconfirmed });
          await detachedTelemetry?.finish(new Error(unconfirmed.message));
        }
      }
    } catch (error) {
      // a commit that failed must not leave what it never stored in force
      await integrationRun.settle();
      if (!answered) {
        await finishWithError(error);
      } else if (error !== answeredError) {
        throw error;
      }
    } finally {
      if (modelLocks) {
        await releaseModelLocks(modelLocks, lockPushFailure);
      }
      registry.deregisterRetained(runId);
      try {
        if (ctx.controlPlaneStore && ctx.instanceId) {
          deleteActiveRun(ctx.controlPlaneStore, ctx.instanceId, runId);
        }
      } catch (cleanupErr) {
        logger.warn("Failed to delete active run record: {error}", {
          error: cleanupErr instanceof Error
            ? cleanupErr.message
            : String(cleanupErr),
        });
      }
      resolveCompletion();
    }
  })().catch((err) => {
    logger.warn("Unhandled error in detached method run: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  if (ctx.controlPlaneStore && ctx.instanceId) {
    writeActiveRun(ctx.controlPlaneStore, ctx.instanceId, runId, {
      resourceName: recorded.name,
      resourceId: target.resourceId,
      methodName: payload.methodName,
      resourceType: recorded.type,
      runKind: "method-run",
      startedAt: startedAt.toISOString(),
    });
  }

  await subscribeUntilDetach(buffer, socket, requestId, controller);
}

export async function handleModelSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelSearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  const state = payload?.state;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const canonical = canonicalResources(ctx);
    const resourcesOf = (id: string, name: string, type: string) =>
      canonical.model(id, name, type);
    const { definitionRepo } = ctx.repoContext;
    const readable = (
      found: readonly { definition: Definition; type: ModelType }[],
    ) =>
      filterByResources(
        [...found],
        (r) =>
          resourcesOf(r.definition.id, r.definition.name, r.type.normalized),
        socket,
        principal,
        "read",
        ctx,
      );
    const deps: ModelSearchDeps = {
      // with a state filter, the lookup, adopt and the undeclared-state
      // warning must see only what this principal may read
      findAllGlobal: state === undefined
        ? () => definitionRepo.findAllGlobal()
        : async () => await readable(await definitionRepo.findAllGlobal()),
      findAutoDefinitions: async (scope) =>
        await readable(
          await definitionRepo.findAutoDefinitions(
            scope === "all" ? undefined : lifecycleTypes(),
          ),
        ),
      // read from definitions, as a folder name alone would tell this
      // principal of a type they may not read
      autoTypesNotInstalled: async () => {
        const missing = (await definitionRepo.findAutoDefinitionTypes())
          .filter((type) => !modelRegistry.has(type));
        const found = await readable(
          await definitionRepo.findAutoDefinitions(missing),
        );
        return [...new Set(found.map((r) => r.type.normalized))];
      },
      isInternalType: (type: string) => modelRegistry.isInternal(type),
      currentWorkspace: createCurrentWorkspaceLookup(ctx.repoDir),
      ...(state === undefined ? {} : {
        lifecycleStates: async (definitions, input) => {
          // adopt runs extension code: decided as a method run is, with
          // restricted and control-plane types needing admin rather than run
          const adminOnly = (type: string) =>
            isAdminOnlyModelType(
              undefined,
              type,
              ctx.authConfig.restrictedModelTypes,
            );
          const runnable = input.adopt === true
            ? new Set(
              [
                ...await filterByResources(
                  definitions.filter((d) => !adminOnly(d.type)),
                  (d) => resourcesOf(d.id, d.name, d.type),
                  socket,
                  principal,
                  "run",
                  ctx,
                ),
                ...await filterByResources(
                  definitions.filter((d) => adminOnly(d.type)),
                  async (d) =>
                    (await resourcesOf(d.id, d.name, d.type)).map((r) => ({
                      kind: "access" as const,
                      name: "*",
                      fields: r.fields,
                    })),
                  socket,
                  principal,
                  "admin",
                  ctx,
                ),
              ],
            )
            : undefined;
          return await lookUpLifecycleStates(
            createLifecycleStatesDeps(
              ctx.repoContext.dataQueryService,
              ctx.repoContext.unifiedDataRepo,
            ),
            definitions,
            {
              ...input,
              ...(runnable ? { mayAdopt: (d) => runnable.has(d) } : {}),
            },
          );
        },
      }),
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelSearch(libCtx, deps, {
        query: payload?.query,
        includeInternal: payload?.includeInternal,
        includeAuto: payload?.includeAuto,
        ...(state === undefined ? {} : { state }),
        ...(payload?.adopt === undefined ? {} : { adopt: payload.adopt }),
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

    const data = (result ?? {}) as { results?: ModelSearchItem[] };
    if (data.results) {
      data.results = filterModelSearchItems(
        await filterByResources(
          data.results,
          (item) => canonical.model(item.id, item.name, item.type),
          socket,
          principal,
          "read",
          ctx,
        ),
        payload?.query,
      );
    }

    send(socket, {
      type: "model.search",
      id: requestId,
      payload: { data },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_search_failed", message);
  }
}

export async function handleModelMethodDescribe(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelMethodDescribePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const resolved = await resolveModelTarget(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
  );
  const target: ResourceResolution = resolved.status === "failed" ? resolved : {
    ...resolved,
    resource: {
      ...resolved.resource,
      fields: { ...resolved.resource.fields, methodName: payload.methodName },
    },
  };
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      "read",
      target,
      payload.modelIdOrName,
      "model",
      ctx,
      "model_method_describe_failed",
    )
  ) return;
  const model = targetArgument(target, payload.modelIdOrName);

  try {
    await modelRegistry.ensureLoaded();
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createModelMethodDescribeDeps(
      ctx.repoDir,
      ctx.repoContext.definitionRepo,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelMethodDescribe(
        libCtx,
        deps,
        model.idOrName,
        payload.methodName,
        { byId: model.byId, expectedName: model.expectedName },
      ),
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Method not found");
      return;
    }

    send(socket, {
      type: "model.method.describe",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_method_describe_failed", message);
  }
}

export async function handleModelGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelGetPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const target = await resolveModelTarget(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      "read",
      target,
      payload.modelIdOrName,
      "model",
      ctx,
      "model_get_failed",
    )
  ) return;
  const model = targetArgument(target, payload.modelIdOrName);

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = await createModelGetDeps(ctx.repoContext.definitionRepo, {
      dataRepo: ctx.repoContext.unifiedDataRepo,
    });

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelGet(libCtx, deps, model.idOrName, {
        byId: model.byId,
        expectedName: model.expectedName,
        withLifecycleGraph: payload.withLifecycleGraph === true,
        // decided on what was loaded, as a retag can follow the read check
        mayReturnDefinition: (definition, type) =>
          payload.withDefinition === true && mayReadDefinition(
            socket,
            requestId,
            principal,
            {
              name: definition.name,
              modelType: type.normalized,
              tags: definition.tags,
            },
            ctx,
          ),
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Behavior not found");
      return;
    }

    send(socket, {
      type: "model.get",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_get_failed", message);
  }
}

export async function handleModelCreate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelCreatePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const adminDefined = adminDefinedTypes();
  if (
    isAdminOnlyModelType(
      payload.typeArg,
      undefined,
      await definitionWriteRestrictions(
        ctx.authConfig.restrictedModelTypes,
        payload.typeArg,
        adminDefined,
      ),
    )
  ) {
    if (
      !authorizeOrReject(socket, requestId, principal, "admin", {
        kind: "access",
        name: "*",
        fields: {},
      }, ctx).allowed
    ) return;
  } else {
    const tags = payload.tags ?? {};
    const resource: AccessResource = {
      kind: "model",
      name: payload.name ?? payload.typeArg,
      fields: {
        name: payload.name ?? payload.typeArg,
        modelType: normalizedTypeOrRaw(payload.typeArg),
        tags: { ...tags },
      },
    };
    if (
      !authorizeOrReject(socket, requestId, principal, "write", resource, ctx)
        .allowed ||
      !creationTagResources(resource, tags).every((tagged) =>
        authorizeOrReject(socket, requestId, principal, "tag", tagged, ctx)
          .allowed
      )
    ) return;
  }
  // every expression in a new model is added by this writer
  const refusal = await authorizeExpressionReferences(
    socketAuthority(socket, requestId, principal, ctx),
    ctx,
    analyzeContentExpressions(payload.globalArguments ?? {}),
    "allowed",
  );
  if (refusal) {
    sendError(socket, requestId, "unauthorized", refusal.message);
    return;
  }

  // the root pushes only once the success reply was sent
  let replied = false;
  await runInRootUnitOfWork(
    ctx.repoContext,
    {
      flush: () =>
        replied
          ? pushChangedToRemote(ctx, {
            onError: (error) =>
              logger.warn(
                "Failed to push changes to remote datastore: {error}",
                { error },
              ),
          })
          : Promise.resolve(),
    },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createModelCreateDeps(
          ctx.repoDir,
          ctx.managedDefinitionsDir,
          ctx.repoContext.definitionRepo,
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          modelCreate(libCtx, {
            ...deps,
            createAndSave: async (type, ...rest) => {
              const created = await deps.createAndSave(type, ...rest);
              await approveAdminDefinition(
                ctx,
                type.normalized,
                created,
                adminDefined,
                () => isAccessAdmin(socket, requestId, principal, ctx),
              );
              return created;
            },
          }, {
            typeArg: payload.typeArg,
            name: payload.name ?? "",
            globalArguments: payload.globalArguments,
            tags: payload.tags,
            principalId: principal ? principalToString(principal) : undefined,
          }),
          {
            creating: () => {},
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
            "model_create_failed",
            "Behavior creation failed",
          );
          return;
        }

        send(socket, {
          type: "model.create",
          id: requestId,
          payload: { data: result },
        });
        replied = true;
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "model_create_failed", message);
      }
    },
  );
}

export async function handleModelDelete(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelDeletePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const adminDefined = adminDefinedTypes();
  const resolved = await resolveModelTarget(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
  );
  // deleting a model of a restricted type needs admin
  const { action, resolution: target } = restrictedModelAuthorization(
    resolved,
    "write",
    await definitionWriteRestrictions(
      ctx.authConfig.restrictedModelTypes,
      resolved.status === "found" ? resolved.modelType : undefined,
      adminDefined,
    ),
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      action,
      target,
      payload.modelIdOrName,
      "model",
      ctx,
      "model_delete_failed",
    )
  ) return;
  const grantRefusal = grantHistoryRefusal(target);
  if (grantRefusal) {
    sendError(socket, requestId, "model_delete_failed", grantRefusal);
    return;
  }
  const model = targetArgument(target, payload.modelIdOrName);

  // the root pushes only once the success reply was sent
  let replied = false;
  await runInRootUnitOfWork(
    ctx.repoContext,
    {
      flush: () =>
        replied
          ? pushChangedToRemote(ctx, {
            onError: (error) =>
              logger.warn(
                "Failed to push changes to remote datastore: {error}",
                { error },
              ),
          })
          : Promise.resolve(),
    },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createModelDeleteDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.unifiedDataRepo,
          ctx.repoContext.markDirty,
          ctx.repoContext.definitionRepo,
        );

        const preview = await modelDeletePreview(
          libCtx,
          deps,
          {
            modelIdOrName: model.idOrName,
            byId: model.byId,
            expectedName: model.expectedName,
            force: payload.force ?? false,
          },
        );

        const hasData = preview.dataArtifactCount > 0 ||
          preview.outputCount > 0;
        if (!payload.force && hasData) {
          sendError(
            socket,
            requestId,
            "has_data",
            `Behavior has associated data (${preview.dataArtifactCount} artifacts, ${preview.outputCount} outputs). Use force to delete.`,
          );
          return;
        }

        // before the delete, so a failure between them leaves no approval behind
        await endApproval(
          ctx,
          { type: preview.type, id: preview.id },
          adminDefined,
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          modelDelete(libCtx, deps, {
            modelIdOrName: model.idOrName,
            byId: model.byId,
            expectedName: model.expectedName,
            force: payload.force ?? false,
            principalId: principal ? principalToString(principal) : undefined,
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
          sendError(
            socket,
            requestId,
            "model_delete_failed",
            "Behavior deletion failed",
          );
          return;
        }

        send(socket, {
          type: "model.delete",
          id: requestId,
          payload: { data: result },
        });
        replied = true;
      } catch (error) {
        // modelDeletePreview throws a SwampError rather than an Error; wrap it
        // so the client gets its message and allow-listed reason
        const clientError = isSwampError(error)
          ? new LibSwampStreamError(error)
          : error;
        sendError(
          socket,
          requestId,
          "model_delete_failed",
          sanitizeErrorForClient(clientError),
          clientErrorDetails(clientError),
        );
      }
    },
  );
}

/** authorized as data.versions is: the records are the behavior's data */
export async function handleModelLifecycleHistory(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelLifecycleHistoryPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const target = await resolveModelTarget(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
    "data",
  );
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
      "model_lifecycle_history_failed",
    )
  ) return;
  if (target.status !== "found" || target.modelType === undefined) {
    sendError(socket, requestId, "not_found", "Behavior not found");
    return;
  }
  try {
    let result: Record<string, unknown> | undefined;
    let refusal: { code: string; message: string } | undefined;
    await consumeStream(
      modelLifecycleHistory(
        handlerLibSwampContext(ctx),
        createModelLifecycleHistoryDeps(
          ctx.repoContext.definitionRepo,
          ctx.repoContext.unifiedDataRepo,
        ),
        {
          modelType: ModelType.create(target.modelType),
          modelId: target.id,
          ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
          ...(payload.before !== undefined ? { before: payload.before } : {}),
        },
      ),
      {
        reading: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          refusal = e.error;
        },
      },
    );
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    if (refusal) {
      sendError(socket, requestId, refusal.code, refusal.message);
      return;
    }
    send(socket, {
      type: "model.lifecycle.history",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "model_lifecycle_history_failed",
      sanitizeErrorForClient(error),
      clientErrorDetails(error),
    );
  }
}

export async function handleModelLifecycleSet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelLifecycleSetPayload,
  principal: Principal | null,
): Promise<void> {
  const resolved = await resolveModelTarget(
    ctx.repoContext.definitionRepo,
    payload.modelIdOrName,
  );
  // it skips the gate, so it is a write on the behavior, never implied by run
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
      "model",
      ctx,
      "model_lifecycle_set_failed",
    )
  ) return;
  const grantRefusal = grantHistoryRefusal(target);
  if (grantRefusal) {
    sendError(socket, requestId, "model_lifecycle_set_failed", grantRefusal);
    return;
  }
  if (target.status !== "found" || target.modelType === undefined) {
    sendError(
      socket,
      requestId,
      "not_found",
      `Behavior not found: ${payload.modelIdOrName}`,
    );
    return;
  }

  // libswamp writes under exactly the type authorized and locked here
  const lockedType = ModelType.create(target.modelType);
  // the same model lock a run takes, so a repair and a run never interleave
  let modelLocks: ModelLockResult | undefined;
  let lockPushFailure: { error: unknown } | undefined;
  try {
    modelLocks = await acquireModelLocks(
      ctx.datastoreConfig,
      [{ modelType: target.modelType, modelId: target.id }],
      ctx.repoDir,
      ctx.syncService,
      ctx.repoContext.catalogStore,
      undefined,
      {
        wrapSync: (fn, kind) => withRunSyncGate(ctx.syncGate, fn, kind),
        repoContext: ctx.repoContext,
      },
    );
    if (modelLocks.synced) ctx.repoContext.catalogStore.invalidate();
    const locks = modelLocks;
    await runInRootUnitOfWork(
      ctx.repoContext,
      {
        flush: async () => {
          try {
            await locks.push();
          } catch (error) {
            lockPushFailure = { error };
          }
        },
      },
      () =>
        runUnderModelLocks(locks, async () => {
          let result: Record<string, unknown> | undefined;
          let refusal: { code: string; message: string } | undefined;
          await consumeStream(
            modelLifecycleSet(
              handlerLibSwampContext(ctx),
              createModelLifecycleSetDeps(
                ctx.repoContext.definitionRepo,
                ctx.repoContext.unifiedDataRepo,
              ),
              {
                modelType: lockedType,
                modelId: target.id,
                state: payload.state,
              },
            ),
            {
              setting: () => {},
              completed: (e) => {
                result = e.data as unknown as Record<string, unknown>;
              },
              error: (e) => {
                refusal = e.error;
              },
            },
          );
          if (refusal) {
            sendError(socket, requestId, refusal.code, refusal.message);
            return;
          }
          send(socket, {
            type: "model.lifecycle.set",
            id: requestId,
            payload: { data: result ?? {} },
          });
        }),
    );
  } catch (error) {
    sendError(
      socket,
      requestId,
      "model_lifecycle_set_failed",
      sanitizeErrorForClient(error),
      clientErrorDetails(error),
    );
  } finally {
    if (modelLocks) await releaseModelLocks(modelLocks, lockPushFailure);
  }
}

export async function handleModelOutputGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelOutputGetPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // resolve first and authorize every model that owns the output read, not the
  // raw argument: an output id prefix matches across every model
  const access = await resolveOutputAccess(
    ctx.repoContext.definitionRepo,
    async () => {
      const deps = {
        ...await createModelOutputGetDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          ctx.repoContext.definitionRepo,
          ctx.repoContext.unreadableContent,
        ),
        retentionWatermarks: ctx.repoContext.retentionWatermarks,
      };
      return {
        deps,
        reference: await resolveOutputReference(
          deps,
          payload.outputIdOrModelName,
        ),
      };
    },
    payload.outputIdOrModelName,
    ["model"],
  );
  const authorized = authorizeReferenceAccess(
    socket,
    requestId,
    principal,
    "read",
    access,
    payload.outputIdOrModelName,
    ["model"],
    ctx,
    "model_output_get_failed",
  );
  if (!authorized) return;
  const { deps, reference } = authorized;

  try {
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelOutputGet(libCtx, deps, payload.outputIdOrModelName, { reference }),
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Output not found");
      return;
    }

    send(socket, {
      type: "model.output.get",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_output_get_failed", message);
  }
}

export async function handleModelOutputData(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelOutputDataInPartsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // resolve first and authorize every model that owns the output, not the raw
  // id prefix; the read returns data artifact content, so it needs a data read
  // on those models too, as data.get does
  const access = await resolveOutputAccess(
    ctx.repoContext.definitionRepo,
    async () => {
      const deps = createModelOutputDataDeps(
        ctx.repoDir,
        ctx.datastoreResolver,
        ctx.repoContext.unifiedDataRepo,
        ctx.repoContext.definitionRepo,
        ctx.repoContext.unreadableContent,
      );
      return {
        deps,
        reference: await resolveOutputIdReference(deps, payload.outputIdArg),
      };
    },
    payload.outputIdArg,
    ["model", "data"],
  );
  const authorized = authorizeReferenceAccess(
    socket,
    requestId,
    principal,
    "read",
    access,
    payload.outputIdArg,
    ["model", "data"],
    ctx,
    "model_output_data_failed",
  );
  if (!authorized) return;
  const { deps, reference } = authorized;

  try {
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelOutputData(libCtx, deps, {
        outputIdArg: payload.outputIdArg,
        name: payload.name,
        field: payload.field,
        version: payload.version,
        reference,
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Output data not found");
      return;
    }

    if (payload.inParts !== true) {
      send(socket, {
        type: "model.output.data",
        id: requestId,
        payload: { data: result },
      });
      return;
    }
    sendOutputDataInParts(socket, requestId, result);
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_output_data_failed", message);
  }
}

function sendOutputDataInParts(
  socket: WebSocket,
  requestId: string,
  result: Record<string, unknown>,
): void {
  const text = JSON.stringify(result.data) ?? "null";
  let dataParts = 0;
  for (const piece of contentPieces(text)) {
    send(socket, {
      type: "model.output.data.part",
      id: requestId,
      payload: { content: piece },
    });
    dataParts++;
  }
  // emptied, not removed, so the key keeps its place in the printed reply
  send(socket, {
    type: "model.output.data",
    id: requestId,
    payload: {
      data: { ...result, data: null },
      dataParts,
      dataLength: text.length,
    },
  });
}

export async function handleModelOutputLogs(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelOutputLogsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // resolve first and authorize every model that owns the output, not the raw
  // id prefix; the read returns log data artifacts, so it needs a data read on
  // those models too, as data.get does
  const access = await resolveOutputAccess(
    ctx.repoContext.definitionRepo,
    async () => {
      const deps = createModelOutputLogsDeps(
        ctx.repoDir,
        ctx.datastoreResolver,
        ctx.repoContext.unifiedDataRepo,
        ctx.repoContext.unreadableContent,
      );
      return {
        deps,
        reference: await resolveOutputIdReference(deps, payload.outputIdArg),
      };
    },
    payload.outputIdArg,
    ["model", "data"],
  );
  const authorized = authorizeReferenceAccess(
    socket,
    requestId,
    principal,
    "read",
    access,
    payload.outputIdArg,
    ["model", "data"],
    ctx,
    "model_output_logs_failed",
  );
  if (!authorized) return;
  const { deps, reference } = authorized;

  try {
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelOutputLogs(libCtx, deps, {
        outputIdArg: payload.outputIdArg,
        tail: payload.tail,
        reference,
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Output logs not found");
      return;
    }

    send(socket, {
      type: "model.output.logs",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_output_logs_failed", message);
  }
}

export async function handleModelOutputSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelOutputSearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const outputRepo = ctx.repoContext.outputRepo;
    const definitionRepo = ctx.repoContext.definitionRepo;
    // one owner lookup per definition names the outputs and authorizes them
    const canonical = canonicalResources(ctx, controller.signal);

    // one decision per output key for the scan's choice of files; the final
    // check decides again, on the policy current once the scan is done
    const readable = outputReadability(canonical, socket, principal, ctx);

    // the scans stop when the request is cancelled, so it gives up its place
    // among the shared scan permits
    const deps: ModelOutputSearchDeps = {
      findAllOutputsGlobal: (selectReadable) =>
        outputRepo.findAllGlobalSummaries(controller.signal, selectReadable),
      findAllOutputsGlobalSince: (cutoff, selectReadable) =>
        outputRepo.findAllGlobalSince(
          cutoff,
          controller.signal,
          selectReadable,
        ),
      findOutputsNewestFirst: (window, selectReadable) =>
        outputRepo.findGlobalNewestFirst(
          window,
          controller.signal,
          selectReadable,
        ),
      findAllDefinitions: () => definitionRepo.findAllIncludingAutoGlobal(),
      resolveModelNames: (keys) =>
        resolveModelNames(canonical, keys, controller.signal),
      resolveModel: async (idOrName) => {
        const found = new Map<string, ModelOutputSearchModel>();
        const add = (definition: Definition, type: ModelType) => {
          const key = JSON.stringify([type.normalized, definition.id]);
          if (!found.has(key)) {
            found.set(key, {
              definitionId: definition.id,
              name: definition.name,
              type: { normalized: type.normalized },
            });
          }
        };
        const byName = await definitionRepo.findByNameGlobal(idOrName);
        if (byName) add(byName.definition, byName.type);
        // returns [] for a non-UUID name without scanning every definition, so
        // a plain `model` filter never pays for the id scan
        const byId = await findDefinitionsByIdGlobal(definitionRepo, idOrName);
        for (const { definition, type } of byId) add(definition, type);
        return [...found.values()];
      },
      findOutputsByDefinition: (type, definitionId, window) =>
        outputRepo.findHistoryByDefinition(
          ModelType.create(type.normalized),
          createDefinitionId(definitionId),
          window,
          controller.signal,
        ),
      findOutputsByDefinitionNewestFirst: (
        type,
        definitionId,
        window,
        selectReadable,
      ) =>
        outputRepo.findHistoryNewestFirst(
          ModelType.create(type.normalized),
          createDefinitionId(definitionId),
          window,
          controller.signal,
          selectReadable,
        ),
      resolveWorkflowNames: (ids) =>
        workflowNamesOf(canonical.workflowRepo, ids),
      // files the caller may not read are left unread
      ...candidateReadability(ctx, readable),
    };

    await withDiagnosticArea("output_search", async () => {
      let result: ModelOutputSearchData | undefined;
      await consumeStream(
        // a limited search judges each output it reads with canRead, so its
        // limit counts only outputs the caller may read and it stops reading
        // there; unreadable run links are redacted after authorization
        modelOutputSearch(libCtx, deps, {
          ...payload,
          includeProvenance: true,
        }),
        {
          resolving: () => {},
          completed: (e) => {
            result = e.data;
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

      const data = (result ?? {}) as {
        results?: ModelOutputSearchItem[];
      };
      const results = data.results;
      if (results) {
        data.results = await observeDiagnosticPhase(
          "authorization",
          {},
          async (phase) => {
            phase.tally.add("items", results.length);
            const kept = await filterOutputItems(
              results,
              canonical,
              socket,
              principal,
              ctx,
            );
            phase.tally.add("readable", kept.length);
            return kept;
          },
        );
      }
      await observeDiagnosticPhase("response", {}, async (phase) => {
        phase.tally.add("extension_workflow_walks", 0);
        if (data.results) {
          if (payload?.limit !== undefined) {
            data.results = data.results.slice(0, payload.limit);
          }
          const results = data.results;
          await phase.tally.measure("redact", () =>
            redactWorkflowLinks(
              results,
              ctx.authConfig.mode === "none",
              nestedRunReadDecider(ctx, socket, principal, canonical),
            ));
          phase.tally.add("results", data.results.length);
        }
        send(socket, {
          type: "model.output.search",
          id: requestId,
          payload: { data },
        });
      });
    }, controller.signal);
  } catch (error) {
    // a scan stopped by the cancel answers as one that ran to the end does
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "model_output_search_failed",
      message,
      clientErrorDetails(error),
    );
  }
}

export async function handleModelUsageSummary(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelUsageSummaryPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const outputRepo = ctx.repoContext.outputRepo;
    const canonical = canonicalResources(ctx, controller.signal);
    const readable = outputReadability(canonical, socket, principal, ctx);
    // decides afresh once the scan is done, as filterOutputItems does, so a
    // grant revoked while the summary waited for its reads does not count
    let finalCheck: ReturnType<typeof outputReadability> | undefined;

    const deps: ModelUsageSummaryDeps = {
      findAllOutputsGlobal: (selectReadable) =>
        outputRepo.findAllGlobalSummaries(controller.signal, selectReadable),
      findAllOutputsGlobalSince: (cutoff, selectReadable) =>
        outputRepo.findAllGlobalSince(
          cutoff,
          controller.signal,
          selectReadable,
        ),
      findAllDefinitions: () =>
        ctx.repoContext.definitionRepo.findAllIncludingAutoGlobal(),
      resolveModelNames: (keys) =>
        resolveModelNames(canonical, keys, controller.signal),
      definitionNameById: (id) => canonical.anyModelName(id),
      resolveWorkflowNames: (ids) =>
        workflowNamesOf(canonical.workflowRepo, ids),
      ...candidateReadability(ctx, readable),
      isReadable: (group) => {
        finalCheck ??= outputReadability(canonical, socket, principal, ctx);
        return finalCheck(group);
      },
    };

    await withDiagnosticArea("output_search", async () => {
      let data: ModelUsageSummaryData | undefined;
      await consumeStream(
        modelUsageSummary(libCtx, deps, {
          since: payload?.since,
          until: payload?.until,
          recentLimit: payload?.recentLimit,
        }),
        {
          resolving: () => {},
          completed: (e) => {
            data = e.data;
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
      if (!data) throw new Error("The usage summary completed without data");

      const summary = data;
      await observeDiagnosticPhase("response", {}, async (phase) => {
        phase.tally.add("extension_workflow_walks", 0);
        await phase.tally.measure("redact", () =>
          redactWorkflowLinks(
            summary.models.flatMap((model) => model.recent),
            ctx.authConfig.mode === "none",
            nestedRunReadDecider(ctx, socket, principal, canonical),
          ));
        phase.tally.add("results", summary.models.length);
        send(socket, {
          type: "model.usage.summary",
          id: requestId,
          payload: { data: summary },
        });
      });
    }, controller.signal);
  } catch (error) {
    // a scan stopped by the cancel answers as one that ran to the end does
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "model_usage_summary_failed",
      message,
      clientErrorDetails(error),
    );
  }
}

export async function handleModelMethodHistoryGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelMethodHistoryGetPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // resolve first and authorize every model that owns the output read, not the
  // raw argument
  const access = await resolveOutputAccess(
    ctx.repoContext.definitionRepo,
    async () => {
      const deps = await createModelOutputGetDeps(
        ctx.repoDir,
        ctx.datastoreResolver,
        ctx.repoContext.definitionRepo,
        ctx.repoContext.unreadableContent,
      );
      return {
        deps,
        reference: await resolveOutputReference(
          deps,
          payload.outputIdOrModelName,
        ),
      };
    },
    payload.outputIdOrModelName,
    ["model"],
  );
  const authorized = authorizeReferenceAccess(
    socket,
    requestId,
    principal,
    "read",
    access,
    payload.outputIdOrModelName,
    ["model"],
    ctx,
    "model_method_history_get_failed",
  );
  if (!authorized) return;
  const { deps, reference } = authorized;

  try {
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelOutputGet(libCtx, deps, payload.outputIdOrModelName, { reference }),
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

    if (!result) {
      sendError(socket, requestId, "not_found", "Method history not found");
      return;
    }

    send(socket, {
      type: "model.method.history.get",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "model_method_history_get_failed",
      message,
    );
  }
}

export async function handleModelMethodHistoryLogs(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelMethodHistoryLogsPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // resolve first and authorize every model that owns the output read, not the
  // raw argument
  const access = await resolveOutputAccess(
    ctx.repoContext.definitionRepo,
    async () => {
      const deps = await createModelMethodHistoryLogsDeps(
        ctx.repoDir,
        ctx.datastoreResolver,
        ctx.repoContext.definitionRepo,
        ctx.repoContext.unreadableContent,
      );
      deps.readLogFile = containedLogFileReader(ctx.repoDir, deps.readLogFile);
      return {
        deps,
        reference: await resolveOutputReference(
          deps,
          payload.outputIdOrModelName,
        ),
      };
    },
    payload.outputIdOrModelName,
    ["model"],
  );
  const authorized = authorizeReferenceAccess(
    socket,
    requestId,
    principal,
    "read",
    access,
    payload.outputIdOrModelName,
    ["model"],
    ctx,
    "model_method_history_logs_failed",
  );
  if (!authorized) return;
  const { deps, reference } = authorized;

  try {
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelMethodHistoryLogs(libCtx, deps, {
        outputIdOrModelName: payload.outputIdOrModelName,
        tail: payload.tail,
        repoDir: ctx.repoDir,
        reference,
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

    if (!result) {
      sendError(
        socket,
        requestId,
        "not_found",
        "Method history logs not found",
      );
      return;
    }

    send(socket, {
      type: "model.method.history.logs",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "model_method_history_logs_failed",
      message,
    );
  }
}

export async function handleModelMethodHistorySearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelMethodHistorySearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const outputRepo = ctx.repoContext.outputRepo;
    const definitionRepo = ctx.repoContext.definitionRepo;

    // one owner lookup per definition names the outputs and authorizes them
    const canonical = canonicalResources(ctx, controller.signal);

    // the scan stops when the request is cancelled
    const deps: ModelOutputSearchDeps = {
      findAllOutputsGlobal: () =>
        outputRepo.findAllGlobalSummaries(controller.signal),
      findAllDefinitions: () => definitionRepo.findAllIncludingAutoGlobal(),
      resolveModelNames: (keys) =>
        resolveModelNames(canonical, keys, controller.signal),
    };

    await withDiagnosticArea("output_search", async () => {
      let result: Record<string, unknown> | undefined;
      await consumeStream(
        modelOutputSearch(libCtx, deps, { query: payload?.query }),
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

      const data = (result ?? {}) as {
        results?: ModelOutputSearchItem[];
      };
      const results = data.results;
      if (results) {
        data.results = await observeDiagnosticPhase(
          "authorization",
          {},
          async (phase) => {
            phase.tally.add("items", results.length);
            const readable = await filterOutputItems(
              results,
              canonical,
              socket,
              principal,
              ctx,
            );
            phase.tally.add("readable", readable.length);
            return readable;
          },
        );
      }
      await observeDiagnosticPhase("response", {}, (phase) => {
        phase.tally.add("results", data.results?.length ?? 0);
        send(socket, {
          type: "model.method.history.search",
          id: requestId,
          payload: { data },
        });
        return Promise.resolve();
      });
    }, controller.signal);
  } catch (error) {
    // a scan stopped by the cancel answers as one that ran to the end does
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    const message = sanitizeErrorForClient(error);
    sendError(
      socket,
      requestId,
      "model_method_history_search_failed",
      message,
    );
  }
}

export async function handleModelValidate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelValidatePayload,
): Promise<void> {
  // without a model this validates every model the caller may read, and only
  // those; a named model is resolved first
  const modelIdOrName = payload?.modelIdOrName;
  let model:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let include:
    | ((entry: DefinitionLookupResult) => boolean)
    | undefined;
  // an empty string reads as absent, exactly as libswamp reads it
  if (!modelIdOrName) {
    if (
      !authorizeAnyOrReject(socket, requestId, principal, "read", "model", ctx)
    ) return;
    const readable = resourceDecider(socket, principal, "read", ctx);
    include = (entry) => readable(modelAccessResource(entry, "model"));
  } else {
    const target = await resolveModelTarget(
      ctx.repoContext.definitionRepo,
      modelIdOrName,
    );
    if (
      !authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        modelIdOrName,
        "model",
        ctx,
        "model_validate_failed",
      )
    ) return;
    model = targetArgument(target, modelIdOrName);
  }

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createModelValidateDeps(
      ctx.repoDir,
      {
        labels: payload?.labels,
        method: payload?.method,
      },
      ctx.datastoreResolver,
      ctx.repoContext.unifiedDataRepo,
      ctx.repoContext.catalogStore,
      ctx.repoContext.definitionRepo,
    );

    let result: Record<string, unknown> | undefined;
    // in a root unit of work with no push: checks that write stage into the
    // root instead of reaching the hook through signalChange's fallback;
    // nothing pushes here
    await runInRootUnitOfWork(
      ctx.repoContext,
      { flush: undefined },
      () =>
        consumeStream(
          modelValidate(libCtx, deps, {
            modelIdOrName: model?.idOrName,
            byId: model?.byId,
            expectedName: model?.expectedName,
            include,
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
        ),
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "model.validate",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_validate_failed", message);
  }
}

export async function handleModelEvaluate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelEvaluatePayload,
): Promise<void> {
  // without a model this evaluates every model, since evaluation orders them in
  // one dependency graph, but saves and returns only those the caller may read;
  // a named model is resolved first
  const modelIdOrName = payload?.modelIdOrName;
  let model:
    | { idOrName: string; byId: boolean; expectedName?: string }
    | undefined;
  let include:
    | ((entry: DefinitionLookupResult) => boolean)
    | undefined;
  // an empty string reads as absent, exactly as libswamp reads it
  if (!modelIdOrName) {
    if (
      !authorizeAnyOrReject(socket, requestId, principal, "read", "model", ctx)
    ) return;
    const readable = resourceDecider(socket, principal, "read", ctx);
    include = (entry) => readable(modelAccessResource(entry, "model"));
  } else {
    const target = await resolveModelTarget(
      ctx.repoContext.definitionRepo,
      modelIdOrName,
    );
    if (
      !authorizeResolved(
        socket,
        requestId,
        principal,
        "read",
        target,
        modelIdOrName,
        "model",
        ctx,
        "model_evaluate_failed",
      )
    ) return;
    model = targetArgument(target, modelIdOrName);
  }
  // a later --last-evaluated run replays what evaluate saves, so save only what
  // the caller may run, decided as resolvedRunAllowed decides a run; a caller
  // who may only read gets the evaluation back unsaved
  const runnable = resourceDecider(socket, principal, "run", ctx);
  const administrable = resourceDecider(socket, principal, "admin", ctx);
  const persist = (entry: DefinitionLookupResult) => {
    const resource = modelAccessResource(entry, "model");
    return isAdminOnlyModelType(
        undefined,
        entry.type.normalized,
        ctx.authConfig.restrictedModelTypes,
      )
      ? administrable({ kind: "access", name: "*", fields: resource.fields })
      : runnable(resource);
  };

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createModelEvaluateDeps(
      ctx.repoDir,
      ctx.datastoreResolver,
      ctx.repoContext.unifiedDataRepo,
      ctx.repoContext.catalogStore,
      ctx.repoContext.definitionRepo,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      modelEvaluate(libCtx, deps, {
        modelIdOrName: model?.idOrName,
        byId: model?.byId,
        expectedName: model?.expectedName,
        include,
        persist,
      }),
      {
        evaluating: () => {},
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

    send(socket, {
      type: "model.evaluate",
      id: requestId,
      payload: { data },
    });
  } catch (error) {
    // evaluating every model can fail on one the caller may not read, and the
    // error may name it, so such a caller gets no detail
    const message = !model &&
        !(await readsEveryModel(socket, principal, ctx))
      ? "Evaluating every behavior failed"
      : sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_evaluate_failed", message);
  }
}

async function readsEveryModel(
  socket: WebSocket,
  principal: Principal | null,
  ctx: ConnectionContext,
): Promise<boolean> {
  try {
    const readable = resourceDecider(socket, principal, "read", ctx);
    const all = await ctx.repoContext.definitionRepo.findAllGlobal();
    return all.every((entry) => readable(modelAccessResource(entry, "model")));
  } catch {
    return false;
  }
}

export async function handleModelEdit(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelEditPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const adminDefined = adminDefinedTypes();
  if (rejectEditWithoutContent(socket, requestId, payload.content)) return;

  // authorize the model by its canonical name and full fields, not the raw
  // id-or-name: a grant matches the resource name, so an id would sidestep
  // name-scoped denies
  let resolved: Awaited<ReturnType<typeof findDefinitionByIdOrName>> = null;
  try {
    resolved = await findDefinitionByIdOrName(
      ctx.repoContext.definitionRepo,
      payload.modelIdOrName,
    );
  } catch {
    // a model that cannot be loaded is authorized by the requested name and
    // then reported as not found
  }
  const current: ModelEditTarget | null = resolved
    ? {
      name: resolved.definition.name,
      modelType: resolved.type.normalized,
      tags: { ...resolved.definition.tags },
    }
    : null;
  const authorization = current
    ? modelEditAuthorization(
      current,
      await definitionWriteRestrictions(
        ctx.authConfig.restrictedModelTypes,
        current.modelType,
        adminDefined,
      ),
    )
    : {
      action: "write" as const,
      resource: unresolvedAccessResource("model", payload.modelIdOrName),
    };
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      authorization.action,
      authorization.resource,
      ctx,
    ).allowed
  ) return;
  if (!resolved) {
    sendError(
      socket,
      requestId,
      "not_found",
      `Behavior not found: ${payload.modelIdOrName}`,
    );
    return;
  }

  // the root pushes only once the success reply was sent
  let replied = false;
  await runInRootUnitOfWork(
    ctx.repoContext,
    {
      flush: () =>
        replied
          ? pushChangedToRemote(ctx, {
            onError: (error) =>
              logger.warn(
                "Failed to push behavior edit to remote datastore: {error}",
                { error },
              ),
          })
          : Promise.resolve(),
    },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = createModelEditDeps(
          ctx.repoDir,
          ctx.repoContext.definitionRepo,
        );

        let result: Record<string, unknown> | undefined;
        let approvalKept = false;
        await consumeStream(
          modelEdit(libCtx, {
            ...deps,
            updateFromStdin: async (stored, type, content, beforeSave) => {
              const saved = await deps.updateFromStdin(
                stored,
                type,
                content,
                async (updated) => {
                  if (beforeSave && !await beforeSave(updated)) return false;
                  try {
                    await endApprovalOfChanged(
                      ctx,
                      type.normalized,
                      updated,
                      adminDefined,
                    );
                    return true;
                  } catch (error) {
                    logger
                      .error`An edit was not saved, since serve could not end what an admin approved before it: ${error}`;
                    approvalKept = true;
                    return false;
                  }
                },
              );
              if (saved && await adminDefined(type.normalized)) {
                await approveAdminDefinition(
                  ctx,
                  type.normalized,
                  saved,
                  adminDefined,
                  () =>
                    isAccessAdmin(
                      socket,
                      requestId,
                      principal,
                      ctx,
                      modelAccessResource({ definition: saved, type }),
                    ),
                );
              }
              return saved;
            },
          }, {
            modelIdOrName: resolved.definition.id,
            byId: true,
            expectedName: resolved.definition.name,
            principalId: principal ? principalToString(principal) : undefined,
            stdinContent: payload.content,
            allowRename: payload.allowRename === true,
            // every save is authorized against the edited model too, on every
            // save rather than only a detected change, so a concurrent retag
            // between the lookup and the save cannot skip it
            authorizeUpdate: async (before, after) => {
              const { action, resource } = modelEditAuthorization(
                after,
                await definitionWriteRestrictions(
                  ctx.authConfig.restrictedModelTypes,
                  after.modelType,
                  adminDefined,
                ),
              );
              if (
                !authorizeOrReject(
                  socket,
                  requestId,
                  principal,
                  action,
                  resource,
                  ctx,
                ).allowed
              ) return false;
              // a control-plane or restricted model is edited as admin, which
              // covers its tags; any other retag or rename needs `tag`, judged
              // against the tags stored now too
              if (resource.kind !== "model" || action !== "write") return true;
              const stored = await findDefinitionByIdGlobal(
                ctx.repoContext.definitionRepo,
                resolved.definition.id,
                before.name,
              );
              return authorizeRetag(socket, requestId, principal, {
                prior: (tags) => modelEditResource({ ...before, tags }),
                after: resource,
                loaded: before.tags,
                stored: stored ? { ...stored.definition.tags } : null,
                afterTags: after.tags,
              }, ctx);
            },
            // the expressions the edit adds are authorized against this writer;
            // those already stored are not
            authorizeContent: async (before, after) => {
              const beforeData = before.toData();
              const afterData = after.toData();
              // an edit to what self or inputs read can retarget a stored
              // reference computed from them
              const refusal = await authorizeExpressionReferences(
                socketAuthority(socket, requestId, principal, ctx),
                ctx,
                expressionsAddedByEdit(
                  analyzeContentExpressions(beforeData),
                  analyzeContentExpressions(afterData),
                  definitionRetargetSourcesChanged(beforeData, afterData),
                ),
                "allowed",
              );
              if (!refusal) return true;
              sendError(socket, requestId, "unauthorized", refusal.message);
              return false;
            },
          }),
          {
            resolving: () => {},
            launching: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(
                approvalKept
                  ? "The edit was not saved: the server's record of what an admin approved could not be updated. Try again later."
                  : e.error.message,
              );
            },
          },
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "model.edit",
          id: requestId,
          payload: { data: result ?? {} },
        });
        replied = true;
      } catch (error) {
        // a denied rename or retag was already reported by authorizeOrReject
        if (wasRequestErrored(socket, requestId)) return;
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "model_edit_failed", message);
      }
    },
  );
}

/**
 * a control-plane model is its access record, so editing one, or editing a
 * model into one, needs admin; a restricted type needs admin on access:*,
 * judged on its fields, as creating or running one does
 */
function modelEditAuthorization(
  target: ModelEditTarget,
  restrictedModelTypes: readonly string[],
): { action: Action; resource: AccessResource } {
  if (isControlPlaneModelType(target.modelType)) {
    return {
      action: "write",
      resource: controlPlaneRecordResource(target.modelType, {
        name: target.name,
        tags: target.tags,
      }),
    };
  }
  const resource = modelEditResource(target);
  if (isAdminOnlyModelType(undefined, target.modelType, restrictedModelTypes)) {
    return {
      action: "admin",
      resource: { kind: "access", name: "*", fields: resource.fields },
    };
  }
  return { action: "write", resource };
}

/** who may promote over a behavior, and so may see its vault references */
function mayReadDefinition(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  target: ModelEditTarget,
  ctx: ConnectionContext,
): boolean {
  if (isAppRequestId(requestId)) return false;
  if (isControlPlaneModelType(target.modelType)) return false;
  const edit = modelEditAuthorization(
    target,
    ctx.authConfig.restrictedModelTypes,
  );
  const resource = modelEditResource(target);
  return isAllowed(socket, principal, "read", resource, ctx) &&
    isAllowed(socket, principal, "write", resource, ctx) &&
    isAllowed(socket, principal, edit.action, edit.resource, ctx);
}

function modelEditResource(target: ModelEditTarget): AccessResource {
  return {
    kind: "model",
    name: target.name,
    fields: {
      modelType: target.modelType,
      name: target.name,
      tags: target.tags,
    },
  };
}

export async function handleModelTypeDescribe(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ModelTypeDescribePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createTypeDescribeDeps();
    const modelType = ModelType.create(payload.typeArg);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      typeDescribe(libCtx, deps, modelType),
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

    send(socket, {
      type: "model.type.describe",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_type_describe_failed", message);
  }
}

export async function handleModelTypeSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ModelTypeSearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      "model",
      ctx,
    )
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    await modelRegistry.ensureLoaded();
    const deps: TypeSearchDeps = {
      getRegisteredTypes: () => modelRegistry.publicTypes(),
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      typeSearch(libCtx, deps, { query: payload?.query }),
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

    send(socket, {
      type: "model.type.search",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "model_type_search_failed", message);
  }
}

const WORKFLOW_LINK_DECISION_CONCURRENCY = 8;

/**
 * a linkage whose workflow does not resolve cannot be authorized, so it is
 * dropped too unless the server has no authorization
 */
export async function redactWorkflowLinks(
  items: Pick<
    ModelOutputSearchItem,
    "workflowId" | "workflowName" | "workflowRunId" | "stepName"
  >[],
  unrestricted: boolean,
  canRead: (workflow: NamedWorkflow) => Promise<boolean>,
): Promise<void> {
  const slice = new TimeSlice();
  const workflowKey = (workflowId: string, workflowName: string) =>
    JSON.stringify([workflowId, workflowName]);
  const decided = new Map<string, boolean>();
  if (!unrestricted) {
    const pending = new Map<string, NamedWorkflow>();
    for (const item of items) {
      if (slice.over) await slice.next();
      if (item.workflowId === undefined || !item.workflowName) continue;
      const key = workflowKey(item.workflowId, item.workflowName);
      if (!pending.has(key)) {
        pending.set(key, {
          workflowId: item.workflowId,
          workflowName: item.workflowName,
        });
      }
    }
    currentDiagnosticTally().add("workflows_decided", pending.size);
    const entries = [...pending];
    const answers = await mapBounded(
      entries,
      WORKFLOW_LINK_DECISION_CONCURRENCY,
      ([, workflow]) => canRead(workflow),
    );
    entries.forEach(([key], i) => decided.set(key, answers[i]));
  }
  for (const item of items) {
    if (slice.over) await slice.next();
    if (
      item.workflowId === undefined && item.workflowRunId === undefined &&
      item.stepName === undefined
    ) continue;
    const readable = unrestricted ||
      (item.workflowId !== undefined && !!item.workflowName &&
        decided.get(workflowKey(item.workflowId, item.workflowName)) === true);
    if (!readable) {
      delete item.workflowId;
      delete item.workflowName;
      delete item.workflowRunId;
      delete item.stepName;
    }
  }
}

type OutputReadKey = Pick<
  ModelOutputSearchItem,
  "definitionId" | "type" | "modelName" | "methodName"
>;

/**
 * bounds how many definitions naming a search's results are looked up at once,
 * so a request's open definition files stay bounded
 */
const MODEL_NAME_LOOKUP_CONCURRENCY = 8;

/**
 * each id is looked up once per request, so overlapping lookups still read each
 * definition once; a cancel or failed lookup starts no further lookup, and
 * those started finish before this returns
 */
export async function resolveModelNames(
  canonical: CanonicalResources,
  keys: ReadonlyArray<{ type: { normalized: string }; definitionId: string }>,
  signal: AbortSignal,
): Promise<Array<string | undefined>> {
  const names = new Array<string | undefined>(keys.length);
  let next = 0;
  let failed = false;
  const lookUp = async () => {
    try {
      while (!failed && next < keys.length) {
        signal.throwIfAborted();
        const index = next++;
        const { type, definitionId } = keys[index];
        names[index] = await canonical.modelName(
          definitionId,
          type.normalized,
        );
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  const settled = await Promise.allSettled(
    Array.from(
      { length: Math.min(MODEL_NAME_LOOKUP_CONCURRENCY, keys.length) },
      lookUp,
    ),
  );
  for (const result of settled) {
    if (result.status === "rejected") throw result.reason;
  }
  return names;
}

/**
 * judged on every model owning its definition id, with the method it ran, so a
 * methods-scoped or tag-conditioned grant applies; decided once per distinct
 * key on the request's owner lookups
 */
export function outputReadability(
  canonical: CanonicalResources,
  socket: WebSocket,
  principal: Principal | null,
  ctx: ConnectionContext,
): (key: OutputReadKey) => Promise<boolean> {
  const readable = resourceReadability(
    async (key: OutputReadKey) =>
      (await canonical.modelOwners(
        key.definitionId,
        key.type,
        key.modelName ?? key.definitionId,
        "model",
      )).map((owner) => ({
        ...owner,
        fields: { ...owner.fields, methodName: key.methodName },
      })),
    socket,
    principal,
    "read",
    ctx,
  );
  const decided = new Map<string, Promise<boolean>>();
  return (key) => {
    const id = JSON.stringify([
      key.type,
      key.definitionId,
      key.modelName ?? key.definitionId,
      key.methodName,
    ]);
    let allowed = decided.get(id);
    if (allowed === undefined) {
      allowed = readable(key);
      decided.set(id, allowed);
    }
    return allowed;
  };
}

/** with authorization off nothing is asked and every file is read */
function candidateReadability(
  ctx: ConnectionContext,
  readable: (key: OutputReadKey) => Promise<boolean>,
): Pick<ModelOutputSearchDeps, "canRead"> {
  if (ctx.authConfig.mode === "none") return {};
  return {
    canRead: (candidates) =>
      observeDiagnosticPhase(
        "candidate_authorization",
        {},
        async (phase) => {
          phase.tally.add("keys", candidates.length);
          const answers = await Promise.all(candidates.map(readable));
          phase.tally.add(
            "readable_keys",
            answers.filter((answer) => answer).length,
          );
          return answers;
        },
      ),
  };
}

// listings, not findAll: the request's lookups share the listing scan, and
// findAll would parse every extension workflow besides
async function workflowNamesOf(
  workflowRepo: WorkflowRepository,
  ids: ReadonlySet<string>,
): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();
  for (const workflow of await listWorkflows(workflowRepo)) {
    if (ids.has(workflow.id) && !names.has(workflow.id)) {
      names.set(workflow.id, workflow.name);
    }
  }
  return names;
}

async function filterOutputItems(
  items: ModelOutputSearchItem[],
  canonical: CanonicalResources,
  socket: WebSocket,
  principal: Principal | null,
  ctx: ConnectionContext,
): Promise<ModelOutputSearchItem[]> {
  if (ctx.authConfig.mode === "none") return items;
  const readable = outputReadability(canonical, socket, principal, ctx);
  const kept: ModelOutputSearchItem[] = [];
  const slice = new TimeSlice();
  for (const item of items) {
    if (slice.over) await slice.next();
    if (await readable(item)) kept.push(item);
  }
  return kept;
}

/**
 * the raw string when it does not parse: the operation then reports the invalid
 * type itself, inside its own error handling
 */
function normalizedTypeOrRaw(typeArg: string): string {
  try {
    return ModelType.create(typeArg).normalized;
  } catch {
    return typeArg;
  }
}
