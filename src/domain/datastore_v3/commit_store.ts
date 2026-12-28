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
 * The commit store port (swamp-club#3236): where `commits.db` keeps the
 * commits of every partition, enforcing the partition rules in storage.
 *
 * This is core's own store, not an extension contract. `commits/1`, the
 * contract for backends that are themselves the commit store, is a later
 * phase.
 *
 * @module
 */

import type { LiveDataVersion } from "./catalog_projection.ts";
import type { Commit } from "./commit.ts";
import type { BaseRecord } from "./compaction.ts";
import type {
  CompactionCandidate,
  CompactionRetention,
} from "./compaction_policy.ts";
import type { DataMetadata } from "../data/data_metadata.ts";
import type { FileOwnership } from "./materialisation.ts";
import type { PartitionKey } from "./partition_key.ts";
import type { VersionRange } from "./version_ranges.ts";

/** What {@link CommitStore.append} did with a commit it accepted. */
export type CommitStoreAppendResult =
  /** The commit landed as the partition's new last commit. */
  | { readonly kind: "appended"; readonly seq: number }
  /**
   * The partition already held a commit with this txnId, at `seq`. Nothing
   * was written.
   */
  | { readonly kind: "duplicate"; readonly seq: number };

/**
 * What a model lease's holder needs of its partition (swamp-club#4121): the
 * highest lease fence a lease op carried, and each data name's version
 * marks. Names and numbers only, never content.
 */
export interface PartitionLeaseMarks {
  readonly leaseFence: number | undefined;
  readonly names: readonly DataNameMarks[];
}

/** A partition's last commit, as the store records it. */
export interface PartitionHead {
  /** The seq of the last commit; 0 for a partition with none. */
  readonly seq: number;
  /** The highest fence any commit carried, if any. */
  readonly highestFence: number | undefined;
}

export interface PartitionPageOfNames {
  readonly changes: readonly CommitChange[];
  /** every row's seq, ascending, matched or not */
  readonly seqs: readonly number[];
}

/** One entry of the store-wide change feed. */
export interface CommitChange {
  /** The entry's position. Positions only grow and are never reused. */
  readonly cursor: number;
  readonly commit: Commit;
}

/**
 * A stored commit could not be rebuilt: it does not parse, or it breaks a
 * partition rule against the commits before it. The store is damaged (a hand
 * edit or a bad restore); this is never a refusal of the commit being
 * appended.
 */
export class CommitStoreCorruptError extends Error {
  constructor(
    readonly namespace: string,
    readonly partition: string,
    readonly seq: number,
    readonly detail: string,
  ) {
    super(
      `Stored commit ${seq} of partition ${partition}${
        namespace === "" ? "" : ` in namespace ${namespace}`
      } cannot be rebuilt: ${detail}`,
    );
    this.name = "CommitStoreCorruptError";
  }
}

/**
 * The commits asked for were compacted away (swamp-club#3258): a feed read
 * from below the compaction point, or a partition read from at or below its
 * compacted seq. A reader loads the compacted base
 * ({@link CommitStore.readCompactedBase}) and continues after the point.
 */
export class CommitsCompactedError extends Error {
  constructor(
    /** The store's compaction point. */
    readonly point: number,
    detail: string,
    /**
     * For a partition read, the partition's compacted seq: a reader that
     * holds what was compacted reads on after it (swamp-club#4006).
     */
    readonly compactedSeq?: number,
  ) {
    super(
      `${detail}: those commits were compacted (compaction point ${point})`,
    );
    this.name = "CommitsCompactedError";
  }
}

/**
 * A page token {@link CommitStore.readCompactedBase} never handed out
 * (swamp-club#4006): serve answers one a caller sent with a 400.
 */
export class InvalidBasePageTokenError extends Error {
  constructor(readonly token: string) {
    super(`Invalid compacted base page token: ${token}`);
    this.name = "InvalidBasePageTokenError";
  }
}

/** One partition of serve's base index, before any per-caller filtering. */
export interface BaseIndexEntry {
  readonly partition: string;
  readonly seq: number;
  /** base rows across every partition-keyed base table, files by owner */
  readonly rows: number;
  /** no difference is served from below it */
  readonly horizon: number;
  /** a key under this partition's records is owned by another partition */
  readonly contested: boolean;
}

/** A base row a fold removed: its table's section and its key there. */
export interface BaseRemoval {
  readonly section: "record" | "version" | "catalog" | "forward";
  readonly key: string;
}

/**
 * One partition's base, whole or since a seq: with `since`, only the rows
 * written after it and the rows removed after it.
 */
export interface PartitionBaseRows {
  readonly seq: number;
  readonly horizon: number;
  readonly entries: readonly CompactedBaseEntry[];
  readonly removed: readonly BaseRemoval[];
}

/** One entry of the compacted base, as {@link CommitStore.readCompactedBase} pages it. */
export type CompactedBaseEntry =
  /** A partition's last compacted seq. */
  | {
    readonly kind: "partition";
    readonly namespace: string;
    readonly partition: string;
    readonly seq: number;
  }
  /** A record present in a partition. */
  | {
    readonly kind: "record";
    readonly namespace: string;
    readonly partition: string;
    readonly key: string;
    readonly record: BaseRecord;
  }
  /** One live version of a data name. */
  | {
    readonly kind: "version";
    readonly namespace: string;
    readonly partition: string;
    readonly version: LiveDataVersion;
  }
  /** One catalog row of a data name. */
  | {
    readonly kind: "catalog-row";
    readonly namespace: string;
    readonly partition: string;
    readonly metadata: DataMetadata;
  }
  /** A data name's catalog forward. */
  | {
    readonly kind: "forward";
    readonly namespace: string;
    readonly partition: string;
    readonly name: string;
    readonly to: string;
  }
  /** Which put a materialised key shows. */
  | {
    readonly kind: "file";
    readonly namespace: string;
    readonly key: string;
    readonly ownership: FileOwnership;
  };

/** One data name's part of a partition's compacted base. */
export interface BaseDataName {
  readonly versions: readonly LiveDataVersion[];
  readonly catalogRows: readonly DataMetadata[];
  readonly forward: string | undefined;
}

/**
 * Some data names' part of one partition's compacted base, read in one
 * transaction with the partition's compacted seq (0 when never compacted).
 * A name the base does not hold is absent.
 */
export interface PartitionBase {
  readonly compactedSeq: number;
  readonly names: ReadonlyMap<string, BaseDataName>;
}

/**
 * A data name's version marks (swamp-club#4006): the greatest version ever
 * recorded or removed, and the versions removed, recorded or not, which are
 * never handed out again.
 */
export interface DataNameMarks {
  readonly name: string;
  readonly highWater: number;
  readonly removed?: readonly VersionRange[];
}

/**
 * A compacted partition as serve sends it with the compacted base: its
 * compacted seq and its data names' marks.
 */
export interface CompactedPartitionMarks {
  readonly seq: number;
  readonly names: readonly DataNameMarks[];
}

/** One page of the compacted base. */
export interface CompactedBasePage {
  /**
   * The compaction point the page was read at. A reader that sees it change
   * between pages read parts of two bases and must start again.
   */
  readonly point: number;
  readonly entries: readonly CompactedBaseEntry[];
  /** Pass to the next read; undefined after the last page. */
  readonly next: string | undefined;
}

/** Options for {@link CommitStore.compactHistory}. */
export interface CompactHistoryOptions {
  /** Commits folded per transaction. */
  readonly batchSize?: number;
  /**
   * a batch stops taking work once it has held the store's queue this long,
   * so an append waits about this long; `COMPACTION_BATCH_BUDGET_MS` by default
   */
  readonly batchBudgetMs?: number;
  /**
   * Stops between batches, and before each partition snapshot a batch after
   * the first rebuilds.
   */
  readonly signal?: AbortSignal;
  /** When chunks are released; the wall clock by default. */
  readonly clock?: () => Date;
  /**
   * How long a released chunk keeps counting as referenced before
   * compaction forgets the release: at least the longest grace period any
   * chunk sweep uses. `DEFAULT_CHUNK_GRACE_MS` by default.
   */
  readonly releasedRetentionMs?: number;
  /**
   * The compacting writer's fence (swamp-club#3359). A store that has seen
   * a higher one refuses the compaction.
   */
  readonly fence?: number;
  /**
   * Forgets the txnIds of compacted commits made before this instant
   * (swamp-club#3490), except the compaction point's own commit's. A retry
   * of a commit whose txnId was forgotten would land again, so the writer
   * passes now less `COMPACTED_TXN_RETENTION_MS`, past every retry it makes.
   */
  readonly pruneTxnsBefore?: Date;
  /**
   * forgets base rows removed before this instant, and deleted files'
   * ownership with them; each partition's difference horizon rises past them,
   * so no difference is ever served across the gap
   */
  readonly pruneRemovedBefore?: Date;
  /**
   * called after each batch commits with the run's totals so far, so a run
   * stopped between batches can still say what it folded
   */
  readonly onBatch?: (totals: CompactionProgress) => void;
}

/** What a compaction has folded so far; each batch it counts has committed. */
export interface CompactionProgress {
  readonly point: number;
  readonly compacted: number;
  readonly batches: number;
  readonly released: number;
  readonly partitions: number;
  readonly lastBatch?: CompactionBatchStats;
}

/** the batch that just committed: how long it held the store's queue, and why */
export interface CompactionBatchStats {
  readonly durationMs: number;
  readonly folded: number;
  readonly rebuilds: number;
  /** rows read but left for the next batch because the budget ran out */
  readonly carried: number;
}

/** What {@link CommitStore.compactHistory} did. */
export interface CompactionReport {
  /** The compaction point after it. */
  readonly point: number;
  /** Commits folded into the base and deleted. */
  readonly compacted: number;
  /** Transactions it committed. */
  readonly batches: number;
  /** Chunks no stored commit or base record names any more. */
  readonly released: number;
  /** Compacted txnIds forgotten; present when `pruneTxnsBefore` was given. */
  readonly prunedTxns?: number;
  /** Distinct partitions the folded commits belonged to. */
  readonly partitions?: number;
}

/**
 * a serve-mode copy's repair: it drops the commits of one partition its serve's
 * lineage does not hold, which only a follower copy may do
 */
export interface ObservedCopyRepair {
  /** one write transaction; the dropped commits, none when already dropped */
  dropObservedFrom(
    namespace: string,
    partition: PartitionKey,
    fromSeq: number,
  ): Promise<readonly Commit[]>;
}

/** a drop the copy can never make: its kept state could not be rebuilt */
export class ObservedDropRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObservedDropRefusedError";
  }
}

