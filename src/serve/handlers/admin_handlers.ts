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

import { inspectBehaviorNames } from "../../infrastructure/datastore_v3/definition_name_inspection.ts";
import { summarizeServeReload } from "../serve_reload_summary.ts";
import { runGeneratorWithoutVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import { isAbsolute, join, relative, resolve } from "@std/path";
import { runProgressSnapshots } from "../../domain/remote/run_progress.ts";
import { parseExtensionVersionArgument } from "../../domain/extensions/extension_version_argument.ts";
import {
  DEFAULT_STALE_TTL_MS,
  InstanceHeartbeatService,
} from "../instance_heartbeat.ts";
import { shownEventSource } from "../event_sources/event_source_config.ts";
import type { MergedServeOptions } from "../serve_config.ts";
import {
  type ActiveRun,
  STALE_TTL_MS,
} from "../../domain/models/active_run.ts";
import {
  auditTimeline,
  createAuditTimelineDeps,
} from "../../libswamp/audit/timeline.ts";
import { buildAggregateState } from "../../libswamp/extensions/doctor_aggregate.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import {
  createRepoPendingLockfileStore,
  createRootLockfileSync,
  type LockfileTransaction,
  ManagedLockfileTransaction,
  withManagedLockfileTransaction,
} from "../../libswamp/extensions/managed_lockfile_transaction.ts";
import {
  createDatastoreSetupDeps,
  type DatastoreSetupDeps,
  datastoreSetupExtension,
  type DatastoreSetupExtensionInput,
} from "../../libswamp/datastores/setup.ts";
import {
  createDatastoreStatusDeps,
  datastoreStatus,
  quarantineStatusOf,
} from "../../libswamp/datastores/status.ts";
import {
  createDoctorSecretsDeps,
  doctorSecrets,
} from "../../libswamp/models/doctor_secrets.ts";
import {
  createDoctorVaultsDeps,
  doctorVaults,
} from "../../libswamp/models/doctor_vaults.ts";
import {
  createExtensionInfoDeps,
  extensionInfo,
} from "../../libswamp/extensions/info.ts";
import {
  createExtensionListDeps,
  extensionList,
} from "../../libswamp/extensions/list.ts";
import {
  createExtensionPullDeps,
  extensionPull,
  resolveServerUrl,
  validateExtensionName,
} from "../../libswamp/extensions/pull.ts";
import {
  createExtensionRmDeps,
  extensionRm,
} from "../../libswamp/extensions/rm.ts";
import {
  createDependencyUpgrader,
  createExtensionUpdateDeps,
  extensionUpdate,
} from "../../libswamp/extensions/update.ts";
import {
  createModelDeleteDeps,
  modelDelete,
} from "../../libswamp/models/delete.ts";
import {
  createVaultMigrateDeps,
  vaultMigrate,
  vaultMigratePreview,
} from "../../libswamp/vaults/migrate.ts";
import {
  createWorkerListDeps,
  createWorkerTokenListDeps,
  workerList,
  workerTokenList,
} from "../../libswamp/worker/list.ts";
import { createWorkerModelRunDeps } from "../../libswamp/worker/run_deps.ts";
import {
  createWorkerQueueListDeps,
  workerQueueList,
} from "../../libswamp/worker/queue_list.ts";
import {
  createWorkerLeaseListDeps,
  workerLeaseList,
} from "../../libswamp/worker/lease_list.ts";
import {
  createWorkerTokenCreateDeps,
  workerTokenCreate,
} from "../../libswamp/worker/token_create.ts";
import {
  createWorkerTokenRevokeDeps,
  workerTokenRevoke,
} from "../../libswamp/worker/token_revoke.ts";
import {
  createWorkerTokenRotateDeps,
  workerTokenRotate,
  type WorkerTokenRotateData,
} from "../../libswamp/worker/token_rotate.ts";
import {
  createWorkerTokenRevealDeps,
  workerTokenReveal,
  type WorkerTokenRevealData,
} from "../../libswamp/worker/token_reveal.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { runFileSink } from "../../infrastructure/logging/run_file_sink.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import {
  createNamespaceListDeps,
  datastoreNamespaceList,
} from "../../libswamp/datastores/namespace_list.ts";
import {
  doctorDatastores,
  type DoctorDatastoresDeps,
} from "../../libswamp/datastores/doctor_datastores.ts";
import {
  compareCatalogToDisk,
  findUnmigratedData,
  scanV2RenameDamage,
  scanV3RenameDamage,
} from "../../libswamp/datastores/datastore_scans.ts";
import { catchUpServeReadModel } from "../datastore_api.ts";
import { scanOrphanedLogs } from "../../domain/data/orphaned_logs.ts";
import { scanMixedKindNames } from "../../infrastructure/persistence/mixed_kind_data_names.ts";
import { namespaceFromResolver } from "../../infrastructure/persistence/repository_factory.ts";
import { scanUnreadableVersions } from "../../infrastructure/persistence/unreadable_data_versions.ts";
import { v3CheckoutFilterRefusal } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import {
  doctorExtensions,
  type DoctorExtensionsDeps,
  type DoctorRegistryDeps,
  extensionMemberDoctorDeps,
  missingExtensionsDoctorDep,
  toDoctorKeptBundles,
  toDoctorWarnings,
} from "../../libswamp/extensions/doctor.ts";
import type { SignalTriggerContext } from "../../libswamp/extensions/doctor_signal_triggers.ts";
import {
  doctorWorkflowDirs,
  doctorWorkflows,
  type DoctorWorkflowsDeps,
} from "../../libswamp/workflows/doctor.ts";
import { extensionInstall } from "../../libswamp/extensions/install.ts";
import {
  extensionSearch,
  type ExtensionSearchDeps,
} from "../../libswamp/extensions/search.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { modelMethodRun } from "../../libswamp/models/run.ts";
import {
  ReconcileFromDiskService,
  type ReconcileTransition,
} from "../../libswamp/extensions/reconcile_from_disk_service.ts";
import type { TriggerOverride } from "../../libswamp/workflows/scheduled_execution.ts";
import { createUpgradeInstaller } from "../../libswamp/extensions/upgrade_extension_service.ts";
import {
  workerPrune,
  type WorkerPruneDeps,
} from "../../libswamp/worker/prune.ts";
import {
  WORKER_MODEL_TYPE,
  WORKER_STATE_DATA_NAME,
} from "../../domain/models/worker/worker_model.ts";
import { fleetMemberSuffix } from "../worker_gateway.ts";
import { DEFAULT_WORKER_GC_GRACE_PERIOD_MS } from "../worker_gc_service.ts";
import { createWorkerPruneListing } from "../worker_prune_listing.ts";
import {
  type DatastoreConfig,
  externalFilesystemDatastoreRoot,
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { FilesystemDatastoreVerifier } from "../../infrastructure/persistence/filesystem_datastore_verifier.ts";

import {
  resolveConfigTierPath,
  resolveDatastoreConfig,
} from "../../cli/resolve_datastore.ts";
import { createExtensionInstallDeps } from "../../cli/create_extension_install_deps.ts";
import { loadIdentity } from "../../cli/load_identity.ts";
import { resolveModelsDir } from "../../cli/resolve_models_dir.ts";
import type {
  AuditTimelinePayload,
  DatastoreSetupExtensionPayload,
  DoctorDatastoresPayload,
  ExtensionChangeServeReload,
  ExtensionInfoPayload,
  ExtensionPullPayload,
  ExtensionRmPayload,
  ExtensionSearchPayload,
  ExtensionUpdatePayload,
  VaultMigratePayload,
  WorkerLeaseListPayload,
  WorkerListPayload,
  WorkerProbeResult,
  WorkerPrunePayload,
  WorkerTokenCreatePayload,
  WorkerTokenRevealPayload,
  WorkerTokenRevokePayload,
  WorkerTokenRotatePayload,
  WorkerVerifyPayload,
} from "../protocol.ts";
import { dispatchFleetProbe } from "../fleet_probe_dispatch.ts";
import {
  retentionScanSourcesFor,
  scanRetention,
} from "../../libswamp/datastores/retention_check.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import { ownerGoneDecider } from "../suspended_run_cancel.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { isExtensionBackedDatastore } from "../../infrastructure/persistence/managed_config_lockfile.ts";
import { datastoreGlobalLock } from "../../infrastructure/persistence/datastore_global_lock.ts";
import {
  transitionalInstalledNames,
  transitionalLocalLockfilePath,
} from "../../infrastructure/persistence/installed_entries.ts";
import { ExtensionApiClient } from "../../infrastructure/http/extension_api_client.ts";
import { ExtensionCatalogStore } from "../../infrastructure/persistence/extension_catalog_store.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { ExtensionRepository } from "../../infrastructure/persistence/extension_repository.ts";
import { resolveMountedSourceDirs } from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { readLocalManifestIdentity } from "../../infrastructure/persistence/local_manifest_reader.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { runInRootUnitOfWork } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { pushNamespaceCounted } from "../../infrastructure/persistence/push_paths.ts";
import { EmbeddedDenoRuntime } from "../../infrastructure/runtime/embedded_deno_runtime.ts";
import {
  getExtensionLoadWarnings,
  resetExtensionLoadWarnings,
} from "../../infrastructure/logging/extension_load_warnings.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { localOwnerLiveness } from "../../infrastructure/persistence/run_tracker_store.ts";
import { resolvePrimaryTool } from "../../domain/repo/primary_tool.ts";
import { resolveUniqueLocalSkillsDirs } from "../../domain/repo/skill_dirs.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  runRecordFinder,
  settleInterruptedWorkflowRows,
  settleUnreadableRun,
} from "../../domain/workflows/orphaned_run_reaper.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import { webhookTypeRegistry } from "../../domain/webhooks/webhook_type_registry.ts";
import { auditSinkTypeRegistry } from "../../domain/serve_audit/audit_sink_type_registry.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import type { Principal } from "../../domain/access/principal.ts";
import {
  accessCallerOf,
  authorizeOrReject,
  authorizeVaultOrReject,
  type ConnectionContext,
  describeErrorForClient,
  handlerLibSwampContext,
  isAllowed,
  LibSwampStreamError,
  pushChangedToRemote,
  sanitizeErrorForClient,
  send,
  sendError,
} from "./shared.ts";
import {
  type AccessResource,
  kindResource,
} from "../../domain/access/access_decision_service.ts";
import {
  WORKER_INVENTORY_RESOURCE,
  workerTokenRotateResource,
} from "../../domain/access/access_resources.ts";
import {
  performServeReload,
  resolveLockfilePath,
  type ServeReloadOptions,
} from "../extension_reload.ts";
import { isReservedVaultName, sendVaultUnavailable } from "./vault_handlers.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../../domain/vaults/control_plane_vault_provider.ts";
import { createV3LockfileSync } from "../../infrastructure/datastore_v3/v3_lockfile_sync.ts";
import { resolverEngine } from "../../domain/datastore/datastore_path_resolver.ts";
import {
  inspectV3Content,
  inspectV3KeptLineages,
  inspectV3ReplicaRestorable,
} from "../../infrastructure/datastore_v3/v3_content_inspection.ts";
import {
  HISTORY_COMPACT_BUDGET_MS,
  v3ClaimCommitLog,
  v3DatastoreConfigOf,
  v3DatastoreFor,
} from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import {
  datastoreHistoryCompact,
  type DatastoreHistoryCompactData,
} from "../../libswamp/datastores/compact_history.ts";
import {
  datastoreClaim,
  type DatastoreClaimData,
} from "../../libswamp/datastores/claim.ts";
import {
  datastoreRelease,
  type DatastoreReleaseData,
} from "../../libswamp/datastores/release.ts";
import { normalizeOwnerAddress } from "../../domain/datastore_v3/datastore_owner.ts";
import type {
  DatastoreClaimPayload,
  DatastoreLogPayload,
} from "../protocol.ts";
import {
  datastoreLog,
  type DatastoreLogData,
} from "../../libswamp/datastores/log.ts";
import { UserError } from "../../domain/errors.ts";
import { containsExpressions } from "../../domain/expressions/contains_expressions.ts";
import { createDefaultExtensionArchiveCache } from "../../infrastructure/persistence/extension_archive_cache.ts";

