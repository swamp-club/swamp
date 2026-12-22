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
 * checkouts share serve's own per-model lock, so client work and serve's runs
 * exclude each other; a covered partition refuses commits not naming its fenced
 * lease; shutdown never touches kept leases, and hands the command leases over
 */

import type { DataNameMarks } from "../domain/datastore_v3/commit_store.ts";
import type { PartitionKey } from "../domain/datastore_v3/partition_key.ts";
import {
  type CommandLeaseHandoverStore,
  handedOverLeaseEndsAt,
  MAX_HANDED_OVER_LEASES,
} from "../domain/datastore_v3/command_lease_handover.ts";
import {
  type PersistedLease,
  persistedLeaseExpiresAt,
  type PersistedLeaseStore,
} from "../domain/datastore_v3/persisted_lease.ts";
import {
  type CommandLeaseTtlStore,
  type EarlierTerms,
  SWAMP_COMMAND_LEASE_TTL_MS,
  takeoverGraceEndsAt,
} from "../domain/datastore_v3/takeover_grace.ts";
import { WRITER_LEASE_CLOCK_SKEW_MS } from "../domain/datastore_v3/writer_lease.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { LockTimeoutError } from "../domain/datastore/distributed_lock.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "datastore-locks"]);

export const MIN_LOCK_TTL_MS = 5_000;
export const MAX_LOCK_TTL_MS = 120_000;
export const DEFAULT_LOCK_TTL_MS = 30_000;
export const MAX_LOCK_WAIT_MS = 10_000;

/**
 * how long a lock request's id stays matched to its lease, or to its cancel:
 * past the longest a request can sit unanswered, behind a stopped leader
 * included, before the caller gives up on it
 */
export const LOCK_REQUEST_MEMORY_MS = 120_000;

export const MAX_REMEMBERED_LOCK_REQUESTS = 10_000;

/** so one caller's requests cannot push out another's cancels */
export const MAX_REMEMBERED_LOCK_REQUESTS_PER_PRINCIPAL = 1_000;

/**
 * a day, so a member can check one out before working offline; such a lease
 * keeps serve's own runs off the behavior until it ends, so an admin can end an
 * abandoned one
 */
export const MAX_HOLD_MS = 86_400_000;
export const MAX_LEASES_PER_PRINCIPAL = 256;
export const MAX_ADOPT_RETRY_MS = 30_000;
const RECORD_REMOVE_ATTEMPTS = 3;
const ADOPT_RETRY_MS = 1_000;
const RETRY_INTERVAL_MS = 100;

export type LockTarget =
  | {
    readonly kind: "model";
    readonly modelType: string;
    readonly modelId: string;
  }
  | {
    readonly kind: "workflow-run";
    readonly runId: string;
  };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE_TYPE_CHARS = new Set([
  "\\",
  ":",
  "*",
  "?",
  '"',
  "<",
  ">",
  "|",
  "%",
]);

function unsafeType(type: string): boolean {
  for (const char of type) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || UNSAFE_TYPE_CHARS.has(char)) {
      return true;
    }
  }
  return false;
}
const MAX_LOCK_KEY_LENGTH = 512;

/**
 * anything but the canonical key forms, including any key a path could escape
 * the lock directory with, is undefined
 */
export function parseLockKey(raw: unknown): LockTarget | undefined {
  if (
    typeof raw !== "string" || raw.length === 0 ||
    raw.length > MAX_LOCK_KEY_LENGTH
  ) {
    return undefined;
  }
  const parts = raw.split("/");
  if (parts[parts.length - 1] !== ".lock") return undefined;
  if (parts[0] === "workflow-run-claims" && parts.length === 3) {
    return UUID.test(parts[1])
      ? { kind: "workflow-run", runId: parts[1].toLowerCase() }
      : undefined;
  }
  if (parts[0] !== "data" || parts.length < 4) return undefined;
  const id = parts[parts.length - 2];
  const type = parts.slice(1, parts.length - 2).join("/");
  if (!UUID.test(id)) return undefined;
  let normalized: string;
  try {
    normalized = ModelType.create(type).normalized;
  } catch {
    return undefined;
  }
  if (
    unsafeType(normalized) ||
    normalized.split("/").some((segment) =>
      segment.length === 0 || segment === "." || segment === ".."
    )
  ) {
    return undefined;
  }
  return { kind: "model", modelType: normalized, modelId: id.toLowerCase() };
}

/**
 * The lock target whose lease covers `partition`: a behavior's partition
 * is covered by its model lock, a run's by its claim. Undefined for any
 * other partition, which no lease covers.
 */
export function lockTargetOfPartition(
  partition: PartitionKey,
): LockTarget | undefined {
  const identity = partition.identity;
  if (identity.kind === "model") {
    return {
      kind: "model",
      modelType: identity.type,
      modelId: identity.id.toLowerCase(),
    };
  }
  if (identity.kind === "run") {
    return { kind: "workflow-run", runId: identity.runId.toLowerCase() };
  }
  return undefined;
}

export function lockKeyOf(target: LockTarget): string {
  return target.kind === "model"
    ? `data/${target.modelType}/${target.modelId}/.lock`
    : `workflow-run-claims/${target.runId}/.lock`;
}

export interface TryLock {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
}

export function asTryLock(lock: object): TryLock {
  const candidate = lock as Partial<TryLock>;
  if (
    typeof candidate.tryAcquire !== "function" ||
    typeof candidate.release !== "function"
  ) {
    throw new Error(
      "Internal error: serve's datastore lock cannot be taken without waiting",
    );
  }
  return lock as TryLock;
}

export interface LeaseView {
  readonly leaseId: string;
  readonly lockKey: string;
  readonly ttlMs: number;
  readonly expiresAt: string;
  readonly fence?: number;
  readonly holdMs?: number;
}

export interface LeaseBase {
  readonly leaseFence: number | undefined;
  readonly names: readonly DataNameMarks[];
}

export interface AcquiredLease extends LeaseView {
  readonly floor?: readonly DataNameMarks[];
  /**
   * from receivedAt to the grant, read before the lease's TTL started, so a
   * holder counting its deadline from its send plus this never outlasts it
   */
  readonly waitedMs?: number;
}

export interface LiveLease {
  readonly lockKey: string;
  readonly target: LockTarget;
  readonly principal: string;
  readonly expiresAt: string;
  readonly explicit: boolean;
}

export interface FencedLease {
  readonly leaseId: string;
  readonly principal: string;
  readonly fence: number;
}

/**
 * ended the lease here but could not remove its kept record, so the next leader
 * would adopt it again; forcing the release again removes it
 */
export class LeaseRecordNotRemovedError extends Error {
  constructor(readonly lockKey: string, cause: unknown) {
    super(
      `The lease on ${lockKey} ended, but its kept record could not be ` +
        `removed, so the lease may return at the next leader takeover. ` +
        `Force the release again once the control plane is reachable.`,
      { cause },
    );
    this.name = "LeaseRecordNotRemovedError";
  }
}

export type LockHolder = "caller" | "other" | "serve";

