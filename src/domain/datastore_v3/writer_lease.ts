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
 * safety never depends on clocks: a takeover creates the next fence with
 * putIfAbsent, never rewrites one, and the commit store refuses any commit
 * whose fence is below the highest it has seen
 */

import type { ControlPlaneStore } from "../datastore/control_plane_store.ts";
import { FENCE_DIGITS, MAX_FENCE } from "../datastore/replica_path_store.ts";
import { UserError } from "../errors.ts";
import { settleConcurrently } from "./concurrent_reads.ts";
import {
  parseProcessIdentity,
  type ProcessIdentity,
  type ProcessVerdict,
} from "./process_liveness.ts";

export const WRITER_LEASE_PREFIX = "writer/";

/**
 * How far apart two hosts' clocks may be before a live holder on one looks
 * expired to the other. It only delays a takeover: a holder whose lease
 * expired too early is fenced, never corrupted.
 */
export const WRITER_LEASE_CLOCK_SKEW_MS = 10_000;

/**
 * serve's leadership hold, so a dead leader is taken over sooner; other holds
 * keep the longer default, and each record is judged on the TTL it carries
 */
export const SERVE_WRITER_LEASE_TTL_MS = 15_000;

/**
 * a holder whose record cannot be read may have recorded the longest TTL any
 * swamp uses, so it is judged on at least that
 */
export const UNKNOWN_HOLDER_LEASE_TTL_MS = 30_000;

export const WRITER_FENCED_CODE = "datastore_v3_writer_fenced";

/**
 * a second process refused as writer is a temporary failure, so it exits 75
 * (EX_TEMPFAIL) as lock contention does
 */
export const V3_WRITER_BUSY_CODE = "datastore_v3_writer_busy";

export const V3_STORAGE_UNREACHABLE_CODE = "datastore_v3_storage_unreachable";

/**
 * writes are refused, never sent to the storage instead; a temporary failure,
 * so it exits 75
 */
export const V3_SERVE_UNREACHABLE_CODE = "datastore_v3_serve_unreachable";

/**
 * a request this command's own lapsed lease stopped: it exits as serve being
 * unreachable does, though its code names the lapse
 */
export function isLapsedServeRequest(error: unknown): boolean {
  return (error as { lapsedServeRequest?: unknown } | undefined)
    ?.lapsedServeRequest === true;
}

/**
 * raised before the command changed anything: a temporary failure, so it exits
 * 75 and can be run again once the storage is reachable
 */