const MAX_LISTED_ACCEPTED_QUARANTINE = 50;

function resolveManagedPathsFromContext(
  ctx: ConnectionContext,
  marker:
    | import("../../infrastructure/persistence/repo_marker_repository.ts").RepoMarkerData
    | null,
): { lockfilePath: string } {
  if (marker?.datastore?.managedConfig) {
    const configBase = ctx.datastoreResolver.resolvePath("config");
    return {
      lockfilePath: join(configBase, "upstream_extensions.json"),
    };
  }
  const modelsDir = resolveModelsDir(marker);
  return {
    lockfilePath: join(
      isAbsolute(modelsDir) ? modelsDir : resolve(ctx.repoDir, modelsDir),
      "upstream_extensions.json",
    ),
  };
}

/**
 * under managedConfig on an extension-backed datastore the lockfile is shared,
 * so each change runs on the datastore copy under the global lock and is
 * published as it lands; otherwise undefined
 */
function extensionLockfileTransaction(
  ctx: ConnectionContext,
  marker:
    | import("../../infrastructure/persistence/repo_marker_repository.ts").RepoMarkerData
    | null,
  lockfilePath: string,
): LockfileTransaction | undefined {
  const { syncService, datastoreConfig } = ctx;
  const markDirty = ctx.repoContext.markDirty;
  const logger = getSwampLogger(["serve", "extension", "lockfile"]);
  // a v3 repo commits its managed lockfile through the commit log; serve holds
  // the writer lock for its lifetime
  if (
    markDirty && ctx.repoContext.commitLog !== undefined &&
    marker?.datastore?.managedConfig === true
  ) {
    return new ManagedLockfileTransaction({
      lockfilePath,
      inRoot: (fn) =>
        runInRootUnitOfWork(
          ctx.repoContext,
          { flush: undefined, checkpoint: () => Promise.resolve() },
          () => fn(),
        ),
      // the global lock serialises concurrent extension changes in serve, as on
      // v2
      lock: datastoreGlobalLock(datastoreConfig),
      sync: createV3LockfileSync({
        markDirty,
        lockfilePath,
        configBase: ctx.datastoreResolver.resolvePath("config"),
        commitLog: ctx.repoContext.commitLog,
      }),
      pending: createRepoPendingLockfileStore(ctx.repoDir),
      publishFailure: "defer",
      onWarning: (message, error) =>
        error === undefined ? logger.warn(message) : logger.warn(
          `${message}: {error}`,
          { error: error instanceof Error ? error.message : String(error) },
        ),
    });
  }
  if (!syncService || !markDirty || !isExtensionBackedDatastore(marker)) {
    return undefined;
  }
  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;
  return new ManagedLockfileTransaction({
    lockfilePath,
    // the hook itself, captured once for both the root and the publish: the
    // publish finds the root by hook identity
    inRoot: (fn) =>
      runInRootUnitOfWork(
        { markDirty },
        {
          flush: undefined,
          checkpoint: ({ signal }) =>
            pushNamespaceCounted(syncService, namespace, signal),
        },
        () => fn(),
      ),
    // taken inside the handler's exclusive sync gate: the gate always comes
    // before the global lock in serve
    lock: datastoreGlobalLock(datastoreConfig),
    sync: createRootLockfileSync({
      syncService,
      namespace,
      timeoutMs: resolveSyncTimeoutMs(datastoreConfig),
      lockfilePath,
      markDirty,
    }),
    pending: createRepoPendingLockfileStore(ctx.repoDir),
    // the change has applied on this instance, so the request succeeds; a
    // failed publish stays pending and the next extension change retries it
    publishFailure: "defer",
    onWarning: (message, error) =>
      error === undefined ? logger.warn(message) : logger.warn(
        `${message}: {error}`,
        { error: error instanceof Error ? error.message : String(error) },
      ),
  });
}