/** who holds a lease, said to callers who may take its lock */
export interface LeaseHolder {
  readonly principal: string;
  readonly explicit: boolean;
  readonly expiresAt: string;
}

export type AcquireOutcome =
  | { readonly kind: "acquired"; readonly lease: AcquiredLease }
  | {
    readonly kind: "held";
    readonly heldBy: LockHolder;
    /** absent when serve's own work holds it */
    readonly holder?: LeaseHolder;
  }
  | { readonly kind: "too-many" }
  // an explicit lease the leader could not record, so a takeover would end it:
  // refused rather than granted
  | { readonly kind: "not-kept" }
  // a command lease whose TTL could not be recorded, or asked of a leader
  // that may have been taken over meanwhile
  | { readonly kind: "not-leading" };

export interface LeasePersistence {
  readonly store: PersistedLeaseStore;
  readonly leaderFence: () => number | undefined;
  readonly skewMs?: number;
  /** absent, command leases end with their leader */
  readonly handover?: {
    readonly store: CommandLeaseHandoverStore;
    /** its writer lease is confirmed: a deposed leader hands nothing over */
    readonly leads: () => boolean;
  };
}

/** only a serve node peers can reach, so one a team can take over from */
export interface TakeoverGraceOptions {
  readonly store: CommandLeaseTtlStore;
  readonly leads: () => boolean;
  readonly address: string;
}

export interface DatastoreLockLeasesOptions {
  readonly createLock: (target: LockTarget) => Promise<TryLock>;
  readonly now?: () => number;
  readonly minTtlMs?: number;
  readonly maxTtlMs?: number;
  readonly maxWaitMs?: number;
  readonly maxLeasesPerPrincipal?: number;
  readonly maxHoldMs?: number;
  readonly retryIntervalMs?: number;
  readonly persistence?: LeasePersistence;
  readonly adoptRetryMs?: number;
  readonly takeoverGrace?: TakeoverGraceOptions;
}

interface Lease {
  readonly id: string;
  readonly principal: string;
  readonly key: string;
  readonly target: LockTarget;
  readonly lock: TryLock;
  ttlMs: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly fence: number | undefined;
  holdMs: number | undefined;
  /** a command lease's expiry without the skew an adoption allowed it */
  endsAt: number;
  readonly requestId: string | undefined;
}

/** a lease an earlier leader left, as this one takes it on */
interface AdoptableLease {
  readonly leaseId: string;
  readonly lockKey: string;
  readonly principal: string;
  readonly fence: number;
  readonly ttlMs: number;
  readonly holdMs: number | undefined;
  readonly endsAt: number;
  readonly expiresAt: number;
  readonly requestId?: string;
  /** removes what would let a later leader adopt it, when that is its own */
  readonly forget: () => Promise<void>;
}

/**
 * one per lock key at most; ends on release, TTL passing without renewal, or
 * shutdown; dispose awaits every release it starts
 */
export class DatastoreLockLeases {
  readonly #createLock: (target: LockTarget) => Promise<TryLock>;
  readonly #now: () => number;
  readonly #minTtlMs: number;
  readonly #maxTtlMs: number;
  readonly #maxWaitMs: number;
  readonly #maxPerPrincipal: number;
  readonly #maxHoldMs: number;
  readonly #retryIntervalMs: number;
  readonly #leases = new Map<string, Lease>();
  readonly #byKey = new Map<string, string>();
  readonly #waiters = new Map<string, Waiter[]>();
  /**
   * by principal and request id, oldest first: the lease granted for it, or
   * none once its caller cancelled it
   */
  readonly #requests = new Map<
    string,
    {
      readonly principal: string;
      readonly leaseId?: string;
      readonly until: number;
    }
  >();
  readonly #requestsBy = new Map<string, number>();
  readonly #releasing = new Set<Promise<void>>();
  /**
   * The highest fence issued per lock key by this process, so two leases
   * on one key never share a fence even before a commit records one.
   */
  readonly #issued = new Map<string, number>();
  readonly #lifetime = new AbortController();
  readonly #acquiring = new Set<Promise<unknown>>();
  readonly #persistence: LeasePersistence | undefined;
  /**
   * until adopted, no lease may be taken, renewed, released or judged, or a
   * caller could take a key an adopted lease holds
   */
  #adopting = false;
  /**
   * While adopting, the lock keys of kept leases not adopted yet: every key
   * when the kept leases could not even be read. Serve's own runs wait on
   * them ({@link whenAdopted}).
   */
  #pendingAdoption: ReadonlySet<string> | "all" = new Set();
  #pendingLeaseIds: ReadonlySet<string> = new Set();
  readonly #adoptRetryMs: number;
  #adoptRetry: Promise<void> | undefined;
  #adoptRunning: Promise<unknown> | undefined;
  /** the fence whose prefix this lead marked complete, so a successor reads it */
  #adoptedFence: number | undefined;
  /**
   * handed-over leases not settled yet, by lock key; undefined until this lead
   * read them. Read once: a retry must not bring back one that ended since
   */
  #handedOver: Map<string, AdoptableLease> | undefined;
  #handoverStored = false;
  /**
   * Each lock key's last record write or removal: writes for one key run
   * one at a time, so a renewal's write never lands after the removal of
   * a lease that ended meanwhile.
   */
  readonly #recordWrites = new Map<string, Promise<void>>();
  readonly #grace: TakeoverGraceOptions | undefined;
  #graceEndsAt = 0;
  #graceUntil: string | undefined;
  /**
   * the last TTL record this process wrote; it covers a grant only under the
   * writer fence current at the grant, which a retaken lease moves, and only
   * while it carries the grace of the current lead
   */
  #written:
    | {
      readonly leaderFence: number;
      readonly ttlMs: number;
      readonly graceUntil: string | undefined;
    }
    | undefined;
  #ttlWrites: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(options: DatastoreLockLeasesOptions) {
    this.#createLock = options.createLock;
    this.#now = options.now ?? Date.now;
    this.#minTtlMs = options.minTtlMs ?? MIN_LOCK_TTL_MS;
    this.#maxTtlMs = options.maxTtlMs ?? MAX_LOCK_TTL_MS;
    this.#maxWaitMs = options.maxWaitMs ?? MAX_LOCK_WAIT_MS;
    this.#maxPerPrincipal = options.maxLeasesPerPrincipal ??
      MAX_LEASES_PER_PRINCIPAL;
    this.#maxHoldMs = options.maxHoldMs ?? MAX_HOLD_MS;
    this.#retryIntervalMs = options.retryIntervalMs ?? RETRY_INTERVAL_MS;
    this.#persistence = options.persistence;
    this.#adopting = options.persistence !== undefined;
    if (this.#adopting) this.#pendingAdoption = "all";
    this.#adoptRetryMs = options.adoptRetryMs ?? ADOPT_RETRY_MS;
    this.#grace = options.takeoverGrace;
  }

