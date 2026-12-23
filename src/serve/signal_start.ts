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
import { cancelledByShutdown } from "../domain/workflows/run_interruption.ts";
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
  endSignalStart,
  signalItemOf,
  type SignalStart,
} from "../domain/workflows/signal_start_claim.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../domain/workflows/workflow_id.ts";
import {
  releaseSignalStart,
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
    findWorkflowById: async (workflowId) => {
      try {
        return await ctx.repoContext.workflowRepo.findById(
          workflowId as Parameters<
            typeof ctx.repoContext.workflowRepo.findById
          >[0],
        );
      } catch {
        return null;
      }
    },
    startRun,
    onDropped: heldSignalDropAudit(ctx),
  };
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
  // a run started from a hold is its sender's, whoever's request released it
  const fromHold = start.fromHold !== undefined;
  const principalId = !fromHold && sender.principal
    ? principalToString(sender.principal)
    : null;
  const initiatedBy = fromHold ? start.submittedBy : principalId ?? "ghost";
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
      registry?.deregister(runId);
      inFlight.delete(runId);
      if (ctx.controlPlaneStore && ctx.instanceId) {
        deleteActiveRun(ctx.controlPlaneStore, ctx.instanceId, runId);
      }
      resolveCompletion();
    }
    try {
      if (await launchEnded(ctx, start)) {
        const deps = signalTriggerStartDeps(ctx, self);
        if (deps) await releaseSignalStart(deps, start);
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

/**
 * a run whose record is still missing this long after its item was claimed
 * never started, or its record was lost; either way it no longer holds the
 * item. A run its shutdown cancelled and never saved interrupted waits as long
 */
export const SIGNAL_START_ABSENT_GRACE_MS = 60 * 60 * 1000;

/**
 * releases items whose run ended where no hook saw it, and starts the next run
 * for a hold an ended run never took; never throws, a failed sweep is retried
 */
export async function sweepSignalStarts(
  ctx: ConnectionContext,
  now: Date = new Date(),
  startRun: SignalRunStarter = createSignalRunStarter(ctx, {
    principal: undefined,
    sourceIp: "serve",
  }),
): Promise<number> {
  const waits = ctx.repoContext.signalWaits;
  if (!waits?.supported) return 0;
  const deps = signalTriggerStartDeps(ctx, startRun);
  if (!deps) return 0;
  let acted = 0;
  try {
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
        } else {
          const holds = await runNoLongerHolds(ctx, head, now);
          if (
            holds !== "holds" &&
            await endSignalStart(waits.store, head, now) === "ended"
          ) {
            if (holds !== "ended") reportReleased(ctx, holds);
            acted++;
            acted += await startHeldSignals(deps, head);
          }
        }
      } catch (error) {
        logger.warn(
          "Could not sweep the signal start of run {runId}: {error}",
          {
            runId: head.runId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
  } catch (error) {
    logger.warn("Could not sweep signal starts: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return acted;
}

/**
 * runs on the first call and then at most every intervalMs, as the held-signal
 * sweep does: the run-end hook releases items, so this is only the fallback
 */
export function signalStartSweeper(
  intervalMs: number = HELD_SIGNAL_SWEEP_INTERVAL_MS,
): (ctx: ConnectionContext, now?: Date) => Promise<number> {
  let last: number | undefined;
  return async (ctx, now = new Date()) => {
    const since = last === undefined ? intervalMs : now.getTime() - last;
    if (since >= 0 && since < intervalMs) return 0;
    last = now.getTime();
    return await sweepSignalStarts(ctx, now);
  };
}

/**
 * read from the run record, since a run that suspends or parks returns here
 * too and keeps its item; one that never got a record ended at launch. A read
 * that fails keeps the item for the sweep
 */
async function launchEnded(
  ctx: ConnectionContext,
  start: SignalStart,
): Promise<boolean> {
  try {
    const run = await ctx.repoContext.workflowRunRepo.findById(
      createWorkflowId(start.workflowId),
      createWorkflowRunId(start.runId),
    );
    return run === null ||
      (isEndedRunStatus(run.status) && !cancelledByShutdown(run));
  } catch {
    return false;
  }
}

/** a stopped run is returned so its release is reported once it is made */
async function runNoLongerHolds(
  ctx: ConnectionContext,
  start: SignalStart,
  now: Date,
): Promise<"holds" | "ended" | WorkflowRun> {
  if (signalRunsInFlight().has(start.runId)) return "holds";
  if (ctx.activeRunRegistry?.get(start.runId) !== undefined) return "holds";
  const run = await ctx.repoContext.workflowRunRepo.findById(
    createWorkflowId(start.workflowId),
    createWorkflowRunId(start.runId),
  );
  if (run && stoppedForAnOperator(run)) return run;
  if (run && !cancelledByShutdown(run)) {
    return isEndedRunStatus(run.status) ? "ended" : "holds";
  }
  const since = run?.completedAt ?? new Date(start.recordedAt);
  return now.getTime() - since.getTime() >
      SIGNAL_START_ABSENT_GRACE_MS
    ? "ended"
    : "holds";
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