export async function handleWorkerList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: WorkerListPayload,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      WORKER_INVENTORY_RESOURCE,
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createWorkerListDeps(
      ctx.repoContext.dataQueryService,
      ctx.repoContext.definitionRepo,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      workerList(libCtx, deps, {
        includeDisconnected: payload?.showAll ?? false,
        disconnectedWithinMs: payload?.disconnectedWithinMs,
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

    send(socket, {
      type: "worker.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "worker_list_failed", message);
  }
}

export async function handleWorkerQueueList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createWorkerQueueListDeps(ctx.repoContext.dataQueryService);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      workerQueueList(libCtx, deps),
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
      type: "worker.queue.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "worker_queue_list_failed", message);
  }
}

export async function handleWorkerLeaseList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: WorkerLeaseListPayload,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createWorkerLeaseListDeps(
      ctx.repoContext.dataQueryService,
      ctx.repoContext.unifiedDataRepo.namespace,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      workerLeaseList(libCtx, deps, {
        dispatchIds: payload?.dispatchIds,
        endedWithinMs: payload?.endedWithinMs,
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

    send(socket, {
      type: "worker.lease.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "worker_lease_list_failed", message);
  }
}

export async function handleWorkerVerify(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerVerifyPayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  if (!ctx.workerGateway) {
    sendError(
      socket,
      requestId,
      "not_available",
      "Worker gateway not available",
    );
    return;
  }

  if (!ctx.dispatchService) {
    sendError(
      socket,
      requestId,
      "not_available",
      "Dispatch service not available",
    );
    return;
  }

  try {
    let workers = ctx.workerGateway.workers();

    if (payload?.workerName) {
      workers = workers.filter((w) => w.name === payload.workerName);
    } else if (payload?.labels) {
      const requiredLabels = payload.labels;
      workers = workers.filter((w) =>
        Object.entries(requiredLabels).every(([k, v]) => w.labels[k] === v)
      );
    }

    const connectedWorkers = workers.filter((w) => w.connected);
    const results: WorkerProbeResult[] = [];

    for (const worker of connectedWorkers) {
      if (controller.signal.aborted) break;
      results.push(
        await dispatchFleetProbe(
          ctx.dispatchService,
          ctx.repoContext.unifiedDataRepo,
          worker.name,
          "fleet-verify",
          controller.signal,
        ),
      );
    }

    send(socket, {
      type: "worker.verify",
      id: requestId,
      payload: {
        data: {
          workers: results,
          total: connectedWorkers.length,
          passed: results.filter((r) => r.status === "pass").length,
          failed: results.filter((r) => r.status !== "pass").length,
        },
      },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "worker_verify_failed", message);
  }
}

export async function handleDatastoreStatus(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const config = ctx.datastoreResolver.config();
    const explicitLeases = ctx.explicitLeases;
    const quarantine = ctx.quarantine;
    const deps = await createDatastoreStatusDeps(ctx.datastoreResolver, {
      ...(quarantine !== undefined
        ? {
          listQuarantine: async () => {
            const { records, truncated } = await quarantine.list(
              MAX_LISTED_ACCEPTED_QUARANTINE,
            );
            return { entries: records.map(quarantineStatusOf), truncated };
          },
        }
        : {}),
      // the caller is an admin, so each lease names its holder
      ...(explicitLeases !== undefined
        ? {
          listExplicitLeases: () =>
            explicitLeases().map((lease) => ({
              lockKey: lease.lockKey,
              holder: lease.principal,
              expiresAt: lease.expiresAt,
            })),
        }
        : {}),
      ...(resolverEngine(ctx.datastoreResolver) === "v3"
        ? {
          describeCommitLog: async () =>
            v3DatastoreFor(
              ctx.repoDir,
              await v3DatastoreConfigOf(ctx.repoDir, config),
            ).describe(),
        }
        : {}),
    });

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      datastoreStatus(libCtx, deps),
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
      type: "datastore.status",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "datastore_status_failed", message);
  }
}

export async function handleDatastoreLog(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DatastoreLogPayload | undefined,
  principal: Principal | null,
): Promise<void> {
  // a commit names subjects a member's data-read grants may not cover
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;
  if (resolverEngine(ctx.datastoreResolver) !== "v3") {
    sendError(
      socket,
      requestId,
      "datastore_log_v2",
      "This serve's datastore is v2, which keeps no commit log; swamp datastore migrate-v3 moves it to v3.",
    );
    return;
  }
  try {
    const location = await v3DatastoreConfigOf(
      ctx.repoDir,
      ctx.datastoreResolver.config(),
    );
    const store = v3DatastoreFor(ctx.repoDir, location).commitStore;
    let result: DatastoreLogData | undefined;
    let refused: { code: string; message: string } | undefined;
    await consumeStream(
      datastoreLog(handlerLibSwampContext(ctx), {
        source: location.path,
        history: () => store.history(),
        changesSince: (cursor, limit) => store.changesSince(cursor, limit),
        newestChanges: (limit) => store.newestChanges(limit),
        storedCursorRange: () => store.storedCursorRange(),
      }, {
        ...(payload?.since !== undefined ? { since: payload.since } : {}),
        ...(payload?.limit !== undefined ? { limit: payload.limit } : {}),
      }),
      {
        completed: (e) => {
          result = e.data;
        },
        error: (e) => {
          refused = { code: e.error.code, message: e.error.message };
        },
      },
    );
    if (refused !== undefined) {
      sendError(socket, requestId, refused.code, refused.message);
      return;
    }
    send(socket, {
      type: "datastore.log",
      id: requestId,
      payload: { data: result! },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "datastore_log_failed",
      sanitizeErrorForClient(error),
    );
  }
}

async function serveClaimCommitLog(ctx: ConnectionContext) {
  if (resolverEngine(ctx.datastoreResolver) !== "v3") return undefined;
  const config = await v3DatastoreConfigOf(
    ctx.repoDir,
    ctx.datastoreResolver.config(),
  );
  return v3ClaimCommitLog(ctx.repoDir, config, { confirmReplicated: true });
}

async function serveClaimDeps(ctx: ConnectionContext) {
  const commitLog = await serveClaimCommitLog(ctx);
  return commitLog === undefined ? {} : { commitLog };
}

function claimErrorCode(error: unknown, fallback: string): string {
  return error instanceof UserError && error.code !== undefined
    ? error.code
    : fallback;
}

export async function handleDatastoreClaim(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DatastoreClaimPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const address = normalizeOwnerAddress(payload.address);
    if (ctx.ownerAddress === undefined) {
      throw new UserError(
        "This serve was started without --address, so it cannot own its " +
          "datastore: restart it with --address " + address +
          ", then claim again. Nothing was changed.",
      );
    }
    if (address !== ctx.ownerAddress) {
      throw new UserError(
        `This serve's --address is ${ctx.ownerAddress}, not ${address}: ` +
          "claim the datastore for the address serve was started with. " +
          "Nothing was changed.",
      );
    }
    let result: DatastoreClaimData | undefined;
    await consumeStream(
      datastoreClaim(
        handlerLibSwampContext(ctx, { signal: controller.signal }),
        await serveClaimDeps(ctx),
        { address },
      ),
      {
        catching_up: () => {},
        completed: (e) => {
          result = e.data;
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
      type: "datastore.claim",
      id: requestId,
      payload: { data: result! },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      claimErrorCode(error, "datastore_claim_failed"),
      sanitizeErrorForClient(error),
    );
  }
}

export async function handleDatastoreRelease(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    let result: DatastoreReleaseData | undefined;
    await consumeStream(
      datastoreRelease(
        handlerLibSwampContext(ctx, { signal: controller.signal }),
        await serveClaimDeps(ctx),
      ),
      {
        completed: (e) => {
          result = e.data;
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
      type: "datastore.release",
      id: requestId,
      payload: { data: result! },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      claimErrorCode(error, "datastore_release_failed"),
      sanitizeErrorForClient(error),
    );
  }
}

/**
 * one history compaction on the leader, through its maintenance timer's
 * exclusivity only: never the gc mutex or sync gate, which retention holds
 * while it waits for that exclusivity
 */
export async function handleDatastoreHistoryCompact(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  const compaction = ctx.v3HistoryCompaction;
  try {
    let result: DatastoreHistoryCompactData | undefined;
    await consumeStream(
      datastoreHistoryCompact(
        handlerLibSwampContext(ctx, { signal: controller.signal }),
        compaction === undefined ? {} : {
          compact: (signal) =>
            compaction.compactNow(HISTORY_COMPACT_BUDGET_MS, signal),
        },
      ),
      {
        compacting: () => {},
        completed: (e) => {
          result = e.data;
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
      type: "datastore.history.compact",
      id: requestId,
      payload: { data: result! },
    });
  } catch (error) {
    if (
      error instanceof UserError &&
      (error.code === "maintenance_busy" || error.code === "not_leader")
    ) {
      sendError(socket, requestId, error.code, error.message);
      return;
    }
    if (
      controller.signal.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    sendError(
      socket,
      requestId,
      "datastore_history_compact_failed",
      sanitizeErrorForClient(error),
    );
  }
}

export async function handleExtensionList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(ctx.repoDir),
    );
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);
    const deps = await createExtensionListDeps(
      ctx.repoDir,
      lockfilePath,
      transitionalLocalLockfilePath(ctx.repoDir, marker, lockfilePath),
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      extensionList(libCtx, deps),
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
      type: "extension.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_list_failed", message);
  }
}

export async function handleExtensionSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ExtensionSearchPayload,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const serverUrl = resolveServerUrl();
    const identity = await loadIdentity();
    const client = new ExtensionApiClient(serverUrl, identity);
    const apiKey = identity.bearerToken;
    const deps: ExtensionSearchDeps = {
      searchExtensions: (params) =>
        client.searchExtensions(
          params as Parameters<typeof client.searchExtensions>[0],
          apiKey,
        ),
    };

    const toArray = (
      v: string | string[] | undefined,
    ): string[] | undefined =>
      v == null ? undefined : Array.isArray(v) ? v : [v];

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      extensionSearch(libCtx, deps, {
        query: payload?.query,
        collective: payload?.collective,
        platform: toArray(
          payload?.platform as string | string[] | undefined,
        ),
        label: toArray(payload?.label as string | string[] | undefined),
        contentType: toArray(
          payload?.contentType as string | string[] | undefined,
        ),
        channel: toArray(
          payload?.channel as string | string[] | undefined,
        ),
        sort: payload?.sort as
          | "name"
          | "new"
          | "relevance"
          | "updated"
          | undefined,
        perPage: payload?.perPage,
        page: payload?.page,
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

    send(socket, {
      type: "extension.search",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_search_failed", message);
  }
}

export async function handleExtensionInfo(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ExtensionInfoPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const identity = await loadIdentity();
    const deps = createExtensionInfoDeps(identity.bearerToken, identity);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      extensionInfo(libCtx, deps, {
        extensionName: payload.extensionName,
      }),
      {
        resolving: () => {},
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        not_found: () => {},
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
        `Extension not found: ${payload.extensionName}`,
      );
      return;
    }

    send(socket, {
      type: "extension.info",
      id: requestId,
      payload: { data: result },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_info_failed", message);
  }
}

/**
 * runs once the change is on disk, even when the request was cancelled after
 * it; a failed reload never fails the request, since the change itself
 * succeeded
 */
async function reloadAfterExtensionChange(
  ctx: ConnectionContext,
): Promise<ExtensionChangeServeReload | undefined> {
  const logger = getSwampLogger(["serve", "reload"]);
  if (!ctx.extensionChangeReloader) {
    // without hot-reload types keep their loaded code, but workflows and the
    // schedule pick up the change: they are plain files, never stale code
    await rescanWorkflowsAfterExtensionChange(ctx, logger);
    return undefined;
  }
  try {
    const result = await ctx.extensionChangeReloader();
    if (result.success) {
      logger
        .info`Reloaded ${result.reloadedCount} extension type(s) after an extension change`;
      for (const error of result.errors) {
        logger.warn`Extension reload after an extension change: ${error}`;
      }
    } else {
      logger
        .warn`Extension reload after an extension change failed: ${result.errors}`;
    }
    return {
      status: result.success ? "ok" : "failed",
      reloadedCount: result.reloadedCount,
      errors: result.errors.map(sanitizeErrorForClient),
    };
  } catch (error) {
    logger.warn`Extension reload after an extension change failed: ${error}`;
    return {
      status: "failed",
      reloadedCount: 0,
      errors: [sanitizeErrorForClient(error)],
    };
  }
}

async function rescanWorkflowsAfterExtensionChange(
  ctx: ConnectionContext,
  logger: ReturnType<typeof getSwampLogger>,
): Promise<void> {
  if (!ctx.workflowReloader) return;
  try {
    const count = await ctx.workflowReloader();
    logger
      .info`Rescanned ${count} extension workflow dir(s) after an extension change`;
  } catch (error) {
    logger.warn`Workflow rescan after an extension change failed: ${error}`;
  }
}

export async function handleExtensionInstall(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const logger = getSwampLogger(["serve", "extension", "install"]);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(ctx.repoDir),
    );
    // serve's datastore resolver is always resolved; use its lockfile rather
    // than the process-wide registry
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);
    const deps = await createExtensionInstallDeps(ctx.repoDir, logger, {
      lockfilePath,
    });

    let result: Record<string, unknown> | undefined;
    await withManagedLockfileTransaction(
      extensionLockfileTransaction(ctx, marker, lockfilePath),
      () =>
        consumeStream(
          extensionInstall(libCtx, deps),
          {
            resolving: () => {},
            installing: () => {},
            migrating: () => {},
            "orphans-pruned": () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        ),
    );

    const serveReload = await reloadAfterExtensionChange(ctx);

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "extension.install",
      id: requestId,
      payload: { data: result ?? {}, serveReload },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_install_failed", message);
  }
}

export async function handleExtensionPull(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ExtensionPullPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  let catalog: ExtensionCatalogStore | undefined;
  try {
    const repoDir = ctx.repoDir;
    const ref = parseExtensionVersionArgument(payload.extensionName);
    validateExtensionName(ref.name);

    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(repoDir));
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);

    const tools = marker?.tools?.length ? marker.tools : ["claude"];
    const skillsDirs = resolveUniqueLocalSkillsDirs(repoDir, tools);

    const denoRuntime = new EmbeddedDenoRuntime();
    catalog = new ExtensionCatalogStore(
      swampPath(repoDir, "_extension_catalog.db"),
    );

    const serverUrl = resolveServerUrl();
    const identity = await loadIdentity();
    const deps = await createExtensionPullDeps(
      serverUrl,
      lockfilePath,
      skillsDirs,
      repoDir,
      { identity, archiveCache: createDefaultExtensionArchiveCache() },
    );
    // an unreadable .swamp-sources.yaml fails the request rather than
    // counting as no mounts, which would prune the mounted rows; hot-reload
    // falls back instead because it has no caller to report to
    const mountedSourceDirs = await resolveMountedSourceDirs(repoDir);
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository: deps.lockfileRepository,
      repoRoot: repoDir,
      localManifestIdentity: readLocalManifestIdentity(repoDir),
      mountedSourceDirs,
    });

    const libCtx = handlerLibSwampContext(ctx, { signal: controller.signal });
    const upgradeDependencies = payload.upgradeDependencies === false
      ? undefined
      : createDependencyUpgrader(
        libCtx,
        await createExtensionUpdateDeps({
          lockfilePath,
          repoDir,
          serverUrl,
          identity,
          installExtension: createUpgradeInstaller({
            serverUrl,
            identity,
            logger: libCtx.logger,
            lockfilePath,
            skillsDirs,
            repoDir,
            catalog,
            mountedSourceDirs,
            denoRuntime,
            // no one to ask: a dependency that would overwrite files stays
            force: payload.force ?? false,
            overwriteSkillDirs: payload.force ?? false,
          }),
        }),
      );
    const pullDeps = {
      getExtension: deps.getExtension,
      getLatestVersion: deps.getLatestVersion,
      downloadArchive: deps.downloadArchive,
      getChecksum: deps.getChecksum,
      archiveCache: deps.archiveCache,
      lockfileRepository: deps.lockfileRepository,
      skillsDirs,
      repoDir,
      alreadyPulled: new Set<string>(),
      depth: 0,
      installPolicy: deps.installPolicy,
      getVersionDependencies: deps.getVersionDependencies,
      denoRuntime,
      repository,
      upgradeDependencies,
    };

    let result: Record<string, unknown> | undefined;
    await withManagedLockfileTransaction(
      extensionLockfileTransaction(ctx, marker, lockfilePath),
      () =>
        consumeStream(
          extensionPull(libCtx, pullDeps, {
            ref,
            force: payload.force ?? false,
            channel: payload.channel,
          }),
          {
            installing: () => {
              if (controller.signal.aborted) throw new Error("cancelled");
            },
            deprecated_warning: () => {},
            "orphans-pruned": () => {},
            installed: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        ),
    );

    const serveReload = await reloadAfterExtensionChange(ctx);

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "extension.pull",
      id: requestId,
      payload: { data: result ?? {}, serveReload },
    });
  } catch (error) {
    const raw = error instanceof Error
      ? error
      : typeof error === "object" && error !== null && "message" in error
      ? (error as { message: string }).message
      : error;
    const message = sanitizeErrorForClient(raw);
    sendError(socket, requestId, "extension_pull_failed", message);
  } finally {
    catalog?.close();
  }
}

