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
 * the lease holder leads, others follow and retry the lease. A leader that
 * loses it shuts down and restarts as a fresh follower so no leader state
 * carries over. The lease and fence alone decide who commits.
 */

import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { withRootSpan, withSpan } from "../infrastructure/tracing/tracer.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  parseServeLeader,
  serializeServeLeader,
  SERVE_LEADER_KEY,
  type ServeLeader,
} from "../domain/datastore_v3/serve_leader.ts";
import { SERVE_WRITER_LEASE_TTL_MS } from "../domain/datastore_v3/writer_lease.ts";

const logger = getSwampLogger(["serve", "leadership"]);

export const DEFAULT_LEADERSHIP_TICK_MS = 10_000;

/**
 * Past the old lease's computed expiry before a follower tries it: take()
 * judges expiry strictly, and an early try that loses restores as a follower.
 */
const LEASE_EXPIRY_MARGIN_MS = 1_000;

/** past it, a leader that never let go is ticked as before */
export const AWAIT_NEW_LEADER_MS = 120_000;

const AWAITING_LEASE_TRY_MS = 1_000;

/** a step of a promotion that waits on the old leader's feed gives way after it */
const PROMOTION_FEED_STOP_MS = 5_000;

/**
 * A restore runs to its end, since take() would only redo it; past the
 * holder's lapse by this much it is taken for hung and aborted.
 */
export const REFRESH_PAST_LAPSE_MS = 60_000;

/** a busy take's copy work begins before any lapse, so its hang bound is longer */
export const FOLLOW_HUNG_AFTER_MS = 2 * REFRESH_PAST_LAPSE_MS;

/**
 * How long a follower's copy may go without a refresh before it stops
 * answering reads: three ticks, so a revoked grant stops allowing reads on a
 * follower within it.
 */
export const DEFAULT_FOLLOWER_STALE_AFTER_MS = 3 * DEFAULT_LEADERSHIP_TICK_MS;

/**
 * a later silence of the same leader this soon after a silence restore is
 * held while its holder renews: one restore per window, not one per silence
 */
export const SILENCE_RESTORE_WINDOW_MS = 300_000;

/** one renewal of serve's writer lease, at a third of its TTL, plus slack */
export const SILENCE_RENEWAL_RECHECK_MS =
  Math.floor(SERVE_WRITER_LEASE_TTL_MS / 3) + 1_000;

export type ServeRole = "leader" | "follower";

/** one step of a promoted node's leader work, under the takeover's span */
export function withLeadStepSpan(
  what: string,
  step: () => Promise<void>,
): Promise<void> {
  return withSpan(
    "swamp.serve.lead.step",
    { "swamp.serve.lead.step.name": what },
    step,
  );
}

export interface LeadershipLease {
  holdsCurrent(): boolean;
  fence(): number | undefined;
  /**
   * `follow`, when given, bounds the copy work a busy lease leaves; the lease
   * decision itself is never cut short
   */
  take(follow?: AbortSignal): Promise<"writer" | "follower">;
  /**
   * whether the store confirmed the lease within its TTL; false asks for a
   * renewal. Absent, a held lease is taken as confirmed.
   */
  confirmed?(): boolean;
  /**
   * the highest fence whoever holds it, undefined when unreadable; a follower
   * forwards to a leader record's address only at this fence
   */
  currentFence?(): Promise<number | undefined>;
  /** when the holder's lease lapses by this clock; timing only, take() decides */
  expiresAt(): Promise<number | undefined>;
  /** calls the listener when this node finds its lease lost; returns an unsubscribe */
  onLost?(listener: () => void): () => void;
}

/**
 * while current for the leader the record names, a tick restores nothing, and
 * each applied batch marks the copy fresh
 */
export interface FollowerCopyFeed {
  current(leader: ServeLeader | undefined): boolean;
  staleReason(leader: ServeLeader | undefined): string | undefined;
  follow(leader: ServeLeader | undefined): void;
  stop(): Promise<void>;
  /** when the feed counts as silent; a tick then restores before any lapse */
  silentAt?(): number | undefined;
  /** past silentAt on this leader and fence, not failed; absent, never held */
  silent?(leader: ServeLeader | undefined): boolean;
  /** why /ready may count the leader silent; absent, it never is */
  silenceReason?(): string | undefined;
}

/** why a team node's /ready answers 503, past the gates every node shares */
export type ServeUnready =
  | { readonly status: "lead_unconfirmed" }
  | { readonly status: "feed_silent"; readonly reason: string };