/**
 * The commits of every partition of one datastore, all namespaces included.
 *
 * Every append applies the commit through `Partition.append`, so the store
 * keeps exactly the aggregate's rules. A refusal is the domain's
 * `CommitRejectedError` and writes nothing.
 *
 * A process holds one writer per store. Two processes writing one store is a
 * bug, which the writer lease prevents.
 */
export interface CommitStore {
  /**
   * Appends a commit to its namespace's partition. Refuses with
   * `CommitRejectedError`; a retry of a commit that landed returns
   * `duplicate` with the seq it landed at.
   */
  append(commit: Commit): Promise<CommitStoreAppendResult>;

  /**
   * A partition's commits from `fromSeq` on, in seq order, at most `limit`
   * of them, each with its position in the change feed. A partition's
   * positions grow with its seqs. The read model orders the puts of one
   * record key from different partitions by position (swamp-club#3256).
   * Rejects with {@link CommitsCompactedError} when `fromSeq` is at or below
   * the partition's compacted seq.
   */
  readPartition(
    namespace: string,
    partition: PartitionKey,
    fromSeq: number,
    limit: number,
  ): Promise<readonly CommitChange[]>;

  /**
   * {@link readPartition}'s page with only the commits that touch `names`
   * decoded, as catalogNamesOfCommit names them, and every seq the page held;
   * optional, a store without it is read whole
   */
  readPartitionOfNames?(
    namespace: string,
    partition: PartitionKey,
    fromSeq: number,
    limit: number,
    names: ReadonlySet<string>,
  ): Promise<PartitionPageOfNames>;

