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
  CANCEL_SUSPENDED_NOT_SUSPENDED,
  type CancelTargetWorkflow,
  createWorkflowCancelSuspendedDeps,
  locateSuspendedRunToCancel,
  type RunOwnerVerdict,
  workflowCancelSuspended,
  type WorkflowCancelSuspendedDeps,
} from "../libswamp/workflows/cancel_suspended.ts";
import type { SwampError } from "../libswamp/errors.ts";
import {
  type ConnectionContext,
  handlerLibSwampContext,
  pushChangedToRemote,
} from "./handlers/shared.ts";
import type { ActiveRunRegistry } from "./active_run_registry.ts";
import { startSignalsHeldForEndedRun } from "./signal_start.ts";
import { withSyncGate } from "./sync_gate.ts";
import type { DetachedNestedRunData } from "../libswamp/workflows/nested_runs.ts";
import type { CascadedNestedRunData } from "../libswamp/workflows/nested_cascade.ts";
import { serveNestedCascade } from "./nested_run_cascade.ts";
import { InstanceHeartbeatService } from "./instance_heartbeat.ts";
import { YamlEvaluatedWorkflowRepository } from "../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { SWAMP_SUBDIRS } from "../infrastructure/persistence/paths.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import { localOwnerLiveness } from "../infrastructure/persistence/run_tracker_store.ts";
import { secondsUntilOwnerExpires } from "../domain/models/tracked_owner.ts";
import {
  judgeOwner,
  rowOwnerGone,
  runHasDeadOwner,
  settleDeadOwnerMethodRuns,
} from "../domain/workflows/orphaned_run_reaper.ts";
import type { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "workflow-cancel"]);

export interface SuspendedRunCancelRequest {
  runId: string;
  workflowIdOrName?: string;
  reason: string;
}

export type SuspendedRunCancelResult =
  | {
    status: "cancelled";
    runId: string;
    workflowName: string;
    detachedNestedRuns?: DetachedNestedRunData[];
    cancelledNestedRuns?: CascadedNestedRunData[];
    stopRequestedNestedRuns?: CascadedNestedRunData[];
  }
  | { status: "active" }
  | { status: "busy"; message: string }
  | { status: "not_found"; message: string }
  | { status: "not_suspended"; message: string };

export const SUSPENDED_RUN_BUSY_MESSAGE =
  "Another operation on this run is in progress; try again";

function suspendedRunNotFound(runId: string): SuspendedRunCancelResult {
  return {
    status: "not_found",
    message: `No cancellable run with id ${runId}`,
  };
}

/**
 * judged on this host's tracker row alone, by pid in this pid namespace and by
 * heartbeat in another; with no such row, gone only when the control plane has
 * no heartbeat for that instance but has this one's
 */
