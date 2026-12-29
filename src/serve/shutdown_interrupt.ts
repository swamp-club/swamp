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
 * pushed under a short bound that can miss: tracker rows settle regardless and
 * unpushed runs are recorded for the next start. The run write fence closes
 * first so a late executor cannot save over the interrupt
 */

import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import type { RunTrackerRepository } from "../domain/models/run_tracker_repository.ts";
import type { WorkflowRunRepository } from "../domain/workflows/repositories.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  commitsThroughCommitLog,
  runInRootUnitOfWork,
} from "../infrastructure/persistence/repo_unit_of_work.ts";
import { pushNamespaceCounted } from "../infrastructure/persistence/push_paths.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { ActiveRun } from "./active_run_registry.ts";
import type { CancelledBeforeShutdown } from "./shutdown_drain.ts";
import { cancelAndSettle } from "../domain/workflows/abort_settlement.ts";
import { type SyncGate, withSharedSyncGate } from "./sync_gate.ts";
import { recordUnpushedInterrupts } from "./unpushed_interrupts.ts";
import {
  RUN_WRITE_FENCE_WAIT_MS,
  type ServeRunWriteFence,
} from "./run_write_fence.ts";
import { keepActiveRunRecords } from "./active_run_tracker.ts";
import {
  cancelledByShutdown,
  SHUTDOWN_ABORT_MESSAGE,
  suspendedOverCutOff,
} from "../domain/workflows/run_interruption.ts";
import type { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../domain/workflows/workflow_id.ts";
import { MAX_WORKFLOW_NESTING_DEPTH } from "../domain/workflows/nested_run_ref.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  type InstanceHeartbeatService,
  STOPPED_HEARTBEAT_WRITE_TIMEOUT_MS,
} from "./instance_heartbeat.ts";

const logger = getSwampLogger(["serve", "shutdown"]);

/**
 * fits the headroom above the drain timeout, so an unreachable datastore cannot
 * hold the process past its termination grace period
 */
export const SHUTDOWN_PUSH_TIMEOUT_MS = 5_000;

export interface ShutdownInterruptDeps {
  readonly repoContext:
    & Pick<RepositoryContext, "markDirty" | "commitLog">
    & {
      readonly workflowRunRepo: Pick<
        WorkflowRunRepository,
        "findGlobalByStatus" | "findById" | "save"
      >;
    };
  /**
   * closed for the runs about to be interrupted before they load, so an
   * executor that outlived the abort grace cannot save its running copy over
   * the interrupt
   */
  readonly runWriteFence?: Pick<ServeRunWriteFence, "close" | "takeOver">;
  readonly syncService?: Pick<DatastoreSyncService, "pushChanged">;
  readonly namespace?: string;
  readonly syncGate?: SyncGate;
  readonly pushTimeoutMs?: number;
  readonly onInterrupted?: (runId: string) => void;
  /** a run a user cancelled first whose cleanup shutdown cut off, saved cancelled */
  readonly onCancelled?: (runId: string) => void;
  /**
   * The run tracker whose rows the aborted runs settle as interrupted. A
   * row left running makes the next boot's reaper skip the run.
   */
  readonly runTracker?: Pick<
    RunTrackerRepository,
    "complete" | "interruptCancelled"
  >;
  readonly unpushedMarkerPath?: string;
}

export interface ShutdownInterruptResult {
  readonly interrupted: readonly string[];
  /** runs a user cancelled first, left running by the cut-off, now saved cancelled */
  readonly cancelled?: readonly string[];
  readonly pushError?: string;
  /**
   * runs whose interrupted record may not have reached the datastore: all when
   * the push failed or the v3 commit missed its bound, plus any that could not
   * be loaded or saved
   */
  readonly unpushed?: readonly string[];
}

/** a run waiting beside the step cut off reads suspended */
const LEFT_BY_ABORT: ReadonlySet<string> = new Set([
  "running",
  "cancelled",
  "suspended",
]);

