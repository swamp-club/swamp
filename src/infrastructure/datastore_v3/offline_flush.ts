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
 * entries go in outbox order, each rebased on the caught-up partition and built
 * under its original txnId, so one a cut-off flush landed settles next time; an
 * entry leaves the outbox only once landed
 */

import {
  RUN_INITIATOR_MISMATCH_CODE,
  RUN_INITIATOR_MISMATCH_REASON,
} from "../../domain/datastore_v3/commit_authorization.ts";
import { bindKey } from "../../domain/datastore_v3/intent_key_paths.ts";
import { Commit, type CommitWriter } from "../../domain/datastore_v3/commit.ts";
import {
  COMPACTED_TXN_RETENTION_MS,
  isRunEntry,
  type OutboxEntry,
  type OutboxEntryState,
  type OutboxKey,
  outboxKeyOf,
} from "../../domain/datastore_v3/commit_outbox.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import {
  behaviorOf,
  CREATE_REFUSED_CODE,
  GRANT_MISSING_CODE,
  isRetryableRejection,
  type RejectedWrite,
  rejectedWritesOf,
  UNREADABLE_DEFINITION_CODE,
  UNREADABLE_MOVED_CODE,
} from "../../domain/datastore_v3/rejected_write.ts";
import { isNameRefusal } from "../../domain/definitions/definition_name_taken.ts";
import type { DataMetadata } from "../../domain/data/data_metadata.ts";
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  restatedVersionOf,
  type VersionObservation,
} from "../../domain/datastore_v3/latest_choice.ts";
import {
  carryOfLanded,
  EMPTY_REBASE_CARRY,
  type LatestOutcome,
  mergeRebaseCarry,
  type OfflineRebaseCarry,
  type OfflineRebaseLookups,
  rebaseOfflineCommits,
  type RenumberedVersion,
  type VersionContent,
} from "../../domain/datastore_v3/offline_rebase.ts";
import { type Op, putOp } from "../../domain/datastore_v3/op.ts";
import {
  CommitRejectedError,
  type Partition,
} from "../../domain/datastore_v3/partition.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import type { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { ChunkIngestError } from "./chunk_ingest.ts";
import {
  ChunkNotCachedError,
  ServeCommitMayLandError,
  ServeCommitRefusedError,
  ServeNeverReadError,
  ServePartitionUnreadableError,
  ServeTxnIdReusedError,
  ServeUnreachableError,
  ServeUpstreamDivergedError,
  ServeUpstreamError,
  ServeUpstreamUpgradeRequiredError,
} from "./serve_upstream_errors.ts";
import { emitServeOfflineNotice } from "./serve_offline.ts";
import { CommitNotTriedError } from "./commit_log_unit_of_work.ts";
import { behaviorCreatedBy } from "./definition_name_claim.ts";
import { withSpan } from "../tracing/tracer.ts";

const logger = getSwampLogger(["datastore", "v3", "offline"]);

const FLUSH_SEQ_GAP_ATTEMPTS = 8;

/** entries of one partition and lease built together and sent as one request */
export const FLUSH_BLOCK_ENTRIES = 16;

export interface OfflineFlushPort {
  catchUpPartition(namespace: string, partition: PartitionKey): Promise<void>;
  partitionState(
    namespace: string,
    partition: PartitionKey,
  ): Promise<Partition>;
  partitionCommits(
    namespace: string,
    partition: PartitionKey,
  ): Promise<readonly Commit[]>;
  head(namespace: string, partition: PartitionKey): Promise<number>;
  send(commit: Commit, leaseId: string | undefined): Promise<unknown>;
  /**
   * the commits in order as one request, each settled as send would settle it
   * alone; undefined when serve takes no batches
   */
  sendBatch?(
    sends: readonly {
      readonly commit: Commit;
      readonly leaseId: string | undefined;
    }[],
  ): Promise<readonly PromiseSettledResult<unknown>[] | undefined>;
  encodeMetadata(metadata: DataMetadata): Uint8Array;
  storeChunks(namespace: string, bytes: Uint8Array): Promise<BlobRef>;
  readContent?(blob: BlobRef): Promise<Uint8Array>;
  mark(
    keys: readonly OutboxKey[],
    state: OutboxEntryState,
    reason?: string,
    code?: string,
  ): Promise<void>;
  settle(keys: readonly OutboxKey[]): Promise<void>;
  /**
   * Records that an offline entry landed, before its settle: a later flush
   * judges the versions it wrote as this checkout's own, and its later
   * entries follow what it renumbered and rewrote (`carry`).
   */
  recordOwnLanded?(
    key: OutboxKey,
    at: number,
    carry?: OfflineRebaseCarry,
  ): Promise<void>;
  landedCarry?(
    namespace: string,
    partition: PartitionKey,
  ): Promise<OfflineRebaseCarry>;
  ownLanded?(
    namespace: string,
    partition: PartitionKey,
  ): Promise<ReadonlySet<string>>;
  markSentMaybe?(key: OutboxKey, at: number): Promise<void>;
  clearSentMaybe?(key: OutboxKey): Promise<void>;
  provenNeverRan?(txnId: string): boolean;
  heldLease?(namespace: string, partition: PartitionKey): string | undefined;
  /**
   * `compactedThrough` only when serve confirmed it compacted past `afterSeq`
   * and the rest of its log, read to its head, lacks the txnId; throws when
   * unread
   */
  serveCommitOf?(
    namespace: string,
    partition: PartitionKey,
    txnId: string,
    afterSeq: number,
    signal?: AbortSignal,
  ): Promise<Commit | { readonly compactedThrough: number } | undefined>;
  /**
   * the checkout still shows a landed entry's versions at the numbers it queued
   * them under; one renumbered away, or every one when `to` is unknown, is
   * retired, any commit there kept
   */
  retireQueued?(
    queued: Commit,
    renumbered: readonly RetiredVersion[],
  ): void;
  compactedThrough?(
    namespace: string,
    partition: PartitionKey,
  ): Promise<number>;
  compactedVersion?(
    namespace: string,
    partition: PartitionKey,
    name: string,
    version: number,
  ): Promise<
    | { readonly metadata: DataMetadata; readonly raw?: Uint8Array }
    | undefined
  >;
  /**
   * an entry serve refused for a missing grant, now marked quarantined and
   * deposited with serve for an admin to accept; a failed deposit is logged and
   * the entry stays either way
   */
  quarantined?(entry: OutboxEntry, reason: string): Promise<void>;
  /**
   * what serve did with a quarantined entry's deposit; undefined when serve
   * holds none or cannot be asked. A discarded one is settled here as declined
   */
  quarantineState?(
    entry: OutboxEntry,
  ): Promise<"held" | "accepted" | "discarded" | undefined>;
}

export interface OfflineFlushReport {
  readonly landed: number;
  readonly waiting: number;
  readonly rejected: number;
  readonly quarantined: number;
  readonly rejectedWrites: readonly RejectedWrite[];
  readonly waitingWrites: readonly WaitingWrite[];
  readonly renumbered: readonly FlushedVersion[];
  readonly latest: readonly FlushedLatest[];
  readonly latestAtEnd: readonly FlushedLatest[];
}