export function ownerGoneDecider(
  ctx:
    & Pick<ConnectionContext, "activeRunRegistry" | "runTracker" | "instanceId">
    & { controlPlaneStore?: Pick<ControlPlaneStore, "get"> },
  onDeadPid?: (pid: number) => void,
): (run: WorkflowRun) => Promise<RunOwnerVerdict> {
  return async (run) => {
    if (ctx.activeRunRegistry?.get(run.id)) {
      return { gone: false, why: OWNER_IS_THIS_INSTANCE };
    }
    const liveness = localOwnerLiveness(ctx.instanceId);
    const tracked = ctx.runTracker?.findById(run.id);
    // A row another host wrote says nothing here: its pid is not ours to
    // check. The run is then judged like one with no row.
    const placement = tracked?.placementFrom(liveness);
    if (ctx.runTracker && tracked && placement === "other_namespace") {
      if (runHasDeadOwner(run, ctx.runTracker, liveness)) {
        onDeadPid?.(tracked.pid);
        return { gone: true };
      }
      return {
        gone: false,
        why: judgeOwner(tracked, liveness) === "gone"
          ? OWNER_ROW_UNCLEAR
          : ownerInOtherContainer(secondsUntilOwnerExpires(tracked)),
      };
    }
    if (ctx.runTracker && tracked && placement === "here") {
      // this process drives the run but no registry holds it by this id (a
      // nested run, or one not yet recorded). A row a previous process left
      // under a reused pid is judged gone, not this one.
      const ownerGone = rowOwnerGone(tracked, liveness);
      if (tracked.pid === Deno.pid && !ownerGone) {
        return { gone: false, why: OWNER_IS_THIS_PROCESS };
      }
      if (!runHasDeadOwner(run, ctx.runTracker, liveness)) {
        return {
          gone: false,
          why: ownerGone ? OWNER_ROW_UNCLEAR : OWNER_PROCESS_ALIVE,
        };
      }
      onDeadPid?.(tracked.pid);
      return { gone: true };
    }
    if (
      ctx.controlPlaneStore && ctx.instanceId && run.instanceId &&
      run.instanceId !== ctx.instanceId
    ) {
      // a missing heartbeat means something only where heartbeats are written;
      // without a control-plane datastore serve writes none, so this instance's
      // own heartbeat is the evidence they are recorded
      const [own, theirs] = await Promise.all([
        ctx.controlPlaneStore.get(`heartbeats/${ctx.instanceId}`),
        ctx.controlPlaneStore.get(`heartbeats/${run.instanceId}`),
      ]);
      if (own === null) return { gone: false, why: OWNER_UNKNOWN };
      // a stopped record is what an instance leaves when it stopped without
      // pushing its interrupted runs: it is gone
      const theirRecord = theirs === null
        ? null
        : InstanceHeartbeatService.parseRecord(theirs);
      return theirs === null ||
          (theirRecord !== null &&
            InstanceHeartbeatService.isStopped(theirRecord))
        ? { gone: true }
        : { gone: false, why: OWNER_INSTANCE_ALIVE };
    }
    return { gone: false, why: OWNER_UNKNOWN };
  };
}

// Why a running run was not cancelled, as the caller allowed to cancel it
// reads it. None names a pid, host or instance id: the reply crosses to a
// client that holds `run` on the workflow, not admin on the server.
const OWNER_IS_THIS_INSTANCE =
  "this serve instance is running it. Cancel it again";
const OWNER_IS_THIS_PROCESS =
  "this serve instance is running it, but not as a run it can cancel by this id. Cancel the run that started it, or cancel this one again once it has started";
const OWNER_PROCESS_ALIVE =
  "the process running it on the serve host is still alive. Stop that process, then cancel the run again";
const ownerInOtherContainer = (seconds: number) =>
  `the process running it is in another container on the serve host and reported recently. Cancel the run there or, if that container has stopped, cancel it here again in ${seconds}s`;
const OWNER_INSTANCE_ALIVE =
  "the serve instance running it still reports a heartbeat. Cancel the run through that instance, or again here once that instance has stopped and its heartbeat has expired";
const OWNER_ROW_UNCLEAR =
  "the run tracker on the serve host does not show the process that ran it as its unfinished owner, so swamp cannot tell that nothing is running it";
const OWNER_UNKNOWN =
  "the serve host has no run tracker record of the process running it, and no instance heartbeats to tell whether the serve instance that started it is alive, so swamp cannot tell that nothing is running it";

/**
 * authorize runs holding neither the sync gate nor the run id's reservation, so
 * a refused caller gets not found without blocking others; then both cover
 * read, save and push so it never interleaves with a resume
 */
export async function cancelSuspendedRunAndPush(
  ctx: ConnectionContext,
  request: SuspendedRunCancelRequest,
  authorize: (workflow: CancelTargetWorkflow) => Promise<boolean> | boolean,
): Promise<SuspendedRunCancelResult> {
  const notFound = suspendedRunNotFound(request.runId);
  const registry = ctx.activeRunRegistry;
  // Without a registry nothing can serialize the cancel against a resume.
  if (!registry) return notFound;

  let deadOwnerPid: number | undefined;
  const deps = createWorkflowCancelSuspendedDeps(
    ctx.repoContext.workflowRepo,
    ctx.repoContext.workflowRunRepo,
    authorize,
    // Read only when the run has a snapshot, from the datastore-resolved
    // path the run wrote it to.
    (runId) =>
      new YamlEvaluatedWorkflowRepository(
        ctx.repoDir,
        ctx.datastoreResolver.resolvePath(SWAMP_SUBDIRS.workflowsEvaluated),
      ).findByRunId(runId),
    ctx.runTracker,
    ownerGoneDecider(ctx, (pid) => {
      deadOwnerPid = pid;
    }),
  );
  const located = await locateSuspendedRunToCancel(deps, {
    runId: request.runId,
    workflowIdOrName: request.workflowIdOrName,
  });
  if (!located) {
    // A resume may have registered the run since the caller looked; the
    // caller authorizes a registered run against its registry entry.
    return registry.get(request.runId) ? { status: "active" } : notFound;
  }
  const result = await withSyncGate(
    ctx.syncGate,
    () =>
      cancelLocatedRunAndPush(
        ctx,
        registry,
        deps,
        request,
        located.workflowId,
        () => deadOwnerPid,
      ),
  );
  if (result.status === "cancelled") {
    // the reply does not wait for it, and it never throws
    void startSignalsHeldForEndedRun(ctx, {
      workflowId: located.workflowId,
      runId: result.runId,
    });
  }
  return result;
}

