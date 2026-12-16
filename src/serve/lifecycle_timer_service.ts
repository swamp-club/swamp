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

import type { TimerSkipReason } from "../domain/models/lifecycle_timer.ts";
import { isTooLate } from "../domain/models/lifecycle_timer_due.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  timerFireAnchorOf,
  type TimerFireClaimResult,
  timerFireKey,
} from "./lifecycle_timer_claims.ts";
import type { DueTimer, LifecycleTimerIndex } from "./lifecycle_timer_index.ts";
import type { LifecycleTimerAuditEvent } from "./trigger_audit.ts";
import type { BehaviorRunAuthorization } from "./trigger_authorizer.ts";

const logger = getSwampLogger(["serve", "lifecycle-timers"]);

export const LIFECYCLE_TIMER_TICK_MS = 30_000;

/** ticks between index rebuilds; a transition made outside serve waits at most this long */
export const LIFECYCLE_TIMER_REBUILD_TICKS = 10;

/** waits before each further attempt at a firing that failed before executing; attempts = length + 1 */
export const LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  120_000,
];

export type TimerFireOutcome =
  | { kind: "ran"; runId: string }
  | {
    kind: "failed";
    errorCode: string;
    runId?: string;
    /** failed before its method executed, so the method did nothing */
    beforeExecuting?: true;
  }
  | { kind: "skipped"; reason: TimerSkipReason }
  /** the run never started, so the firing is tried again */
  | { kind: "retry"; error: string };

export interface LifecycleTimerServiceDeps {
  index: LifecycleTimerIndex;
  /** whether this serve may fire: the leader, once its lead work started */
  leads(): boolean;
  now(): Date;
  claim(key: string): Promise<TimerFireClaimResult>;
  release(key: string): Promise<void>;
  authorize(due: DueTimer): Promise<BehaviorRunAuthorization>;
  onDenied(due: DueTimer, authorization: BehaviorRunAuthorization): void;
  /** signal aborts when the service stops */
  fire(due: DueTimer, signal: AbortSignal): Promise<TimerFireOutcome>;
  audit(event: LifecycleTimerAuditEvent): void;
  /** setInterval by default */
  every?(fn: () => void, ms: number): () => void;
  reap(superseded: (behaviorId: string, version: number) => boolean): Promise<
    number
  >;
}

/**
 * fires due lifecycle timers on the leading serve, one at a time; a firing
 * whose method executed and failed is never retried, here or by another
 * serve, since its claim is kept while its anchor is the behavior's latest
 * record; one that failed before executing is retried a bounded number of times
 */
export class LifecycleTimerService {
  #ticks = 0;
  #built = false;
  #stopping = false;
  #abort = new AbortController();
  #deniedAudited = new Set<string>();
  #inFlight = false;
  #attempted = new Set<string>();
  // in memory only: a restart or a new leader starts the count again
  #setupFailures = new Map<string, { count: number; retryAt: number }>();
  #cancelEvery: (() => void) | undefined;
  #tick: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LifecycleTimerServiceDeps) {}

  async atLead(): Promise<void> {
    if (!this.deps.leads()) return;
    this.#deniedAudited.clear();
    await this.deps.index.rebuild();
    this.#built = true;
    await this.tick();
  }

  /** runs atLead after any tick in progress, without holding up the lead */
  queueLead(): void {
    this.#queue(() => this.atLead());
  }

