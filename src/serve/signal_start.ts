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
import type { SignalWaitStore } from "../domain/workflows/signal_wait_store.ts";
import {
  type ScopedWaitKey,
  scopedWaitKey,
  scopedWaitKeyPath,
} from "../domain/workflows/wait_scope.ts";
import { maxOf } from "../domain/array_extrema.ts";
import { withoutVaultAccess } from "../domain/vaults/run_vault_access.ts";
import { runDetached } from "../infrastructure/tracing/mod.ts";
import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  clearRetiredSignalStart,
  clearVoidSignalStarts,
  currentSignalStart,
  endSignalStart,
  endSignalStartOfRun,
  isOverForGood,
  mayBeOpen,
  releaseUnrecordedSignalStart,
  removeSignalStartItem,
  SIGNAL_START_RETENTION_MS,
  signalItemOf,
  signalOpenKey,
  type SignalStart,
  signalStartAddressOf,
  type SignalStartEnd,
  signalStartHead,
  type SignalStartItem,
} from "../domain/workflows/signal_start_claim.ts";
import type { SignalStartPayload } from "../domain/workflows/signal_start_payload.ts";
import { assertRunCommitted } from "../domain/workflows/accepted_run.ts";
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
  startHeldSignalsOfItem,
} from "../libswamp/workflows/signal_trigger_start.ts";
import { RegistryCapacityError } from "./active_run_registry.ts";
import { HELD_SIGNAL_SWEEP_INTERVAL_MS } from "./continuation_sweep_service.ts";
import { checkPeerCapability } from "./peer_capability_check.ts";
import { deleteActiveRun, writeActiveRun } from "./active_run_tracker.ts";
import { confirmingOncePerPass } from "./pending_run_entries.ts";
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
 * launches here that ended with no run known to be recorded and still hold
 * their item, which the sweep then releases without the grace period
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
  execute: typeof executeWorkflowWithLocks = executeWorkflowWithLocks,
): SignalRunStarter {
  const starter: SignalRunStarter = (request) =>
    Promise.resolve(startSignalRun(ctx, sender, request, starter, execute));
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
    isSettled: async (start) => {
      if (await recordOf(ctx, start) === null) {
        return await wasCancelled(ctx, start.runId);
      }
      // a record only this process has is lost with it; a failure keeps the
      // payload for the next sweep
      await assertRunCommitted(ctx.repoContext.workflowRunRepo, start);
      await ctx.confirmReplicated?.();
      return true;
    },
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
  execute: typeof executeWorkflowWithLocks,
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

  // elsewhere a missing record does not show that the run never started
  const waits = ctx.repoContext.signalWaits;
  const keepsUntilSaved = waits?.supported === true &&
    waits.localRunAbsenceIsAuthoritative === true;
  /** set once the run must never be started again: saved, or over after work */
  let settled: Promise<void> | undefined;
  const launch = async (): Promise<void> => {
    try {
      await execute(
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
          ...(keepsUntilSaved ? { runIdRequired: true } : {}),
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
          if (
            !keepsUntilSaved && event.kind === "started" &&
            event.parentRunId === undefined
          ) {
            settled ??= dropPayloadOf(ctx, start);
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
          // one that is over without a record is a failed launch, tried again
          onAccepted: (outcome) => {
            if (outcome !== "over") settled ??= dropPayloadOf(ctx, start);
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
      await settled;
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
          started: settled !== undefined,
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
  state?: SignalStartSweepState;
  isStopping?: () => boolean;
}

export interface SignalStartSweep {
  readonly acted: number;
  /** an owner may turn out gone, or a lost run may start, before long */
  readonly lookAgainSoon: boolean;
}

// an older node does not check its claim after making it, so a removal beside
// one could leave two runs holding an item
export const SIGNAL_START_REMOVAL_CAPABILITY = "signal-start-removal-1";

/** a backlog is worked off over passes, so none holds up the next */
export const SIGNAL_START_REMOVALS_PER_PASS = 100;
export const SIGNAL_START_READS_PER_PASS = 500;

export interface SignalStartSweepState {
  /** when each ended item ended, so its record is read once */
  readonly ended: Map<string, { generation: number; at: number }>;
  /** the pass left ended items unread or unremoved */
  more: boolean;
  /** the older instances last logged as the reason nothing is removed */
  keptFor?: string;
}

export function newSignalStartSweepState(): SignalStartSweepState {
  return { ended: new Map(), more: false };
}

/**
 * releases items whose run ended where no hook saw it, starts again the runs a
 * gone serve lost, starts the next run for a hold an ended run never took, and
 * removes items that ended long ago; never throws, a failed sweep is retried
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
  const pass = new SignalStartPass(
    ctx,
    waits.store,
    deps,
    now,
    options.state ?? newSignalStartSweepState(),
    options.isStopping ?? (() => false),
    // elsewhere a missing record may be a peer's this host never received, so
    // it does not show that the run never started
    waits.localRunAbsenceIsAuthoritative === true
      ? options.ownerAlive
      : undefined,
  );
  try {
    await pass.run();
  } catch (error) {
    logger.warn("Could not sweep signal starts: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { acted: pass.acted, lookAgainSoon: pass.lookAgainSoon };
}

class SignalStartPass {
  acted = 0;
  lookAgainSoon = false;
  #reads = 0;
  #removals = 0;
  #mayRemove: Promise<boolean> | undefined;
  /** items with a held signal, less those whose holds were looked at */
  readonly #held = new Map<string, ScopedWaitKey>();
  /** items whose records could not be read, whose markers are left alone */
  readonly #unread = new Set<string>();
  readonly #open: SignalStart[] = [];
  /** items a lost run still waits to be started again for */
  readonly #lost = new Set<string>();
  readonly #confirmSaved: () => Promise<void>;

  constructor(
    readonly ctx: ConnectionContext,
    readonly store: SignalWaitStore,
    readonly deps: SignalTriggerStartDeps,
    readonly now: Date,
    readonly state: SignalStartSweepState,
    readonly isStopping: () => boolean,
    readonly ownerAlive: SignalStartSweepOptions["ownerAlive"],
  ) {
    this.#confirmSaved = confirmingOncePerPass(() =>
      ctx.confirmReplicated?.() ?? Promise.resolve()
    );
  }

  async run(): Promise<void> {
    this.state.more = false;
    // before the holds, which came after the signals these runs were lost for
    await this.#sweepPayloads();
    for (
      const { slot: _s, number: _n, ...at } of await this.store
        .listPendingAddresses()
    ) {
      this.#held.set(scopedWaitKeyPath(at), at);
    }
    // before the items: a marker follows its start, so one listed here with no
    // start below is stale, not new
    const marked = await this.store.listOpenSignalStarts();
    const items = await this.store.listSignalStartItems();
    for (const item of items) {
      if (this.isStopping()) return;
      const path = scopedWaitKeyPath(item.at);
      await this.#guarded(path, () => this.#sweepItem(path, item));
    }
    for (const [path, at] of this.#held) {
      if (this.isStopping()) return;
      if (this.#unread.has(path)) continue;
      await this.#guarded(path, async () => {
        this.acted += await startHeldSignalsOfItem(this.deps, at);
      });
    }
    await this.#putMarkersRight(marked);
    const present = new Set(items.map((item) => scopedWaitKeyPath(item.at)));
    for (const path of this.state.ended.keys()) {
      if (!present.has(path)) this.state.ended.delete(path);
    }
  }

  async #guarded(path: string, sweep: () => Promise<void>): Promise<void> {
    try {
      await sweep();
    } catch (error) {
      this.#unread.add(path);
      logger.warn("Could not sweep the signal starts of {item}: {error}", {
        item: path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #sweepItem(path: string, item: SignalStartItem): Promise<void> {
    if (
      !mayBeOpen(item) && !this.#held.has(path) &&
      await this.#isLeft(path, item)
    ) return;
    const head = await signalStartHead(this.store, item.at);
    if (head.kind === "unreadable") {
      this.#unread.add(path);
      return;
    }
    if (head.kind === "none") {
      if (head.retired !== undefined) {
        await clearRetiredSignalStart(this.store, item.at, head.retired);
      } else {
        await clearVoidSignalStarts(this.store, item);
      }
      return;
    }
    if (head.record.kind === "start") {
      await this.#sweepStart(path, head.record);
    } else {
      await this.#sweepEnd(path, head.record);
    }
  }

  /** an ended item this pass has no reason, or no room, to read */
  async #isLeft(path: string, item: SignalStartItem): Promise<boolean> {
    const known = this.state.ended.get(path);
    if (known && known.generation === maxOf(item.generations)) {
      if (!this.#isOld(known.at) || !await this.#removalAllowed()) return true;
      if (this.#removals < SIGNAL_START_REMOVALS_PER_PASS) return false;
    } else if (this.#reads < SIGNAL_START_READS_PER_PASS) {
      this.#reads++;
      return false;
    }
    this.state.more = true;
    return true;
  }

  #isOld(endedAt: number): boolean {
    return this.now.getTime() - endedAt > SIGNAL_START_RETENTION_MS;
  }

  async #sweepPayloads(): Promise<void> {
    for (const at of await this.store.listSignalStartPayloads()) {
      if (this.isStopping()) return;
      try {
        const kept = await this.store.findSignalStartPayload(at);
        if (kept.kind !== "found") continue;
        if (
          await payloadIsSpent(
            this.ctx,
            kept.record,
            () => this.#confirmSaved(),
          )
        ) {
          await this.store.removeSignalStartPayload(at);
        } else if (kept.record.lost) await this.#restart(kept.record);
      } catch (error) {
        warnUnswept(at.runId, error);
      }
    }
  }

  async #restart(lost: SignalStartPayload): Promise<void> {
    const item = scopedWaitKeyPath(scopedWaitKey(lost.start));
    this.#lost.add(item);
    const outcome = await restartLostStart(this.deps, lost);
    if (outcome === "restarted" || outcome === "dropped") {
      this.#lost.delete(item);
      this.acted++;
    }
    if (outcome === "left") this.lookAgainSoon = true;
  }

  async #sweepStart(path: string, start: SignalStart): Promise<void> {
    const holds = await runNoLongerHolds(
      this.ctx,
      start,
      this.now,
      this.ownerAlive,
    );
    if (holds === "undecided") this.lookAgainSoon = true;
    if (holds === "holds" || holds === "undecided") {
      this.#open.push(start);
      this.#held.delete(path);
      return;
    }
    const released = holds === "lost"
      ? await this.#releaseLost(start)
      : await this.#release(start, holds);
    if (!released) {
      this.#unread.add(path);
      return;
    }
    this.#held.delete(path);
    this.acted += await startHeldSignals(this.deps, start);
  }

  async #releaseLost(start: SignalStart): Promise<boolean> {
    const launchFailed = failedLaunches().has(launchOf(start));
    const freed = await releaseLostStart(
      this.ctx,
      this.deps,
      start,
      this.now,
      launchFailed
        ? { launchFailed }
        : { launchFailed, mayRemove: () => this.#removalAllowed() },
    );
    if (freed === "unreadable") return false;
    this.acted++;
    if (freed === "kept") {
      const lost = await this.store.findSignalStartPayload(start);
      if (lost.kind === "found" && lost.record.lost) {
        await this.#restart(lost.record);
      }
    }
    return true;
  }

  async #release(
    start: SignalStart,
    holds: "ended" | "absent" | WorkflowRun,
  ): Promise<boolean> {
    // the release counts at once, and a run whose end is lost goes on
    if (holds !== "absent") {
      await assertRunCommitted(this.ctx.repoContext.workflowRunRepo, start);
      await this.#confirmSaved();
    }
    const released = holds === "absent"
      ? await releaseUnrecordedSignalStart(this.store, start, this.now, {
        notStarted: false,
        mayRemove: () => this.#removalAllowed(),
      })
      : await endSignalStart(this.store, start, this.now);
    if (released === "unreadable") return false;
    if (typeof holds !== "string") reportReleased(this.ctx, holds);
    // another serve may have ended it as lost, and started its run again
    if (holds !== "absent" || await isOverForGood(this.store, start)) {
      await dropStartPayload(this.store, start);
    }
    this.acted++;
    return true;
  }

  async #sweepEnd(path: string, end: SignalStartEnd): Promise<void> {
    if (this.#held.delete(path)) {
      this.acted += await startHeldSignals(this.deps, end);
      return;
    }
    const endedAt = new Date(end.recordedAt).getTime();
    this.state.ended.set(path, { generation: end.generation, at: endedAt });
    if (!this.#isOld(endedAt)) return;
    // its records show whether the lost run's signal was sent again
    if (this.#lost.has(path)) return;
    if (this.#removals >= SIGNAL_START_REMOVALS_PER_PASS) {
      this.state.more = true;
      return;
    }
    if (!await this.#removalAllowed()) return;
    this.#removals++;
    if (
      await removeSignalStartItem(this.store, end, this.now) === "removed"
    ) this.acted++;
  }

  #removalAllowed(): Promise<boolean> {
    this.#mayRemove ??= fleetMayRemove(this.ctx, this.state);
    return this.#mayRemove;
  }

  async #putMarkersRight(
    marked: Awaited<ReturnType<SignalWaitStore["listOpenSignalStarts"]>>,
  ): Promise<void> {
    const open = new Map(this.#open.map((start) => {
      const at = signalStartAddressOf(start);
      return [signalOpenKey(at), at];
    }));
    for (const at of marked) {
      if (open.delete(signalOpenKey(at))) continue;
      if (this.#unread.has(scopedWaitKeyPath(at))) continue;
      await this.store.unmarkSignalStartOpen(at);
    }
    for (const at of open.values()) await this.store.markSignalStartOpen(at);
  }
}