async function cancelLocatedRunAndPush(
  ctx: ConnectionContext,
  registry: ActiveRunRegistry,
  deps: WorkflowCancelSuspendedDeps,
  request: SuspendedRunCancelRequest,
  workflowId: string,
  deadOwnerPid: () => number | undefined,
): Promise<SuspendedRunCancelResult> {
  return await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      const release = registry.reserve(request.runId);
      if (!release) {
        return registry.get(request.runId)
          ? { status: "active" }
          : { status: "busy", message: SUSPENDED_RUN_BUSY_MESSAGE };
      }
      try {
        let failure: SwampError | undefined;
        let result: SuspendedRunCancelResult | undefined;
        // the suspended nested runs the run waited on are cancelled in this
        // unit of work, so one push carries them
        const cascading: WorkflowCancelSuspendedDeps = {
          ...deps,
          cascade: serveNestedCascade(ctx, registry, request.reason),
        };
        for await (
          const event of workflowCancelSuspended(
            handlerLibSwampContext(ctx),
            cascading,
            {
              runId: request.runId,
              workflowId,
              reason: request.reason,
            },
          )
        ) {
          if (event.kind === "completed") {
            result = {
              status: "cancelled",
              runId: event.data.runId,
              workflowName: event.data.workflowName,
              ...(event.data.detachedNestedRuns
                ? { detachedNestedRuns: event.data.detachedNestedRuns }
                : {}),
              ...(event.data.cancelledNestedRuns
                ? { cancelledNestedRuns: event.data.cancelledNestedRuns }
                : {}),
              ...(event.data.stopRequestedNestedRuns
                ? {
                  stopRequestedNestedRuns: event.data.stopRequestedNestedRuns,
                }
                : {}),
            };
          } else if (event.kind === "error") {
            failure = event.error;
          }
        }
        if (result) {
          await settleMethodRunsOf(ctx, deadOwnerPid());
          return result;
        }
        if (failure?.code === CANCEL_SUSPENDED_NOT_SUSPENDED) {
          return { status: "not_suspended", message: failure.message };
        }
        return suspendedRunNotFound(request.runId);
      } finally {
        release();
      }
    },
  );
}

/**
 * settles method runs the dead owner left running so they do not outlive the
 * cancel; best effort, an unsettled one is left for the run doctor fix
 */
async function settleMethodRunsOf(
  ctx: ConnectionContext,
  pid: number | undefined,
): Promise<void> {
  if (pid === undefined || !ctx.runTracker) return;
  try {
    await settleDeadOwnerMethodRuns(
      ctx.repoContext.outputRepo,
      ctx.runTracker,
      localOwnerLiveness(ctx.instanceId),
      pid,
    );
  } catch (error) {
    logger.warn(
      "Could not settle the method runs of dead process {pid}: {error}",
      { pid, error: error instanceof Error ? error.message : String(error) },
    );
  }
}

export const RUN_CANCEL_GRACE_MS = 5_000;

/**
 * a run that left may have saved itself suspended rather than cancelled, e.g. a
 * resume that reached another approval gate just before the abort; the caller
 * then cancels the persisted run
 */
export async function awaitAbortedRun(
  registry: ActiveRunRegistry,
  runId: string,
  graceMs: number = RUN_CANCEL_GRACE_MS,
): Promise<boolean> {
  const run = registry.get(runId);
  if (!run) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run.completion,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  return registry.get(runId) === undefined;
}