export interface ServeLeadershipDeps {
  readonly instanceId: string;
  readonly address?: string;
  readonly lease: LeadershipLease;
  readonly store: ControlPlaneStore;
  /** signal aborts only when serve stops; honoured until a restore is installed */
  refreshCopy(signal: AbortSignal): Promise<void>;
  /** the copy at boot lacks commits only the feed will bring */
  readonly copyTrails?: () => boolean;
  /**
   * a follower applies it instead of restoring every tick, and restores only
   * when it is not current. Absent, every tick restores.
   */
  readonly feed?: FollowerCopyFeed;
  /**
   * signs this node's leader record with the team's peer key. Absent, the
   * record carries no proof.
   */
  prove?(leader: ServeLeader): Promise<string | undefined>;
  /**
   * Whether a leader record holds the team's proof. A record that does not
   * names the leader without its address, so nothing is forwarded to it.
   * Absent, every record is taken as written.
   */
  trust?(leader: ServeLeader): Promise<boolean>;
  /**
   * Called when a follower takes the lease, and again as its role becomes
   * leader: forwards still in flight to the old leader end, as it can no
   * longer land them.
   */
  abortForwards?(): void;
  /** called with the leader each time its record is read and proven */
  leaderNamed?(instanceId: string): void;
  /** stopped turns true once stop() is called: a promotion then ends early */
  onLead(stopped: () => boolean): Promise<void>;
  /**
   * Called after a promoted node's role becomes leader, for work that must run
   * as the leader rather than while it settles; not called for a boot lead.
   * It runs inside the tick, so the lease goes unchecked until it returns.
   */
  onLed?(): Promise<void>;
  /**
   * Called once, when this node finds it lost the lead: serve shuts down.
   * Ticking has stopped by then.
   */
  onLostLead(): Promise<void>;
  readonly tickMs?: number;
  readonly refreshPastLapseMs?: number;
  readonly silenceRestoreWindowMs?: number;
  readonly renewalRecheckMs?: number;
  readonly staleAfterMs?: number;
  readonly now?: () => number;
}

export class ServeLeadership {
  readonly #deps: ServeLeadershipDeps;
  readonly #tickMs: number;
  readonly #refreshPastLapseMs: number;
  readonly #silenceRestoreWindowMs: number;
  readonly #renewalRecheckMs: number;
  readonly #staleAfterMs: number;
  readonly #now: () => number;
  #role: ServeRole = "follower";
  #since: string | undefined;
  #leader: ServeLeader | undefined;
  #refreshedAt: number | undefined;
  #recordedFence: number | undefined;
  #recordedProof: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #scheduled: Promise<void> | undefined;
  #ticking: Promise<void> | undefined;
  #refreshing: AbortController | undefined;
  /**
   * copy work a tick stopped waiting for, a restore or a feed stop, which may
   * still change the copy: no lease is tried while any of it runs
   */
  readonly #leftWork = new Set<Promise<unknown>>();
  /**
   * This node took the lease but could not write its leader record: the
   * next tick retries the record, not the lease.
   */
  #leadPending = false;
  #lastTakeAt: number | undefined;
  /** from the holder's lapse read on the last follower tick; undefined when unread */
  #eligibleAt: number | undefined;
  #taking = false;
  #lostLead: Promise<void> | undefined;
  #leaseLost = false;
  #leadCheck: Promise<void> | undefined;
  #unsubscribeLost: (() => void) | undefined;
  #stopped = false;
  #awaitingUntil: number | undefined;
  #awaitingPast: number | undefined;
  #awaitingAfter: "frame" | "closed" | undefined;
  #silenceRestore:
    | {
      readonly fence: number;
      readonly endedAt: number;
      readonly lapse: number;
    }
    | undefined;
  /** a silence waiting to see the holder renew before it is held */
  #renewalCheck:
    | {
      readonly fence: number;
      readonly silentAt: number | undefined;
      readonly lapse: number;
      readonly at: number;
    }
    | undefined;
  /** the feed followed again on a held silence, as it stood then */
  #heldSilence:
    | { readonly fence: number; readonly silentAt: number | undefined }
    | undefined;

  constructor(deps: ServeLeadershipDeps) {
    this.#deps = deps;
    this.#tickMs = deps.tickMs ?? DEFAULT_LEADERSHIP_TICK_MS;
    this.#refreshPastLapseMs = deps.refreshPastLapseMs ?? REFRESH_PAST_LAPSE_MS;
    this.#silenceRestoreWindowMs = deps.silenceRestoreWindowMs ??
      SILENCE_RESTORE_WINDOW_MS;
    this.#renewalRecheckMs = deps.renewalRecheckMs ??
      SILENCE_RENEWAL_RECHECK_MS;
    this.#staleAfterMs = deps.staleAfterMs ?? DEFAULT_FOLLOWER_STALE_AFTER_MS;
    this.#now = deps.now ?? Date.now;
  }