export async function handleExtensionRm(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ExtensionRmPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  let deps: Awaited<ReturnType<typeof createExtensionRmDeps>> | undefined;
  try {
    const repoDir = ctx.repoDir;
    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(repoDir));
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);

    const rmDeps = await createExtensionRmDeps(repoDir, lockfilePath);
    deps = rmDeps;
    const libCtx = handlerLibSwampContext(ctx);

    let result: Record<string, unknown> | undefined;
    await withManagedLockfileTransaction(
      extensionLockfileTransaction(ctx, marker, lockfilePath),
      () =>
        consumeStream(
          extensionRm(libCtx, rmDeps, { extensionName: payload.extensionName }),
          {
            deleting: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        ),
    );

    const serveReload = await reloadAfterExtensionChange(ctx);

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "extension.rm",
      id: requestId,
      payload: { data: result ?? {}, serveReload },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_rm_failed", message);
  } finally {
    deps?.repository.close();
  }
}

export async function handleExtensionOutdated(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const repoDir = ctx.repoDir;
    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(repoDir));
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);

    const identity = await loadIdentity();
    const deps = await createExtensionUpdateDeps({
      lockfilePath,
      repoDir,
      serverUrl: resolveServerUrl(),
      identity,
      installExtension: () => {
        throw new Error("should not be called in checkOnly mode");
      },
    });

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      extensionUpdate(libCtx, deps, { checkOnly: true }),
      {
        no_extensions: () => {},
        extension_not_installed: () => {},
        checking: () => {},
        updating: () => {},
        "orphans-pruned": () => {},
        "shadowed-by-local": () => {},
        pin_overridden: () => {},
        pins_unknown: () => {},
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
      type: "extension.outdated",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "extension_outdated_failed", message);
  }
}

/**
 * one resource, so a grant can name who applies updates to installed
 * extensions without admin on the model kind
 */
export const EXTENSION_UPDATE_RESOURCE: AccessResource = {
  kind: "access",
  name: "swamp/extension-update",
  fields: {},
};

export async function handleExtensionUpdate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: ExtensionUpdatePayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const modelAdmin = isAllowed(
    socket,
    principal,
    "admin",
    kindResource("model"),
    ctx,
  );
  if (
    !modelAdmin &&
    !isAllowed(socket, principal, "admin", EXTENSION_UPDATE_RESOURCE, ctx) &&
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  let catalog: ExtensionCatalogStore | undefined;
  try {
    const libCtx = handlerLibSwampContext(ctx, { signal: controller.signal });
    const logger = getSwampLogger(["serve", "extension", "update"]);
    const repoDir = ctx.repoDir;
    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(repoDir));
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);

    const tools = marker?.tools?.length ? marker.tools : ["claude"];
    const skillsDirs = resolveUniqueLocalSkillsDirs(repoDir, tools);

    const denoRuntime = new EmbeddedDenoRuntime();
    const mountedSourceDirs = await resolveMountedSourceDirs(repoDir);
    catalog = new ExtensionCatalogStore(
      swampPath(repoDir, "_extension_catalog.db"),
    );

    const serverUrl = resolveServerUrl();
    const identity = await loadIdentity();
    const installerArgs = {
      serverUrl,
      identity,
      logger,
      lockfilePath,
      skillsDirs,
      repoDir,
      catalog,
      mountedSourceDirs,
      denoRuntime,
      refuseUnlockedInstalls: !modelAdmin,
    };
    const deps = await createExtensionUpdateDeps({
      lockfilePath,
      repoDir,
      serverUrl,
      identity,
      installExtension: createUpgradeInstaller(installerArgs),
      // no one to ask: a dependency that would overwrite files stays
      installDependency: createUpgradeInstaller({
        ...installerArgs,
        force: false,
      }),
    });

    let result: Record<string, unknown> | undefined;
    await withManagedLockfileTransaction(
      payload?.checkOnly
        ? undefined
        : extensionLockfileTransaction(ctx, marker, lockfilePath),
      () =>
        consumeStream(
          extensionUpdate(libCtx, deps, {
            extensionName: payload?.extensionName,
            checkOnly: payload?.checkOnly ?? false,
            upgradeDependencies: payload?.upgradeDependencies,
          }),
          {
            no_extensions: () => {},
            extension_not_installed: () => {},
            checking: () => {},
            updating: () => {},
            "orphans-pruned": () => {},
            "shadowed-by-local": () => {},
            pin_overridden: () => {},
            pins_unknown: () => {},
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          },
        ),
    );

    const serveReload = payload?.checkOnly
      ? undefined
      : await reloadAfterExtensionChange(ctx);

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "extension.update",
      id: requestId,
      payload: { data: result ?? {}, serveReload },
    });
  } catch (error) {
    const raw = error instanceof Error
      ? error
      : typeof error === "object" && error !== null && "message" in error
      ? (error as { message: string }).message
      : error;
    const message = sanitizeErrorForClient(raw);
    sendError(socket, requestId, "extension_update_failed", message);
  } finally {
    catalog?.close();
  }
}

/**
 * the config is client text, and resolving it would read the server's env and
 * vaults on the client's behalf without checking the client may read them
 */
function refuseClientConfigExpressions(
  _repoDir: string,
  config: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (containsExpressions(config)) {
    return Promise.reject(
      new UserError(
        "Datastore setup through serve does not resolve expressions in the " +
          "config or the namespace. Run the setup locally on the host that " +
          "holds the repository (for example, swamp datastore setup " +
          "extension without --server). Nothing was changed.",
      ),
    );
  }
  return Promise.resolve(config);
}

/**
 * serve holds the catalog open, so setup marks it for a rebuild instead of
 * deleting files: a delete fails on Windows after .swamp.yaml is written, and
 * on POSIX the open connection would unlink the rebuilt WAL
 */
export function serveDatastoreSetupDeps(
  repoDir: string,
  catalogStore: Pick<CatalogStore, "invalidate">,
): DatastoreSetupDeps {
  return {
    ...createDatastoreSetupDeps(
      repoDir,
      resolveConfigTierPath,
      refuseClientConfigExpressions,
    ),
    invalidateCatalog: () => {
      catalogStore.invalidate({ rowsMoved: true });
      return Promise.resolve();
    },
  };
}

