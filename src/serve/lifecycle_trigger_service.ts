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
import { Cron } from "croner";
import type { Definition } from "../domain/definitions/definition.ts";
import type { FiringAnchor } from "../domain/models/firing_anchor.ts";
import {
  type LifecycleDefinition,
  type LifecycleTrigger,
  triggerStates,
} from "../domain/models/lifecycle.ts";
import {
  MAX_TRIGGER_DEPTH,
  triggerId,
  triggerLabel,
} from "../domain/models/lifecycle_trigger_firing.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { nextSlotAfter } from "../domain/workflows/cron_slots.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { TimerFireClaimResult } from "./lifecycle_timer_claims.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import {
  LIFECYCLE_TIMER_REBUILD_TICKS,
  LIFECYCLE_TIMER_TICK_MS,
  type TimerFireOutcome,
} from "./lifecycle_timer_service.ts";
import { triggerFireKey } from "./lifecycle_trigger_claims.ts";
import type { ResolveTriggerTargets } from "./lifecycle_trigger_target.ts";
import type { LifecycleTriggerAuditEvent } from "./trigger_audit.ts";
import type { BehaviorRunAuthorization } from "./trigger_authorizer.ts";

const logger = getSwampLogger(["serve", "lifecycle-triggers"]);

// run ids of trigger-started runs kept for their depth; older ones count as 0
const DEPTH_MEMORY = 10_000;

export interface TriggerWatch {
  behavior: TimerBehavior;
  definition: Definition;
  /** the lifecycle that applies to this definition */
  lifecycle: LifecycleDefinition;
}

export interface TriggerFiring {
  key: string;
  behavior: TimerBehavior;
  trigger: LifecycleTrigger;
  event: string;
  depth: number;
  anchor?: FiringAnchor;
}

export interface LifecycleTriggerServiceDeps {
  /** whether this serve may fire: the leader, once its lead work started */
  leads(): boolean;
  now(): Date;
  /** behaviors whose lifecycle declares triggers, and with sources, their source types' too */
  watched(includeSources: boolean): Promise<TriggerWatch[]>;
  readRecord(behavior: TimerBehavior): Promise<VersionedLifecycleRead>;
  claim(key: string): Promise<TimerFireClaimResult>;
  release(key: string): Promise<void>;
  authorize(firing: TriggerFiring): Promise<BehaviorRunAuthorization>;
  onDenied(
    firing: TriggerFiring,
    authorization: BehaviorRunAuthorization,
  ): void;
  /** signal aborts when the service stops */
  fire(firing: TriggerFiring, signal: AbortSignal): Promise<TimerFireOutcome>;
  audit(event: LifecycleTriggerAuditEvent): void;
  reap(): Promise<number>;
  /** absent, a trigger on another type's transition never fires */
  resolveTargets?: ResolveTriggerTargets;
  /** setInterval by default */
  every?(fn: () => void, ms: number): () => void;
}

interface Observed {
  watch: TriggerWatch;
  version?: number;
  state?: string;
}

/**
 * fires lifecycle triggers on the leading serve, each at most once: it runs
 * only once its claim is written, so a lost or failed claim misses a firing
 * rather than doubling it. Events before this serve led are not fired
 */
export class LifecycleTriggerService {
  #ticks = 0;
  #built = false;
  #leadAt = 0;
  #stopping = false;
  #inFlight = false;
  #abort = new AbortController();
  #cancelEvery: (() => void) | undefined;
  #tick: Promise<void> = Promise.resolve();
  #observed = new Map<string, Observed>();
  #nextSlot = new Map<string, Date>();
  #depthByRun = new Map<string, number>();
  #retry = new Map<string, TriggerFiring>();
  #deniedAudited = new Set<string>();

  constructor(private readonly deps: LifecycleTriggerServiceDeps) {}

