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

import { createDefinitionId } from "../domain/definitions/definition.ts";
import type { ActiveRun } from "../domain/models/active_run.ts";
import { isUnrecordedIntent } from "../domain/models/lifecycle.ts";
import {
  readLifecycleIntent,
  readLifecycleRecord,
} from "../domain/models/lifecycle_store.ts";
import { isDirectRun } from "../domain/models/model_output.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { LocalInterruptedRun } from "../domain/serve/local_serve.ts";
import type { WorkflowId } from "../domain/workflows/workflow_id.ts";
import type { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { swampPath } from "../infrastructure/persistence/paths.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { RunTrackerStore } from "../infrastructure/persistence/run_tracker_store.ts";
import type {
  LocalRun,
  LocalRunOutcome,
} from "../serve/host/local_down_runner.ts";
import { verdictFor } from "../serve/interrupted_run_continuation.ts";
import {
  requireInitializedRepoReadOnly,
  resolveContinuationClaims,
  resolveDatastoreForRepo,
  v3LocationOf,
} from "./repo_context.ts";

function readTracker<T>(
  folder: string,
  read: (tracker: RunTrackerStore) => T,
): T {
  const tracker = RunTrackerStore.fromSwampDir(swampPath(folder));
  try {
    return read(tracker);
  } finally {
    tracker.close();
  }
}

/** a run of its own, not a step's or another method's */
function isOwnRun(run: ActiveRun): boolean {
  return run.runKind !== "model_method" || isDirectRun(run.triggeredBy);
}

function runningRows(folder: string): ActiveRun[] {
  return readTracker(folder, (tracker) => {
    const dead = new Set(tracker.findDeadProcessRuns().map((run) => run.id));
    return tracker.findAllRunning().filter((run) =>
      !dead.has(run.id) && isOwnRun(run)
    );
  });
}

async function readContext(folder: string): Promise<RepositoryContext> {
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: folder,
    outputMode: "json",
  });
  const resolution = await resolveDatastoreForRepo(folder);
  // for reading a cancel recorded there, as the next serve does; no claim is taken
  repoContext.continuationClaims ??= resolveContinuationClaims(
    resolution.datastoreConfig,
    folder,
    undefined,
    resolution.engine === "v3" ? { v3: await v3LocationOf(resolution) } : {},
  );
  return repoContext;
}

export function hasRunningWork(folder: string): boolean {
  return runningRows(folder).length > 0;
}

/** from the tracker, since the serve's own report has another id for a run a trigger started */
export async function runningWork(folder: string): Promise<LocalRun[]> {
  const rows = runningRows(folder);
  if (rows.length === 0) return [];
  const repoContext = await readContext(folder).catch(() => null);
  // the names come from the datastore, but what runs is known without it
  if (repoContext === null) {
    return rows.map((run) => ({
      id: run.id,
      what: run.workflowName ?? `a behavior's ${run.methodName}`,
      steps: [],
    }));
  }
  const workflows = new Map(
    (await repoContext.workflowRunRepo.findGlobalByStatus("running"))
      .map(({ run }) => [String(run.id), run]),
  );
  const top = rows.filter((run) =>
    workflows.get(run.id)?.parentRun === undefined
  );
  // a nested run can outlive the one that started it, and is waited for too
  return await Promise.all(
    (top.length > 0 ? top : rows).map(async (run) => ({
      id: run.id,
      what: run.runKind === "model_method"
        ? `${await behaviorName(repoContext, run)} ${run.methodName}`
        : run.workflowName ?? "a workflow",
      steps: stepsInProgress(workflows.get(run.id)),
    })),
  );
}

function stepsInProgress(run: WorkflowRun | undefined): string[] {
  return (run?.jobs ?? []).flatMap((job) =>
    job.steps.filter((step) => step.status === "running")
      .map((step) => `${job.jobName}/${step.stepName}`)
  );
}

async function behaviorName(
  repoContext: RepositoryContext,
  { modelType, definitionId }: ActiveRun,
): Promise<string> {
  if (modelType === null || definitionId === null) return "a behavior";
  const definition = await repoContext.definitionRepo.findById(
    ModelType.create(modelType),
    createDefinitionId(definitionId),
  );
  return definition?.name ?? modelType;
}

export function outcomesOf(
  folder: string,
  ids: readonly string[],
): ReadonlyMap<string, LocalRunOutcome> {
  return readTracker(folder, (tracker) =>
    new Map(ids.flatMap((id) => {
      const status = tracker.findById(id)?.status;
      return status === "completed" || status === "failed" ||
          status === "cancelled"
        ? [[id, status] as const]
        : [];
    })));
}

/** runs that were cut off and that nobody has dealt with, also those of a killed serve */
export async function interruptedRuns(
  folder: string,
): Promise<LocalInterruptedRun[]> {
  const { dead, rows } = readTracker(folder, (tracker) => ({
    dead: new Set(tracker.findDeadProcessRuns().map((run) => run.id)),
    rows: tracker.findAll(),
  }));
  const repoContext = await readContext(folder);
  const found: LocalInterruptedRun[] = [];
  for (
    const { run, workflowId } of await repoContext.workflowRunRepo
      .findGlobalByStatus(["interrupted", "running"])
  ) {
    if (run.parentRun !== undefined) continue;
    if (run.status === "running") {
      if (!dead.has(run.id)) continue;
      // in memory only, as the next serve does when it starts
      run.interrupt("its process is gone");
      run.markContinuable(new Date());
    }
    found.push(await judged(repoContext, run, workflowId));
  }
  // one per behavior: only its last transition can be lost, and a running one is not
  const behaviors = new Set<string>();
  for (const row of rows) {
    const { definitionId, modelType, methodName } = row;
    if (
      row.runKind !== "model_method" || !isOwnRun(row) ||
      definitionId === null || modelType === null || behaviors.has(definitionId)
    ) continue;
    behaviors.add(definitionId);
    const cut = row.status === "interrupted" || dead.has(row.id);
    if (!cut) continue;
    const name = await behaviorName(repoContext, row);
    found.push({
      id: row.id,
      what: `${name} ${methodName}`,
      name,
      next: await lostTransition(repoContext, modelType, definitionId)
        ? "set-state"
        : "run-again",
      unguarded: [],
    });
  }
  return found;
}

async function judged(
  repoContext: RepositoryContext,
  run: WorkflowRun,
  workflowId: WorkflowId,
): Promise<LocalInterruptedRun> {
  // the serve up starts has a worker pool, this process has none
  const verdict = await verdictFor({ repoContext }, run, workflowId, true);
  const refusal = verdict.kind === "refuse"
    ? verdict.refusal
    : verdict.kind === "ineligible"
    ? run.autoContinuation?.refused
    : undefined;
  const continues = verdict.kind === "continue" ||
    // judged again once the run it waits on has ended
    refusal?.reason === "nested_run_unsettled";
  return {
    id: run.id,
    what: run.workflowName,
    name: run.workflowName,
    next: continues ? "continues" : "recover",
    unguarded: refusal?.reason === "unguarded_step" ? refusal.steps : [],
  };
}

async function lostTransition(
  { unifiedDataRepo }: RepositoryContext,
  modelType: string,
  modelId: string,
): Promise<boolean> {
  const key = {
    repo: unifiedDataRepo,
    type: ModelType.create(modelType),
    modelId,
  };
  const [intent, record] = [
    await readLifecycleIntent(key),
    await readLifecycleRecord(key),
  ];
  return isUnrecordedIntent(
    intent.kind === "read" ? intent.value : undefined,
    record.kind === "read" ? record.value : undefined,
  );
}