export async function handleDatastoreSetupExtension(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: DatastoreSetupExtensionPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const repoDir = ctx.repoDir;
    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(repoDir));
    const deps = serveDatastoreSetupDeps(
      repoDir,
      ctx.repoContext.catalogStore,
    );
    const current = await resolveDatastoreConfig(marker, undefined, repoDir)
      .catch(() => undefined);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      datastoreSetupExtension(
        libCtx,
        deps,
        serveSetupExtensionInput(payload, {
          repoDir,
          repoId: marker?.repoId,
          current,
          instanceId: ctx.instanceId,
        }),
      ),
      {
        validating: () => {},
        migrating: () => {},
        hydrating: () => {},
        warning: () => {},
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

    send(socket, {
      type: "datastore.setup.extension",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const raw = error instanceof Error
      ? error
      : typeof error === "object" && error !== null && "message" in error
      ? (error as { message: string }).message
      : error;
    // setup's own refusals are written for the user: name the cause, not a
    // server path
    const message = error instanceof LibSwampStreamError
      ? describeErrorForClient(error.message)
      : sanitizeErrorForClient(raw);
    sendError(
      socket,
      requestId,
      "datastore_setup_extension_failed",
      message,
    );
  }
}

/**
 * what serve's setup moves from: an outside filesystem datastore, or an
 * extension datastore's cache, whose control plane the move carries; this
 * serve's own heartbeat is no other serve's
 */
export function serveSetupExtensionInput(
  payload: DatastoreSetupExtensionPayload,
  serve: {
    readonly repoDir: string;
    readonly repoId?: string;
    readonly current?: DatastoreConfig;
    readonly instanceId?: string;
  },
): DatastoreSetupExtensionInput {
  const MAX_TIMEOUT_SECONDS = 21600;
  const current = serve.current;
  return {
    type: payload.type,
    config: payload.config,
    repoDir: serve.repoDir,
    repoId: serve.repoId,
    skipMigration: payload.skipMigration ?? false,
    hydrationStrategy: payload.hydrationStrategy as
      | "full"
      | "lazy"
      | undefined,
    namespace: payload.namespace,
    ...(payload.timeout != null
      ? {
        syncTimeoutMsOverride: Math.min(payload.timeout, MAX_TIMEOUT_SECONDS) *
          1000,
      }
      : {}),
    // an unresolvable current datastore leaves setup on .swamp/
    ...(current !== undefined
      ? {
        outgoingDatastorePath: externalFilesystemDatastoreRoot(
          current,
          swampPath(serve.repoDir),
        ),
      }
      : {}),
    ...(current !== undefined && isCustomDatastoreConfig(current)
      ? { outgoingCachePath: current.cachePath }
      : {}),
    // already resolved: setup's own resolver refuses expressions through serve
    ...(current?.namespace !== undefined
      ? { outgoingNamespace: current.namespace }
      : {}),
    ...(serve.instanceId !== undefined
      ? { ownHeartbeatId: serve.instanceId }
      : {}),
  };
}

export async function handleVaultMigrate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: VaultMigratePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  const logger = getSwampLogger(["serve", "vault", "migrate"]);
  if (isReservedVaultName(payload.vaultName)) {
    sendError(
      socket,
      requestId,
      "forbidden",
      `Vault '${payload.vaultName}' is reserved for internal use`,
    );
    return;
  }

  // today's check (admin on the model kind) is kept; admin on vault:<name> also
  // allows, and a deny on any of the vault's names refuses
  if (
    !authorizeVaultOrReject(socket, requestId, principal, {
      vaultName: payload.vaultName,
      action: "admin",
      method: "migrate",
      existing: kindResource("model"),
    }, ctx).allowed
  ) return;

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
        const repoDir = ctx.repoDir;
        // the shared repository's mark hook signals the config it writes and
        // the one it removes, which the scoped push then deletes remotely
        const deps = await createVaultMigrateDeps(repoDir, {
          repo: ctx.repoContext.vaultConfigRepo,
        });

        // no trustKeySource: the client does not own this host, so a
        // local_encryption target gets the server's key source
        await vaultMigratePreview(libCtx, deps, {
          vaultName: payload.vaultName,
          targetType: payload.targetType,
          targetConfig: payload.targetConfig,
          repoDir,
        });

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          vaultMigrate(libCtx, deps, {
            vaultName: payload.vaultName,
            targetType: payload.targetType,
            targetConfig: payload.targetConfig,
            repoDir,
          }),
          {
            copying_secret: () => {},
            updating_config: () => {},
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
          type: "vault.migrate",
          id: requestId,
          payload: { data: result ?? {} },
        });
        replied = true;
      } catch (error) {
        if (sendVaultUnavailable(socket, requestId, error)) return;
        const raw = error instanceof Error
          ? error
          : typeof error === "object" && error !== null && "message" in error
          ? (error as { message: string }).message
          : error;
        const message = sanitizeErrorForClient(raw);
        sendError(socket, requestId, "vault_migrate_failed", message);
      }
    },
  );
}

export async function handleDoctorVaults(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = await createDoctorVaultsDeps(ctx.repoDir, {
      defaultVaultName: ctx.defaultVault,
    });

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      doctorVaults(libCtx, deps),
      {
        scanning: () => {},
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
      type: "doctor.vaults",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "doctor_vaults_failed", message);
  }
}

export async function handleDoctorDatastores(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: DoctorDatastoresPayload,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    await datastoreTypeRegistry.ensureLoaded();
    const repoDir = ctx.repoDir;
    const { catalogStore, unifiedDataRepo: dataRepo } = ctx.repoContext;
    const namespace = namespaceFromResolver(ctx.datastoreResolver);
    const engine = resolverEngine(ctx.datastoreResolver);
    const v2Filesystem = engine === "v2" &&
      !isCustomDatastoreConfig(ctx.datastoreConfig);
    const deps: DoctorDatastoresDeps = {
      engine,
      getDatastoreConfig: async () => {
        const markerRepo = new RepoMarkerRepository();
        const marker = await markerRepo.read(RepoPath.create(repoDir));
        return await resolveDatastoreConfig(marker, undefined, repoDir);
      },
      checkHealth: async (config) => {
        if (isCustomDatastoreConfig(config)) {
          await datastoreTypeRegistry.ensureTypeLoaded(config.type);
          const typeInfo = datastoreTypeRegistry.get(config.type);
          if (typeInfo?.createProvider) {
            const provider = typeInfo.createProvider(config.config);
            const verifier = provider.createVerifier();
            return await verifier.verify();
          }
          return {
            healthy: false,
            message: "No provider available for datastore type",
            latencyMs: 0,
          };
        } else {
          const verifier = new FilesystemDatastoreVerifier(config.path);
          return await verifier.verify();
        }
      },
      getVaultConfigs: async () => {
        const vaultRepo = ctx.repoContext.vaultConfigRepo;
        try {
          const vaultConfigs = await vaultRepo.findAll();
          return vaultConfigs.map((vc) => ({
            name: vc.name,
            type: vc.type,
          }));
        } catch {
          return [];
        }
      },
      // read through serve's own repository context: its data repository, and
      // the watermarks its retention timer writes
      checkRetention: async () =>
        await scanRetention(
          retentionScanSourcesFor({
            repoDir,
            datastoreConfig: ctx.datastoreConfig,
            datastoreResolver: ctx.datastoreResolver,
            dataRepo: ctx.repoContext.unifiedDataRepo,
            watermarks: ctx.repoContext.retentionWatermarks,
            workflowRepo: ctx.repoContext.workflowRepo,
          }),
          RetentionPolicy.fromConfig(
            (await new RepoMarkerRepository().read(RepoPath.create(repoDir)))
              ?.garbageCollection,
          ),
          new Date(),
        ),
      // from serve's own checkout. What compares a cache with its bucket is
      // left to that checkout's CLI, and the reply names it as not run
      checkUnmigratedData: (config) => findUnmigratedData(config, repoDir),
      checkMixedKindNames: () =>
        Promise.resolve().then(() =>
          scanMixedKindNames(catalogStore, namespace)
        ),
      checkCatalogCompleteness: () =>
        compareCatalogToDisk(catalogStore, dataRepo, namespace, {
          surplus: v2Filesystem,
        }),
      ...(v2Filesystem
        ? {
          checkUnreadableVersions: () =>
            scanUnreadableVersions(dataRepo, catalogStore, namespace),
          checkOrphanedLogs: () => scanOrphanedLogs(dataRepo),
          checkRenameMarkers: () =>
            scanV2RenameDamage(dataRepo, catalogStore, namespace),
        }
        : {}),
      // checkout-local state and chunk stats only
      ...(engine === "v3"
        ? {
          checkRenameMarkers: async () => {
            const location = await v3DatastoreConfigOf(
              repoDir,
              ctx.datastoreResolver.config(),
            );
            await catchUpServeReadModel(v3DatastoreFor(repoDir, location));
            return await scanV3RenameDamage(repoDir, namespace, dataRepo);
          },
          checkV3Filter: (config: DatastoreConfig) =>
            Promise.resolve(
              v3CheckoutFilterRefusal(
                repoDir,
                config.directories,
                config.exclude,
              ),
            ),
          checkV3Content: (config: DatastoreConfig) =>
            inspectV3Content({ repoDir, datastoreConfig: config }),
          checkV3KeptLineages: (config: DatastoreConfig) =>
            inspectV3KeptLineages({ repoDir, datastoreConfig: config }),
          checkBehaviorNames: async (config: DatastoreConfig) => {
            await catchUpServeReadModel(
              v3DatastoreFor(
                repoDir,
                await v3DatastoreConfigOf(repoDir, config),
              ),
            );
            return await inspectBehaviorNames({
              repoDir,
              datastoreConfig: config,
            });
          },
          checkV3ReplicaRestorable: (config: DatastoreConfig) =>
            inspectV3ReplicaRestorable({ repoDir, datastoreConfig: config }),
        }
        : {}),
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      doctorDatastores(libCtx, deps, {
        retention: payload?.retention === true,
      }),
      {
        scanning: () => {},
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
      type: "doctor.datastores",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "doctor_datastores_failed", message);
  }
}

export async function handleDoctorSecrets(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = await createDoctorSecretsDeps(ctx.repoDir);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      doctorSecrets(libCtx, deps),
      {
        scanning: () => {},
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
      type: "doctor.secrets",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "doctor_secrets_failed", message);
  }
}