  /** A partition's head; seq 0 with no fence for a partition never written. */
  head(namespace: string, partition: PartitionKey): Promise<PartitionHead>;

  /**
   * The commits that landed after `cursor`, in the order they landed, at most
   * `limit` of them. Pass 0 to read from the start. Rejects with
   * {@link CommitsCompactedError} when `cursor` is below the compaction
   * point.
   */
  changesSince(cursor: number, limit: number): Promise<readonly CommitChange[]>;

  /** how many commits landed after `cursor`, counting at most `atMost`, without reading them */
  countChangesSince?(cursor: number, atMost: number): Promise<number>;

  /**
   * The subset of `hashes` that some stored commit of `namespace` names as a
   * chunk (`Commit.chunkRefs`), whether or not a later commit replaced or
   * deleted that content: a checkout catching up from the start reads every
   * one. Chunk garbage collection keeps these.
   *
   * After history compaction (swamp-club#3258) a chunk counts while a
   * stored commit or a compacted base record names it, or while it was
   * released (its last reference compacted away) at or after
   * `releasedSince`. Without `releasedSince` every released chunk counts.
   */
  referencedChunks(
    namespace: string,
    hashes: readonly string[],
    releasedSince?: Date,
  ): Promise<Set<string>>;

  /**
   * The partitions of `namespace` whose stored commits or compacted base
   * records name chunk `sha256`, at most `limit` of them, in key order
   * (swamp-club#3915), from just past the partition key `after` when one is
   * given, so a caller pages through them (swamp-club#4260). Serve
   * authorises a chunk read by them. A chunk that compaction released is
   * named by none.
   */
  partitionsReferencing(
    namespace: string,
    sha256: string,
    limit: number,
    after?: string,
  ): Promise<readonly PartitionKey[]>;

