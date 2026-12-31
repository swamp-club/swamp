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

import {
  confirmingOncePerPass,
  type PendingRunEntries,
} from "./pending_run_entries.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import { STEP_LEASE_MODEL_TYPE } from "../domain/models/worker/step_lease_model.ts";
import { PENDING_DISPATCH_MODEL_TYPE } from "../domain/models/worker/pending_dispatch_model.ts";
import { WORKER_MODEL_TYPE } from "../domain/models/worker/worker_model.ts";
import {
  type OrchestratorOwner,
  OrchestratorOwnerSchema,
} from "../domain/models/worker/orchestrator_owner.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { UserError } from "../domain/errors.ts";
import { isUnreadableContentError } from "../domain/datastore/unreadable_content.ts";
import type { ModelType } from "../domain/models/model_type.ts";
import { Data } from "../domain/data/data.ts";
import type { FileSystemUnifiedDataRepository } from "../infrastructure/persistence/unified_data_repository.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type {
  DatastoreSyncService,
  MarkDirtyHook,
} from "../domain/datastore/datastore_sync_service.ts";
import {
  DEFAULT_STALE_TTL_MS,
  type HeartbeatRecord,
  InstanceHeartbeatService,
} from "./instance_heartbeat.ts";
import {
  cleanupActiveRunsForInstance,
  listActiveRunsForInstance,
} from "./active_run_tracker.ts";
import { isUuid } from "../domain/models/model_lookup.ts";
import {
  localOwnerLiveness,
  parsePendingRunOwner,
  type PendingRunEntry,
  type PendingRunOwner,
} from "../infrastructure/persistence/run_tracker_store.ts";
import type { PendingOwnerAlive } from "./pending_run_owner.ts";
import { isSensitiveHeader } from "./webhook.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  SERVER_TOKEN_SECRET_KEY_PREFIX,
  serverTokenSecretFingerprint,
} from "../domain/models/access/server_token_model.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../domain/vaults/control_plane_vault_provider.ts";
import type {
  VaultDeleteProvider,
  VaultProvider,
} from "../domain/vaults/vault_provider.ts";
import type { WorkflowRunRepository } from "../domain/workflows/repositories.ts";
import { suspendedOverCutOff } from "../domain/workflows/run_interruption.ts";
import type { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
  type WorkflowRunId,
} from "../domain/workflows/workflow_id.ts";
import {
  cancelOrphanedMethodRuns,
  goneInstanceIds,
  type MethodRunOutputs,
  type OwnerLiveness,
  warnUnsettledMethodRuns,
} from "../domain/workflows/orphaned_run_reaper.ts";
import {
  parseServeLeader,
  SERVE_LEADER_KEY,
} from "../domain/datastore_v3/serve_leader.ts";

const logger = getSwampLogger(["serve", "boot-reconciliation"]);

export interface BootReconciliationDeps {
  repoContext: RepositoryContext;
  /** absent, every record is settled whoever owns it */
  ownerAlive?: PendingOwnerAlive;
  /** only records naming this owning instance are considered */
  onlyOwner?: string;
  /**
   * set while serve takes workers: worker records are settled inside its
   * gateway's write ordering, re-read there, and one it holds is left alone
   */
  workerWrites?: {
    serialize<T>(fn: () => Promise<T>): Promise<T>;
    holds(workerName: string): boolean;
  };
}

export interface SweepResult {
  leases: number;
  pendingDispatches: number;
  workers: number;
  /** owners judged alive, whose records were left to them */
  deferredOwners: OrchestratorOwner[];
  /** records whose settling write failed and was logged */
  failed: number;
}

export interface HydrateLocalCacheDeps {
  syncService: DatastoreSyncService;
  catalogInvalidate: () => void;
  signal?: AbortSignal;
  namespace?: string;
  /**
   * makes hydration a startup requirement: a failed pull is retried and the
   * last failure thrown; unset, one failed pull is logged and serve starts on
   * the cache
   */
  required?: RequiredHydration;
}

export const REQUIRED_HYDRATION_ATTEMPTS = 3;

export interface RequiredHydration {
  /**
   * A fresh signal for each attempt, so every attempt gets the whole
   * hydration timeout. Replaces {@link HydrateLocalCacheDeps.signal}.
   */
  attemptSignal: () => AbortSignal;
  attempts?: number;
  backoff?: (failedAttempt: number) => Promise<void>;
}

export interface HydrateResult {
  pulled: number;
  ok: boolean;
}

function hydrationBackoff(failedAttempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, failedAttempt * 1000));
}

export async function hydrateLocalCache(
  deps: HydrateLocalCacheDeps,
): Promise<HydrateResult> {
  logger.info("Hydrating local cache from remote datastore");
  const required = deps.required;
  const requested = required?.attempts ?? REQUIRED_HYDRATION_ATTEMPTS;
  const attempts = !required
    ? 1
    : Number.isFinite(requested) && requested >= 1
    ? Math.floor(requested)
    : REQUIRED_HYDRATION_ATTEMPTS;
  for (let attempt = 1;; attempt++) {
    try {
      const pulled = await deps.syncService.pullChanged({
        signal: required ? required.attemptSignal() : deps.signal,
        ...(deps.namespace ? { namespace: deps.namespace } : {}),
      });
      const count = typeof pulled === "number" ? pulled : 0;
      // A failed attempt keeps the files it downloaded, and this attempt's
      // count leaves them out, so a retry invalidates even on zero.
      if (pulled !== 0 || attempt > 1) {
        if (count > 0) {
          logger.info`Pulled ${count} file(s) from remote datastore`;
        }
        deps.catalogInvalidate();
      }
      return { pulled: count, ok: true };
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      if (!required) {
        logger.warn("Startup cache hydration failed: {error}", { error });
        return { pulled: 0, ok: false };
      }
      if (attempt >= attempts) {
        throw new UserError(
          `Startup cache hydration failed after ${attempts} attempt(s): ${
            error.replace(/\.$/, "")
          }. ` +
            `swamp serve cannot start without its datastore cache. Check that ` +
            `the datastore is reachable; if it is large, raise --hydration-timeout ` +
            `(env: SWAMP_HYDRATION_TIMEOUT).`,
        );
      }
      logger.warn(
        "Startup cache hydration attempt {attempt} of {attempts} failed, retrying: {error}",
        { attempt, attempts, error },
      );
      await (required.backoff ?? hydrationBackoff)(attempt);
    }
  }
}

const encoder = new TextEncoder();

function writeData(
  existing: Data,
  updatedAttrs: Record<string, unknown>,
): { data: Data; content: Uint8Array } {
  const content = encoder.encode(JSON.stringify(updatedAttrs));
  const data = Data.create({
    name: existing.name,
    contentType: existing.contentType,
    lifetime: existing.lifetime,
    garbageCollection: existing.garbageCollection,
    tags: existing.tags,
    ownerDefinition: existing.ownerDefinition,
  });
  return { data, content };
}

/**
 * sweeps in a root unit of work with no push, so saves stage into it instead of
 * reaching the hook through signalChange's fallback
 */
export function sweepStaleRecords(
  deps: BootReconciliationDeps,
): Promise<SweepResult> {
  return runInRootUnitOfWork(
    deps.repoContext,
    { flush: undefined },
    () => sweepStaleRecordsInRoot(deps),
  );
}

