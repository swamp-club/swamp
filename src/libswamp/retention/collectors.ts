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

import { getLogger } from "@logtape/logtape";
import type { BehaviorRef } from "../../domain/data/repositories.ts";
import type { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type { SignalWaitSupport } from "../../domain/workflows/signal_wait_store.ts";
import type { ContinuationClaimStore } from "../../domain/workflows/continuation_claim.ts";
import type { AuditRepository } from "../../domain/audit/audit_repository.ts";
import { JsonlAuditRepository } from "../../infrastructure/persistence/jsonl_audit_repository.ts";
import { createRunLifecycleService } from "../data/run_gc.ts";
import { createDataGcDeps, createDataGcDepsFrom } from "../data/gc.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import type { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import type { RetentionCollector } from "./pass.ts";
import type {
  DataRetentionScan,
  DeclaredLimitScan,
} from "../../domain/data/data_lifecycle_service.ts";
import {
  type AutoDefinitionRetentionSources,
  createAutoDefinitionReaper,
} from "./auto_definitions.ts";

import type { RunRetentionOverrides } from "../../domain/retention/run_retention.ts";

const DAY_MS = 86_400_000;

const OUTPUT_BATCH_MULTIPLIER = 10;

export const DECLARED_LIMIT_PASS_CAP = 10_000;

const logger = getLogger(["swamp", "retention"]);

export interface RetentionCollectorSources {
  repoDir: string;
  behaviorLocks?: BatchBehaviorLocks;
  datastoreResolver?: DatastorePathResolver;
  markDirty?: MarkDirtyHook;
  signalWaits?: SignalWaitSupport;
  continuationClaims?: Pick<ContinuationClaimStore, "removeForRun">;
  /**
   * The repository context's data repositories. A caller that runs often
   * passes them so no pass opens a catalog connection of its own; without
   * them the pass opens (and leaves to process exit) its own.
   */
  dataRepos?: {
    catalogStore: CatalogStore;
    unifiedDataRepo: FileSystemUnifiedDataRepository;
    workflowRunRepo: YamlWorkflowRunRepository;
  };
  auditRepo?: AuditRepository;
  /**
   * kept by a caller that runs passes repeatedly, so a pass cut short resumes
   * the declared-limit scan where the last stopped instead of at the first name
   */
  declaredLimitScan?: DeclaredLimitScan;
  /** versions one pass removes for declared limits, at most */
  declaredLimitPassCap?: number;
  /** without it the autoDefinitions kind is left alone */
  autoDefinitions?: AutoDefinitionRetentionSources;
  /** each workflow's own run retention; absent, every run has the repo's */
  runOverrides?: RunRetentionOverrides;
  now?: () => number;
}

/**
 * collectors run in order: runs first (data with a workflow or job lifetime
 * expires with its run), evaluated snapshots, method outputs and run logs,
 * model data, each name's declared version limit, auto-definitions left with
 * neither, then the agent command log
 */
export function createRetentionCollectors(
  sources: RetentionCollectorSources,
  policy: RetentionPolicy,
): RetentionCollector[] {
  const now = sources.now ?? Date.now;
  const runs = createRunLifecycleService(
    sources.repoDir,
    sources.datastoreResolver,
    sources.markDirty,
    sources.signalWaits,
    sources.continuationClaims,
  );
  const data = sources.dataRepos
    ? createDataGcDepsFrom(
      sources.dataRepos.catalogStore,
      sources.dataRepos.unifiedDataRepo,
      sources.dataRepos.workflowRunRepo,
    )
    : createDataGcDeps(
      sources.repoDir,
      sources.datastoreResolver,
      sources.markDirty,
    );
  const auditRepo = sources.auditRepo ??
    new JsonlAuditRepository(sources.repoDir);
  // One scan per pass: each data batch resumes where the last stopped, so
  // names retention keeps are read once per pass, not once per batch.
  const dataScan: DataRetentionScan = {
    settledNames: new Set(),
    countedVersions: new Set(),
  };
  const declaredScan: DeclaredLimitScan = sources.declaredLimitScan ?? {};
  // a kind with no candidate lookup is left unguarded rather than never collected
  const dataLocks = data.dataOlderThanCandidates
    ? sources.behaviorLocks
    : undefined;
  const declaredLocks = data.declaredLimitCandidates
    ? sources.behaviorLocks
    : undefined;
  const declaredTouched = new Set<string>();
  let declaredRemoved = 0;
  const daysBefore = (cutoff: Date): number =>
    Math.max(0, (now() - cutoff.getTime()) / DAY_MS);

  return [
    {
      kind: "workflowRuns",
      collectBatch: (cutoff, limit) => {
        const overrides = sources.runOverrides;
        if (overrides === undefined || overrides.isEmpty) {
          return runs.gcWorkflowRunBatch({ cutoff, limit });
        }
        // Without a repository run retention only overridden workflows have a
        // cutoff; the cutoff given is then never applied.
        const repoMs = policy.retentionMs("workflowRuns");
        const at = now();
        return runs.gcWorkflowRunBatch({
          cutoff,
          limit,
          scope: {
            cutoffFor: (workflowId) =>
              overrides.cutoffFor(workflowId, at, repoMs),
          },
        });
      },
    },
    {
      kind: "evaluatedSnapshots",
      collectBatch: async (cutoff) => {
        const snapshotDays = daysBefore(cutoff);
        // Orphans are judged against the run retention; with none, against
        // the snapshot retention itself.
        const runMs = policy.retentionMs("workflowRuns");
        // Without its own key a snapshot simply goes with its run, so only
        // orphans are swept: a finished child kept for an unfinished parent
        // keeps its snapshot as long as its run record.
        const result = await runs.gcRunSnapshots({
          retentionDays: runMs === undefined ? snapshotDays : runMs / DAY_MS,
          deletedRunIds: [],
          dryRun: false,
          ...(policy.isExplicit("evaluatedSnapshots")
            ? { snapshotRetentionDays: snapshotDays }
            : {}),
        });
        return { ...result, more: false };
      },
    },
    {
      kind: "outputs",
      collectBatch: async (cutoff, limit) => {
        // Each output batch lists every output file before deleting, so
        // batches are larger here to keep a large backlog's listings few.
        const result = await runs.gcOutputs({
          retentionDays: daysBefore(cutoff),
          dryRun: false,
          limit: limit * OUTPUT_BATCH_MULTIPLIER,
        });
        return {
          deleted: result.deleted,
          bytesReclaimed: result.bytesReclaimed,
          more: result.more ?? false,
        };
      },
    },
    {
      kind: "data",
      ...(dataLocks && data.dataOlderThanCandidates
        ? {
          prepareBatch: async (cutoff: Date, limit: number) => {
            await dataLocks.take(
              await data.dataOlderThanCandidates!(cutoff, {
                limit,
                scan: dataScan,
              }),
            );
            return () => dataLocks.releaseAll();
          },
        }
        : {}),
      collectBatch: async (cutoff, limit) => {
        if (!data.deleteDataOlderThan) {
          return { deleted: 0, bytesReclaimed: 0, more: false };
        }
        const result = await data.deleteDataOlderThan(cutoff, {
          dryRun: false,
          limit,
          scan: dataScan,
          ...(dataLocks
            ? { mayChange: dataLocks.holds, offered: dataLocks.tried }
            : {}),
        });
        return {
          deleted: result.versionsDeleted,
          bytesReclaimed: result.bytesReclaimed,
          more: result.more,
          incomplete: result.failed > 0 || (result.busy ?? 0) > 0,
        };
      },
    },
    {
      kind: "versionLimits",
      ...(declaredLocks && data.declaredLimitCandidates
        ? {
          prepareBatch: async (_cutoff: Date, limit: number) => {
            await declaredLocks.take(
              await data.declaredLimitCandidates!({
                limit,
                scan: declaredScan,
              }),
            );
            return () => declaredLocks.releaseAll();
          },
        }
        : {}),
      collectBatch: async (_cutoff, limit) => {
        if (!data.deleteVersionsBeyondDeclaredLimits) {
          return { deleted: 0, bytesReclaimed: 0, more: false };
        }
        // The cap bounds the commits one pass sends through the leader; the
        // scan keeps its place, so the next pass continues the backlog.
        const room = (sources.declaredLimitPassCap ?? DECLARED_LIMIT_PASS_CAP) -
          declaredRemoved;
        if (room <= 0) {
          return {
            deleted: 0,
            bytesReclaimed: 0,
            more: false,
            incomplete: true,
          };
        }
        const result = await data.deleteVersionsBeyondDeclaredLimits({
          limit: Math.min(limit, room),
          scan: declaredScan,
          now: now(),
          ...(declaredLocks
            ? { mayChange: declaredLocks.holds, offered: declaredLocks.tried }
            : {}),
        });
        declaredRemoved += result.versionsDeleted;
        const before = declaredTouched.size;
        for (const key of result.touched) declaredTouched.add(key);
        return {
          deleted: result.versionsDeleted,
          bytesReclaimed: result.bytesReclaimed,
          names: declaredTouched.size - before,
          more: result.more,
          incomplete: result.failed > 0 || (result.busy ?? 0) > 0,
        };
      },
    },
    ...(sources.autoDefinitions ? [autoDefinitionCollector(sources)] : []),
    {
      kind: "audit",
      collectBatch: async (cutoff) => {
        const deleted = await auditRepo.deleteOlderThan(cutoff);
        return { deleted, bytesReclaimed: 0, more: false };
      },
    },
  ];
}

function autoDefinitionCollector(
  sources: RetentionCollectorSources,
): RetentionCollector {
  const reaper = createAutoDefinitionReaper(sources.autoDefinitions!);
  return {
    kind: "autoDefinitions",
    collectBatch: async (cutoff, limit) => {
      const result = await reaper.collectBatch(cutoff, limit);
      return {
        deleted: result.removed.length,
        bytesReclaimed: result.bytesReclaimed,
        more: result.more,
      };
    },
  };
}

/**
 * the behaviors one batch may change: locked before the batch's gate, never
 * inside it, and all released only after the batch, so its commit lands first
 */
export class BatchBehaviorLocks {
  #held = new Map<string, () => Promise<void>>();
  #tried = new Set<string>();

  constructor(
    private readonly tryLock: (
      modelType: string,
      modelId: string,
    ) => Promise<(() => Promise<void>) | undefined>,
  ) {}

  async take(behaviors: readonly BehaviorRef[]): Promise<void> {
    for (const { modelType, modelId } of behaviors) {
      const key = `${modelType}\0${modelId}`;
      if (this.#tried.has(key)) continue;
      this.#tried.add(key);
      try {
        const release = await this.tryLock(modelType, modelId);
        if (release !== undefined) this.#held.set(key, release);
      } catch (error) {
        // an untaken lock leaves the behavior to a later pass, as a busy one
        logger.warn`Could not take the lock of ${modelId} for retention: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
  }

  holds = (modelType: string, modelId: string): Promise<boolean> =>
    Promise.resolve(this.#held.has(`${modelType}\0${modelId}`));

  tried = (modelType: string, modelId: string): boolean =>
    this.#tried.has(`${modelType}\0${modelId}`);

  async releaseAll(): Promise<void> {
    const releases = [...this.#held.values()];
    this.#held.clear();
    this.#tried.clear();
    for (const release of releases) {
      try {
        await release();
      } catch (error) {
        logger.warn`Releasing a retention batch's behavior lock failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
  }
}
