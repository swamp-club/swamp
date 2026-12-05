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

import type {
  RunSnapshotRepository,
  WorkflowRunRepository,
} from "../workflows/repositories.ts";
import type { WorkflowId } from "../workflows/workflow_id.ts";
import type { OutputRepository } from "../models/repositories.ts";
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["swamp", "domain", "data", "run-lifecycle"]);

export const DEFAULT_WORKFLOW_RUN_RETENTION_DAYS = 30;
export const DEFAULT_OUTPUT_RETENTION_DAYS = 30;

/**
 * a snapshot is written before its run record's first save, so a very short
 * --older-than must not sweep a starting run's snapshot
 */
export const MIN_ORPHAN_SNAPSHOT_AGE_MS = 60 * 60 * 1000;

export interface RunGcResult {
  workflowRunsDeleted: number;
  workflowRunBytesReclaimed: number;
  outputsDeleted: number;
  outputBytesReclaimed: number;
  snapshotsDeleted: number;
  snapshotBytesReclaimed: number;
  dryRun: boolean;
  /**
   * true when collection stopped at its limit; a later call continues where
   * this one stopped
   */
  more: boolean;
  /** on a dry run, the output files the gc would delete */
  outputsWouldDelete?: readonly string[];
}

/**
 * narrows run collection: cutoffFor sets each workflow's own cutoff (undefined
 * keeps its runs), workflowIds limits collection to those workflows
 */
export interface RunCollectionScope {
  cutoffFor?: (workflowId: WorkflowId) => Date | undefined;
  workflowIds?: ReadonlySet<string>;
}

export interface RunLifecycleService {
  gcWorkflowRuns(options: {
    retentionDays: number;
    dryRun: boolean;
    limit?: number;
    scope?: RunCollectionScope;
  }): Promise<
    {
      deleted: number;
      bytesReclaimed: number;
      deletedRunIds?: string[];
      more?: boolean;
    }
  >;

  gcOutputs(options: {
    retentionDays: number;
    dryRun: boolean;
    limit?: number;
  }): Promise<{ deleted: number; bytesReclaimed: number; more?: boolean }>;

  gcRunSnapshots(options: {
    retentionDays: number;
    deletedRunIds: readonly string[];
    dryRun: boolean;
    snapshotRetentionDays?: number;
    collectedOnly?: boolean;
  }): Promise<{ deleted: number; bytesReclaimed: number }>;

  /**
   * a scope with workflowIds collects only those workflows' runs and their
   * snapshots: outputs and orphaned snapshots belong to no one workflow
   */
  gcAll(options: {
    workflowRunRetentionDays: number;
    outputRetentionDays: number;
    dryRun: boolean;
    limit?: number;
    snapshotRetentionDays?: number;
    scope?: RunCollectionScope;
  }): Promise<RunGcResult>;
}

export class DefaultRunLifecycleService implements RunLifecycleService {
  constructor(
    private readonly workflowRunRepo: WorkflowRunRepository,
    private readonly outputRepo: OutputRepository,
    private readonly runSnapshotRepo: RunSnapshotRepository,
    private readonly listRunIds: () => Promise<ReadonlySet<string>>,
    /**
     * removes signal wait records of deleted runs so an outcome never outlives
     * its run; absent where the datastore holds none
     */
    private readonly collectWaitRecords?: (
      deletedRunIds: readonly string[],
      options?: { sweepOrphans?: boolean },
    ) => Promise<void>,
    /**
     * read only when a snapshot retention is given; absent, no snapshot of an
     * existing run is removed before its run
     */
    private readonly listTerminalRunIds?: () => Promise<
      ReadonlyMap<string, number | undefined>
    >,
  ) {}

  async gcWorkflowRuns(options: {
    retentionDays: number;
    dryRun: boolean;
    limit?: number;
    scope?: RunCollectionScope;
  }): Promise<
    {
      deleted: number;
      bytesReclaimed: number;
      deletedRunIds?: string[];
      more?: boolean;
    }
  > {
    const cutoffMs = Date.now() - options.retentionDays * 86_400_000;
    return await this.workflowRunRepo.deleteOlderThan(
      new Date(cutoffMs),
      {
        dryRun: options.dryRun,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...scopeOptions(options.scope),
      },
    );
  }