  start(): void {
    if (this.#cancelEvery !== undefined) return;
    const every = this.deps.every ?? ((fn: () => void, ms: number) => {
      const handle = setInterval(fn, ms);
      return () => clearInterval(handle);
    });
    this.#cancelEvery = every(() => {
      // a tick still firing is not joined by another, so slow runs cannot pile up
      if (this.#inFlight) return;
      this.#inFlight = true;
      this.#queue(async () => {
        try {
          await this.tick();
        } finally {
          this.#inFlight = false;
        }
      });
    }, LIFECYCLE_TIMER_TICK_MS);
  }

  #queue(work: () => Promise<void>): void {
    // stop awaits this chain, so no queued work outlives the service
    this.#tick = this.#tick.then(work).catch((error) =>
      logger.warn`A lifecycle timer tick failed: ${error}`
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#abort.abort();
    this.#cancelEvery?.();
    this.#cancelEvery = undefined;
    await this.#tick;
  }

  async tick(): Promise<void> {
    if (!this.deps.leads()) return;
    this.#ticks++;
    const periodic = this.#ticks % LIFECYCLE_TIMER_REBUILD_TICKS === 0;
    // the lead may arrive after atLead ran, so the first leading tick builds
    if (periodic || !this.#built) {
      await this.deps.index.rebuild();
      this.#built = true;
    }
    const due = this.deps.index.due(this.deps.now());
    for (const timer of due) {
      const key = keyOf(timer);
      if (this.#attempted.has(key)) continue;
      const failures = this.#setupFailures.get(key);
      if (
        failures !== undefined &&
        failures.retryAt > this.deps.now().getTime()
      ) continue;
      // a sibling firing moved the behavior since the tick began
      if (
        this.deps.index.versionOf(timer.entry.behavior.id) !==
          timer.entry.version
      ) {
        continue;
      }
      // a stopping serve, or one that lost the lead, starts no further firing
      if (this.#stopping || !this.deps.leads()) break;
      this.#attempted.add(key);
      await this.#fireOne(timer, key);
    }
    // forgotten only once superseded, so a read hiccup or an early break cannot re-fire a failed firing
    for (const key of this.#attempted) {
      const anchor = timerFireAnchorOf(key);
      if (
        anchor !== undefined &&
        this.deps.index.knowsNewerThan(anchor.behaviorId, anchor.version)
      ) {
        this.#attempted.delete(key);
      }
    }
    for (const key of this.#setupFailures.keys()) {
      const anchor = timerFireAnchorOf(key);
      if (
        anchor !== undefined &&
        this.deps.index.knowsNewerThan(anchor.behaviorId, anchor.version)
      ) {
        this.#setupFailures.delete(key);
      }
    }
    if (periodic) await this.#reap();
  }

  async #fireOne(due: DueTimer, key: string): Promise<void> {
    const now = this.deps.now();
    const base = {
      behaviorName: due.entry.behavior.name,
      timer: due.armed.name,
      anchorVersion: due.entry.version,
      dueAt: due.armed.dueAt.toISOString(),
    };
    if (isTooLate(due.armed, now)) {
      this.deps.audit({ kind: "timer_skipped", ...base, reason: "too_late" });
      return;
    }
    // before the claim, so a denied firing holds no claim once the grant changes
    const authorization = await this.deps.authorize(due);
    if (!authorization.allowed) {
      if (!this.#deniedAudited.has(key)) {
        this.#deniedAudited.add(key);
        this.deps.onDenied(due, authorization);
      }
      // asked again on the next tick, so a fixed grant fires it
      this.#attempted.delete(key);
      return;
    }
    let claim: TimerFireClaimResult | "failed";
    try {
      claim = await this.deps.claim(key);
    } catch (error) {
      // compare-and-run makes a second attempt harmless, so a claim that could
      // not be written still fires
      logger
        .warn`Claiming lifecycle timer ${key} failed, firing anyway: ${error}`;
      claim = "failed";
    }
    if (claim === "lost") {
      this.deps.audit({ kind: "timer_skipped", ...base, reason: "claimed" });
      return;
    }
    const outcome = await this.deps.fire(due, this.#abort.signal);
    if (outcome.kind === "retry") {
      logger
        .warn`Lifecycle timer ${key} did not start, trying again: ${outcome.error}`;
      if (claim === "claimed") {
        try {
          await this.deps.release(key);
        } catch (error) {
          logger.warn`Releasing lifecycle timer claim ${key} failed: ${error}`;
        }
      }
      this.#attempted.delete(key);
      return;
    }
    const retryAfter = outcome.kind === "failed" && outcome.beforeExecuting
      ? this.#nextSetupRetry(key, now)
      : undefined;
    if (retryAfter !== undefined) {
      logger
        .warn`Lifecycle timer ${key} failed before its method ran, trying again in ${retryAfter} ms`;
      if (claim === "claimed") {
        try {
          await this.deps.release(key);
        } catch (error) {
          logger.warn`Releasing lifecycle timer claim ${key} failed: ${error}`;
        }
      }
      this.#attempted.delete(key);
    } else {
      this.#setupFailures.delete(key);
    }
    if (outcome.kind !== "skipped") {
      this.deps.audit({
        kind: "timer_fired",
        behaviorName: base.behaviorName,
        timer: base.timer,
        in: due.armed.timer.in,
        run: due.armed.timer.run,
        anchorVersion: due.entry.version ?? 0,
        dueAt: base.dueAt,
        lateMs: Math.max(0, now.getTime() - due.armed.dueAt.getTime()),
        runId: outcome.runId,
        ...(outcome.kind === "failed" ? { errorCode: outcome.errorCode } : {}),
      });
    } else {
      this.deps.audit({
        kind: "timer_skipped",
        ...base,
        reason: outcome.reason,
      });
    }
    await this.deps.index.refresh(due.entry.behavior);
  }

  /** the wait before the next attempt, or undefined once attempts are spent */
  #nextSetupRetry(key: string, now: Date): number | undefined {
    const count = (this.#setupFailures.get(key)?.count ?? 0) + 1;
    const delay = LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS[count - 1];
    if (delay === undefined) return undefined;
    this.#setupFailures.set(key, { count, retryAt: now.getTime() + delay });
    return delay;
  }

  async #reap(): Promise<void> {
    try {
      await this.deps.reap((behaviorId, version) =>
        this.deps.index.knowsNewerThan(behaviorId, version)
      );
    } catch (error) {
      logger.warn`Reaping lifecycle timer claims failed: ${error}`;
    }
  }
}

function keyOf(due: DueTimer): string {
  return timerFireKey(
    due.entry.behavior.id,
    due.armed.name,
    due.entry.version ?? 0,
  );
}