  get role(): ServeRole {
    return this.#role;
  }

  leader(): ServeLeader | undefined {
    return this.#role === "leader" ? this.#ownRecord() : this.#leader;
  }

  markRefreshed(): void {
    if (this.#role === "follower") this.#refreshedAt = this.#now();
  }

  /**
   * a leader whose lease the store has not confirmed within its TTL, as after
   * the process was stopped, may already have been taken over: it answers
   * nothing as the leader until a renewal confirms it
   */
  leadUnconfirmed(): boolean {
    return this.#role === "leader" &&
      this.#deps.lease.confirmed !== undefined &&
      !this.#deps.lease.confirmed();
  }

  /**
   * a leader whose lease the hold reported lost, from then until serve stops;
   * a hold still retaking it may win it back, so that alone never counts
   */
  leadLost(): boolean {
    if (this.#lostLead !== undefined) return true;
    return this.#role === "leader" && this.#leaseLost;
  }

  /**
   * a follower counts its leader silent only past the lease's lapse, when a
   * follower takes over: one taking or holding the lease is never silent, so
   * some node answers /ready while the lead changes hands
   */
  unreadyStatus(): ServeUnready | undefined {
    if (this.#role === "leader") {
      return this.leadUnconfirmed()
        ? { status: "lead_unconfirmed" }
        : undefined;
    }
    const silence = this.#deps.feed?.silenceReason?.();
    const eligibleAt = this.#eligibleAt;
    if (
      silence === undefined || eligibleAt === undefined ||
      this.#now() < eligibleAt
    ) return undefined;
    // a restore past the lapse ends in a take, as in #tickOnce
    if (
      this.#taking || this.#refreshing !== undefined ||
      this.#deps.lease.holdsCurrent()
    ) return undefined;
    return {
      status: "feed_silent",
      reason: `${silence}, and its writer lease is past its lapse`,
    };
  }

  isStale(): boolean {
    if (this.#role === "leader") return false;
    return this.#refreshedAt === undefined ||
      this.#now() - this.#refreshedAt > this.#staleAfterMs;
  }

  async start(initial: "writer" | "follower"): Promise<void> {
    this.#unsubscribeLost ??= this.#deps.lease.onLost?.(() => {
      this.#leaseLost = true;
      this.#checkLeadNow();
    });
    if (initial === "writer") {
      // Serve's boot did the leader's work before it listened, so a node
      // that took the lease at boot leads from the first request: it never
      // answers as a follower while its record is written.
      this.#role = "leader";
      this.#since = new Date(this.#now()).toISOString();
      logger.info`This serve node leads the datastore`;
      await this.#writeRecord();
      await this.#deps.onLead(() => this.#stopped);
    } else {
      const trails = this.#deps.copyTrails?.() === true;
      // stale until a frame applies: nothing else has made it current
      if (!trails) this.#refreshedAt = this.#now();
      await this.#readLeader();
      const leader = this.#leader;
      if (
        trails &&
        (this.#deps.feed === undefined || leader?.address === undefined)
      ) await this.#restoreTrailing();
      this.#deps.feed?.follow(leader);
      if (leader === undefined) {
        logger
          .info`Another serve node leads this datastore; this node follows it`;
      } else if (leader.address === undefined) {
        logger
          .info`Serve instance ${leader.instanceId} leads this datastore; this node follows it`;
      } else {
        logger
          .info`Serve instance ${leader.instanceId} leads this datastore at ${leader.address}; this node follows it`;
      }
    }
    this.#schedule(await this.#nextDelay());
  }

  /** a hint only: the lease, tried every second until a higher fence is named, decides */
  leaderGoing(after: "frame" | "closed" = "frame"): void {
    if (this.#stopped || this.#role !== "follower") return;
    const fence = this.#leader?.fence;
    if (this.#awaitingUntil === undefined || this.#awaitingPast !== fence) {
      logger
        .info`The leader is going away; this node tries the writer lease every ${AWAITING_LEASE_TRY_MS} ms until a new leader is named`;
    }
    this.#awaitingUntil = this.#now() + AWAIT_NEW_LEADER_MS;
    this.#awaitingPast = fence;
    // a frame outranks a close: the leader said so
    if (this.#awaitingAfter !== "frame") this.#awaitingAfter = after;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#schedule(AWAITING_LEASE_TRY_MS);
    }
  }

  get awaitingNewLeader(): boolean {
    if (this.#awaitingUntil === undefined) return false;
    const named = this.#leader?.fence;
    return this.#role === "follower" && this.#now() < this.#awaitingUntil &&
      (named === undefined || this.#awaitingPast === undefined ||
        named <= this.#awaitingPast);
  }

  #endAwaiting(): void {
    this.#awaitingUntil = undefined;
    this.#awaitingPast = undefined;
    this.#awaitingAfter = undefined;
  }

  lostLeadHandled(): Promise<void> {
    return this.#lostLead ?? Promise.resolve();
  }

  tick(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#ticking !== undefined) return this.#ticking;
    this.#ticking = this.#tickOnce().then(async (takeNow) => {
      // once, so a take that loses paces its retries by the tick again
      if (takeNow && !this.#stopped) await this.#tickOnce();
    }).catch((error) => {
      logger.warn`Checking serve's lead on the datastore failed: ${error}`;
    }).finally(() => {
      this.#ticking = undefined;
    });
    return this.#ticking;
  }

  /**
   * aborts a follower refresh before its install but awaits a take() in
   * flight, so the lease release never races a promotion
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribeLost?.();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#refreshing?.abort(new Error("serve is stopping"));
    await this.#ticking;
    if (this.#leftWork.size > 0) {
      await this.#within(
        this.#now() + PROMOTION_FEED_STOP_MS,
        "copy work left running",
        Promise.all(this.#leftWork),
      );
    }
    await this.#leadCheck;
    await this.#scheduled;
    const feed = this.#deps.feed;
    if (feed !== undefined) {
      await this.#within(
        this.#now() + PROMOTION_FEED_STOP_MS,
        "stopping the commit feed",
        feed.stop(),
      );
    }
  }

  /**
   * After any tick in flight, which may have read the lease before it was
   * lost; it never rejects, and stop() waits for it.
   */
  #checkLeadNow(): void {
    if (this.#stopped || this.#role !== "leader") return;
    if (this.#leadCheck !== undefined) return;
    this.#leadCheck = (this.#ticking ?? Promise.resolve())
      .then(() => this.tick())
      .finally(() => {
        this.#leadCheck = undefined;
      });
  }

  /** A tick never rejects, and stop() waits for the one in flight. */
  #schedule(delay: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#scheduled = (async () => {
        try {
          await this.tick();
        } finally {
          // the next tick is armed whatever this one or the delay did
          this.#schedule(
            await this.#nextDelay().catch((error) => {
              logger.warn`Timing the next leadership check failed: ${error}`;
              return this.#tickMs;
            }),
          );
        }
      })();
    }, delay);
  }

  /**
   * Past it a follower's tick stops waiting for anything but the lease: the
   * next tick, at most a tick later, tries the lease again.
   */
  async #followerDeadline(): Promise<
    { readonly deadline: number; readonly lapse: number | undefined }
  > {
    const start = this.#now();
    const tickEnd = start + this.#tickMs;
    const expiresAt = await this.#within(
      tickEnd,
      "reading when the writer lease lapses",
      Promise.resolve().then(() => this.#deps.lease.expiresAt()).catch(() =>
        undefined
      ),
    );
    const lapse = expiresAt.done && expiresAt.value !== undefined &&
        Number.isFinite(expiresAt.value) && expiresAt.value > 0
      ? expiresAt.value
      : undefined;
    // a released lease reads 0: takeable now
    this.#eligibleAt = expiresAt.done && expiresAt.value === 0
      ? start
      : lapse === undefined
      ? undefined
      : lapse + LEASE_EXPIRY_MARGIN_MS;
    if (lapse !== undefined && lapse > start) {
      return {
        deadline: Math.min(tickEnd, lapse + LEASE_EXPIRY_MARGIN_MS),
        lapse,
      };
    }
    return { deadline: tickEnd, lapse };
  }

  /**
   * waits for work only until the deadline; work that outlasts it goes on,
   * its outcome logged, and onLate tells it to stop if it can
   */
  async #within<T>(
    deadline: number,
    what: string,
    work: Promise<T>,
    onLate?: () => void,
  ): Promise<
    { readonly done: true; readonly value: T } | { readonly done: false }
  > {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ readonly done: false }>((resolve) => {
      timer = setTimeout(
        () => resolve({ done: false }),
        Math.max(0, deadline - this.#now()),
      );
    });
    try {
      const outcome = await Promise.race([
        work.then((value) => ({ done: true as const, value })),
        late,
      ]);
      if (!outcome.done) {
        logger
          .warn`Following the leader: ${what} did not finish in time; the writer lease is tried again on the next check`;
        onLate?.();
        work.catch((error) => {
          logger
            .debug`Following the leader: ${what} failed after it was left: ${error}`;
        });
      }
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /** no feed will bring what the copy lacks; on a failure the next tick restores */
  async #restoreTrailing(): Promise<void> {
    try {
      if (await this.#refresh()) this.#refreshedAt = this.#now();
    } catch (error) {
      logger
        .warn`Restoring this node's copy before it follows the leader failed; the next tick retries: ${error}`;
    }
  }

  /** capped at the tick, which also detects a lost lead and drives refreshes */
  async #nextDelay(): Promise<number> {
    if (this.#stopped || this.#role === "leader") return this.#tickMs;
    if (this.awaitingNewLeader) return AWAITING_LEASE_TRY_MS;
    this.#endAwaiting();
    const leaseDelay = await this.#leaseDelay();
    // the restore a silent feed needs overlaps the wait for the lapse; only
    // take() decides the lease, so false silences cost one restore per window
    // while the holder renews
    const silentAt = this.#deps.feed?.silentAt?.();
    const now = this.#now();
    const recheck = this.#deps.feed?.silent?.(this.#leader) === true
      ? this.#renewalCheck
      : undefined;
    const delay = recheck !== undefined && recheck.at > now
      ? Math.min(leaseDelay, recheck.at - now)
      : leaseDelay;
    if (silentAt === undefined || silentAt < now) return delay;
    // current() still holds at silentAt itself
    return Math.min(delay, silentAt - now + 1);
  }

  async #leaseDelay(): Promise<number> {
    const expiresAt = await Promise.resolve().then(() =>
      this.#deps.lease.expiresAt()
    ).catch(() => undefined);
    if (expiresAt === undefined || !Number.isFinite(expiresAt)) {
      return this.#tickMs;
    }
    const untilExpiry = expiresAt - this.#now();
    if (untilExpiry <= 0) {
      // a lapse no take has tried yet, as when a refresh outlasted it, is
      // tried at once; once a take after it has lost, the tick paces retries
      const tried = this.#lastTakeAt !== undefined &&
        this.#lastTakeAt >= expiresAt;
      return tried ? this.#tickMs : LEASE_EXPIRY_MARGIN_MS;
    }
    return Math.min(this.#tickMs, untilExpiry + LEASE_EXPIRY_MARGIN_MS);
  }

  /** true when its refresh ran across a lapse its take ended before */
  async #tickOnce(): Promise<boolean> {
    const lease = this.#deps.lease;
    if (this.#role === "leader") {
      if (lease.holdsCurrent()) {
        await this.#writeRecordIfMoved();
        return false;
      }
      logger
        .error`This serve node lost the datastore's writer lease to another node; it stops, to start again as a follower`;
      this.#stopped = true;
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      // Its gates close while it stops: it takes nothing more.
      this.#role = "follower";
      this.#since = undefined;
      // Started outside this tick, which then ends: the handler shuts serve
      // down, and the shutdown waits for stop(), which waits for this tick.
      this.#lostLead = Promise.resolve().then(() => this.#deps.onLostLead())
        .catch((error) => {
          logger.error`Stopping after losing the lead failed: ${error}`;
        });
      return false;
    }
    const { deadline, lapse } = await this.#followerDeadline();
    // a winner would wait on it holding the lease, and no other node could lead
    if (
      this.#leftWork.size > 0 &&
      !(await this.#within(
        deadline,
        "copy work left running",
        Promise.all(this.#leftWork),
      )).done
    ) return false;
    // A lease already taken, whose record write failed, is not taken again:
    // only the record is retried.
    this.#lastTakeAt = this.#now();
    const follow = new AbortController();
    const followTimer = setTimeout(
      () => follow.abort(new Error("the leadership check ran out of time")),
      Math.max(0, deadline - this.#now()),
    );
    let taken: "writer" | "follower";
    const pending = this.#leadPending && lease.holdsCurrent();
    this.#taking = true;
    try {
      taken = pending ? "writer" : await lease.take(follow.signal);
    } finally {
      this.#taking = false;
      clearTimeout(followTimer);
    }
    const takeEndedAt = this.#now();
    if (this.#stopped) return false;
    if (taken === "writer") {
      // a pending lead's lapse read was this node's own lease
      const sinceLapse = !pending && lapse !== undefined
        ? { "swamp.serve.takeover.since_lapse_ms": this.#now() - lapse }
        : {};
      await withRootSpan(
        "swamp.serve.takeover",
        sinceLapse,
        () => this.#takeOver(),
      );
      return false;
    }
    const feed = this.#deps.feed;
    let silentFence: number | undefined;
    if (feed !== undefined) {
      // the feed keeps the copy current while following the leader the record
      // names. A new leader, or a stopped feed, restores from the lineage first
      // so no commit an old leader never published stays in the copy.
      const read = await this.#within(
        this.#recordDeadline(deadline),
        "reading the leader record",
        this.#readLeader(),
      );
      if (!read.done) return false;
      // a wait begun with no leader known takes the first one named as the old
      if (this.awaitingNewLeader && this.#awaitingPast === undefined) {
        this.#awaitingPast = this.#leader?.fence;
      }
      if (feed.current(this.#leader)) {
        // a frame since the silence decides its re-check; a later one starts anew
        this.#renewalCheck = undefined;
        // a dropped feed back on the same leader was a blip, not a handover
        if (
          this.#awaitingAfter === "closed" &&
          this.#leader?.fence === this.#awaitingPast
        ) this.#endAwaiting();
        return false;
      }
      // the fast cadence is for the lease; the copy is restored once a tick
      if (
        this.awaitingNewLeader && this.#refreshedAt !== undefined &&
        this.#now() - this.#refreshedAt < this.#tickMs
      ) return false;
      silentFence = feed.silent?.(this.#leader) === true
        ? this.#leader?.fence
        : undefined;
      if (silentFence !== undefined && !this.awaitingNewLeader) {
        const verdict = await this.#silenceVerdict(
          feed,
          silentFence,
          read.value,
          lapse,
          deadline,
        );
        if (verdict === "wait") return false;
        if (verdict === "hold") return await this.#holdSilence(feed, deadline);
      }
      this.#renewalCheck = undefined;
      this.#heldSilence = undefined;
      logger
        .info`Restoring this node's copy instead of following the leader's commit feed: ${
        feed.staleReason(this.#leader) ?? "it is not current"
      }`;
      // stopped before the restore so nothing the old socket delivers is queued
      // to apply after it
      const stopping = feed.stop();
      if (
        !(await this.#within(deadline, "stopping the commit feed", stopping))
          .done
      ) {
        this.#leave(stopping);
        return false;
      }
    }
    if (this.#stopped) return false;
    if (!await this.#refresh()) return false;
    if (this.#stopped || this.#role !== "follower") return false;
    this.#refreshedAt = this.#now();
    if (
      !(await this.#within(
        this.#recordDeadline(deadline),
        "reading the leader record",
        this.#readLeader(),
      )).done
    ) return false;
    if (this.#stopped || this.#role !== "follower") return false;
    feed?.follow(this.#leader);
    const lapsed = await this.#holderLapse();
    // a leader changed under the restore, or a lapse unread, holds no later silence
    if (
      silentFence !== undefined && this.#leader?.fence === silentFence &&
      lapsed !== undefined && lapsed > 0
    ) {
      this.#silenceRestore = {
        fence: silentFence,
        endedAt: this.#now(),
        lapse: lapsed,
      };
    }
    // a lease that has lapsed or was released reads 0: it has passed
    return lapsed !== undefined &&
      (lapsed === 0 ||
        (takeEndedAt < lapsed &&
          this.#now() >= lapsed + LEASE_EXPIRY_MARGIN_MS));
  }

  // held only when the holder renewed across a re-check; a lease without currentFence never holds
  async #silenceVerdict(
    feed: FollowerCopyFeed,
    fence: number,
    recordRead: boolean,
    lapse: number | undefined,
    deadline: number,
  ): Promise<"restore" | "wait" | "hold"> {
    const silentAt = feed.silentAt?.();
    const held = this.#heldSilence;
    // a feed followed again that has had no frame since is not held twice
    if (held?.fence === fence && held.silentAt === silentAt) return "restore";
    const now = this.#now();
    const last = this.#silenceRestore;
    if (
      !recordRead || last === undefined || last.fence !== fence ||
      lapse === undefined || lapse <= now || lapse <= last.lapse
    ) return "restore";
    // a clock stepped back is no time inside the window
    const since = now - last.endedAt;
    if (since < 0 || since >= this.#silenceRestoreWindowMs) return "restore";
    const current = await this.#within(
      this.#recordDeadline(deadline),
      "reading the writer lease's fence",
      Promise.resolve().then(() => this.#deps.lease.currentFence?.()).catch(
        () => undefined,
      ),
    );
    if (!current.done || current.value !== fence) return "restore";
    const check = this.#renewalCheck;
    if (
      check === undefined || check.fence !== fence ||
      check.silentAt !== silentAt
    ) {
      this.#renewalCheck = {
        fence,
        silentAt,
        lapse,
        at: now + this.#renewalRecheckMs,
      };
      return "wait";
    }
    if (now < check.at) return "wait";
    this.#renewalCheck = undefined;
    return lapse > check.lapse ? "hold" : "restore";
  }

  /** a stop that does not finish follows nothing: the next tick restores */
  async #holdSilence(
    feed: FollowerCopyFeed,
    deadline: number,
  ): Promise<false> {
    logger
      .info`The leader's commit feed went silent while its writer lease renews; this node follows the feed again instead of restoring its copy`;
    const stopping = feed.stop();
    if (
      !(await this.#within(deadline, "stopping the commit feed", stopping))
        .done
    ) {
      this.#leave(stopping);
      return false;
    }
    if (this.#stopped || this.#role !== "follower") return false;
    feed.follow(this.#leader);
    const fence = this.#leader?.fence;
    this.#heldSilence = fence === undefined
      ? undefined
      : { fence, silentAt: feed.silentAt?.() };
    return false;
  }

  async #takeOver(): Promise<void> {
    this.#silenceRestore = undefined;
    this.#renewalCheck = undefined;
    this.#heldSilence = undefined;
    this.#deps.abortForwards?.();
    // the old leader's commits must not apply after this node leads; one
    // that cannot stop them gives the lease up rather than hold it unled
    const feed = this.#deps.feed;
    if (feed !== undefined) {
      const stopping = feed.stop();
      const stopped = await withSpan(
        "swamp.serve.takeover.feed_stop",
        {},
        () =>
          this.#within(
            this.#now() + PROMOTION_FEED_STOP_MS,
            "stopping the old leader's commit feed",
            stopping,
          ),
      );
      if (!stopped.done) {
        this.#leave(stopping);
        this.#abandonLead("the old leader's commit feed did not stop");
        return;
      }
    }
    await this.#lead();
  }

  #leave(work: Promise<unknown>): void {
    const left = work.catch(() => {}).finally(() => {
      this.#leftWork.delete(left);
    });
    this.#leftWork.add(left);
  }

  /** as a lost lead: serve shuts down and the lease goes with the release at exit */
  #abandonLead(why: string): void {
    logger
      .error`This serve node took the writer lease but cannot lead: ${why}; it stops, to start again as a follower`;
    this.#stopped = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#role = "follower";
    this.#since = undefined;
    this.#lostLead = Promise.resolve().then(() => this.#deps.onLostLead())
      .catch((error) => {
        logger.error`Stopping after giving up the lead failed: ${error}`;
      });
  }

  /** slow copy work earlier in the tick never leaves the record no time to be read */
  #recordDeadline(deadline: number): number {
    return Math.max(deadline, this.#now() + LEASE_EXPIRY_MARGIN_MS);
  }

  /**
   * false when stop() aborted the refresh, or it ran past the holder's lapse
   * by the cap: a refresh honours its abort until its restore is installed
   */
  async #refresh(): Promise<boolean> {
    const refresh = new AbortController();
    this.#refreshing = refresh;
    const started = this.#now();
    try {
      const work = this.#deps.refreshCopy(refresh.signal);
      // raced below; a rejection before the first race is not unhandled
      work.catch(() => {});
      for (;;) {
        // the holder may renew while the restore runs: its lapse is read again;
        // a released lease lapsed when the restore began
        const read = await this.#holderLapse();
        const lapse = read === 0 ? started : read;
        const cap = lapse === undefined
          ? this.#now() + this.#tickMs
          : lapse + this.#refreshPastLapseMs;
        if (lapse !== undefined && this.#now() >= cap) {
          logger
            .warn`Restoring this node's copy has run ${
            this.#now() - started
          } ms, past the cap after the writer lease of the leader at fence ${
            this.#leader?.fence ?? "unknown"
          } lapsed; it is aborted so the lease can be tried`;
          refresh.abort(new Error("the restore ran past the lease's lapse"));
          this.#leave(work);
          return false;
        }
        const outcome = await this.#waitUntil(cap, work);
        if (outcome.done) return true;
        if (this.#stopped) return false;
      }
    } catch (error) {
      if (error === refresh.signal.reason) return false;
      throw error;
    } finally {
      this.#refreshing = undefined;
    }
  }

  /** when the holder's lease lapses, 0 once released, if it can be read now */
  async #holderLapse(): Promise<number | undefined> {
    const read = await this.#waitUntil(
      this.#now() + this.#tickMs,
      Promise.resolve().then(() => this.#deps.lease.expiresAt()).catch(() =>
        undefined
      ),
    );
    const lapse = read.done ? read.value : undefined;
    return lapse !== undefined && Number.isFinite(lapse) && lapse >= 0
      ? lapse
      : undefined;
  }

  /** like #within, without giving up on the work: it may still be waited for */
  async #waitUntil<T>(
    deadline: number,
    work: Promise<T>,
  ): Promise<
    { readonly done: true; readonly value: T } | { readonly done: false }
  > {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ readonly done: false }>((resolve) => {
      timer = setTimeout(
        () => resolve({ done: false }),
        Math.max(0, deadline - this.#now()),
      );
    });
    try {
      return await Promise.race([
        work.then((value) => ({ done: true as const, value })),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * the leader's work runs first while the node still answers as a follower;
   * the role, which opens request gates, changes after, so what it settles and
   * sweeps on taking the lead is never work it just accepted
   */
  async #lead(): Promise<void> {
    this.#since = new Date(this.#now()).toISOString();
    // Not before the record is written: a leader that took the lead from
    // this node, and has not noticed yet, judges its peers by it. The next
    // tick, still holding the lease, tries again.
    if (
      !await withSpan(
        "swamp.serve.takeover.record",
        {},
        () => this.#writeRecord(),
      )
    ) {
      this.#since = undefined;
      this.#leadPending = true;
      return;
    }
    this.#leadPending = false;
    // stopped mid-promotion: the lease taken goes with the closing release
    if (this.#stopped) return;
    await withSpan(
      "swamp.serve.takeover.lead",
      {},
      () => this.#deps.onLead(() => this.#stopped),
    );
    if (this.#stopped) return;
    // what was forwarded while the leader work ran went to the old leader too
    this.#deps.abortForwards?.();
    this.#role = "leader";
    logger.info`This serve node leads the datastore`;
    try {
      await this.#deps.onLed?.();
    } catch (error) {
      logger.warn`Work after taking the lead failed: ${error}`;
    }
  }

  async #writeRecordIfMoved(): Promise<void> {
    if (this.#deps.lease.fence() !== this.#recordedFence) {
      await this.#writeRecord();
      return;
    }
    // A record whose proof no longer holds (the team's key was made or
    // replaced since) is signed again, so followers go on forwarding to it.
    if (this.#deps.prove !== undefined) {
      const record = this.#ownRecord();
      if (record === undefined) return;
      const proof = await this.#deps.prove(record).catch(() => undefined);
      if (proof !== undefined && proof !== this.#recordedProof) {
        await this.#writeRecord();
      }
    }
  }

  async #writeRecord(): Promise<boolean> {
    let record = this.#ownRecord();
    if (record === undefined) return false;
    // A proof that cannot be made leaves the record unproven, never
    // unwritten: it still names the leader, and is signed on a later tick.
    const proof = await this.#deps.prove?.(record).catch((error) => {
      logger.warn`Signing this serve node's leader record failed: ${error}`;
      return undefined;
    });
    if (proof !== undefined) record = { ...record, proof };
    try {
      await this.#deps.store.put(
        SERVE_LEADER_KEY,
        serializeServeLeader(record),
      );
      this.#recordedFence = record.fence;
      this.#recordedProof = proof;
      return true;
    } catch (error) {
      logger.warn`Recording this serve node as the leader failed: ${error}`;
      return false;
    }
  }

  #ownRecord(): ServeLeader | undefined {
    const fence = this.#deps.lease.fence();
    if (fence === undefined || this.#since === undefined) return undefined;
    return {
      instanceId: this.#deps.instanceId,
      fence,
      ...(this.#deps.address !== undefined
        ? { address: this.#deps.address }
        : {}),
      since: this.#since,
    };
  }

  /** false when the record could not be read; the leader named stays as it was */
  async #readLeader(): Promise<boolean> {
    try {
      const data = await this.#deps.store.get(SERVE_LEADER_KEY);
      let leader = data === null ? undefined : parseServeLeader(data);
      // forward only at the lease's current fence: an earlier leader's record
      // may name an address it does not own; any other fence, or a record
      // without the team's proof, names no address and followers refuse
      if (leader?.address !== undefined && this.#deps.trust !== undefined) {
        const current = await this.#deps.lease.currentFence?.()
          .catch(() => undefined);
        const atCurrentFence = this.#deps.lease.currentFence === undefined ||
          current === leader.fence;
        if (!atCurrentFence || !(await this.#deps.trust(leader))) {
          if (atCurrentFence) {
            logger
              .warn`The serve leader record names ${leader.address} without the team's proof; nothing is forwarded to it`;
          } else {
            logger
              .warn`The serve leader record names ${leader.address} at fence ${leader.fence}, not the lease's; nothing is forwarded to it until the leader records itself`;
          }
          const { address: _address, ...unproven } = leader;
          leader = unproven;
        }
      }
      // A record this node left from when it led names no leader now.
      this.#leader = leader?.instanceId === this.#deps.instanceId
        ? undefined
        : leader;
      if (this.#leader?.address !== undefined) {
        this.#deps.leaderNamed?.(this.#leader.instanceId);
      }
      return true;
    } catch (error) {
      logger.debug`Reading the serve leader record failed: ${error}`;
      return false;
    }
  }
}
