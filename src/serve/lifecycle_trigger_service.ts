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
import type { RecordedTransition } from "../domain/models/lifecycle_runs.ts";
import {
  type LifecycleChain,
  type LifecycleDefinition,
  type LifecycleTrigger,
  signalTriggerPosition,
  triggerStates,
} from "../domain/models/lifecycle.ts";
import {
  type LifecycleExpressionRoot,
  lifecycleExpressionRoot,
} from "../domain/models/lifecycle_requires.ts";
import {
  MAX_TRIGGER_DEPTH,
  triggerId,
  triggerLabel,
} from "../domain/models/lifecycle_trigger_firing.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { SignalSendOutcome } from "../domain/models/signal_sender.ts";
import { nextSlotAfter } from "../domain/workflows/cron_slots.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { withDeadline } from "../infrastructure/persistence/datastore_format_marker_reader.ts";
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";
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

/** how far before taking the lead the first look fires transitions */
export const LIFECYCLE_TRIGGER_LOOKBACK_MS = 15 * 60 * 1000;

/** record versions one behavior offers per look; the newest are kept */
export const MAX_VERSIONS_PER_LOOK = 50;

/** waits before each further send of a signal that did not leave, cut short at the lookback's end */
export const SIGNAL_RETRY_DELAYS_MS: readonly number[] = [
  30_000,
  60_000,
  2 * 60_000,
  4 * 60_000,
  7 * 60_000,
];

/** bounds each step that reads before unsent signals are reported, so a stalled store hides none */
export const UNSENT_READ_LIMIT_MS = 2_000;

export interface TriggerWatch {
  behavior: TimerBehavior;
  definition: Definition;
  /** the lifecycle that applies to this definition */
  lifecycle: LifecycleDefinition;
}

export interface TriggerDeclarations {
  /** types whose own or attached lifecycle has triggers, with or without behaviors */
  types: ReadonlySet<string>;
  /** the run triggers on another type's transition, by that type, then by the type declaring them */
  onOtherType: ReadonlyMap<string, ReadonlyMap<string, LifecycleTrigger[]>>;
}

export const NO_DECLARATIONS: TriggerDeclarations = {
  types: new Set(),
  onOtherType: new Map(),
};

export function triggerDeclarations(
  declared: Iterable<readonly [string, readonly LifecycleTrigger[]]>,
): TriggerDeclarations {
  const types = new Set<string>();
  const onOtherType = new Map<string, Map<string, LifecycleTrigger[]>>();
  for (const [type, triggers] of declared) {
    if (triggers.length > 0) types.add(type);
    for (const trigger of triggers) {
      // a target names behaviors, and a signal goes to a workflow
      if (!("transition" in trigger.on) || trigger.signal !== undefined) {
        continue;
      }
      const source = normalizedType(trigger.on.transition.type);
      if (source === undefined) continue;
      const byType = onOtherType.get(source) ?? new Map();
      const known: LifecycleTrigger[] = byType.get(type) ?? [];
      if (known.some((t) => triggerId(t) === triggerId(trigger))) continue;
      byType.set(type, [...known, trigger]);
      onOtherType.set(source, byType);
    }
  }
  return { types, onOtherType };
}

export interface TriggerFiring {
  key: string;
  behavior: TimerBehavior;
  trigger: LifecycleTrigger;
  event: string;
  depth: number;
  chainId: string;
  /** the behavior's record version that fired; for any other event, its current record */
  lifecycle: LifecycleExpressionRoot;
  /** never set for a signal, which does not change the behavior */
  anchor?: FiringAnchor;
  /** how often its signal was tried and did not leave */
  unsent?: number;
  /** signalTriggerPosition as it was made, so each further send keeps its idempotency key */
  signalPosition?: number;
}

/** a signal nobody received, or one still unsent as serve stopped */
export interface LifecycleSignalLostEvent {
  kind: "lifecycle_signal_lost";
  behaviorName: string;
  trigger: string;
  event: string;
  workflow: string;
  key: string;
  code: string;
  message?: string;
  /** set while a serve that leads before this time can still send it */
  sendableUntil?: string;
}