export async function handleDoctorWorkflows(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    // the live repository context, so remote doctor checks the dirs this server
    // loads workflows from, including any refreshed by a reload
    const deps: DoctorWorkflowsDeps = {
      ...doctorWorkflowDirs(ctx.repoContext),
      abortSignal: controller.signal,
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      doctorWorkflows(deps),
      {
        "workflow-checked": () => {},
        completed: (e) => {
          result = e.report as unknown as Record<string, unknown>;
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
      type: "doctor.workflows",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "doctor_workflows_failed", message);
  }
}

function signalTriggerPolicy(
  ctx: Pick<ConnectionContext, "authConfig" | "policySnapshotLoader">,
): SignalTriggerContext["policy"] {
  if (ctx.authConfig.mode === "none") return { kind: "open" };
  return ctx.policySnapshotLoader
    ? {
      kind: "grants",
      service: ctx.policySnapshotLoader.decisionService,
      assumed: false,
    }
    : { kind: "unavailable", reason: "serve has no grants loaded" };
}

export async function handleDoctorExtensions(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  const logger = getSwampLogger(["serve", "doctor", "extensions"]);
  let sharedCatalog: ExtensionCatalogStore | undefined;
  try {
    const repoDir = ctx.repoDir;
    const repoPath = RepoPath.create(repoDir);
    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(repoPath);
    const { lockfilePath } = resolveManagedPathsFromContext(ctx, marker);

    const catalogDbPath = swampPath(repoDir, "_extension_catalog.db");
    sharedCatalog = new ExtensionCatalogStore(catalogDbPath);

    const localManifestIdentity = readLocalManifestIdentity(repoDir);
    const mountedSourceDirs = await resolveMountedSourceDirs(repoDir);
    let reconcileTransitions: readonly ReconcileTransition[] = [];
    try {
      const reconcileLockfileRepo = await LockfileRepository.create(
        lockfilePath,
      );
      const rescanRepo = new ExtensionRepository({
        catalog: sharedCatalog,
        lockfileRepository: reconcileLockfileRepo,
        repoRoot: repoDir,
        localManifestIdentity,
        mountedSourceDirs,
      });
      rescanRepo.invalidateAll();
      const denoRuntime = new EmbeddedDenoRuntime();
      // same treatment of on-disk datastore extensions and the transitional
      // in-repo auto-resolve lockfile as the CLI's startup and doctor reconcile
      const reconciler = new ReconcileFromDiskService({
        denoRuntime,
        repository: rescanRepo,
        lockfileRepository: reconcileLockfileRepo,
        repoDir,
        localManifestIdentity,
        scanOnDiskDatastores: isExtensionBackedDatastore(marker),
        additionalInstalledNames: await transitionalInstalledNames(
          repoDir,
          marker,
          lockfilePath,
        ),
      });
      const result = await reconciler.execute();
      reconcileTransitions = result.transitions;
    } catch (reconcileError) {
      logger.debug`Reconciliation failed (best-effort): ${reconcileError}`;
    }

    const registries: ReadonlyArray<DoctorRegistryDeps> = [
      {
        registry: "model",
        ensureLoaded: () => modelRegistry.ensureLoaded(),
        resetLoadedFlag: () => modelRegistry.resetLoadedFlag(),
      },
      {
        registry: "vault",
        ensureLoaded: () => vaultTypeRegistry.ensureLoaded(),
        resetLoadedFlag: () => vaultTypeRegistry.resetLoadedFlag(),
      },
      {
        registry: "datastore",
        ensureLoaded: () => datastoreTypeRegistry.ensureLoaded(),
        resetLoadedFlag: () => datastoreTypeRegistry.resetLoadedFlag(),
      },
      {
        registry: "report",
        ensureLoaded: () => reportRegistry.ensureLoaded(),
        resetLoadedFlag: () => reportRegistry.resetLoadedFlag(),
      },
      {
        registry: "webhook",
        ensureLoaded: () => webhookTypeRegistry.ensureLoaded(),
        resetLoadedFlag: () => webhookTypeRegistry.resetLoadedFlag(),
      },
      {
        registry: "auditSink",
        ensureLoaded: () => auditSinkTypeRegistry.ensureLoaded(),
        resetLoadedFlag: () => auditSinkTypeRegistry.resetLoadedFlag(),
      },
      {
        registry: "eventSource",
        ensureLoaded: () => eventSourceTypeRegistry.ensureLoaded(),
        resetLoadedFlag: () => eventSourceTypeRegistry.resetLoadedFlag(),
      },
    ];

    const tools = marker?.tools?.length ? marker.tools : ["claude"];
    const absoluteSkillsDirs = resolveUniqueLocalSkillsDirs(repoDir, tools);
    const repoRelativeSkillsDirs = absoluteSkillsDirs.map((d) =>
      relative(repoDir, d)
    );

    const doctorLockfileRepo = await LockfileRepository.create(lockfilePath);
    const deps: DoctorExtensionsDeps = {
      registries,
      lockfileRepository: doctorLockfileRepo,
      repoDir,
      skillsDirs: repoRelativeSkillsDirs,
      abortSignal: controller.signal,
      buildAggregateState: async () => {
        const aggLockfileRepo = await LockfileRepository.create(lockfilePath);
        const localIdentity = readLocalManifestIdentity(repoDir);
        const repo = new ExtensionRepository({
          catalog: sharedCatalog!,
          lockfileRepository: aggLockfileRepo,
          repoRoot: repoDir,
          localManifestIdentity: localIdentity,
          mountedSourceDirs,
        });
        const extensions = repo.loadAll();
        return buildAggregateState({ extensions, repoDir });
      },
      getRecentTransitions: () => reconcileTransitions,
      getWarnings: () => toDoctorWarnings(getExtensionLoadWarnings()),
      getKeptBundles: () => toDoctorKeptBundles(getExtensionLoadWarnings()),
      resetWarnings: resetExtensionLoadWarnings,
      ...extensionMemberDoctorDeps(sharedCatalog!),
      openSignalTriggerContext: () =>
        Promise.resolve({
          workflowRepo: ctx.repoContext.workflowRepo,
          policy: signalTriggerPolicy(ctx),
        }),
      ...missingExtensionsDoctorDep(
        repoDir,
        lockfilePath,
        transitionalLocalLockfilePath(repoDir, marker, lockfilePath),
      ),
    };

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      doctorExtensions(deps),
      {
        "kind-started": () => {},
        "kind-completed": () => {},
        completed: (e) => {
          result = e.report as unknown as Record<string, unknown>;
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
      type: "doctor.extensions",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "doctor_extensions_failed", message);
  } finally {
    sharedCatalog?.close();
  }
}

export function handleRunHistory(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: { active?: boolean; all?: boolean } | undefined,
  principal: Principal | null,
): void {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;
  if (!ctx.runTracker) {
    sendError(socket, requestId, "not_available", "Run tracker not available");
    return;
  }

  const runs = payload?.active
    ? ctx.runTracker.findAllRunning()
    : payload?.all
    ? ctx.runTracker.findAll()
    : ctx.runTracker.findRecent();

  send(socket, {
    type: "run.history",
    id: requestId,
    payload: {
      runs: runs.map((r) => ({
        id: r.id,
        runKind: r.runKind,
        modelType: r.modelType,
        methodName: r.methodName,
        workflowName: r.workflowName,
        pid: r.pid,
        hostname: r.hostname,
        status: r.status,
        startedAt: r.startedAt.toISOString(),
        heartbeatAt: r.heartbeatAt.toISOString(),
        stale: r.isStale(STALE_TTL_MS),
        initiatedBy: r.initiatedBy,
        interruptReason: r.interruptReason,
        autoContinuedFrom: r.autoContinuedFrom,
      })),
    },
  });
}

export async function handleRunDoctor(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: { fix?: boolean } | undefined,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      kindResource("model"),
      ctx,
    ).allowed
  ) return;
  if (!ctx.runTracker) {
    sendError(socket, requestId, "not_available", "Run tracker not available");
    return;
  }

  const allRuns = ctx.runTracker.findAll();
  const running = allRuns.filter((r) => r.status === "running");
  const stale = ctx.runTracker.findStaleRuns(STALE_TTL_MS);
  const active = running.filter((r) => !r.isStale(STALE_TTL_MS));

  let reaped = 0;
  if (payload?.fix && stale.length > 0) {
    const reapedRuns = ctx.runTracker.reapStaleRuns(
      STALE_TTL_MS,
      ctx.instanceId,
    );
    reaped = reapedRuns.length;
  }

  let orphanedWorkflowRuns = 0;
  let orphanedReaped = 0;
  if (ctx.controlPlaneStore && ctx.instanceId) {
    const controlPlaneStore = ctx.controlPlaneStore;
    const runTracker = ctx.runTracker;
    try {
      // the fix's saves run in a root unit of work with no push, so they stage
      // into it instead of reaching the hook through signalChange's fallback;
      // nothing pushes
      await runInRootUnitOfWork(
        ctx.repoContext,
        { flush: undefined },
        async () => {
          // from the records, not the index as it stands: a stale entry would
          // hide the very run being looked for
          await ctx.repoContext.workflowRunRepo.verifyIndexes?.();
          const yamlRuns = await ctx.repoContext.workflowRunRepo
            .findGlobalByStatus("running");

          // each heartbeat is read once for the whole scan
          const heartbeats = new Map<string, Promise<Uint8Array | null>>();
          const ownerGone = ownerGoneDecider({
            activeRunRegistry: ctx.activeRunRegistry,
            runTracker,
            instanceId: ctx.instanceId,
            controlPlaneStore: {
              get: (key) => {
                let read = heartbeats.get(key);
                if (!read) {
                  read = controlPlaneStore.get(key);
                  heartbeats.set(key, read);
                }
                return read;
              },
            },
          });
          for (const { run, workflowId } of yamlRuns) {
            if (!run.instanceId || run.instanceId === ctx.instanceId) continue;

            // as a cancel decides it: a missing heartbeat alone says nothing
            // where serve records none, and going by it interrupted live runs
            // of other instances
            if (!(await ownerGone(run)).gone) continue;

            orphanedWorkflowRuns++;
            if (payload?.fix) {
              run.interruptOrphaned(
                "doctor_reap",
                await ctx.repoContext.workflowRunRepo.findStepStarts(
                  workflowId,
                  run.id,
                ),
              );
              await ctx.repoContext.workflowRunRepo.save(workflowId, run);
              runTracker.markSettled(run.id, "doctor_reap");
              orphanedReaped++;
            }
          }
        },
      );
    } catch (err: unknown) {
      getSwampLogger(["serve", "run-doctor"]).warn(
        "Failed to scan YAML workflow runs: {error}",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  if (payload?.fix) {
    // rows this or another reap left interrupted while their record is not
    // running; serve-only deployments have no other sweep
    try {
      await settleInterruptedWorkflowRows(
        ctx.runTracker,
        runRecordFinder(
          ctx.repoContext.workflowRunRepo,
          ctx.repoContext.workflowRepo,
        ),
      );
    } catch (err: unknown) {
      getSwampLogger(["serve", "run-doctor"]).warn(
        "Failed to settle interrupted workflow run rows: {error}",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  let unreadableRuns: { runId: string; path: string; reason: string }[] = [];
  let unreadableReaped = 0;
  try {
    const runRepo = ctx.repoContext.workflowRunRepo;
    const found = await runRepo.findUnreadableRuns?.() ?? [];
    unreadableRuns = found.map(({ runId, path, reason }) => ({
      runId,
      path,
      reason,
    }));
    if (payload?.fix && found.length > 0) {
      const runTracker = ctx.runTracker;
      const liveness = {
        ...localOwnerLiveness(ctx.instanceId),
        instanceId: ctx.instanceId,
      };
      await runInRootUnitOfWork(
        ctx.repoContext,
        { flush: undefined },
        async () => {
          for (const unreadable of found) {
            if (
              await settleUnreadableRun(
                runRepo,
                runTracker,
                unreadable,
                liveness,
              )
            ) unreadableReaped++;
          }
        },
      );
    }
  } catch (err: unknown) {
    getSwampLogger(["serve", "run-doctor"]).warn(
      "Failed to check for unreadable workflow run records: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
  }

  const mapRun = (r: ActiveRun) => ({
    id: r.id,
    runKind: r.runKind,
    modelType: r.modelType,
    methodName: r.methodName,
    workflowName: r.workflowName,
    pid: r.pid,
    hostname: r.hostname,
    status: r.status,
    startedAt: r.startedAt.toISOString(),
    heartbeatAt: r.heartbeatAt.toISOString(),
    stale: r.isStale(STALE_TTL_MS),
    initiatedBy: r.initiatedBy,
    progress: runProgressSnapshots(r.id),
    progressScope: "process_local_admitted_steps",
  });

  send(socket, {
    type: "run.doctor",
    id: requestId,
    payload: {
      totalTracked: allRuns.length,
      active: active.length,
      stale: stale.length,
      reaped,
      orphanedWorkflowRuns,
      orphanedReaped,
      ...(unreadableRuns.length > 0
        ? { unreadableRuns, unreadableReaped }
        : {}),
      activeRuns: active.map(mapRun),
      liveProgress: runProgressSnapshots(),
      webhookAdmissions: ctx.webhookAdmissionSnapshots?.(),
      staleRuns: stale.map(mapRun),
    },
  });
}

export async function handleAuditTimeline(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: AuditTimelinePayload,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "audit",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createAuditTimelineDeps(ctx.repoDir);

    const markerRepo = new RepoMarkerRepository();
    const marker = await markerRepo.read(RepoPath.create(ctx.repoDir));
    const configuredTool = resolvePrimaryTool(marker);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      auditTimeline(libCtx, deps, {
        hours: payload?.hours ?? 24,
        showAll: payload?.showAll ?? false,
        sessionId: payload?.sessionId,
        tool: configuredTool,
        includeDiagnostic: payload?.includeDiagnostic ?? false,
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
      type: "audit.timeline",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "audit_timeline_failed", message);
  }
}

export async function handleServeReload(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  const logger = getSwampLogger(["serve", "reload"]);
  const who = principal ? `${principal.kind}:${principal.id}` : "anonymous";
  logger.info`Reload requested by ${who}`;

  try {
    const lockfilePath = await resolveLockfilePath(
      ctx.repoDir,
      ctx.datastoreResolver,
    );
    const caller = accessCallerOf(socket, principal);
    const webhookContext: NonNullable<ServeReloadOptions["webhookContext"]> = {
      trigger: "reload",
      sourceIp: caller.sourceIp,
      ...(principal
        ? { principal: { kind: principal.kind, id: principal.id } }
        : {}),
      ...(caller.client !== undefined ? { client: caller.client } : {}),
    };
    const reloadOptions: ServeReloadOptions =
      ctx.serveReloadOptions?.(webhookContext) ?? {
        triggerOverrideUpdater: ctx.scheduledExecution
          ? (overrides: ReadonlyMap<string, TriggerOverride>) =>
            ctx.scheduledExecution!.updateTriggerOverrides(overrides)
          : undefined,
        workflowReloader: ctx.workflowReloader,
        webhookUpdater: ctx.webhookUpdater,
        webhookContext,
        trustedCollectivesUpdater: ctx.trustedCollectivesUpdater,
        configPath: ctx.serveConfigPath,
        ...(ctx.auditSinkReloader
          ? { auditSinkReloader: ctx.auditSinkReloader }
          : {}),
      };
    const result = await performServeReload(
      ctx.repoDir,
      lockfilePath,
      reloadOptions,
    );

    const summary = summarizeServeReload(result);
    for (const line of summary.info) {
      logger.info`${line} (requested by ${who})`;
    }
    for (const line of summary.warn) {
      logger.warn`${line} (requested by ${who})`;
    }
    for (const line of summary.error) {
      logger.error`${line} (requested by ${who})`;
    }

    send(socket, {
      type: "serve.reload",
      id: requestId,
      payload: result,
    });
  } catch (error) {
    logger.error`Reload failed (requested by ${who}): ${error}`;
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "serve_reload_failed", message);
  }
}

export async function handleWorkerTokenCreate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerTokenCreatePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createWorkerTokenCreateDeps(
          libCtx,
          ctx.repoDir,
          ctx.repoContext,
          { vaultsDir: ctx.vaultsDir },
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          workerTokenCreate(libCtx, deps, {
            name: payload.name,
            durationMs: payload.durationMs,
            // an explicit --vault wins since redeem reads the token's recorded
            // vault; otherwise use the control-plane vault, since unset makes
            // resolveVaultName count _token-secrets with user vaults and fail
            vaultName: payload.vaultName ?? TOKEN_SECRETS_VAULT_NAME,
            maxEnrollments: payload.maxEnrollments,
            labels: payload.labels,
          }),
          withDefaults({
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          }),
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "worker.token.create",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "worker_token_create_failed", message);
      }
    },
  );
}

export async function handleWorkerTokenList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createWorkerTokenListDeps(
      ctx.repoContext.dataQueryService,
      ctx.repoContext.unifiedDataRepo.namespace,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      workerTokenList(libCtx, deps),
      withDefaults({
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      }),
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "worker.token.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "worker_token_list_failed", message);
  }
}

export async function handleWorkerTokenRevoke(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerTokenRevokePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createWorkerTokenRevokeDeps(
          libCtx,
          ctx.repoDir,
          ctx.repoContext,
          { vaultsDir: ctx.vaultsDir },
        );

        let result: Record<string, unknown> | undefined;
        const revoke = () =>
          consumeStream(
            workerTokenRevoke(libCtx, deps, { name: payload.name }),
            withDefaults({
              completed: (e) => {
                result = e.data as unknown as Record<string, unknown>;
              },
              error: (e) => {
                throw new Error(e.error.message);
              },
            }),
          );
        // on the gateway's tail, or a rotate or redeem that read the record
        // first would write over the revoke
        await (ctx.workerGateway?.serializeTokenWrite(revoke) ?? revoke());

        // the revoke is persisted even if the request was cancelled, and an
        // already-revoked token may still hold workers this instance missed, so
        // every worker enrolled on any mint of the name is cut off now
        const disconnectedWorkers = await ctx.workerGateway?.revokeToken(
          payload.name,
          "revoked",
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "worker.token.revoke",
          id: requestId,
          payload: {
            data: disconnectedWorkers === undefined
              ? result ?? {}
              : { ...result, disconnectedWorkers },
          },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "worker_token_revoke_failed", message);
      }
    },
  );
}