  /**
   * The keys of `partition`'s compacted base records whose blob names chunk
   * `sha256`, by the rule `Commit.chunkRefs` applies to a put (its parts, or
   * its own digest when it has none), in key order (swamp-club#4260).
   */
  baseRecordKeysNaming(
    namespace: string,
    partition: PartitionKey,
    sha256: string,
  ): Promise<readonly string[]>;

  /**
   * The history a compaction may fold under `retention`, the newest commits
   * and recent ones kept (swamp-club#3258).
   */
  compactionStatus(
    retention: CompactionRetention,
  ): Promise<CompactionCandidate>;

  /**
   * Folds every commit with a cursor at or below `through` into the
   * compacted base and deletes it, in batches of one transaction each, and
   * moves the compaction point to the last cursor folded. Runs between
   * appends. A crash leaves each batch whole or absent.
   */
  compactHistory(
    through: number,
    options?: CompactHistoryOptions,
  ): Promise<CompactionReport>;

  /**
   * The compaction point: the last change-feed position folded into the
   * compacted base; 0 before any compaction. One cheap read
   * (swamp-club#3617).
   */
  compactionPoint(): Promise<number>;

  /**
   * The compacted base, a page at a time, in a fixed order. Pass the
   * previous page's `next`, undefined to start.
   */
  readCompactedBase(
    after: string | undefined,
    limit: number,
  ): Promise<CompactedBasePage>;

  /**
   * The compacted base of `names` in one partition, with the partition's
   * compacted seq, in one read: a name's history is this plus the partition's
   * commits from the compacted seq on.
   */
  readPartitionBase(
    namespace: string,
    partition: PartitionKey,
    names: readonly string[],
  ): Promise<PartitionBase>;

  /**
   * Which put the compacted base shows `key` at, undefined when it holds no
   * row for it; optional, a store without it never answers
   */
  baseFileOwnership?(
    namespace: string,
    key: string,
  ): Promise<FileOwnership | undefined>;

  /** One record of a partition's compacted base, undefined when it holds none. */
  readBaseRecord(
    namespace: string,
    partition: PartitionKey,
    key: string,
  ): Promise<BaseRecord | undefined>;

  /**
   * Waits for appends already started, then closes the store. Every other
   * call after it rejects; closing again does nothing.
   */
  close(): Promise<void>;
}