interface SignalFireResult {
  workflow: string;
  key: string;
  scope?: string;
  result: SignalSendOutcome;
}

interface UnsentSignal {
  firing: TriggerFiring;
  last: SignalFireResult;
}

export type TriggerFireOutcome =
  | TimerFireOutcome
  /** final: a refusal here keeps its claim, so it is not sent again */
  | ({ kind: "signalled" } & SignalFireResult)
  /** refused for a cause that may pass, so sent again until its tries run out */
  | ({ kind: "unsent" } & SignalFireResult);

export type TriggerAuthorizationDecision =
  | { readonly allowed: true }
  | BehaviorRunAuthorization;

export interface LifecycleTriggerServiceDeps {
  /** whether this serve may fire: the leader, once its lead work started */
  leads(): boolean;
  now(): Date;
  /** behaviors whose lifecycle declares triggers, and with sources, their source types' too */
  watched(includeSources: boolean): Promise<TriggerWatch[]>;
  /** one behavior, read without listing any other; undefined when it has no valid lifecycle or is not there */
  watchOf(type: string, id: string): Promise<TriggerWatch | undefined>;
  /** what the types watched() loaded declare */
  declarations(): TriggerDeclarations;
  readRecord(behavior: TimerBehavior): Promise<VersionedLifecycleRead>;
  /** every version of the behavior's lifecycle record, ascending */
  readVersions(behavior: TimerBehavior): Promise<number[]>;
  readVersion(
    behavior: TimerBehavior,
    version: number,
  ): Promise<VersionedLifecycleRead>;
  claim(key: string): Promise<TimerFireClaimResult>;
  release(key: string): Promise<void>;
  /** reads the claim and never takes it */
  isClaimed(key: string, signal: AbortSignal): Promise<boolean>;
  authorize(firing: TriggerFiring): Promise<TriggerAuthorizationDecision>;
  onDenied(
    firing: TriggerFiring,
    authorization: BehaviorRunAuthorization,
  ): void;
  /** signal aborts when the service stops */
  fire(firing: TriggerFiring, signal: AbortSignal): Promise<TriggerFireOutcome>;
  audit(event: LifecycleTriggerAuditEvent): void;
  /** told of each signal the log warns is lost or left unsent */
  onSignalLost?(event: LifecycleSignalLostEvent): void;
  reap(): Promise<number>;
  /** absent, a trigger on another type's transition never fires */
  resolveTargets?: ResolveTriggerTargets;
  /** setInterval by default */
  every?(fn: () => void, ms: number): () => void;
  /** LIFECYCLE_TRIGGER_LOOKBACK_MS by default */
  lookbackMs?: number;
  /** UNSENT_READ_LIMIT_MS by default */
  unsentReadLimitMs?: number;
  /** absent, a chain's repeats are not counted */
  countRepeat?(firing: TriggerFiring): Promise<ChainRepeat>;
}

export type ChainRepeat = "allowed" | "repeated";

type RecordVersion = Extract<VersionedLifecycleRead, { kind: "read" }>;

interface Observed {
  watch: TriggerWatch;
  version?: number;
  state?: string;
}

/**
 * fires lifecycle triggers on the leading serve, each at most once: it runs
 * only once its claim is written, so a lost or failed claim misses a firing
 * rather than doubling it. Events from before the lookback are not fired
 */
export class LifecycleTriggerService {
  #ticks = 0;
  #built = false;
  /** undefined until this serve first leads */
  #leadAt: number | undefined;
  #stopping = false;
  #inFlight = false;
  #abort = new AbortController();
  #cancelEvery: (() => void) | undefined;
  #tick: Promise<void> = Promise.resolve();
  #observed = new Map<string, Observed>();
  // the latest rebuild's watches and the targets found since, so a look mid-rebuild finds every target
  #watching = new Map<string, TriggerWatch>();
  #declarations = NO_DECLARATIONS;
  #nextSlot = new Map<string, Date>();
  #retry = new Map<string, TriggerFiring>();
  // what the tick has still to fire; a tick that is cut short leaves the rest here
  #pending: TriggerFiring[] = [];
  #waiting = new Map<
    string,
    UnsentSignal & { dueAt: number; giveUpAt: number }
  >();
  #deniedAudited = new Set<string>();
  // by behavior id, with the version seen when this serve recorded its transition
  #marked = new Map<string, { type: string; version: number | undefined }>();
  readonly #lookbackMs: number;
  readonly #unsentReadLimitMs: number;