async function sweepStaleRecordsInRoot(
  deps: BootReconciliationDeps,
): Promise<SweepResult> {
  const result: SweepResult = {
    leases: 0,
    pendingDispatches: 0,
    workers: 0,
    deferredOwners: [],
    failed: 0,
  };
  const repo = deps.repoContext.unifiedDataRepo;
  const verdicts = new Map<string, Promise<boolean>>();
  // a record whose owner lives is that owner's; each owner is judged once, and
  // a judge that throws counts the owner alive (the judge itself decides what
  // an unreachable heartbeat means)
  const leftToOwner = async (attrs: Record<string, unknown>) => {
    const parsed = OrchestratorOwnerSchema.safeParse(attrs.owner);
    const owner = parsed.success ? parsed.data : undefined;
    if (deps.onlyOwner !== undefined && owner?.instanceId !== deps.onlyOwner) {
      return true;
    }
    if (owner === undefined || deps.ownerAlive === undefined) return false;
    let verdict = verdicts.get(owner.instanceId);
    if (verdict === undefined) {
      verdict = deps.ownerAlive(owner).catch(() => true);
      verdicts.set(owner.instanceId, verdict);
    }
    if (!(await verdict)) return false;
    if (
      !result.deferredOwners.some((o) => o.instanceId === owner.instanceId)
    ) {
      result.deferredOwners.push(owner);
    }
    return true;
  };

  for (
    const { attrs, modelId, data: existing } of await loadAttrsForType(
      repo,
      STEP_LEASE_MODEL_TYPE,
    )
  ) {
    if (attrs.state !== "active") continue;
    const leaseId = attrs.leaseId;
    if (typeof leaseId !== "string") continue;
    if (await leftToOwner(attrs)) continue;
    try {
      const { data, content } = writeData(existing, {
        ...attrs,
        state: "expired",
        endedAt: new Date().toISOString(),
        error: "orchestrator restart",
      });
      await repo.save(STEP_LEASE_MODEL_TYPE, modelId, data, content);
      result.leases++;
    } catch (err) {
      result.failed++;
      logger.warn("Failed to expire stale lease {leaseId}: {error}", {
        leaseId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (
    const { attrs, modelId, data: existing } of await loadAttrsForType(
      repo,
      PENDING_DISPATCH_MODEL_TYPE,
    )
  ) {
    if (attrs.state !== "waiting") continue;
    const queueId = attrs.queueId;
    if (typeof queueId !== "string") continue;
    if (await leftToOwner(attrs)) continue;
    try {
      const { data, content } = writeData(existing, {
        ...attrs,
        state: "orphaned",
        endedAt: new Date().toISOString(),
      });
      await repo.save(PENDING_DISPATCH_MODEL_TYPE, modelId, data, content);
      result.pendingDispatches++;
    } catch (err) {
      result.failed++;
      logger.warn(
        "Failed to orphan stale pending dispatch {queueId}: {error}",
        {
          queueId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  const workers = await loadAttrsForType(repo, WORKER_MODEL_TYPE);
  const settleWorkers = async () => {
    for (const { attrs: listed, modelId, data: existing } of workers) {
      if (existing.name !== "state-main") continue;
      const attrs = deps.workerWrites
        ? await rereadAttrs(repo, WORKER_MODEL_TYPE, modelId, existing.name)
        : listed;
      if (attrs === null) continue;
      if (attrs.status === "disconnected") continue;
      const workerName = attrs.name;
      if (typeof workerName !== "string") continue;
      if (deps.workerWrites?.holds(workerName)) continue;
      if (await leftToOwner(attrs)) continue;
      try {
        const now = new Date().toISOString();
        const { data, content } = writeData(existing, {
          ...attrs,
          status: "disconnected",
          lastSeenAt: now,
          activeDispatchIds: [],
          eventSources: undefined,
          disconnectedAt: now,
          verifyFailureReason: undefined,
        });
        await repo.save(WORKER_MODEL_TYPE, modelId, data, content);
        result.workers++;
      } catch (err) {
        result.failed++;
        logger.warn(
          "Failed to disconnect stale worker {workerName}: {error}",
          {
            workerName,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
  };
  if (deps.workerWrites) await deps.workerWrites.serialize(settleWorkers);
  else await settleWorkers();

  return result;
}

/** The routes and workflows a pending webhook delivery may replay to now. */
export function webhookReplayTargets(
  service: Pick<import("./webhook.ts").WebhookService, "listEndpoints">,
): { workflows: Set<string>; routes: Set<string> } {
  const endpoints = service.listEndpoints();
  return {
    workflows: new Set(endpoints.map((e) => e.workflowIdOrName)),
    routes: new Set(endpoints.map((e) => e.route)),
  };
}

export interface ReplayPendingRunsDeps {
  runTracker:
    import("../infrastructure/persistence/run_tracker_store.ts").RunTrackerStore;
  webhookService?: import("./webhook.ts").WebhookService;
  scheduledExecution?:
    import("../libswamp/workflows/scheduled_execution.ts").ScheduledExecutionService;
  controlPlaneStore?: ControlPlaneStore;
  configuredWebhookWorkflows: ReadonlySet<string>;
  configuredWebhookRoutes: ReadonlySet<string>;
  configuredCronWorkflows: ReadonlySet<string>;
  /** a run whose owner still lives is left to it and named in `deferred` */
  ownerAlive?: PendingOwnerAlive;
  deferred?: Set<string>;
  /** the sweep's pass: only runs a gone peer owned; an ownerless one is boot's */
  sweep?: boolean;
  /** false skips the control plane's runs, which the sweep reads less often */
  readRemote?: boolean;
  /** a replayed run becomes this process's, so no later start replays it again */
  claimAs?: PendingRunOwner;
  /** runs this process claimed, kept for its lifetime: an owner write can fail */
  replayedRuns?: Set<string>;
  /**
   * with no scheduler, cron runs are left pending instead of discarded: this
   * process turned scheduling off and may turn it back on
   */
  keepCronRuns?: boolean;
  /**
   * only the cron runs claimAs owns, which a drained scheduler left pending;
   * the normal pass skips them as already queued
   */
  ownCronOnly?: boolean;
  /** with ownCronOnly: a run queued from then on is the live scheduler's own */
  createdBefore?: string;
  /** the entries this process queues, runs or has forgotten, which are left alone */
  pendingRuns?: PendingRunEntries;
  /**
   * whether an entry's run is recorded, in which case recovery continues it;
   * absent where a missing record does not show that it never started. Rejects
   * when that cannot be read
   */
  isRecorded?: (entry: PendingRunEntry) => Promise<boolean>;
  /** resolves once a takeover finds what is recorded here; absent where it does at once */
  confirmSaved?: () => Promise<void>;
  /** shutdown: stops the control-plane reads and every later write, leaving the runs pending */
  signal?: AbortSignal;
}

export async function replayPendingRuns(
  deps: ReplayPendingRunsDeps,
): Promise<number> {
  const localPending = deps.runTracker.findAllPendingRuns();

  // remote entries already present locally are skipped; the source key is
  // tracked so discard deletes the actual key, not one rebuilt from the entry
  // id
  const pending: PendingRunEntry[] = [...localPending];
  const remoteSourceKeys = new Map<string, string>();
  let claimKeys: string[] | undefined;
  let remoteListed = false;
  if (deps.controlPlaneStore && deps.readRemote !== false) {
    // listed before the runs, so a claim made meanwhile is never judged
    // against a list of runs older than it
    if (deps.controlPlaneStore.putIfAbsent) {
      claimKeys = await deps.controlPlaneStore.list(PENDING_CLAIMS_PREFIX)
        .catch((err: unknown) => {
          logger.warn("Failed to list pending-run claims: {error}", {
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        });
    }
    try {
      const remoteKeys = await deps.controlPlaneStore.list("pending-runs/");
      const localIds = new Set(localPending.map((e) => e.id));
      for (const key of remoteKeys) {
        if (deps.signal?.aborted) return 0;
        const data = await deps.controlPlaneStore.get(key, {
          signal: deps.signal,
        });
        if (!data) continue;
        let entry: PendingRunEntry;
        try {
          const raw = JSON.parse(new TextDecoder().decode(data));
          if (
            !raw || typeof raw !== "object" ||
            typeof raw.id !== "string" ||
            typeof raw.source !== "string" ||
            typeof raw.workflowIdOrName !== "string"
          ) {
            logger.warn`Discarding invalid remote pending run at ${key}`;
            await deps.controlPlaneStore.delete(key).catch(
              (err: unknown) => {
                logger.warn(
                  "Control-plane delete failed for invalid entry {key}: {error}",
                  {
                    key,
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
              },
            );
            continue;
          }
          const { owner: rawOwner, ...rest } = raw as Record<string, unknown>;
          const owner = parsePendingRunOwner(rawOwner);
          entry = { ...rest, ...(owner ? { owner } : {}) } as PendingRunEntry;
        } catch {
          logger.warn`Discarding corrupt remote pending run at ${key}`;
          await deps.controlPlaneStore.delete(key).catch(
            (err: unknown) => {
              logger.warn(
                "Control-plane delete failed for corrupt entry {key}: {error}",
                {
                  key,
                  error: err instanceof Error ? err.message : String(err),
                },
              );
            },
          );
          continue;
        }
        if (!localIds.has(entry.id)) {
          pending.push(entry);
          remoteSourceKeys.set(entry.id, key);
          logger
            .debug`Merged remote pending run ${entry.id} for ${entry.workflowIdOrName}`;
        }
      }
      remoteListed = true;
    } catch (err) {
      if (deps.signal?.aborted) return 0;
      logger.warn(
        "Failed to list remote pending runs: {error}",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }
  if (deps.signal?.aborted) return 0;

  // only a complete list of runs may prune
  if (remoteListed || !deps.controlPlaneStore) {
    const pendingIds = new Set(pending.map((entry) => entry.id));
    for (const id of deps.replayedRuns ?? []) {
      if (!pendingIds.has(id)) deps.replayedRuns!.delete(id);
    }
    if (claimKeys && deps.controlPlaneStore) {
      await reapPendingClaims(deps.controlPlaneStore, claimKeys, pendingIds);
    }
  }

  if (pending.length === 0) return 0;

  logger
    .debug`Replaying ${pending.length} pending run(s) from previous process`;

  const discardEntry = async (
    id: string,
    reason: string,
  ): Promise<void> => {
    logger.warn`Discarding pending run ${id}: ${reason}`;
    deps.runTracker.deletePendingRun(id);
    if (deps.controlPlaneStore) {
      const cpKey = remoteSourceKeys.get(id) ?? `pending-runs/${id}`;
      await deps.controlPlaneStore.delete(cpKey).catch(
        (err: unknown) => {
          logger.warn(
            "Control-plane delete failed for discarded entry {id}: {error}",
            {
              id,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        },
      );
    }
  };

  const confirmSaved = confirmingOncePerPass(deps.confirmSaved);
  const judge = async (
    entry: PendingRunEntry,
  ): Promise<"recorded" | "missing" | "unknown"> => {
    if (deps.isRecorded === undefined) return "missing";
    try {
      if (!await deps.isRecorded(entry)) return "missing";
      // a record only this process has is lost with it
      await confirmSaved();
      return "recorded";
    } catch (error) {
      logger.warn(
        "Pending run {id} for {workflow} is kept and judged again later: whether it started could not be told: {error}",
        {
          id: entry.id,
          workflow: entry.workflowIdOrName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return "unknown";
    }
  };
  const isStillPending = async (entry: PendingRunEntry): Promise<boolean> => {
    const key = remoteSourceKeys.get(entry.id);
    return key === undefined
      ? deps.runTracker.findAllPendingRuns().some(({ id }) => id === entry.id)
      : await deps.controlPlaneStore?.get(key).catch(() => null) != null;
  };

  let replayed = 0;
  for (const entry of pending) {
    if (deps.signal?.aborted) break;
    using judging = deps.pendingRuns?.judge(entry.id);
    if (deps.pendingRuns !== undefined && judging === undefined) continue;
    if (deps.pendingRuns?.isOwed(entry.id)) {
      if (deps.readRemote !== false) {
        await deps.pendingRuns.forget(entry.id, remoteSourceKeys.get(entry.id));
      }
      continue;
    }
    // this process's own, whose run ended before it was saved
    const again = !deps.ownCronOnly && deps.pendingRuns !== undefined &&
      deps.isRecorded !== undefined &&
      (deps.replayedRuns?.has(entry.id) === true ||
        (deps.claimAs !== undefined &&
          entry.owner?.instanceId === deps.claimAs.instanceId));
    if (again && deps.readRemote === false) continue;
    const ownCron = entry.source === "cron" &&
      deps.claimAs !== undefined &&
      entry.owner?.instanceId === deps.claimAs.instanceId;
    if (deps.ownCronOnly && !ownCron) continue;
    // own runs are written locally first; one only on the control plane is stale
    if (deps.ownCronOnly && remoteSourceKeys.has(entry.id)) continue;
    if (
      deps.ownCronOnly && deps.createdBefore !== undefined &&
      entry.createdAt >= deps.createdBefore
    ) continue;
    if (
      entry.source === "cron" && !deps.scheduledExecution && deps.keepCronRuns
    ) continue;
    if (!deps.ownCronOnly && !again && deps.replayedRuns?.has(entry.id)) {
      continue;
    }
    if (deps.sweep && entry.owner === undefined) continue;
    // a run this process already owns is in its queue, or failed to start
    if (
      !deps.ownCronOnly && !again &&
      deps.claimAs !== undefined &&
      entry.owner?.instanceId === deps.claimAs.instanceId
    ) continue;
    if (
      !deps.ownCronOnly && !again && entry.owner && deps.ownerAlive &&
      await deps.ownerAlive(entry.owner)
    ) {
      deps.deferred?.add(entry.id);
      continue;
    }
    const found = await judge(entry);
    if (found === "unknown") continue;
    if (found === "recorded") {
      const key = remoteSourceKeys.get(entry.id);
      if (deps.pendingRuns) await deps.pendingRuns.forget(entry.id, key);
      logger
        .debug`Pending run ${entry.id} is recorded already, so it is not started again`;
      continue;
    }
    // another pass may have started and settled it since it was listed
    if ((again || deps.ownCronOnly) && !await isStillPending(entry)) continue;
    if (deps.claimAs && !deps.ownCronOnly && !again) {
      let claimed: boolean;
      try {
        claimed = await claimPendingRun(
          deps,
          entry,
          remoteSourceKeys.get(entry.id),
        );
      } catch (err) {
        // left in place for the next pass rather than discarded
        logger.warn("Could not claim pending run {id}: {error}", {
          id: entry.id,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (!claimed) continue;
      deps.replayedRuns?.add(entry.id);
    }
    try {
      if (entry.source === "webhook" && deps.webhookService) {
        if (!deps.configuredWebhookWorkflows.has(entry.workflowIdOrName)) {
          await discardEntry(
            entry.id,
            `workflow '${entry.workflowIdOrName}' is not a configured webhook endpoint`,
          );
          continue;
        }
        const entryRoute = entry.route ?? "";
        if (entryRoute && !deps.configuredWebhookRoutes.has(entryRoute)) {
          await discardEntry(
            entry.id,
            `route '${entryRoute}' is not a configured webhook endpoint`,
          );
          continue;
        }
        let parsed: Record<string, unknown> = {};
        if (entry.payload) {
          try {
            const raw = JSON.parse(entry.payload);
            if (raw && typeof raw === "object") {
              parsed = raw as Record<string, unknown>;
            }
          } catch {
            await discardEntry(entry.id, "corrupt payload");
            continue;
          }
        }
        const rawHeaders = (parsed.headers ?? {}) as Record<string, string>;
        const redactedHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (!isSensitiveHeader(name)) {
            redactedHeaders[name] = value;
          }
        }
        const queued = deps.webhookService.enqueueForReplay({
          pendingRunId: entry.id,
          workflowIdOrName: entry.workflowIdOrName,
          route: entryRoute,
          payload: {
            body: parsed.body ?? null,
            headers: redactedHeaders,
            route: typeof parsed.route === "string" ? parsed.route : entryRoute,
          },
          traceparent: entry.traceparent,
          tracestate: entry.tracestate,
          receiptTrace: entry.receiptTrace,
          createdAt: entry.createdAt,
        });
        // a draining service leaves it pending; a held one is started already
        if (!queued) continue;
        replayed++;
        logger
          .info`Replayed pending webhook run for ${entry.workflowIdOrName}`;
      } else if (entry.source === "cron" && deps.scheduledExecution) {
        if (!deps.configuredCronWorkflows.has(entry.workflowIdOrName)) {
          await discardEntry(
            entry.id,
            `workflow '${entry.workflowIdOrName}' is not a configured scheduled workflow`,
          );
          continue;
        }
        const queued = deps.scheduledExecution.enqueueForReplay({
          pendingRunId: entry.id,
          workflowIdOrName: entry.workflowIdOrName,
        });
        // a draining scheduler leaves the run pending for the next start
        if (!queued) continue;
        replayed++;
        logger
          .info`Replayed pending cron run for ${entry.workflowIdOrName}`;
      } else {
        deps.runTracker.deletePendingRun(entry.id);
        if (deps.controlPlaneStore) {
          await deps.controlPlaneStore.delete(
            `pending-runs/${entry.id}`,
          ).catch((err: unknown) => {
            logger.warn(
              "Control-plane delete failed for discarded entry {id}: {error}",
              {
                id: entry.id,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          });
        }
        logger
          .warn`Discarding pending run ${entry.id} (source: ${entry.source}, no matching service)`;
      }
    } catch (err) {
      logger.warn("Failed to replay pending run {id}: {error}", {
        id: entry.id,
        error: err instanceof Error ? err.message : String(err),
      });
      deps.runTracker.deletePendingRun(entry.id);
      if (deps.controlPlaneStore) {
        await deps.controlPlaneStore.delete(
          `pending-runs/${entry.id}`,
        ).catch((deleteErr: unknown) => {
          logger.warn(
            "Control-plane delete failed for errored entry {id}: {error}",
            {
              id: entry.id,
              error: deleteErr instanceof Error
                ? deleteErr.message
                : String(deleteErr),
            },
          );
        });
      }
    }
  }

  return replayed;
}

const PENDING_CLAIMS_PREFIX = "claims/pending-runs/";
// instance ids are UUIDs, so this never names a real previous owner
const UNOWNED_CLAIM = "unowned";

async function claimPendingRun(
  deps: ReplayPendingRunsDeps,
  entry: PendingRunEntry,
  remoteKey: string | undefined,
): Promise<boolean> {
  const owner = deps.claimAs!;
  if (!await claimInControlPlane(deps, entry)) return false;
  if (remoteKey === undefined) {
    const claimed = deps.runTracker.claimPendingRun(
      entry.id,
      owner,
      entry.owner?.instanceId,
    );
    if (!claimed) return false;
  }
  if (!deps.controlPlaneStore) return true;
  try {
    await deps.controlPlaneStore.put(
      remoteKey ?? `pending-runs/${entry.id}`,
      new TextEncoder().encode(JSON.stringify({ ...entry, owner })),
    );
  } catch (err) {
    logger.warn("Control-plane owner update failed for {id}: {error}", {
      id: entry.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return true;
}

/**
 * one claim per previous owner, so peers that judge the same owner gone race on
 * one key; a store without putIfAbsent keeps the plain owner write
 */
async function claimInControlPlane(
  deps: ReplayPendingRunsDeps,
  entry: PendingRunEntry,
): Promise<boolean> {
  const store = deps.controlPlaneStore;
  if (!store?.putIfAbsent) return true;
  const self = deps.claimAs!;
  const record = new TextEncoder().encode(JSON.stringify({
    owner: self,
    claimedAt: new Date().toISOString(),
  }));
  const nextClaim = claimWalk(
    `${PENDING_CLAIMS_PREFIX}${entry.id}/`,
    entry.owner?.instanceId ?? UNOWNED_CLAIM,
  );
  let key = nextClaim();
  // ends without a limit, as each hop passes another record already written
  while (!await store.putIfAbsent(key, record)) {
    const data = await store.get(key);
    const claimant = data ? parseClaimant(data) : undefined;
    if (!claimant) return false;
    key = nextClaim(claimant.instanceId);
    if (claimant.instanceId === self.instanceId) {
      // an earlier claim of this process landed but was not seen to; it stands
      // until another serve claims from it
      if (await store.get(key) === null) return true;
      continue;
    }
    if (!deps.ownerAlive) return false;
    if (await deps.ownerAlive(claimant)) {
      deps.deferred?.add(entry.id);
      return false;
    }
  }
  return true;
}

/**
 * the key to claim after each claimant met. A stalled serve that claims again
 * closes a loop, which then counts as one owner with a key of its own: serves
 * that begin at different owners must end at the same free key, or two win
 */
function claimWalk(
  prefix: string,
  owner: string,
): (claimant?: string) => string {
  const met: string[][] = [[owner]];
  const rounds = new Map<string, number>();
  return (claimant) => {
    if (claimant === undefined) return `${prefix}${owner}`;
    const at = met.findIndex((ids) => ids.includes(claimant));
    if (at === -1) {
      met.push([claimant]);
      return `${prefix}${claimant}`;
    }
    const loop = met.splice(at).flat().sort();
    met.push(loop);
    const round = (rounds.get(loop[0]) ?? 1) + 1;
    rounds.set(loop[0], round);
    return `${prefix}${loop[0]}~${round}`;
  };
}

function parseClaimant(data: Uint8Array): PendingRunOwner | undefined {
  try {
    return parsePendingRunOwner(
      JSON.parse(new TextDecoder().decode(data))?.owner,
    );
  } catch {
    return undefined;
  }
}

async function reapPendingClaims(
  store: ControlPlaneStore,
  claimKeys: readonly string[],
  pendingIds: ReadonlySet<string>,
): Promise<void> {
  for (const key of claimKeys) {
    const segments = key.slice(PENDING_CLAIMS_PREFIX.length).split("/");
    if (segments.length < 2) continue;
    if (pendingIds.has(segments.slice(0, -1).join("/"))) continue;
    await store.delete(key).catch((err: unknown) => {
      logger.warn("Failed to delete pending-run claim {key}: {error}", {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

export const CLAIM_TTL_MS = 5 * 60 * 1000;

/**
 * passes allowed to fail reading a claimed instance's runs before cleanup
 * anyway; a lasting failure would otherwise make every peer reclaim it on every
 * pass
 */
export const MAX_RECONCILE_ATTEMPTS = 5;

export const RECONCILE_ATTEMPTS_TTL_MS = 60 * 60 * 1000;

const RECONCILE_ATTEMPTS_PREFIX = "claims/reconcile-attempts/";

/**
 * a count that cannot be read starts again at one; one that cannot be written
 * is logged, so a failing store still retries
 */
async function countFailedAttempt(
  store: ControlPlaneStore,
  instanceId: string,
): Promise<number> {
  const key = `${RECONCILE_ATTEMPTS_PREFIX}${instanceId}`;
  let attempts = 1;
  try {
    const data = await store.get(key);
    if (data) {
      const previous = JSON.parse(new TextDecoder().decode(data))?.attempts;
      if (typeof previous === "number" && Number.isInteger(previous)) {
        attempts = previous + 1;
      }
    }
  } catch {
    // Unreadable: counted from one.
  }
  try {
    await store.put(
      key,
      new TextEncoder().encode(
        JSON.stringify({ attempts, updatedAt: new Date().toISOString() }),
      ),
    );
  } catch (err: unknown) {
    logger.warn(
      "Failed to record a failed reconcile pass for instance {instanceId}: {error}",
      {
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
  return attempts;
}

/**
 * a row owned on another host is judged only after missing two heartbeats,
 * however small --stale-ttl is
 */
const TRACKER_ROW_HEARTBEAT_MS = 30_000;

const INSTANCE_GONE_REASON =
  "cancelled: the serve instance running this method run is gone";

export interface ReconcileRemoteInterruptedRunsDeps {
  controlPlaneStore: ControlPlaneStore;
  instanceId: string;
  /**
   * defaults to a stale heartbeat; the team-mode leader also counts a peer
   * still recording active runs as gone, since only the leader runs work
   */
  isPeerGone?: (record: HeartbeatRecord) => Promise<boolean>;
  runTracker:
    import("../infrastructure/persistence/run_tracker_store.ts").RunTrackerStore;
  staleTtlMs?: number;
  workflowRunRepo?: WorkflowRunRepository;
  /** the run saves run in a root unit of work over this hook with no push */
  markDirty?: MarkDirtyHook;
  /**
   * without it a dead instance's method-run rows are interrupted but left
   * unsettled; a settled row would hide a running output from the dead-owner
   * settle
   */
  outputRepo?: MethodRunOutputs;
  /**
   * the pass runs every tick against pids that may have been reused, so the
   * probe must not disturb the process
   */
  ownerLiveness?: Pick<
    OwnerLiveness,
    "hostname" | "hostIdentity" | "isDead" | "ownerGone"
  >;
  selfPid?: number;
  resolveWorkflowId?: (name: string) => Promise<string | undefined>;
  /**
   * the cache holds another instance's run only if it hydrated after the run
   * started, so without this only cached runs are settled
   */
  refreshRunRecord?: (
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ) => Promise<void>;
  pushReaped?: () => Promise<void>;
  /** each run record the pass interrupted, for its automatic continuation */
  onRunInterrupted?: (runId: string, workflowId: string) => void;
}

/**
 * only the leader runs work and other commits are fenced: isAlive is only this
 * instance; isPeerGone is a stale heartbeat or still recording active runs,
 * never a peer at a higher fence
 */
export function teamModeRunLiveness(
  instanceId: string,
  store: ControlPlaneStore,
  staleTtlMs?: number,
  ownFence?: () => number | undefined,
): {
  readonly isAlive: (id: string) => Promise<boolean>;
  readonly isPeerGone: (record: HeartbeatRecord) => Promise<boolean>;
} {
  return {
    isAlive: (id) => Promise.resolve(id === instanceId),
    isPeerGone: async (record) => {
      // A leader record naming the peer at a fence above this node's: the
      // peer took the lead from this node, which has not noticed yet. Its
      // runs are its own, never this node's to settle.
      if (ownFence !== undefined) {
        const data = await store.get(SERVE_LEADER_KEY);
        const leader = data === null ? undefined : parseServeLeader(data);
        if (
          leader?.instanceId === record.instanceId &&
          leader.fence > (ownFence() ?? 0)
        ) {
          return false;
        }
      }
      return InstanceHeartbeatService.isStale(record, staleTtlMs) ||
        (await listActiveRunsForInstance(store, record.instanceId)).length > 0;
    },
  };
}

/**
 * claims each stale instance before reaping so peers do not reconcile the same
 * one; heartbeat deletion waits until runs are reaped so a crash leaves it for
 * another instance
 */
export async function reconcileRemoteInterruptedRuns(
  deps: ReconcileRemoteInterruptedRunsDeps,
): Promise<number> {
  const heartbeatKeys = await deps.controlPlaneStore.list("heartbeats/");

  const staleInstances: Array<{ instanceId: string; heartbeatKey: string }> =
    [];
  for (const key of heartbeatKeys) {
    const data = await deps.controlPlaneStore.get(key);
    if (!data) continue;
    const record = InstanceHeartbeatService.parseRecord(data);
    if (!record) continue;
    if (record.instanceId === deps.instanceId) continue;
    if (
      deps.isPeerGone !== undefined
        ? await deps.isPeerGone(record)
        : InstanceHeartbeatService.isStale(record, deps.staleTtlMs)
    ) {
      staleInstances.push({ instanceId: record.instanceId, heartbeatKey: key });
    }
  }

  const claimedInstanceIds: string[] = [];
  const claimedHeartbeatKeys: string[] = [];
  for (const { instanceId, heartbeatKey } of staleInstances) {
    if (deps.controlPlaneStore.putIfAbsent) {
      const claimKey = `claims/reconcile-instance/${instanceId}`;
      const claimData = new TextEncoder().encode(JSON.stringify({
        claimedBy: deps.instanceId,
        claimedAt: new Date().toISOString(),
      }));
      const claimed = await deps.controlPlaneStore.putIfAbsent(
        claimKey,
        claimData,
      );
      if (!claimed) {
        logger.debug(
          "Skipping stale instance {instanceId}: already claimed by another instance",
          { instanceId },
        );
        continue;
      }
    }
    claimedInstanceIds.push(instanceId);
    claimedHeartbeatKeys.push(heartbeatKey);
  }

  const allRunning = deps.runTracker.findAllRunning();
  const heartbeatIds = new Set(
    heartbeatKeys.map((key) => key.slice("heartbeats/".length)),
  );
  // Gone instances are not claimed: their rows are in this tracker only, so
  // the instances that can see them share it, and two that judge the same
  // instance in one tick write the same interruption twice.
  const deadSet = goneInstanceIds(allRunning, {
    liveness: {
      ...(deps.ownerLiveness ?? localOwnerLiveness(deps.instanceId)),
      instanceId: deps.instanceId,
    },
    selfPid: deps.selfPid ?? Deno.pid,
    hasHeartbeat: (id) => heartbeatIds.has(id),
    staleTtlMs: Math.max(
      deps.staleTtlMs ?? DEFAULT_STALE_TTL_MS,
      2 * TRACKER_ROW_HEARTBEAT_MS,
    ),
    now: Date.now(),
  });
  for (const claimedId of claimedInstanceIds) deadSet.add(claimedId);

  if (deadSet.size === 0) return 0;

  let reaped = 0;

  const deadRows = allRunning.filter((run) =>
    run.status === "running" && run.instanceId !== undefined &&
    deadSet.has(run.instanceId)
  );
  const methodRows = deadRows.filter((run) => run.runKind === "model_method");
  // A reason settles a row, and a settled method-run row is never looked at
  // again, so a method-run row only gets one once its output is cancelled.
  const settledMethodRows = new Set<string>();
  if (deps.outputRepo && methodRows.length > 0) {
    const outputRepo = deps.outputRepo;
    try {
      const cancellation = await runInRootUnitOfWork(
        { markDirty: deps.markDirty },
        { flush: undefined },
        () =>
          cancelOrphanedMethodRuns(
            outputRepo,
            methodRows,
            INSTANCE_GONE_REASON,
          ),
      );
      for (const row of cancellation.closed) settledMethodRows.add(row.id);
      warnUnsettledMethodRuns(
        cancellation.failed.length,
        cancellation.errors,
      );
    } catch (err: unknown) {
      warnUnsettledMethodRuns(methodRows.length, [err]);
    }
  }

  for (const run of deadRows) {
    if (run.runKind === "model_method" && !settledMethodRows.has(run.id)) {
      deps.runTracker.complete(run.id, "interrupted");
    } else {
      deps.runTracker.complete(run.id, "interrupted", "remote_instance_dead");
    }
    reaped++;
    logger.warn(
      "Reaped run {runId} from dead remote instance {instanceId}",
      { runId: run.id, instanceId: run.instanceId },
    );
  }

  // Read before the cleanup below deletes them: the active-run records name
  // the claimed instances' workflow runs, which this cache may not hold.
  const claimedWorkflowRuns: {
    instanceId: string;
    workflowId: WorkflowId;
    runId: WorkflowRunId;
  }[] = [];
  // Claimed instances whose runs could not all be read or refreshed. Their
  // active-run records, heartbeat and claim are left for a later pass to
  // retry: once they are gone, nothing names those runs.
  const retryInstances = new Set<string>();
  if (deps.workflowRunRepo) {
    for (const claimedId of claimedInstanceIds) {
      try {
        const records = await listActiveRunsForInstance(
          deps.controlPlaneStore,
          claimedId,
        );
        for (const { runId, record } of records) {
          if (record.runKind === "method-run") continue;
          const workflowId = record.resourceId ??
            (deps.resolveWorkflowId && typeof record.resourceName === "string"
              ? await deps.resolveWorkflowId(record.resourceName).catch(
                () => undefined,
              )
              : undefined);
          // Both ids name a file in the cache, and the record comes from a
          // store other writers can reach.
          if (
            workflowId === undefined || !isUuid(workflowId) || !isUuid(runId)
          ) {
            logger.info(
              "Not refreshing workflow run {runId} of instance {instanceId}: its active-run record names no workflow id",
              { runId, instanceId: claimedId },
            );
            continue;
          }
          claimedWorkflowRuns.push({
            instanceId: claimedId,
            workflowId: createWorkflowId(workflowId),
            runId: createWorkflowRunId(runId),
          });
        }
      } catch (err: unknown) {
        retryInstances.add(claimedId);
        logger.warn(
          "Failed to read the active-run records of instance {instanceId}: {error}",
          {
            instanceId: claimedId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
  }

  const refreshed: { run: WorkflowRun; workflowId: WorkflowId }[] = [];
  if (deps.workflowRunRepo) {
    const workflowRunRepo = deps.workflowRunRepo;
    for (const { instanceId, workflowId, runId } of claimedWorkflowRuns) {
      try {
        // a record the cache holds is never replaced, as it may carry an
        // unpushed change; it is read by id since the status index may not name
        // it
        let run = await workflowRunRepo.findById(workflowId, runId);
        if (!run && deps.refreshRunRecord) {
          await deps.refreshRunRecord(workflowId, runId);
          run = await workflowRunRepo.findById(workflowId, runId);
        }
        if (run) refreshed.push({ run, workflowId });
      } catch (err: unknown) {
        retryInstances.add(instanceId);
        logger.warn(
          "Failed to refresh workflow run {runId} from the datastore; instance {instanceId} is left for a later pass to reconcile again: {error}",
          {
            runId,
            instanceId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
  }

  for (const claimedId of retryInstances) {
    const attempts = await countFailedAttempt(
      deps.controlPlaneStore,
      claimedId,
    );
    if (attempts < MAX_RECONCILE_ATTEMPTS) continue;
    retryInstances.delete(claimedId);
    logger.error(
      "Gave up fetching the workflow runs of instance {instanceId} after {attempts} failed reconcile passes; cleaning it up. A run it left running that this instance could not fetch may stay running in the datastore: settle it with 'swamp workflow cancel <workflow> --run <run id>'",
      { instanceId: claimedId, attempts },
    );
  }

  for (const claimedId of claimedInstanceIds) {
    if (retryInstances.has(claimedId)) {
      // Released, so this pass or another instance's claims it again.
      await deps.controlPlaneStore
        .delete(`claims/reconcile-instance/${claimedId}`)
        .catch((err: unknown) => {
          logger.warn(
            "Failed to release the reconcile claim on instance {instanceId}: {error}",
            {
              instanceId: claimedId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        });
      continue;
    }
    await deps.controlPlaneStore
      .delete(`${RECONCILE_ATTEMPTS_PREFIX}${claimedId}`)
      .catch(() => {
        // A count left behind is swept by cleanupExpiredClaims.
      });
    const activeRunsCleaned = await cleanupActiveRunsForInstance(
      deps.controlPlaneStore,
      claimedId,
    );
    if (activeRunsCleaned > 0) {
      logger.info(
        "Cleaned up {count} stale active-run records for instance {instanceId}",
        { count: activeRunsCleaned, instanceId: claimedId },
      );
    }
  }

  if (deps.workflowRunRepo) {
    const workflowRunRepo = deps.workflowRunRepo;
    let yamlReaped = 0;
    const pushReaped = deps.pushReaped;
    try {
      await runInRootUnitOfWork(
        { markDirty: deps.markDirty },
        {
          // one push of what the pass interrupted, so the datastore does not
          // keep those runs running; it also carries the staged method-run
          // cancellations
          flush: pushReaped
            ? async () => {
              if (yamlReaped === 0) return;
              try {
                await pushReaped();
              } catch (err: unknown) {
                logger.warn(
                  "Failed to push {count} workflow run(s) reaped from dead remote instances: {error}",
                  {
                    count: yamlReaped,
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
              }
            }
            : undefined,
          pushWhen: "completed",
        },
        async () => {
          // whatever their age, as a run resumed long after it started is as
          // orphaned as a recent one; runs just refreshed are read directly
          // since the status index may not name them
          const yamlRuns = await workflowRunRepo.findGlobalByStatus(
            "running",
          );
          // a suspended run comes only from the gone instance's own list: its
          // record can name that instance while a live one still drives it
          const refreshedRuns = refreshed.map(({ run }) => run);
          const seen = new Set(yamlRuns.map(({ run }) => run.id));
          for (const entry of refreshed) {
            if (!seen.has(entry.run.id)) yamlRuns.push(entry);
          }
          for (const { run, workflowId } of yamlRuns) {
            if (!run.instanceId || !deadSet.has(run.instanceId)) continue;
            if (
              run.status !== "running" &&
              !suspendedOverCutOff(run, refreshedRuns)
            ) continue;
            // Read before the interrupt: it hands a resumed run back to the
            // owner it had before the resume.
            const deadInstanceId = run.instanceId;
            run.interruptOrphaned(
              "remote_instance_dead",
              await workflowRunRepo.findStepStarts(workflowId, run.id),
            );
            run.markContinuable(new Date());
            await workflowRunRepo.save(workflowId, run);
            deps.onRunInterrupted?.(run.id, workflowId);
            reaped++;
            yamlReaped++;
            logger.warn(
              "Reaped YAML workflow run {runId} from dead remote instance {instanceId}",
              { runId: run.id, instanceId: deadInstanceId },
            );
          }
        },
      );
    } catch (err: unknown) {
      logger.warn(
        "Failed to reconcile YAML workflow runs: {error}",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  for (const [index, key] of claimedHeartbeatKeys.entries()) {
    if (retryInstances.has(claimedInstanceIds[index])) continue;
    await deps.controlPlaneStore.delete(key).catch((err: unknown) => {
      logger.warn(
        "Failed to delete stale heartbeat {key}: {error}",
        {
          key,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    });
    // in team mode a peer judged gone may be alive and keep its instance id, so
    // its claim is released once settled and a later pass can claim it again; a
    // dead instance's claim expires
    if (deps.isPeerGone !== undefined) {
      const claimKey = `claims/reconcile-instance/${claimedInstanceIds[index]}`;
      await deps.controlPlaneStore.delete(claimKey).catch((err: unknown) => {
        logger.warn(
          "Failed to release reconcile claim {key}: {error}",
          {
            key: claimKey,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      });
    }
  }

  return reaped;
}

export interface CleanupExpiredClaimsDeps {
  controlPlaneStore: ControlPlaneStore;
}

export async function cleanupExpiredClaims(
  deps: CleanupExpiredClaimsDeps,
): Promise<number> {
  const claimKeys = await deps.controlPlaneStore.list(
    "claims/reconcile-instance/",
  );
  let cleaned = 0;
  for (const key of claimKeys) {
    const data = await deps.controlPlaneStore.get(key);
    if (!data) continue;
    try {
      const claim = JSON.parse(new TextDecoder().decode(data)) as {
        claimedAt: string;
      };
      const age = Date.now() - new Date(claim.claimedAt).getTime();
      if (Number.isNaN(age) || age > CLAIM_TTL_MS) {
        await deps.controlPlaneStore.delete(key);
        cleaned++;
      }
    } catch {
      await deps.controlPlaneStore.delete(key).catch(() => {});
      cleaned++;
    }
  }
  for (
    const key of await deps.controlPlaneStore.list(RECONCILE_ATTEMPTS_PREFIX)
  ) {
    const data = await deps.controlPlaneStore.get(key);
    if (!data) continue;
    let age = NaN;
    try {
      const record = JSON.parse(new TextDecoder().decode(data)) as {
        updatedAt?: unknown;
      };
      if (typeof record.updatedAt === "string") {
        age = Date.now() - new Date(record.updatedAt).getTime();
      }
    } catch {
      // Unparseable: removed below.
    }
    if (Number.isNaN(age) || age > RECONCILE_ATTEMPTS_TTL_MS) {
      await deps.controlPlaneStore.delete(key).catch(() => {});
      cleaned++;
    }
  }
  return cleaned;
}

export interface TokenHealthCheckDeps {
  tokenSecretsProvider: VaultProvider & VaultDeleteProvider & {
    list(): Promise<string[]>;
  };
  hasRemoteControlPlane: boolean;
}

export interface TokenHealthResult {
  totalSecrets: number;
  undecryptable: string[];
  localOnlyWarning: boolean;
}

export async function checkTokenHealth(
  deps: TokenHealthCheckDeps,
): Promise<TokenHealthResult> {
  const result: TokenHealthResult = {
    totalSecrets: 0,
    undecryptable: [],
    localOnlyWarning: false,
  };

  let secretKeys: string[];
  try {
    secretKeys = await deps.tokenSecretsProvider.list();
  } catch (err) {
    logger.warn(
      "Token health check: failed to list secrets: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return result;
  }

  const tokenSecretKeys = secretKeys.filter((k) =>
    k.startsWith(SERVER_TOKEN_SECRET_KEY_PREFIX)
  );
  result.totalSecrets = tokenSecretKeys.length;

  if (tokenSecretKeys.length === 0) return result;

  if (!deps.hasRemoteControlPlane) {
    result.localOnlyWarning = true;
    logger.warn(
      "Token secrets ({count}) are stored in a local-only control plane — they will be lost if this pod restarts. Configure a remote datastore to make tokens durable.",
      { count: tokenSecretKeys.length },
    );
  }

  for (const key of tokenSecretKeys) {
    try {
      await deps.tokenSecretsProvider.get(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("not found")) continue;
      result.undecryptable.push(key);
      logger.error(
        "Token health check: secret {key} is undecryptable — the encryption key may have been lost or rotated. Affected token will fail authentication.",
        { key },
      );
    }
  }

  if (result.undecryptable.length > 0) {
    logger.error(
      "Token health check: {count} of {total} token secret(s) are undecryptable — re-mint affected tokens",
      { count: result.undecryptable.length, total: tokenSecretKeys.length },
    );
  }

  return result;
}

export interface TokenConsistencyDeps {
  repoContext: RepositoryContext;
  tokenSecretsProvider: VaultProvider & VaultDeleteProvider & {
    list(): Promise<string[]>;
  };
  knownUndecryptable?: Set<string>;
  probeVaultSecret?: (
    vaultName: string,
    secretKey: string,
  ) => Promise<boolean>;
  /** takes the datastore's record when this cache holds another mint's */
  refreshRecord?: (name: string, secret: string) => Promise<boolean>;
}

export interface TokenInconsistency {
  mode:
    | "orphaned-secret"
    | "orphaned-data"
    | "undecryptable-secret"
    | "missing-secret"
    | "mispaired-secret";
  tokenName: string;
  detail: string;
}

export interface TokenConsistencyResult {
  inconsistencies: TokenInconsistency[];
}

export async function sweepTokenConsistency(
  deps: TokenConsistencyDeps,
): Promise<TokenConsistencyResult> {
  const inconsistencies: TokenInconsistency[] = [];

  try {
    return await sweepTokenConsistencyInner(deps, inconsistencies);
  } catch (err) {
    logger.warn(
      "Token consistency sweep failed — skipping: {error}",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return { inconsistencies: [] };
  }
}

async function refreshed(
  deps: TokenConsistencyDeps,
  tokenName: string,
  secret: string,
): Promise<boolean> {
  if (deps.refreshRecord === undefined) return false;
  try {
    return await deps.refreshRecord(tokenName, secret);
  } catch {
    return false;
  }
}

async function sweepTokenConsistencyInner(
  deps: TokenConsistencyDeps,
  inconsistencies: TokenInconsistency[],
): Promise<TokenConsistencyResult> {
  let secretKeys: string[];
  try {
    const allKeys = await deps.tokenSecretsProvider.list();
    secretKeys = allKeys.filter((k) =>
      k.startsWith(SERVER_TOKEN_SECRET_KEY_PREFIX)
    );
  } catch {
    return { inconsistencies };
  }

  const secretTokenNames = new Set(
    secretKeys.map((k) => k.slice(SERVER_TOKEN_SECRET_KEY_PREFIX.length)),
  );

  const dataItems = await loadAttrsForType(
    deps.repoContext.unifiedDataRepo,
    SERVER_TOKEN_MODEL_TYPE,
  );
  const dataTokenNames = new Set(
    dataItems.map((item) => item.modelName).filter(Boolean),
  );

  const allTokenNames = new Set([...secretTokenNames, ...dataTokenNames]);
  const definitionNames = new Set<string>();
  for (const tokenName of allTokenNames) {
    const def = await deps.repoContext.definitionRepo.findByName(
      SERVER_TOKEN_MODEL_TYPE,
      tokenName,
    );
    if (def) definitionNames.add(tokenName);
  }

  for (const tokenName of secretTokenNames) {
    if (!definitionNames.has(tokenName)) {
      inconsistencies.push({
        mode: "orphaned-secret",
        tokenName,
        detail:
          "Secret exists in _token-secrets but no definition found in auto-definitions",
      });
    }
  }

  for (const tokenName of dataTokenNames) {
    if (!definitionNames.has(tokenName)) {
      inconsistencies.push({
        mode: "orphaned-data",
        tokenName,
        detail: "Token data exists but no definition found in auto-definitions",
      });
    }
  }

  const dataAttrsByName = new Map(
    dataItems
      .filter((item) => item.modelName && item.data.name === "token-main")
      .map((item) => [
        item.modelName,
        item.attrs as {
          vaultName?: string;
          secretKey?: string;
          secretFingerprint?: string;
        },
      ]),
  );
  for (const tokenName of definitionNames) {
    if (secretTokenNames.has(tokenName)) continue;
    const attrs = dataAttrsByName.get(tokenName);
    if (attrs?.vaultName && attrs?.secretKey && deps.probeVaultSecret) {
      try {
        const found = await deps.probeVaultSecret(
          attrs.vaultName,
          attrs.secretKey,
        );
        if (found) continue;
      } catch {
        // Vault probe failed — fall through to report missing-secret
      }
    }
    inconsistencies.push({
      mode: "missing-secret",
      tokenName,
      detail:
        "Definition and data exist but no secret found — token will fail authentication",
    });
  }

  const knownUndecryptable = deps.knownUndecryptable ?? new Set();
  for (const tokenName of definitionNames) {
    if (!secretTokenNames.has(tokenName)) continue;
    const key = `${SERVER_TOKEN_SECRET_KEY_PREFIX}${tokenName}`;
    if (knownUndecryptable.has(key)) {
      inconsistencies.push({
        mode: "undecryptable-secret",
        tokenName,
        detail:
          "Secret exists but cannot be decrypted — encryption key may have been lost or rotated",
      });
      continue;
    }
    let secret: string;
    try {
      secret = await deps.tokenSecretsProvider.get(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("not found")) continue;
      inconsistencies.push({
        mode: "undecryptable-secret",
        tokenName,
        detail:
          "Secret exists but cannot be decrypted — encryption key may have been lost or rotated",
      });
      continue;
    }
    const attrs = dataAttrsByName.get(tokenName);
    // a token rotated into another vault leaves its old copy here, unread
    const fingerprint = attrs?.vaultName === TOKEN_SECRETS_VAULT_NAME &&
        attrs.secretKey === key
      ? attrs.secretFingerprint
      : undefined;
    if (
      fingerprint !== undefined &&
      fingerprint !== await serverTokenSecretFingerprint(secret) &&
      !await refreshed(deps, tokenName, secret)
    ) {
      inconsistencies.push({
        mode: "mispaired-secret",
        tokenName,
        detail:
          "Record and secret come from different mints — the token will fail authentication until it is rotated",
      });
    }
  }

  inconsistencies.sort((a, b) => {
    const order: Record<TokenInconsistency["mode"], number> = {
      "undecryptable-secret": 0,
      "mispaired-secret": 1,
      "missing-secret": 2,
      "orphaned-secret": 3,
      "orphaned-data": 4,
    };
    return order[a.mode] - order[b.mode];
  });

  for (const item of inconsistencies) {
    const level = item.mode === "undecryptable-secret" ||
        item.mode === "missing-secret" || item.mode === "mispaired-secret"
      ? "error"
      : "warn";
    if (level === "error") {
      logger.error(
        "Token consistency: [{mode}] {tokenName} — {detail}",
        { mode: item.mode, tokenName: item.tokenName, detail: item.detail },
      );
    } else {
      logger.warn(
        "Token consistency: [{mode}] {tokenName} — {detail}",
        { mode: item.mode, tokenName: item.tokenName, detail: item.detail },
      );
    }
  }

  if (inconsistencies.length > 0) {
    logger.warn(
      "Token consistency sweep found {count} inconsistency/ies across server tokens",
      { count: inconsistencies.length },
    );
  }

  return { inconsistencies };
}

async function rereadAttrs(
  repo: FileSystemUnifiedDataRepository,
  modelType: ModelType,
  modelId: string,
  dataName: string,
): Promise<Record<string, unknown> | null> {
  try {
    const content = await repo.getContent(modelType, modelId, dataName);
    return content === null
      ? null
      : JSON.parse(new TextDecoder().decode(content)) as Record<
        string,
        unknown
      >;
  } catch {
    return null;
  }
}

async function loadAttrsForType(
  repo: FileSystemUnifiedDataRepository,
  modelType: ModelType,
): Promise<
  Array<{
    data: Data;
    modelId: string;
    modelName: string;
    attrs: Record<string, unknown>;
  }>
> {
  const items = await repo.findAllForType(modelType);
  const results: Array<
    {
      data: Data;
      modelId: string;
      modelName: string;
      attrs: Record<string, unknown>;
    }
  > = [];
  for (const { data, modelType: mt, modelId } of items) {
    if (data.isRenamed || data.isDeleted) continue;
    let content: Uint8Array | null;
    try {
      content = await repo.getContent(mt, modelId, data.name);
    } catch (error) {
      // a record the datastore could not materialise is left out, as a listing
      // does, rather than stopping the sweep
      if (!isUnreadableContentError(error)) throw error;
      logger.warn("Skipping unreadable {kind} record {dataName}: {error}", {
        kind: mt.normalized,
        dataName: data.name,
        error: (error as Error).message,
      });
      continue;
    }
    if (!content) continue;
    try {
      const attrs = JSON.parse(new TextDecoder().decode(content)) as Record<
        string,
        unknown
      >;
      results.push({
        data,
        modelId,
        modelName: data.tags["modelName"] ?? "",
        attrs,
      });
    } catch {
      // Skip items with unparseable content
    }
  }
  return results;
}