export class V3StorageUnreachableError extends UserError {
  constructor(
    datastorePath: string,
    cause: unknown,
    during = "while getting ready to write",
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Swamp could not reach the storage of the v3 datastore at ` +
        `${datastorePath} (${reason}) ${during}, so ` +
        `nothing was changed. Run the command again once the datastore is ` +
        `reachable.`,
      V3_STORAGE_UNREACHABLE_CODE,
    );
    this.name = "V3StorageUnreachableError";
    this.cause = cause;
  }
}

export type WriterLeaseStore =
  & Pick<ControlPlaneStore, "put" | "get" | "delete" | "list">
  & { putIfAbsent(key: string, data: Uint8Array): Promise<boolean> };

export interface WriterLeaseHolder {
  readonly holder: string;
  readonly hostname: string;
  readonly pid: number;
  /**
   * the holder's process identity, by which its liveness is judged; undefined
   * in an older record, which is judged by its TTL alone
   */
  readonly process?: ProcessIdentity;
  /** set by swamp serve, which holds the lease for its whole life */
  readonly role?: "serve";
}

export interface FenceRecord extends WriterLeaseHolder {
  readonly fence: number;
  readonly nonce: string;
  readonly ttlMs: number;
  readonly acquiredAt: string;
}

export type WriterLeaseState = "held" | "expired" | "released";

export interface WriterLeaseInspection {
  readonly fence: number;
  readonly record?: FenceRecord;
  readonly renewedAt?: string;
  readonly state: WriterLeaseState;
}

export interface WriterLeaseRecords {
  readonly fence?: number;
  /**
   * The highest fence's record: undefined when it is missing or cannot be
   * read (a holder still writing it).
   */
  readonly record?: FenceRecord;
  readonly renewedAt?: number;
  readonly released: boolean;
  /**
   * the highest fence was released by its holder with every outbox entry it
   * prepared settled; a release from before this field, a forced one, an expiry
   * or a crash is not clean
   */
  readonly releasedClean?: boolean;
}

export type WriterLeaseVerdict =
  | { readonly kind: "free" }
  | { readonly kind: "held"; readonly holderUnknown: boolean }
  | {
    readonly kind: "expired";
    readonly reason: "released" | "process-gone" | "ttl" | "unreadable";
  };

export interface WriterLeaseJudgement {
  readonly now: number;
  /**
   * Whether the process a fence record names still runs, as the judging
   * process can tell: only `gone` ends the lease before its TTL.
   */
  readonly judgeHolder: (record: FenceRecord) => ProcessVerdict;
  readonly ttlMs: number;
  readonly clockSkewMs?: number;
}

/**
 * an unreadable fence record counts as held only while a heartbeat is within
 * the TTL, so a crashed holder's half-written record cannot lock writers out; a
 * too-early takeover is safe, the old fence is refused
 */
export function judgeWriterLease(
  records: WriterLeaseRecords,
  judgement: WriterLeaseJudgement,
): WriterLeaseVerdict {
  if (records.fence === undefined) return { kind: "free" };
  if (records.released) return { kind: "expired", reason: "released" };
  const skew = judgement.clockSkewMs ?? WRITER_LEASE_CLOCK_SKEW_MS;
  const record = records.record;
  if (record === undefined) {
    return records.renewedAt !== undefined &&
        judgement.now - records.renewedAt <=
          Math.max(judgement.ttlMs, UNKNOWN_HOLDER_LEASE_TTL_MS) + skew
      ? { kind: "held", holderUnknown: true }
      : { kind: "expired", reason: "unreadable" };
  }
  if (judgement.judgeHolder(record) === "gone") {
    return { kind: "expired", reason: "process-gone" };
  }
  const renewedAt = Math.max(
    Date.parse(record.acquiredAt),
    records.renewedAt ?? 0,
  );
  if (judgement.now - renewedAt > record.ttlMs + skew) {
    return { kind: "expired", reason: "ttl" };
  }
  return { kind: "held", holderUnknown: false };
}

export function fenceKey(fence: number): string {
  return `${WRITER_LEASE_PREFIX}fence-${padFence(fence)}`;
}

export function heartbeatKey(fence: number): string {
  return `${WRITER_LEASE_PREFIX}heartbeat-${padFence(fence)}`;
}

export function releasedKey(fence: number): string {
  return `${WRITER_LEASE_PREFIX}released-${padFence(fence)}`;
}

/**
 * `fence` padded to the width its keys use, so names built from fences sort
 * by fence: the lease's keys and the replica path of a Litestream lineage.
 */
export function padFence(fence: number): string {
  requireFence(fence);
  return String(fence).padStart(FENCE_DIGITS, "0");
}

function requireFence(fence: number): void {
  if (!Number.isSafeInteger(fence) || fence < 1 || fence > MAX_FENCE) {
    throw new Error(`A writer fence must be an integer from 1: ${fence}`);
  }
}

const KEY_PATTERN = new RegExp(
  `^writer/(fence|heartbeat|released)-(\\d{${FENCE_DIGITS}})$`,
);

/**
 * only a key fenceKey, heartbeatKey or releasedKey could have written counts:
 * an unpadded or out-of-range key is ignored, so it can neither alias a real
 * record nor wedge the lease
 */
export function parseWriterLeaseKey(
  key: string,
):
  | { kind: "fence" | "heartbeat" | "released"; fence: number }
  | undefined {
  const match = KEY_PATTERN.exec(key);
  if (match === null) return undefined;
  const fence = Number(match[2]);
  if (fence < 1 || fence > MAX_FENCE) return undefined;
  return { kind: match[1] as "fence" | "heartbeat" | "released", fence };
}

export type WriterFencedReason =
  | "taken-over"
  | "released"
  | "published"
  | "copy-restoring";

/**
 * published: the writer learned of the takeover only after publishing its head,
 * so its commits may still land; copy-restoring: this process holds the lease
 * again but its copy is not yet current
 */
export class WriterFencedError extends UserError {
  constructor(
    readonly fence: number | undefined,
    readonly currentFence: number | undefined,
    readonly reason: WriterFencedReason = "taken-over",
  ) {
    super(fencedMessage(fence, currentFence, reason), WRITER_FENCED_CODE);
    this.name = "WriterFencedError";
  }
}

function fencedMessage(
  fence: number | undefined,
  currentFence: number | undefined,
  reason: WriterFencedReason,
): string {
  if (reason === "copy-restoring") {
    return "This swamp process took over the writer lease of the v3 " +
      "datastore again" + (fence !== undefined ? ` at fence ${fence}` : "") +
      ", after another writer held it, and its copy of the datastore is " +
      "still being brought up to date from the replica, so nothing from " +
      "this command was committed. Run the command again.";
  }
  const takenOver = "Another swamp process took over the writer lease of " +
    "the v3 datastore" +
    (currentFence !== undefined ? ` (fence ${currentFence})` : "");
  if (reason === "published") {
    return takenOver +
      (fence !== undefined ? ` while this one held fence ${fence}` : "") +
      ", after this command had published its changes to the datastore's " +
      "replica. They appear only if the writer that took over restored " +
      "after they were published, which it may not have. Check whether " +
      "they did before running the command again.";
  }
  return (reason === "released"
    ? "This swamp process's writer lease on the v3 datastore was released " +
      "(`swamp datastore lock release --force`)"
    : takenOver) +
    (fence !== undefined
      ? ` while this one held fence ${fence}`
      : " while this one wrote without a fence") +
    ". A v3 datastore takes one writer at a time, so nothing more from " +
    "this command was committed. Run the command again.";
}

export class WriterLeaseBusyError extends Error {
  constructor(
    readonly inspection: WriterLeaseInspection,
    readonly waitedMs: number,
  ) {
    super(
      `The writer lease is held` +
        (inspection.record !== undefined
          ? ` by ${inspection.record.holder} (pid ${inspection.record.pid})`
          : "") +
        ` at fence ${inspection.fence}`,
    );
    this.name = "WriterLeaseBusyError";
  }
}

export interface WriterLeaseOptions {
  readonly store: WriterLeaseStore;
  readonly holder: WriterLeaseHolder;
  readonly ttlMs: number;
  readonly now: () => number;
  readonly delay: (ms: number) => Promise<void>;
  readonly judgeHolder: (record: FenceRecord) => ProcessVerdict;
  readonly nonce: () => string;
  readonly clockSkewMs?: number;
  readonly retryMs?: number;
  readonly maxRetryMs?: number;
}

export interface AcquireWriterLeaseOptions {
  readonly maxWaitMs: number;
  /**
   * The highest fence any commit store has seen, so a fence is never reused
   * even when the lease's records were lost.
   */
  readonly floor?: number;
  /**
   * work that must succeed before any fence is taken, run alongside the first
   * read of the lease; its failure is thrown in preference to the read's
   */
  readonly before?: Promise<void>;
  /**
   * waits in arrival order behind the other queued waiters, and gives up only
   * when the queue stops moving rather than after maxWaitMs
   */
  readonly queue?: WriterLeaseQueue;
  /**
   * past this long, a wait gives up on a serve it has seen renew: one
   * that crashed or stopped never renews, and is waited for until it lapses
   */
  readonly serveGraceMs?: number;
  /** told of the holder while an unqueued wait goes on */
  readonly onBusy?: (
    inspection: WriterLeaseInspection,
    waitedMs: number,
  ) => void;
}

/** waiter tickets live apart from writer/, which the lease's readers list */
export const WRITER_LEASE_QUEUE_PREFIX = "writer-queue/";

export interface WriterLeaseQueueCadence {
  /** how often the head looks for a free lease */
  readonly headPollMs: number;
  /** how often a waiter behind the head looks at the queue */
  readonly pollMs: number;
  /** how often a waiter shows it is alive by changing its ticket */
  readonly refreshMs: number;
  /** a ticket unchanged this long, across a reader's own polls, is skipped */
  readonly ticketTtlMs: number;
  /** how often a waiter behind the head reads the lease for grants */
  readonly leaseReadMs: number;
}

/** a local store's ops cost little, so the head can poll often */
export const LOCAL_QUEUE_CADENCE: WriterLeaseQueueCadence = {
  headPollMs: 50,
  pollMs: 500,
  refreshMs: 500,
  ticketTtlMs: 10_000,
  leaseReadMs: 500,
};

/** a bucket object takes about one update a second, and each op is a request */
export const BUCKET_QUEUE_CADENCE: WriterLeaseQueueCadence = {
  headPollMs: 500,
  pollMs: 2_000,
  refreshMs: 2_000,
  ticketTtlMs: 12_000,
  leaseReadMs: 10_000,
};

export interface WriterLeaseWaiting {
  /** 1 for the head */
  readonly position: number;
  readonly queued: number;
  readonly waitedMs: number;
  readonly holder?: string;
  readonly heldForMs?: number;
}

export interface WriterLeaseQueue {
  readonly cadence: WriterLeaseQueueCadence;
  /** no grant for this long, since queueing or the last grant, gives up */
  readonly stallMs: number;
  /** a safety net far above a realistic queue */
  readonly ceilingMs: number;
  /** a limit the caller set, which bounds the whole wait */
  readonly capMs?: number;
  readonly onWaiting?: (waiting: WriterLeaseWaiting) => void;
  /** how often onWaiting is told */
  readonly noticeMs?: number;
}

const WAITING_NOTICE_MS = 10_000;
const FIRST_BUSY_NOTICE_MS = 1_000;

/** compares a holder's renewal times only with each other, never with a clock */
class RenewalWatch {
  #fence: number | undefined;
  #first: number | undefined;
  #renewed = false;

  sawRenewal(records: WriterLeaseRecords): boolean {
    if (records.fence !== this.#fence) {
      this.#fence = records.fence;
      this.#first = undefined;
      this.#renewed = false;
    }
    if (records.renewedAt !== undefined) {
      this.#first ??= records.renewedAt;
      if (records.renewedAt !== this.#first) this.#renewed = true;
    }
    return this.#renewed;
  }
}

export class WriterLease {
  readonly #options: WriterLeaseOptions;

  constructor(options: WriterLeaseOptions) {
    this.#options = options;
  }

  async acquire(options: AcquireWriterLeaseOptions): Promise<WriterLeaseHold> {
    if (options.queue !== undefined) {
      return await this.#acquireQueued(options, options.queue);
    }
    const o = this.#options;
    const started = o.now();
    let retry = o.retryMs ?? 250;
    let before = options.before;
    let noticeAt = FIRST_BUSY_NOTICE_MS;
    const renewals = new RenewalWatch();
    for (;;) {
      let records: WriterLeaseRecords;
      if (before !== undefined) {
        records = await this.#readAlongside(before);
        before = undefined;
      } else {
        records = await this.#read();
      }
      if (this.#judge(records).kind !== "held") {
        const next = Math.max(records.fence ?? 0, options.floor ?? 0) + 1;
        const hold = await this.#take(next, records.releasedClean === true);
        if (hold !== undefined) return hold;
        // Another writer took it first, or a higher fence appeared: that
        // writer holds the lease now, so wait for it like any other.
        records = await this.#read();
      }
      const waited = o.now() - started;
      const renewed = renewals.sawRenewal(records);
      const serveStays = options.serveGraceMs !== undefined &&
        records.record?.role === "serve" && renewed &&
        waited >= options.serveGraceMs;
      if (waited >= options.maxWaitMs || serveStays) {
        throw new WriterLeaseBusyError(inspectionOf(records, "held"), waited);
      }
      if (waited >= noticeAt) {
        noticeAt = waited + WAITING_NOTICE_MS;
        options.onBusy?.(inspectionOf(records, "held"), waited);
      }
      await o.delay(Math.min(retry, options.maxWaitMs - waited));
      retry = Math.min(retry * 2, o.maxRetryMs ?? 2_000);
    }
  }

  /**
   * a free lease goes to the oldest live ticket only; the fence still decides
   * who holds, so the queue orders who tries and never makes two holders
   */
  async #acquireQueued(
    options: AcquireWriterLeaseOptions,
    queue: WriterLeaseQueue,
  ): Promise<WriterLeaseHold> {
    const o = this.#options;
    const store = o.store;
    const cadence = queue.cadence;
    const renewals = new RenewalWatch();
    const started = o.now();
    // tickets are written only once the first read, and so `before`, is done;
    // the queue is listed beside that read, so a free lease costs no extra trip
    const reading = options.before !== undefined
      ? this.#readAlongside(options.before)
      : this.#read();
    const listing = store.list(WRITER_LEASE_QUEUE_PREFIX);
    const [read, listed] = await Promise.allSettled([reading, listing]);
    if (read.status === "rejected") throw read.reason;
    if (listed.status === "rejected") throw listed.reason;
    let records = read.value;
    const takeIfFree = async (): Promise<WriterLeaseHold | undefined> => {
      if (this.#judge(records).kind === "held") return undefined;
      const next = Math.max(records.fence ?? 0, options.floor ?? 0) + 1;
      return await this.#take(next, records.releasedClean === true);
    };
    // a queued acquire always looks at the queue, even with the lease free
    if (listed.value.length === 0) {
      const hold = await takeIfFree();
      if (hold !== undefined) return hold;
      records = await this.#read();
    }
    const enqueue = async (): Promise<string> => {
      const key = `${WRITER_LEASE_QUEUE_PREFIX}${
        String(Math.max(0, Math.floor(o.now()))).padStart(16, "0")
      }-${o.nonce()}`;
      await store.putIfAbsent(key, encode({ ...o.holder, n: 0 }));
      return key;
    };
    let mine = await enqueue();
    let counter = 0;
    let refreshedAt = o.now();
    let lastGrant = started;
    let seenHolder = holderOf(records);
    let leaseReadAt = o.now();
    let noticeAt = started;
    let paused = false;
    const seen = new Map<string, { value: string; since: number }>();
    try {
      for (;;) {
        const now = o.now();
        const waited = now - started;
        if (
          now - lastGrant >= queue.stallMs || waited >= queue.ceilingMs ||
          (queue.capMs !== undefined && waited >= queue.capMs)
        ) {
          throw new WriterLeaseBusyError(
            records.fence === undefined
              ? { fence: 0, state: "held" }
              : inspectionOf(records, "held"),
            waited,
          );
        }
        const keys = await store.list(WRITER_LEASE_QUEUE_PREFIX);
        if (!keys.includes(mine)) {
          // another reader took this ticket for dead: queue again at the back
          mine = await enqueue();
          continue;
        }
        let ahead = 0;
        for (const key of keys.filter((key) => key < mine).sort()) {
          const data = await store.get(key);
          if (data === null || data === undefined) continue;
          const value = new TextDecoder().decode(data);
          // a waiter killed in line leaves its ticket: one whose process is
          // known gone goes at once, so a later lone command never waits on it
          if (this.#ticketGone(data)) {
            await store.delete(key).catch(() => {});
            seen.delete(key);
            continue;
          }
          const at = o.now();
          const known = seen.get(key);
          if (known === undefined || known.value !== value || paused) {
            seen.set(key, { value, since: at });
            ahead++;
          } else if (at - known.since <= cadence.ticketTtlMs) {
            ahead++;
          } else {
            // deleted, not skipped, so the next lone command never waits a
            // TTL on it again; a live waiter this slow queues again at the back
            await store.delete(key).catch(() => {});
            seen.delete(key);
          }
        }
        paused = false;
        const head = ahead === 0;
        if (head || o.now() - leaseReadAt >= cadence.leaseReadMs) {
          records = await this.#read();
          leaseReadAt = o.now();
          // a serve that stays grants nobody, so no place in line helps
          if (
            renewals.sawRenewal(records) && records.record?.role === "serve" &&
            this.#judge(records).kind === "held" &&
            options.serveGraceMs !== undefined &&
            o.now() - started >= options.serveGraceMs
          ) {
            throw new WriterLeaseBusyError(
              inspectionOf(records, "held"),
              o.now() - started,
            );
          }
          // a holder retaking its own lease raises the fence but grants nobody
          const holder = holderOf(records);
          if (holder !== undefined && holder !== seenHolder) {
            seenHolder = holder;
            lastGrant = o.now();
          }
        }
        if (head) {
          const hold = await takeIfFree();
          if (hold !== undefined) return hold;
        }
        if (o.now() - refreshedAt >= cadence.refreshMs) {
          counter++;
          await store.put(mine, encode({ ...o.holder, n: counter }));
          refreshedAt = o.now();
        }
        if (
          queue.onWaiting !== undefined &&
          o.now() - noticeAt >= (queue.noticeMs ?? WAITING_NOTICE_MS)
        ) {
          noticeAt = o.now();
          const renewed = records.record === undefined
            ? undefined
            : Date.parse(records.record.acquiredAt);
          queue.onWaiting({
            position: ahead + 1,
            queued: keys.length,
            waitedMs: o.now() - started,
            ...(records.record !== undefined
              ? { holder: records.record.holder }
              : {}),
            ...(renewed !== undefined && Number.isFinite(renewed)
              ? { heldForMs: o.now() - renewed }
              : {}),
          });
        }
        const pollMs = head ? cadence.headPollMs : cadence.pollMs;
        const sleeping = o.now();
        await o.delay(pollMs);
        // a sleep that overran by half a TTL means this process was paused and
        // watched no ticket meanwhile: their clocks start again, none judged dead
        paused = o.now() - sleeping - pollMs > cadence.ticketTtlMs / 2;
      }
    } finally {
      await store.delete(mine).catch(() => {});
    }
  }

  async inspect(): Promise<WriterLeaseInspection | null> {
    const records = await this.#read();
    if (records.fence === undefined) return null;
    const verdict = this.#judge(records);
    return inspectionOf(
      records,
      verdict.kind === "held"
        ? "held"
        : verdict.kind === "expired" && verdict.reason === "released"
        ? "released"
        : "expired",
    );
  }

  /**
   * the holder finds it released at its next renewal and refuses its own
   * commits from then on; until a new writer raises the store's fence, the
   * store itself still takes them
   */
  async forceRelease(nonce: string): Promise<boolean> {
    const records = await this.#read();
    if (records.fence === undefined || records.record?.nonce !== nonce) {
      return false;
    }
    await this.#options.store.putIfAbsent(
      releasedKey(records.fence),
      encode({ fence: records.fence, releasedAt: this.#isoNow(), by: "force" }),
    );
    return true;
  }

  /**
   * the holder takes over from itself by creating the next fence, so no other
   * writer can win in between; resolves undefined, and the old hold is lost, if
   * another writer created that fence first
   */
  async advance(hold: WriterLeaseHold): Promise<WriterLeaseHold | undefined> {
    try {
      await hold.assertCurrent();
    } catch (error) {
      if (error instanceof WriterFencedError) return undefined;
      throw error;
    }
    const next = await this.#take(hold.fence + 1);
    // Marks the old fence released and removes its heartbeat; a higher
    // fence exists either way, so nothing can take the old one again.
    await hold.release().catch(() => {});
    return next;
  }

  async #take(
    fence: number,
    predecessorClean = false,
  ): Promise<WriterLeaseHold | undefined> {
    const o = this.#options;
    const record: FenceRecord = {
      ...o.holder,
      fence,
      nonce: o.nonce(),
      ttlMs: o.ttlMs,
      acquiredAt: this.#isoNow(),
    };
    if (!await o.store.putIfAbsent(fenceKey(fence), encode(record))) {
      return undefined;
    }
    const hold = new WriterLeaseHold(this.#options, record, predecessorClean);
    let renewed: "held" | "fenced";
    try {
      renewed = await hold.renew();
    } catch (error) {
      // The fence is taken: give it up rather than keep others out until
      // it expires.
      await hold.release().catch(() => {});
      throw error;
    }
    if (renewed !== "held") {
      // A writer that read the lease before this one took it created a
      // higher fence: it holds the lease.
      await hold.release();
      return undefined;
    }
    await this.#prune(fence, checkedListings.get(hold) ?? []);
    return hold;
  }

  /**
   * the previous fence's records stay, so a writer that read the lease before
   * this takeover cannot create the fence it replaced
   */
  async #prune(fence: number, listed: readonly string[]): Promise<void> {
    const store = this.#options.store;
    const stale = listed.filter((key) => {
      const parsed = parseWriterLeaseKey(key);
      return parsed !== undefined && parsed.fence < fence - 1;
    });
    // a failed delete is left for the next takeover
    await Promise.allSettled(stale.map((key) => store.delete(key)));
  }

  async #read(signal?: AbortSignal): Promise<WriterLeaseRecords> {
    return await readWriterLeaseRecords(
      this.#options.store,
      signal !== undefined ? { signal } : {},
    );
  }

  async #readAlongside(before: Promise<void>): Promise<WriterLeaseRecords> {
    const group = new AbortController();
    const [read, ready] = await Promise.allSettled([
      this.#read(group.signal),
      before.catch((error) => {
        group.abort(error);
        throw error;
      }),
    ]);
    if (ready.status === "rejected") throw ready.reason;
    if (read.status === "rejected") throw read.reason;
    return read.value;
  }

  #ticketGone(data: Uint8Array): boolean {
    const ticket = decode(data);
    if (ticket === undefined) return false;
    const process = parseProcessIdentity(ticket.process);
    const { holder, hostname, pid } = ticket;
    if (
      process === undefined || typeof holder !== "string" ||
      typeof hostname !== "string" || typeof pid !== "number"
    ) {
      return false;
    }
    return this.#options.judgeHolder({
      holder,
      hostname,
      pid,
      process,
      fence: 0,
      nonce: "",
      ttlMs: 0,
      acquiredAt: "",
    }) === "gone";
  }

  #judge(records: WriterLeaseRecords): WriterLeaseVerdict {
    const o = this.#options;
    return judgeWriterLease(records, {
      now: o.now(),
      judgeHolder: o.judgeHolder,
      ttlMs: o.ttlMs,
      ...(o.clockSkewMs !== undefined ? { clockSkewMs: o.clockSkewMs } : {}),
    });
  }

  #isoNow(): string {
    return new Date(this.#options.now()).toISOString();
  }
}

export class WriterLeaseHold {
  readonly #options: WriterLeaseOptions;
  readonly record: FenceRecord;
  /**
   * the fence before this one was released by its holder with nothing left in
   * the outbox, so this take need not recover it
   */
  readonly predecessorClean: boolean;
  #lost: WriterFencedError | undefined;
  #released = false;

  constructor(
    options: WriterLeaseOptions,
    record: FenceRecord,
    predecessorClean = false,
  ) {
    this.#options = options;
    this.record = record;
    this.predecessorClean = predecessorClean;
  }

  get fence(): number {
    return this.record.fence;
  }

  get lost(): WriterFencedError | undefined {
    return this.#lost;
  }

  /**
   * Renews the lease: first looks for a higher fence or its own release,
   * and only then writes its heartbeat, so a fenced holder writes nothing.
   */
  async renew(): Promise<"held" | "fenced"> {
    if (this.#lost !== undefined) return "fenced";
    if (await this.#check() !== undefined) return "fenced";
    await this.#options.store.put(
      heartbeatKey(this.fence),
      encode({
        fence: this.fence,
        nonce: this.record.nonce,
        renewedAt: new Date(this.#options.now()).toISOString(),
      }),
    );
    return "held";
  }

  async assertCurrent(): Promise<void> {
    const lost = this.#lost ?? await this.#check();
    if (lost !== undefined) throw lost;
  }

  /**
   * Gives the lease up: marks the fence released, then removes the
   * heartbeat. The fence record stays, so the fence is never reused.
   */
  async release(options: { readonly clean?: boolean } = {}): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    const store = this.#options.store;
    if (this.#lost === undefined) {
      await store.putIfAbsent(
        releasedKey(this.fence),
        encode({
          fence: this.fence,
          releasedAt: new Date(this.#options.now()).toISOString(),
          by: "holder",
          ...(options.clean === true ? { clean: true } : {}),
        }),
      );
      this.#lost = new WriterFencedError(this.fence, undefined, "released");
    }
    await store.delete(heartbeatKey(this.fence));
  }

  async #check(): Promise<WriterFencedError | undefined> {
    let highest = this.fence;
    let released = false;
    const listed = await this.#options.store.list(WRITER_LEASE_PREFIX);
    checkedListings.set(this, listed);
    for (const key of listed) {
      const parsed = parseWriterLeaseKey(key);
      if (parsed === undefined) continue;
      if (parsed.kind === "fence" && parsed.fence > highest) {
        highest = parsed.fence;
      }
      if (parsed.kind === "released" && parsed.fence === this.fence) {
        released = true;
      }
    }
    if (highest > this.fence) {
      this.#lost = new WriterFencedError(this.fence, highest);
    } else if (released) {
      this.#lost = new WriterFencedError(this.fence, undefined, "released");
    }
    return this.#lost;
  }
}

/** the listing a hold's last lease check read, which its take's prune reuses */
const checkedListings = new WeakMap<WriterLeaseHold, readonly string[]>();

/**
 * a released fence is expired whatever its heartbeat says, so only then is the
 * heartbeat left unread; a possibly live one's is read even when unlisted, so a
 * renewal that lands after the listing is still seen
 */
export async function readWriterLeaseRecords(
  store: Pick<WriterLeaseStore, "get" | "list">,
  options: { readonly signal?: AbortSignal } = {},
): Promise<WriterLeaseRecords> {
  let fence: number | undefined;
  const released = new Set<number>();
  for (const key of await store.list(WRITER_LEASE_PREFIX)) {
    const parsed = parseWriterLeaseKey(key);
    if (parsed === undefined) continue;
    if (
      parsed.kind === "fence" && (fence === undefined || parsed.fence > fence)
    ) {
      fence = parsed.fence;
    }
    if (parsed.kind === "released") released.add(parsed.fence);
  }
  if (fence === undefined) return { released: false };
  const top = fence;
  const read = (key: string) => (signal: AbortSignal) =>
    store.get(key, { signal });
  const unread = () => Promise.resolve(null);
  const [recordData, releasedData, heartbeatData] = await settleConcurrently([
    read(fenceKey(top)),
    released.has(top) ? read(releasedKey(top)) : unread,
    released.has(top) ? unread : read(heartbeatKey(top)),
  ], options.signal);
  const record = parseFenceRecord(recordData, top);
  const releasedClean = released.has(top) && parseReleasedClean(releasedData);
  const heartbeat = parseHeartbeat(heartbeatData, top, record?.nonce);
  return {
    fence: top,
    ...(record !== undefined ? { record } : {}),
    ...(heartbeat !== undefined ? { renewedAt: heartbeat } : {}),
    released: released.has(top),
    ...(releasedClean ? { releasedClean } : {}),
  };
}

function parseReleasedClean(bytes: Uint8Array | null | undefined): boolean {
  if (bytes === undefined || bytes === null) return false;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === "object" &&
      value.by === "holder" && value.clean === true;
  } catch {
    return false;
  }
}

function holderOf(records: WriterLeaseRecords): string | undefined {
  const record = records.record;
  return record === undefined
    ? undefined
    : `${record.holder}\u0000${record.hostname}\u0000${record.pid}`;
}

function inspectionOf(
  records: WriterLeaseRecords,
  state: WriterLeaseState,
): WriterLeaseInspection {
  const renewedAt = records.record === undefined ? undefined : new Date(
    Math.max(Date.parse(records.record.acquiredAt), records.renewedAt ?? 0),
  ).toISOString();
  return {
    fence: records.fence!,
    ...(records.record !== undefined ? { record: records.record } : {}),
    ...(renewedAt !== undefined ? { renewedAt } : {}),
    state,
  };
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decode(data: Uint8Array | null): Record<string, unknown> | undefined {
  if (data === null) return undefined;
  try {
    const value = JSON.parse(new TextDecoder().decode(data));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

function parseFenceRecord(
  data: Uint8Array | null,
  fence: number,
): FenceRecord | undefined {
  const value = decode(data);
  if (
    value === undefined || value.fence !== fence ||
    typeof value.holder !== "string" || typeof value.hostname !== "string" ||
    !Number.isSafeInteger(value.pid) || typeof value.nonce !== "string" ||
    !Number.isSafeInteger(value.ttlMs) ||
    typeof value.acquiredAt !== "string" ||
    Number.isNaN(Date.parse(value.acquiredAt))
  ) {
    return undefined;
  }
  const process = parseProcessIdentity(value.process);
  return {
    fence,
    holder: value.holder,
    hostname: value.hostname,
    pid: value.pid as number,
    ...(process !== undefined ? { process } : {}),
    ...(value.role === "serve" ? { role: "serve" as const } : {}),
    nonce: value.nonce,
    ttlMs: value.ttlMs as number,
    acquiredAt: value.acquiredAt,
  };
}

/**
 * A heartbeat's renewal time, when it is the current holder's. With no
 * nonce to match (the fence's record cannot be read), any heartbeat for the
 * fence counts.
 */
function parseHeartbeat(
  data: Uint8Array | null,
  fence: number,
  nonce: string | undefined,
): number | undefined {
  const value = decode(data);
  if (
    value === undefined || value.fence !== fence ||
    (nonce !== undefined && value.nonce !== nonce) ||
    typeof value.renewedAt !== "string"
  ) {
    return undefined;
  }
  const at = Date.parse(value.renewedAt);
  return Number.isNaN(at) ? undefined : at;
}