  constructor(private readonly deps: LifecycleTriggerServiceDeps) {
    this.#unsentReadLimitMs = deps.unsentReadLimitMs ?? UNSENT_READ_LIMIT_MS;
    this.#lookbackMs = deps.lookbackMs ?? LIFECYCLE_TRIGGER_LOOKBACK_MS;
    // a claim reaped inside the lookback would let a lead fire its event again
    if (this.#lookbackMs >= FIRE_CLAIM_TTL_MS) {
      throw new Error(
        `The lifecycle trigger lookback (${this.#lookbackMs} ms) must be shorter than the fire claim TTL (${FIRE_CLAIM_TTL_MS} ms)`,
      );
    }
  }

  async atLead(): Promise<void> {
    if (this.#stopping || !this.deps.leads()) return;
    await this.#refuseUnsentSlots();
    // stop reports what is still unsent, so it must not be cleared under it
    if (this.#stopping) return;
    this.#leadAt = this.deps.now().getTime();
    this.#built = false;
    this.#observed.clear();
    this.#nextSlot.clear();
    this.#deniedAudited.clear();
    this.#marked.clear();
    // the lookback offers these again, as it does what another leader left
    this.#waiting.clear();
    this.#pending = [];
    await this.tick();
  }

  /** the types with triggers at its last look; null until the first one after taking the lead */
  get watchedTypes(): ReadonlySet<string> | null {
    return this.#built ? this.#declarations.types : null;
  }

  /** a transition this serve recorded: the behavior is observed on the next tick */
  noteTransition({ type, modelId }: RecordedTransition): void {
    if (this.#marked.has(modelId)) return;
    this.#marked.set(modelId, {
      type,
      version: this.#observed.get(modelId)?.version,
    });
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
    this.#refuseWaitingSlots();
    const unsent: UnsentSignal[] = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const firings of [this.#retry.values(), this.#pending]) {
      for (const firing of firings) {
        unsent.push({ firing, last: neverSent(firing) });
      }
    }
    this.#retry.clear();
    this.#pending = [];
    await this.#reportUnsent(unsent);
    // after the report, so a look that stalls hides nothing already known
    const found = await this.#lastLook();
    await this.#reportUnsent(
      found.map((firing) => ({ firing, last: neverSent(firing) })),
    );
  }

  /** the signals that came due since the last tick, which no tick will offer now */
  async #lastLook(): Promise<TriggerFiring[]> {
    const found: TriggerFiring[] = [];
    if (!this.deps.leads()) return found;
    try {
      await withDeadline(async () => {
        // so no other type's run trigger is offered, nor an unseen behavior looked up
        this.#declarations = NO_DECLARATIONS;
        for (const [id, seen] of this.#observed) {
          const watch = signalsOnly(seen.watch);
          if (watch === undefined) this.#observed.delete(id);
          else this.#observed.set(id, { ...seen, watch });
        }
        // slots first, since no later leader offers them
        await this.#scheduleFirings(this.deps.now(), found);
        await this.#observeMarked(found);
        for (const each of await this.deps.watched(false)) {
          const watch = signalsOnly(each);
          if (watch !== undefined) await this.#observe(watch, found);
        }
      }, this.#unsentReadLimitMs);
    } catch (error) {
      logger
        .warn`The last look for lifecycle signals before serve stopped did not finish, so some may go unreported: ${error}`;
    }
    // a look past its limit may still be adding to found
    return [...found];
  }

