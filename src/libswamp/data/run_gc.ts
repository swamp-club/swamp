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
import type {
  SignalWaitStore,
  SignalWaitSupport,
} from "../../domain/workflows/signal_wait_store.ts";
import {
  removeWaitRecordsOfRuns,
  sweepWaitRecords,
} from "../../domain/workflows/signal_wait_cleanup.ts";
import {
  type ContinuationClaimStore,
  removeClaimsOfRuns,
} from "../../domain/workflows/continuation_claim.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import type { RunRetentionOverrides } from "../../domain/retention/run_retention.ts";
import { loadRunRetentionOverrides } from "../retention/run_overrides.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import {
  DEFAULT_OUTPUT_RETENTION_DAYS,
  DEFAULT_WORKFLOW_RUN_RETENTION_DAYS,
  DefaultRunLifecycleService,
  type RunCollectionScope,
  type RunGcResult,
} from "../../domain/data/run_lifecycle_service.ts";

export { DEFAULT_OUTPUT_RETENTION_DAYS, DEFAULT_WORKFLOW_RUN_RETENTION_DAYS };
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { YamlOutputRepository } from "../../infrastructure/persistence/yaml_output_repository.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import {
  type RetentionConfig,
  RetentionPolicy,
} from "../../domain/retention/retention_policy.ts";
import {
  type AutoDefinitionRetentionSources,
  createAutoDefinitionReaper,
} from "../retention/auto_definitions.ts";

const logger = getLogger(["swamp", "run", "gc"]);

export interface RunGcData {
  workflowRunsDeleted: number;
  workflowRunBytesReclaimed: number;
  outputsDeleted: number;
  outputBytesReclaimed: number;
  evaluatedSnapshotsDeleted: number;
  evaluatedSnapshotBytesReclaimed: number;
  /** excludes auto-definition bytes */
  totalBytesReclaimed: number;
  autoDefinitionsDeleted: number;
  autoDefinitions: RunGcAutoDefinition[];
  dryRun: boolean;
  /**
   * set when the gc was limited to one workflow: only its runs, their logs,
   * snapshots and wait records were collected
   */
  workflow?: string;
}

export interface RunGcAutoDefinition {
  name: string;
  type: string;
}

export type RunGcEvent =
  | { kind: "collecting" }
  | { kind: "completed"; data: RunGcData }
  | { kind: "error"; error: SwampError };

export interface RunGcInput {
  dryRun: boolean;
  workflowRunRetentionDays?: number;
  outputRetentionDays?: number;
  evaluatedSnapshotRetentionDays?: number;
  /** only from garbageCollection.autoDefinitions: never a one-off override */
  autoDefinitionRetentionDays?: number;
  /** a one-off --older-than: it applies to every workflow, overrides included */
  oneOffRetention?: boolean;
  /** limits collection to this one workflow's runs */
  workflow?: { id: string; name: string };
}

export type RunGcGarbageCollectionPolicy = RetentionConfig;

const DAY_MS = 86_400_000;

export function runGcRetentionFromPolicy(
  policy?: RunGcGarbageCollectionPolicy,
): Pick<
  RunGcInput,
  | "workflowRunRetentionDays"
  | "outputRetentionDays"
  | "evaluatedSnapshotRetentionDays"
  | "autoDefinitionRetentionDays"
> {
  const retention = RetentionPolicy.fromConfig(policy);
  const toDays = (ms: number | undefined): number | undefined =>
    ms === undefined ? undefined : ms / DAY_MS;
  // Only an explicit evaluatedSnapshots removes snapshots ahead of their
  // runs; otherwise they go with them.
  const snapshots = retention.isExplicit("evaluatedSnapshots")
    ? toDays(retention.retentionMs("evaluatedSnapshots"))
    : undefined;
  const autoDefinitions = toDays(retention.retentionMs("autoDefinitions"));
  return {
    workflowRunRetentionDays: toDays(retention.retentionMs("workflowRuns")),
    outputRetentionDays: toDays(retention.retentionMs("outputs")),
    ...(snapshots === undefined
      ? {}
      : { evaluatedSnapshotRetentionDays: snapshots }),
    ...(autoDefinitions === undefined
      ? {}
      : { autoDefinitionRetentionDays: autoDefinitions }),
  };
}

