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
  LEADER_STEPPING_DOWN_FEATURE,
  LEASE_OPS_FEATURE,
  STEP_STARTS_FEATURE,
} from "../infrastructure/datastore_v3/serve_datastore_client.ts";
import { isNetworkFailure } from "../infrastructure/datastore_v3/network_failure.ts";
import {
  isDatastoreOutage,
  MAX_OUTAGE_CAUSE_DEPTH,
} from "../infrastructure/datastore_v3/datastore_outage.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  type ServeLeader,
  ServeNotLeaderError,
} from "../domain/datastore_v3/serve_leader.ts";
import type { LeaderLink } from "./leader_link.ts";
import type { FollowerCopyFeed } from "./serve_leadership.ts";

const logger = getSwampLogger(["serve", "follower-feed"]);

/** two missed leader heartbeats plus slack, so one late heartbeat costs no restore */
export const FOLLOWER_FEED_SILENCE_MS = 12_000;

export const FOLLOWER_FEED_BARRIER_MS = 5_000;

/**
 * how long before a read the feed is behind on is answered as before rather
 * than refused: the readiness bound
 */
export const FOLLOWER_FEED_STUCK_MS = 30_000;

/**
 * caught-up: holds a head the leader named after the caller asked; catching-up:
 * feed is live or recently was; stuck: not live for the stuck bound, so it
 * cannot tell catching up from a log behind the caller
 */
export type FollowerCatchUp = "caught-up" | "catching-up" | "stuck";

export interface FollowerCatchUpState {
  readonly live: boolean;
  readonly applied: number;
  readonly lastAskedLeaderHead: number | null;
  readonly lastFrameAgoMs: number | null;
  /** kept while the same leader is followed again, until a frame applies */
  readonly lastFailure: string | null;
}

/** local apply failures in a row after which /ready reports the follower broken */
export const FOLLOWER_UNREADY_APPLY_FAILURES = 3;

/** a follower's WAL past this is not being checkpointed */
export const FOLLOWER_UNREADY_WAL_BYTES = 1024 ** 3;

/** only its own failures: the load balancer drops a node whose /ready fails */
export function followerUnreadyReason(state: {
  readonly localApplyFailures: number;
  readonly walBytes: number | undefined;
}): string | undefined {
  if (state.localApplyFailures >= FOLLOWER_UNREADY_APPLY_FAILURES) {
    return `applying the leader's commits failed ${state.localApplyFailures} times in a row on this node`;
  }
  if (
    state.walBytes !== undefined && state.walBytes > FOLLOWER_UNREADY_WAL_BYTES
  ) {
    return `the copy's WAL is ${state.walBytes} bytes, past ${FOLLOWER_UNREADY_WAL_BYTES}`;
  }
  return undefined;
}

/**
 * a divergence is repaired by a restore and a network failure is the storage's
 * or the leader's: neither says this node is broken
 */