  async tick(): Promise<void> {
    if (this.#stopping) return;
    if (!this.deps.leads()) {
      await this.#refuseUnsentSlots();
      return;
    }
    this.#ticks++;
    const now = this.deps.now();
    // the lead may arrive after atLead ran, and without it every version looks new
    this.#leadAt ??= now.getTime();
    for (const firing of this.#retry.values()) this.#pending.push(firing);
    this.#retry.clear();
    for (const [key, { firing, dueAt }] of [...this.#waiting]) {
      if (dueAt > now.getTime()) continue;
      this.#waiting.delete(key);
      this.#pending.push(firing);
    }
    const periodic = this.#ticks % LIFECYCLE_TIMER_REBUILD_TICKS === 0;
    if (periodic || !this.#built) {
      for (const item of await this.#rebuild()) this.#pending.push(item);
    } else {
      await this.#observeMarked(this.#pending);
    }
    await this.#scheduleFirings(now, this.#pending);
    while (!this.#stopping) {
      const firing = this.#pending.shift();
      if (firing === undefined) break;
      for (const item of await this.#fireOne(firing)) this.#pending.push(item);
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
    this.#marked.clear();
    const next = new Map<string, Observed>();
    const watches = await this.deps.watched(
      this.deps.resolveTargets !== undefined,
    );
    this.#watching = new Map(watches.map((w) => [w.behavior.id, w]));
    this.#declarations = this.deps.declarations();
    for (const watch of watches) {
      const seen = await this.#observe(watch, firings);
      if (seen !== undefined) next.set(watch.behavior.id, seen);
    }
    this.#observed = next;
    this.#built = true;
    return firings;
  }

  // a mark stays until the record moves, since the run's unit may not have committed
  async #observeMarked(firings: TriggerFiring[]): Promise<void> {
    for (const [id, marked] of [...this.#marked]) {
      let watch = this.#observed.get(id)?.watch;
      if (watch === undefined) {
        if (!this.#concerns(marked.type)) {
          this.#marked.delete(id);
          continue;
        }
        try {
          watch = await this.deps.watchOf(marked.type, id);
        } catch (error) {
          logger
            .warn`Finding behavior ${id} of ${marked.type} for its lifecycle triggers failed: ${error}`;
        }
        // the mark stays for the next tick, until a rebuild clears it
        if (watch === undefined) continue;
      }
      const seen = await this.#observe(watch, firings);
      if (seen === undefined) continue;
      this.#observed.set(id, seen);
      if (seen.version !== marked.version) this.#marked.delete(id);
    }
  }

  /** whether a transition of this type can fire any trigger */
  #concerns(type: string): boolean {
    const { types, onOtherType } = this.#declarations;
    const normalized = normalizedType(type);
    if (normalized === undefined) return false;
    return types.has(normalized) ||
      (this.deps.resolveTargets !== undefined && onOtherType.has(normalized));
  }

  /** reads the behavior's record; each version newer than the one seen is a transition */
  async #observe(
    watch: TriggerWatch,
    firings: TriggerFiring[],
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
    if (previous?.version !== undefined && previous.version >= read.version) {
      return seen;
    }
    let versions: RecordVersion[];
    if (previous !== undefined) {
      versions = await this.#versionsAfter(watch, read, previous.version ?? 0);
    } else {
      // only the first look reaches before the lead; a behavior seen later fires from the lead on
      const leadAt = this.#leadAt ?? this.deps.now().getTime();
      const cutoff = this.#built ? leadAt : leadAt - this.#lookbackMs;
      versions = await this.#versionsSince(watch, read, cutoff);
    }
    for (const version of versions) {
      await this.#offer(watch, version, read.version, firings);
    }
    return seen;
  }

  async #offer(
    watch: TriggerWatch,
    read: RecordVersion,
    latest: number,
    firings: TriggerFiring[],
  ): Promise<void> {
    // a record no trigger run wrote, an older binary's included, starts a chain
    const chain = read.value.chain
      ? { id: read.value.chain.id, depth: read.value.chain.depth + 1 }
      : { id: `${watch.behavior.id}:v${read.version}`, depth: 1 };
    const event = `v${read.version}`;
    for (const trigger of watch.lifecycle.triggers ?? []) {
      if (
        !("transition" in trigger.on) ||
        trigger.on.transition.type !== undefined ||
        trigger.on.transition.to !== read.value.state
      ) {
        continue;
      }
      const signals = trigger.signal !== undefined;
      // the gate would refuse its anchor: the behavior has moved on
      if (!signals && read.version !== latest) {
        this.deps.audit({
          kind: "trigger_skipped",
          behaviorName: watch.behavior.name,
          trigger: triggerLabel(trigger),
          event,
          reason: "stale",
        });
        continue;
      }
      firings.push({
        key: triggerFireKey(watch.behavior.id, triggerId(trigger), event),
        behavior: watch.behavior,
        trigger,
        event,
        depth: chain.depth,
        chainId: chain.id,
        lifecycle: lifecycleExpressionRoot(read.value.state, read.value),
        ...(signals
          ? { signalPosition: signalTriggerPosition(watch.lifecycle, trigger) }
          : { anchor: { state: read.value.state, version: read.version } }),
      });
    }
    for (const item of await this.#otherTypeFirings(watch, read, chain)) {
      firings.push(item);
    }
  }

  /** the versions after the one seen, oldest first, the newest at most */
  async #versionsAfter(
    watch: TriggerWatch,
    latest: RecordVersion,
    after: number,
  ): Promise<RecordVersion[]> {
    const listed = await this.#listVersions(watch, latest.version);
    const newer = listed.filter((v) => v > after);
    const kept = newer.slice(-MAX_VERSIONS_PER_LOOK);
    if (kept.length < newer.length) {
      this.#auditSkipped(watch, newer.slice(0, newer.length - kept.length));
    }
    const versions: RecordVersion[] = [];
    for (const version of kept) {
      const read = version === latest.version
        ? latest
        : await this.#readVersionQuietly(watch, version);
      if (read !== undefined) versions.push(read);
    }
    return versions;
  }

  /** versions transitioned since cutoff, oldest first; reads back no further than it */
  async #versionsSince(
    watch: TriggerWatch,
    latest: RecordVersion,
    cutoff: number,
  ): Promise<RecordVersion[]> {
    if (!inWindow(latest, cutoff)) return [];
    const listed = await this.#listVersions(watch, latest.version);
    const kept: RecordVersion[] = [];
    let i = listed.length - 1;
    for (; i >= 0 && kept.length < MAX_VERSIONS_PER_LOOK; i--) {
      const read = listed[i] === latest.version
        ? latest
        : await this.#readVersionQuietly(watch, listed[i]);
      if (read === undefined) continue;
      if (!inWindow(read, cutoff)) return kept.reverse();
      kept.push(read);
    }
    if (i >= 0) {
      const oldest = await this.#oldestInWindow(watch, listed, i, cutoff);
      if (oldest !== undefined) {
        this.#auditSkipped(watch, listed.slice(oldest, i + 1));
      }
    }
    return kept.reverse();
  }

  // binary search, so it assumes transitionedAt rises with the version
  async #oldestInWindow(
    watch: TriggerWatch,
    listed: number[],
    last: number,
    cutoff: number,
  ): Promise<number | undefined> {
    const within = async (index: number) => {
      const read = await this.#readVersionQuietly(watch, listed[index]);
      // an unreadable version is counted as skipped rather than lost silently
      return read === undefined || inWindow(read, cutoff);
    };
    if (!(await within(last))) return undefined;
    let low = 0;
    let high = last;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (await within(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  /** ascending versions up to latest; on a failed list, only the latest */
  async #listVersions(watch: TriggerWatch, latest: number): Promise<number[]> {
    let listed: number[];
    try {
      listed = await this.deps.readVersions(watch.behavior);
    } catch (error) {
      logger
        .warn`Listing the lifecycle record versions of ${watch.behavior.name} failed, so only its latest is offered: ${error}`;
      return [latest];
    }
    const upTo = [...new Set(listed)].filter((v) => v < latest)
      .sort((a, b) => a - b);
    upTo.push(latest);
    return upTo;
  }

  async #readVersionQuietly(
    watch: TriggerWatch,
    version: number,
  ): Promise<RecordVersion | undefined> {
    try {
      const read = await this.deps.readVersion(watch.behavior, version);
      if (read.kind === "read") return read;
    } catch (error) {
      logger
        .warn`Reading version ${version} of the lifecycle record of ${watch.behavior.name} failed: ${error}`;
    }
    return undefined;
  }

  #auditSkipped(watch: TriggerWatch, versions: number[]): void {
    if (watch.lifecycle.triggers?.some((t) => t.signal !== undefined)) {
      logger
        .warn`Lifecycle signals may be lost for ${watch.behavior.name}: ${versions.length} transitions past the limit for one look were not offered`;
    }
    this.deps.audit({
      kind: "versions_skipped",
      behaviorName: watch.behavior.name,
      from: versions[0],
      to: versions[versions.length - 1],
      count: versions.length,
    });
  }