/**
 * Builds run gc input from the repository's garbage-collection block. An
 * override (`--older-than`) wins over the configured retention for runs and
 * outputs; it does not apply to snapshots, which then go with their runs.
 */
export function runGcInputFromPolicy(
  dryRun: boolean,
  policy?: RunGcGarbageCollectionPolicy,
  overrideRetentionDays?: number,
): RunGcInput {
  if (overrideRetentionDays === undefined) {
    return { dryRun, ...runGcRetentionFromPolicy(policy) };
  }
  const { autoDefinitionRetentionDays } = runGcRetentionFromPolicy(policy);
  return {
    dryRun,
    workflowRunRetentionDays: overrideRetentionDays,
    outputRetentionDays: overrideRetentionDays,
    oneOffRetention: true,
    ...(autoDefinitionRetentionDays === undefined
      ? {}
      : { autoDefinitionRetentionDays }),
  };
}

export interface RunGcPreview {
  workflowRunsToDelete: number;
  workflowRunBytesReclaimable: number;
  outputsToDelete: number;
  outputBytesReclaimable: number;
  evaluatedSnapshotsToDelete: number;
  evaluatedSnapshotBytesReclaimable: number;
  totalBytesReclaimable: number;
  autoDefinitionsToDelete: number;
  autoDefinitions: RunGcAutoDefinition[];
  workflow?: string;
}

export interface RunGcDeps {
  gcAll: (options: {
    workflowRunRetentionDays: number;
    outputRetentionDays: number;
    dryRun: boolean;
    limit?: number;
    snapshotRetentionDays?: number;
    scope?: RunCollectionScope;
  }) => Promise<RunGcResult>;
  /** absent, no workflow's own run retention applies */
  loadRunOverrides?: () => Promise<RunRetentionOverrides>;
  /** absent where the repository's auto-definitions cannot be reached */
  collectAutoDefinitions?: (
    cutoff: Date,
    dryRun: boolean,
    outputsRemoved?: ReadonlySet<string>,
  ) => Promise<RunGcAutoDefinition[]>;
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

/**
 * The IDs of the stored runs that have finished, read from each workflow's
 * run index. An ID any workflow lists with an unfinished status is left out,
 * so a snapshot a running run still needs is never taken for a finished
 * run's.
 */
async function listTerminalRunIds(
  workflowRunRepo: YamlWorkflowRunRepository,
): Promise<ReadonlyMap<string, number | undefined>> {
  const finished = new Map<string, number | undefined>();
  const unfinished = new Set<string>();
  for (const workflowId of await workflowRunRepo.listWorkflowIds()) {
    for (
      const summary of await workflowRunRepo.findAllSummariesFromIndex(
        workflowId,
      )
    ) {
      if (TERMINAL_RUN_STATUSES.has(summary.status)) {
        finished.set(summary.id, summary.completedAt?.getTime());
      } else unfinished.add(summary.id);
    }
  }
  for (const id of unfinished) finished.delete(id);
  return finished;
}

function waitRecordCollector(
  store: SignalWaitStore,
  runRepo: Pick<WorkflowRunRepository, "findById">,
  localRunAbsenceIsAuthoritative = false,
  continuationClaims?: Pick<ContinuationClaimStore, "removeForRun">,
): (
  deletedRunIds: readonly string[],
  options?: { sweepOrphans?: boolean },
) => Promise<void> {
  return async (deletedRunIds, options) => {
    await removeWaitRecordsOfRuns(store, new Set(deletedRunIds));
    if (options?.sweepOrphans !== false) {
      await sweepOrphanedWaitRecords();
    }
    // a run's continuation claims go with it, last: a claim that cannot be
    // removed must not keep the wait records
    await removeClaimsOfRuns(continuationClaims, deletedRunIds);
  };

  async function sweepOrphanedWaitRecords(): Promise<void> {
    await sweepWaitRecords(
      store,
      (workflowId, runId) =>
        runRepo.findById(
          createWorkflowId(workflowId),
          createWorkflowRunId(runId),
        ),
      new Date(),
      { localRunAbsenceIsAuthoritative },
    );
  }
}

export function createRunGcDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  markDirty?: MarkDirtyHook,
  signalWaits?: SignalWaitSupport,
  continuationClaims?: Pick<ContinuationClaimStore, "removeForRun">,
  autoDefinitions?: AutoDefinitionRetentionSources,
  workflowRepo?: WorkflowRepository,
): RunGcDeps {
  const service = createRunLifecycleService(
    repoDir,
    datastoreResolver,
    markDirty,
    signalWaits,
    continuationClaims,
  );
  return {
    gcAll: (options) => service.gcAll(options),
    ...(workflowRepo === undefined ? {} : {
      loadRunOverrides: () => loadRunRetentionOverrides(workflowRepo),
    }),
    ...(autoDefinitions === undefined ? {} : {
      collectAutoDefinitions: (cutoff, dryRun, outputsRemoved) =>
        drainAutoDefinitions(autoDefinitions, cutoff, dryRun, outputsRemoved),
    }),
  };
}