async function fleetMayRemove(
  ctx: ConnectionContext,
  state: SignalStartSweepState,
): Promise<boolean> {
  try {
    const peers = await checkPeerCapability(ctx.controlPlaneStore, {
      capability: SIGNAL_START_REMOVAL_CAPABILITY,
    });
    if (peers.ok) {
      state.keptFor = undefined;
      return true;
    }
    const instances = peers.instances.join(", ");
    if (state.keptFor === instances) return false;
    state.keptFor = instances;
    logger.info(
      "Keeping the records of items that ended long ago while serve instances too old to remove them safely are live: {instances}",
      { instances },
    );
  } catch (error) {
    logger.warn(
      "Keeping the records of items that ended long ago: the serve instances could not be read: {error}",
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return false;
}

function warnUnswept(runId: string, error: unknown): void {
  logger.warn(
    "Could not sweep the signal start of run {runId}: {error}",
    { runId, error: error instanceof Error ? error.message : String(error) },
  );
}

/**
 * the run was recorded, or an older serve released its item and lost it. Both
 * stay true, so a serve that stalls before the removal takes no payload that
 * is needed again
 */
async function payloadIsSpent(
  ctx: ConnectionContext,
  { start, lost }: SignalStartPayload,
  confirmSaved: () => Promise<void>,
): Promise<boolean> {
  const waits = ctx.repoContext.signalWaits;
  if (!waits?.supported) return false;
  // its own launch removes it once the run is saved
  if (signalRunsInFlight().has(start.runId)) return false;
  const current = await currentSignalStart(waits.store, start);
  if (current.kind === "unreadable") return false;
  if (current.kind === "free" || current.start.runId !== start.runId) {
    if (lost) return false;
    // read again: a sweep on another serve marks it lost before it releases
    // the item
    const kept = await waits.store.findSignalStartPayload(start);
    return kept.kind === "found" && !kept.record.lost;
  }
  if (await recordOf(ctx, start) === null) return false;
  await assertRunCommitted(ctx.repoContext.workflowRunRepo, start);
  await confirmSaved();
  return true;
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
 * at most every intervalMs, since the run-end hook releases items and this is
 * the fallback; sooner, after recheckMs, while a gone owner may only look alive,
 * and at the next call after a pass that left ended items
 */
export function signalStartSweeper(
  intervalMs: number = HELD_SIGNAL_SWEEP_INTERVAL_MS,
  options:
    & Pick<SignalStartSweepOptions, "startRun" | "ownerAlive">
    & { recheckMs?: number } = {},
): (
  ctx: ConnectionContext,
  now?: Date,
  isStopping?: () => boolean,
) => Promise<number> {
  const recheckMs = Math.min(options.recheckMs ?? intervalMs, intervalMs);
  const state = newSignalStartSweepState();
  let last: number | undefined;
  let wait = intervalMs;
  return async (ctx, now = new Date(), isStopping = () => false) => {
    const since = last === undefined ? wait : now.getTime() - last;
    if (since >= 0 && since < wait && !state.more) return 0;
    last = now.getTime();
    const { startRun, ownerAlive } = options;
    const swept = await sweepSignalStarts(ctx, now, {
      startRun,
      ownerAlive,
      state,
      isStopping,
    });
    wait = swept.lookAgainSoon ? recheckMs : intervalMs;
    return swept.acted;
  };
}

function recordOf(
  ctx: ConnectionContext,
  start: Pick<SignalStart, "workflowId" | "runId">,
): Promise<WorkflowRun | null> {
  return ctx.repoContext.workflowRunRepo.findById(
    createWorkflowId(start.workflowId),
    createWorkflowRunId(start.runId),
  );
}

/**
 * a record that cannot be read is not claimed to exist, nor one whose file is
 * written but not yet committed: a published head need not cover it
 */
export async function signalRunRecorded(
  ctx: ConnectionContext,
  run: { readonly workflowId: string; readonly runId: string },
): Promise<boolean> {
  try {
    const repo = ctx.repoContext.workflowRunRepo;
    if (repo.isRunCommitted === undefined) {
      return await recordOf(ctx, run) !== null;
    }
    return await repo.isRunCommitted(
      createWorkflowId(run.workflowId),
      createWorkflowRunId(run.runId),
    );
  } catch {
    return false;
  }
}

/**
 * read from the run record, since a run that suspends or parks returns here
 * too and keeps its item. A missing record means no run only while the launch
 * did not count as started: one that ran must never be started again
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
  if (run !== null && !await isOverAndSaved(ctx, start, run)) return;
  if (!launch.started) await dropPayloadOf(ctx, start);
  await releaseSignalStart(deps, start, { unrecorded: run === null });
}

/** false leaves the item to the sweep: uncommitted or unconfirmed may be lost */
async function isOverAndSaved(
  ctx: ConnectionContext,
  at: { readonly workflowId: string; readonly runId: string },
  run: WorkflowRun,
): Promise<boolean> {
  return isEndedRunStatus(run.status) && !cancelledByShutdown(run) &&
    await signalRunRecorded(ctx, at) &&
    await confirmRunReplicated(ctx, "workflow_execution_failed") === undefined;
}

/**
 * for a run that ends after its launch returned: resumed, rejected or cancelled
 * while suspended. Call it outside the sync gate and the unit of work that
 * ended the run. Never throws; what it does not start is left for the sweep
 */
export async function startSignalsHeldForEndedRun(
  ctx: ConnectionContext,
  at: { readonly workflowId: string; readonly runId: string },
  startRun: SignalRunStarter = createSignalRunStarter(ctx, {
    principal: undefined,
    sourceIp: "serve",
  }),
): Promise<void> {
  try {
    const deps = signalTriggerStartDeps(ctx, startRun);
    if (!deps) return;
    const run = await recordOf(ctx, at);
    const item = run?.signalItem;
    if (!run || !item || !await isOverAndSaved(ctx, at, run)) return;
    // the save that ended the run may have failed to free its item
    await endSignalStartOfRun(
      deps.store,
      { id: at.runId, workflowId: at.workflowId, signalItem: item },
      new Date(),
    );
    await startHeldSignalsOfItem(deps, {
      workflowId: at.workflowId,
      key: item.key,
      scopeHash: item.scopeHash,
    });
  } catch (error) {
    logger.warn(
      "Could not start the signals held for run {runId}: {error}. The sweep starts them.",
      {
        runId: at.runId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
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

/**
 * lost when its serve is gone, or when its launch here failed; mayRemove as in
 * releaseUnrecordedStart
 */
async function releaseLostStart(
  ctx: ConnectionContext,
  deps: SignalTriggerStartDeps,
  start: SignalStart,
  now: Date,
  launch: {
    launchFailed: boolean;
    cancelled?: boolean;
    mayRemove?: () => Promise<boolean>;
  },
): Promise<"kept" | "freed" | "unreadable"> {
  const stopped = launch.cancelled === true ||
    await wasCancelled(ctx, start.runId);
  const freed = await releaseUnrecordedStart(deps.store, start, now, {
    restart: !stopped,
    mayRemove: launch.mayRemove,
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
): Promise<
  "holds" | "undecided" | "ended" | "absent" | "lost" | WorkflowRun
> {
  if (signalRunsInFlight().has(start.runId)) return "holds";
  if (ctx.activeRunRegistry?.get(start.runId) !== undefined) return "holds";
  let run = await recordOf(ctx, start);
  if (run !== null) failedLaunches().delete(launchOf(start));
  else if (failedLaunches().has(launchOf(start))) return "lost";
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
  ) return run === null ? "absent" : "ended";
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