  async atLead(): Promise<void> {
    if (!this.deps.leads()) return;
    this.#leadAt = this.deps.now().getTime();
    this.#built = false;
    this.#observed.clear();
    this.#nextSlot.clear();
    this.#deniedAudited.clear();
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
      logger.warn`A lifecycle trigger tick failed: ${error}`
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
    if (!this.deps.leads() || this.#stopping) return;
    this.#ticks++;
    const now = this.deps.now();
    const firings = [...this.#retry.values()];
    this.#retry.clear();
    const periodic = this.#ticks % LIFECYCLE_TIMER_REBUILD_TICKS === 0;
    if (periodic || !this.#built) {
      for (const item of await this.#rebuild()) firings.push(item);
    }
    for (const item of await this.#scheduleFirings(now)) firings.push(item);
    for (let i = 0; i < firings.length && !this.#stopping; i++) {
      for (const item of await this.#fireOne(firings[i])) firings.push(item);
    }
    if (periodic) {
      try {
        await this.deps.reap();
      } catch (error) {
        logger.warn`Reaping lifecycle trigger claims failed: ${error}`;
      }
    }
  }

  async #rebuild(): Promise<TriggerFiring[]> {
    const firings: TriggerFiring[] = [];
    const next = new Map<string, Observed>();
    const watches = await this.deps.watched(
      this.deps.resolveTargets !== undefined,
    );
    for (const watch of watches) {
      const seen = await this.#observe(watch, firings);
      if (seen !== undefined) next.set(watch.behavior.id, seen);
    }
    this.#observed = next;
    this.#built = true;
    return firings;
  }

  /**
   * reads the behavior's record; a version newer than the one seen is a
   * transition, one hop deeper than causeDepth when this service's run caused it
   */
  async #observe(
    watch: TriggerWatch,
    firings: TriggerFiring[],
    causeDepth?: number,
  ): Promise<Observed | undefined> {
    const previous = this.#observed.get(watch.behavior.id);
    let read: VersionedLifecycleRead;
    try {
      read = await this.deps.readRecord(watch.behavior);
    } catch (error) {
      logger
        .warn`Reading the lifecycle record of ${watch.behavior.name} for its triggers failed: ${error}`;
      return previous;
    }
    if (read.kind === "unreadable") return previous;
    if (read.kind === "absent") return { watch };
    const seen = { watch, version: read.version, state: read.value.state };
    // a behavior first seen after the lead fires only if its record changed
    // since then, so one created while leading is not taken for an old one
    if (
      !this.#built || previous?.version === read.version ||
      (previous === undefined &&
        !(Date.parse(read.value.transitionedAt) >= this.#leadAt))
    ) {
      return seen;
    }
    // the record's runId is the gate's, not the id a run reports, so it is
    // learned here from the record a trigger run wrote
    const runId = read.value.runId;
    if (causeDepth !== undefined && runId !== undefined) {
      this.#rememberDepth(runId, causeDepth);
    }
    const depth = (causeDepth ??
      this.#depthByRun.get(runId ?? "") ?? 0) + 1;
    const event = `v${read.version}`;
    for (const trigger of watch.lifecycle.triggers ?? []) {
      if (
        !("transition" in trigger.on) ||
        trigger.on.transition.type !== undefined ||
        trigger.on.transition.to !== read.value.state
      ) {
        continue;
      }
      firings.push({
        key: triggerFireKey(watch.behavior.id, triggerId(trigger), event),
        behavior: watch.behavior,
        trigger,
        event,
        depth,
        anchor: { state: read.value.state, version: read.version },
      });
    }
    for (const item of await this.#otherTypeFirings(watch, read, depth)) {
      firings.push(item);
    }
    return seen;
  }

  async #otherTypeFirings(
    source: TriggerWatch,
    read: Extract<VersionedLifecycleRead, { kind: "read" }>,
    depth: number,
  ): Promise<TriggerFiring[]> {
    const resolve = this.deps.resolveTargets;
    if (resolve === undefined) return [];
    const firings: TriggerFiring[] = [];
    const sourceEvent = `${source.behavior.id}.v${read.version}`;
    for (const [type, triggers] of this.#triggersOn(source, read.value.state)) {
      for (const trigger of triggers) {
        const label = triggerLabel(trigger);
        let resolution;
        try {
          resolution = await resolve({
            trigger,
            targetType: type,
            source: {
              id: source.behavior.id,
              name: source.behavior.name,
              type: source.behavior.type,
              version: read.version,
              record: read.value,
              definition: source.definition,
            },
          });
        } catch (error) {
          resolution = {
            kind: "refused" as const,
            reason: "target_failed" as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (resolution.kind === "refused") {
          this.deps.audit({
            kind: "trigger_skipped",
            behaviorName: source.behavior.name,
            trigger: label,
            event: sourceEvent,
            reason: resolution.reason,
            message: resolution.message,
          });
          continue;
        }
        for (const name of resolution.missing) {
          this.deps.audit({
            kind: "trigger_skipped",
            behaviorName: name,
            trigger: label,
            event: sourceEvent,
            reason: "target_missing",
          });
        }
        for (const target of resolution.targets) {
          const watch = this.#observed.get(target.id)?.watch;
          // a target whose own lifecycle does not carry this trigger is not one
          if (
            watch === undefined ||
            !(watch.lifecycle.triggers ?? []).some((t) =>
              triggerId(t) === triggerId(trigger)
            )
          ) {
            continue;
          }
          const targetRead = await this.#readQuietly(watch);
          if (targetRead === undefined) continue;
          const state = targetRead.kind === "read"
            ? targetRead.value.state
            : watch.lifecycle.initial;
          if (!triggerStates(watch.lifecycle, trigger).includes(state)) {
            continue;
          }
          firings.push({
            key: triggerFireKey(target.id, triggerId(trigger), sourceEvent),
            behavior: watch.behavior,
            trigger,
            event: sourceEvent,
            depth,
            ...(targetRead.kind === "read"
              ? { anchor: { state, version: targetRead.version } }
              : {}),
          });
        }
      }
    }
    return firings;
  }

  #triggersOn(
    source: TriggerWatch,
    state: string,
  ): Map<string, LifecycleTrigger[]> {
    const byType = new Map<string, Map<string, LifecycleTrigger>>();
    for (const { watch } of this.#observed.values()) {
      for (const trigger of watch.lifecycle.triggers ?? []) {
        if (
          !("transition" in trigger.on) ||
          trigger.on.transition.type === undefined ||
          trigger.on.transition.to !== state ||
          !sameType(trigger.on.transition.type, source.behavior.type)
        ) {
          continue;
        }
        const triggers = byType.get(watch.behavior.type) ?? new Map();
        triggers.set(triggerId(trigger), trigger);
        byType.set(watch.behavior.type, triggers);
      }
    }
    return new Map(
      [...byType].map(([type, triggers]) => [type, [...triggers.values()]]),
    );
  }

  async #scheduleFirings(now: Date): Promise<TriggerFiring[]> {
    const firings: TriggerFiring[] = [];
    const due = new Map<string, Date | undefined>();
    for (const { watch } of [...this.#observed.values()]) {
      for (const trigger of watch.lifecycle.triggers ?? []) {
        if (!("schedule" in trigger.on)) continue;
        const slotKey = `${watch.behavior.type}\0${triggerId(trigger)}`;
        if (!due.has(slotKey)) {
          due.set(slotKey, this.#dueSlot(slotKey, trigger.on.schedule, now));
        }
        const slot = due.get(slotKey);
        if (slot === undefined) continue;
        const firing = await this.#scheduleFiring(watch, trigger, slot);
        if (firing !== undefined) firings.push(firing);
      }
    }
    return firings;
  }

  /** the slot that came due since the last tick, or undefined; a lead starts from now */
  #dueSlot(slotKey: string, schedule: string, now: Date): Date | undefined {
    let cron: Cron;
    try {
      cron = new Cron(schedule, { paused: true });
    } catch {
      return undefined;
    }
    const next = this.#nextSlot.get(slotKey);
    if (next === undefined || next.getTime() > now.getTime()) {
      if (next === undefined) {
        const first = nextSlotAfter(cron, now);
        if (first !== null) this.#nextSlot.set(slotKey, first);
      }
      return undefined;
    }
    // only the slot that came due fires; any it skipped over are missed
    const after = nextSlotAfter(cron, now);
    if (after === null) this.#nextSlot.delete(slotKey);
    else this.#nextSlot.set(slotKey, after);
    return next;
  }

  /** undefined when the record cannot be read, so the firing is not made */
  async #readQuietly(
    watch: TriggerWatch,
  ): Promise<
    Exclude<VersionedLifecycleRead, { kind: "unreadable" }> | undefined
  > {
    try {
      const read = await this.deps.readRecord(watch.behavior);
      return read.kind === "unreadable" ? undefined : read;
    } catch {
      return undefined;
    }
  }

  async #scheduleFiring(
    watch: TriggerWatch,
    trigger: LifecycleTrigger,
    slot: Date,
  ): Promise<TriggerFiring | undefined> {
    const read = await this.#readQuietly(watch);
    if (read === undefined) return undefined;
    const state = read.kind === "read"
      ? read.value.state
      : watch.lifecycle.initial;
    if (!triggerStates(watch.lifecycle, trigger).includes(state)) {
      return undefined;
    }
    const event = slot.toISOString();
    return {
      key: triggerFireKey(watch.behavior.id, triggerId(trigger), event),
      behavior: watch.behavior,
      trigger,
      event,
      depth: 1,
      // the state it was found in, so a move before the run makes it stale
      ...(read.kind === "read"
        ? { anchor: { state, version: read.version } }
        : {}),
    };
  }

  /** returns the firings a transition this run made starts */
  async #fireOne(firing: TriggerFiring): Promise<TriggerFiring[]> {
    const base = {
      behaviorName: firing.behavior.name,
      trigger: triggerLabel(firing.trigger),
      event: firing.event,
    };
    if (firing.depth > MAX_TRIGGER_DEPTH) {
      this.deps.audit({
        kind: "trigger_skipped",
        ...base,
        reason: "trigger_chain_too_deep",
      });
      return [];
    }
    // before the claim, so a denied firing holds no claim
    const authorization = await this.deps.authorize(firing);
    if (!authorization.allowed) {
      if (!this.#deniedAudited.has(firing.key)) {
        this.#deniedAudited.add(firing.key);
        this.deps.onDenied(firing, authorization);
      }
      return [];
    }
    let claim: TimerFireClaimResult | "failed";
    try {
      claim = await this.deps.claim(firing.key);
    } catch (error) {
      logger.warn`Claiming lifecycle trigger ${firing.key} failed: ${error}`;
      claim = "failed";
    }
    if (claim !== "claimed") {
      this.deps.audit({
        kind: "trigger_skipped",
        ...base,
        reason: claim === "lost" ? "claimed" : "claim_failed",
      });
      return [];
    }
    const outcome = await this.deps.fire(firing, this.#abort.signal);
    if (outcome.kind === "retry") {
      logger
        .warn`Lifecycle trigger ${firing.key} did not start, trying again: ${outcome.error}`;
      try {
        await this.deps.release(firing.key);
        this.#retry.set(firing.key, firing);
      } catch (error) {
        // a claim that stays held must not be run again
        logger
          .warn`Releasing lifecycle trigger claim ${firing.key} failed: ${error}`;
      }
      return [];
    }
    if (outcome.kind === "skipped") {
      this.deps.audit({
        kind: "trigger_skipped",
        ...base,
        reason: outcome.reason,
      });
      return [];
    }
    this.deps.audit({
      kind: "trigger_fired",
      ...base,
      run: firing.trigger.run,
      depth: firing.depth,
      runId: outcome.runId,
      ...(outcome.kind === "failed" ? { errorCode: outcome.errorCode } : {}),
    });
    const watch = this.#observed.get(firing.behavior.id)?.watch;
    if (watch === undefined) return [];
    const follow: TriggerFiring[] = [];
    const seen = await this.#observe(watch, follow, firing.depth);
    if (seen !== undefined) this.#observed.set(watch.behavior.id, seen);
    return follow;
  }

  #rememberDepth(runId: string, depth: number): void {
    this.#depthByRun.set(runId, depth);
    if (this.#depthByRun.size > DEPTH_MEMORY) {
      const oldest = this.#depthByRun.keys().next().value;
      if (oldest !== undefined) this.#depthByRun.delete(oldest);
    }
  }
}

function sameType(a: string, b: string): boolean {
  try {
    return ModelType.create(a).normalized === ModelType.create(b).normalized;
  } catch {
    return false;
  }
}
