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
 * a pure scheduling layer: execution and overlap prevention are the caller's
 * responsibility via onFire
 */

import { Cron } from "croner";
import { runDetached } from "../../infrastructure/tracing/mod.ts";
import { nextSlotAfter } from "./cron_slots.ts";
import { jitterOffsetMs } from "../start_jitter.ts";
import type { WorkflowId } from "./workflow_id.ts";

/**
 * receives the canonical cron-matched fire time, not wall-clock time, so
 * callers can derive a deterministic key for cross-instance dedup; jitterMs is
 * how long after it the fire was held by trigger.jitter
 */
export type ScheduleFireCallback = (
  workflowId: WorkflowId,
  fireTime: Date,
  jitterMs: number,
) => void | Promise<void>;

export interface ScheduleEntry {
  readonly workflowId: WorkflowId;
  readonly cronExpression: string;
  /** the zone the entry was registered in; the host zone when absent */
  readonly timezone?: string;
  readonly nextRun: Date | null;
}

/** the system clock unless a test injects one */
export interface SchedulerClock {
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
}

export interface WorkflowSchedulerOptions {
  /** the zone an entry registered without one is matched in; else the host's */
  readonly timezone?: string;
  readonly clock?: SchedulerClock;
  /** draws trigger.jitter offsets; Math.random unless a test injects one */
  readonly random?: () => number;
}

const systemClock: SchedulerClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

// re-reads the wall clock at least this often, as croner does, and keeps a
// distant slot under the setTimeout limit
const MAX_TIMER_MS = 30_000;

interface Arm {
  readonly slot: Date;
  readonly offset: number;
  /** taken over from a replaced entry, so its release may be long past the slot */
  readonly carried?: true;
}

interface Entry {
  readonly cron: Cron;
  readonly jitterMs: number;
  cancel?: () => void;
  armed?: Arm;
  /** a held slot taken over from the entry this one replaced */
  carried?: Arm;
}

export class WorkflowScheduler {
  private readonly entries = new Map<WorkflowId, Entry>();
  private onFire: ScheduleFireCallback | null = null;
  private readonly timezone: string | undefined;
  private readonly clock: SchedulerClock;
  private readonly random: () => number;

  constructor(options: WorkflowSchedulerOptions = {}) {
    this.timezone = options.timezone;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
  }

  register(
    workflowId: WorkflowId,
    cronExpression: string,
    timezone?: string,
    jitterSeconds?: number,
  ): void {
    const previous = this.entries.get(workflowId);
    const held = previous !== undefined
      ? { previous, arm: this.heldSlot(previous) }
      : undefined;
    this.unregister(workflowId);
    const zone = timezone ?? this.timezone;

    // croner only matches patterns: its own timer re-arms from nextRun, which
    // lands before now inside a DST fall-back hour and fires in a loop
    const entry: Entry = {
      cron: new Cron(
        cronExpression,
        zone ? { timezone: zone } : undefined,
      ),
      jitterMs: (jitterSeconds ?? 0) * 1000,
    };
    // a reload of the same schedule keeps a slot jitter is holding, or the
    // re-arm would skip to the next slot and the held fire would never run
    if (
      held?.arm !== undefined &&
      held.previous.cron.getPattern() === entry.cron.getPattern() &&
      held.previous.cron.options.timezone === entry.cron.options.timezone
    ) {
      entry.carried = {
        slot: held.arm.slot,
        offset: Math.min(held.arm.offset, Math.max(entry.jitterMs - 1, 0)),
        carried: true,
      };
    }
    this.entries.set(workflowId, entry);
    if (this.onFire) this.armDetached(workflowId, entry);
  }

  unregister(workflowId: WorkflowId): void {
    const existing = this.entries.get(workflowId);
    if (existing) {
      this.disarm(existing);
      this.entries.delete(workflowId);
    }
  }

  start(onFire: ScheduleFireCallback): void {
    this.onFire = onFire;
    for (const [workflowId, entry] of this.entries) {
      this.armDetached(workflowId, entry);
    }
  }

  stop(): void {
    for (const entry of this.entries.values()) {
      this.disarm(entry);
    }
    this.entries.clear();
    this.onFire = null;
  }

  listSchedules(): ScheduleEntry[] {
    const now = new Date(this.clock.now());
    const result: ScheduleEntry[] = [];
    for (const [workflowId, entry] of this.entries) {
      const timezone = entry.cron.options.timezone;
      result.push({
        workflowId,
        cronExpression: entry.cron.getPattern()!,
        ...(timezone ? { timezone } : {}),
        nextRun: this.heldSlot(entry)?.slot ?? nextSlotAfter(entry.cron, now),
      });
    }
    return result;
  }

  get size(): number {
    return this.entries.size;
  }