  /**
   * the age guard protects a starting run, whose snapshot predates its run
   * record; an existing run's snapshot expires only once the run finished,
   * since cancel, reject and orphan settlement read it
   */
  async gcRunSnapshots(options: {
    retentionDays: number;
    deletedRunIds: readonly string[];
    dryRun: boolean;
    snapshotRetentionDays?: number;
    collectedOnly?: boolean;
  }): Promise<{ deleted: number; bytesReclaimed: number }> {
    const now = Date.now();
    const cutoffMs = Math.min(
      now - options.retentionDays * 86_400_000,
      now - MIN_ORPHAN_SNAPSHOT_AGE_MS,
    );
    const snapshotCutoffMs = options.snapshotRetentionDays === undefined
      ? undefined
      : now - options.snapshotRetentionDays * 86_400_000;
    const collectedRuns = new Set(options.deletedRunIds);
    if (options.collectedOnly && collectedRuns.size === 0) {
      return { deleted: 0, bytesReclaimed: 0 };
    }
    const snapshots = await this.runSnapshotRepo.listRunSnapshots();
    if (snapshots.length === 0) return { deleted: 0, bytesReclaimed: 0 };
    if (options.collectedOnly) {
      let deleted = 0;
      let bytesReclaimed = 0;
      for (const snapshot of snapshots) {
        if (!collectedRuns.has(snapshot.runId)) continue;
        if (!options.dryRun) {
          await this.runSnapshotRepo.deleteForRun(snapshot.runId);
        }
        deleted++;
        bytesReclaimed += snapshot.sizeBytes;
      }
      return { deleted, bytesReclaimed };
    }
    const existingRuns = await this.listRunIds();
    // Read run statuses only when some snapshot is old enough to need one.
    const finishedRuns = snapshotCutoffMs !== undefined &&
        this.listTerminalRunIds !== undefined &&
        snapshots.some((snapshot) =>
          snapshot.modifiedAt.getTime() < snapshotCutoffMs
        )
      ? await this.listTerminalRunIds()
      : new Map<string, number | undefined>();

    let deleted = 0;
    let bytesReclaimed = 0;
    for (const snapshot of snapshots) {
      const modifiedMs = snapshot.modifiedAt.getTime();
      const orphaned = !existingRuns.has(snapshot.runId) &&
        modifiedMs < cutoffMs;
      // A snapshot is written when its run starts; a run suspended for long
      // finishes much later, so its snapshot is aged from whichever is
      // later, never before the run itself finished.
      const finishedAt = finishedRuns.get(snapshot.runId);
      const expired = snapshotCutoffMs !== undefined &&
        existingRuns.has(snapshot.runId) && finishedRuns.has(snapshot.runId) &&
        Math.max(modifiedMs, finishedAt ?? modifiedMs) < snapshotCutoffMs;
      if (!collectedRuns.has(snapshot.runId) && !orphaned && !expired) {
        continue;
      }
      if (!options.dryRun) {
        await this.runSnapshotRepo.deleteForRun(snapshot.runId);
      }
      deleted++;
      bytesReclaimed += snapshot.sizeBytes;
    }
    return { deleted, bytesReclaimed };
  }