function isLocalApplyFailure(error: unknown): boolean {
  if (isNetworkFailure(error)) return false;
  let current = error;
  for (let depth = 0; depth < MAX_OUTAGE_CAUSE_DEPTH; depth++) {
    if (!(current instanceof Error)) return true;
    if (current.name === "FeedDivergedError") return false;
    // the storage or the leader, which every follower shares
    if (isDatastoreOutage(current) || current instanceof ServeNotLeaderError) {
      return false;
    }
    current = current.cause;
  }
  return true;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface FeedChange {
  readonly cursor: number;
  readonly commit: unknown;
}

export interface FollowerFeedOptions {
  readonly link: LeaderLink;
  peerToken(): Promise<string>;
  copyCursor(): number;
  apply(changes: readonly FeedChange[]): Promise<void>;
  onFresh(): void;
  /** the leader said it is stepping down, or its end of the feed closed */
  onLeaderGoing?(after: "frame" | "closed"): void;
  readonly now?: () => number;
}

const SUBSCRIBE_ID = "follower-feed";

export class FollowerFeed implements FollowerCopyFeed {
  readonly #options: FollowerFeedOptions;
  readonly #now: () => number;
  #socket: WebSocket | undefined;
  #leader: ServeLeader | undefined;
  #lastFrameAt: number | undefined;
  #applied = 0;
  #lastHead: number | undefined;
  #failure: string | undefined;
  #lastFailure: string | undefined;
  #chain: Promise<void> = Promise.resolve();
  #heads = new Map<string, (cursor: number) => void>();
  #appliedWaiters = new Set<() => void>();
  #caughtUp: Promise<boolean> | undefined;
  #queuedCaughtUp: Promise<boolean> | undefined;
  #followedAt: number | undefined;
  #generation = 0;
  #localApplyFailures = 0;
  /** when a frame last arrived from the leader in #heardFrom, applied or not */
  #heardAt: number | undefined;
  #heardFrom:
    | { readonly instanceId: string; readonly fence: number }
    | undefined;

  constructor(options: FollowerFeedOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  current(leader: ServeLeader | undefined): boolean {
    const followed = this.#leader;
    if (
      this.#socket === undefined || this.#failure !== undefined ||
      followed === undefined ||
      leader === undefined || leader.instanceId !== followed.instanceId ||
      leader.fence !== followed.fence || this.#lastFrameAt === undefined
    ) {
      return false;
    }
    return this.#now() - this.#lastFrameAt <= FOLLOWER_FEED_SILENCE_MS;
  }

  get live(): boolean {
    return this.current(this.#leader);
  }

  /** when the followed leader's feed is past the silence bound; a frame moves it */
  silentAt(): number | undefined {
    if (this.#leader?.address === undefined) return undefined;
    const since = this.#lastFrameAt ?? this.#followedAt;
    return since === undefined ? undefined : since + FOLLOWER_FEED_SILENCE_MS;
  }

  /**
   * no frame within the bound from the leader and fence it follows, and not
   * failed: a feed still connecting is not silent until the bound passes
   */
  silent(leader: ServeLeader | undefined): boolean {
    const followed = this.#leader;
    const silentAt = this.silentAt();
    return this.#failure === undefined && followed?.address !== undefined &&
      leader !== undefined && leader.instanceId === followed.instanceId &&
      leader.fence === followed.fence && silentAt !== undefined &&
      this.#now() > silentAt;
  }

  /** why it is not current, for the log of the restore that replaces it */
  staleReason(leader: ServeLeader | undefined): string | undefined {
    if (this.current(leader)) return undefined;
    const followed = this.#leader;
    if (followed === undefined) return "it follows no leader";
    if (leader === undefined) return "no leader is named";
    if (
      leader.instanceId !== followed.instanceId ||
      leader.fence !== followed.fence
    ) {
      return "the leader changed";
    }
    if (this.#failure !== undefined) return `it failed: ${this.#failure}`;
    if (this.#socket === undefined) return "it has no connection";
    if (this.#lastFrameAt === undefined) return "no frame arrived yet";
    return `no frame for ${
      this.#now() - this.#lastFrameAt
    } ms, past the ${FOLLOWER_FEED_SILENCE_MS} ms allowed`;
  }

  /**
   * for /ready: no frame has arrived from the leader last followed at an
   * address for the silence bound; following that leader again keeps the clock
   */
  silenceReason(): string | undefined {
    const heardAt = this.#heardAt;
    if (this.#heardFrom === undefined || heardAt === undefined) {
      return undefined;
    }
    const quiet = this.#now() - heardAt;
    return quiet > FOLLOWER_FEED_SILENCE_MS
      ? `no frame from the leader for ${quiet} ms, past the ${FOLLOWER_FEED_SILENCE_MS} ms allowed`
      : undefined;
  }

  /**
   * applies of the leader's commits that failed on this node since the last
   * frame applied; failures the leader or the network caused never count
   */
  get localApplyFailures(): number {
    return this.#localApplyFailures;
  }

  /** for logs: how far this copy is from the head the leader last named */
  describeCatchUp(): FollowerCatchUpState {
    return {
      live: this.live,
      applied: this.#applied,
      lastAskedLeaderHead: this.#lastHead ?? null,
      lastFrameAgoMs: this.#lastFrameAt === undefined
        ? null
        : this.#now() - this.#lastFrameAt,
      lastFailure: this.#lastFailure ?? null,
    };
  }

  follow(leader: ServeLeader | undefined): void {
    this.#close();
    this.#leader = leader;
    this.#failure = undefined;
    this.#lastFrameAt = undefined;
    this.#followedAt = this.#now();
    const heard = this.#heardFrom;
    if (
      leader?.address !== undefined &&
      (heard?.instanceId !== leader.instanceId || heard.fence !== leader.fence)
    ) {
      this.#heardFrom = { instanceId: leader.instanceId, fence: leader.fence };
      this.#heardAt = this.#now();
      this.#lastFailure = undefined;
    }
    const generation = ++this.#generation;
    if (leader?.address === undefined) return;
    void this.#open(generation).catch((error) => {
      if (generation !== this.#generation) return;
      this.#noteFailure(errorText(error));
      logger.info`Following the leader's commit feed failed: ${error}`;
    });
  }

  stop(): Promise<void> {
    this.#generation++;
    this.#close();
    this.#leader = undefined;
    return this.#chain.catch(() => {});
  }

  /**
   * returns false at once while the feed is down, the leader named no head, or
   * the wait ran out; true only when the copy holds the head the leader had
   * published when asked
   */
  async barrier(): Promise<boolean> {
    const socket = this.#socket;
    if (!this.live || socket === undefined) return false;
    const deadline = this.#now() + FOLLOWER_FEED_BARRIER_MS;
    const id = `feed-head-${crypto.randomUUID()}`;
    const head = await new Promise<number | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.#heads.delete(id);
        resolve(undefined);
      }, FOLLOWER_FEED_BARRIER_MS);
      this.#heads.set(id, (cursor) => {
        clearTimeout(timer);
        resolve(cursor);
      });
      try {
        socket.send(JSON.stringify({ type: "commits.head", id }));
      } catch {
        clearTimeout(timer);
        this.#heads.delete(id);
        resolve(undefined);
      }
    });
    // undefined: the leader named none in time; negative: the feed closed
    if (head === undefined || head < 0) return false;
    this.#lastHead = head;
    while (this.#applied < head && this.live) {
      const left = deadline - this.#now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#appliedWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.#appliedWaiters.add(done);
      });
    }
    return this.#applied >= head && this.live;
  }

  /**
   * callers share barriers but never one that asked before they arrived, since
   * that head may predate a commit the caller holds; one arriving mid-flight
   * shares the next, which asks once that one settles
   */
  caughtUp(): Promise<FollowerCatchUp> {
    let run: Promise<boolean>;
    if (this.#caughtUp === undefined) {
      run = this.#startCaughtUp();
    } else {
      this.#queuedCaughtUp ??= this.#caughtUp.then(() => {
        this.#queuedCaughtUp = undefined;
        return this.#startCaughtUp();
      });
      run = this.#queuedCaughtUp;
    }
    return run.then((caughtUp) =>
      caughtUp ? "caught-up" : this.#stuck() ? "stuck" : "catching-up"
    );
  }

  #startCaughtUp(): Promise<boolean> {
    const run = this.barrier().finally(() => {
      if (this.#caughtUp === run) this.#caughtUp = undefined;
    });
    this.#caughtUp = run;
    return run;
  }

  /** a feed that follows no leader is stuck */
  #stuck(): boolean {
    if (this.live) return false;
    if (this.#followedAt === undefined) return true;
    const since = Math.max(this.#followedAt, this.#lastFrameAt ?? 0);
    return this.#now() - since > FOLLOWER_FEED_STUCK_MS;
  }

  async #open(generation: number): Promise<void> {
    const token = await this.#options.peerToken();
    if (generation !== this.#generation) return;
    // before the socket: a copy that cannot name its cursor opens none
    const applied = this.#options.copyCursor();
    const opened = this.#options.link.openSocket("/", {
      authorization: `Bearer ${token}`,
    });
    if (opened === undefined) {
      this.#noteFailure("this node has no leader address to connect to");
      return;
    }
    const socket = opened.socket;
    this.#socket = socket;
    this.#applied = applied;
    let connected = false;
    let socketError = "";
    socket.onopen = () => {
      connected = true;
      socket.send(JSON.stringify({
        type: "commits.subscribe",
        id: SUBSCRIBE_ID,
        // this copy applies the leader's lease ops
        payload: {
          cursor: this.#applied,
          features: [
            LEASE_OPS_FEATURE,
            STEP_STARTS_FEATURE,
            LEADER_STEPPING_DOWN_FEATURE,
          ],
        },
      }));
    };
    socket.onmessage = (event) => {
      if (generation !== this.#generation) return;
      if (typeof event.data !== "string") return;
      this.#onFrame(event.data, generation);
    };
    socket.onerror = (event) => {
      if (event instanceof ErrorEvent) socketError = event.message;
    };
    socket.onclose = (event) => {
      if (generation !== this.#generation) return;
      // #close() lets go of the socket first, and one never opened is a
      // connect failure, not the leader going
      const closedByLeader = connected && this.#socket === socket;
      this.#socket = undefined;
      this.#noteFailure(
        socketError ||
          `the connection closed with code ${event.code}${
            event.reason ? `: ${event.reason}` : ""
          }`,
      );
      this.#wakeAppliedWaiters();
      if (closedByLeader) this.#options.onLeaderGoing?.("closed");
    };
  }

  #onFrame(data: string, generation: number): void {
    let frame: {
      type?: unknown;
      id?: unknown;
      payload?: { changes?: unknown; cursor?: unknown; steppingDown?: unknown };
      error?: { code?: unknown; message?: unknown };
    };
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (frame.type === "commits.head" && typeof frame.id === "string") {
      this.#heardAt = this.#now();
      const cursor = frame.payload?.cursor;
      const resolve = this.#heads.get(frame.id);
      this.#heads.delete(frame.id);
      if (resolve !== undefined && typeof cursor === "number") resolve(cursor);
      return;
    }
    if (frame.id !== SUBSCRIBE_ID) return;
    if (frame.type === "error") {
      const code = String(frame.error?.code);
      const message = String(frame.error?.message);
      logger.info`The leader ended its commit feed (${code}): ${message}`;
      this.#fail(`the leader ended it (${code}): ${message}`);
      return;
    }
    if (frame.type !== "commits.subscribe") return;
    // on arrival: a slow apply is not the leader falling silent
    this.#heardAt = this.#now();
    if (frame.payload?.steppingDown === true) {
      logger.info`The leader is stepping down`;
      this.#options.onLeaderGoing?.("frame");
    }
    const changes = frame.payload?.changes;
    const cursor = frame.payload?.cursor;
    if (!Array.isArray(changes) || typeof cursor !== "number") {
      this.#fail("the leader sent a frame without changes or a cursor");
      return;
    }
    this.#chain = this.#chain.then(async () => {
      // a step the previous socket queued, from a leader this node does not
      // follow, applies nothing and marks nothing fresh
      if (this.#failure !== undefined || generation !== this.#generation) {
        return;
      }
      try {
        if (changes.length > 0) {
          await this.#options.apply(changes as FeedChange[]);
        }
        if (generation !== this.#generation) return;
        this.#applied = Math.max(this.#applied, cursor);
        this.#lastFrameAt = this.#now();
        this.#localApplyFailures = 0;
        if (this.#failure === undefined) this.#lastFailure = undefined;
        this.#options.onFresh();
        this.#wakeAppliedWaiters();
      } catch (error) {
        if (generation !== this.#generation) return;
        if (isLocalApplyFailure(error)) this.#localApplyFailures++;
        logger
          .info`Applying the leader's commit feed failed; the copy is restored from the lineage instead: ${error}`;
        this.#fail(`applying the leader's commits failed: ${errorText(error)}`);
      }
    });
  }

  #fail(cause: string): void {
    this.#noteFailure(cause);
    this.#close();
  }

  /** the first cause stands: the close that follows it says less */
  #noteFailure(cause: string): void {
    if (this.#failure !== undefined) return;
    this.#failure = cause;
    this.#lastFailure = cause;
  }

  #close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    for (const resolve of this.#heads.values()) resolve(-1);
    this.#heads.clear();
    this.#wakeAppliedWaiters();
    if (socket !== undefined && socket.readyState <= WebSocket.OPEN) {
      try {
        socket.close(1000, "follower feed stopped");
      } catch {
        // Already closing.
      }
    }
  }

  #wakeAppliedWaiters(): void {
    for (const wake of [...this.#appliedWaiters]) wake();
    this.#appliedWaiters.clear();
  }
}