const AUTO_DEFINITION_GC_BATCH = 100;

async function drainAutoDefinitions(
  sources: AutoDefinitionRetentionSources,
  cutoff: Date,
  dryRun: boolean,
  outputsRemoved?: ReadonlySet<string>,
): Promise<RunGcAutoDefinition[]> {
  const reaper = createAutoDefinitionReaper(sources);
  const removed: RunGcAutoDefinition[] = [];
  while (true) {
    const batch = await reaper.collectBatch(cutoff, AUTO_DEFINITION_GC_BATCH, {
      dryRun,
      ...(outputsRemoved ? { outputsRemoved } : {}),
    });
    for (const candidate of batch.removed) {
      removed.push({
        name: candidate.definition.name,
        type: candidate.type.normalized,
      });
    }
    if (!batch.more) return removed;
  }
}

async function collectAutoDefinitionsFor(
  deps: RunGcDeps,
  input: RunGcInput,
  dryRun: boolean,
  gc: RunGcResult,
): Promise<RunGcAutoDefinition[]> {
  if (
    input.autoDefinitionRetentionDays === undefined ||
    !deps.collectAutoDefinitions || input.workflow !== undefined
  ) {
    return [];
  }
  const cutoff = new Date(
    Date.now() - input.autoDefinitionRetentionDays * DAY_MS,
  );
  // a dry run deleted no outputs, so the ones the gc would delete are ignored
  const outputsRemoved = dryRun
    ? new Set(gc.outputsWouldDelete ?? [])
    : undefined;
  return await deps.collectAutoDefinitions(cutoff, dryRun, outputsRemoved);
}

export function createRunLifecycleService(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  markDirty?: MarkDirtyHook,
  signalWaits?: SignalWaitSupport,
  continuationClaims?: Pick<ContinuationClaimStore, "removeForRun">,
): DefaultRunLifecycleService {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const workflowRunRepo = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    dsPath(SWAMP_SUBDIRS.workflowRuns),
    markDirty,
  );
  const outputRepo = new YamlOutputRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.outputs),
    markDirty,
  );
  const evaluatedWorkflowRepo = new YamlEvaluatedWorkflowRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.workflowsEvaluated),
    markDirty,
  );
  return new DefaultRunLifecycleService(
    workflowRunRepo,
    outputRepo,
    evaluatedWorkflowRepo,
    () => workflowRunRepo.listRunIds(),
    signalWaits?.supported
      ? waitRecordCollector(
        signalWaits.store,
        workflowRunRepo,
        signalWaits.localRunAbsenceIsAuthoritative,
        continuationClaims,
      )
      // Claims are kept wherever a resume takes one, waits or no waits.
      : continuationClaims
      ? (deletedRunIds) => removeClaimsOfRuns(continuationClaims, deletedRunIds)
      : undefined,
    () => listTerminalRunIds(workflowRunRepo),
  );
}