/**
 * serve owns the connected workers, so a rotation here also delivers the
 * successor to them; without a gateway it rotates like the local CLI
 */
export async function handleWorkerTokenRotate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerTokenRotatePayload,
  _controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  // an access:* grant matches this resource too, so access:* admins keep it
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      workerTokenRotateResource(payload.name),
      ctx,
    ).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      let redactorHandle: string | undefined;
      try {
        let data: WorkerTokenRotateData | undefined;
        const gateway = ctx.workerGateway;
        if (gateway !== undefined) {
          // delivery holds the sync gate at most one per-worker timeout, since
          // workers are contacted in parallel
          const report = await gateway.rotateToken(
            payload.name,
            payload.durationMs !== undefined
              ? { durationMs: payload.durationMs }
              : undefined,
          );
          data = {
            name: report.tokenName,
            token: report.token,
            expiresAt: report.expiresAt,
            predecessorExpiresAt: report.predecessorExpiresAt,
            delivered: true,
            rotated: report.rotated,
            notRotated: report.notRotated,
            unconnectedBindings: report.unconnectedBindings,
            retiredBindings: report.retiredBindings,
          };
        } else {
          const libCtx = handlerLibSwampContext(ctx);
          const deps = await createWorkerTokenRotateDeps(
            libCtx,
            ctx.repoDir,
            ctx.repoContext,
            { vaultsDir: ctx.vaultsDir },
          );
          await consumeStream(
            workerTokenRotate(libCtx, deps, {
              name: payload.name,
              durationMs: payload.durationMs,
            }),
            withDefaults({
              completed: (e) => {
                data = e.data;
              },
              error: (e) => {
                throw new Error(e.error.message);
              },
            }),
          );
        }

        if (data === undefined) {
          throw new Error(
            `Rotating token '${payload.name}' ended without completing`,
          );
        }
        const redactor = new SecretRedactor();
        redactor.addSecret(data.token);
        redactor.addSecret(data.token.slice(data.name.length + 1));
        redactorHandle = runFileSink.registerRedactor(redactor);
        // answered even when cancelled: the rotation has landed either way
        send(socket, {
          type: "worker.token.rotate",
          id: requestId,
          payload: { data: data as unknown as Record<string, unknown> },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "worker_token_rotate_failed", message);
      } finally {
        runFileSink.unregisterRedactor(redactorHandle);
      }
    },
  );
}