  /**
   * orphaned and expired snapshots are left to gcRunSnapshots, which lists
   * every snapshot and so runs once per pass, not once per batch
   */
  async gcWorkflowRunBatch(options: {
    cutoff: Date;
    limit: number;
    scope?: RunCollectionScope;
  }): Promise<{ deleted: number; bytesReclaimed: number; more: boolean }> {
    const runs = await this.workflowRunRepo.deleteOlderThan(options.cutoff, {
      limit: options.limit,
      ...scopeOptions(options.scope),
    });
    const deletedRunIds = runs.deletedRunIds ?? [];
    for (const runId of deletedRunIds) {
      try {
        await this.runSnapshotRepo.deleteForRun(runId);
      } catch (error) {
        logger
          .warn`Could not remove the snapshot of run ${runId}; it is swept as an orphan later: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
    if (this.collectWaitRecords && deletedRunIds.length > 0) {
      try {
        await this.collectWaitRecords(deletedRunIds);
      } catch (error) {
        logger
          .warn`Signal wait record cleanup failed; leftover records are swept by a later pass: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
    return {
      deleted: runs.deleted,
      bytesReclaimed: runs.bytesReclaimed,
      more: runs.more ?? false,
    };
  }

  async gcOutputs(options: {
    retentionDays: number;
    dryRun: boolean;
    limit?: number;
  }): Promise<
    {
      deleted: number;
      bytesReclaimed: number;
      more?: boolean;
      wouldDelete?: readonly string[];
    }
  > {
    const cutoffMs = Date.now() - options.retentionDays * 86_400_000;
    return await this.outputRepo.deleteByMethodLifetime(
      new Date(cutoffMs),
      options.limit === undefined
        ? { dryRun: options.dryRun }
        : { dryRun: options.dryRun, limit: options.limit },
    );
  }

  async gcAll(options: {
    workflowRunRetentionDays: number;
    outputRetentionDays: number;
    dryRun: boolean;
    limit?: number;
    snapshotRetentionDays?: number;
    scope?: RunCollectionScope;
  }): Promise<RunGcResult> {
    const scoped = options.scope?.workflowIds !== undefined;
    const [[workflowRuns, snapshots], outputs] = await Promise.all([
      (async () => {
        const runs = await this.gcWorkflowRuns({
          retentionDays: options.workflowRunRetentionDays,
          dryRun: options.dryRun,
          limit: options.limit,
          scope: options.scope,
        });
        // Runs first: the snapshot pass needs the IDs of the runs collected.
        // A failing snapshot pass must not fail a run collection that already
        // happened; any snapshots left behind are swept as orphans later.
        let snaps = { deleted: 0, bytesReclaimed: 0 };
        try {
          snaps = await this.gcRunSnapshots({
            retentionDays: options.workflowRunRetentionDays,
            deletedRunIds: runs.deletedRunIds ?? [],
            dryRun: options.dryRun,
            snapshotRetentionDays: options.snapshotRetentionDays,
            collectedOnly: scoped,
          });
        } catch (error) {
          logger
            .warn`Run snapshot cleanup failed; leftover snapshots are collected by a later run gc: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
        // As for snapshots: records left behind are swept later. A scoped gc
        // leaves other workflows' orphaned records to an unscoped one.
        if (!options.dryRun && this.collectWaitRecords) {
          try {
            await this.collectWaitRecords(runs.deletedRunIds ?? [], {
              sweepOrphans: !scoped,
            });
          } catch (error) {
            logger
              .warn`Signal wait record cleanup failed; leftover records are swept by a later run gc: ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }
        return [runs, snaps] as const;
      })(),
      scoped
        ? Promise.resolve({
          deleted: 0,
          bytesReclaimed: 0,
          more: false,
          wouldDelete: undefined as readonly string[] | undefined,
        })
        : this.gcOutputs({
          retentionDays: options.outputRetentionDays,
          dryRun: options.dryRun,
          limit: options.limit,
        }),
    ]);

    return {
      workflowRunsDeleted: workflowRuns.deleted,
      workflowRunBytesReclaimed: workflowRuns.bytesReclaimed,
      outputsDeleted: outputs.deleted,
      outputBytesReclaimed: outputs.bytesReclaimed,
      snapshotsDeleted: snapshots.deleted,
      snapshotBytesReclaimed: snapshots.bytesReclaimed,
      dryRun: options.dryRun,
      ...(outputs.wouldDelete
        ? { outputsWouldDelete: outputs.wouldDelete }
        : {}),
      more: (workflowRuns.more ?? false) || (outputs.more ?? false),
    };
  }
}

function scopeOptions(
  scope: RunCollectionScope | undefined,
): RunCollectionScope {
  if (scope === undefined) return {};
  return {
    ...(scope.cutoffFor === undefined ? {} : { cutoffFor: scope.cutoffFor }),
    ...(scope.workflowIds === undefined
      ? {}
      : { workflowIds: scope.workflowIds }),
  };
}