  async #otherTypeFirings(
    source: TriggerWatch,
    read: RecordVersion,
    chain: LifecycleChain,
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
          let watch = this.#watching.get(target.id);
          if (watch === undefined) {
            try {
              watch = await this.deps.watchOf(type, target.id);
            } catch (error) {
              // the source's version counts as seen, so this firing is not offered again
              this.deps.audit({
                kind: "trigger_skipped",
                behaviorName: target.name,
                trigger: label,
                event: sourceEvent,
                reason: "target_failed",
                message: error instanceof Error ? error.message : String(error),
              });
              continue;
            }
            if (watch !== undefined) this.#watching.set(target.id, watch);
          }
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
            depth: chain.depth,
            chainId: chain.id,
            lifecycle: lifecycleExpressionRoot(
              state,
              targetRead.kind === "read" ? targetRead.value : undefined,
            ),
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
  ): Array<[string, LifecycleTrigger[]]> {
    const type = normalizedType(source.behavior.type);
    const byType = type === undefined
      ? undefined
      : this.#declarations.onOtherType.get(type);
    return [...byType ?? []].map(([target, triggers]) => [
      target,
      triggers.filter((t) =>
        "transition" in t.on && t.on.transition.to === state
      ),
    ]);
  }

  async #scheduleFirings(now: Date, firings: TriggerFiring[]): Promise<void> {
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
      chainId: `${watch.behavior.id}:${event}`,
      lifecycle: lifecycleExpressionRoot(
        state,
        read.kind === "read" ? read.value : undefined,
      ),
      ...(trigger.signal === undefined ? {} : {
        signalPosition: signalTriggerPosition(watch.lifecycle, trigger),
      }),
      // the state it was found in, so a move before the run makes it stale
      ...(read.kind === "read" && trigger.signal === undefined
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
      this.#warnLost(firing, "trigger_chain_too_deep");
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
      if (claim !== "lost") this.#warnLost(firing, "claim_failed");
      return [];
    }
    if (await this.#repeated(firing)) {
      this.deps.audit({
        kind: "trigger_skipped",
        ...base,
        reason: "trigger_chain_repeated",
      });
      this.#warnLost(firing, "trigger_chain_repeated");
      return [];
    }
    const outcome = await this.deps.fire(firing, this.#abort.signal);
    if (outcome.kind === "retry") {
      if (this.#stopping) {
        logger
          .warn`Lifecycle trigger ${firing.key} did not start before serve stopped: ${outcome.error}`;
      } else {
        logger
          .warn`Lifecycle trigger ${firing.key} did not start, trying again: ${outcome.error}`;
      }
      try {
        await this.deps.release(firing.key);
        this.#retry.set(firing.key, firing);
      } catch (error) {
        // a claim that stays held must not be run again
        logger
          .warn`Releasing lifecycle trigger claim ${firing.key} failed: ${error}`;
        if (firing.trigger.signal !== undefined) {
          this.#auditSignal(firing, neverSent(firing));
        }
      }
      return [];
    }
    if (outcome.kind === "unsent" && await this.#sendLater(firing, outcome)) {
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
    if (outcome.kind === "signalled" || outcome.kind === "unsent") {
      const { kind: _kind, ...sent } = outcome;
      this.#auditSignal(firing, sent);
      return [];
    }
    this.deps.audit({
      kind: "trigger_fired",
      ...base,
      run: firing.trigger.run!,
      depth: firing.depth,
      runId: outcome.runId,
      ...(outcome.kind === "failed" ? { errorCode: outcome.errorCode } : {}),
    });
    const watch = this.#observed.get(firing.behavior.id)?.watch;
    if (watch === undefined) return [];
    const follow: TriggerFiring[] = [];
    const seen = await this.#observe(watch, follow);
    if (seen !== undefined) this.#observed.set(watch.behavior.id, seen);
    return follow;
  }

  /** false once its tries or its time are spent, or while its claim cannot be released */
  async #sendLater(
    firing: TriggerFiring,
    { workflow, key, scope, result }: SignalFireResult,
  ): Promise<boolean> {
    const unsent = (firing.unsent ?? 0) + 1;
    const delay = SIGNAL_RETRY_DELAYS_MS[unsent - 1];
    if (delay === undefined) return false;
    const now = this.deps.now().getTime();
    const giveUpAt = this.#giveUpAt(firing);
    if (!(now < giveUpAt)) return false;
    try {
      await this.deps.release(firing.key);
    } catch (error) {
      logger
        .warn`Releasing lifecycle trigger claim ${firing.key} failed: ${error}`;
      return false;
    }
    this.#waiting.set(firing.key, {
      firing: { ...firing, unsent },
      dueAt: Math.min(now + delay, giveUpAt),
      giveUpAt,
      last: {
        workflow,
        key,
        ...(scope === undefined ? {} : { scope }),
        result,
      },
    });
    if (result.outcome === "refused") {
      logger
        .debug`Lifecycle signal ${firing.key} did not leave, trying again: ${result.code} ${result.message}`;
    }
    return true;
  }

  // measured from the event, as the lookback is, so a new leader gives up no sooner
  #giveUpAt(firing: TriggerFiring): number {
    return Date.parse(
      "schedule" in firing.trigger.on
        ? firing.event
        : firing.lifecycle.since ?? "",
    ) + this.#lookbackMs;
  }

  // no leader offers a past slot again, so one still unsent would go unrecorded
  #refuseWaitingSlots(): void {
    for (const [key, { firing, last }] of [...this.#waiting]) {
      if (!("schedule" in firing.trigger.on)) continue;
      this.#waiting.delete(key);
      this.#auditSignal(firing, last);
    }
  }

  async #refuseUnsentSlots(): Promise<void> {
    this.#refuseWaitingSlots();
    const slots = this.#pending.filter((f) => "schedule" in f.trigger.on);
    if (slots.length === 0) return;
    this.#pending = this.#pending.filter((f) => !("schedule" in f.trigger.on));
    await this.#reportUnsent(
      slots.map((firing) => ({ firing, last: neverSent(firing) })),
    );
  }

  /** a transition's signal is sendable until its lookback ends; any other is refused */
  async #reportUnsent(unsent: UnsentSignal[]): Promise<void> {
    for (const { firing, last } of await this.#unclaimedSignals(unsent)) {
      const giveUpAt = this.#giveUpAt(firing);
      if (
        "schedule" in firing.trigger.on ||
        !(this.deps.now().getTime() < giveUpAt)
      ) {
        this.#auditSignal(firing, last);
        continue;
      }
      const code = last.result.outcome === "refused" ? last.result.code : "";
      this.#warnUnsent(firing, code, giveUpAt);
    }
  }

  /** an event may be delivered already, by this serve or a newer leader, and only its claim tells */
  async #unclaimedSignals(unsent: UnsentSignal[]): Promise<UnsentSignal[]> {
    const signals = unsent.filter((u) => u.firing.trigger.signal !== undefined);
    const claims = await Promise.allSettled(
      signals.map(({ firing }) =>
        withDeadline(
          (signal) => this.deps.isClaimed(firing.key, signal),
          this.#unsentReadLimitMs,
        )
      ),
    );
    // an unreadable claim is reported, since a false warning costs less than silence
    return signals.filter((_, i) => {
      const claim = claims[i];
      return claim.status === "rejected" || !claim.value;
    });
  }

  #auditSignal(firing: TriggerFiring, sent: SignalFireResult): void {
    this.deps.audit({
      kind: "trigger_signalled",
      behaviorName: firing.behavior.name,
      trigger: triggerLabel(firing.trigger),
      event: firing.event,
      depth: firing.depth,
      ...sent,
    });
    if (sent.result.outcome === "refused") {
      this.#warnLost(firing, sent.result.code, sent.result.message);
    }
  }

  // audit is off by default, so a signal nobody receives is also logged
  #warnLost(firing: TriggerFiring, code: string, message?: string): void {
    if (firing.trigger.signal === undefined) return;
    const { name } = firing.behavior;
    const label = triggerLabel(firing.trigger);
    if (message === undefined) {
      logger
        .warn`Lifecycle signal lost for ${name}, ${label} at ${firing.event}: ${code}`;
    } else {
      logger
        .warn`Lifecycle signal lost for ${name}, ${label} at ${firing.event}: ${code}, ${message}`;
    }
    this.#tellLost(firing, code, message === undefined ? {} : { message });
  }

  #warnUnsent(firing: TriggerFiring, code: string, giveUpAt: number): void {
    const until = new Date(giveUpAt).toISOString();
    const { name } = firing.behavior;
    const label = triggerLabel(firing.trigger);
    if (code === "aborted") {
      logger
        .warn`Lifecycle signal for ${name}, ${label} at ${firing.event}, was not sent before serve stopped: it is lost unless a serve leads before ${until}`;
    } else {
      logger
        .warn`Lifecycle signal for ${name}, ${label} at ${firing.event}, was still waiting to be sent again after ${code}: it is lost unless a serve leads before ${until}`;
    }
    this.#tellLost(firing, code, { sendableUntil: until });
  }

  #tellLost(
    firing: TriggerFiring,
    code: string,
    detail: Pick<LifecycleSignalLostEvent, "message" | "sendableUntil">,
  ): void {
    const { signal } = firing.trigger;
    if (signal === undefined) return;
    this.deps.onSignalLost?.({
      kind: "lifecycle_signal_lost",
      behaviorName: firing.behavior.name,
      trigger: triggerLabel(firing.trigger),
      event: firing.event,
      workflow: signal.workflow,
      key: signal.key,
      code,
      ...detail,
    });
  }

  // an outage of the counter never stops a firing that holds its claim
  async #repeated(firing: TriggerFiring): Promise<boolean> {
    if (this.deps.countRepeat === undefined) return false;
    try {
      return await this.deps.countRepeat(firing) === "repeated";
    } catch (error) {
      logger
        .warn`Counting lifecycle trigger ${firing.key} in its chain failed, so it fires anyway: ${error}`;
      return false;
    }
  }
}

function neverSent({ trigger }: TriggerFiring): SignalFireResult {
  return {
    workflow: trigger.signal?.workflow ?? "",
    key: trigger.signal?.key ?? "",
    result: {
      outcome: "refused",
      code: "aborted",
      message: "Serve stopped, or lost the lead, before sending it.",
    },
  };
}

/** undefined when it has none; dropping the run triggers changes no signalTriggerPosition */
function signalsOnly(watch: TriggerWatch): TriggerWatch | undefined {
  const triggers = watch.lifecycle.triggers?.filter((t) =>
    t.signal !== undefined
  );
  if (triggers === undefined || triggers.length === 0) return undefined;
  return { ...watch, lifecycle: { ...watch.lifecycle, triggers } };
}

function inWindow(read: RecordVersion, cutoff: number): boolean {
  return Date.parse(read.value.transitionedAt) >= cutoff;
}

function normalizedType(type: string | undefined): string | undefined {
  if (type === undefined) return undefined;
  try {
    return ModelType.create(type).normalized;
  } catch {
    return undefined;
  }
}
