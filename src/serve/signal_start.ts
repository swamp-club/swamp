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

import type { Principal } from "../domain/access/principal.ts";
import { principalToString } from "../domain/access/principal.ts";
import { SIGNAL_TRIGGER_PRINCIPAL } from "../domain/access/service_principal.ts";
import {
  TRIGGER_CHAIN_TAG,
  TRIGGER_DEPTH_TAG,
} from "../domain/models/lifecycle_trigger_firing.ts";
import type { OrchestratorOwner } from "../domain/models/worker/orchestrator_owner.ts";
import {
  cancelledByShutdown,
  isInterruption,
} from "../domain/workflows/run_interruption.ts";
import { isEndedRunStatus } from "../domain/workflows/signal_wait_cleanup.ts";
import {
  scopedWaitKey,
  scopedWaitKeyPath,
} from "../domain/workflows/wait_scope.ts";
import { withoutVaultAccess } from "../domain/vaults/run_vault_access.ts";
import { runDetached } from "../infrastructure/tracing/mod.ts";
import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  currentSignalStart,
  endSignalStart,
  signalItemOf,
  type SignalStart,
} from "../domain/workflows/signal_start_claim.ts";
import type { SignalStartPayload } from "../domain/workflows/signal_start_payload.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../domain/workflows/workflow_id.ts";
import {
  dropStartPayload,
  releaseSignalStart,
  releaseUnrecordedStart,
  restartLostStart,
  type SignalRunStart,
  type SignalRunStarter,
  type SignalRunStartResult,
  type SignalTriggerStartDeps,
  startHeldSignals,
} from "../libswamp/workflows/signal_trigger_start.ts";
import { RegistryCapacityError } from "./active_run_registry.ts";
import { HELD_SIGNAL_SWEEP_INTERVAL_MS } from "./continuation_sweep_service.ts";
import { deleteActiveRun, writeActiveRun } from "./active_run_tracker.ts";
import { executeWorkflowWithLocks } from "./deps.ts";
import type { CompletedRunSlot } from "./handlers/run_data_attributes.ts";
import {
  confirmRunReplicated,
  type ConnectionContext,
  emitSystemAuditEvent,
  runFailureForClient,
} from "./handlers/shared.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";
import {
  runVaultScopeContext,
  serviceRunVaultScope,
} from "./run_vault_access_policy.ts";
import { isWireEvent, serializeEvent } from "./serializer.ts";
import { authorizeServiceWorkflowRun } from "./trigger_authorizer.ts";
import { refusalIsRetried } from "../domain/workflows/auto_continuation.ts";
import type { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { emitTriggerDenial } from "./trigger_audit.ts";

const logger = getSwampLogger(["serve", "signal-start"]);

const BUFFER_CAPACITY = 10_000;

/**
 * runs a signal may start at once, so a sender inventing scope values cannot
 * fill the server's run cap
 */
export const DEFAULT_MAX_CONCURRENT_SIGNAL_RUNS = 20;

const signalRunsInFlight = processRuntimeSlot(() => new Set<string>());

/**
 * launches here that ended with no run recorded and whose item could not be
 * released, so the sweep need not wait out the grace period to release it
 */
const failedLaunches = processRuntimeSlot(() => new Set<string>());

/** a run started again keeps its id, so the generation tells its launches apart */
function launchOf(start: SignalStart): string {
  return `${start.runId}/${start.generation}`;
}

export interface SignalStartSender {
  readonly principal: Principal | null | undefined;
  readonly sourceIp: string;
}

/**
 * the run is attributed to the sender and decided as the signal-trigger
 * service, as a webhook's run is decided as the webhook service: the sender
 * needs only signal, and an operator denies the service run to stop it
 */
export function createSignalRunStarter(
  ctx: ConnectionContext,
  sender: SignalStartSender,
): SignalRunStarter {
  const starter: SignalRunStarter = (request) =>
    Promise.resolve(startSignalRun(ctx, sender, request, starter));
  return starter;
}

export function signalTriggerStartDeps(
  ctx: ConnectionContext,
  startRun: SignalRunStarter,
): SignalTriggerStartDeps | undefined {
  const waits = ctx.repoContext.signalWaits;
  if (!waits?.supported) return undefined;
  return {
    store: waits.store,
    // a failed read is thrown: null would drop the stored signal for good
    findWorkflowById: (workflowId) =>
      ctx.repoContext.workflowRepo.findById(createWorkflowId(workflowId)),
    startRun,
    onDropped: heldSignalDropAudit(ctx),
    ...(ctx.signalStartOwner ? { owner: ctx.signalStartOwner } : {}),
    isSettled: async (start) =>
      await recordOf(ctx, start) !== null ||
      await wasCancelled(ctx, start.runId),
    onRestarted: (start) =>
      emitSystemAuditEvent(
        ctx,
        "workflow.signal.start_restarted",
        `${lostRunDetail(start)} restarts=${start.restarts ?? 1}`,
      ),
    onStartDropped: (start, why) =>
      emitSystemAuditEvent(
        ctx,
        "workflow.signal.start_dropped",
        `${lostRunDetail(start)} reason=${why}`,
      ),
  };
}

function lostRunDetail(start: SignalStart): string {
  return `workflow=${start.workflowName} key=${start.key} run=${start.runId} receipt=${start.receiptId} sender=${start.submittedBy}`;
}

export function heldSignalDropAudit(
  ctx: ConnectionContext,
): NonNullable<SignalTriggerStartDeps["onDropped"]> {
  return (hold, workflowName, why) =>
    emitSystemAuditEvent(
      ctx,
      "workflow.signal.hold_dropped",
      `workflow=${workflowName} key=${hold.key} receipt=${hold.receiptId} sender=${hold.submittedBy} reason=${why}`,
    );
}

/** returns once the run is launched; the run itself goes on detached */
function startSignalRun(
  ctx: ConnectionContext,
  sender: SignalStartSender,
  request: SignalRunStart,
  self: SignalRunStarter,
): SignalRunStartResult {
  const { workflow, start, inputs, chain } = request;
  const authorization = authorizeServiceWorkflowRun(
    {
      authMode: ctx.authConfig.mode,
      policySnapshotLoader: ctx.policySnapshotLoader,
    },
    SIGNAL_TRIGGER_PRINCIPAL,
    workflow,
  );
  if (!authorization.allowed) {
    emitTriggerDenial(
      ctx,
      SIGNAL_TRIGGER_PRINCIPAL,
      authorization,
      sender.sourceIp,
      { run: start.runId, key: start.key },
    );
    return {
      kind: "refused",
      message: `this server's grants do not let ${
        principalToString(SIGNAL_TRIGGER_PRINCIPAL)
      } run that workflow.`,
      denied: true,
    };
  }
  const inFlight = signalRunsInFlight();
  const limit = ctx.maxConcurrentSignalRuns ??
    DEFAULT_MAX_CONCURRENT_SIGNAL_RUNS;
  if (inFlight.size >= limit) {
    return {
      kind: "refused",
      message:
        `${limit} runs started by signals are already in progress on this server.`,
    };
  }
  // a run started from a hold, or started again, is its sender's, whoever's
  // request or sweep started it
  const fromStored = start.fromHold !== undefined ||
    start.restarts !== undefined;
  const principalId = !fromStored && sender.principal
    ? principalToString(sender.principal)
    : null;
  const initiatedBy = fromStored ? start.submittedBy : principalId ?? "ghost";
  const buffer = new RunEventBuffer(BUFFER_CAPACITY, {
    holdOutcome: ctx.holdRepliesUntilCommitted === true,
  });
  const controller = new AbortController();
  const runId = start.runId;
  const startedAt = new Date();
  const completedRun: CompletedRunSlot = {};
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  const registry = ctx.activeRunRegistry;
  try {
    registry?.register({
      runId,
      kind: "workflow-run",
      resourceName: workflow.name,
      resourceId: workflow.id,
      buffer,
      controller,
      startedAt,
      completion,
      principalId,
      completedRun,
    });
  } catch (error) {
    resolveCompletion();
    if (error instanceof RegistryCapacityError) {
      return {
        kind: "refused",
        message: error.code === "draining"
          ? "this server is shutting down."
          : "too many runs are in progress on this server.",
      };
    }
    return { kind: "refused", message: "the run could not be registered." };
  }
  inFlight.add(runId);

  let recorded: Promise<void> | undefined;
  const launch = async (): Promise<void> => {
    try {
      await executeWorkflowWithLocks(
        ctx.repoDir,
        ctx.repoContext,
        ctx.datastoreConfig,
        {
          // by the id and name the signal was authorized for, never a name
          // looked up again
          workflowIdOrName: workflow.id,
          signalItem: signalItemOf(start),
          byId: true,
          expectedName: start.workflowName,
          runId,
          noSupersede: true,
          initiatedBy,
          instanceId: ctx.instanceId,
          handover: ctx.handover?.forRun(() => buffer.highSeq),
          ...(chain
            ? {
              runtimeTags: {
                [TRIGGER_DEPTH_TAG]: String(chain.depth),
                [TRIGGER_CHAIN_TAG]: chain.id,
              },
            }
            : {}),
        },
        controller.signal,
        (event) => {
          if (event.kind === "parked") buffer.park();
          if (event.kind === "started" && event.parentRunId !== undefined) {
            registry?.addNestedRun(runId, event.runId);
          }
          if (event.kind === "started" && event.parentRunId === undefined) {
            // from its record on, a run is continued, never started again
            recorded ??= dropPayloadOf(ctx, start);
          }
          if (!isWireEvent(event)) return;
          buffer.push(
            serializeEvent(event as { kind: string; [key: string]: unknown }),
          );
        },
        ctx.syncService,
        ctx.runTracker,
        {
          syncGate: ctx.syncGate,
          triggerSource: "signal",
          initiatedBy,
          vaultAccess: serviceRunVaultScope(
            runVaultScopeContext(ctx),
            SIGNAL_TRIGGER_PRINCIPAL,
          ),
          defaultVault: ctx.defaultVault,
          runWriteFence: ctx.runWriteFence,
          signalInputs: inputs,
          onCompletedRun: (run) => {
            completedRun.run = run;
          },
        },
      );
      const unconfirmed = await confirmRunReplicated(
        ctx,
        "workflow_execution_failed",
      );
      buffer.finish(
        unconfirmed === undefined
          ? { kind: "done" }
          : { kind: "error", ...unconfirmed },
      );
    } catch (error) {
      buffer.finish({
        kind: "error",
        ...runFailureForClient(error, "workflow_execution_failed"),
      });
    } finally {
      await recorded;
      registry?.deregister(runId);
      inFlight.delete(runId);
      if (ctx.controlPlaneStore && ctx.instanceId) {
        deleteActiveRun(ctx.controlPlaneStore, ctx.instanceId, runId);
      }
      resolveCompletion();
    }
    try {
      const deps = signalTriggerStartDeps(ctx, self);
      if (deps) {
        await releaseAfterLaunch(ctx, deps, start, {
          started: recorded !== undefined,
          cancelled: controller.signal.aborted &&
            !isInterruption(controller.signal),
        });
      }
    } catch (error) {
      logger.warn(
        "Could not release the item of run {runId}, which a signal started: {error}. The sweep releases it.",
        {
          runId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  };
  runDetached(() => withoutVaultAccess(launch)).catch((error) => {
    logger.warn(
      "Run {runId} started by a signal ended with an error: {error}",
      {
        runId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  });
  if (ctx.controlPlaneStore && ctx.instanceId) {
    writeActiveRun(ctx.controlPlaneStore, ctx.instanceId, runId, {
      resourceName: workflow.name,
      resourceId: workflow.id,
      runKind: "workflow-run",
      startedAt: startedAt.toISOString(),
    });
  }
  return { kind: "started" };
}

async function dropPayloadOf(
  ctx: ConnectionContext,
  start: SignalStart,
): Promise<void> {
  const waits = ctx.repoContext.signalWaits;
  // none is kept for a start that names no owner
  if (waits?.supported && start.owner !== undefined) {
    await dropStartPayload(waits.store, start);
  }
}

/**
 * a run whose record is still missing this long after its item was claimed
 * never started, or its record was lost; either way it no longer holds the
 * item. A run its shutdown cancelled and never saved interrupted waits as long
 */
export const SIGNAL_START_ABSENT_GRACE_MS = 60 * 60 * 1000;

export interface SignalStartSweepOptions {
  startRun?: SignalRunStarter;
  /**
   * whether the serve that claimed an item still runs, true when that cannot be
   * told; without it every start with no run record keeps its item for the
   * grace period
   */
  ownerAlive?: (owner: OrchestratorOwner) => Promise<boolean>;
}

export interface SignalStartSweep {
  readonly acted: number;
  /** an owner may turn out gone, or a lost run may start, before long */
  readonly lookAgainSoon: boolean;
}

/**
 * releases items whose run ended where no hook saw it, starts again the runs a
 * gone serve lost, and starts the next run for a hold an ended run never took;
 * never throws, a failed sweep is retried
 */
export async function sweepSignalStarts(
  ctx: ConnectionContext,
  now: Date = new Date(),
  options: SignalStartSweepOptions = {},
): Promise<SignalStartSweep> {
  const idle = { acted: 0, lookAgainSoon: false };
  const waits = ctx.repoContext.signalWaits;
  if (!waits?.supported) return idle;
  const startRun = options.startRun ?? createSignalRunStarter(ctx, {
    principal: undefined,
    sourceIp: "serve",
  });
  const deps = signalTriggerStartDeps(ctx, startRun);
  if (!deps) return idle;
  // elsewhere a missing record may be a peer's this host never received, so it
  // does not show that the run never started
  const ownerAlive = waits.localRunAbsenceIsAuthoritative === true
    ? options.ownerAlive
    : undefined;
  let acted = 0;
  let lookAgainSoon = false;
  const restart = async (lost: SignalStartPayload): Promise<void> => {
    const outcome = await restartLostStart(deps, lost);
    if (outcome === "restarted" || outcome === "dropped") acted++;
    if (outcome === "left") lookAgainSoon = true;
  };
  try {
    // before the holds, which came after the signals these runs were lost for
    for (const at of await waits.store.listSignalStartPayloads()) {
      try {
        const kept = await waits.store.findSignalStartPayload(at);
        if (kept.kind !== "found") continue;
        if (kept.record.lost) await restart(kept.record);
        else if (await payloadIsSpent(ctx, kept.record.start)) {
          await waits.store.removeSignalStartPayload(at);
        }
      } catch (error) {
        warnUnswept(at.runId, error);
      }
    }
    const held = new Set<string>();
    for (const address of await waits.store.listPendingAddresses()) {
      held.add(scopedWaitKeyPath(address));
    }
    for (
      const head of await waits.store.listSignalStartHeads(undefined, held)
    ) {
      try {
        if (head.kind === "end") {
          if (held.has(scopedWaitKeyPath(scopedWaitKey(head)))) {
            acted += await startHeldSignals(deps, head);
          }
          continue;
        }
        const holds = await runNoLongerHolds(ctx, head, now, ownerAlive);
        if (holds === "undecided") lookAgainSoon = true;
        if (holds === "holds" || holds === "undecided") continue;
        if (holds === "lost") {
          const freed = await releaseLostStart(ctx, deps, head, now, {
            launchFailed: failedLaunches().has(launchOf(head)),
          });
          if (freed === "unreadable") continue;
          acted++;
          if (freed === "kept") {
            const lost = await waits.store.findSignalStartPayload(head);
            if (lost.kind === "found" && lost.record.lost) {
              await restart(lost.record);
            }
          }
          acted += await startHeldSignals(deps, head);
          continue;
        }
        if (await endSignalStart(waits.store, head, now) === "ended") {
          if (holds !== "ended") reportReleased(ctx, holds);
          await dropStartPayload(waits.store, head);
          acted++;
          acted += await startHeldSignals(deps, head);
        }
      } catch (error) {
        warnUnswept(head.runId, error);
      }
    }
  } catch (error) {
    logger.warn("Could not sweep signal starts: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { acted, lookAgainSoon };
}

function warnUnswept(runId: string, error: unknown): void {
  logger.warn(
    "Could not sweep the signal start of run {runId}: {error}",
    { runId, error: error instanceof Error ? error.message : String(error) },
  );
}

/** the run was recorded, or an older serve released its item and lost it */
async function payloadIsSpent(
  ctx: ConnectionContext,
  start: SignalStart,
): Promise<boolean> {
  const waits = ctx.repoContext.signalWaits;
  if (!waits?.supported) return false;
  const current = await currentSignalStart(waits.store, start);
  if (current.kind === "unreadable") return false;
  if (current.kind === "free" || current.start.runId !== start.runId) {
    // read again: a sweep on another serve marks it lost before it releases
    // the item
    const kept = await waits.store.findSignalStartPayload(start);
    return !(kept.kind === "found" && kept.record.lost);
  }
  return await recordOf(ctx, start) !== null;
}

/** a user's cancel is recorded apart from the run, so it can outlive serve */
async function wasCancelled(
  ctx: ConnectionContext,
  runId: string,
): Promise<boolean> {
  const claims = ctx.repoContext.continuationClaims;
  return await claims?.store.findCancel(runId) !== undefined;
}

/**
 * runs on the first call and then at most every intervalMs, as the held-signal
 * sweep does: the run-end hook releases items, so this is only the fallback;
 * sooner, after recheckMs, while a gone owner may only look alive
 */
export function signalStartSweeper(
  intervalMs: number = HELD_SIGNAL_SWEEP_INTERVAL_MS,
  options: SignalStartSweepOptions & { recheckMs?: number } = {},
): (ctx: ConnectionContext, now?: Date) => Promise<number> {
  const recheckMs = Math.min(options.recheckMs ?? intervalMs, intervalMs);
  let last: number | undefined;
  let wait = intervalMs;
  return async (ctx, now = new Date()) => {
    const since = last === undefined ? wait : now.getTime() - last;
    if (since >= 0 && since < wait) return 0;
    last = now.getTime();
    const swept = await sweepSignalStarts(ctx, now, options);
    wait = swept.lookAgainSoon ? recheckMs : intervalMs;
    return swept.acted;
  };
}

function recordOf(
  ctx: ConnectionContext,
  start: SignalStart,
): Promise<WorkflowRun | null> {
  return ctx.repoContext.workflowRunRepo.findById(
    createWorkflowId(start.workflowId),
    createWorkflowRunId(start.runId),
  );
}

/** a record that cannot be read is not claimed to exist */
export async function signalRunRecorded(
  ctx: ConnectionContext,
  run: { readonly workflowId: string; readonly runId: string },
): Promise<boolean> {
  try {
    return await ctx.repoContext.workflowRunRepo.findById(
      createWorkflowId(run.workflowId),
      createWorkflowRunId(run.runId),
    ) !== null;
  } catch {
    return false;
  }
}

/**
 * read from the run record, since a run that suspends or parks returns here
 * too and keeps its item. A missing record means no run only if none was
 * reported started: one that ran must never be started again
 */
async function releaseAfterLaunch(
  ctx: ConnectionContext,
  deps: SignalTriggerStartDeps,
  start: SignalStart,
  launch: { started: boolean; cancelled: boolean },
): Promise<void> {
  let run: WorkflowRun | null;
  try {
    run = await recordOf(ctx, start);
  } catch {
    // kept for the sweep, which reads it again
    if (!launch.started) failedLaunches().add(launchOf(start));
    return;
  }
  if (run === null && !launch.started) {
    await releaseFailedLaunch(ctx, deps, start, launch.cancelled);
    return;
  }
  if (
    run !== null && (!isEndedRunStatus(run.status) || cancelledByShutdown(run))
  ) return;
  if (!launch.started) await dropPayloadOf(ctx, start);
  await releaseSignalStart(deps, start);
}

/**
 * a kept run is left to the sweep, which starts it before the item's held
 * signals and gives a passing fault time to clear
 */
async function releaseFailedLaunch(
  ctx: ConnectionContext,
  deps: SignalTriggerStartDeps,
  start: SignalStart,
  cancelled: boolean,
): Promise<void> {
  let freed: Awaited<ReturnType<typeof releaseLostStart>> = "unreadable";
  try {
    freed = await releaseLostStart(ctx, deps, start, new Date(), {
      launchFailed: true,
      cancelled,
    });
  } finally {
    if (freed === "unreadable") failedLaunches().add(launchOf(start));
  }
  // a hold that failed may not have lapsed yet, and would start again at once
  if (freed === "freed" && start.fromHold === undefined) {
    await startHeldSignals(deps, start);
  }
}

/** lost when its serve is gone, or when its launch here failed */
async function releaseLostStart(
  ctx: ConnectionContext,
  deps: SignalTriggerStartDeps,
  start: SignalStart,
  now: Date,
  launch: { launchFailed: boolean; cancelled?: boolean },
): Promise<"kept" | "freed" | "unreadable"> {
  const stopped = launch.cancelled === true ||
    await wasCancelled(ctx, start.runId);
  const freed = await releaseUnrecordedStart(deps.store, start, now, {
    restart: !stopped,
  });
  if (freed === "unreadable") return freed;
  failedLaunches().delete(launchOf(start));
  if (launch.launchFailed) {
    reportLaunchFailed(ctx, start);
    if (freed === "freed" && !stopped) {
      deps.onStartDropped?.(start, "payload_not_kept");
    }
  } else {
    reportOwnerGone(ctx, start);
  }
  return freed;
}

/**
 * a stopped run is returned so its release is reported once it is made; lost
 * when its launch here failed or its serve is gone and never recorded it,
 * undecided while that serve may only look alive
 */
async function runNoLongerHolds(
  ctx: ConnectionContext,
  start: SignalStart,
  now: Date,
  ownerAlive: SignalStartSweepOptions["ownerAlive"],
): Promise<"holds" | "undecided" | "ended" | "lost" | WorkflowRun> {
  if (signalRunsInFlight().has(start.runId)) return "holds";
  if (ctx.activeRunRegistry?.get(start.runId) !== undefined) return "holds";
  let run = await recordOf(ctx, start);
  if (run === null && failedLaunches().has(launchOf(start))) return "lost";
  const judged = run === null ? start.owner : undefined;
  let gone = false;
  if (judged !== undefined && ownerAlive !== undefined) {
    gone = !await ownerAlive(judged);
    // read again: it may have recorded the run just before it ended
    if (gone) run = await recordOf(ctx, start);
  }
  if (run && stoppedForAnOperator(run)) return run;
  if (run && !cancelledByShutdown(run)) {
    return isEndedRunStatus(run.status) ? "ended" : "holds";
  }
  if (run === null && gone) return "lost";
  const since = run?.completedAt ?? new Date(start.recordedAt);
  if (
    now.getTime() - since.getTime() >
      SIGNAL_START_ABSENT_GRACE_MS
  ) return "ended";
  return run === null && judged !== undefined && ownerAlive !== undefined &&
      judged.instanceId !== ctx.instanceId
    ? "undecided"
    : "holds";
}

function reportOwnerGone(ctx: ConnectionContext, start: SignalStart): void {
  logger.warn(
    "Run {runId} of workflow {workflow}, which a signal started, was never recorded and the server that started it is gone, so it no longer holds its item",
    { runId: start.runId, workflow: start.workflowName },
  );
  emitSystemAuditEvent(
    ctx,
    "workflow.signal.start_released",
    `workflow=${start.workflowName} run=${start.runId} reason=owner_gone`,
  );
}

function reportLaunchFailed(ctx: ConnectionContext, start: SignalStart): void {
  logger.warn(
    "Run {runId} of workflow {workflow}, which a signal started, failed before it was recorded, so it no longer holds its item",
    { runId: start.runId, workflow: start.workflowName },
  );
  emitSystemAuditEvent(
    ctx,
    "workflow.signal.start_released",
    `workflow=${start.workflowName} run=${start.runId} reason=launch_failed`,
  );
}

function reportReleased(ctx: ConnectionContext, run: WorkflowRun): void {
  logger.warn(
    "Run {runId} of workflow {workflow}, which a signal started, was interrupted and serve will not continue it, so it no longer holds its item: the item's next signal starts a new run. Recovering and resuming it runs it beside that one.",
    { runId: run.id, workflow: run.workflowName },
  );
  emitSystemAuditEvent(
    ctx,
    "workflow.signal.start_released",
    `workflow=${run.workflowName} run=${run.id} reason=${run.autoContinuation?.refused?.reason}`,
  );
}

/**
 * interrupted, and serve refused this interruption for a cause only an
 * operator lifts; it would hold its item until then
 */
function stoppedForAnOperator(run: WorkflowRun): boolean {
  const refused = run.autoContinuation?.refused;
  return run.status === "interrupted" && refused !== undefined &&
    refused.interruptedAt === run.continuableSince?.toISOString() &&
    !refusalIsRetried(refused.reason);
}