  // a fire is its own unit of work, never part of the registering trace
  private armDetached(workflowId: WorkflowId, entry: Entry): void {
    runDetached(() => this.arm(workflowId, entry, new Date(this.clock.now())));
  }

  private arm(workflowId: WorkflowId, entry: Entry, from: Date): void {
    this.disarm(entry);
    const carried = entry.carried;
    entry.carried = undefined;
    if (carried !== undefined) {
      this.wait(workflowId, entry, carried);
      return;
    }
    const slot = nextSlotAfter(entry.cron, from);
    if (slot) {
      this.wait(workflowId, entry, {
        slot,
        offset: this.drawOffset(entry, slot),
      });
    }
  }

  // drawn once per slot and kept below the gap to the next, so a held fire
  // never overtakes or skips the slot after it
  private drawOffset(entry: Entry, slot: Date): number {
    if (entry.jitterMs === 0) return 0;
    const following = nextSlotAfter(entry.cron, slot);
    const gap = following ? following.getTime() - slot.getTime() : Infinity;
    return jitterOffsetMs(Math.min(entry.jitterMs, gap), this.random);
  }

  private wait(workflowId: WorkflowId, entry: Entry, arm: Arm): void {
    entry.armed = arm;
    const delay = Math.min(
      Math.max(arm.slot.getTime() + arm.offset - this.clock.now(), 0),
      MAX_TIMER_MS,
    );
    entry.cancel = this.clock.setTimer(
      () => this.wake(workflowId, entry, arm),
      delay,
    );
  }

  private wake(workflowId: WorkflowId, entry: Entry, arm: Arm): void {
    entry.cancel = undefined;
    if (this.entries.get(workflowId) !== entry || !this.onFire) return;
    const now = new Date(this.clock.now());
    if (now.getTime() < arm.slot.getTime() + arm.offset) {
      this.wait(workflowId, entry, arm);
      return;
    }
    // a held fire's slot is already known, and its release can be further past
    // it than canonicalFireTime looks back
    const held = arm.offset > 0 || arm.carried === true;
    const fireTime = held ? arm.slot : canonicalFireTime(entry.cron, now);
    // armed before the callback, which may unregister or replace this entry;
    // a held fire re-arms from its slot, as a late release can pass the next one
    this.arm(workflowId, entry, held ? arm.slot : now);
    try {
      const result = this.onFire(
        workflowId,
        fireTime,
        held ? now.getTime() - arm.slot.getTime() : 0,
      );
      if (result instanceof Promise) {
        result.catch(() => {});
      }
    } catch {
      // a failing callback must not stop the schedule or escape the timer
    }
  }

  /** the slot whose time has come while jitter still holds its fire */
  private heldSlot(entry: Entry): Arm | undefined {
    if (entry.carried !== undefined) return entry.carried;
    const armed = entry.armed;
    return armed !== undefined && entry.cancel !== undefined &&
        armed.slot.getTime() <= this.clock.now()
      ? armed
      : undefined;
  }

  private disarm(entry: Entry): void {
    entry.cancel?.();
    entry.cancel = undefined;
  }
}

/**
 * croner's currentRun() is wall-clock, so skewed instances could both claim a
 * fire slot; pick the latest pattern match at or before now, snapping forward
 * if the timer fired early
 */
export function canonicalFireTime(cron: Cron, now?: Date): Date {
  const ref = now ?? new Date();
  const runs: Date[] = [];
  let cursor = new Date(ref.getTime() - 120_000);
  while (runs.length < 200) {
    const next = nextSlotAfter(cron, cursor);
    if (!next) break;
    runs.push(next);
    if (next.getTime() > ref.getTime()) break;
    cursor = next;
  }
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].getTime() <= ref.getTime()) {
      return runs[i];
    }
  }
  // Timer fired slightly before the scheduled second — snap forward
  // to the imminent match if it's within 2 seconds.
  const EARLY_TOLERANCE_MS = 2_000;
  for (const run of runs) {
    if (run.getTime() - ref.getTime() <= EARLY_TOLERANCE_MS) {
      return run;
    }
  }
  return ref;
}

export function effectiveSchedule(
  builtInSchedule: string | null,
  overrideSchedule: string | undefined,
): string | null {
  return overrideSchedule ?? builtInSchedule;
}

/** a zone belongs to the schedule it was written for, never to another's */
export function effectiveTimezone(
  builtInTimezone: string | undefined,
  override:
    | { readonly schedule?: string; readonly timezone?: string }
    | undefined,
): string | undefined {
  return override?.schedule !== undefined ? override.timezone : builtInTimezone;
}

export function nextFireTime(
  cronExpression: string,
  from: Date,
  timezone?: string,
): Date | null {
  try {
    return nextSlotAfter(
      new Cron(cronExpression, timezone ? { timezone } : undefined),
      from,
    );
  } catch {
    return null;
  }
}