/** a version left at the number it was queued under; `to` unknown when unread */
export type RetiredVersion = Omit<RenumberedVersion, "to"> & {
  readonly to?: number;
};

export type WaitingReason =
  | "lease-held-elsewhere"
  | "version-refused"
  | "queued-behind"
  | "create-not-landed"
  | "serve-unreachable"
  | "outcome-unknown"
  | "local-failure"
  | "serve-unconfirmed";

export interface WaitingWrite {
  readonly behavior: string;
  readonly txnId: string;
  readonly reason: WaitingReason;
}

export type FlushedVersion = RenumberedVersion & { readonly behavior: string };

export type FlushedLatest = LatestOutcome & { readonly behavior: string };

/**
 * a later entry's outcome supersedes an earlier one's for the same behavior and
 * name; names of different behaviors never mix, though spelled alike
 */
export function latestAtEndOf(
  latest: readonly FlushedLatest[],
): FlushedLatest[] {
  const atEnd = new Map<string, FlushedLatest>();
  for (const choice of latest) {
    atEnd.set(JSON.stringify([choice.behavior, choice.name]), choice);
  }
  return [...atEnd.values()];
}

type EntryOutcome =
  | {
    readonly kind: "landed";
    readonly renumbered: readonly RenumberedVersion[];
    readonly latest: readonly LatestOutcome[];
    readonly carry: OfflineRebaseCarry;
    readonly retire?: readonly RetiredVersion[];
  }
  | { readonly kind: "waiting"; readonly reason: WaitingReason }
  | {
    readonly kind: "stop";
    readonly sentMaybe?: boolean;
    readonly local?: boolean;
  }
  | {
    readonly kind: "rejected";
    readonly reason: string;
    readonly code?: string;
  }
  | { readonly kind: "quarantined"; readonly reason: string };

export async function flushOfflineEntries(
  port: OfflineFlushPort,
  entries: readonly OutboxEntry[],
  options: {
    readonly writer: CommitWriter;
    readonly fence: number;
    readonly clock?: () => Date;
    readonly signal?: AbortSignal;
    /** entries kept after a refusal: a create among them holds its data */
    readonly held?: readonly OutboxEntry[];
  },
): Promise<OfflineFlushReport> {
  const clock = options.clock ?? (() => new Date());
  let landed = 0;
  let waiting = 0;
  let rejected = 0;
  let quarantined = 0;
  const rejectedWrites: RejectedWrite[] = [];
  const waitingWrites: WaitingWrite[] = [];
  const wait = (entry: OutboxEntry, reason: WaitingReason): void => {
    waiting++;
    waitingWrites.push({
      behavior: behaviorOf(entry.commit.partition),
      txnId: entry.commit.txnId,
      reason,
    });
  };
  const renumbered: FlushedVersion[] = [];
  const latest: FlushedLatest[] = [];
  // A partition whose entry waits keeps its later entries waiting too:
  // they were queued after it.
  const held = new Set<string>();
  const flushed = new Set<string>();
  const carries = new Map<string, OfflineRebaseCarry>();
  const carryOf = async (entry: OutboxEntry): Promise<OfflineRebaseCarry> => {
    const id = entry.commit.partition.toString();
    let carry = carries.get(id);
    if (carry === undefined) {
      carry = await port.landedCarry?.(
        entry.commit.namespace,
        entry.commit.partition,
      ) ?? EMPTY_REBASE_CARRY;
      carries.set(id, carry);
    }
    return carry;
  };
  const creates = await UnlandedCreates.of(port, [
    ...options.held ?? [],
    ...entries,
  ]);
  let stopped = false;
  let stoppedBy: WaitingReason | undefined;
  let batching = port.sendBatch !== undefined;
  // set when a block leaves its next entry to a send of its own
  let aloneNext = false;
  const record = async (
    entry: OutboxEntry,
    outcome: EntryOutcome,
  ): Promise<void> => {
    const partition = entry.commit.partition.toString();
    const key = outboxKeyOf(entry.commit);
    switch (outcome.kind) {
      case "landed":
        landed++;
        creates.landed(entry);
        flushed.add(entry.commit.txnId);
        for (const version of outcome.renumbered) {
          renumbered.push({
            ...version,
            behavior: behaviorOf(entry.commit.partition),
          });
        }
        for (const choice of outcome.latest) {
          latest.push({
            ...choice,
            behavior: behaviorOf(entry.commit.partition),
          });
        }
        carries.set(
          partition,
          mergeRebaseCarry(await carryOf(entry), outcome.carry),
        );
        await port.recordOwnLanded?.(key, clock().getTime(), outcome.carry);
        await port.settle([key]);
        port.retireQueued?.(
          entry.commit,
          outcome.retire ?? outcome.carry.versions,
        );
        break;
      case "waiting":
        wait(entry, outcome.reason);
        held.add(partition);
        break;
      case "stop":
        wait(
          entry,
          outcome.local === true
            ? "local-failure"
            : outcome.sentMaybe === true
            ? "outcome-unknown"
            : "serve-unreachable",
        );
        stopped = true;
        stoppedBy ??= outcome.local === true
          ? "local-failure"
          : "serve-unreachable";
        if (outcome.sentMaybe === true && port.markSentMaybe !== undefined) {
          await port.markSentMaybe(key, clock().getTime());
        }
        break;
      case "rejected": {
        rejected++;
        held.add(partition);
        creates.refused(entry, outcome);
        await port.mark([key], "rejected", outcome.reason, outcome.code);
        const writes = rejectedWritesOf(entry.commit, outcome);
        for (const write of writes) {
          rejectedWrites.push(write);
          warnRejected(write);
        }
        break;
      }
      case "quarantined":
        quarantined++;
        held.add(partition);
        await port.mark([key], "quarantined", outcome.reason);
        logger
          .warn`Serve refused a change this checkout saved offline to ${partition} because you lack a grant it needs; it is quarantined, kept in this checkout's outbox for an admin to accept: ${outcome.reason}`;
        if (port.quarantined !== undefined) {
          try {
            await port.quarantined(entry, outcome.reason);
          } catch (error) {
            logger
              .warn`Could not hand the quarantined change to serve; it stays in this checkout's outbox: ${error}`;
          }
        }
        break;
    }
  };
  for (let index = 0; index < entries.length;) {
    options.signal?.throwIfAborted();
    const entry = entries[index];
    const partition = entry.commit.partition.toString();
    if (stopped || held.has(partition)) {
      wait(entry, held.has(partition) ? "queued-behind" : stoppedBy!);
      index++;
      continue;
    }
    const behind = creates.behind(entry);
    if (behind !== undefined) {
      await record(entry, behind);
      index++;
      continue;
    }
    const block = batching && !aloneNext
      ? blockFrom(entries, index, creates)
      : [];
    aloneNext = false;
    if (block.length > 1) {
      const sent = await flushBlock(
        port,
        block,
        entries,
        options,
        clock,
        flushed,
        await carryOf(entry),
      );
      if (sent.unavailable) batching = false;
      for (const [offset, outcome] of sent.outcomes.entries()) {
        await record(block[offset], outcome);
      }
      index += sent.outcomes.length;
      aloneNext = sent.single;
      continue;
    }
    const single = entries[index];
    let outcome: EntryOutcome;
    try {
      outcome = await flushEntry(
        port,
        single,
        options,
        clock,
        flushed,
        await carryOf(single),
        reservedBy(entries, single, flushed),
      );
    } catch (error) {
      if (stopsTheFlush(error)) throw error;
      if (isEntryOwnError(error)) {
        outcome = { kind: "rejected", reason: messageOf(error) };
      } else {
        // A local failure that may pass (a full disk, a refused
        // permission): the entry stays queued and is tried again.
        logger
          .warn`Could not send a change this checkout saved offline to ${single.commit.partition.toString()}; it stays queued and a later command tries again: ${error}`;
        outcome = { kind: "stop", local: true };
      }
    }
    await record(single, outcome);
    index++;
  }
  const report = {
    landed,
    waiting,
    rejected,
    quarantined,
    rejectedWrites,
    waitingWrites,
    renumbered,
    latest,
    latestAtEnd: latestAtEndOf(latest),
  };
  reportFlush(report);
  emitServeOfflineNotice({ notice: "datastore_offline_flush", ...report });
  return report;
}

