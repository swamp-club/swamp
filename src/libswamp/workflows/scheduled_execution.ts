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

import type { AcceptedRunOutcome } from "../../domain/workflows/accepted_run.ts";
import {
  abortCancelled,
  type CancelIntentRecorder,
} from "../../domain/workflows/continuation_claim.ts";
import { withoutVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import {
  RunInterruption,
  stopGraceFor,
} from "../../domain/workflows/run_interruption.ts";
import { cancelCause } from "../../domain/models/cancel_cause.ts";
import {
  isSchedulePauseActiveAt,
  type SchedulePause,
  type SchedulePauseRepository,
} from "../../domain/workflows/schedule_pause.ts";
import {
  effectiveSchedule,
  effectiveTimezone,
  nextFireTime,
  type ScheduleEntry,
  WorkflowScheduler,
} from "../../domain/workflows/workflow_scheduler.ts";
import {
  jitterOffsetMs,
  type JitterTimer,
  systemJitterTimer,
} from "../../domain/start_jitter.ts";
import {
  CATCH_UP_TAG,
  evaluateMissedFires,
  missedAroundRecordedSlot,
  type MissedFires,
  type ScheduleCatchUp,
  SCHEDULED_FOR_TAG,
} from "../../domain/workflows/schedule_catch_up.ts";
import {
  advanceScheduleState,
  type MissedFire,
  type MissedFireReason,
  type ScheduleState,
  type ScheduleStateRepository,
} from "../../domain/workflows/schedule_state.ts";
import { WorkflowWatcher } from "./watcher.ts";
import { workflowsDirFor } from "./broken_workflow.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { WorkflowRunEvent, WorkflowRunInput } from "./run.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { withDeadline } from "../../infrastructure/persistence/datastore_format_marker_reader.ts";
import {
  extractFirstStepError,
  type WorkflowRunView,
} from "./workflow_run_view.ts";
import { runDetached, withRootSpan } from "../../infrastructure/tracing/mod.ts";

const logger = getSwampLogger(["scheduled-execution"]);

/**
 * how long a drain waits for a fire's claim and the state write that settles
 * it; fixed, because the drain timeout may be 0
 */
const FIRE_SETTLE_TIMEOUT_MS = 15_000;

/** run history is read only at startup, so a slow store must not hold a leader */
const RUN_HISTORY_TIMEOUT_MS = 5_000;

/** a pass that outlives this would catch up against a stale now */
const CATCH_UP_TIMEOUT_MS = 60_000;

/**
 * a claim the control plane never answers would park the fire for good; one
 * that times out runs the fire, as a failed claim does
 */
const CRON_FIRE_DEDUP_TIMEOUT_MS = 5_000;

async function settleWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => {}, () => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** false when the signal aborts first; the work goes on and is not awaited */
async function settlesBefore(
  work: Promise<void>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => {
        onAbort = () => resolve(false);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export type ScheduledExecutionEvent =
  | {
    kind: "schedule_registered";
    workflowId: WorkflowId;
    workflowName: string;
    cronExpression: string;
    timezone?: string;
  }
  | {
    kind: "schedule_unregistered";
    workflowId: WorkflowId;
    workflowName: string;
  }
  | {
    kind: "schedule_fired";
    workflowId: WorkflowId;
    workflowName: string;
    fireTime: string;
    catchUp?: boolean;
  }
  | {
    kind: "schedule_missed";
    workflowId: WorkflowId;
    workflowName: string;
    /** the most recent slot missed */
    fireTime: string;
    oldestFireTime: string;
    missedCount: number;
    saturated: boolean;
    caughtUp: boolean;
  }
  | {
    kind: "schedule_skipped";
    workflowId: WorkflowId;
    workflowName: string;
    reason: string;
    dedupSkip?: boolean;
    paused?: {
      readonly reason?: string;
      readonly pausedBy: string;
      readonly until?: string;
    };
    fireTime?: string;
    replayed?: boolean;
  }
  | {
    kind: "schedule_started";
    workflowId: WorkflowId;
    workflowName: string;
    runId: string;
    fireTime?: string;
    replayed: boolean;
    queueDelayMs?: number;
    catchUp?: boolean;
  }
  | {
    kind: "schedule_denied";
    workflowId: WorkflowId;
    workflowName: string;
    reason: string;
    fireTime?: string;
    replayed: boolean;
  }
  | {
    kind: "schedule_completed";
    workflowId: WorkflowId;
    workflowName: string;
    runId: string;
  }
  | {
    kind: "schedule_suspended";
    workflowId: WorkflowId;
    workflowName: string;
    runId: string;
  }
  | {
    kind: "schedule_failed";
    workflowId: WorkflowId;
    workflowName: string;
    error: string;
  };

export type ScheduledExecutionEventHandler = (
  event: ScheduledExecutionEvent,
) => void;

/**
 * Callback that executes a workflow run. Injected by the serve layer
 * so libswamp doesn't depend on serve infrastructure.
 */
export type WorkflowExecutor = (
  input: WorkflowRunInput,
  signal: AbortSignal,
  onEvent: (event: WorkflowRunEvent) => void,
  /** given only for a run whose entry is kept until this is called */
  onAccepted?: (outcome: AcceptedRunOutcome) => void,
) => Promise<void>;

export interface PendingRunHook {
  enqueue(entry: {
    id: string;
    source: "cron";
    workflowIdOrName: string;
    createdAt: string;
  }): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface ActiveRunHook {
  write(runId: string, resourceName: string, runKind: string): void;
  delete(runId: string): void;
}

/**
 * returns true if this instance should execute, false if another already
 * claimed the fire slot; without it all fires proceed
 */
export type CronFireDedupCallback = (
  workflowId: string,
  fireTime: Date,
) => Promise<boolean>;

export interface ScheduledRunRequest {
  readonly workflowName: string;
  readonly fireTime?: Date;
  readonly replayed: boolean;
}

export interface ScheduledRunAuthorization {
  readonly allowed: boolean;
  /** The workflow to run: exactly the value authorization decided on. */
  readonly workflowIdOrName: string;
  readonly reason?: string;
}

/**
 * Callback that authorizes each run at execution time, so queued and
 * replayed runs are both checked against the current policy. Injected by
 * the serve layer; when absent every run proceeds.
 */
export type ScheduledRunAuthorizer = (
  request: ScheduledRunRequest,
) => Promise<ScheduledRunAuthorization>;

export interface TriggerOverride {
  readonly schedule?: string;
  /** read only with schedule: the zone that schedule is in */
  readonly timezone?: string;
  readonly inputs?: Record<string, unknown>;
  readonly catchUp?: ScheduleCatchUp;
}

export interface ScheduledExecutionDeps {
  workflowRepo: WorkflowRepository;
  repoDir: string;
  executeWorkflow: WorkflowExecutor;
  pendingRunHook?: PendingRunHook;
  /** shared by every scheduler of this process, so a rebuilt one starts no run twice */
  heldPendingIds?: Set<string>;
  /**
   * true where a missing run record shows that the run never started: an entry
   * is then kept until its run is saved, and deleted before the run elsewhere
   */
  keepsUntilSaved?: boolean;
  activeRunHook?: ActiveRunHook;
  cronFireDedup?: CronFireDedupCallback;
  triggerOverrides?: ReadonlyMap<string, TriggerOverride>;
  initiatedBy?: string;
  authorizeRun?: ScheduledRunAuthorizer;
  /**
   * The schedule pauses checked before each fire, and before each replayed
   * cron run starts; a paused workflow's fire is skipped. When absent no
   * schedule is ever paused.
   */
  schedulePauses?: SchedulePauseRepository;
  /**
   * Each schedule's watermark and last missed fire. When absent nothing is
   * recorded and catchUpMissedFires does nothing.
   */
  scheduleState?: ScheduleStateRepository;
  /**
   * The latest swamp.trigger.scheduledFor slot at or before notAfter recorded
   * by a run the scheduler started, so a slot whose watermark write failed is
   * not caught up again
   */
  latestScheduledSlot?: (
    workflowId: WorkflowId,
    signal: AbortSignal,
    notAfter: Date,
  ) => Promise<Date | null>;
  /** the whole catch-up pass shares this budget for reading run history */
  runHistoryTimeoutMs?: number;
  /** draws trigger.jitter offsets; Math.random unless a test injects one */
  jitterRandom?: () => number;
  /** wakes the queue when a jitter-held run is due; the system's unless a test injects one */
  jitterTimer?: JitterTimer;
  /** once spent, the catch-up pass checks no further schedule */
  catchUpTimeoutMs?: number;
  cronFireDedupTimeoutMs?: number;
  /**
   * How many scheduled runs may be in flight at once. Different workflows run
   * together up to this limit; a workflow never overlaps itself. Defaults to
   * 1: one scheduled run at a time, in fire order.
   */
  maxConcurrentRuns?: number;
  /**
   * true when another scheduler in this process still runs one of a workflow's
   * keys (its id or name), so a run of it waits rather than overlapping
   */
  busyElsewhere?: (identity: readonly string[]) => boolean;
  /**
   * true while serve drives a continued run of one of a workflow's keys; kept
   * by serve, so a rebuilt scheduler still sees a run continued before it
   */
  continuing?: (identity: readonly string[]) => boolean;
  /** a user's cancel is recorded before its abort; never the shutdown's */
  cancelIntents?: CancelIntentRecorder;
  /** after each run settles, so a sibling waiting on its workflow can start */
  onRunSettled?: () => void;
  now?: () => number;
}

export interface ScheduleQueueStatus {
  readonly queued: number;
  readonly oldestQueuedAt: string | null;
  readonly lastQueueDelayMs: number | null;
}

interface QueuedRun {
  pendingRunId?: string;
  enqueuePromise?: Promise<void>;
  workflowId: WorkflowId;
  workflowName: string;
  fireTime?: Date;
  /** trigger.jitter holds the run until this long after fireTime */
  jitterMs?: number;
  enqueuedAt: number;
  replayed: boolean;
  catchUp?: boolean;
}

// a jittered fire queues from when it was let go, not from its slot
function queuedSince(entry: QueuedRun): number {
  return (entry.fireTime?.getTime() ?? entry.enqueuedAt) +
    (entry.jitterMs ?? 0);
}

// only jitter holds an entry back: a fire snapped onto a slot just ahead never waits
function heldUntil(entry: QueuedRun): number | undefined {
  return entry.jitterMs !== undefined && entry.fireTime !== undefined
    ? entry.fireTime.getTime() + entry.jitterMs
    : undefined;
}

type FireOutcome =
  | "queued"
  | "paused"
  | "overlap"
  | "claimed_elsewhere"
  | "dropped"
  | "too_late";

interface CatchUpFire {
  readonly of: MissedFire;
  readonly deadline: AbortSignal;
}

interface ScheduleStateWriteOptions {
  lastMissed?: MissedFire;
  ownFire?: boolean;
  fired?: boolean;
  /** skipped when the record read for the write is already at or past the slot */
  unlessSettled?: boolean;
}

interface StateWriteRequest {
  readonly workflowName: string;
  readonly fireTime: Date;
  readonly options: ScheduleStateWriteOptions;
  readonly resolve: (wrote: boolean) => void;
}

interface StateWriteQueue {
  readonly pending: StateWriteRequest[];
  /** the loop writing this queue; requests pushed while it runs join its next pass */
  writing: Promise<void> | null;
}

interface HistoryBudget {
  readonly signal: AbortSignal;
  /** schedules whose history was not read because the budget ran out */
  skipped: number;
}

interface CatchUpPass {
  /** the deadline or a drain or stop: a spent history budget fails no state read */
  readonly signal: AbortSignal;
  /** the deadline alone, so a drain still hands a claimed catch-up to replay */
  readonly deadline: AbortSignal;
}

/** a run stop() aborted for shutdown; no workflow id, as a replayed run is keyed by name */
export interface AbortedScheduledRun {
  readonly runId: string;
  readonly workflowName: string;
  readonly startedAt: Date;
  /** a user cancelled it first and its cleanup outlasted the wait */
  readonly cancelledBeforeShutdown?: { readonly reason?: string };
}

interface RunningScheduledRun {
  readonly controller: AbortController;
  runId: string;
  workflowName?: string;
  startedAt?: Date;
}

export interface ScheduleStatus {
  readonly catchUp: ScheduleCatchUp | null;
  readonly lastMissed: MissedFire | null;
}

export class ScheduledExecutionService {
  private readonly scheduler: WorkflowScheduler;
  private readonly watcher: WorkflowWatcher;
  private readonly running = new Map<WorkflowId, RunningScheduledRun>();
  /** aborted by stop(), not by a cancel, so shutdown interrupts rather than cancels them */
  private readonly abortedAtStop = new Map<WorkflowId, RunningScheduledRun>();
  private readonly workflowNames = new Map<WorkflowId, string>();
  private readonly runQueue: QueuedRun[] = [];
  private maxConcurrentRuns: number;
  private readonly now: () => number;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly claimed = new Set<string>();
  /** pending runs queued or in flight here; a second replay of one is ignored */
  private readonly heldPendingIds: Set<string>;
  private readonly lastQueueDelayMs = new Map<string, number>();
  private draining = false;
  private stopped = false;
  private readonly inFlightFires = new Set<Promise<void>>();
  private eventHandler: ScheduledExecutionEventHandler | null = null;
  private triggerOverrides: ReadonlyMap<string, TriggerOverride>;
  /**
   * The pause each workflow had at its last successful read, used when the
   * pause store cannot be read, so a flaky store neither runs a paused
   * workflow nor skips an unpaused one.
   */
  private readonly lastPauseRead = new Map<WorkflowId, SchedulePause | null>();
  private readonly cronExpressions = new Map<WorkflowId, string>();
  /** the zone each registered expression is read in; absent is the host's */
  private readonly timezones = new Map<WorkflowId, string>();
  private readonly builtInCatchUp = new Map<WorkflowId, ScheduleCatchUp>();
  /** trigger.jitter in ms, by workflow; absent for a schedule without one */
  private readonly jitters = new Map<WorkflowId, number>();
  /** cancels the wake armed for the earliest jitter-held run */
  private admissionWake: (() => void) | undefined;
  private readonly scheduleStates = new Map<WorkflowId, ScheduleState>();
  private readonly stateWrites = new Set<Promise<void>>();
  private readonly stateWriteQueues = new Map<WorkflowId, StateWriteQueue>();
  /** history reads a timed-out pass stopped waiting for, awaited at shutdown */
  private readonly historyReads = new Set<Promise<void>>();
  private catchUpPass: AbortController | null = null;
  private catchUpRun: Promise<void> | null = null;
  /** schedules a pass stopped waiting for, awaited at shutdown */
  private readonly abandonedCatchUps = new Set<Promise<void>>();
  private stateLoad: AbortController | null = null;
  private stateLoading: Promise<void> = Promise.resolve();
  /**
   * the stored state read just before this process first settled one of a
   * workflow's fires, and that fire's slot: the catch-up pass reaches no further
   * than a slot already fired here, nor back past what was stored before it
   */
  private readonly firstOwnFire = new Map<
    WorkflowId,
    {
      /** undefined until that fire has settled, or when it could not read */
      prior: ScheduleState | null | undefined;
      readonly slot: Date;
    }
  >();
  private catchUpPassed = false;
  /**
   * schedules a pass ran out of time for: their watermark is unchecked, so
   * their first fire here reports the gap before it, as during a pass
   */
  private readonly uncheckedSchedules = new Set<WorkflowId>();
  /** registrations before this are the boot scan, which keeps watermarks */
  private started = false;

  constructor(private readonly deps: ScheduledExecutionDeps) {
    this.triggerOverrides = deps.triggerOverrides ?? new Map();
    this.maxConcurrentRuns = Math.max(1, deps.maxConcurrentRuns ?? 1);
    this.now = deps.now ?? Date.now;
    this.heldPendingIds = deps.heldPendingIds ?? new Set();
    this.scheduler = new WorkflowScheduler();
    this.watcher = new WorkflowWatcher(
      workflowsDirFor(deps.repoDir),
      deps.workflowRepo,
      (workflowId, schedule, workflowName, catchUp, timezone, jitter) =>
        this.handleScheduleChange(
          workflowId,
          schedule,
          workflowName,
          catchUp,
          timezone,
          jitter,
        ),
    );
  }

  async start(
    onEvent?: ScheduledExecutionEventHandler,
  ): Promise<void> {
    this.eventHandler = onEvent ?? null;

    await this.watcher.scanExisting();

    await this.applyTriggerOverrides();

    // fires and the catch-up pass re-read each record, so nothing waits on this
    const load = new AbortController();
    this.stateLoad = load;
    this.stateLoading = runDetached(() => this.loadScheduleStates(load.signal));
    this.started = true;

    // Start the scheduler — cron jobs begin firing. WorkflowScheduler arms
    // each job's timer detached, so a fire never joins this caller's trace.
    this.scheduler.start(async (workflowId, fireTime) => {
      await this.trackedFire(workflowId, fireTime);
    });

    // Start watching for changes. Detached: serve starts this service inside
    // the never-ending swamp.cli span, and a reload must not join that trace.
    await runDetached(() => this.watcher.start());

    logger.info("Scheduled execution service started with {count} schedules", {
      count: this.scheduler.size,
    });
  }

  /**
   * stops the watcher and scheduler, drops queued runs (their pending-run entries
   * stay for the next boot to replay) and waits up to timeoutMs for in-flight
   * runs; 0 returns at once. Call stop afterwards to abort what is left.
   */
  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    this.abortBackgroundReads();
    this.admissionWake?.();
    this.admissionWake = undefined;
    await this.watcher.stop();
    this.scheduler.stop();
    // Dropped entries' pending-run writes are observed here, since
    // processQueue will never await them.
    const dropped = this.runQueue.splice(0);
    for (const entry of dropped) this.releasePending(entry);
    const writes = await Promise.allSettled(
      dropped.map((entry) => entry.enqueuePromise),
    );
    for (const write of writes) {
      if (write.status === "rejected") {
        logger.warn("Pending-run write for a queued cron run failed: {error}", {
          error: write.reason instanceof Error
            ? write.reason.message
            : String(write.reason),
        });
      }
    }
    // the aborted pass returns at once, after adding what it abandoned
    await settleWithin(
      Promise.allSettled([this.catchUpRun]),
      FIRE_SETTLE_TIMEOUT_MS,
    );
    // A fire that claimed its slot is run by no peer, so shutdown waits for
    // it to be recorded for replay even when the drain timeout is 0.
    await Promise.all([
      settleWithin(
        Promise.allSettled([
          ...this.inFlightFires,
          ...this.stateWrites,
          ...this.historyReads,
          ...this.abandonedCatchUps,
          this.stateLoading,
        ]),
        FIRE_SETTLE_TIMEOUT_MS,
      ),
      timeoutMs > 0
        ? settleWithin(Promise.allSettled([...this.inFlight]), timeoutMs)
        : Promise.resolve(),
    ]);
  }

  /**
   * waits at most stopGraceFor's bound when abortGraceMs is given, leaving the
   * rest in flight (see hasUnsettledRuns); otherwise waits for every run
   */
  async stop(
    abortGraceMs?: number,
    cleanupGraceMs?: number,
  ): Promise<readonly AbortedScheduledRun[]> {
    this.stopped = true;
    this.abortBackgroundReads();
    this.admissionWake?.();
    this.admissionWake = undefined;
    await this.watcher.stop();
    this.scheduler.stop();

    for (const entry of this.runQueue.splice(0)) this.releasePending(entry);

    const waitMs = abortGraceMs === undefined ? undefined : stopGraceFor(
      this.running.values(),
      abortGraceMs,
      cleanupGraceMs,
    );
    for (const [workflowId, entry] of this.running) {
      logger.info(
        "Aborting in-flight scheduled run for workflow {name}",
        {
          workflowId,
          name: entry.workflowName ?? this.workflowNames.get(workflowId) ??
            workflowId,
        },
      );
      this.abortForStop(workflowId, entry);
    }

    await settleWithin(
      Promise.allSettled([this.catchUpRun]),
      FIRE_SETTLE_TIMEOUT_MS,
    );
    if (waitMs === undefined) {
      while (this.inFlight.size > 0) {
        await Promise.allSettled([...this.inFlight]);
      }
    } else {
      await settleWithin(Promise.allSettled([...this.inFlight]), waitMs);
    }
    await settleWithin(
      Promise.allSettled([
        ...this.stateWrites,
        ...this.historyReads,
        ...this.abandonedCatchUps,
        this.stateLoading,
      ]),
      FIRE_SETTLE_TIMEOUT_MS,
    );

    await this.deps.cancelIntents?.settled();
    // still running after the wait, so its record is still running too
    const cancelledLeft: AbortedScheduledRun[] = [];
    for (const [workflowId, entry] of this.running) {
      if (this.abortedAtStop.has(workflowId)) continue;
      if (!entry.controller.signal.aborted) continue;
      if (entry.runId === "" || !entry.startedAt) continue;
      cancelledLeft.push({
        runId: entry.runId,
        workflowName: entry.workflowName ?? workflowId,
        startedAt: entry.startedAt,
        cancelledBeforeShutdown: {
          reason: cancelCause(entry.controller.signal),
        },
      });
    }

    this.running.clear();
    this.workflowNames.clear();
    this.eventHandler = null;

    logger.info("Scheduled execution service stopped");
    // read after the wait: a run aborted before its started event has its id by
    // then, unless the grace ran out first; such a run has no record to interrupt
    const aborted: AbortedScheduledRun[] = [...cancelledLeft];
    for (const [workflowId, entry] of this.abortedAtStop) {
      if (entry.runId === "" || !entry.startedAt) continue;
      aborted.push({
        runId: entry.runId,
        workflowName: entry.workflowName ?? workflowId,
        startedAt: entry.startedAt,
      });
    }
    this.abortedAtStop.clear();
    return aborted;
  }

  private abortForStop(workflowId: WorkflowId, entry: RunningScheduledRun) {
    // a run a user cancelled first stays cancelled
    if (entry.controller.signal.aborted) return;
    this.abortedAtStop.set(workflowId, entry);
    entry.controller.abort(new RunInterruption("server_shutdown"));
  }

  /** a run is in flight: after stop(), one its wait did not outlast */
  hasUnsettledRuns(): boolean {
    return this.inFlight.size > 0;
  }

  private abortBackgroundReads(): void {
    const reason = new Error("serve is shutting down");
    this.catchUpPass?.abort(reason);
    this.stateLoad?.abort(reason);
  }

  /** detached, so neither boot nor the leadership tick waits on the pass */
  startCatchUp(): void {
    if (this.catchUpRun) return;
    const run: Promise<void> = runDetached(() => this.catchUpMissedFires())
      .catch((error) => {
        logger.warn("Catching up missed scheduled fires failed: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (this.catchUpRun === run) this.catchUpRun = null;
      });
    this.catchUpRun = run;
  }

  async rescanWorkflows(): Promise<void> {
    await this.watcher.scanExisting();
  }

  getTriggerOverride(workflowName: string): TriggerOverride | undefined {
    return this.triggerOverrides.get(workflowName);
  }

  getTriggerOverrides(): ReadonlyMap<string, TriggerOverride> {
    return this.triggerOverrides;
  }

  listSchedules(): Array<ScheduleEntry & { workflowName: string }> {
    return this.scheduler.listSchedules().map((entry) => ({
      ...entry,
      workflowName: this.workflowNames.get(entry.workflowId) ??
        entry.workflowId,
    }));
  }

  isRunning(workflowId: WorkflowId): boolean {
    return this.running.has(workflowId);
  }

  holdsAny(identity: readonly string[]): boolean {
    return identity.some((key) => this.claimed.has(key));
  }

  /** runs in flight keep going; a raised limit starts queued runs at once */
  setMaxConcurrentRuns(maxConcurrentRuns: number): void {
    this.maxConcurrentRuns = Math.max(1, maxConcurrentRuns);
    this.admitQueued();
  }

  /** resolves once no run is in flight; aborts nothing */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  admitQueued(): void {
    if (this.draining || this.stopped) return;
    this.processQueue();
  }

  queueStatus(workflowId: WorkflowId): ScheduleQueueStatus {
    const name = this.workflowNames.get(workflowId) ?? workflowId;
    const waiting = this.runQueue.filter((entry) =>
      entry.workflowId === workflowId || entry.workflowName === name
    );
    const oldest = waiting.reduce<number | undefined>((min, entry) => {
      const at = queuedSince(entry);
      return min === undefined || at < min ? at : min;
    }, undefined);
    return {
      queued: waiting.length,
      oldestQueuedAt: oldest === undefined
        ? null
        : new Date(oldest).toISOString(),
      lastQueueDelayMs: this.lastQueueDelayMs.get(name) ?? null,
    };
  }

  scheduleStatus(workflowId: WorkflowId): ScheduleStatus {
    const name = this.workflowNames.get(workflowId) ?? workflowId;
    return {
      catchUp: this.resolveCatchUp(workflowId, name) ?? null,
      lastMissed: this.scheduleStates.get(workflowId)?.lastMissed ?? null,
    };
  }

  cancelRun(workflowId: string): boolean {
    const id = workflowId as WorkflowId;
    const entry = this.running.get(id);
    if (!entry) {
      return false;
    }
    logger.info`Cancelling scheduled run for workflow ${workflowId}`;
    abortCancelled(
      this.deps.cancelIntents,
      entry.runId,
      entry.controller,
      "cancelled by user",
    );
    return true;
  }

  workflowOfRun(runId: string): { id: string; name: string } | undefined {
    // An empty id would match every run whose start is not recorded yet.
    if (runId === "") return undefined;
    for (const [workflowId, entry] of this.running) {
      if (entry.runId === runId) {
        return {
          id: workflowId,
          name: this.workflowNames.get(workflowId) ?? workflowId,
        };
      }
    }
    return undefined;
  }

  cancelByRunId(runId: string, reason = "cancelled by user"): boolean {
    for (const [workflowId, entry] of this.running) {
      if (entry.runId === runId) {
        logger
          .info`Cancelling scheduled run ${runId} for workflow ${workflowId}`;
        abortCancelled(
          this.deps.cancelIntents,
          entry.runId,
          entry.controller,
          reason,
        );
        return true;
      }
    }
    return false;
  }

  cancelAllRuns(reason = "cancelled by user"): number {
    let count = 0;
    for (const [workflowId, entry] of this.running) {
      logger.info`Cancelling scheduled run for workflow ${workflowId}`;
      abortCancelled(
        this.deps.cancelIntents,
        entry.runId,
        entry.controller,
        reason,
      );
      count++;
    }
    return count;
  }

  /** false when nothing was queued: a service shutting down or a run already held */
  enqueueForReplay(entry: {
    pendingRunId: string;
    workflowIdOrName: string;
  }): boolean {
    // The pending entry stays in the run tracker for the next boot to replay.
    if (this.draining || this.stopped) return false;
    if (this.heldPendingIds.has(entry.pendingRunId)) return false;
    this.heldPendingIds.add(entry.pendingRunId);
    this.runQueue.push({
      pendingRunId: entry.pendingRunId,
      workflowId: entry.workflowIdOrName as WorkflowId,
      workflowName: entry.workflowIdOrName,
      enqueuedAt: this.now(),
      replayed: true,
    });
    this.processQueue();
    return true;
  }

  private resolveSchedule(
    workflowName: string,
    builtInSchedule: string | null,
  ): string | null {
    return effectiveSchedule(
      builtInSchedule,
      this.triggerOverrides.get(workflowName)?.schedule,
    );
  }

  private resolveTimezone(
    workflowName: string,
    builtInTimezone: string | undefined,
  ): string | undefined {
    return effectiveTimezone(
      builtInTimezone,
      this.triggerOverrides.get(workflowName),
    );
  }

  private resolveCatchUp(
    workflowId: WorkflowId,
    workflowName: string,
  ): ScheduleCatchUp | undefined {
    return this.triggerOverrides.get(workflowName)?.catchUp ??
      this.builtInCatchUp.get(workflowId);
  }

  private handleScheduleChange(
    workflowId: WorkflowId,
    schedule: string | null,
    workflowName: string,
    catchUp?: ScheduleCatchUp,
    timezone?: string,
    jitter?: number,
  ): void {
    const effective = this.resolveSchedule(workflowName, schedule);
    if (catchUp) this.builtInCatchUp.set(workflowId, catchUp);
    else this.builtInCatchUp.delete(workflowId);
    if (effective) {
      const zone = this.resolveTimezone(workflowName, timezone);
      const previous = this.cronExpressions.get(workflowId);
      const previousZone = this.timezones.get(workflowId);
      this.scheduler.register(workflowId, effective, zone);
      if (jitter !== undefined) this.jitters.set(workflowId, jitter * 1000);
      else this.jitters.delete(workflowId);
      this.workflowNames.set(workflowId, workflowName);
      this.cronExpressions.set(workflowId, effective);
      if (zone) this.timezones.set(workflowId, zone);
      else this.timezones.delete(workflowId);
      // time spent unscheduled, or on another expression or zone, was never missed
      if (
        this.started && (previous !== effective || previousZone !== zone)
      ) {
        this.trackStateWrite(
          this.writeScheduleState(
            workflowId,
            workflowName,
            new Date(this.now()),
          ),
        );
      }
      this.emit({
        kind: "schedule_registered",
        workflowId,
        workflowName,
        cronExpression: effective,
        ...(zone ? { timezone: zone } : {}),
      });
      const isOverride =
        this.triggerOverrides.get(workflowName)?.schedule !== undefined;
      logger.info(
        isOverride
          ? "Registered schedule for workflow {name}: {schedule} in {zone} (serve.yaml override)"
          : "Registered schedule for workflow {name}: {schedule} in {zone}",
        { name: workflowName, schedule: effective, zone: zone ?? "host zone" },
      );
    } else {
      this.scheduler.unregister(workflowId);
      this.jitters.delete(workflowId);
      this.cronExpressions.delete(workflowId);
      this.timezones.delete(workflowId);
      const name = this.workflowNames.get(workflowId) ?? workflowName;
      this.workflowNames.delete(workflowId);
      this.lastQueueDelayMs.delete(name);
      this.emit({
        kind: "schedule_unregistered",
        workflowId,
        workflowName: name,
      });
      logger.info("Unregistered schedule for workflow {name}", { name });
    }
  }

  private async applyTriggerOverrides(): Promise<void> {
    const overrides = this.triggerOverrides;
    if (overrides.size === 0) return;

    const registeredNames = new Set(this.workflowNames.values());

    for (const [workflowName, override] of overrides) {
      if (!override.schedule) {
        if (!registeredNames.has(workflowName)) {
          logger.warn(
            "Trigger override for workflow {name} sets no schedule and the workflow has none — override is a no-op",
            { name: workflowName },
          );
        }
        continue;
      }

      if (registeredNames.has(workflowName)) continue;

      const workflow = await this.deps.workflowRepo.findByName(workflowName);
      if (!workflow) {
        logger.warn(
          "Trigger override for unknown workflow {name} — skipping",
          { name: workflowName },
        );
        continue;
      }

      this.handleScheduleChange(
        workflow.id,
        null,
        workflow.name,
        workflow.catchUp,
        workflow.timezone,
        workflow.jitter,
      );
    }
  }

  async updateTriggerOverrides(
    newOverrides: ReadonlyMap<string, TriggerOverride>,
  ): Promise<number> {
    const oldOverrides = this.triggerOverrides;
    this.triggerOverrides = newOverrides;
    let changed = 0;

    for (const [workflowName] of oldOverrides) {
      if (newOverrides.has(workflowName)) continue;

      const workflowId = this.findWorkflowIdByName(workflowName);
      if (workflowId) {
        const workflow = await this.deps.workflowRepo.findByName(workflowName);
        this.handleScheduleChange(
          workflowId,
          workflow?.schedule ?? null,
          workflowName,
          workflow?.catchUp,
          workflow?.timezone,
          workflow?.jitter,
        );
        changed++;
      }
    }

    for (const [workflowName, newOverride] of newOverrides) {
      const oldOverride = oldOverrides.get(workflowName);

      if (
        oldOverride?.schedule === newOverride.schedule &&
        oldOverride?.timezone === newOverride.timezone &&
        JSON.stringify(oldOverride?.inputs) ===
          JSON.stringify(newOverride.inputs) &&
        JSON.stringify(oldOverride?.catchUp) ===
          JSON.stringify(newOverride.catchUp)
      ) {
        continue;
      }

      const workflowId = this.findWorkflowIdByName(workflowName);
      if (workflowId) {
        const workflow = await this.deps.workflowRepo.findByName(workflowName);
        this.handleScheduleChange(
          workflowId,
          workflow?.schedule ?? null,
          workflowName,
          workflow?.catchUp,
          workflow?.timezone,
          workflow?.jitter,
        );
        changed++;
      } else if (newOverride.schedule) {
        const workflow = await this.deps.workflowRepo.findByName(workflowName);
        if (workflow) {
          this.handleScheduleChange(
            workflow.id,
            null,
            workflow.name,
            workflow.catchUp,
            workflow.timezone,
            workflow.jitter,
          );
          changed++;
        } else {
          logger.warn(
            "Trigger override for unknown workflow {name} — skipping",
            { name: workflowName },
          );
        }
      }
    }

    if (changed > 0) {
      logger.info(
        "Updated trigger overrides: {changed} schedule(s) changed",
        { changed },
      );
    }

    return changed;
  }

  private findWorkflowIdByName(name: string): WorkflowId | undefined {
    for (const [id, n] of this.workflowNames) {
      if (n === name) return id;
    }
    return undefined;
  }

  /**
   * the catch-up pass reads each schedule's state itself, so a promoted
   * instance whose cache went stale reports what the leader wrote
   */
  async catchUpMissedFires(): Promise<void> {
    if (!this.deps.scheduleState || this.draining || this.stopped) return;
    const now = new Date(this.now());
    const timeoutMs = this.deps.runHistoryTimeoutMs ?? RUN_HISTORY_TIMEOUT_MS;
    const passMs = this.deps.catchUpTimeoutMs ?? CATCH_UP_TIMEOUT_MS;
    const shutdown = new AbortController();
    this.catchUpPass = shutdown;
    const budget = new AbortController();
    const timer = setTimeout(
      () => budget.abort(new Error(`timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const deadline = new AbortController();
    const passTimer = setTimeout(
      () => deadline.abort(new Error(`timed out after ${passMs}ms`)),
      passMs,
    );
    const history: HistoryBudget = {
      signal: AbortSignal.any([budget.signal, shutdown.signal]),
      skipped: 0,
    };
    const pass: CatchUpPass = {
      signal: AbortSignal.any([deadline.signal, shutdown.signal]),
      deadline: deadline.signal,
    };
    let unchecked: WorkflowId[] = [];
    try {
      const entries = this.scheduler.listSchedules();
      for (const [index, entry] of entries.entries()) {
        if (this.draining || this.stopped) break;
        // the expression as registered: croner reports a nickname expanded
        const expression = this.cronExpressions.get(entry.workflowId) ??
          entry.cronExpression;
        const work = pass.signal.aborted ? undefined : this.catchUpSchedule(
          entry.workflowId,
          expression,
          now,
          history,
          pass,
        ).catch((error) => {
          logger.warn(
            "Cannot check workflow {name} for missed scheduled fires: {error}",
            {
              name: this.workflowNames.get(entry.workflowId) ??
                entry.workflowId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        });
        if (work && await settlesBefore(work, pass.signal)) continue;
        if (work) this.trackAbandoned(work);
        unchecked = entries.slice(index).map((e) => e.workflowId);
        break;
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(passTimer);
      if (this.catchUpPass === shutdown) this.catchUpPass = null;
    }
    if (unchecked.length > 0 && deadline.signal.aborted) {
      for (const id of unchecked) this.uncheckedSchedules.add(id);
      logger.warn(
        "Catch-up stopped after {ms}ms; {count} schedule(s) were not checked for missed fires, so each reports the fires it missed at its next fire, or is checked at the next start or promotion",
        { ms: passMs, count: unchecked.length },
      );
    }
    if (history.skipped > 0) {
      logger.warn(
        "Run history was not read for {count} more schedule(s) ({reason}); their catch-up relies on the stored watermark alone",
        {
          count: history.skipped,
          reason: history.signal.reason instanceof Error
            ? history.signal.reason.message
            : String(history.signal.reason),
        },
      );
    }
    this.catchUpPassed = true;
    for (const id of [...this.firstOwnFire.keys()]) {
      if (!this.uncheckedSchedules.has(id)) this.firstOwnFire.delete(id);
    }
    for (const id of [...this.uncheckedSchedules]) {
      await this.reportUncheckedGap(id);
    }
  }

  /** once a fire here has settled, the gap before it is all a pass could report */
  private async reportUncheckedGap(workflowId: WorkflowId): Promise<void> {
    if (!this.uncheckedSchedules.has(workflowId)) return;
    const own = this.firstOwnFire.get(workflowId);
    const cronExpression = this.cronExpressions.get(workflowId);
    if (!own || own.prior === undefined || !cronExpression) return;
    this.uncheckedSchedules.delete(workflowId);
    try {
      await this.recordGapBeforeOwnFire(
        workflowId,
        this.workflowNames.get(workflowId) ?? workflowId,
        cronExpression,
        new Date(this.now()),
      );
    } finally {
      if (this.firstOwnFire.get(workflowId) === own) {
        this.firstOwnFire.delete(workflowId);
      }
    }
  }

  private trackAbandoned(work: Promise<void>): void {
    const tracked: Promise<void> = work.finally(() =>
      this.abandonedCatchUps.delete(tracked)
    );
    this.abandonedCatchUps.add(tracked);
  }

  private async catchUpSchedule(
    workflowId: WorkflowId,
    cronExpression: string,
    now: Date,
    history: HistoryBudget,
    pass: CatchUpPass,
  ): Promise<void> {
    const workflowName = this.workflowNames.get(workflowId) ?? workflowId;
    if (this.firstOwnFire.has(workflowId)) {
      await this.recordGapBeforeOwnFire(
        workflowId,
        workflowName,
        cronExpression,
        now,
      );
      return;
    }

    const stored = await this.deps.scheduleState!.get(workflowId, {
      signal: pass.signal,
    });
    // work the pass stopped waiting for writes and fires nothing; the schedule
    // is left to its next fire or the next start
    if (pass.signal.aborted) return;
    // with nothing seen before, or measured on another expression, no slot of
    // this one can be called missed
    const zone = this.timezones.get(workflowId);
    if (
      !stored || stored.cronExpression !== cronExpression ||
      stored.timezone !== zone
    ) {
      await this.writeScheduleState(workflowId, workflowName, now);
      return;
    }
    this.cacheState(stored);

    const catchUp = this.resolveCatchUp(workflowId, workflowName);
    const watermark = new Date(stored.lastEvaluatedFireTime);
    let missed = evaluateMissedFires(
      cronExpression,
      watermark,
      now,
      catchUp,
      zone,
    );
    if (missed.missedCount === 0) return;
    let settled: Date | undefined;
    // history only stops a slot running twice; a miss nothing catches up is
    // reported from the watermark, even if a failed watermark write overstates it
    if (missed.catchUpFireTime) {
      const recorded = await this.latestScheduledSlot(workflowId, history, now);
      if (pass.signal.aborted) return;
      // a run that recorded its slot settles it even if the watermark write
      // failed; a slot after now is refused, as the watermark never moves back
      if (
        recorded &&
        recorded.getTime() > watermark.getTime() &&
        recorded.getTime() <= now.getTime()
      ) {
        missed = missedAroundRecordedSlot(
          cronExpression,
          watermark,
          recorded,
          now,
          catchUp,
          zone,
        );
        settled = recorded;
      }
    }
    if (!missed.catchUpFireTime) {
      // slots before a recorded one were settled by its run, not by maxDelay
      const tooLate = catchUp?.policy === "latest" && missed.latestMissed &&
          (!settled || missed.latestMissed.getTime() > settled.getTime())
        ? catchUp
        : undefined;
      await this.recordMissed(workflowId, workflowName, missed, now, {
        tooLateFor: tooLate,
        settledThrough: settled,
      });
      return;
    }

    // a tick that began during the awaits above owns the latest slot now
    if (this.firstOwnFire.has(workflowId)) {
      await this.recordGapBeforeOwnFire(
        workflowId,
        workflowName,
        cronExpression,
        now,
      );
      return;
    }
    const outcome = await this.trackedFire(
      workflowId,
      missed.catchUpFireTime,
      { of: missedFireOf(missed, now), deadline: pass.deadline },
    );
    // dropped, the next boot records it
    if (outcome === "dropped") return;
    if (outcome === "claimed_elsewhere") {
      if (pass.signal.aborted) return;
      // a claimer that recorded its slot settled it; one that stopped first
      // left it claimed and unrecorded. Without v3 leadership a live claimer's
      // read and save can interleave with this write, so it may be reported too
      await this.recordMissed(workflowId, workflowName, missed, now, {
        unlessSettled: true,
      });
      return;
    }
    const caughtUp = outcome === "queued";
    this.emitMissed(workflowId, workflowName, missed, caughtUp);
    this.logMissed(workflowName, missed, caughtUp);
  }

  /**
   * a slot already fired here, so only the gap before it was missed and nothing
   * is caught up; while that fire has not settled, nothing is recorded
   */
  private async recordGapBeforeOwnFire(
    workflowId: WorkflowId,
    workflowName: string,
    cronExpression: string,
    now: Date,
  ): Promise<void> {
    const own = this.firstOwnFire.get(workflowId)!;
    const zone = this.timezones.get(workflowId);
    if (
      !own.prior || own.prior.cronExpression !== cronExpression ||
      own.prior.timezone !== zone
    ) {
      return;
    }
    const missed = evaluateMissedFires(
      cronExpression,
      new Date(own.prior.lastEvaluatedFireTime),
      new Date(Math.min(own.slot.getTime() - 1, now.getTime())),
      undefined,
      zone,
    );
    await this.recordMissed(workflowId, workflowName, missed, now);
  }

  private async recordMissed(
    workflowId: WorkflowId,
    workflowName: string,
    missed: MissedFires,
    now: Date,
    options: {
      tooLateFor?: ScheduleCatchUp;
      /** a slot a run recorded; the watermark reaches it even with no miss */
      settledThrough?: Date;
      unlessSettled?: boolean;
    } = {},
  ): Promise<void> {
    const { tooLateFor, settledThrough, unlessSettled } = options;
    const toSettled = settledThrough !== undefined &&
      (!missed.latestMissed ||
        settledThrough.getTime() > missed.latestMissed.getTime());
    const fireTime = toSettled ? settledThrough : missed.latestMissed;
    if (!fireTime) return;
    // an instance not allowed to write reports nothing; peers that may all write
    // (no v3 leadership) can each report the same miss
    const wrote = await this.writeScheduleState(
      workflowId,
      workflowName,
      fireTime,
      {
        lastMissed: missed.latestMissed ? missedFireOf(missed, now) : undefined,
        fired: toSettled,
        unlessSettled,
      },
    );
    if (!wrote || !missed.latestMissed) return;
    this.emitMissed(workflowId, workflowName, missed, false);
    this.logMissed(workflowName, missed, false, tooLateFor);
  }

  private logMissed(
    workflowName: string,
    missed: MissedFires,
    caughtUp: boolean,
    tooLateFor?: ScheduleCatchUp,
  ): void {
    const values = {
      name: workflowName,
      count: missed.saturated ? `${missed.missedCount}+` : missed.missedCount,
      fireTime: missed.latestMissed!.toISOString(),
      maxDelay: tooLateFor?.maxDelay,
    };
    if (caughtUp) {
      logger.warn(
        "Workflow {name} missed {count} scheduled fire(s) while serve was down; catching up the one at {fireTime}",
        values,
      );
    } else if (tooLateFor?.maxDelay !== undefined) {
      logger.warn(
        "Workflow {name} missed {count} scheduled fire(s) while serve was down, the latest at {fireTime}; not caught up, it is older than the catch-up maxDelay {maxDelay}",
        values,
      );
    } else {
      logger.warn(
        "Workflow {name} missed {count} scheduled fire(s) while serve was down, the latest at {fireTime}",
        values,
      );
    }
  }

  /**
   * never rejects: without run history, the watermark alone decides. A lookup
   * that ignores the abort is no longer waited for, but shutdown awaits it
   */
  private async latestScheduledSlot(
    workflowId: WorkflowId,
    history: HistoryBudget,
    notAfter: Date,
  ): Promise<Date | null> {
    const lookup = this.deps.latestScheduledSlot;
    if (!lookup) return null;
    const { signal } = history;
    if (signal.aborted) {
      history.skipped++;
      return null;
    }
    const read = lookup(workflowId, signal, notAfter);
    const tracked: Promise<void> = read.then(() => {}, () => {}).finally(() =>
      this.historyReads.delete(tracked)
    );
    this.historyReads.add(tracked);
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      logger.warn(
        "Cannot read the scheduled runs of workflow {name}: {error}",
        {
          name: this.workflowNames.get(workflowId) ?? workflowId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return null;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private cacheState(state: ScheduleState): void {
    const id = state.workflowId as WorkflowId;
    const cached = this.scheduleStates.get(id);
    if (
      !cached ||
      Date.parse(state.lastEvaluatedFireTime) >=
        Date.parse(cached.lastEvaluatedFireTime)
    ) {
      this.scheduleStates.set(id, state);
    }
  }

  private emitMissed(
    workflowId: WorkflowId,
    workflowName: string,
    missed: MissedFires,
    caughtUp: boolean,
  ): void {
    this.emit({
      kind: "schedule_missed",
      workflowId,
      workflowName,
      fireTime: missed.latestMissed!.toISOString(),
      oldestFireTime: missed.oldestMissed!.toISOString(),
      missedCount: missed.missedCount,
      saturated: missed.saturated,
      caughtUp,
    });
  }

  /**
   * a catch-up fire carries the missed fire the startup pass found, which its
   * settled state records in place of a paused or overlap miss
   */
  private async handleFire(
    workflowId: WorkflowId,
    fireTime: Date,
    catchUpFire?: CatchUpFire,
  ): Promise<FireOutcome> {
    const catchUpOf = catchUpFire?.of;
    // a stopped service queues nothing, so a slot it never claimed stays missed
    if (this.stopped) return "dropped";
    const workflowName = this.workflowNames.get(workflowId) ?? workflowId;
    const catchUp = catchUpOf !== undefined;
    // registered before any await, so a catch-up pass running alongside sees it
    const own = !catchUp &&
        (!this.catchUpPassed || this.uncheckedSchedules.has(workflowId)) &&
        !this.firstOwnFire.has(workflowId)
      ? { prior: undefined, slot: fireTime }
      : undefined;
    if (own) this.firstOwnFire.set(workflowId, own);
    const lostFire = (reason: MissedFireReason): MissedFire =>
      catchUpOf ?? {
        fireTime: fireTime.toISOString(),
        count: 1,
        reason,
        caughtUp: false,
        detectedAt: new Date(this.now()).toISOString(),
      };

    if (this.deps.schedulePauses) {
      const pause = await this.pauseInForce(workflowId, workflowName, fireTime);
      if (pause) {
        this.emitPausedSkip(workflowId, workflowName, pause, {
          fireTime: fireTime.toISOString(),
        });
        await this.writeScheduleState(workflowId, workflowName, fireTime, {
          lastMissed: lostFire("paused"),
          ownFire: true,
        });
        return "paused";
      }
    }

    // Overlap prevention — skip if this specific workflow is already running.
    // Replayed runs are keyed by name (not UUID), so check both.
    if (
      this.running.has(workflowId) ||
      this.running.has(workflowName as WorkflowId) ||
      this.deps.continuing?.([workflowId, workflowName])
    ) {
      this.emit({
        kind: "schedule_skipped",
        workflowId,
        workflowName,
        reason: "Previous run still in progress",
        fireTime: fireTime.toISOString(),
      });
      logger.warn(
        "Skipping scheduled run for {name}: previous run still in progress",
        { name: workflowName },
      );
      await this.writeScheduleState(workflowId, workflowName, fireTime, {
        lastMissed: lostFire("overlap"),
        ownFire: true,
      });
      return "overlap";
    }

    // A draining service starts no new runs; checked again after the dedup
    // await, which can span the start of a drain.
    if (this.draining) return "dropped";

    if (this.deps.cronFireDedup) {
      try {
        const dedup = this.deps.cronFireDedup;
        // putIfAbsent takes no signal, so a stalled claim is abandoned
        const claimed = await withDeadline(
          () => dedup(workflowId, fireTime),
          this.deps.cronFireDedupTimeoutMs ?? CRON_FIRE_DEDUP_TIMEOUT_MS,
        );
        if (!claimed) {
          this.emit({
            kind: "schedule_skipped",
            workflowId,
            workflowName,
            reason: "Claimed by another instance",
            dedupSkip: true,
            fireTime: fireTime.toISOString(),
          });
          if (own && this.firstOwnFire.get(workflowId) === own) {
            this.firstOwnFire.delete(workflowId);
          }
          return "claimed_elsewhere";
        }
      } catch (err: unknown) {
        logger.warn(
          "Cron fire dedup failed for {name}, proceeding with execution: {error}",
          {
            name: workflowName,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
    // a catch-up claimed after its pass gave up must not run late, so its
    // claimed slot is recorded missed; a drain still hands it to replay
    if (catchUpFire?.deadline.aborted && !this.draining) {
      await this.writeScheduleState(workflowId, workflowName, fireTime, {
        lastMissed: catchUpFire.of,
        ownFire: true,
      });
      return "too_late";
    }
    // Settled before the drain check below: a slot recorded for replay must
    // never also be found missed on the next boot, or it would run twice.
    await this.writeScheduleState(workflowId, workflowName, fireTime, {
      lastMissed: catchUpOf ? { ...catchUpOf, caughtUp: true } : undefined,
      ownFire: true,
      fired: true,
    });
    if (this.draining) {
      // This instance may have claimed the fire slot, so peers skip it.
      // Record the fire for the next boot to replay instead of dropping it
      // cluster-wide.
      await this.recordForReplay(workflowName);
      return "dropped";
    }

    this.emit({
      kind: "schedule_fired",
      workflowId,
      workflowName,
      fireTime: fireTime.toISOString(),
      ...(catchUp ? { catchUp: true } : {}),
    });
    logger.info(
      catchUp
        ? "Firing catch-up run for workflow {name}"
        : "Firing scheduled run for workflow {name}",
      { name: workflowName },
    );

    // a catch-up fire is already late, so only an on-time fire is held
    const jitterMs = catchUp ? 0 : this.drawJitter(workflowId, fireTime);
    // Queue the run. Up to maxConcurrentRuns entries run at once (default
    // 1, one at a time as before); a workflow never overlaps itself. Two
    // workflows that touch the same model still exclude each other through
    // the per-model lock.
    let pendingRunId: string | undefined;
    let enqueuePromise: Promise<void> | undefined;
    if (this.deps.pendingRunHook) {
      pendingRunId = crypto.randomUUID();
      this.heldPendingIds.add(pendingRunId);
      enqueuePromise = this.deps.pendingRunHook.enqueue({
        id: pendingRunId,
        source: "cron",
        workflowIdOrName: workflowName,
        createdAt: new Date().toISOString(),
      });
    }
    this.runQueue.push({
      pendingRunId,
      enqueuePromise,
      workflowId,
      workflowName,
      fireTime,
      ...(jitterMs > 0 ? { jitterMs } : {}),
      enqueuedAt: this.now(),
      replayed: false,
      ...(catchUp ? { catchUp: true } : {}),
    });
    this.processQueue();
    return "queued";
  }

  /** a drain waits for tracked fires, which may be recording a claimed slot */
  private trackedFire(
    workflowId: WorkflowId,
    fireTime: Date,
    catchUpFire?: CatchUpFire,
  ): Promise<FireOutcome> {
    const fire = this.handleFire(workflowId, fireTime, catchUpFire)
      .then(
        async (outcome) => {
          if (!catchUpFire && this.catchUpPassed) {
            await this.reportUncheckedGap(workflowId);
          }
          return outcome;
        },
      );
    const settled: Promise<void> = fire.then(() => {}, () => {}).finally(() =>
      this.inFlightFires.delete(settled)
    );
    this.inFlightFires.add(settled);
    return fire;
  }

  private async loadScheduleStates(signal: AbortSignal): Promise<void> {
    if (!this.deps.scheduleState) return;
    try {
      for (const state of await this.deps.scheduleState.list({ signal })) {
        // anything cached meanwhile was read or written since, so it is fresher
        if (!this.scheduleStates.has(state.workflowId as WorkflowId)) {
          this.cacheState(state);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      logger.warn("Cannot read schedule states: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * one write per workflow at a time, since each re-reads the record before it
   * saves; requests that arrive meanwhile fold into a single next write, so a
   * fire waits for at most the write in flight and its own
   */
  private writeScheduleState(
    workflowId: WorkflowId,
    workflowName: string,
    fireTime: Date,
    options: ScheduleStateWriteOptions = {},
  ): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let queue = this.stateWriteQueues.get(workflowId);
    if (!queue) {
      queue = { pending: [], writing: null };
      this.stateWriteQueues.set(workflowId, queue);
    }
    queue.pending.push({ workflowName, fireTime, options, resolve });
    queue.writing ??= this.writeQueuedStates(workflowId, queue);
    return promise;
  }

  private async writeQueuedStates(
    workflowId: WorkflowId,
    queue: StateWriteQueue,
  ): Promise<void> {
    while (queue.pending.length > 0) {
      const batch = queue.pending.splice(0);
      let wrote = false;
      let skipped: ReadonlySet<StateWriteRequest> = new Set();
      try {
        ({ wrote, skipped } = await this.writeScheduleStateNow(
          workflowId,
          batch,
        ));
      } catch (error) {
        logger.warn(
          "Cannot record the schedule state of workflow {name}: {error}",
          {
            name: batch[batch.length - 1].workflowName,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
      for (const request of batch) {
        request.resolve(wrote && !skipped.has(request));
      }
    }
    queue.writing = null;
    this.stateWriteQueues.delete(workflowId);
  }

  /**
   * never rejects: a store that fails or hangs past its deadline must not drop
   * a fire, so the failure is logged and the fire goes ahead. The stored record
   * is re-read so a stale cache never moves the watermark back
   */
  private async writeScheduleStateNow(
    workflowId: WorkflowId,
    batch: readonly StateWriteRequest[],
  ): Promise<{ wrote: boolean; skipped: ReadonlySet<StateWriteRequest> }> {
    const skipped = new Set<StateWriteRequest>();
    const repo = this.deps.scheduleState;
    if (!repo) return { wrote: false, skipped };
    const workflowName = batch[batch.length - 1].workflowName;
    let stored: ScheduleState | null | undefined;
    // a draining fire must reach replay within the settle budget, so it skips
    // the re-read; otherwise an unread record is never overwritten from the
    // cache, which could move a peer's later watermark back
    let readError: unknown;
    if (!this.draining) {
      try {
        stored = await repo.get(workflowId);
        if (stored) this.cacheState(stored);
      } catch (error) {
        readError = error;
      }
    }
    const cronExpression = this.cronExpressions.get(workflowId);
    const timezone = this.timezones.get(workflowId);
    const next = batch.reduce<ScheduleState | null>(
      (state, request) => {
        if (
          request.options.unlessSettled && state &&
          Date.parse(state.lastEvaluatedFireTime) >= request.fireTime.getTime()
        ) {
          skipped.add(request);
          return state;
        }
        return advanceScheduleState(
          state,
          workflowId,
          request.workflowName,
          request.fireTime,
          {
            lastMissed: request.options.lastMissed,
            cronExpression,
            timezone,
            fired: request.options.fired,
          },
        );
      },
      this.scheduleStates.get(workflowId) ?? null,
    );
    // a skip trusts even a cache the re-read failed to refresh, as it only lags
    if (!next || skipped.size === batch.length) {
      return { wrote: false, skipped };
    }
    let wrote: boolean | "failed";
    try {
      if (readError !== undefined) throw readError;
      wrote = await repo.save(next);
    } catch (error) {
      wrote = "failed";
      logger.warn(
        "Cannot record the schedule state of workflow {name}: {error}",
        {
          name: workflowName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
    const own = this.firstOwnFire.get(workflowId);
    if (
      own &&
      batch.some((request) =>
        request.options.ownFire &&
        request.fireTime.getTime() === own.slot.getTime()
      )
    ) {
      // a non-writer settled nothing; a failed write still fired the slot
      if (wrote === false) this.firstOwnFire.delete(workflowId);
      else own.prior = stored;
    }
    if (wrote === true) this.cacheState(next);
    return { wrote: wrote === true, skipped };
  }

  private trackStateWrite(write: Promise<unknown>): void {
    const tracked: Promise<void> = write.then(() => {}, () => {}).finally(() =>
      this.stateWrites.delete(tracked)
    );
    this.stateWrites.add(tracked);
  }

  /**
   * The pause in force for a workflow at `at`, or null. When the pause store
   * cannot be read, the pause last read for the workflow decides; with none
   * read yet the fire proceeds, since failing closed would stop every
   * schedule during a datastore outage.
   */
  private async pauseInForce(
    workflowId: WorkflowId,
    workflowName: string,
    at: Date,
  ): Promise<SchedulePause | null> {
    const repo = this.deps.schedulePauses;
    if (!repo) return null;
    let pause: SchedulePause | null;
    try {
      pause = await repo.get(workflowId);
      this.lastPauseRead.set(workflowId, pause);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      if (this.lastPauseRead.has(workflowId)) {
        pause = this.lastPauseRead.get(workflowId) ?? null;
        logger.warn(
          "Cannot read the schedule pause of workflow {name}; using the state last read ({state}): {error}",
          { name: workflowName, state: pause ? "paused" : "not paused", error },
        );
      } else {
        logger.warn(
          "Cannot read the schedule pause of workflow {name} and none was read before; firing as not paused: {error}",
          { name: workflowName, error },
        );
        return null;
      }
    }
    return pause && isSchedulePauseActiveAt(pause, at) ? pause : null;
  }

  private emitPausedSkip(
    workflowId: WorkflowId,
    workflowName: string,
    pause: SchedulePause,
    when: { fireTime?: string; replayed?: true },
  ): void {
    this.emit({
      kind: "schedule_skipped",
      workflowId,
      workflowName,
      reason: pause.reason === undefined
        ? "paused"
        : `paused (${pause.reason})`,
      paused: {
        reason: pause.reason,
        pausedBy: pause.pausedBy,
        until: pause.until,
      },
      ...when,
    });
  }

  private async recordForReplay(workflowName: string): Promise<void> {
    if (!this.deps.pendingRunHook) return;
    try {
      await this.deps.pendingRunHook.enqueue({
        id: crypto.randomUUID(),
        source: "cron",
        workflowIdOrName: workflowName,
        createdAt: new Date().toISOString(),
      });
      logger.info(
        "Recorded cron fire for {name} for replay after shutdown",
        { name: workflowName },
      );
    } catch (err: unknown) {
      logger.warn("Failed to record cron fire for {name}: {error}", {
        name: workflowName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * while fewer than maxConcurrentRuns are in flight, starts the first queued
   * entry whose workflow is not already in flight; with one slot entries start
   * in queue order
   */
  private processQueue(): void {
    while (this.inFlight.size < this.maxConcurrentRuns) {
      const now = this.now();
      const index = this.runQueue.findIndex((entry) => {
        if ((heldUntil(entry) ?? now) > now) return false;
        const identity = this.identityOf(entry);
        return !identity.some((key) => this.claimed.has(key)) &&
          !this.deps.busyElsewhere?.(identity) &&
          !this.deps.continuing?.(identity);
      });
      if (index === -1) {
        this.armAdmission(now);
        return;
      }
      const [entry] = this.runQueue.splice(index, 1);
      const identity = this.identityOf(entry);
      for (const key of identity) this.claimed.add(key);
      const settled: Promise<void> = this.runEntry(entry).finally(() => {
        for (const key of identity) this.claimed.delete(key);
        this.releasePending(entry);
        this.inFlight.delete(settled);
        try {
          this.processQueue();
          this.deps.onRunSettled?.();
        } catch (error) {
          logger.error("Scheduled run queue stalled: {error}", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      this.inFlight.add(settled);
    }
  }

  /** wakes the queue when the earliest jitter-held run is due */
  private armAdmission(now: number): void {
    this.admissionWake?.();
    this.admissionWake = undefined;
    if (this.stopped || this.draining) return;
    const due = this.runQueue.reduce<number | undefined>((min, entry) => {
      const at = heldUntil(entry);
      return at !== undefined && at > now && (min === undefined || at < min)
        ? at
        : min;
    }, undefined);
    if (due === undefined) return;
    this.admissionWake = (this.deps.jitterTimer ?? systemJitterTimer).setTimer(
      () => {
        this.admissionWake = undefined;
        if (!this.stopped && !this.draining) this.processQueue();
      },
      due - now,
    );
  }

  /**
   * a uniform offset under the workflow's trigger.jitter, kept below the gap to
   * its next slot so a held run never starts after the next fire
   */
  private drawJitter(workflowId: WorkflowId, fireTime: Date): number {
    const maxMs = this.jitters.get(workflowId);
    const cron = this.cronExpressions.get(workflowId);
    if (maxMs === undefined || cron === undefined) return 0;
    const next = nextFireTime(cron, fireTime, this.timezones.get(workflowId));
    const gap = next ? next.getTime() - fireTime.getTime() : Infinity;
    return jitterOffsetMs(
      Math.min(maxMs, gap),
      this.deps.jitterRandom ?? Math.random,
    );
  }

  /**
   * The keys a queue entry's workflow is known by. A fired entry carries the
   * workflow's id, a replayed one its name; both resolve to the same set so
   * the two never overlap.
   */
  private identityOf(entry: QueuedRun): string[] {
    const keys = new Set<string>([entry.workflowId, entry.workflowName]);
    const name = this.workflowNames.get(entry.workflowId);
    if (name) keys.add(name);
    const id = this.findWorkflowIdByName(entry.workflowName);
    if (id) keys.add(id);
    return [...keys];
  }

  private releasePending(entry: QueuedRun): void {
    if (entry.pendingRunId) this.heldPendingIds.delete(entry.pendingRunId);
  }

  private keepsEntry(entry: QueuedRun): boolean {
    return this.deps.keepsUntilSaved === true &&
      entry.pendingRunId !== undefined;
  }

  private async forgetPending(entry: QueuedRun): Promise<void> {
    if (entry.pendingRunId === undefined) return;
    await this.deps.pendingRunHook?.delete(entry.pendingRunId);
  }

  /** Never rejects: a failure is logged and the queue keeps going. */
  private async runEntry(entry: QueuedRun): Promise<void> {
    try {
      const { enqueuePromise } = entry;
      if (enqueuePromise) await enqueuePromise;
      // A drain that began while this entry was dequeued leaves it pending
      // for the next boot to replay rather than starting it now.
      if (this.draining) return;
      if (!this.keepsEntry(entry)) await this.forgetPending(entry);
      // A queued fire may predate a pause made while it waited, in this
      // process or before a restart. Its pending entry is consumed either way.
      if (this.deps.schedulePauses) {
        const workflowId = this.findWorkflowIdByName(entry.workflowName) ??
          entry.workflowId;
        const pause = await this.pauseInForce(
          workflowId,
          entry.workflowName,
          new Date(this.now()),
        );
        if (pause) {
          this.emitPausedSkip(workflowId, entry.workflowName, pause, {
            fireTime: entry.fireTime?.toISOString(),
            replayed: entry.replayed ? true : undefined,
          });
          if (this.keepsEntry(entry)) await this.forgetPending(entry);
          return;
        }
      }
      // each entry starts outside any vault scope: the run enters its own
      // principal's scope, and the queue's inherited context never carries
      // another entry's
      await withoutVaultAccess(() => this.executeWorkflow(entry));
    } catch (error) {
      logger.error(
        "Scheduled run for workflow {name} did not start: {error}",
        {
          name: entry.workflowName,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  private async executeWorkflow(entry: QueuedRun): Promise<void> {
    const { workflowId, workflowName, replayed } = entry;
    const fireTime = entry.fireTime?.toISOString();
    const authorization = await this.authorize(entry);
    if (!authorization.allowed) {
      this.emit({
        kind: "schedule_denied",
        workflowId,
        workflowName,
        reason: authorization.reason ?? "denied",
        fireTime,
        replayed,
      });
      const principal = this.deps.initiatedBy ?? "the scheduler";
      logger.warn(
        "Scheduled run refused for workflow {name} as {principal}: {reason}. Check with: swamp access check --subject {principal} --action run --on workflow:{name}",
        {
          name: workflowName,
          principal,
          reason: authorization.reason ?? "denied",
        },
      );
      if (this.keepsEntry(entry)) await this.forgetPending(entry);
      return;
    }

    const controller = new AbortController();
    // runId starts empty until the "started" event arrives with the real ID.
    // During this narrow window cancelByRunId() cannot match this run;
    // the window closes as soon as executeWorkflow emits "started".
    const tracked: RunningScheduledRun = { controller, runId: "" };
    this.running.set(workflowId, tracked);
    // stop() may have swept `running` while this run was still dequeuing.
    if (this.stopped) this.abortForStop(workflowId, tracked);
    let runId = "";
    const keeps = this.keepsEntry(entry);
    let forgotten: Promise<void> | undefined;

    try {
      let completedRun: WorkflowRunView | undefined;
      let streamError: string | undefined;
      let suspended = false;
      let parked = false;

      const override = this.triggerOverrides.get(workflowName);

      await withRootSpan(
        "swamp.scheduled.fire",
        { "workflow.id": String(workflowId), "workflow.name": workflowName },
        async (_span) => {
          await this.deps.executeWorkflow(
            {
              workflowIdOrName: authorization.workflowIdOrName,
              inputs: override?.inputs,
              initiatedBy: this.deps.initiatedBy,
              ...(keeps
                ? { runId: entry.pendingRunId, runIdRequired: true }
                : {}),
              ...(fireTime
                ? {
                  runtimeTags: {
                    [SCHEDULED_FOR_TAG]: fireTime,
                    ...(entry.catchUp ? { [CATCH_UP_TAG]: "true" } : {}),
                  },
                }
                : {}),
            },
            controller.signal,
            (event) => {
              // A nested workflow's started event carries the child's run
              // id; this schedule's run is the one without a parent.
              if (event.kind === "started" && event.parentRunId === undefined) {
                runId = event.runId;
                const queueDelayMs = Math.max(
                  0,
                  this.now() - queuedSince(entry),
                );
                // Keyed by the resolved name, which queueStatus looks up,
                // even when a replayed entry carries the workflow's id.
                this.lastQueueDelayMs.set(
                  this.workflowNames.get(workflowId) ?? workflowName,
                  queueDelayMs,
                );
                tracked.runId = runId;
                tracked.workflowName = event.workflowName;
                tracked.startedAt = new Date();
                this.deps.activeRunHook?.write(
                  runId,
                  workflowName,
                  "workflow-run",
                );
                this.emit({
                  kind: "schedule_started",
                  workflowId,
                  // The workflow authorization decided on, which is running.
                  workflowName: authorization.workflowIdOrName,
                  runId,
                  fireTime,
                  replayed,
                  queueDelayMs,
                  ...(entry.catchUp ? { catchUp: true } : {}),
                });
              }
              if (event.kind === "completed") {
                completedRun = event.run;
              }
              if (event.kind === "cancelled") {
                completedRun = event.run;
              }
              if (event.kind === "suspended") {
                suspended = true;
              }
              if (event.kind === "parked") {
                parked = true;
              }
              if (event.kind === "error") {
                streamError = event.error.message;
              }
            },
            keeps
              ? () => {
                forgotten = this.forgetPending(entry).catch((error) => {
                  logger
                    .warn`The pending entry of scheduled run ${entry.pendingRunId} could not be deleted: ${error}`;
                });
              }
              : undefined,
          );
        },
      );

      if (completedRun?.status === "succeeded") {
        this.emit({
          kind: "schedule_completed",
          workflowId,
          workflowName,
          runId,
        });
        logger.info(
          "Scheduled run completed for workflow {name} (run: {runId})",
          { name: workflowName, runId },
        );
      } else if (completedRun?.status === "cancelled") {
        const message = "workflow was cancelled";
        this.emit({
          kind: "schedule_failed",
          workflowId,
          workflowName,
          error: message,
        });
        logger.warn(
          "Scheduled run cancelled for workflow {name}: {error}",
          { name: workflowName, error: message },
        );
      } else if (parked) {
        // the next serve process continues it, holding off the next fire
        logger.info(
          "Scheduled run for workflow {name} parked for a serve restart; its next fire waits until it is continued (run: {runId})",
          { name: workflowName, runId },
        );
      } else if (suspended) {
        this.emit({
          kind: "schedule_suspended",
          workflowId,
          workflowName,
          runId,
        });
        logger.info(
          "Scheduled run suspended awaiting approval for workflow {name} (run: {runId})",
          { name: workflowName, runId },
        );
      } else {
        const message = completedRun
          ? extractFirstStepError(completedRun)
          : streamError ?? "workflow did not complete";
        this.emit({
          kind: "schedule_failed",
          workflowId,
          workflowName,
          error: message,
        });
        logger.error(
          "Scheduled run failed for workflow {name}: {error}",
          { name: workflowName, error: message },
        );
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        logger.info("Scheduled run aborted for workflow {name}", {
          name: workflowName,
        });
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        kind: "schedule_failed",
        workflowId,
        workflowName,
        error: message,
      });
      logger.error(
        "Scheduled run failed for workflow {name}: {error}",
        { name: workflowName, error: message },
      );
    } finally {
      await forgotten;
      this.running.delete(workflowId);
      if (runId) {
        this.deps.activeRunHook?.delete(runId);
      }
    }
  }

  /** Never throws: an authorizer failure refuses the run. */
  private async authorize(entry: {
    workflowName: string;
    fireTime?: Date;
    replayed: boolean;
  }): Promise<ScheduledRunAuthorization> {
    if (!this.deps.authorizeRun) {
      return { allowed: true, workflowIdOrName: entry.workflowName };
    }
    try {
      return await this.deps.authorizeRun({
        workflowName: entry.workflowName,
        fireTime: entry.fireTime,
        replayed: entry.replayed,
      });
    } catch (error) {
      return {
        allowed: false,
        workflowIdOrName: entry.workflowName,
        reason: `authorization_error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  private emit(event: ScheduledExecutionEvent): void {
    this.eventHandler?.(event);
  }
}

/**
 * a deterministic key component shared across instances: second precision, ISO
 * UTC without milliseconds, colons replaced by hyphens for Windows filenames
 */
export function normalizeFireTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-");
}

function missedFireOf(missed: MissedFires, now: Date): MissedFire {
  return {
    fireTime: missed.latestMissed!.toISOString(),
    count: missed.missedCount,
    ...(missed.saturated ? { saturated: true } : {}),
    reason: "serve_down",
    caughtUp: false,
    detectedAt: now.toISOString(),
  };
}