export async function handleWorkerTokenReveal(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerTokenRevealPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  // registered until nothing more is logged here, so a failed send that
  // echoes the reply is masked too
  let redactorHandle: string | undefined;
  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createWorkerTokenRevealDeps(
      ctx.repoContext.dataQueryService,
      ctx.repoContext.unifiedDataRepo.namespace,
      await VaultService.fromRepository(ctx.repoDir, {
        vaultsDir: ctx.vaultsDir,
      }),
    );
    let revealed: WorkerTokenRevealData | undefined;
    let refusal: { code: string; message: string } | undefined;
    await consumeStream(
      workerTokenReveal(libCtx, deps, payload.name),
      withDefaults({
        completed: (e) => {
          revealed = e.data;
        },
        error: (e) => {
          refusal = e.error;
        },
      }),
    );
    if (revealed !== undefined) {
      const redactor = new SecretRedactor();
      redactor.addSecret(revealed.token);
      redactor.addSecret(revealed.token.slice(revealed.name.length + 1));
      redactorHandle = runFileSink.registerRedactor(redactor);
    }
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    if (refusal !== undefined) {
      sendError(
        socket,
        requestId,
        refusal.code,
        sanitizeErrorForClient(new Error(refusal.message)),
      );
      return;
    }
    if (revealed === undefined) {
      sendError(
        socket,
        requestId,
        "worker_token_reveal_failed",
        `Revealing token '${payload.name}' ended without completing`,
      );
      return;
    }
    send(socket, {
      type: "worker.token.reveal",
      id: requestId,
      payload: { data: revealed as unknown as Record<string, unknown> },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "worker_token_reveal_failed",
      sanitizeErrorForClient(error),
    );
  } finally {
    runFileSink.unregisterRedactor(redactorHandle);
  }
}

export async function handleWorkerPrune(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkerPrunePayload | undefined,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        const libCtx = handlerLibSwampContext(ctx);
        const gracePeriodMs = payload?.gracePeriodMs ??
          DEFAULT_WORKER_GC_GRACE_PERIOD_MS;
        const dryRun = payload?.dryRun ?? false;

        const runDeps = await createWorkerModelRunDeps(
          ctx.repoDir,
          ctx.repoContext,
          { vaultsDir: ctx.vaultsDir },
        );

        const deleteDeps = createModelDeleteDeps(
          ctx.repoDir,
          ctx.datastoreResolver,
          undefined,
          ctx.repoContext.markDirty,
          ctx.repoContext.definitionRepo,
        );

        const pruneDeps: WorkerPruneDeps = {
          ...createWorkerPruneListing(
            ctx.repoContext.dataQueryService,
            ctx.repoContext.unifiedDataRepo.namespace,
            libCtx,
          ),

          deleteWorker: (definitionId, definitionName) =>
            modelDelete(libCtx, deleteDeps, {
              modelIdOrName: definitionId,
              byId: true,
              expectedName: definitionName,
              force: true,
            }),
          findDefinitionId: async (definitionName) =>
            (await ctx.repoContext.definitionRepo.findByName(
              WORKER_MODEL_TYPE,
              definitionName,
            ))?.id ?? null,
          deleteOrphanRecord: (definitionId) =>
            ctx.repoContext.unifiedDataRepo.delete(
              WORKER_MODEL_TYPE,
              definitionId,
              WORKER_STATE_DATA_NAME,
            ),
          isLive: (name) => (ctx.workerGateway?.worker(name) ?? null) !== null,

          // control-plane bookkeeping is never held to a run's vault scope
          pruneBindings: (tokenName, machineIds) =>
            runGeneratorWithoutVaultAccess(() =>
              modelMethodRun(libCtx, runDeps, {
                modelIdOrName: tokenName,
                methodName: "prune_bindings",
                inputs: { machineIds },
                lastEvaluated: false,
              })
            ),

          resolveStaleBindings: async (token, remainingWorkerNames) => {
            const remaining = new Set(remainingWorkerNames);
            const stale: string[] = [];
            for (const binding of token.bindings) {
              const suffix = await fleetMemberSuffix(binding.machineId);
              const expectedName = `${token.name}-${suffix}`;
              if (
                !remaining.has(expectedName) && !remaining.has(token.name)
              ) {
                stale.push(binding.machineId);
              }
            }
            return stale.length > 0 ? stale : null;
          },
        };

        let result: Record<string, unknown> | undefined;
        let preview: unknown[] | undefined;
        await consumeStream(
          // the signal is observed only: a cancelled prune still finishes
          workerPrune(libCtx, pruneDeps, {
            gracePeriodMs,
            dryRun,
            signal: controller.signal,
          }),
          withDefaults({
            previewing: (e: { workers: unknown[] }) => {
              preview = e.workers;
            },
            completed: (e: { result: unknown }) => {
              result = e.result as Record<string, unknown>;
            },
            error: (e: { error: { message: string } }) => {
              throw new Error(e.error.message);
            },
          }),
        );
        if (dryRun && preview) {
          result = { ...result, prunable: preview };
        }

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "worker.prune",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "worker_prune_failed", message);
      }
    },
  );
}

export async function handleDatastoreNamespaceList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      kindResource("data"),
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = await createNamespaceListDeps(
      ctx.datastoreConfig,
      ctx.repoDir,
    );

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      datastoreNamespaceList(libCtx, deps),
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
      type: "datastore.namespace.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "datastore_namespace_list_failed", message);
  }
}

export interface CollectClusterInstancesOptions {
  controlPlaneStore?:
    import("../../domain/datastore/control_plane_store.ts").ControlPlaneStore;
  healthCollector?: import("../health_collector.ts").HealthCollector;
  instanceId?: string;
  staleTtlMs?: number;
  serveOptions?: MergedServeOptions;
  signal: AbortSignal;
}

export async function collectClusterInstances(
  opts: CollectClusterInstancesOptions,
): Promise<Record<string, unknown>[]> {
  const instances: Record<string, unknown>[] = [];
  const staleTtlMs = opts.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const degradedThresholdMs = staleTtlMs * 2 / 3;

  if (opts.controlPlaneStore) {
    const keys = await opts.controlPlaneStore.list("heartbeats/");
    for (const key of keys) {
      if (opts.signal.aborted) break;
      const data = await opts.controlPlaneStore.get(key);
      if (!data) continue;
      const record = InstanceHeartbeatService.parseRecord(data);
      if (!record) continue;

      const isLocal = record.instanceId === opts.instanceId;
      const age = Date.now() - new Date(record.heartbeatAt).getTime();
      let status: string;
      if (InstanceHeartbeatService.isStopped(record)) {
        // left by an instance that stopped with runs it could not push, until a
        // peer reconciles it
        status = "stopped";
      } else if (isNaN(age)) {
        status = "unreachable";
      } else if (age <= degradedThresholdMs) {
        status = "healthy";
      } else if (age <= staleTtlMs) {
        status = "degraded";
      } else {
        status = "unreachable";
      }

      const entry: Record<string, unknown> = {
        instanceId: record.instanceId,
        hostname: record.hostname,
        pid: record.pid,
        startedAt: record.startedAt,
        lastHeartbeatAt: record.heartbeatAt,
        status,
        address: record.address ?? null,
      };

      if (isLocal && opts.healthCollector) {
        const snapshot = await opts.healthCollector.collect(opts.signal);
        entry.health = snapshot;
      }

      instances.push(entry);
    }
  }

  if (instances.length === 0 && opts.instanceId) {
    let address: string | null = null;
    if (opts.serveOptions) {
      // an empty path turns TLS off, as serve reads it
      const scheme = opts.serveOptions.certFile && opts.serveOptions.keyFile
        ? "https"
        : "http";
      address =
        `${scheme}://${opts.serveOptions.host}:${opts.serveOptions.port}`;
    }

    const entry: Record<string, unknown> = {
      instanceId: opts.instanceId,
      hostname: Deno.hostname(),
      pid: Deno.pid,
      startedAt: null,
      lastHeartbeatAt: null,
      status: "healthy",
      address,
    };

    if (opts.healthCollector) {
      const snapshot = await opts.healthCollector.collect(opts.signal);
      entry.health = snapshot;
    }

    instances.push(entry);
  }

  return instances;
}

export async function handleClusterInstances(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const instances = await collectClusterInstances({
      controlPlaneStore: ctx.controlPlaneStore,
      healthCollector: ctx.healthCollector,
      instanceId: ctx.instanceId,
      staleTtlMs: ctx.staleTtlMs,
      serveOptions: ctx.serveOptions,
      signal: controller.signal,
    });

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "cluster.instances",
      id: requestId,
      payload: { instances },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "cluster_instances_failed", message);
  }
}

export function redactServeOptions(
  opts: MergedServeOptions,
): Record<string, unknown> {
  return {
    port: opts.port,
    host: opts.host,
    tls: {
      enabled: Boolean(opts.certFile && opts.keyFile),
      certFile: opts.certFile || null,
    },
    authMode: opts.authMode,
    scheduling: {
      enabled: opts.schedule,
      maxConcurrentScheduledRuns: opts.maxConcurrentScheduledRuns ?? null,
    },
    dashboard: { enabled: opts.dashboard },
    webhooks: (opts.webhookConfigs ?? []).map((wh) => ({
      route: wh.route,
      workflow: wh.workflow,
      scheme: wh.scheme ?? "github",
    })),
    eventSources: {
      enabled: opts.eventSourcesEnabled,
      sources: (opts.eventSources ?? []).map(shownEventSource),
    },
    webhookRoutesDir: opts.webhookRoutesDir ?? null,
    webhookRoutesPoll: opts.webhookRoutesPoll ?? null,
    maxConcurrentRuns: opts.maxConcurrentRuns ?? null,
    minWorkers: opts.minWorkers ?? null,
    maxConcurrentWebhookRuns: opts.maxConcurrentWebhookRuns ?? null,
    maxConcurrentSignalRuns: opts.maxConcurrentSignalRuns ?? null,
    maxRunsPerPrincipal: opts.maxRunsPerPrincipal ?? null,
    maxRunDuration: opts.maxRunDuration ?? null,
    enableInternalApi: opts.enableInternalApi,
    detachRuns: opts.detachRuns,
    hotReload: opts.hotReload,
    remoteOnly: opts.remoteOnly,
    reusePort: opts.reusePort,
    autoResume: opts.autoResume,
    restartOnHeapPressure: opts.restartOnHeapPressure,
    trustProxy: opts.trustProxy,
    trustedProxyHops: opts.trustedProxyHops,
    verifyOnEnroll: opts.verifyOnEnroll,
  };
}

export function handleServeConfig(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): void {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  if (!ctx.serveOptions) {
    sendError(
      socket,
      requestId,
      "not_available",
      "Serve configuration not available",
    );
    return;
  }

  send(socket, {
    type: "serve.config",
    id: requestId,
    payload: { config: redactServeOptions(ctx.serveOptions) },
  });
}