  /** until it passes, a lease an earlier leader granted may still be held */
  takeoverGraceRemainingMs(): number {
    return Math.max(0, this.#graceEndsAt - this.#now());
  }

  /**
   * until kept leases are adopted the API answers the lease listing, and each
   * write to a still-pending key, with serve_not_leader
   */
  get adopting(): boolean {
    return this.#adopting;
  }

  /** a kept lease on the key, or possibly on it, is not adopted yet */
  adoptionPending(lockKey: string): boolean {
    if (!this.#adopting) return false;
    const pending = this.#pendingAdoption;
    return pending === "all" || pending.has(lockKey);
  }

  /**
   * its key's kept lease is not adopted yet, or kept leases could not be read
   * so any key may hold one; a target no lease covers waits only in the second
   * case
   */
  adoptionPendingFor(target: LockTarget | undefined): boolean {
    if (!this.#adopting) return false;
    if (this.#pendingAdoption === "all") return true;
    return target !== undefined && this.#pendingAdoption.has(lockKeyOf(target));
  }

  /**
   * it is a kept lease not adopted yet, or kept leases could not be read so it
   * may be one; any other lease not live here is answered as lost
   */
  leaseAdoptionPending(leaseId: string): boolean {
    if (!this.#adopting) return false;
    return this.#pendingAdoption === "all" ||
      (this.#pendingLeaseIds.has(leaseId) && !this.#leases.has(leaseId));
  }

  /**
   * serve's runs take their locks apart from the lease API, so without this a
   * run could take the lock of a behavior whose holder still holds its kept
   * lease
   */
  async whenAdopted(lockKey: string, maxWaitMs: number): Promise<void> {
    const started = this.#now();
    while (
      this.adoptionPending(lockKey) || this.takeoverGraceRemainingMs() > 0
    ) {
      if (this.#disposed || this.#now() - started >= maxWaitMs) {
        throw new LockTimeoutError(lockKey, null, this.#now() - started, {
          message:
            `Lock "${lockKey}" waits for the leases granted before this serve led to be adopted or to end — timed out after ${
              this.#now() - started
            }ms`,
        });
      }
      await delay(this.#retryIntervalMs, this.#lifetime.signal);
    }
  }

  /** a team can take it over, so a shorter command lease shortens the grace */
  get takesOverWithGrace(): boolean {
    return this.#grace !== undefined;
  }

  get ttlBounds(): { readonly min: number; readonly max: number } {
    return { min: this.#minTtlMs, max: this.#maxTtlMs };
  }

  get maxWaitMs(): number {
    return this.#maxWaitMs;
  }

  get size(): number {
    return this.#leases.size;
  }

  /**
   * a lock taken after the signal aborted (the caller hung up) is released
   * again; ttlMs must already be within the TTL bounds
   */
  async acquire(request: {
    readonly principal: string;
    readonly target: LockTarget;
    readonly ttlMs: number;
    readonly waitMs: number;
    readonly signal: AbortSignal;
    readonly fenced?: () => Promise<LeaseBase>;
    readonly holdMs?: number;
    readonly budgetMs?: number;
    readonly requestId?: string;
    /** performance.now() when the request arrived */
    readonly receivedAt?: number;
  }): Promise<AcquireOutcome> {
    if (this.#disposed) return { kind: "held", heldBy: "serve" };
    const attempt = this.#acquire(request);
    this.#acquiring.add(attempt);
    try {
      return await attempt;
    } finally {
      this.#acquiring.delete(attempt);
    }
  }

  async #acquire(request: {
    readonly principal: string;
    readonly target: LockTarget;
    readonly ttlMs: number;
    readonly waitMs: number;
    readonly signal: AbortSignal;
    readonly fenced?: () => Promise<LeaseBase>;
    readonly holdMs?: number;
    readonly budgetMs?: number;
    readonly requestId?: string;
    /** performance.now() when the request arrived */
    readonly receivedAt?: number;
  }): Promise<AcquireOutcome> {
    const { principal, target, ttlMs } = request;
    const cancelled = () =>
      request.requestId !== undefined &&
      this.#requestCancelled(principal, request.requestId);
    if (cancelled()) return { kind: "held", heldBy: "serve" };
    if (this.#heldBy(principal) >= this.#maxPerPrincipal) {
      return { kind: "too-many" };
    }
    const key = lockKeyOf(target);
    const signal = AbortSignal.any([request.signal, this.#lifetime.signal]);
    const deadline = this.#now() + Math.min(
      Math.max(0, request.waitMs),
      this.#maxWaitMs,
    );
    const lock = await this.#createLock(target);
    const waiter = idleWaiter();
    let queued = false;
    let taken = false;
    try {
      while (true) {
        // Only the longest waiter tries, so a newcomer cannot take the lock
        // from under it; the retry interval still bounds each wait in case
        // the lock frees without a lease here ending.
        const first = this.#waiters.get(key)?.[0];
        if (
          (first === undefined || first === waiter) &&
          !this.#byKey.has(key) && await lock.tryAcquire()
        ) {
          taken = true;
          break;
        }
        // waiting helps only for a lease that may end within the caller's
        // whole wait: an explicit lease that outlasts it is answered now
        const outlasts = request.budgetMs !== undefined &&
          this.#explicitUntil(key) > this.#now() + request.budgetMs;
        if (
          signal.aborted || cancelled() || outlasts || this.#now() >= deadline
        ) {
          return this.#held(key, principal);
        }
        if (!queued) {
          const queue = this.#waiters.get(key) ?? [];
          queue.push(waiter);
          this.#waiters.set(key, queue);
          queued = true;
        }
        await waitTurn(waiter, this.#retryIntervalMs, signal);
      }
    } finally {
      if (queued) this.#leaveQueue(key, waiter, !taken);
    }
    if (
      request.holdMs === undefined && this.#grace !== undefined &&
      !await this.#recordCommandTtl(ttlMs)
    ) {
      await this.#releaseTaken(key, lock);
      return { kind: "not-leading" };
    }
    // Taken for a caller that hung up or cancelled, or during shutdown:
    // nobody will renew or release it, so it goes now.
    if (signal.aborted || cancelled() || this.#disposed) {
      await this.#releaseTaken(key, lock);
      return { kind: "held", heldBy: "serve" };
    }
    // Checked again now the lock is taken: concurrent acquires by one
    // principal must not pass the cap together.
    if (this.#heldBy(principal) >= this.#maxPerPrincipal) {
      await this.#releaseTaken(key, lock);
      return { kind: "too-many" };
    }
    let fence: number | undefined;
    let floor: readonly DataNameMarks[] | undefined;
    if (request.fenced !== undefined) {
      let base: LeaseBase;
      try {
        base = await request.fenced();
      } catch (error) {
        await this.#releaseTaken(key, lock);
        throw error;
      }
      fence = Math.max(base.leaseFence ?? 0, this.#issued.get(key) ?? 0) + 1;
      this.#issued.set(key, fence);
      floor = base.names;
    }
    // a leader taken over, whose fence moved, or leading again in a new
    // grace since the TTL was recorded may grant nothing
    if (
      request.holdMs === undefined && this.#grace !== undefined &&
      (!this.#covers(ttlMs) || !this.#grace.leads() ||
        this.takeoverGraceRemainingMs() > 0)
    ) {
      await this.#releaseTaken(key, lock);
      return { kind: "not-leading" };
    }
    // Checked again after the read: the caller may have hung up or
    // cancelled, or shutdown begun, meanwhile; nobody would renew or release
    // the lease.
    if (signal.aborted || cancelled() || this.#disposed) {
      await this.#releaseTaken(key, lock);
      return { kind: "held", heldBy: "serve" };
    }
    const waitedMs = request.receivedAt === undefined
      ? undefined
      : Math.max(0, Math.floor(performance.now() - request.receivedAt));
    const lease: Lease = {
      id: crypto.randomUUID(),
      principal,
      key,
      target,
      lock,
      ttlMs,
      expiresAt: this.#now() + ttlMs,
      timer: undefined,
      fence,
      holdMs: request.holdMs,
      endsAt: this.#now() + ttlMs,
      requestId: request.requestId,
    };
    this.#leases.set(lease.id, lease);
    this.#byKey.set(key, lease.id);
    this.#schedule(lease);
    if (request.requestId !== undefined) {
      this.#rememberRequest(principal, request.requestId, lease.id);
    }
    // Recorded pending first, so a write that landed though its reply did
    // not names a lease no leader adopts; refused, its record goes if it
    // can. Then confirmed: a confirmation that fails keeps the lease, which
    // a takeover may end, and the next renewal confirms it.
    const pending = await this.#keep(lease, { pending: true });
    if (pending === "failed") {
      await this.#forget(lease);
      await this.#end(lease, { forget: false });
      return { kind: "not-kept" };
    }
    // Ended meanwhile (a forced release): its record went with it, and the
    // caller was never granted it.
    if (pending === "ended") return { kind: "not-kept" };
    const confirmed = await this.#keep(lease);
    if (confirmed === "ended") return { kind: "not-kept" };
    if (confirmed === "failed") {
      logger
        .warn`The lease on ${lease.key} is granted, but a leader takeover before its next renewal ends it: its record could not be confirmed`;
    }
    return {
      kind: "acquired",
      lease: {
        ...view(lease),
        ...(floor === undefined ? {} : { floor }),
        ...(waitedMs === undefined ? {} : { waitedMs }),
      },
    };
  }

  lease(
    principal: string,
    leaseId: string,
  ): { readonly view: LeaseView; readonly target: LockTarget } | undefined {
    const lease = this.#leases.get(leaseId);
    if (lease === undefined || lease.principal !== principal) return undefined;
    return { view: view(lease), target: lease.target };
  }

  get holdBounds(): { readonly min: number; readonly max: number } {
    return { min: this.#minTtlMs, max: this.#maxHoldMs };
  }

  fencedLeaseOn(target: LockTarget): FencedLease | undefined {
    const id = this.#byKey.get(lockKeyOf(target));
    const lease = id === undefined ? undefined : this.#leases.get(id);
    if (lease === undefined || lease.fence === undefined) return undefined;
    return {
      leaseId: lease.id,
      principal: lease.principal,
      fence: lease.fence,
    };
  }

  list(prefix = ""): readonly LiveLease[] {
    return [...this.#leases.values()]
      .filter((lease) => lease.key.startsWith(prefix))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((lease) => ({
        lockKey: lease.key,
        target: lease.target,
        principal: lease.principal,
        expiresAt: new Date(lease.expiresAt).toISOString(),
        explicit: lease.holdMs !== undefined,
      }));
  }

  /**
   * undefined when it holds no such lease, so the lock may already be someone
   * else's
   */
  async renew(
    principal: string,
    leaseId: string,
    ttlMs: number,
    holdMs?: number,
  ): Promise<LeaseView | undefined | "not-leading"> {
    let lease = this.#leases.get(leaseId);
    if (lease === undefined || lease.principal !== principal) return undefined;
    if (
      this.#grace !== undefined && holdMs === undefined &&
      lease.holdMs === undefined
    ) {
      // unrecorded under the current fence, or deposed meanwhile: kept but
      // not extended, so the holder asks again within its deadline
      if (
        !await this.#recordCommandTtl(ttlMs) || !this.#covers(ttlMs) ||
        !this.#grace.leads()
      ) {
        return "not-leading";
      }
      lease = this.#leases.get(leaseId);
      if (lease === undefined) return undefined;
    }
    if (holdMs !== undefined) lease.holdMs = holdMs;
    lease.ttlMs = ttlMs;
    // a command lease renewed to a shorter TTL keeps its later expiry: a
    // holder whose reply was lost still counts on it
    lease.endsAt = lease.holdMs === undefined
      ? Math.max(lease.endsAt, this.#now() + ttlMs)
      : this.#now() + ttlMs;
    lease.expiresAt = lease.holdMs === undefined
      ? Math.max(lease.expiresAt, lease.endsAt)
      : lease.endsAt;
    this.#schedule(lease);
    // A renewal the leader could not record keeps the lease here; the
    // record keeps its older expiry until the next renewal records it. One
    // that ended while it was recorded (a forced release) renews nothing.
    if (await this.#keep(lease) === "ended") return undefined;
    return view(lease);
  }

  /**
   * a handed-over lease not settled yet may be the one granted for a request,
   * so a cancel cannot be confirmed
   */
  get handoverPending(): boolean {
    if (!this.#adopting || this.#persistence?.handover === undefined) {
      return false;
    }
    return this.#handedOver === undefined || this.#handedOver.size > 0;
  }

  /**
   * a caller that gave up on a lock request: the lease granted for it is
   * released, and one granted later from it is never granted
   */
  async cancelRequest(
    principal: string,
    requestId: string,
  ): Promise<"released" | "cancelled"> {
    const granted = this.#requests.get(requestKey(principal, requestId));
    this.#rememberRequest(principal, requestId, undefined);
    if (
      granted?.leaseId !== undefined &&
      await this.release(principal, granted.leaseId)
    ) {
      return "released";
    }
    return "cancelled";
  }

  #requestCancelled(principal: string, requestId: string): boolean {
    const entry = this.#requests.get(requestKey(principal, requestId));
    return entry !== undefined && entry.leaseId === undefined &&
      entry.until > this.#now();
  }

  #rememberRequest(
    principal: string,
    requestId: string,
    leaseId: string | undefined,
  ): void {
    const now = this.#now();
    for (const [key, entry] of this.#requests) {
      if (entry.until > now) break;
      this.#forgetRequest(key);
    }
    const key = requestKey(principal, requestId);
    this.#forgetRequest(key);
    if (
      (this.#requestsBy.get(principal) ?? 0) >=
        MAX_REMEMBERED_LOCK_REQUESTS_PER_PRINCIPAL
    ) {
      for (const [oldest, entry] of this.#requests) {
        if (entry.principal !== principal) continue;
        this.#forgetRequest(oldest);
        break;
      }
    }
    this.#requests.set(key, {
      principal,
      ...(leaseId !== undefined ? { leaseId } : {}),
      until: now + LOCK_REQUEST_MEMORY_MS,
    });
    this.#requestsBy.set(principal, (this.#requestsBy.get(principal) ?? 0) + 1);
    for (const oldest of this.#requests.keys()) {
      if (this.#requests.size <= MAX_REMEMBERED_LOCK_REQUESTS) break;
      this.#forgetRequest(oldest);
    }
  }

  #forgetRequest(key: string): void {
    const entry = this.#requests.get(key);
    if (entry === undefined) return;
    this.#requests.delete(key);
    const left = (this.#requestsBy.get(entry.principal) ?? 1) - 1;
    if (left > 0) this.#requestsBy.set(entry.principal, left);
    else this.#requestsBy.delete(entry.principal);
  }

  /**
   * an expired or already released lease is not an error to the caller, which
   * ends its hold either way
   */
  async release(principal: string, leaseId: string): Promise<boolean> {
    const lease = this.#leases.get(leaseId);
    if (lease === undefined || lease.principal !== principal) return false;
    await this.#end(lease, { forget: true });
    return true;
  }

  /**
   * an admin's way to recover an abandoned lease; its kept record goes too; the
   * holder's next commit naming it is refused as lost and its queued work is
   * later sent without it
   */
  async forceRelease(
    target: LockTarget,
  ): Promise<{ readonly principal: string } | undefined> {
    const key = lockKeyOf(target);
    const id = this.#byKey.get(key);
    const lease = id === undefined ? undefined : this.#leases.get(id);
    if (lease === undefined) {
      // A record an earlier forced release could not remove still goes.
      const failure = await this.#removeRecord(key);
      if (failure !== undefined) {
        throw new LeaseRecordNotRemovedError(key, failure);
      }
      return undefined;
    }
    logger
      .info`Lease on ${lease.key} held for ${lease.principal} force-released`;
    const failure = await this.#end(lease, { forget: true });
    if (failure !== undefined) {
      throw new LeaseRecordNotRemovedError(lease.key, failure);
    }
    return { principal: lease.principal };
  }

  /**
   * adopts the leases the previous leader left on taking the lead; one below
   * its partition's fence was superseded; lease requests wait, and a failed
   * adoption is retried until it succeeds or shutdown
   */
  async adopt(options: {
    readonly leaseFenceOf?: (target: LockTarget) => Promise<number | undefined>;
    /** it took the lead from following another node */
    readonly takeover?: boolean;
  } = {}): Promise<void> {
    const running = this.#adopt(options);
    this.#adoptRunning = running;
    await running;
  }

  async #adopt(options: {
    readonly leaseFenceOf?: (target: LockTarget) => Promise<number | undefined>;
    readonly takeover?: boolean;
  }): Promise<void> {
    const persistence = this.#persistence;
    const leaderFence = persistence?.leaderFence();
    if (persistence === undefined || leaderFence === undefined) {
      this.#adopting = false;
      return;
    }
    // Each lead adopts afresh: lease requests wait until it has, even in a
    // process that led before.
    this.#adopting = true;
    this.#pendingAdoption = "all";
    this.#adoptedFence = undefined;
    this.#handedOver = undefined;
    this.#handoverStored = false;
    if (this.#grace !== undefined) {
      // no waiting request is granted until this lead's grace is known
      this.#graceEndsAt = Number.POSITIVE_INFINITY;
      await this.#startGrace(
        this.#grace,
        leaderFence,
        persistence,
        options.takeover === true,
      );
    }
    const attempt = (first = false) =>
      this.#tryAdopt(persistence, leaderFence, options.leaseFenceOf, first);
    if (await attempt(true)) {
      this.#adopting = false;
      return;
    }
    this.#adoptRetry = this.#retryAdopt(attempt);
  }

  async #startGrace(
    grace: TakeoverGraceOptions,
    leaderFence: number,
    persistence: LeasePersistence,
    takeover: boolean,
  ): Promise<void> {
    const leadAt = this.#now();
    let terms: EarlierTerms | undefined;
    try {
      terms = await grace.store.earlierTerms(leaderFence);
    } catch (error) {
      logger
        .warn`Could not read the command lease TTLs of the leaders before this one, so lock requests wait the longest TTL: ${error}`;
    }
    const endsAt = takeoverGraceEndsAt({
      leadAt,
      leaderFence,
      terms,
      maxTtlMs: this.#maxTtlMs,
      skewMs: persistence.skewMs ?? WRITER_LEASE_CLOCK_SKEW_MS,
      address: grace.address,
      takeover,
    });
    this.#graceEndsAt = endsAt;
    this.#graceUntil = endsAt > leadAt
      ? new Date(endsAt).toISOString()
      : undefined;
    // carries the grace and every live lease, so the records before it may go
    if (await this.#recordCommandTtl(0)) {
      try {
        await grace.store.removeBelow(leaderFence);
      } catch (error) {
        logger
          .warn`Removing the command lease TTLs of earlier leaders failed: ${error}`;
      }
    }
    if (endsAt > leadAt) {
      logger
        .info`Lock requests wait ${
        endsAt - leadAt
      }ms after this leader took over, until any command lease a leader before it granted has ended`;
    }
  }

  /**
   * a renewal to a shorter TTL leaves the lease its time left, so that counts
   * too: a successor leads no earlier than now
   */
  #liveCommandTtlMs(): number {
    const now = this.#now();
    let longest = 0;
    for (const lease of this.#leases.values()) {
      if (lease.holdMs === undefined) {
        longest = Math.max(longest, lease.ttlMs, lease.expiresAt - now);
      }
    }
    return longest;
  }

  /**
   * a record under the writer fence current now covers the TTL and every
   * live command lease, so a successor's grace counts them
   */
  #covers(ttlMs: number): boolean {
    const written = this.#written;
    return written !== undefined &&
      written.leaderFence === this.#persistence?.leaderFence() &&
      written.graceUntil === this.#graceUntil &&
      written.ttlMs >= Math.max(ttlMs, this.#liveCommandTtlMs());
  }

  async #recordCommandTtl(ttlMs: number): Promise<boolean> {
    const grace = this.#grace;
    if (grace === undefined) return true;
    if (this.#covers(ttlMs)) return true;
    const write = this.#ttlWrites.then(async () => {
      const leaderFence = this.#persistence?.leaderFence();
      if (leaderFence === undefined) return false;
      if (this.#covers(ttlMs)) return true;
      const longest = Math.max(ttlMs, this.#liveCommandTtlMs());
      const graceUntil = this.#graceUntil;
      try {
        await grace.store.record({
          leaderFence,
          ttlMs: longest,
          address: grace.address,
          ...(graceUntil !== undefined ? { graceUntil } : {}),
        });
      } catch (error) {
        logger
          .warn`Recording a command lease TTL of ${longest}ms failed: ${error}`;
        return false;
      }
      this.#written = { leaderFence, ttlMs: longest, graceUntil };
      return true;
    });
    this.#ttlWrites = write.then(() => {}, () => {});
    return await write;
  }

  /**
   * the record follows the command leases that may still be live, so one long
   * lease costs a successor its grace only while it could be held; coverage
   * drops before the write, so a longer grant meanwhile raises the record first
   */
  #lowerCommandTtl(): void {
    const written = this.#written;
    if (this.#grace === undefined || this.#disposed || written === undefined) {
      return;
    }
    const target = Math.max(
      this.#liveCommandTtlMs(),
      SWAMP_COMMAND_LEASE_TTL_MS,
    );
    if (written.ttlMs <= target) return;
    const lowered = { ...written, ttlMs: target };
    this.#written = lowered;
    const grace = this.#grace;
    const write = this.#ttlWrites.then(async () => {
      if (
        this.#written !== lowered ||
        this.#persistence?.leaderFence() !== lowered.leaderFence
      ) {
        return;
      }
      try {
        await grace.store.record({
          leaderFence: lowered.leaderFence,
          ttlMs: target,
          address: grace.address,
          ...(lowered.graceUntil !== undefined
            ? { graceUntil: lowered.graceUntil }
            : {}),
        });
      } catch (error) {
        // the stored record stays higher than coverage here, which only
        // lengthens a successor's grace
        logger
          .warn`Lowering the recorded command lease TTL to ${target}ms failed: ${error}`;
      }
    });
    this.#ttlWrites = write;
  }

  async #tryAdopt(
    persistence: LeasePersistence,
    leaderFence: number,
    leaseFenceOf:
      | ((target: LockTarget) => Promise<number | undefined>)
      | undefined,
    first: boolean,
  ): Promise<boolean> {
    try {
      const kept = await persistence.store.adopt(leaderFence, {
        signal: this.#lifetime.signal,
      });
      if (this.#disposed) return false;
      this.#adoptedFence = leaderFence;
      const skewMs = persistence.skewMs ?? WRITER_LEASE_CLOCK_SKEW_MS;
      const handedOver = await this.#readHandover(
        persistence,
        leaderFence,
        skewMs,
      );
      // an explicit lease wins its key: a leftover handover may be older
      for (const record of kept) {
        if (persistedLeaseExpiresAt(record, skewMs) > this.#now()) {
          handedOver.delete(record.lockKey);
        }
      }
      // known now: only these keys may hold a kept lease; one this leader
      // already holds under the record's own id is not pending, so a retry
      // never holds back its writes
      const waiting = kept.filter((record) =>
        this.#byKey.get(record.lockKey) !== record.leaseId
      );
      const pending = new Set([
        ...waiting.map((record) => record.lockKey),
        ...handedOver.keys(),
      ]);
      const pendingIds = new Set([
        ...waiting.map((record) => record.leaseId),
        ...[...handedOver.values()].map((lease) => lease.leaseId),
      ]);
      this.#pendingAdoption = pending;
      this.#pendingLeaseIds = pendingIds;
      let finished = true;
      // a busy lock holds back no other lease on the first pass: a command
      // lease has seconds left, and no renewal is answered before it ends
      const waitMs = first ? 0 : this.#maxWaitMs;
      // the shortest-lived first, so before the explicit ones
      for (const lease of [...handedOver.values()]) {
        if (this.#disposed) return false;
        if (await this.#adoptOne(lease, leaseFenceOf, waitMs)) {
          handedOver.delete(lease.lockKey);
          pending.delete(lease.lockKey);
          pendingIds.delete(lease.leaseId);
        } else {
          finished = false;
        }
      }
      if (!await this.#dropHandover(leaderFence)) finished = false;
      for (const record of kept) {
        if (this.#disposed) return false;
        // A lease whose lock serve could not take yet is still live: its
        // record stays, and the adoption is tried again for it.
        if (
          !await this.#adoptOne(
            this.#adoptableOf(record, leaderFence, skewMs),
            leaseFenceOf,
            waitMs,
          )
        ) {
          finished = false;
        } else {
          pending.delete(record.lockKey);
          pendingIds.delete(record.leaseId);
        }
      }
      return finished;
    } catch (error) {
      // Which keys hold a kept lease is not known: serve's own runs wait
      // on every key until it is.
      this.#pendingAdoption = "all";
      logger
        .warn`Could not adopt the leases kept before this leader; lease requests wait while it is tried again: ${error}`;
      return false;
    }
  }

  async #retryAdopt(attempt: () => Promise<boolean>): Promise<void> {
    let wait = this.#adoptRetryMs;
    while (!this.#disposed) {
      await delay(wait, this.#lifetime.signal);
      if (this.#disposed) return;
      if (await attempt()) {
        this.#adopting = false;
        logger.info`Adopted the leases kept before this leader`;
        return;
      }
      wait = Math.min(wait * 2, MAX_ADOPT_RETRY_MS);
    }
  }

  #adoptableOf(
    record: PersistedLease,
    leaderFence: number,
    skewMs: number,
  ): AdoptableLease {
    const expiresAt = persistedLeaseExpiresAt(record, skewMs);
    return {
      leaseId: record.leaseId,
      lockKey: record.lockKey,
      principal: record.principal,
      fence: record.fence,
      ttlMs: record.holdMs,
      holdMs: record.holdMs,
      endsAt: expiresAt,
      expiresAt,
      forget: () =>
        this.#persistence!.store.remove(leaderFence, record.lockKey),
    };
  }

  async #readHandover(
    persistence: LeasePersistence,
    leaderFence: number,
    skewMs: number,
  ): Promise<Map<string, AdoptableLease>> {
    if (this.#handedOver !== undefined) return this.#handedOver;
    const handover = await persistence.handover?.store.readHandover(
      leaderFence,
    );
    const now = this.#now();
    const leases = new Map<string, AdoptableLease>();
    for (const lease of handover?.leases ?? []) {
      const ttlMs = Math.min(lease.ttlMs, this.#maxTtlMs);
      const endsAt = handedOverLeaseEndsAt(
        lease,
        handover!.recordedAt,
        now,
        this.#maxTtlMs,
      );
      leases.set(lease.lockKey, {
        leaseId: lease.leaseId,
        lockKey: lease.lockKey,
        principal: lease.principal,
        fence: lease.fence,
        ttlMs,
        holdMs: undefined,
        endsAt,
        expiresAt: endsAt + skewMs,
        ...(lease.requestId === undefined
          ? {}
          : { requestId: lease.requestId }),
        // its key's own record, if any, is another lease's
        forget: () => Promise.resolve(),
      });
    }
    this.#handoverStored = handover !== undefined;
    this.#handedOver = leases;
    return leases;
  }

  /**
   * only once every lease in it is settled and a TTL record covers those held
   * here: until then a leader after a crash needs one of the two to know of them
   */
  async #dropHandover(leaderFence: number): Promise<boolean> {
    if (!this.#handoverStored) return true;
    if (this.#handedOver !== undefined && this.#handedOver.size > 0) {
      return false;
    }
    if (!await this.#recordCommandTtl(0)) return false;
    // a shutdown writes its own in its place
    if (this.#disposed) return false;
    try {
      await this.#persistence?.handover?.store.removeHandover(leaderFence);
    } catch (error) {
      logger
        .warn`Removing the handed-over leases failed; it is tried again: ${error}`;
      return false;
    }
    this.#handoverStored = false;
    return true;
  }

  async #adoptOne(
    record: AdoptableLease,
    leaseFenceOf:
      | ((target: LockTarget) => Promise<number | undefined>)
      | undefined,
    waitMs: number,
  ): Promise<boolean> {
    const forget = async (why: string) => {
      // A shutdown deletes nothing: the lease may be live, and the next
      // leader adopts it.
      if (this.#disposed) return;
      logger.info`Not adopting the lease on ${record.lockKey}: ${why}`;
      try {
        await record.forget();
      } catch (error) {
        logger
          .warn`Removing the lease record for ${record.lockKey} failed: ${error}`;
      }
    };
    const target = parseLockKey(record.lockKey);
    if (target === undefined || lockKeyOf(target) !== record.lockKey) {
      await forget("its lock key is not canonical");
      return true;
    }
    if (record.expiresAt <= this.#now()) {
      await forget("it expired");
      return true;
    }
    const holding = this.#byKey.get(record.lockKey);
    // Adopted by an earlier try that did not finish: kept as it is.
    if (holding === record.leaseId) return true;
    if (holding !== undefined) {
      await forget("this leader already holds its lock");
      return true;
    }
    let partitionFence: number | undefined;
    try {
      partitionFence = await leaseFenceOf?.(target);
    } catch (error) {
      logger
        .warn`Reading the lease fence of ${record.lockKey} failed: ${error}`;
    }
    if (partitionFence !== undefined && partitionFence > record.fence) {
      await forget("a later lease superseded it");
      return true;
    }
    const lock = await this.#createLock(target);
    const deadline = this.#now() + waitMs;
    let taken = await lock.tryAcquire();
    while (!taken && this.#now() < deadline && !this.#disposed) {
      await delay(this.#retryIntervalMs, this.#lifetime.signal);
      taken = await lock.tryAcquire();
    }
    if (!taken) {
      // The lease is live: a lock still held here (a run of the leader
      // before, not yet past its TTL) must not cost its holder the lease.
      logger
        .info`Serve's own lock for ${record.lockKey} is held; adopting its lease is tried again`;
      return false;
    }
    const lease: Lease = {
      id: record.leaseId,
      principal: record.principal,
      key: record.lockKey,
      target,
      lock,
      ttlMs: record.ttlMs,
      expiresAt: record.expiresAt,
      timer: undefined,
      fence: record.fence,
      holdMs: record.holdMs,
      endsAt: record.endsAt,
      requestId: record.requestId,
    };
    this.#leases.set(lease.id, lease);
    this.#byKey.set(lease.key, lease.id);
    this.#issued.set(
      lease.key,
      Math.max(record.fence, this.#issued.get(lease.key) ?? 0),
    );
    this.#schedule(lease);
    if (record.requestId !== undefined) {
      this.#rememberRequest(record.principal, record.requestId, lease.id);
    }
    logger
      .info`Adopted the lease on ${lease.key} held for ${lease.principal} (fence ${lease.fence})`;
    return true;
  }

  /**
   * no lease is granted or adopted from here on, and nothing waits any longer;
   * those held stay renewable and releasable until dispose
   */
  stop(): void {
    this.#disposed = true;
    this.#lifetime.abort();
  }

  /**
   * the kept records stay: a leader shuts down when it loses the lead and its
   * successor holds those leases. Command leases are handed over, so call it
   * once no request can renew or release one any more
   */
  async dispose(): Promise<void> {
    this.stop();
    await this.#adoptRetry;
    await Promise.allSettled([this.#adoptRunning]);
    await Promise.allSettled([...this.#acquiring]);
    await this.#handOver();
    await Promise.allSettled(
      [...this.#leases.values()].map((lease) =>
        this.#end(lease, { forget: false })
      ),
    );
    await Promise.allSettled([...this.#releasing]);
    await this.#ttlWrites;
  }

  /**
   * under the fence adopted at, since a fence moved in place leaves its prefix
   * unmarked and unread. Leases still unsettled here go on to the next leader
   */
  async #handOver(): Promise<void> {
    const handover = this.#persistence?.handover;
    const leaderFence = this.#adoptedFence;
    if (
      handover === undefined || leaderFence === undefined ||
      this.#handedOver === undefined || !handover.leads()
    ) {
      return;
    }
    const held = [...this.#leases.values()].flatMap((lease) =>
      lease.holdMs !== undefined || lease.fence === undefined ? [] : [{
        leaseId: lease.id,
        lockKey: lease.key,
        principal: lease.principal,
        fence: lease.fence,
        ttlMs: lease.ttlMs,
        endsAt: lease.endsAt,
        requestId: lease.requestId,
      }]
    );
    const now = this.#now();
    const unsettled = [...this.#handedOver.values()].filter((lease) =>
      !this.#byKey.has(lease.lockKey) && lease.expiresAt > now
    );
    const all = [...held, ...unsettled];
    if (all.length === 0 && !this.#handoverStored) return;
    const leases = all.slice(0, MAX_HANDED_OVER_LEASES);
    if (leases.length < all.length) {
      logger
        .warn`Too many leases to hand over, so some commands are cancelled: ${leases.length} of ${all.length} kept`;
    }
    try {
      if (leases.length === 0) {
        await handover.store.removeHandover(leaderFence);
        return;
      }
      await handover.store.saveHandover(leaderFence, {
        recordedAt: new Date(now).toISOString(),
        leases: leases.map((lease) => ({
          leaseId: lease.leaseId,
          lockKey: lease.lockKey,
          principal: lease.principal,
          fence: lease.fence,
          ttlMs: lease.ttlMs,
          remainingMs: Math.floor(lease.endsAt - now),
          ...(lease.requestId === undefined
            ? {}
            : { requestId: lease.requestId }),
        })),
      });
      logger
        .info`Handed the leases of running commands over to the next leader: ${leases.length}`;
    } catch (error) {
      logger
        .warn`Handing the leases of running commands over failed, so those commands are cancelled: ${error}`;
    }
  }

  /**
   * a command's lease is never recorded here; the write runs after earlier
   * writes and removals for its key and only while the lease is live, so it
   * never lands after its own removal
   */
  async #keep(
    lease: Lease,
    options: { readonly pending?: true } = {},
  ): Promise<"kept" | "failed" | "ended"> {
    const persistence = this.#persistence;
    if (
      persistence === undefined || lease.holdMs === undefined ||
      lease.fence === undefined
    ) {
      return "kept";
    }
    const holdMs = lease.holdMs;
    const fence = lease.fence;
    return await this.#serialized(lease.key, async () => {
      if (this.#leases.get(lease.id) !== lease) return "ended";
      const leaderFence = persistence.leaderFence();
      if (leaderFence === undefined) return "kept";
      const now = this.#now();
      try {
        await persistence.store.save(leaderFence, {
          leaseId: lease.id,
          lockKey: lease.key,
          principal: lease.principal,
          fence,
          holdMs,
          remainingMs: Math.max(0, lease.expiresAt - now),
          recordedAt: new Date(now).toISOString(),
          leaderFence,
          ...options,
        });
        // Ended while it was written: the removal its end queued runs after
        // this write, so the record goes; the lease was not kept.
        return this.#leases.get(lease.id) === lease ? "kept" : "ended";
      } catch (error) {
        logger.warn`Recording the lease on ${lease.key} failed: ${error}`;
        return "failed";
      }
    });
  }

  async #serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.#recordWrites.get(key) ?? Promise.resolve();
    const run = before.then(fn);
    const settled = run.then(() => {}, () => {});
    this.#recordWrites.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.#recordWrites.get(key) === settled) {
        this.#recordWrites.delete(key);
      }
    }
  }

  async #forget(lease: Lease): Promise<unknown> {
    if (lease.holdMs === undefined) return undefined;
    return await this.#removeRecord(lease.key);
  }

  async #removeRecord(key: string): Promise<unknown> {
    const persistence = this.#persistence;
    if (persistence === undefined) return undefined;
    const leaderFence = persistence.leaderFence();
    if (leaderFence === undefined) return undefined;
    const failure = await this.#serialized(key, async () => {
      let last: unknown;
      for (let attempt = 1; attempt <= RECORD_REMOVE_ATTEMPTS; attempt++) {
        try {
          await persistence.store.remove(leaderFence, key);
          return undefined;
        } catch (error) {
          last = error;
        }
      }
      return last ?? new Error("the lease record could not be removed");
    });
    if (failure === undefined) return undefined;
    logger
      .warn`Removing the lease record for ${key} failed, so the lease may return at the next leader takeover: ${failure}`;
    return failure;
  }

  #heldBy(principal: string): number {
    let count = 0;
    for (const lease of this.#leases.values()) {
      if (lease.principal === principal) count++;
    }
    return count;
  }

  #held(key: string, principal: string): AcquireOutcome {
    const id = this.#byKey.get(key);
    const lease = id === undefined ? undefined : this.#leases.get(id);
    return {
      kind: "held",
      heldBy: this.#holderOf(key, principal),
      ...(lease === undefined ? {} : {
        holder: {
          principal: lease.principal,
          explicit: lease.holdMs !== undefined,
          expiresAt: new Date(lease.expiresAt).toISOString(),
        },
      }),
    };
  }

  /** when the key's explicit lease ends, or 0 when none holds it */
  #explicitUntil(key: string): number {
    const id = this.#byKey.get(key);
    const lease = id === undefined ? undefined : this.#leases.get(id);
    return lease?.holdMs === undefined ? 0 : lease.expiresAt;
  }

  #holderOf(key: string, principal: string): LockHolder {
    const id = this.#byKey.get(key);
    const lease = id === undefined ? undefined : this.#leases.get(id);
    if (lease === undefined) return "serve";
    return lease.principal === principal ? "caller" : "other";
  }

  #schedule(lease: Lease): void {
    if (lease.timer !== undefined) clearTimeout(lease.timer);
    lease.timer = setTimeout(
      () => this.#expire(lease),
      Math.max(0, lease.expiresAt - this.#now()),
    );
  }

  #expire(lease: Lease): Promise<void> {
    lease.timer = undefined;
    if (this.#leases.get(lease.id) !== lease) return Promise.resolve();
    logger
      .info`Lease on ${lease.key} held for ${lease.principal} expired without a renewal; releasing it`;
    const ending: Promise<void> = this.#end(lease, { forget: true })
      .then(() => {})
      .finally(() => {
        this.#releasing.delete(ending);
      });
    this.#releasing.add(ending);
    return ending;
  }

  /** ends every lease past its expiry by the injected clock, as its timer would */
  async expireDueForTesting(): Promise<void> {
    const now = this.#now();
    const due = [...this.#leases.values()].filter((lease) =>
      lease.expiresAt <= now
    );
    for (const lease of due) {
      if (lease.timer !== undefined) clearTimeout(lease.timer);
      await this.#expire(lease);
    }
  }

  /**
   * forget removes the kept record too: on release, expiry or forced release,
   * never at shutdown
   */
  async #end(lease: Lease, options: { forget: boolean }): Promise<unknown> {
    if (lease.timer !== undefined) {
      clearTimeout(lease.timer);
      lease.timer = undefined;
    }
    if (this.#leases.get(lease.id) !== lease) return undefined;
    this.#leases.delete(lease.id);
    // The fence a later lease starts above is the partition's durable one:
    // a commit names its lease by id, so reusing an ended lease's unused
    // fence lets nothing through, and the map stays bounded by live leases.
    this.#issued.delete(lease.key);
    if (this.#byKey.get(lease.key) === lease.id) this.#byKey.delete(lease.key);
    const failure = options.forget ? await this.#forget(lease) : undefined;
    try {
      await lease.lock.release();
    } catch (error) {
      // The lock's own TTL frees it if the release did not.
      logger.warn`Releasing the lock on ${lease.key} failed: ${error}`;
    }
    this.#waiters.get(lease.key)?.[0]?.wake();
    // coverage drops at once; the release does not wait on the write
    if (lease.holdMs === undefined) this.#lowerCommandTtl();
    return failure;
  }

  /** a lock given up before it became a lease hands the next waiter its turn */
  async #releaseTaken(key: string, lock: TryLock): Promise<void> {
    try {
      await lock.release();
    } finally {
      this.#waiters.get(key)?.[0]?.wake();
    }
  }

  /** a waiter that gave up hands its turn to the next one */
  #leaveQueue(key: string, waiter: Waiter, handOn: boolean): void {
    const queue = this.#waiters.get(key);
    if (queue === undefined) return;
    const at = queue.indexOf(waiter);
    if (at >= 0) queue.splice(at, 1);
    if (queue.length === 0) {
      this.#waiters.delete(key);
      return;
    }
    if (handOn && at === 0) queue[0].wake();
  }

  /** callers waiting for each key, longest first */
  waitingForTesting(key: string): number {
    return this.#waiters.get(key)?.length ?? 0;
  }
}

interface Waiter {
  wake: () => void;
  /** woken while not waiting, as during a tryAcquire: the next wait ends at once */
  woken: boolean;
}

function idleWaiter(): Waiter {
  const waiter: Waiter = { wake: () => waiter.woken = true, woken: false };
  return waiter;
}

/** resolves when woken, after `ms`, or on abort, whichever comes first */
function waitTurn(
  waiter: Waiter,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || waiter.woken) {
      waiter.woken = false;
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      waiter.wake = () => waiter.woken = true;
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    waiter.wake = done;
  });
}

function view(lease: Lease): LeaseView {
  return {
    leaseId: lease.id,
    lockKey: lease.key,
    ttlMs: lease.ttlMs,
    expiresAt: new Date(lease.expiresAt).toISOString(),
    ...(lease.fence === undefined ? {} : { fence: lease.fence }),
    ...(lease.holdMs === undefined ? {} : { holdMs: lease.holdMs }),
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function requestKey(principal: string, requestId: string): string {
  return `${principal}\u0000${requestId}`;
}