/** a run a user cancelled before the shutdown is never continued for them */
function cutOffByShutdown(
  run: WorkflowRun,
  controller: AbortController | undefined,
): boolean {
  const reason = controller?.signal.reason;
  if (reason instanceof Error && reason.message !== SHUTDOWN_ABORT_MESSAGE) {
    return false;
  }
  return run.status === "running" || cancelledByShutdown(run);
}

/**
 * a failed load, save, push or marker write is logged and never thrown, so the
 * rest of shutdown still runs
 */
export async function interruptShutdownRuns(
  remaining: ReadonlyArray<
    & Pick<ActiveRun, "runId" | "kind" | "startedAt">
    & Partial<Pick<ActiveRun, "resourceId" | "controller">>
    & { readonly cancelledBeforeShutdown?: CancelledBeforeShutdown }
  >,
  deps: ShutdownInterruptDeps,
): Promise<ShutdownInterruptResult> {
  const interrupted: string[] = [];
  const cancelled: string[] = [];
  const workflowRuns = remaining.filter((r) =>
    r.kind === "workflow-run" || r.kind === "workflow-resume"
  );
  if (workflowRuns.length === 0) return { interrupted };
  const { repoContext, syncService } = deps;
  // the top-level and child fence waits share one budget, so shutdown waits
  // on fences once however many parents and levels there are
  const fenceDeadline = Date.now() + RUN_WRITE_FENCE_WAIT_MS;
  await deps.runWriteFence?.close(workflowRuns.map((r) => r.runId));
  const settleTrackerRow = (
    run: {
      readonly runId: string;
      readonly cancelledBeforeShutdown?: CancelledBeforeShutdown;
    },
    recordInterrupted = false,
  ) => {
    const { runId } = run;
    try {
      if (run.cancelledBeforeShutdown) {
        deps.runTracker?.complete(
          runId,
          "cancelled",
          run.cancelledBeforeShutdown.reason,
        );
        return;
      }
      deps.runTracker?.complete(runId, "interrupted", "server_shutdown");
      // a run that settled as cancelled before its record was interrupted
      if (recordInterrupted) {
        deps.runTracker?.interruptCancelled(runId, "server_shutdown");
      }
    } catch (err) {
      logger.warn("Failed to settle the tracker row of run {runId}: {error}", {
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const earliestCutoff = new Date(
    Math.min(...workflowRuns.map((r) => r.startedAt.getTime())) - 60_000,
  );
  let allRuns:
    | Awaited<ReturnType<typeof repoContext.workflowRunRepo.findGlobalByStatus>>
    | undefined;
  try {
    allRuns = await repoContext.workflowRunRepo.findGlobalByStatus(
      ["running", "cancelled", "suspended"],
      earliestCutoff,
    );
  } catch (err) {
    logger.warn("Failed to load workflow runs for interrupt: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
    // a cancelled run's record was not loaded, so it is still running: its row
    // is left for the boot reaper rather than read cancelled beside it
    for (const run of workflowRuns) {
      if (!run.cancelledBeforeShutdown) settleTrackerRow(run);
    }
    return await reported(
      { interrupted },
      workflowRuns.map((r) => r.runId),
      workflowRuns,
      deps,
      [],
      commitsThroughCommitLog(repoContext),
    );
  }
  const loaded = [...allRuns];
  // The scan filters on a record's first start, which a resume can predate by
  // far, so a top-level run it missed is read by id.
  for (const run of workflowRuns) {
    if (
      run.resourceId === undefined ||
      loaded.some((r) => r.run.id === run.runId)
    ) {
      continue;
    }
    try {
      const workflowId = createWorkflowId(run.resourceId);
      const found = await repoContext.workflowRunRepo.findById(
        workflowId,
        createWorkflowRunId(run.runId),
      );
      if (found && LEFT_BY_ABORT.has(found.status)) {
        loaded.push({ run: found, workflowId });
      }
    } catch (err) {
      logger.warn(
        "Failed to load workflow run {runId} for interrupt: {error}",
        {
          runId: run.runId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  let pushError: string | undefined;
  const notSaved: string[] = [];
  const childRunIds: string[] = [];
  const topLevelIds = new Set(workflowRuns.map((r) => r.runId));
  type LoadedRun = (typeof loaded)[number];
  const leftCutOff = (run: WorkflowRun): boolean =>
    cutOffByShutdown(run, undefined) ||
    suspendedOverCutOff(
      run,
      loaded.map((entry) => entry.run),
      (nested) => cutOffByShutdown(nested, undefined),
    );
  // A parent is saved waiting on its children before their fences close: a
  // failed parent save leaves them unfenced, and a failed child save leaves
  // the parent waiting on it rather than starting a second child.
  const linkCutOffChildren = (parent: WorkflowRun): LoadedRun[] => {
    const linked: LoadedRun[] = [];
    for (const candidate of loaded) {
      if (
        topLevelIds.has(candidate.run.id) ||
        !(candidate.run.status === "suspended" ||
          cutOffByShutdown(candidate.run, undefined))
      ) {
        continue;
      }
      if (
        parent.awaitsNestedRun(candidate.run) ||
        parent.awaitCutOffNestedRun(candidate.run)
      ) linked.push(candidate);
    }
    return linked;
  };
  const stillCutOff = async (
    linked: LoadedRun,
  ): Promise<LoadedRun | undefined> => {
    let current: WorkflowRun | null;
    try {
      current = await repoContext.workflowRunRepo.findById(
        linked.workflowId,
        createWorkflowRunId(linked.run.id),
      );
    } catch (err) {
      logger.warn(
        "Failed to read nested run {runId} again; interrupting the copy loaded before its fence closed: {error}",
        {
          runId: linked.run.id,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return linked;
    }
    // one that finished while its fence waited keeps its outcome, which the
    // parent's resume adopts
    if (
      current &&
      leftCutOff(current)
    ) {
      return { run: current, workflowId: linked.workflowId };
    }
    return undefined;
  };
  const interruptChildren = async (
    children: readonly LoadedRun[],
    depth: number,
  ): Promise<void> => {
    if (children.length === 0) return;
    await deps.runWriteFence?.close(
      children.map(({ run }) => run.id),
      Math.max(0, fenceDeadline - Date.now()),
    );
    for (const linked of children) {
      const child = await stillCutOff(linked);
      if (child === undefined) continue;
      const runId = child.run.id;
      childRunIds.push(runId);
      let grandchildren: LoadedRun[] = [];
      try {
        child.run.interrupt("server_shutdown");
        child.run.markContinuable(new Date());
        if (depth < MAX_WORKFLOW_NESTING_DEPTH) {
          grandchildren = linkCutOffChildren(child.run);
        }
        await repoContext.workflowRunRepo.save(child.workflowId, child.run);
        deps.runWriteFence?.takeOver(runId);
        interrupted.push(runId);
        settleTrackerRow({ runId }, true);
        deps.onInterrupted?.(runId);
      } catch (err) {
        logger.warn("Failed to interrupt nested run {runId}: {error}", {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
        notSaved.push(runId);
        settleTrackerRow({ runId });
        continue;
      }
      await interruptChildren(grandchildren, depth + 1);
    }
  };
  const pushTimeoutMs = deps.pushTimeoutMs ?? SHUTDOWN_PUSH_TIMEOUT_MS;
  const root = runInRootUnitOfWork(
    repoContext,
    {
      // The interrupted records are pushed under the shared gate, as a run's
      // post-run push is. One deadline bounds the gate wait and the push
      // together; a push that misses it is left to finish or fail on its own.
      flush: syncService
        ? async () => {
          if (interrupted.length === 0 && cancelled.length === 0) return;
          const controller = new AbortController();
          const deadline = new Promise<never>((_, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(controller.signal.reason),
            );
          });
          // Ref'd so a shutdown with nothing else pending still waits for
          // the deadline; cleared below as soon as the push settles.
          const timer = setTimeout(
            () =>
              controller.abort(
                new Error(`timed out after ${pushTimeoutMs}ms`),
              ),
            pushTimeoutMs,
          );
          const push = withSharedSyncGate(
            deps.syncGate,
            // A gate that frees only after the deadline gets no push: by then
            // shutdown has moved on to tearing down.
            async () => {
              if (controller.signal.aborted) return;
              await pushNamespaceCounted(
                syncService,
                deps.namespace,
                controller.signal,
              );
            },
          );
          // Handled here as well, so a push that outlives the deadline never
          // rejects unhandled.
          push.catch(() => {});
          try {
            await Promise.race([push, deadline]);
          } catch (err) {
            pushError = err instanceof Error ? err.message : String(err);
            logger.warn(
              "Failed to push interrupted workflow run(s) {runIds} to the datastore; their interrupted status was not saved there yet: {error}. The next serve in this checkout pushes them, and other instances settle them when they reconcile this one",
              { runIds: interrupted, error: pushError },
            );
          } finally {
            clearTimeout(timer);
          }
        }
        : undefined,
    },
    async () => {
      for (const run of workflowRuns) {
        try {
          const match = loaded.find((r) => r.run.id === run.runId);
          // the user cancelled it, so it is never interrupted: one its cleanup
          // finished stays as it is, one the cut-off left running is settled
          if (run.cancelledBeforeShutdown) {
            if (match?.run.status === "running") {
              cancelAndSettle(
                match.run,
                undefined,
                run.cancelledBeforeShutdown.reason,
              );
              await repoContext.workflowRunRepo.save(
                match.workflowId,
                match.run,
              );
              deps.runWriteFence?.takeOver(run.runId);
              cancelled.push(run.runId);
              settleTrackerRow(run);
              deps.onCancelled?.(run.runId);
            }
            continue;
          }
          if (
            match?.run.status === "suspended" && !leftCutOff(match.run)
          ) {
            continue;
          }
          if (match && LEFT_BY_ABORT.has(match.run.status)) {
            // judged before the interrupt overwrites the record's status
            const cutOff = match.run.status === "suspended" ||
              cutOffByShutdown(match.run, run.controller);
            match.run.interrupt("server_shutdown");
            if (cutOff) match.run.markContinuable(new Date());
            const children = cutOff ? linkCutOffChildren(match.run) : [];
            await repoContext.workflowRunRepo.save(
              match.workflowId,
              match.run,
            );
            // before the root commits, so an executor commit still under way is
            // withdrawn rather than landing over the interrupt
            deps.runWriteFence?.takeOver(run.runId);
            interrupted.push(run.runId);
            settleTrackerRow(run, true);
            deps.onInterrupted?.(run.runId);
            await interruptChildren(children, 1);
          }
        } catch (err) {
          logger.warn("Failed to interrupt run {runId}: {error}", {
            runId: run.runId,
            error: err instanceof Error ? err.message : String(err),
          });
          notSaved.push(run.runId);
          settleTrackerRow(run);
        }
      }
    },
  );
  const commitsLocally = commitsThroughCommitLog(repoContext);
  if (!commitsLocally) {
    await root;
  } else {
    // a v3 commit stores content in the bucket first, so a slow bucket holds
    // it: bounded like the push. One that misses is left to land or fail until
    // the datastore closes; the runs are recorded for the next start
    pushError = await commitWithin(root, pushTimeoutMs);
    if (pushError !== undefined) {
      logger.warn(
        "Failed to commit interrupted workflow run(s) {runIds} to the datastore: {error}. The next serve in this checkout commits them, and a leader instance settles the runs meanwhile",
        {
          runIds: [...workflowRuns.map((r) => r.runId), ...childRunIds],
          error: pushError,
        },
      );
    }
  }
  return await reported(
    {
      interrupted,
      ...(cancelled.length > 0 ? { cancelled } : {}),
      ...(pushError === undefined ? {} : { pushError }),
    },
    pushError === undefined ? notSaved : commitsLocally
      // Every aborted run: a commit that missed may not have saved them all.
      ? [...workflowRuns.map((r) => r.runId), ...childRunIds]
      : [...interrupted, ...cancelled, ...notSaved],
    workflowRuns,
    deps,
    loaded,
    commitsLocally,
  );
}

/**
 * a root that misses the bound is not awaited further; its later outcome is
 * only logged
 */
async function commitWithin(
  root: Promise<void>,
  timeoutMs: number,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const settled = root.then(
    () => undefined,
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (late) {
        logger
          .debug`The interrupt commit that missed its deadline failed: ${message}`;
      }
      return message;
    },
  );
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);
  });
  try {
    return await Promise.race([settled, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function reported(
  result: ShutdownInterruptResult,
  unpushed: readonly string[],
  aborted: ReadonlyArray<
    & Pick<ActiveRun, "runId">
    & Partial<Pick<ActiveRun, "resourceId">>
  >,
  deps: ShutdownInterruptDeps,
  loaded: ReadonlyArray<{ run: { id: string }; workflowId: string }> = [],
  commitsLocally = false,
): Promise<ShutdownInterruptResult> {
  if ((!deps.syncService && !commitsLocally) || unpushed.length === 0) {
    return result;
  }
  if (deps.unpushedMarkerPath !== undefined) {
    // The workflow id lets the next start read each record by id.
    const workflowIdOf = (runId: string) =>
      loaded.find((r) => r.run.id === runId)?.workflowId ??
        aborted.find((r) => r.runId === runId)?.resourceId;
    try {
      await recordUnpushedInterrupts(
        deps.unpushedMarkerPath,
        unpushed.map((runId) => {
          const workflowId = workflowIdOf(runId);
          return workflowId === undefined ? { runId } : { runId, workflowId };
        }),
      );
    } catch (err) {
      logger.warn(
        "Failed to record the unpushed interrupted workflow run(s) {runIds} for the next start: {error}",
        {
          runIds: unpushed,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  return { ...result, unpushed };
}

/**
 * with unpushed runs, their active-run records are written back (a run ended in
 * the abort grace deleted its own) so a peer can find and settle them, then a
 * stopped heartbeat replaces the heartbeat
 */
export async function stopHeartbeatAtShutdown(
  heartbeat: Pick<InstanceHeartbeatService, "stop">,
  options: {
    readonly store: ControlPlaneStore;
    readonly instanceId: string;
    readonly aborted: ReadonlyArray<
      & Pick<ActiveRun, "runId" | "kind" | "resourceName" | "startedAt">
      & Partial<Pick<ActiveRun, "resourceId">>
    >;
    readonly unpushed: readonly string[];
    readonly writeTimeoutMs?: number;
  },
): Promise<void> {
  const writeTimeoutMs = options.writeTimeoutMs ??
    STOPPED_HEARTBEAT_WRITE_TIMEOUT_MS;
  if (options.unpushed.length === 0) {
    await heartbeat.stop({ writeTimeoutMs });
    return;
  }
  const unpushed = new Set(options.unpushed);
  const kept = await keepActiveRunRecords(
    options.store,
    options.instanceId,
    options.aborted.filter((run) => unpushed.has(run.runId)),
    writeTimeoutMs,
  );
  if (!kept) {
    logger.warn(
      "The active-run records of the unpushed interrupted workflow run(s) {runIds} were not confirmed written in time; a peer may not find them",
      { runIds: options.unpushed },
    );
  }
  await heartbeat.stop({ leaveStoppedRecord: true, writeTimeoutMs });
}