export async function runGcPreview(
  ctx: LibSwampContext,
  deps: RunGcDeps,
  input: RunGcInput,
): Promise<RunGcPreview> {
  ctx.logger.debug`Previewing run GC`;
  const workflowRunRetentionDays = input.workflowRunRetentionDays ??
    DEFAULT_WORKFLOW_RUN_RETENTION_DAYS;
  const scope = await runCollectionScope(deps, input, workflowRunRetentionDays);
  const result = await deps.gcAll({
    workflowRunRetentionDays,
    outputRetentionDays: input.outputRetentionDays ??
      DEFAULT_OUTPUT_RETENTION_DAYS,
    dryRun: true,
    ...(input.evaluatedSnapshotRetentionDays === undefined ? {} : {
      snapshotRetentionDays: input.evaluatedSnapshotRetentionDays,
    }),
    ...(scope === undefined ? {} : { scope }),
  });
  const autoDefinitions = await collectAutoDefinitionsFor(
    deps,
    input,
    true,
    result,
  );
  return {
    workflowRunsToDelete: result.workflowRunsDeleted,
    workflowRunBytesReclaimable: result.workflowRunBytesReclaimed,
    outputsToDelete: result.outputsDeleted,
    outputBytesReclaimable: result.outputBytesReclaimed,
    evaluatedSnapshotsToDelete: result.snapshotsDeleted,
    evaluatedSnapshotBytesReclaimable: result.snapshotBytesReclaimed,
    totalBytesReclaimable: result.workflowRunBytesReclaimed +
      result.outputBytesReclaimed + result.snapshotBytesReclaimed,
    autoDefinitionsToDelete: autoDefinitions.length,
    autoDefinitions,
    ...(input.workflow === undefined ? {} : { workflow: input.workflow.name }),
  };
}

export async function* runGc(
  ctx: LibSwampContext,
  deps: RunGcDeps,
  input: RunGcInput,
): AsyncIterable<RunGcEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.run.gc",
      { "gc.dry_run": input.dryRun },
      (async function* () {
        yield { kind: "collecting" } as const;

        const workflowRunRetentionDays = input.workflowRunRetentionDays ??
          DEFAULT_WORKFLOW_RUN_RETENTION_DAYS;
        const scope = await runCollectionScope(
          deps,
          input,
          workflowRunRetentionDays,
        );
        const result = await deps.gcAll({
          workflowRunRetentionDays,
          outputRetentionDays: input.outputRetentionDays ??
            DEFAULT_OUTPUT_RETENTION_DAYS,
          dryRun: input.dryRun,
          ...(input.evaluatedSnapshotRetentionDays === undefined ? {} : {
            snapshotRetentionDays: input.evaluatedSnapshotRetentionDays,
          }),
          ...(scope === undefined ? {} : { scope }),
        });
        // after the outputs: a definition whose last output went is now idle
        const autoDefinitions = await collectAutoDefinitionsFor(
          deps,
          input,
          input.dryRun,
          result,
        );

        yield {
          kind: "completed" as const,
          data: {
            workflowRunsDeleted: result.workflowRunsDeleted,
            workflowRunBytesReclaimed: result.workflowRunBytesReclaimed,
            outputsDeleted: result.outputsDeleted,
            outputBytesReclaimed: result.outputBytesReclaimed,
            evaluatedSnapshotsDeleted: result.snapshotsDeleted,
            evaluatedSnapshotBytesReclaimed: result.snapshotBytesReclaimed,
            totalBytesReclaimed: result.workflowRunBytesReclaimed +
              result.outputBytesReclaimed + result.snapshotBytesReclaimed,
            autoDefinitionsDeleted: autoDefinitions.length,
            autoDefinitions,
            dryRun: result.dryRun,
            ...(input.workflow === undefined
              ? {}
              : { workflow: input.workflow.name }),
          },
        };
      })(),
    ));
}

/**
 * --older-than overrides every workflow; overrides that cannot be loaded fail
 * the gc, and a definition naming no ID only warns
 */
async function runCollectionScope(
  deps: RunGcDeps,
  input: RunGcInput,
  workflowRunRetentionDays: number,
): Promise<RunCollectionScope | undefined> {
  const workflowIds = input.workflow === undefined
    ? undefined
    : new Set([input.workflow.id]);
  const overrides = input.oneOffRetention || !deps.loadRunOverrides
    ? undefined
    : await deps.loadRunOverrides();
  if (overrides?.incomplete) {
    logger
      .warn`A workflow definition could not be read; its runs are collected at the repository retention`;
  }
  if (overrides === undefined || overrides.isEmpty) {
    return workflowIds === undefined ? undefined : { workflowIds };
  }
  const now = Date.now();
  const fallbackMs = workflowRunRetentionDays * DAY_MS;
  return {
    ...(workflowIds === undefined ? {} : { workflowIds }),
    cutoffFor: (workflowId) => overrides.cutoffFor(workflowId, now, fallbackMs),
  };
}

/** a removed definition's runs cannot be named, only collected unscoped */
export function runGcWorkflowNotFoundMessage(workflow: string): string {
  return `Workflow not found: ${workflow}. A workflow whose definition was removed cannot be named here; run gc without --workflow collects its runs at the repository retention.`;
}