/**
 * nothing recorded under a behavior is sent before its create lands: serve
 * would take the data under an id that no name leads to
 */
class UnlandedCreates {
  readonly #byId = new Map<string, EntryOutcome>();
  /** units with an entry held for a create: their run records name it */
  readonly #units = new Map<string, EntryOutcome>();

  /** the create of each behavior, by its txnId */
  readonly #creates = new Map<string, string>();
  /** the behaviors each unit created */
  readonly #createdBy = new Map<string, string[]>();
  /** the unread creates that may be the one a behavior's data needs */
  readonly #mayNeed = new Map<string, string[]>();

  static async of(
    port: Pick<OfflineFlushPort, "head" | "readContent">,
    entries: readonly OutboxEntry[],
  ): Promise<UnlandedCreates> {
    const creates = new UnlandedCreates();
    for (
      const entry of [...entries].sort((a, b) => a.sequence - b.sequence)
    ) {
      const { commit } = entry;
      const exists = async (partition: PartitionKey) =>
        await port.head(commit.namespace, partition) > 0;
      const created = await behaviorCreatedBy(entry, port.readContent, exists);
      const id = created === null ? unreadCreate(commit.txnId) : created;
      // changes queued after a create share its base, so the first one is it.
      // An authored name's partition may have moved for another behavior
      if (
        id === undefined || creates.#byId.has(id) ||
        (commit.partition.identity.kind === "definition" &&
          await exists(commit.partition))
      ) {
        continue;
      }
      creates.#creates.set(commit.txnId, id);
      const ids = creates.#createdBy.get(entry.unitId);
      if (ids === undefined) {
        creates.#createdBy.set(entry.unitId, [id]);
      } else ids.push(id);
      creates.#byId.set(
        id,
        entry.state === "rejected" && !isRetryableRejection(entry)
          ? behindRefused(entry.stateReason)
          : { kind: "waiting", reason: "create-not-landed" },
      );
    }
    for (const { unitId, commit: { partition: { identity } } } of entries) {
      if (identity.kind !== "model") continue;
      const unread = (creates.#createdBy.get(unitId) ?? []).filter((id) =>
        id.startsWith(UNREAD_CREATE)
      );
      if (unread.length === 0) continue;
      creates.#mayNeed.set(identity.id, [
        ...creates.#mayNeed.get(identity.id) ?? [],
        ...unread,
      ]);
    }
    return creates;
  }

  landed(entry: OutboxEntry): void {
    const id = this.#creates.get(entry.commit.txnId);
    if (id !== undefined) this.#byId.delete(id);
  }

  refused(
    entry: OutboxEntry,
    { reason, code }: { readonly reason: string; readonly code?: string },
  ): void {
    const id = this.#creates.get(entry.commit.txnId);
    if (
      id === undefined ||
      isRetryableRejection({
        state: "rejected",
        stateReason: reason,
        ...(code === undefined ? {} : { stateCode: code }),
      })
    ) {
      return;
    }
    this.#byId.set(id, behindRefused(reason));
  }

  /** what becomes of an entry whose create has not landed; undefined sends it */
  behind(entry: OutboxEntry): EntryOutcome | undefined {
    if (isRunEntry(entry)) {
      // a unit that created a behavior and wrote no data names it all the same
      return this.#units.get(entry.unitId) ??
        this.#createdBy.get(entry.unitId)
          ?.map((id) => this.#byId.get(id))
          .find((outcome) => outcome !== undefined);
    }
    const { identity } = entry.commit.partition;
    if (identity.kind !== "model") return undefined;
    const outcome = [identity.id, ...this.#mayNeed.get(identity.id) ?? []]
      .map((id) => this.#byId.get(id))
      .find((held) => held !== undefined);
    if (outcome !== undefined) this.#units.set(entry.unitId, outcome);
    return outcome;
  }
}

const UNREAD_CREATE = "unread create ";

/** stands for the id of a create whose content cannot be read */
function unreadCreate(txnId: string): string {
  return `${UNREAD_CREATE}${txnId}`;
}

function behindRefused(reason: string | undefined): EntryOutcome {
  return {
    kind: "rejected",
    code: CREATE_REFUSED_CODE,
    reason: `the behavior it is recorded under was not created${
      reason === undefined ? "" : `: ${reason}`
    }`,
  };
}

/** an entry sent before without an answer goes alone, for its age check */
function blockFrom(
  entries: readonly OutboxEntry[],
  start: number,
  creates: UnlandedCreates,
): OutboxEntry[] {
  const first = entries[start];
  const block: OutboxEntry[] = [];
  for (
    let index = start;
    index < entries.length && block.length < FLUSH_BLOCK_ENTRIES;
    index++
  ) {
    const entry = entries[index];
    if (
      entry.sentMaybeAt !== undefined ||
      !entry.commit.partition.equals(first.commit.partition) ||
      entry.lease?.leaseId !== first.lease?.leaseId ||
      creates.behind(entry) !== undefined
    ) {
      break;
    }
    block.push(entry);
  }
  return block;
}

interface BlockOutcome {
  /** may be shorter than the block */
  readonly outcomes: readonly EntryOutcome[];
  /** the entry after them goes alone, with every retry a single send has */
  readonly single: boolean;
  /** serve takes no batches: the rest of the flush sends alone */
  readonly unavailable?: boolean;
}

/** each entry is built on the partition read once, with the earlier ones applied */
function flushBlock(
  port: OfflineFlushPort,
  block: readonly OutboxEntry[],
  entries: readonly OutboxEntry[],
  options: { readonly writer: CommitWriter; readonly fence: number },
  clock: () => Date,
  flushed: ReadonlySet<string>,
  carry: OfflineRebaseCarry,
): Promise<BlockOutcome> {
  return withSpan(
    "swamp.datastore.v3.offline_flush.block",
    { "swamp.datastore.v3.commits": block.length },
    async (span) => {
      const outcome = await flushBlockIn(
        port,
        block,
        entries,
        options,
        clock,
        flushed,
        carry,
      );
      span.setAttribute(
        "swamp.datastore.v3.landed",
        outcome.outcomes.filter((one) => one.kind === "landed").length,
      );
      return outcome;
    },
  );
}

async function flushBlockIn(
  port: OfflineFlushPort,
  block: readonly OutboxEntry[],
  entries: readonly OutboxEntry[],
  options: { readonly writer: CommitWriter; readonly fence: number },
  clock: () => Date,
  flushed: ReadonlySet<string>,
  carry: OfflineRebaseCarry,
): Promise<BlockOutcome> {
  const first = block[0].commit;
  const namespace = first.namespace;
  let partition: Partition;
  let head: number;
  let history: Commit[];
  try {
    await withSpan(
      "swamp.datastore.v3.offline_flush.catch_up",
      {},
      () => port.catchUpPartition(namespace, first.partition),
    );
    partition = await port.partitionState(namespace, first.partition);
    head = await port.head(namespace, first.partition);
    history = [...await port.partitionCommits(namespace, first.partition)];
  } catch (error) {
    if (error instanceof ServeUnreachableError) {
      return { outcomes: [{ kind: "stop" }], single: false };
    }
    // the first entry alone meets the same failure and settles it as ever
    return { outcomes: [], single: true };
  }
  const built: {
    readonly entry: OutboxEntry;
    readonly commit: Commit;
    readonly landed: Extract<EntryOutcome, { kind: "landed" }>;
  }[] = [];
  const builtFlushed = new Set(flushed);
  let builtCarry = carry;
  for (const entry of block) {
    try {
      const lookups = await withSpan(
        "swamp.datastore.v3.offline_flush.lookups",
        {},
        () =>
          lookupsOf(port, namespace, entry.commit, partition, {
            baseSeq: entry.base.seq,
            flushed: builtFlushed,
            history,
          }),
      );
      const [rebased] = await asEntryOwn(() =>
        rebaseOfflineCommits([entry.commit], partition, lookups, {
          encodeMetadata: port.encodeMetadata,
          restate: true,
          carry: builtCarry,
          reserved: reservedBy(entries, entry, builtFlushed),
          floor: () => 0,
        })
      );
      // a rejected rebuild is the entry's own to settle, alone
      if (rebased.kind === "rejected") break;
      const ops = rebased.kind === "unchanged"
        ? rebased.commit.ops
        : await opsOf(port, namespace, rebased.changes);
      const landed: Extract<EntryOutcome, { kind: "landed" }> =
        rebased.kind === "unchanged"
          ? {
            kind: "landed",
            renumbered: [],
            latest: [],
            carry: EMPTY_REBASE_CARRY,
          }
          : {
            kind: "landed",
            renumbered: rebased.renumbered,
            latest: rebased.latest,
            carry: rebased.carry,
          };
      const commit = await asEntryOwn(() =>
        Promise.resolve(
          buildCommit(entry.commit, ops, head + built.length, options, clock),
        )
      );
      // as the copy would hold it once the entry before it landed
      partition.appendObserved(commit);
      history.push(commit);
      builtFlushed.add(entry.commit.txnId);
      builtCarry = mergeRebaseCarry(builtCarry, landed.carry);
      built.push({ entry, commit, landed });
    } catch {
      // whatever stopped this build happens again alone, where it is settled
      break;
    }
  }
  if (built.length === 0) return { outcomes: [], single: true };
  const results = await port.sendBatch!(
    built.map(({ entry, commit }) => ({
      commit,
      leaseId: entry.lease?.leaseId,
    })),
  );
  if (results === undefined) {
    return { outcomes: [], single: true, unavailable: true };
  }
  const outcomes: EntryOutcome[] = [];
  let stopping = false;
  for (const [index, result] of results.entries()) {
    // a landed entry is recorded even after an earlier one was cut off
    if (result.status === "fulfilled") {
      outcomes.push(built[index].landed);
      continue;
    }
    const error = result.reason;
    // a request cut off may have landed every entry it carried: each is
    // marked so, and a later flush sends it alone
    if (error instanceof ServeUnreachableError) {
      stopping = true;
      outcomes.push({ kind: "stop", sentMaybe: error.sent === "maybe" });
      continue;
    }
    if (error instanceof ServeCommitMayLandError) {
      stopping = true;
      outcomes.push({ kind: "stop", sentMaybe: true });
      continue;
    }
    if (stopping) break;
    // a refused entry is sent again alone; the ones after it were not tried
    // with nothing settled the entry goes alone, so the flush always moves on
    return {
      outcomes,
      single: outcomes.length === 0 ||
        !(error instanceof CommitNotTriedError),
    };
  }
  if (stopping) return { outcomes, single: false };
  return { outcomes, single: built.length < block.length };
}

function flushEntry(
  port: OfflineFlushPort,
  entry: OutboxEntry,
  options: {
    readonly writer: CommitWriter;
    readonly fence: number;
    readonly signal?: AbortSignal;
  },
  clock: () => Date,
  flushed: ReadonlySet<string>,
  carry: OfflineRebaseCarry,
  reserved: (name: string) => ReadonlySet<number>,
): Promise<EntryOutcome> {
  return withSpan(
    "swamp.datastore.v3.offline_flush.entry",
    {},
    async (span) => {
      const outcome = await flushEntryIn(
        port,
        entry,
        options,
        clock,
        flushed,
        carry,
        reserved,
      );
      span.setAttribute("swamp.datastore.v3.outcome", outcome.kind);
      return outcome;
    },
  );
}

async function flushEntryIn(
  port: OfflineFlushPort,
  entry: OutboxEntry,
  options: {
    readonly writer: CommitWriter;
    readonly fence: number;
    readonly signal?: AbortSignal;
  },
  clock: () => Date,
  flushed: ReadonlySet<string>,
  carry: OfflineRebaseCarry,
  reserved: (name: string) => ReadonlySet<number>,
): Promise<EntryOutcome> {
  const { commit } = entry;
  const namespace = commit.namespace;
  // Sent before without an answer, and serve may have pruned its txnId
  // since: sent again only while serve's log since its base is whole, which
  // shows it never landed; otherwise it is never sent again.
  if (
    entry.sentMaybeAt !== undefined &&
    clock().getTime() - entry.sentMaybeAt > COMPACTED_TXN_RETENTION_MS
  ) {
    const landing = await landingOf(port, entry);
    if (landing === "unreachable") return { kind: "stop" };
    if (typeof landing === "object") {
      return {
        kind: "landed",
        renumbered: [],
        latest: [],
        carry: carryOfLanded(commit, landing),
      };
    }
    if (landing === "unknown") {
      return {
        kind: "rejected",
        reason:
          `possible-duplicate: it was sent at ${
            new Date(entry.sentMaybeAt).toISOString()
          } without an answer, and serve no longer records whether it landed; ` +
          `check the datastore before applying it again`,
      };
    }
  }
  // Under the lease it was queued under first; once serve says that lease
  // has ended or been superseded, under the one this checkout holds now on
  // the partition, then under none.
  const refusedLeases = new Set<string>();
  let refusedNone = false;
  let leaseId = entry.lease?.leaseId;
  // Cleared when serve will not give this checkout the content a
  // restatement re-puts: the rebased version then takes latest.
  let restate = true;
  const floors = new Map<string, number>();
  for (let attempt = 1;; attempt++) {
    let ops: readonly Op[];
    let outcome: Pick<
      Extract<EntryOutcome, { kind: "landed" }>,
      "renumbered" | "latest" | "carry"
    >;
    let seq: number;
    let built: Commit;
    let unread: ServePartitionUnreadableError | undefined;
    try {
      unread = await withSpan(
        "swamp.datastore.v3.offline_flush.catch_up",
        {},
        () => unreadableAfterCatchUp(port, namespace, commit.partition),
      );
      const partition = await port.partitionState(namespace, commit.partition);
      if (
        unread !== undefined && !await vouchesFor(port, entry, partition.seq)
      ) {
        return movedUnread(entry, unread);
      }
      // unread, only on what the copy holds: serve refuses it as stale if it
      // holds more, and answers a commit it already has
      seq = unread === undefined
        ? await port.head(namespace, commit.partition)
        : partition.seq;
      const lookups = await withSpan(
        "swamp.datastore.v3.offline_flush.lookups",
        {},
        () =>
          lookupsOf(port, namespace, commit, partition, {
            baseSeq: entry.base.seq,
            flushed,
          }),
      );
      const [rebased] = await asEntryOwn(() =>
        rebaseOfflineCommits([commit], partition, lookups, {
          encodeMetadata: port.encodeMetadata,
          restate,
          carry,
          reserved,
          floor: (name) => floors.get(name) ?? 0,
        })
      );
      if (rebased.kind === "rejected") {
        return {
          kind: "rejected",
          reason: rebased.detail,
          code: rebased.reason,
        };
      }
      ops = rebased.kind === "unchanged"
        ? rebased.commit.ops
        : await opsOf(port, namespace, rebased.changes);
      outcome = rebased.kind === "unchanged"
        ? { renumbered: [], latest: [], carry: EMPTY_REBASE_CARRY }
        : {
          renumbered: rebased.renumbered,
          latest: restate ? rebased.latest : rebased.latest.map(notProvided),
          carry: rebased.carry,
        };
      const sentOps = ops;
      built = await asEntryOwn(() =>
        Promise.resolve(buildCommit(commit, sentOps, seq, options, clock))
      );
    } catch (error) {
      if (error instanceof ServeUnreachableError) return { kind: "stop" };
      throw error;
    }
    // no read can show later that this send landed, so a command cut short
    // after it must leave that on record
    const noted = unread !== undefined && entry.sentMaybeAt === undefined;
    if (noted) {
      await port.markSentMaybe?.(outboxKeyOf(commit), clock().getTime());
    }
    try {
      await port.send(built, leaseId);
      return { kind: "landed", ...outcome };
    } catch (error) {
      if (noted && port.provenNeverRan?.(commit.txnId) === true) {
        await port.clearSentMaybe?.(outboxKeyOf(commit));
      }
      if (error instanceof ServeUnreachableError) {
        return { kind: "stop", sentMaybe: error.sent === "maybe" };
      }
      if (error instanceof ServeCommitMayLandError) {
        return { kind: "stop", sentMaybe: true };
      }
      if (error instanceof ServePartitionUnreadableError) {
        return movedUnread(entry, unread ?? error);
      }
      if (error instanceof ServeUpstreamError && error.code === TXN_ID_REUSED) {
        return await landedElsewhere(
          port,
          entry,
          options.signal,
          error instanceof ServeTxnIdReusedError ? error.landedSeq : undefined,
        );
      }
      if (
        error instanceof ServeUpstreamError &&
        error.code === CHUNK_NOT_PROVIDED
      ) {
        // The restatement re-puts the current latest's content, which serve
        // will not let this checkout name: sent again without it.
        if (
          restate && outcome.latest.some((choice) => choice.kind === "restated")
        ) {
          restate = false;
          continue;
        }
        return { kind: "rejected", reason: error.message };
      }
      if (error instanceof CommitRejectedError) {
        if (error.reason === "seq-gap" && attempt < FLUSH_SEQ_GAP_ATTEMPTS) {
          continue;
        }
        // Serve holds a version the copy's state did not show: a stale basis,
        // not a conflict, so it is rebased above what it sent; it never lands
        // on a version serve holds, since serve refuses one.
        const sent = freshVersionsOf(built.ops);
        if (
          (error.reason === "version-live" ||
            error.reason === "version-reused") && sent.size > 0
        ) {
          if (attempt >= FLUSH_SEQ_GAP_ATTEMPTS) {
            return { kind: "waiting", reason: "version-refused" };
          }
          for (const [name, version] of sent) {
            floors.set(name, Math.max(floors.get(name) ?? 0, version));
          }
          continue;
        }
        // The lease it was queued under has ended or was superseded: sent
        // again under the checkout's lease now, then none, rebased on what
        // landed meanwhile. A lease refused once is never named again.
        if (error.reason === "lease-lost" || error.reason === "stale-lease") {
          if (leaseId === undefined) refusedNone = true;
          else refusedLeases.add(leaseId);
          const held = port.heldLease?.(namespace, commit.partition);
          if (held !== undefined && !refusedLeases.has(held)) {
            leaseId = held;
            continue;
          }
          if (!refusedNone) {
            leaseId = undefined;
            continue;
          }
          if (error.reason === "lease-lost") {
            return { kind: "waiting", reason: "lease-held-elsewhere" };
          }
        }
        return { kind: "rejected", reason: error.message, code: error.reason };
      }
      if (error instanceof ServeCommitRefusedError) {
        if (error.reason === "forbidden") {
          const reason = withEarlierSend(entry, error.message);
          // serve takes no quarantine of a partition its author may not read,
          // so no admin could ever accept it
          return unread === undefined ? { kind: "quarantined", reason } : {
            kind: "rejected",
            code: GRANT_MISSING_CODE,
            reason: `${reason}${grantToAsk(commit, error.message)}`,
          };
        }
        return {
          kind: "rejected",
          reason: error.message,
          ...(error.reason === RUN_INITIATOR_MISMATCH_REASON
            ? { code: RUN_INITIATOR_MISMATCH_CODE }
            // what tells a create whose name is taken from one stopped otherwise
            : isNameRefusal(error)
            ? { code: error.reason }
            : {}),
        };
      }
      throw error;
    }
  }
}

/**
 * "unknown" once compaction passed the base, as the txnId may be pruned; a copy
 * behind serve's compaction loads serve's base, so after the catch-up its own
 * compaction point is at least serve's
 */
async function landingOf(
  port: OfflineFlushPort,
  entry: OutboxEntry,
): Promise<Commit | "never" | "unknown" | "unreachable"> {
  const { namespace, partition, txnId } = entry.commit;
  if (port.compactedThrough === undefined) return "unknown";
  try {
    await port.catchUpPartition(namespace, partition);
    if (await port.compactedThrough(namespace, partition) > entry.base.seq) {
      return "unknown";
    }
    const landed = (await port.partitionCommits(namespace, partition)).find(
      (commit) => commit.txnId === txnId,
    );
    return landed ?? "never";
  } catch (error) {
    if (error instanceof ServeUnreachableError) return "unreachable";
    if (error instanceof ServePartitionUnreadableError) return "unknown";
    throw error;
  }
}

/**
 * landing past a base serve only named in a refusal, or past a commit it
 * withholds, would replace work this checkout never saw
 */
async function vouchesFor(
  port: OfflineFlushPort,
  { base, commit }: OutboxEntry,
  head: number,
): Promise<boolean> {
  const held = await port.partitionCommits(commit.namespace, commit.partition);
  // landed already: serve answers it by its txnId and lands nothing
  if (held.some(({ txnId }) => txnId === commit.txnId)) return true;
  const seqs = new Set(held.map(({ seq }) => seq));
  for (
    let seq = Math.max(base.seq, 1);
    seq <= Math.max(base.seq, head);
    seq++
  ) {
    if (!seqs.has(seq)) return false;
  }
  return true;
}

const REFUSED_ACCESS = /^Not authorized to ([\w-]+) ([\w-]+):(.+) \([\w.-]+\)$/;

/**
 * the grant that covers a refused change, from serve's refusal; it names a
 * behavior it cannot resolve by its id, which only a grant on the type covers
 */
function grantToAsk(commit: Commit, refusal: string): string {
  const [, action, kind, name] = refusal.match(REFUSED_ACCESS) ?? [];
  if (action === undefined) return "";
  if (action === "admin") {
    return `. Only an admin may make this change: ask one to run it, or for ` +
      `admin on ${kind}:${name}`;
  }
  const { identity } = commit.partition;
  const unresolved = (identity.kind === "definition" ||
    identity.kind === "model") && identity.id === name;
  const on = unresolved ? typeOf(commit) : name;
  if (on === undefined || (unresolved && kind !== "model")) return "";
  return `. ${grantCommand(action, kind, on)}`;
}

function typeOf(commit: Commit): string | undefined {
  const { identity } = commit.partition;
  if (identity.kind === "model") return identity.type;
  for (const op of commit.ops) {
    if (op.kind !== "put" || op.intent.kind !== "auto-definition.save") {
      continue;
    }
    const bound = bindKey(op.intent, op.kind, op.key);
    if (bound.ok && bound.type !== undefined) return bound.type.normalized;
  }
  return undefined;
}

function grantCommand(action: string, kind: string, name: string): string {
  return `To allow it: swamp access grant create --subject <you> --allow ` +
    `${action} --on ${kind === "model" ? "behavior" : kind}:${name}`;
}

/** what the member may ask for, to see what this checkout cannot confirm */
function readToAsk(
  { partition }: Commit,
  unread: ServePartitionUnreadableError,
): string {
  const { identity } = partition;
  switch (identity.kind) {
    case "definition":
      return "Only an admin may read a behavior's own record";
    case "config":
      return grantCommand("read", identity.definitionKind, identity.name);
    case "model":
      // serve names the read that is missing once the member has another
      return unread.serveMessage.includes("needs read on")
        ? unread.serveMessage
        : "Ask an admin for read access to this behavior and to its data";
    default:
      return "Ask an admin for read access to it";
  }
}

function movedUnread(
  entry: OutboxEntry,
  unread: ServePartitionUnreadableError,
): EntryOutcome {
  return {
    kind: "rejected",
    // retried, it would hold up what is queued behind it for good
    code: entry.commit.partition.kind === "definition"
      ? UNREADABLE_DEFINITION_CODE
      : UNREADABLE_MOVED_CODE,
    reason: withEarlierSend(
      entry,
      "you may not read what serve holds of it, so swamp cannot confirm that " +
        `nothing changed since it was saved. ${
          readToAsk(entry.commit, unread)
        }`,
    ),
  };
}

function withEarlierSend(entry: OutboxEntry, reason: string): string {
  return entry.sentMaybeAt === undefined
    ? reason
    : `${reason}; it was sent before without an answer, so it may already be ` +
      `in the datastore`;
}

/** serve's refusal when it does not show this checkout the partition */
async function unreadableAfterCatchUp(
  port: OfflineFlushPort,
  namespace: string,
  partition: PartitionKey,
): Promise<ServePartitionUnreadableError | undefined> {
  try {
    await port.catchUpPartition(namespace, partition);
    return undefined;
  } catch (error) {
    if (error instanceof ServePartitionUnreadableError) return error;
    throw error;
  }
}

/**
 * versions of a data name that the partition's other still-queued entries hold
 * by their queued numbers; this entry's renumbered versions never land on one
 */
function reservedBy(
  entries: readonly OutboxEntry[],
  entry: OutboxEntry,
  flushed: ReadonlySet<string>,
): (name: string) => ReadonlySet<number> {
  return (name) => {
    const reserved = new Set<number>();
    for (const other of entries) {
      if (
        other === entry || flushed.has(other.commit.txnId) ||
        !other.commit.partition.equals(entry.commit.partition)
      ) {
        continue;
      }
      for (const op of other.commit.ops) {
        if (op.kind === "data-version" && op.metadata.name === name) {
          reserved.add(op.metadata.version);
        }
      }
    }
    return reserved;
  };
}

/** the highest version of each name the ops record afresh, not by an append */
function freshVersionsOf(ops: readonly Op[]): Map<string, number> {
  const appended = new Set<string>();
  for (const op of ops) {
    if (op.kind === "put" && op.intent.kind === "data.append") {
      appended.add(JSON.stringify([op.intent.name, op.intent.version]));
    }
  }
  const fresh = new Map<string, number>();
  for (const op of ops) {
    if (op.kind !== "data-version") continue;
    const { name, version } = op.metadata;
    if (appended.has(JSON.stringify([name, version]))) continue;
    fresh.set(name, Math.max(fresh.get(name) ?? 0, version));
  }
  return fresh;
}

const CHUNK_NOT_PROVIDED = "chunk_not_provided";
const TXN_ID_REUSED = "txn_id_reused";

/**
 * serve holds a commit under the entry's txnId: rejected only when its writes
 * differ; one serve no longer lists landed earlier and cannot be compared
 */
async function landedElsewhere(
  port: OfflineFlushPort,
  entry: OutboxEntry,
  signal: AbortSignal | undefined,
  landedSeq: number | undefined,
): Promise<EntryOutcome> {
  const { commit } = entry;
  // held to its partition, so a read that keeps failing blocks no other
  const unconfirmed: EntryOutcome = {
    kind: "waiting",
    reason: "serve-unconfirmed",
  };
  if (port.serveCommitOf === undefined) return unconfirmed;
  let landed: Commit | { readonly compactedThrough: number } | undefined;
  try {
    landed = await port.serveCommitOf(
      commit.namespace,
      commit.partition,
      commit.txnId,
      entry.base.seq,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    logger
      .debug`Could not read serve's commit ${commit.txnId} to compare with the one queued; it is sent again by the next command: ${error}`;
    return unconfirmed;
  }
  // a commit serve does not show yet, as past its replicated head, is not
  // proof it never landed: sent again by the next command
  if (landed === undefined) return unconfirmed;
  if (!(landed instanceof Commit)) {
    // landed at or below the compaction point, it is in serve's folded base;
    // a serve that names no seq proves nothing
    if (landedSeq === undefined || landedSeq > landed.compactedThrough) {
      return unconfirmed;
    }
    logger
      .info`A change this checkout saved offline to ${commit.partition.toString()} landed earlier; its content could not be compared because serve compacted it`;
    return {
      kind: "landed",
      renumbered: [],
      latest: [],
      carry: EMPTY_REBASE_CARRY,
      retire: queuedVersionsOf(commit),
    };
  }
  if (!sameWritesRenumbered(commit, landed)) {
    return {
      kind: "rejected",
      code: TXN_ID_REUSED,
      reason:
        "serve already holds a different commit under this change's txnId",
    };
  }
  const carry = carryOfLanded(commit, landed);
  return { kind: "landed", renumbered: carry.versions, latest: [], carry };
}

function queuedVersionsOf(commit: Commit): RetiredVersion[] {
  return commit.ops.flatMap((op) =>
    op.kind === "data-version"
      ? [{ name: op.metadata.name, from: op.metadata.version }]
      : []
  );
}

/**
 * the same content under each key, a data version's files compared across its
 * renumbering; metadata and latest markers follow the number, so are not
 */
function sameWritesRenumbered(queued: Commit, landed: Commit): boolean {
  const moved = new Map(
    carryOfLanded(queued, landed).versions.map((one) => [
      `${one.name}/${one.from}`,
      `${one.name}/${one.to}`,
    ]),
  );
  const contentOf = (commit: Commit, rename: (key: string) => string) => {
    const content = new Map<string, string>();
    for (const op of commit.ops) {
      if (op.kind !== "put" && op.kind !== "tombstone") continue;
      const key = rename(op.key.toString());
      if (key.endsWith("/metadata.yaml") || key.endsWith("/latest")) continue;
      content.set(key, op.kind === "put" ? op.sha256 : "removed");
    }
    return content;
  };
  const renamed = (key: string) => {
    for (const [from, to] of moved) {
      const at = key.indexOf(`/${from}/`);
      if (at >= 0) {
        return `${key.slice(0, at)}/${to}/${key.slice(at + from.length + 2)}`;
      }
    }
    return key;
  };
  const mine = contentOf(queued, renamed);
  const theirs = contentOf(landed, (key) => key);
  // a restatement the landing added stands for another writer's version
  for (const op of landed.ops) {
    if (
      op.kind === "data-version" &&
      restatedVersionOf(op.metadata.tags) !== undefined
    ) {
      const at = `/${op.metadata.name}/${op.metadata.version}/`;
      for (const key of [...theirs.keys()]) {
        if (key.includes(at)) theirs.delete(key);
      }
    }
  }
  // nothing compared on either side: the versions they record must match
  if (mine.size === 0 && theirs.size === 0) {
    const names = (commit: Commit) =>
      commit.ops.flatMap((op) =>
        op.kind === "data-version" ? [op.metadata.name] : []
      ).sort().join("\0");
    return names(queued) !== "" && names(queued) === names(landed);
  }
  if (mine.size !== theirs.size) return false;
  for (const [key, sha] of mine) {
    if (theirs.get(key) !== sha) return false;
  }
  return true;
}

function notProvided(choice: LatestOutcome): LatestOutcome {
  return choice.kind === "rebased" && choice.restateSkipped === "disabled"
    ? { ...choice, restateSkipped: "content-not-provided" }
    : choice;
}

function buildCommit(
  commit: Commit,
  ops: readonly Op[],
  seq: number,
  options: { readonly writer: CommitWriter; readonly fence: number },
  clock: () => Date,
): Commit {
  return Commit.create({
    seq: seq + 1,
    partition: commit.partition,
    namespace: commit.namespace,
    txnId: commit.txnId,
    writer: options.writer,
    ...(commit.executedAt !== undefined
      ? { executedAt: commit.executedAt }
      : {}),
    ...(commit.clockOffsetMs !== undefined
      ? { clockOffsetMs: commit.clockOffsetMs }
      : {}),
    ...(commit.principal !== undefined ? { principal: commit.principal } : {}),
    fence: options.fence,
    at: clock().toISOString(),
    ops,
  });
}

class OfflineEntryUnbuildableError extends Error {
  constructor(cause: unknown) {
    super(
      `The change cannot be rebuilt for sending: ${messageOf(cause)}`,
      { cause },
    );
    this.name = "OfflineEntryUnbuildableError";
  }
}

/**
 * a failure in this pure rebuild step is the entry's own, unless it is a local
 * I/O failure that may pass
 */
async function asEntryOwn<T>(build: () => Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (error) {
    if (isTransientLocalError(error)) throw error;
    throw new OfflineEntryUnbuildableError(error);
  }
}

function isEntryOwnError(error: unknown): boolean {
  return error instanceof ChunkNotCachedError ||
    error instanceof ChunkIngestError ||
    error instanceof OfflineEntryUnbuildableError;
}

function isTransientLocalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (Object.values(Deno.errors).some((type) => error instanceof type)) {
    return true;
  }
  const code = (error as { code?: unknown }).code;
  return (typeof code === "string" && /^E[A-Z0-9_]+$/.test(code)) ||
    /\(os error \d+\)/.test(error.message);
}

/**
 * only a version the offline writer could not have seen is judged: landed after
 * the entry's base and not this checkout's own offline work; a restatement is
 * never own, since it stands for another writer's version
 */
async function lookupsOf(
  port: OfflineFlushPort,
  namespace: string,
  entryCommit: Commit,
  state: Partition,
  seen: {
    readonly baseSeq: number;
    readonly flushed: ReadonlySet<string>;
    /** the partition's commits read once for a block, with its built ones */
    readonly history?: readonly Commit[];
  },
): Promise<OfflineRebaseLookups> {
  const partition = entryCommit.partition;
  const observations = new Map<string, VersionObservation>();
  const contents = new Map<string, VersionContent>();
  const stored = new Set<string>();
  const own = await port.ownLanded?.(namespace, partition) ?? new Set();
  const history = seen.history ??
    await port.partitionCommits(namespace, partition);
  for (const commit of history) {
    const ownOffline = seen.flushed.has(commit.txnId) || own.has(commit.txnId);
    for (const op of commit.ops) {
      if (op.kind !== "data-version") continue;
      const id = `${op.metadata.name}@${op.metadata.version}`;
      stored.add(id);
      // This checkout's own offline writes were seen by its later offline
      // work; a restatement such a commit carries was not: it stands for
      // another writer's version and competes with that version's time.
      const restatement = restatedVersionOf(op.metadata.tags) !== undefined;
      const sawIt = commit.seq <= seen.baseSeq ||
        (ownOffline && !restatement);
      if (!sawIt) {
        observations.set(id, {
          committedAt: commit.at,
          createdAt: op.metadata.createdAt,
          tags: op.metadata.tags,
        });
      }
      const suffix = `/${op.metadata.name}/${op.metadata.version}/raw`;
      const raw = commit.ops.find((other) =>
        other.kind === "put" && other.key.toString().endsWith(suffix)
      );
      if (raw !== undefined && raw.kind === "put") {
        contents.set(id, {
          raw: raw.content,
          ...(raw.access === undefined ? {} : { rawAccess: raw.access }),
          metadata: op.metadata,
        });
      }
    }
  }
  await addCompactedVersions(port, namespace, entryCommit, state, seen, {
    stored,
    observations,
    contents,
  });
  return {
    observation: (name, version) => observations.get(`${name}@${version}`),
    content: (name, version) => contents.get(`${name}@${version}`),
  };
}

const MAX_COMPACTED_LOOKUPS = 8;

/**
 * Adds what the checkout's files hold of compacted versions the offline
 * writer may not have seen: none when compaction stopped at or before the
 * entry's base, since it saw everything compacted then.
 */
async function addCompactedVersions(
  port: OfflineFlushPort,
  namespace: string,
  entryCommit: Commit,
  state: Partition,
  seen: { readonly baseSeq: number },
  known: {
    readonly stored: ReadonlySet<string>;
    readonly observations: Map<string, VersionObservation>;
    readonly contents: Map<string, VersionContent>;
  },
): Promise<void> {
  if (
    port.compactedThrough === undefined || port.compactedVersion === undefined
  ) {
    return;
  }
  const partition = entryCommit.partition;
  if (await port.compactedThrough(namespace, partition) <= seen.baseSeq) {
    return;
  }
  const names = new Set<string>();
  for (const op of entryCommit.ops) {
    if (op.kind === "data-version") names.add(op.metadata.name);
  }
  for (const name of names) {
    let version = state.latest(name);
    for (
      let hop = 0;
      version !== undefined && hop < MAX_COMPACTED_LOOKUPS;
      hop++
    ) {
      const id = `${name}@${version}`;
      if (known.stored.has(id) || known.observations.has(id)) break;
      const found = await port.compactedVersion(
        namespace,
        partition,
        name,
        version,
      );
      if (found === undefined) break;
      const { metadata } = found;
      known.observations.set(id, {
        createdAt: metadata.createdAt,
        tags: metadata.tags,
      });
      if (found.raw !== undefined) {
        known.contents.set(id, {
          raw: found.raw.length <= MAX_INLINE
            ? { inline: base64Of(found.raw) }
            : { blob: await port.storeChunks(namespace, found.raw) },
          metadata,
        });
      }
      version = restatedVersionOf(metadata.tags);
    }
  }
}

/**
 * a cancelled command or serve refusing the caller, diverging, compacting past
 * the copy or asking for an upgrade stops the flush; other errors reject only
 * the one entry
 */
function stopsTheFlush(error: unknown): boolean {
  return (error instanceof DOMException && error.name === "AbortError") ||
    error instanceof ServeUpstreamError ||
    error instanceof ServeUpstreamDivergedError ||
    error instanceof ServeUpstreamUpgradeRequiredError ||
    error instanceof ServeNeverReadError ||
    error instanceof CommitsCompactedError;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function opsOf(
  port: OfflineFlushPort,
  namespace: string,
  changes: readonly TypedChange[],
): Promise<Op[]> {
  const ops: Op[] = [];
  for (const change of changes) {
    if ("op" in change) {
      ops.push(change.op);
      continue;
    }
    const { put } = change;
    if (!(put.content instanceof Uint8Array)) {
      throw new Error(
        "Internal error: a rebased offline commit stages bytes only",
      );
    }
    const content = put.content.length <= MAX_INLINE
      ? { inline: base64Of(put.content) }
      : { blob: await port.storeChunks(namespace, put.content) };
    ops.push(
      await putOp({
        intent: put.intent,
        key: put.key,
        ...content,
        ...(put.expect === undefined ? {} : { expect: put.expect }),
        ...(put.access === undefined ? {} : { access: put.access }),
      }),
    );
  }
  return ops;
}

const MAX_INLINE = 8 * 1024;

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function warnRejected(write: RejectedWrite): void {
  if (write.name === undefined) {
    logger
      .warn`A change to ${write.behavior} saved offline did not land: serve refused it and it is kept in this checkout's outbox (txnId ${write.txnId}): ${write.reason} ${write.next}`;
    return;
  }
  logger
    .warn`${write.behavior} ${write.name} version ${write.version}, saved offline, did not land: serve refused it and it is kept in this checkout's outbox (txnId ${write.txnId}): ${write.reason} ${write.next}`;
}

function reportFlush(report: OfflineFlushReport): void {
  if (report.landed > 0) {
    const moved = report.renumbered
      .filter((version) => version.from !== version.to)
      .map((version) =>
        `${version.behavior} ${version.name} ${version.from}→${version.to}`
      );
    logger
      .info`Sent ${report.landed} change(s) this checkout saved while serve was unreachable`;
    if (moved.length > 0) {
      logger
        .info`Versions saved offline were renumbered after what landed meanwhile: ${
        moved.join(", ")
      }`;
    }
    for (const outcome of report.latestAtEnd) {
      if (outcome.kind === "restated") {
        logger
          .info`${outcome.behavior} ${outcome.name}: the latest version stays the one observed last, restated as version ${outcome.version} (its content is version ${outcome.restates}'s)`;
      } else if (outcome.restateSkipped === "content-not-provided") {
        logger
          .info`${outcome.behavior} ${outcome.name}: version ${outcome.version}, saved offline, is now latest, though the version it follows was observed later: serve would not let this checkout restate that version's content`;
      } else if (outcome.restateSkipped !== undefined) {
        logger
          .info`${outcome.behavior} ${outcome.name}: version ${outcome.version}, saved offline, is now latest (${outcome.restateSkipped})`;
      } else {
        logger
          .info`${outcome.behavior} ${outcome.name}: version ${outcome.version}, saved offline, is now latest`;
      }
    }
  }
  if (report.waiting > 0) {
    logger
      .info`${report.waiting} change(s) saved offline are still waiting in this checkout's outbox; a later command sends them`;
  }
  for (const [behavior, writes] of heldWaits(report.waitingWrites)) {
    const reason = writes[0].reason === "lease-held-elsewhere"
      ? "serve refused them under this checkout's model leases and under none, so another holder's lease covers that behavior; they are sent by the first writing command in this checkout after that lease is released"
      : "serve kept refusing the version they were renumbered to; the next writing command in this checkout tries again";
    logger
      .warn`${writes.length} change(s) to ${behavior} saved offline have not reached serve: ${reason}. Run swamp datastore status to see them.`;
  }
}

/**
 * the waiting writes of each behavior whose first entry serve refused, not
 * left by an unreachable serve, which the command already says
 */
function heldWaits(
  writes: readonly WaitingWrite[],
): Map<string, WaitingWrite[]> {
  const byBehavior = new Map<string, WaitingWrite[]>();
  for (const write of writes) {
    const listed = byBehavior.get(write.behavior);
    if (listed !== undefined) {
      listed.push(write);
      continue;
    }
    if (
      write.reason === "lease-held-elsewhere" ||
      write.reason === "version-refused"
    ) {
      byBehavior.set(write.behavior, [write]);
    }
  }
  return byBehavior;
}
