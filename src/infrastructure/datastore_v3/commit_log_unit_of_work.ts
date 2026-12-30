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
 * each partition commits on its own, workflow-run partitions last, so a run
 * record never names unlanded data; no atomicity across partitions: earlier
 * ones stay committed, later ones are not tried
 */

import { withSpan } from "../tracing/tracer.ts";
import { dataNameOfKey } from "../../domain/datastore_v3/recovery_scope.ts";
import {
  intentKindsOfOps,
  noteCommandLanded,
  noteCommandMayHaveLanded,
} from "./command_landed.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type {
  StagedChange,
  UnitOfWork,
} from "../../domain/datastore/unit_of_work.ts";
import type { Namespace } from "../../domain/data/namespace.ts";
import type { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import type {
  ChunkBatch,
  ChunkStore,
} from "../../domain/datastore_v3/chunk_store.ts";
import {
  Commit,
  type CommitWriter,
  MAX_COMMIT_OPS,
} from "../../domain/datastore_v3/commit.ts";
import {
  type CommitLogUnitOfWork,
  CommitUnreachableError,
  type ContentSource,
  type DirectAppendOptions,
  type DirectAppendOutcome,
  MayLandLaterError,
  type PartitionRefusal,
  type PartitionSettlement,
  PartitionsRefusedError,
  type PendingPut,
  RunPartlyCommittedError,
  type TypedChange,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import type {
  CommitStore,
  CommitStoreAppendResult,
} from "../../domain/datastore_v3/commit_store.ts";
import {
  createIntent,
  type Intent,
  intentPartition,
} from "../../domain/datastore_v3/intent.ts";
import {
  isOp,
  MAX_INLINE_BYTES,
  type Op,
  type PutOp,
  putOp,
  tombstoneOp,
} from "../../domain/datastore_v3/op.ts";
import {
  type HeadIdentity,
  OUTBOX_RETRY_BOUND_DAYS,
  OUTBOX_RETRY_BOUND_MS,
  type OutboxKey,
  type OutboxPreparation,
  type OutboxRefusal,
  sweepMayOverlap,
  type SweepState,
} from "../../domain/datastore_v3/commit_outbox.ts";
import type { ConfigEditBases } from "../../domain/datastore_v3/config_edit_bases.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  typedStagers,
  unitAdmissions,
  unitOfWorkBinding,
  unitWrites,
  versionFloors,
  type VersionFloorSource,
} from "../persistence/unit_of_work_binding.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { inUserConfigEdit } from "./config_edit_scope.ts";
import type { RecordLastChange } from "./record_last_change.ts";
import { UserError } from "../../domain/errors.ts";
import { isAccessDenied, isNetworkFailure } from "./network_failure.ts";
import type { DefinitionNames } from "./definition_name_claim.ts";
import { isNameRefusal } from "../../domain/definitions/definition_name_taken.ts";
import {
  definitionNameLockKey,
  type HeldPartitionLocks,
  partitionLockKey,
  partitionLocksOf,
  runIdLockKeysOf,
} from "./partition_locks.ts";

const logger = getSwampLogger(["datastore", "v3"]);

/**
 * a bare CommitStore appends directly; a v3 datastore's sink also carries the
 * outbox
 */
export type CommitSink = Pick<CommitStore, "append" | "head"> & {
  readonly dataHighWater?: (
    namespace: string,
    partition: PartitionKey,
    name: string,
  ) => Promise<number>;
  /**
   * the name's committed live versions; a sink giving them never commits a save
   * whose latest is below one. A bare store does not: a migration carries v2's
   * latest as it stands
   */
  readonly liveVersions?: (
    namespace: string,
    partition: PartitionKey,
    name: string,
  ) => Promise<readonly number[]>;
  readonly outbox?: SinkOutbox;
  /**
   * 2 when absent; serve's sink catches up and retries a stale seq, which other
   * writers can move more than once
   */
  readonly seqGapAttempts?: number;
  /**
   * a commit queued offline is prepared already marked offline, so a process
   * that dies before the queue's mark still leaves an entry no drop rule takes
   */
  readonly queuesOffline?: (partition: PartitionKey) => Promise<boolean>;
  /** false when the serve behind this sink cannot take a step start */
  readonly takesStepStarts?: () => boolean;
  /**
   * the next `slots` appends, one per slot, travel together, in slot order,
   * once each has arrived or been skipped; undefined when they cannot, and
   * each is appended alone. `release` names a lease to end with them
   */
  readonly beginBatch?: (
    slots: number,
    options?: { readonly release?: string },
  ) => Promise<SinkBatch | undefined>;
  /** the most appends one batch takes */
  readonly batchLimit?: number;
};

interface FlushOptions {
  /** a lease to end with the flush's last commits, once they all land */
  readonly release?: string;
}

interface BatchSlot {
  readonly batch: SinkBatch;
  readonly slot: number;
}

export interface SinkBatch {
  append(slot: number, commit: Commit): Promise<CommitStoreAppendResult>;
  /** a slot whose group appends nothing, so the batch need not wait for it */
  skip(slot: number): Promise<void>;
}

/**
 * an earlier commit of its batch did not land, so this one was never sent; its
 * group stays pending for the flush to decide on
 */
export class CommitNotTriedError extends Error {
  constructor(readonly partition: string) {
    super(
      `The commit to partition ${partition} was not sent: an earlier commit ` +
        `of its batch did not land`,
    );
    this.name = "CommitNotTriedError";
  }
}

/**
 * covers versions staged but not committed yet, which the commit store cannot
 * see (same unit, sibling unit, deferred write); one number per name, so never
 * evicted
 */
const claimedVersions = new WeakMap<CommitSink, Map<string, number>>();

/** per sink, the version directories each unit tree not yet ended allocated */
const allocatedVersions = new WeakMap<CommitSink, Map<string, Set<string>>>();

function allocationsOf(sink: CommitSink): Map<string, Set<string>> {
  let byJournal = allocatedVersions.get(sink);
  if (byJournal === undefined) {
    byJournal = new Map();
    allocatedVersions.set(sink, byJournal);
  }
  return byJournal;
}

/**
 * A unit's version-floor source: the floor is the greater of the name's
 * committed high-water mark and the greatest version this process gave it.
 */
function floorSourceFor(
  sink: CommitSink,
  namespace: string,
): Omit<VersionFloorSource, "allocated"> {
  let claimed = claimedVersions.get(sink);
  if (claimed === undefined) {
    claimed = new Map();
    claimedVersions.set(sink, claimed);
  }
  const marks = claimed;
  const keyOf = (partition: string, name: string) =>
    JSON.stringify([namespace, partition, name]);
  return {
    async floor(partition, name) {
      const committed = sink.dataHighWater === undefined
        ? 0
        : await sink.dataHighWater(
          namespace,
          PartitionKey.parse(partition),
          name,
        );
      return Math.max(committed, marks.get(keyOf(partition, name)) ?? 0);
    },
    claim(partition, name, version) {
      const key = keyOf(partition, name);
      marks.set(key, Math.max(marks.get(key) ?? 0, version));
    },
  };
}

export interface SinkOutbox {
  headIdentity(
    namespace: string,
    partition: PartitionKey,
  ): Promise<HeadIdentity>;
  /**
   * Records a commit about to be appended. Refuses when this process no
   * longer holds the writer lease.
   */
  prepare(preparation: OutboxPreparation): Promise<void>;
  /** Removes the entries of commits that landed; need not be fsynced. */
  settle(keys: readonly OutboxKey[]): Promise<void>;
  /** Removes entries the unit gave up; fsynced, since the failure was reported. */
  discard(
    keys: readonly OutboxKey[],
    refusal?: OutboxRefusal,
  ): Promise<void>;
  /**
   * marks entries the unit gave up, fsynced, before they are discarded:
   * recovery never lands a marked entry
   */
  abandon?(keys: readonly OutboxKey[]): Promise<void>;
  /**
   * marks entries queued while serve was unreachable, fsynced: they are kept
   * until a later command lands them
   */
  queue?(keys: readonly OutboxKey[]): Promise<void>;
  /**
   * The seq a txnId landed at, if it did: read after an append fails, since
   * a writer that took over may have landed the prepared commit.
   */
  landedSeq?(
    namespace: string,
    partition: PartitionKey,
    txnId: string,
  ): Promise<number | undefined>;
  sweepState(): Promise<SweepState>;
  /**
   * names chunks stored before the entry is prepared, so a sweep in another
   * process keeps them; removed once the landing ends either way
   */
  stageChunks?(
    stager: string,
    namespace: string,
    hashes: readonly string[],
  ): Promise<void>;
  unstageChunks?(stager: string): Promise<void>;
  /**
   * Resolves once the chunk sweep batch this process is running, if any,
   * has deleted its chunks and re-checked their references.
   */
  sweepBatch?(): Promise<void>;
}

export interface CommitLogUnitOptions {
  readonly sink: CommitSink;
  /** a root's: the lease its final commits end, once they all land */
  readonly endRelease?: () => Promise<string | undefined>;
  readonly chunkStore: ChunkStore;
  readonly namespace: Namespace;
  readonly writer: CommitWriter;
  /** The writer's fence (its writer lease's or leader lease's), if any. */
  readonly fence?: number;
  /**
   * the lease is taken only around each commit: the landing runs inside it, and
   * the fence is read there rather than when the unit opened
   */
  readonly commitSection?: <T>(land: () => Promise<T>) => Promise<T>;
  readonly fenceNow?: () => number | undefined;
  /** absent only where no unit creates an auto-definition */
  readonly definitionNames?: DefinitionNames;
  /** why no data may be recorded under a behavior, by its id */
  readonly dataRefusal?: (modelId: string) => Error | undefined;
  /**
   * a forwarded section's keys: its append runs under them rather than queueing
   * behind itself on a lock it holds
   */
  readonly held?: HeldPartitionLocks;
  /**
   * Bounds content uploads for the whole operation the unit serves, every
   * checkpoint and the final commit included; an abort rejects the commit
   * in progress.
   */
  readonly signal: AbortSignal;
  readonly clock?: () => Date;
  /** each group a flush committed, or queued while serve is unreachable */
  readonly onGroupLanded?: (
    partition: PartitionKey,
    changes: readonly TypedChange[],
  ) => void;
  /**
   * The unit that was ambient when this one opened. The new unit is its
   * child when it is an open commit-log unit for the same hook, or the
   * child of its nearest open ancestor when it has ended; otherwise a root.
   */
  readonly parent?: UnitOfWork;
  /**
   * false for a key the configured directories leave out or exclude patterns
   * match, which stays in the checkout and is never committed; every key
   * belongs when absent
   */
  readonly admits?: (key: string) => boolean;
  /**
   * told when the unit opens and ends, and when it drops work a repository may
   * already have written to the checkout
   */
  readonly tracker?: UnitTracker;
  /**
   * inside a user's edit, an edited definition expects its base rather than the
   * version the repository read when it saved; told each record this unit
   * commits
   */
  readonly configEditBases?: ConfigEditBases;
  /** for a refused expectation's message; the refusal names neither when absent */
  readonly lastChangeOf?: (
    partition: PartitionKey,
    key: string,
  ) => Promise<RecordLastChange>;
  /**
   * whether another writer's tombstone is the key's last change since
   * `sinceMs`: a staged version whose content file is gone is then dropped
   * rather than retried
   */
  readonly tombstonedSince?: (
    partition: PartitionKey,
    key: string,
    sinceMs: number,
  ) => Promise<boolean>;
  /**
   * which of the data versions in `versionDirs` were removed since `sinceMs`
   * with no sign of being recorded: a commit refused for one leaves those out
   */
  readonly removedUnrecordedSince?: (
    partition: PartitionKey,
    versionDirs: readonly string[],
    sinceMs: number,
  ) => Promise<ReadonlySet<string>>;
  /**
   * undefined when never measured; when given, each commit records when it ran
   * and the offset, so a commit queued offline is judged on reconnect by when
   * it ran
   */
  readonly clockOffsetMs?: () => number | undefined;
}

export type DataNameOfKey = NonNullable<ReturnType<typeof dataNameOfKey>>;

export interface UnitTracker {
  opened(journalId: string): void;
  ended(journalId: string): void;
  /** before a write into the checkout, under the root's journal id */
  writing?(journalId: string, change: StagedChange): void;
  /** the record keys of changes staged, which every write before covers */
  staging?(journalId: string, keys: readonly string[]): void;
  /** the metadata keys of data versions whose files are whole */
  finished?(journalId: string, keys: readonly string[]): void;
  /**
   * before a commit is handed to the sink, landed or not: the checkout's files
   * already hold its changes
   */
  sending?(txnId: string): void;
  /** the sink never tried it */
  notSent?(txnId: string): void;
  /**
   * a root that ended with every commit it sent landed and none dropped or
   * queued: what it touched may be released once its commits are confirmed
   */
  settled?(journalId: string, names: readonly DataNameOfKey[]): void;
  /**
   * openedAt is its root's open time in epoch ms: nothing it wrote is older;
   * sentTxnIds are the commits handed to its sink, landed or not, which the
   * checkout's later dropped writes may overlay
   */
  dropped(
    openedAt: number,
    versionDirs: readonly string[],
    sentTxnIds: readonly string[],
    lost?: LostWrites,
  ): void;
  holdsDropped?(journalId: string, partition: PartitionKey): boolean;
}

/** what a drop leaves in the checkout that no commit names */
export interface LostWrites {
  readonly journalId: string;
  /** by partition, as the unit staged them */
  readonly keys: ReadonlyMap<string, readonly string[]>;
  /** version directories the ended unit created, landed ones included */
  readonly versionDirs: readonly string[];
  /** its root ended, so nothing it journaled is still being written */
  readonly rootEnded: boolean;
}

function savedVersionKey(change: TypedChange): string[] {
  if (!("put" in change) || change.put.intent.kind !== "data.save") return [];
  const key = change.put.key.toString();
  return key.endsWith("/metadata.yaml") ? [key] : [];
}

export class WriteAfterRefusalError extends UserError {
  constructor() {
    super(
      "The datastore refused an earlier write of this data by the same run, " +
        "so this write, which may build on it, was refused too. Run it again",
      "datastore_write_after_refusal",
    );
    this.name = "WriteAfterRefusalError";
  }
}

export class PathOnlyChangeRefusedError extends Error {
  constructor(readonly change: StagedChange) {
    const target = change.kind === "bulk" ? change.reason : change.path;
    super(
      `A datastore ${change.kind} of ${target} was staged without its intent ` +
        "and content; a v3 datastore commits only typed changes, so it was " +
        "refused",
    );
    this.name = "PathOnlyChangeRefusedError";
  }
}

function* intentsOf(group: Group): Iterable<Intent> {
  for (const change of group.changes) {
    if ("put" in change) yield change.put.intent;
    else if (change.op.kind === "put" || change.op.kind === "tombstone") {
      yield change.op.intent;
    }
  }
}

interface Group {
  readonly partition: PartitionKey;
  /** Fixed when the group forms, so a retry of its commit lands once. */
  readonly txnId: string;
  readonly formedAt: number;
  readonly changes: readonly TypedChange[];
  /**
   * The flush that formed it. A partition's changes split into several
   * groups when they pass MAX_COMMIT_OPS; the splits formed together share
   * this, so a refusal of one drops the splits after it.
   */
  readonly formation: number;
  /**
   * the head its client built on; the commit is refused rather than rebuilt
   * when the head has moved
   */
  readonly expectedSeq?: number;
  readonly principal?: string;
}

interface RunWaiter {
  readonly runId: string;
  readonly fn: () => void;
}

interface CommitLogState {
  readonly hook: MarkDirtyHook;
  /** the root's outbox unit id, which a child's writes are recorded under */
  readonly journalId: string;
  /** a root never settles once it or a child dropped work */
  noteDropped(): void;
  buildsOnRefused(changes: readonly TypedChange[]): boolean;
  isOpen(): boolean;
  readonly parent: UnitOfWork | undefined;
  readonly openedAt: number;
  adopt(
    batches: readonly (readonly TypedChange[])[],
    versionDirs?: readonly string[],
    runWaiters?: readonly RunWaiter[],
  ): void;
  /**
   * hands what the unit has staged to its nearest open ancestor and stays open;
   * a no-op on an ended unit
   */
  promote(): void;
  skipSuperseded(change: TypedChange): void;
}

const states = new WeakMap<UnitOfWork, CommitLogState>();

export function commitLogParentFor(
  markDirty: MarkDirtyHook,
  candidate: UnitOfWork | undefined,
): UnitOfWork | undefined {
  if (candidate === undefined) return undefined;
  const state = states.get(candidate);
  if (state === undefined || state.hook !== markDirty) return undefined;
  return state.isOpen() ? candidate : nearestOpenAncestor(state.parent);
}

/** the open root a checkpoint from `candidate` commits, as checkpointFrom does */
export function commitLogRootFor(
  markDirty: MarkDirtyHook,
  candidate: UnitOfWork | undefined,
): UnitOfWork | undefined {
  let unit = commitLogParentFor(markDirty, candidate);
  while (unit !== undefined) {
    const state = states.get(unit);
    if (state === undefined) return undefined;
    if (state.parent === undefined) return unit;
    unit = nearestOpenAncestor(state.parent);
  }
  return undefined;
}

function nearestOpenAncestor(
  parent: UnitOfWork | undefined,
): UnitOfWork | undefined {
  let unit = parent;
  while (unit !== undefined) {
    const state = states.get(unit);
    if (state === undefined) return undefined;
    if (state.isOpen()) return unit;
    unit = state.parent;
  }
  return undefined;
}

/**
 * handed-over changes belong to the root; a later abandon discards only later
 * staging; a later put or tombstone supersedes an unread handed-over stream
 * put, which is skipped, not read from a changed file
 */
export async function checkpointFrom(
  unit: UnitOfWork,
  checkpointOptions?: FlushOptions,
): Promise<boolean> {
  let current: UnitOfWork | undefined = unit;
  while (current !== undefined) {
    const state = states.get(current);
    if (state === undefined) return false;
    if (state.parent === undefined) {
      if (!state.isOpen()) return false;
      await (current as CommitLogUnitOfWork).checkpoint(checkpointOptions);
      return true;
    }
    // Every ancestor ended, the root included: nothing can commit now.
    if (nearestOpenAncestor(state.parent) === undefined) return false;
    state.promote();
    current = nearestOpenAncestor(state.parent);
  }
  return false;
}

/**
 * appends to the root of the unit's open chain; undefined when no ancestor is
 * open, so nothing can commit
 */
export async function appendNowFrom(
  unit: UnitOfWork,
  changes: readonly TypedChange[],
  appendOptions?: DirectAppendOptions,
): Promise<DirectAppendOutcome | undefined> {
  let current: UnitOfWork | undefined = unit;
  while (current !== undefined) {
    const state = states.get(current);
    if (state === undefined) return undefined;
    if (state.parent === undefined) {
      if (!state.isOpen()) return undefined;
      return await (current as CommitLogUnitOfWork).appendNow(
        changes,
        appendOptions,
      );
    }
    // what a child staged belongs to the root it commits with, as a
    // checkpoint promotes it
    if (appendOptions?.withStaged === true) {
      if (nearestOpenAncestor(state.parent) === undefined) return undefined;
      state.promote();
    }
    current = nearestOpenAncestor(state.parent);
  }
  return undefined;
}

export function createCommitLogUnitOfWork(
  markDirty: MarkDirtyHook,
  options: CommitLogUnitOptions,
): CommitLogUnitOfWork {
  const parent = commitLogParentFor(markDirty, options.parent);
  const clock = options.clock ?? (() => new Date());
  const openedAt = parent === undefined
    ? clock().getTime()
    : states.get(parent)!.openedAt;
  /**
   * whether a repository wrote into this unit (a write signal or any recorded
   * change, a committed child's included); only such a unit's dropped work can
   * be in the checkout
   */
  let touched = false;
  let versionDirs: string[] = [];
  let droppedAny = false;
  let queuedAny = false;
  let runWaiters: RunWaiter[] = [];
  /** whether the last change of each run's record committed or was dropped */
  const runCommitted = new Map<string, boolean>();
  /**
   * a refusal that drops only some partitions names them: the commits the unit
   * sent to the others still hold work it goes on to commit
   */
  const dropWork = (
    lost: readonly TypedChange[],
    partitions?: readonly PartitionKey[],
  ): void => {
    for (const { partition: { identity } } of lost) {
      if (identity.kind === "run") runCommitted.set(identity.runId, false);
    }
    if (!touched) return;
    state.noteDropped();
    const named = partitions?.map((partition) => partition.toString());
    const sentTxnIds = [...outbox.sent]
      .filter(([, partition]) => named?.includes(partition) ?? true)
      .map(([txnId]) => txnId);
    try {
      options.tracker?.dropped(openedAt, versionDirs, sentTxnIds, {
        journalId,
        keys: keysByPartition(lost),
        // while the unit is open, some may be another step's to commit
        versionDirs: ended === undefined ? [] : versionDirs,
        rootEnded: parent === undefined && ended !== undefined,
      });
    } catch (error) {
      logger
        .warn`Recording the work a v3 unit of work dropped failed: ${error}`;
    }
  };
  const all: TypedChange[] = [];
  /**
   * Batches not yet formed into groups, in staging order. A batch is the
   * changes one `stageOps` call recorded; groups split only between them.
   */
  let staged: TypedChange[][] = [];
  let pending: Group[] = [];
  /** so a failed end can say what was committed */
  const landed: PartitionKey[] = [];
  const landedKeys = new Set<string>();
  const inFlight = new Set<Group>();
  const stored = new WeakMap<PendingPut, PutOp>();
  /**
   * superseded stream puts that stay in their group (unstored ones in the group
   * being appended, and stored ones): skipped when reached, or when a retry
   * finds chunks missing, instead of reading the source again
   */
  const supersededInFlight = new WeakSet<PendingPut>();
  const removed: RemovedElsewhere = { since: openedAt, puts: new WeakSet() };
  const streamPuts = new Map<
    string,
    { readonly batch: TypedChange[]; readonly change: TypedChange }
  >();
  let formations = 0;
  let ended: "committed" | "abandoned" | undefined;
  /**
   * non-run partitions refused since the last acknowledgement: while any is,
   * run partitions stay pending
   */
  let refusals: PartitionRefusal[] = [];
  let refusalCount = 0;
  const lastRefusedAt = new Map<string, number>();
  /**
   * data names refused by partition: the checkout still shows the refused write
   * as latest, so another is refused too until a restore puts it back
   */
  const refusedNames = new Map<string, Set<string>>();
  let flushing: Promise<void> = Promise.resolve();
  /**
   * a refusal whose entries could be neither discarded nor marked abandoned:
   * the unit's end says its changes may still land
   */
  let unconfirmed:
    | {
      readonly cause: unknown;
      readonly reason: unknown;
      readonly groups: readonly Group[];
    }
    | undefined;
  const outbox: UnitOutbox = {
    unitId: crypto.randomUUID(),
    prepared: new Map(),
    sent: new Map(),
  };
  const journalId = parent === undefined
    ? outbox.unitId
    : states.get(parent)!.journalId;

  /**
   * a later put or tombstone of the same key leaves the same record, and the
   * file behind the stream may be gone by commit (prune, delete, in-place
   * append); covers unflushed batches and pending groups not in flight
   */
  const elideSupersededBy = (change: TypedChange): void => {
    const slot = supersedingSlot(change);
    if (slot === undefined) return;
    const earlier = streamPuts.get(slot);
    if (earlier !== undefined) {
      earlier.batch.splice(earlier.batch.indexOf(earlier.change), 1);
      streamPuts.delete(slot);
    }
    pending = pending.flatMap((group) => {
      if (inFlight.has(group)) {
        for (const other of group.changes) {
          if ("put" in other && streamPutSlot(other) === slot) {
            supersededInFlight.add(other.put);
          }
        }
        return [group];
      }
      const changes = group.changes.filter((other) => {
        if (!("put" in other) || streamPutSlot(other) !== slot) return true;
        if (!stored.has(other.put)) return false;
        // A stored put's op is kept; a retry that finds its chunks missing
        // skips it rather than read a source that may be gone.
        supersededInFlight.add(other.put);
        return true;
      });
      if (changes.length === group.changes.length) return [group];
      // A group left empty has nothing to commit; a commit carries an op.
      return changes.length === 0 ? [] : [{ ...group, changes }];
    });
  };

  /**
   * marks queued stream puts to be skipped when their group is appended,
   * without removing them, since change is still a descendant's and may be
   * abandoned; unformed batches are elided by the next flush
   */
  const skipSuperseded = (change: TypedChange): void => {
    const slot = supersedingSlot(change);
    if (slot === undefined) return;
    for (const group of pending) {
      for (const other of group.changes) {
        if ("put" in other && streamPutSlot(other) === slot) {
          supersededInFlight.add(other.put);
        }
      }
    }
  };

  /**
   * Whether this unit has handed batches to an ancestor while open: its
   * later changes may then supersede puts the ancestor is appending.
   */
  let promoted = false;

  const record = (changes: readonly TypedChange[]): void => {
    requireBatchWithinLimit(changes);
    if (changes.length === 0) return;
    touched = true;
    options.tracker?.staging?.(
      journalId,
      changes.flatMap((change) => {
        const key = keyOfChange(change);
        return key === undefined ? [] : [key];
      }),
    );
    const versions = changes.flatMap(savedVersionKey);
    if (versions.length > 0) options.tracker?.finished?.(journalId, versions);
    const batch: TypedChange[] = [];
    staged.push(batch);
    for (const change of changes) {
      if (promoted) {
        for (
          let unit = nearestOpenAncestor(parent);
          unit !== undefined;
          unit = nearestOpenAncestor(states.get(unit)!.parent)
        ) {
          states.get(unit)!.skipSuperseded(change);
        }
      }
      elideSupersededBy(change);
      batch.push(change);
      all.push(change);
      const slot = streamPutSlot(change);
      if (slot !== undefined) streamPuts.set(slot, { batch, change });
    }
  };

  let finished = false;
  let settlers: { keys: ReadonlySet<string>; fn: () => Promise<void> }[] = [];

  const unsettled = (keys: ReadonlySet<string>): boolean =>
    pending.some((group) => keys.has(group.partition.toString())) ||
    staged.some((batch) =>
      batch.some((change) => keys.has(change.partition.toString()))
    );

  const holdsRun = (runId: string): boolean => {
    const ofRun = ({ partition: { identity } }: {
      readonly partition: PartitionKey;
    }) => identity.kind === "run" && identity.runId === runId;
    return pending.some(ofRun) || staged.some((batch) => batch.some(ofRun));
  };

  const runCommitWaiters = (): void => {
    const due = runWaiters.filter(({ runId }) => finished || !holdsRun(runId));
    runWaiters = runWaiters.filter((waiter) => !due.includes(waiter));
    for (const { runId, fn } of due) {
      if (runCommitted.get(runId) !== true) continue;
      try {
        fn();
      } catch (error) {
        logger
          .warn`Acting on the committed record of run ${runId} failed: ${error}`;
      }
    }
  };

  const runSettlers = async (): Promise<void> => {
    runCommitWaiters();
    const due = settlers.filter(({ keys }) => finished || !unsettled(keys));
    settlers = settlers.filter((settler) => !due.includes(settler));
    for (const { fn } of due) {
      try {
        await fn();
      } catch (error) {
        logger
          .warn`Releasing what was kept until a commit settled failed: ${error}`;
      }
    }
  };

  const noteRefusedNames = (groups: readonly Group[]): void => {
    for (const { partition, changes } of groups) {
      for (const { name } of namesOf(changes)) {
        const key = partition.toString();
        const names = refusedNames.get(key);
        if (names === undefined) refusedNames.set(key, new Set([name]));
        else names.add(name);
      }
    }
  };

  const writesRefusedName = (changes: readonly TypedChange[]): boolean =>
    changes.some((change) => {
      const names = refusedNames.get(change.partition.toString());
      return names !== undefined &&
        namesOf([change]).some(({ name }) => names.has(name));
    });

  const buildsOnRefused = (changes: readonly TypedChange[]): boolean => {
    if (refusedNames.size === 0) return false;
    for (const { partition } of changes) {
      const key = partition.toString();
      if (
        refusedNames.has(key) &&
        options.tracker?.holdsDropped?.(journalId, partition) !== true
      ) {
        refusedNames.delete(key);
      }
    }
    return writesRefusedName(changes);
  };

  const flush = (flushOptions: FlushOptions = {}): Promise<void> => {
    const run = flushing.then(async () => {
      pending = [
        ...pending,
        ...formGroups(staged, ++formations, clock().getTime()),
      ];
      staged = [];
      streamPuts.clear();
      // Run partitions last (decision 7); a stable sort keeps the rest in
      // the order they were formed, so a partition's splits stay in order.
      pending.sort((a, b) => runRank(a) - runRank(b));
      const refusedNow: PartitionRefusal[] = [];
      // A run record may name data a refused partition did not record, so
      // run groups wait while a refusal is unacknowledged. They sort last,
      // so the first group not held is the next to append; it is read from
      // `pending` each time, which staging may change between appends.
      const held = (group: Group) =>
        runRank(group) === 1 && refusals.length > 0;
      while (true) {
        // a prefix of distinct partitions, stopping at a held group, so they
        // land as they would one by one
        const round: Group[] = [];
        const inRound = new Set<string>();
        // a sink that cannot batch appends one group a pass, so scanning
        // further would make a flush of G partitions cost G cubed
        const limit = options.sink.beginBatch === undefined
          ? 1
          : options.sink.batchLimit ?? Number.POSITIVE_INFINITY;
        for (const group of pending) {
          const key = group.partition.toString();
          if (round.length >= limit || held(group) || inRound.has(key)) {
            break;
          }
          round.push(group);
          inRound.add(key);
        }
        if (round.length === 0) break;
        const final = round.length === pending.length;
        const batch = round.length > 1 ||
            (final && flushOptions.release !== undefined)
          ? await options.sink.beginBatch?.(
            round.length,
            final && flushOptions.release !== undefined
              ? { release: flushOptions.release }
              : undefined,
          )
          : undefined;
        if (batch === undefined) round.splice(1);
        for (const group of round) inFlight.add(group);
        let settled: PromiseSettledResult<boolean>[];
        try {
          settled = await Promise.allSettled(
            round.map((group, slot) =>
              appendGroup(
                group,
                options,
                clock,
                stored,
                supersededInFlight,
                outbox,
                () => {
                  queuedAny = true;
                },
                batch === undefined ? undefined : { batch, slot },
                removed,
              )
            ),
          );
        } finally {
          for (const group of round) inFlight.delete(group);
        }
        // The first failure that is not a refusal stops the flush once the
        // round's outcomes are recorded; a commit after it was not sent.
        let stop: { error: unknown } | undefined;
        for (const [index, group] of round.entries()) {
          const outcome = settled[index];
          if (outcome.status === "fulfilled") {
            pending = pending.filter((other) => other !== group);
            if (outcome.value) continue;
            noteCommitted(group, options);
            options.onGroupLanded?.(group.partition, group.changes);
            if (group.partition.identity.kind === "run") {
              runCommitted.set(group.partition.identity.runId, true);
            }
            noteCommandLanded(group.partition, intentKindsOf(group.changes));
            if (!landedKeys.has(group.partition.toString())) {
              landedKeys.add(group.partition.toString());
              landed.push(group.partition);
            }
            continue;
          }
          const error = outcome.reason;
          // never sent: it stays pending, for this flush to decide on
          if (error instanceof CommitNotTriedError) continue;
          // A seq gap only means another append moved the head first; the
          // group stays pending, is rebuilt at the new head, and the flush
          // stops as for any other failure.
          if (
            !(error instanceof CommitRejectedError) ||
            error.reason === "seq-gap"
          ) {
            stop ??= { error };
            continue;
          }
          // A refused commit can never land as it is: drop it, with the
          // splits of its partition formed with it (they were staged after
          // it), and go on, so the partitions staged after it still commit.
          const refusedGroups = pending.filter((other) =>
            other === group ||
            (other.formation === group.formation &&
              other.partition.equals(group.partition))
          );
          noteRefusedNames(refusedGroups);
          // also what the unit wrote over the refused names, before it was told
          const inRefused = (change: TypedChange) =>
            change.partition.equals(group.partition);
          const dropped = pending.filter((other) =>
            refusedGroups.includes(other) ||
            (other.partition.equals(group.partition) &&
              writesRefusedName(other.changes))
          );
          pending = pending.filter((other) => !dropped.includes(other));
          const built: TypedChange[] = [];
          staged = staged.flatMap((batch) => {
            const lost = batch.filter(inRefused);
            if (!writesRefusedName(lost)) return [batch];
            for (const change of lost) built.push(change);
            // a batch may span behaviors: the others' changes still commit
            const kept = batch.filter((change) => !inRefused(change));
            for (const [slot, put] of streamPuts) {
              if (put.batch !== batch) continue;
              if (inRefused(put.change)) streamPuts.delete(slot);
              else streamPuts.set(slot, { ...put, batch: kept });
            }
            return kept.length === 0 ? [] : [kept];
          });
          // before anything is awaited, so a write staged meanwhile is refused
          dropWork(
            [...dropped.flatMap((other) => other.changes), ...built],
            [group.partition],
          );
          // with the refused entries go the unit's run entries, so a recovery
          // never lands a run record that names what was refused
          const lost = await discardEntries(
            options,
            outbox,
            [...dropped, ...pending.filter((other) => runRank(other) === 1)],
            error,
          );
          if (lost !== undefined && unconfirmed === undefined) {
            unconfirmed = {
              cause: error,
              reason: lost.reason,
              groups: lost.groups,
            };
          }
          const refusal: PartitionRefusal = {
            partition: group.partition,
            reason: error.reason,
            message: error.message,
            ...await refusedRecord(error, group.partition, options),
            versions: dropped.flatMap((other) => recordedVersions(other)),
          };
          refusedNow.push(refusal);
          if (runRank(group) === 0) {
            refusals = [...refusals, refusal];
            lastRefusedAt.set(group.partition.toString(), ++refusalCount);
          }
        }
        if (stop !== undefined) {
          // an earlier refusal is never lost behind it: thrown with this as
          // its cause, the failed group pending for the next flush
          if (refusedNow.length > 0 || refusals.length > 0) {
            throw refusedError(refusedNow, stop.error);
          }
          throw stop.error;
        }
      }
      // Every flush throws until the refusals are acknowledged, so none is
      // ever cleared unseen.
      if (refusedNow.length > 0 || refusals.length > 0) {
        throw refusedError(refusedNow);
      }
    }).finally(runSettlers);
    flushing = run.catch(() => {});
    return run;
  };

  const refusedError = (
    refusedNow: readonly PartitionRefusal[],
    cause?: unknown,
  ): PartitionsRefusedError =>
    new PartitionsRefusedError(
      [
        ...refusals,
        ...refusedNow.filter((refusal) => refusal.partition.kind === "run"),
      ],
      refusals.length === 0
        ? []
        : pending.filter((group) => runRank(group) === 1).map((group) =>
          group.partition
        ),
      cause,
    );

  const state: CommitLogState = {
    hook: markDirty,
    journalId,
    noteDropped() {
      droppedAny = true;
      if (parent !== undefined) states.get(parent)?.noteDropped();
    },
    buildsOnRefused: (changes) =>
      buildsOnRefused(changes) ||
      (parent !== undefined &&
        states.get(parent)?.buildsOnRefused(changes) === true),
    isOpen: () => ended === undefined,
    parent,
    openedAt,
    adopt(batches, dirs = [], waiters = []) {
      for (const batch of batches) record(batch);
      for (const waiter of waiters) runWaiters.push(waiter);
      if (dirs.length > 0) touched = true;
      for (const dir of dirs) versionDirs.push(dir);
    },
    promote() {
      if (ended !== undefined || staged.length === 0) return;
      const target = nearestOpenAncestor(parent);
      if (target === undefined) {
        throw new Error(
          "promote called on a unit of work with no open ancestor; a root " +
            "commits its own changes",
        );
      }
      promoted = true;
      states.get(target)!.adopt(staged, [], runWaiters);
      staged = [];
      runWaiters = [];
      streamPuts.clear();
    },
    skipSuperseded,
  };

  const end = async (as: "committed" | "abandoned"): Promise<void> => {
    if (ended !== undefined) throw new Error(`unit of work already ${ended}`);
    ended = as;
    // told only once the final flush and its discards are done: a recovery of
    // dropped work waits for every open unit
    try {
      await finish(as);
    } finally {
      // a root's end settles every version its tree allocated, landed or not
      if (parent === undefined) allocationsOf(options.sink).delete(journalId);
      options.tracker?.ended(journalId);
      finished = true;
      await runSettlers();
    }
  };

  const throwUnconfirmed = (): void => {
    if (unconfirmed !== undefined) {
      noteMayHaveLanded(unconfirmed.groups);
      throw new MayLandLaterError(unconfirmed.cause, unconfirmed.reason);
    }
  };

  const finish = async (as: "committed" | "abandoned"): Promise<void> => {
    if (as === "abandoned") {
      await flushing;
      const discarded = staged.flat();
      staged = [];
      streamPuts.clear();
      const abandoned = pending;
      pending = [];
      refusals = [];
      dropWork([
        ...discarded,
        ...abandoned.flatMap((group) => group.changes),
      ]);
      const lost = await discardEntries(options, outbox, abandoned);
      if (lost !== undefined) {
        noteMayHaveLanded(lost.groups);
        throw new MayLandLaterError(undefined, lost.reason);
      }
      throwUnconfirmed();
      return;
    }
    if (parent !== undefined) {
      const target = states.get(parent)?.isOpen()
        ? parent
        : nearestOpenAncestor(parent);
      if (target === undefined) {
        dropWork(staged.flat());
        throw new Error(
          "a child unit of work committed after its root ended; its changes " +
            "were not committed",
        );
      }
      if (state.buildsOnRefused(staged.flat())) {
        dropWork(staged.flat());
        throw new WriteAfterRefusalError();
      }
      states.get(target)!.adopt(staged, versionDirs, runWaiters);
      staged = [];
      runWaiters = [];
      versionDirs = [];
      streamPuts.clear();
      return;
    }
    // The partitions with changes the end did not commit: its failed groups
    // and, when it failed before forming them, its staged changes.
    let unlanded: readonly PartitionKey[] = [];
    try {
      const release = await options.endRelease?.();
      await flush(release === undefined ? {} : { release });
    } catch (error) {
      unlanded = [
        ...pending.map((group) => group.partition),
        ...staged.flat().map((change) => change.partition),
      ];
      // the unit ends with these commits failed and the caller is told so, so a
      // later recovery must not land them; when that cannot be recorded the
      // caller is told they may land
      dropWork([
        ...pending.flatMap((group) => group.changes),
        ...staged.flat(),
      ]);
      // a commit that may have reached serve keeps its entry so the next
      // recovery settles or sends it; the caller is told it may land
      const lost = error instanceof MayLandLaterError
        ? unconfirmed
        : await discardEntries(options, outbox, pending) ?? unconfirmed;
      if (lost !== undefined && !(error instanceof MayLandLaterError)) {
        noteMayHaveLanded(lost.groups);
        throw new MayLandLaterError(error, lost.reason);
      }
      // given up, so nothing of it can land: a commit that never reached the
      // storage says so and a retry is safe; a run whose checkpoint landed is
      // left running instead
      const denied = lost === undefined && failedAccessingStorage(error);
      if (lost === undefined && (denied || failedReachingStorage(error))) {
        // A run whose record landed earlier and whose latest save did not
        // is left running; one whose saves all landed is not.
        const runs = landed.flatMap((partition) => {
          const identity = partition.identity;
          return identity.kind === "run" &&
              unlanded.some((other) => other.equals(partition))
            ? [{ workflowId: identity.workflowId, runId: identity.runId }]
            : [];
        });
        if (runs.length > 0) {
          throw new RunPartlyCommittedError(error, runs, { denied });
        }
        throw new CommitUnreachableError(error, {
          denied,
          partly: landed.length > 0,
        });
      }
      throw error;
    }
    throwUnconfirmed();
    if (!droppedAny && !queuedAny) {
      options.tracker?.settled?.(journalId, namesOf(all));
    }
  };

  const uow: CommitLogUnitOfWork = {
    stageOp(change: TypedChange): Promise<void> {
      return uow.stageOps([change]);
    },
    async stageOps(changes: readonly TypedChange[]): Promise<void> {
      const checked: TypedChange[] = [];
      for (const change of changes) {
        const key = keyOfChange(change);
        if (key !== undefined && options.admits?.(key) === false) continue;
        checked.push(rebased(await checkChange(change), options));
      }
      if (checked.length === 0) return;
      // Each refusal below comes after the repository wrote the files.
      const refuse = (error: Error): never => {
        touched = true;
        dropWork(checked);
        throw error;
      };
      if (state.buildsOnRefused(checked)) refuse(new WriteAfterRefusalError());
      try {
        requireBatchWithinLimit(checked);
      } catch (error) {
        refuse(error as Error);
      }
      if (ended === "abandoned") {
        // Abandon discards: a write still landing in an abandoned unit's
        // scope is discarded with it, not rolled into an ancestor.
        refuse(new Error("unit of work already abandoned"));
      }
      if (ended !== undefined) {
        const ancestor = nearestOpenAncestor(parent);
        if (ancestor !== undefined) {
          return await (ancestor as CommitLogUnitOfWork).stageOps(checked);
        }
        refuse(new Error(`unit of work already ${ended}`));
      }
      record(checked);
    },
    stage(change: StagedChange): Promise<void> {
      return Promise.reject(new PathOnlyChangeRefusedError(change));
    },
    async checkpoint(checkpointOptions?: FlushOptions): Promise<void> {
      if (ended !== undefined) {
        throw new Error(`checkpoint called after the unit of work ${ended}`);
      }
      if (parent !== undefined) {
        throw new Error(
          "checkpoint called on a child unit of work; its root commits",
        );
      }
      await flush(checkpointOptions);
    },
    async appendNow(
      changes: readonly TypedChange[],
      appendOptions?: DirectAppendOptions,
    ): Promise<DirectAppendOutcome> {
      if (ended !== undefined) {
        throw new Error(`appendNow called after the unit of work ${ended}`);
      }
      if (parent !== undefined) {
        throw new Error(
          "appendNow called on a child unit of work; its root commits",
        );
      }
      const checked: TypedChange[] = [];
      for (const change of changes) {
        const key = keyOfChange(change);
        if (key !== undefined && options.admits?.(key) === false) continue;
        checked.push(rebased(await checkChange(change), options));
      }
      if (checked.length === 0) return "excluded";
      requireBatchWithinLimit(checked);
      if (state.buildsOnRefused(checked)) {
        dropWork(checked);
        throw new WriteAfterRefusalError();
      }
      // behind a refusal still unacknowledged, run commits are held, so the
      // change goes alone, as without the option
      if (appendOptions?.withStaged === true && refusals.length === 0) {
        // a change the unit already holds is committed as staged, never twice
        const heldKeys = new Set(
          [...staged.flat(), ...pending.flatMap((group) => group.changes)]
            .flatMap((change) => {
              const key = keyOfChange(change);
              return key === undefined ? [] : [`${change.partition}\0${key}`];
            }),
        );
        const fresh = checked.filter((change) => {
          const key = keyOfChange(change);
          return key === undefined ||
            !heldKeys.has(`${change.partition}\0${key}`);
        });
        if (fresh.length > 0) record(fresh);
        await flush();
        return "committed";
      }
      const partition = checked[0].partition;
      for (const change of checked) {
        requireSamePartition(partition, change.partition);
      }
      const group: Group = {
        partition,
        txnId: crypto.randomUUID(),
        formedAt: clock().getTime(),
        changes: checked,
        formation: 0,
      };
      // Its own outbox record: a failure here never discards what the unit has
      // prepared, and an entry left prepared lands once, as a retry would.
      const own: UnitOutbox = {
        unitId: crypto.randomUUID(),
        prepared: new Map(),
        sent: new Map(),
      };
      let queued = false;
      try {
        await appendGroup(
          group,
          options,
          clock,
          new WeakMap(),
          new WeakSet(),
          own,
          () => {
            queued = true;
            queuedAny = true;
          },
        );
      } catch (error) {
        if (
          error instanceof CommitRejectedError ||
          (putsDefinition(group) && isNameRefusal(error))
        ) {
          await discardEntries(options, own, [group], error);
        }
        throw error;
      }
      if (queued) return "queued";
      noteCommandLanded(partition, intentKindsOf(group.changes));
      if (!landedKeys.has(partition.toString())) {
        landedKeys.add(partition.toString());
        landed.push(partition);
      }
      return "committed";
    },
    acknowledgeRefusals(partitions?: readonly PartitionKey[]): void {
      if (parent !== undefined) {
        throw new Error(
          "acknowledgeRefusals called on a child unit of work; its root holds " +
            "the run records",
        );
      }
      if (partitions === undefined) {
        refusals = [];
        return;
      }
      const keys = new Set(partitions.map((partition) => partition.toString()));
      refusals = refusals.filter((refusal) =>
        !keys.has(refusal.partition.toString())
      );
    },
    settlementOf(partitions, whenSettled, since = 0): PartitionSettlement {
      if (parent !== undefined) {
        throw new Error(
          "settlementOf called on a child unit of work; its root commits",
        );
      }
      const keys = new Set(partitions.map((partition) => partition.toString()));
      if (!finished && unsettled(keys)) {
        settlers.push({ keys, fn: whenSettled });
        return "unsettled";
      }
      return refusals.some(({ partition }) => {
          const key = partition.toString();
          return keys.has(key) && lastRefusedAt.get(key)! > since;
        })
        ? "refused"
        : "settled";
    },
    whenRunCommits(runId, fn): void {
      const id = runId.toLowerCase();
      if (holdsRun(id)) {
        runWaiters.push({ runId: id, fn });
        return;
      }
      const ancestor = nearestOpenAncestor(parent);
      if (ancestor !== undefined) {
        (ancestor as CommitLogUnitOfWork).whenRunCommits(id, fn);
        return;
      }
      if (runCommitted.get(id) !== false) fn();
    },
    refusalCount: () => refusalCount,
    keptFor: (partition) =>
      settlers.some(({ keys }) => keys.has(partition.toString())),
    commit: () => end("committed"),
    abandon: () => end("abandoned"),
    staged: () => Object.freeze([]),
    stagedOps: () => Object.freeze([...all]),
  };
  states.set(uow, state);
  unitOfWorkBinding.bind(uow, markDirty);
  unitWrites.register(uow, (change) => {
    touched = true;
    if (change !== undefined) options.tracker?.writing?.(journalId, change);
  });
  options.tracker?.opened(journalId);
  if (options.admits !== undefined) {
    unitAdmissions.register(uow, options.admits);
  }
  const floors = floorSourceFor(options.sink, options.namespace.toString());
  versionFloors.register(uow, {
    floor: floors.floor,
    claim: floors.claim,
    allocated(dir) {
      // A created version directory is a write into the checkout.
      touched = true;
      versionDirs.push(dir);
      const byJournal = allocationsOf(options.sink);
      let dirs = byJournal.get(journalId);
      if (dirs === undefined) {
        dirs = new Set();
        byJournal.set(journalId, dirs);
      }
      dirs.add(`${options.namespace}\0${dir}`);
    },
    allocatedElsewhere(dir) {
      const key = `${options.namespace}\0${dir}`;
      for (const [journal, dirs] of allocationsOf(options.sink)) {
        if (journal !== journalId && dirs.has(key)) return true;
      }
      return false;
    },
  });
  typedStagers.register(
    uow,
    (changes) => uow.stageOps(changes),
    () => state.isOpen() ? uow : nearestOpenAncestor(parent),
  );
  return uow;
}

function namesOf(changes: readonly TypedChange[]): DataNameOfKey[] {
  const names = new Map<string, DataNameOfKey>();
  for (const change of changes) {
    const key = keyOfChange(change);
    const name = key === undefined ? undefined : dataNameOfKey(key);
    if (name !== undefined) {
      names.set(`${name.type}\0${name.modelId}\0${name.name}`, name);
    }
  }
  return [...names.values()];
}

function keysByPartition(
  changes: readonly TypedChange[],
): Map<string, string[]> {
  const keys = new Map<string, string[]>();
  for (const change of changes) {
    const key = keyOfChange(change);
    if (key === undefined || change.partition.kind !== "model") continue;
    const partition = change.partition.toString();
    const held = keys.get(partition);
    if (held === undefined) keys.set(partition, [key]);
    else held.push(key);
  }
  return keys;
}

function keyOfChange(change: TypedChange): string | undefined {
  if ("put" in change) return change.put.key.toString();
  const op = change.op;
  return "key" in op ? op.key.toString() : undefined;
}

/**
 * inside a user's edit, an edit of a managed-config definition another writer
 * replaced in this process expects the version the user started from; other
 * changes are left as staged
 */
function rebased(
  change: TypedChange,
  options: CommitLogUnitOptions,
): TypedChange {
  const bases = options.configEditBases;
  if (
    bases === undefined || change.partition.kind !== "config" ||
    !inUserConfigEdit()
  ) {
    return change;
  }
  const baseOf = (key: RecordKey) =>
    bases.baseOf(
      options.namespace.toString(),
      change.partition.toString(),
      key.toString(),
    );
  if ("put" in change) {
    const put = change.put;
    // Only an edit in place: a create, a move and a rename expect the key
    // absent, which no base can tighten.
    if (
      put.intent.kind !== "definition.edit" || typeof put.expect !== "object"
    ) {
      return change;
    }
    const base = baseOf(put.key);
    // A record the user never saw has no version to start an edit from.
    if (base === undefined || base === "absent") return change;
    return Object.freeze({
      partition: change.partition,
      put: Object.freeze({ ...put, expect: base }),
    });
  }
  const op = change.op;
  // A delete, and the old key of a rename or a move, removes the version
  // the user started from.
  if (op.kind !== "tombstone" || !REBASED_REMOVALS.has(op.intent.kind)) {
    return change;
  }
  const base = baseOf(op.key);
  // A record the user never saw has no version to delete.
  if (base === undefined || base === "absent") return change;
  return Object.freeze({
    partition: change.partition,
    op: tombstoneOp({ intent: op.intent, key: op.key, expect: base }),
  });
}

async function refusedRecord(
  error: CommitRejectedError,
  partition: PartitionKey,
  options: CommitLogUnitOptions,
): Promise<
  Pick<PartitionRefusal, "key" | "changedBy" | "changedAt">
> {
  if (error.reason !== "expect-failed" || error.key === undefined) return {};
  const key = error.key.toString();
  const reported = error as { changedBy?: unknown; changedAt?: unknown };
  let last: RecordLastChange = {
    ...(typeof reported.changedBy === "string"
      ? { changedBy: reported.changedBy }
      : {}),
    ...(typeof reported.changedAt === "string"
      ? { changedAt: reported.changedAt }
      : {}),
  };
  if (last.changedBy === undefined && options.lastChangeOf !== undefined) {
    try {
      last = await options.lastChangeOf(partition, key);
    } catch (lookupError) {
      logger
        .warn`Looking up who last changed ${key} for a refused commit failed: ${lookupError}`;
    }
  }
  return {
    key,
    ...(last.changedBy === undefined ? {} : { changedBy: last.changedBy }),
    ...(last.changedAt === undefined ? {} : { changedAt: last.changedAt }),
  };
}

/**
 * tombstone intents of a user's edit that expect its base; a key with no base,
 * as a legacy key has none, keeps its expectation
 */
const REBASED_REMOVALS: ReadonlySet<string> = new Set([
  "definition.delete",
  "definition.rename-from",
  "definition.edit",
  "definition.create",
]);

function intentKindsOf(
  changes: readonly TypedChange[],
): (string | undefined)[] {
  return changes.flatMap((change) =>
    "put" in change ? [change.put.intent.kind] : intentKindsOfOps([change.op])
  );
}

function noteMayHaveLanded(groups: readonly Group[]): void {
  for (const group of groups) {
    noteCommandMayHaveLanded(group.partition, intentKindsOf(group.changes));
  }
}

/**
 * a system rewrite (type upgrade, migration) leaves the base, which the user
 * never saw past
 */
function noteCommitted(group: Group, options: CommitLogUnitOptions): void {
  const bases = options.configEditBases;
  if (
    bases === undefined || group.partition.kind !== "config" ||
    !inUserConfigEdit()
  ) {
    return;
  }
  for (const change of group.changes) {
    const key = keyOfChange(change);
    if (key === undefined) continue;
    bases.committed(
      options.namespace.toString(),
      group.partition.toString(),
      key,
    );
  }
}

/**
 * Checks a typed change where it is staged, so a bad one fails at the call
 * that made it rather than at commit.
 */
async function checkChange(change: TypedChange): Promise<TypedChange> {
  if (!(change.partition instanceof PartitionKey)) {
    throw new TypeError("A typed change's partition must be a PartitionKey");
  }
  if ("op" in change) {
    const op = change.op;
    if (!isOp(op)) {
      throw new TypeError(
        "A typed change's op must be built by the op factories",
      );
    }
    if (op.kind === "lease") {
      throw new Error(
        "A lease op is written by the lease machinery, never staged into a " +
          "unit of work",
      );
    }
    if (op.kind === "put" || op.kind === "tombstone") {
      requireSamePartition(intentPartition(op.intent), change.partition);
    }
    if (op.kind === "data-version" && change.partition.kind !== "model") {
      throw new Error(
        `A data-version op belongs in a model partition, not ${change.partition}`,
      );
    }
    return Object.freeze({ partition: change.partition, op });
  }
  const put = change.put;
  const intent = createIntent(put.intent);
  requireSamePartition(intentPartition(intent), change.partition);
  if (!(put.key instanceof RecordKey)) {
    throw new TypeError("A pending put's key must be a RecordKey");
  }
  if (
    !(put.content instanceof Uint8Array) && typeof put.content !== "function"
  ) {
    throw new TypeError(
      "A pending put's content must be bytes or a function returning a stream",
    );
  }
  // Builds the put once with empty content, so a bad key, expect or access
  // fails here rather than blocking the partitions after it at commit.
  await putOp({
    intent,
    key: put.key,
    inline: "",
    ...(put.expect === undefined ? {} : { expect: put.expect }),
    ...(put.access === undefined ? {} : { access: put.access }),
  });
  const frozen: PendingPut = Object.freeze({
    ...put,
    intent,
    // A copy, so a caller reusing its buffer cannot change what commits.
    content: put.content instanceof Uint8Array
      ? new Uint8Array(put.content)
      : put.content,
  });
  return Object.freeze({ partition: change.partition, put: frozen });
}

function requireSamePartition(target: PartitionKey, partition: PartitionKey) {
  if (!target.equals(partition)) {
    throw new Error(
      `A change for partition ${target} was staged for partition ${partition}`,
    );
  }
}

/**
 * a batch never splits, so more than MAX_COMMIT_OPS changes for one partition
 * could never commit
 */
function requireBatchWithinLimit(changes: readonly TypedChange[]): void {
  const counts = new Map<string, number>();
  for (const change of changes) {
    const key = change.partition.toString();
    const count = (counts.get(key) ?? 0) + 1;
    if (count > MAX_COMMIT_OPS) {
      throw new Error(
        `One batch stages more than ${MAX_COMMIT_OPS} changes for partition ` +
          `${key}; a batch commits whole, so stage it as smaller batches`,
      );
    }
    counts.set(key, count);
  }
}

function formGroups(
  batches: readonly (readonly TypedChange[])[],
  formation: number,
  formedAt: number,
): Group[] {
  type Forming = { partition: PartitionKey; changes: TypedChange[] };
  const groups: Forming[] = [];
  const open = new Map<string, Forming>();
  for (const batch of batches) {
    const byPartition = new Map<string, Forming>();
    for (const change of batch) {
      const key = change.partition.toString();
      let part = byPartition.get(key);
      if (part === undefined) {
        part = { partition: change.partition, changes: [] };
        byPartition.set(key, part);
      }
      part.changes.push(change);
    }
    for (const [key, part] of byPartition) {
      let group = open.get(key);
      if (
        group === undefined ||
        group.changes.length + part.changes.length > MAX_COMMIT_OPS
      ) {
        group = { partition: part.partition, changes: [] };
        groups.push(group);
        open.set(key, group);
      }
      for (const change of part.changes) group.changes.push(change);
    }
  }
  return groups.map((group) => ({
    partition: group.partition,
    txnId: crypto.randomUUID(),
    formedAt,
    changes: group.changes,
    formation,
  }));
}

/**
 * only a put or tombstone with no `expect` can supersede an earlier stream put;
 * an `expect` may rely on the earlier put
 */
function supersedingSlot(change: TypedChange): string | undefined {
  if ("put" in change) {
    return change.put.expect === undefined
      ? slotOf(change.partition, change.put.key)
      : undefined;
  }
  const op = change.op;
  if (op.kind !== "put" && op.kind !== "tombstone") return undefined;
  return op.expect === undefined ? slotOf(change.partition, op.key) : undefined;
}

function streamPutSlot(change: TypedChange): string | undefined {
  if (
    !("put" in change) || typeof change.put.content !== "function" ||
    change.put.expect !== undefined
  ) {
    return undefined;
  }
  return slotOf(change.partition, change.put.key);
}

function slotOf(partition: PartitionKey, key: RecordKey): string {
  return `${partition}\u0000${key}`;
}

function recordedVersions(
  group: Group,
): { readonly dataId: string; readonly version: number }[] {
  return group.changes.flatMap((change) =>
    "op" in change && change.op.kind === "data-version"
      ? [{ dataId: change.op.metadata.id, version: change.op.metadata.version }]
      : []
  );
}

function runRank(group: Group): number {
  return group.partition.kind === "run" ? 1 : 0;
}

/**
 * head read and append run under the partition's lock; content is committed in
 * one chunk batch before the commit is prepared, so a power loss never leaves a
 * commit naming a lost chunk. Resolves true when every op was withdrawn
 */
function appendGroup(
  group: Group,
  options: CommitLogUnitOptions,
  clock: () => Date,
  storedOps: WeakMap<PendingPut, PutOp>,
  superseded: WeakSet<PendingPut>,
  unitOutbox: UnitOutbox,
  onQueued?: () => void,
  batched?: BatchSlot,
  removed?: RemovedElsewhere,
): Promise<boolean> {
  return withSpan(
    "swamp.datastore.v3.commit.append_group",
    {},
    async () => {
      // the slot is the first attempt's; a group that never reaches it frees
      // it, so the batch never waits for a commit that will not come
      const slot = batched === undefined
        ? undefined
        : { ...batched, used: false };
      try {
        return await appendGroupIn(
          group,
          options,
          clock,
          storedOps,
          superseded,
          unitOutbox,
          onQueued,
          slot,
          removed,
        );
      } finally {
        if (slot !== undefined && !slot.used) {
          slot.used = true;
          await slot.batch.skip(slot.slot);
        }
      }
    },
  );
}

async function appendGroupIn(
  group: Group,
  options: CommitLogUnitOptions,
  clock: () => Date,
  storedOps: WeakMap<PendingPut, PutOp>,
  superseded: WeakSet<PendingPut>,
  unitOutbox: UnitOutbox,
  onQueued?: () => void,
  batched?: BatchSlot & { used: boolean },
  removed?: RemovedElsewhere,
): Promise<boolean> {
  if (clock().getTime() - group.formedAt > OUTBOX_RETRY_BOUND_MS) {
    // The store may have pruned a landed first attempt's txnId: appending
    // now could land it twice.
    throw new CommitRejectedError(
      "retry-expired",
      `The commit of partition ${group.partition} has been retried for longer ` +
        `than ${OUTBOX_RETRY_BOUND_DAYS} days; it was dropped`,
    );
  }
  const { identity } = group.partition;
  const refusal = identity.kind === "model" &&
      group.changes.some((change) =>
        "op" in change && change.op.kind === "data-version"
      )
    ? options.dataRefusal?.(identity.id)
    : undefined;
  if (refusal !== undefined) throw refusal;
  const outbox = options.sink.outbox;
  // Read before any content is stored or refreshed: a sweep that starts,
  // deletes and ends before the entry is prepared moves the epoch.
  const sweepBefore = await outbox?.sweepState();
  let stager: string | undefined;
  // a name left behind only keeps its chunks until the staged names expire
  const unstage = async () => {
    if (stager === undefined) return;
    await outbox?.unstageChunks?.(stager).catch((error) =>
      logger
        .debug`Removing the staged chunk names of a v3 commit failed; they expire on their own: ${error}`
    );
  };
  const ops: Op[] = [];
  let names: readonly string[] = [];
  const stored: StoredContent[] = [];
  const chunks = options.chunkStore.beginBatch(options.namespace);
  try {
    await withSpan(
      "swamp.datastore.v3.commit.store_content",
      {},
      () =>
        storeGroup(
          group,
          options,
          storedOps,
          superseded,
          chunks,
          ops,
          stored,
          removed,
        ),
    );
    if (ops.length === 0) {
      const gone = isWithdrawn(group);
      // an earlier attempt's prepared entry still holds the dropped version
      const removedAll = group.changes.some((change) =>
        "put" in change && removed?.puts.has(change.put)
      );
      if (gone || removedAll) {
        await discardEntries(options, unitOutbox, [group]);
      }
      return gone;
    }
    await withSpan(
      "swamp.datastore.v3.commit.chunks_durable",
      {},
      () => chunks.commit(options.signal),
    );
    if (putsDefinition(group)) {
      names = await options.definitionNames?.namesIn(
        group.partition,
        ops,
        options.signal,
      ) ?? [];
    }
    // only a sectioned writer stores outside the lease; a sweep overlapping
    // any other is in its own process
    if (
      options.commitSection !== undefined &&
      outbox?.stageChunks !== undefined && stored.length > 0
    ) {
      stager = crypto.randomUUID();
      await outbox.stageChunks(
        stager,
        options.namespace,
        stored.flatMap((content) => content.blob.chunkHashes()),
      );
    }
  } catch (error) {
    await unstage();
    throw storagePhase(error);
  } finally {
    await chunks.discard();
  }
  const land = async (): Promise<boolean> => {
    let queued = false;
    let withdrawn = false;
    const refusedDirs = new Set<string>();
    let refusalRetries = 0;
    const storedKept = () =>
      refusedDirs.size === 0
        ? stored
        : stored.filter((content) =>
          !keyInVersionDirs(content.key, refusedDirs)
        );
    await partitionLocksOf(options.sink).hold(
      [
        partitionLockKey(options.namespace, group.partition),
        ...runIdLockKeysOf(options.namespace, intentsOf(group)),
        ...names.map((name) => definitionNameLockKey(options.namespace, name)),
      ],
      async () => {
        // A seq gap means another writer moved the head between the read and
        // the append; one rebuild at the new head usually lands it.
        for (let attempt = 1;; attempt++) {
          const base = await outbox?.headIdentity(
            options.namespace,
            group.partition,
          );
          const head = base ??
            await options.sink.head(options.namespace, group.partition);
          // Asked on each attempt, since the writer that moved the head may be
          // the owner this group's puts yield to, and after the head read, so
          // an owner landing after this check leaves a seq gap that asks again.
          const kept = await withoutLateLatest(
            withoutVersionDirs(
              opsNotWithdrawn(group, ops, storedOps),
              refusedDirs,
            ),
            group,
            options,
          );
          if (kept.length === 0) {
            withdrawn = true;
            // One that cannot be discarded is warned about. A recovery drops
            // it once the new owner's commit has moved the head, and if that
            // commit missed its deadline the owner's next start commits on top.
            await discardEntries(options, unitOutbox, [group]);
            return;
          }
          const taken = names.length === 0
            ? undefined
            : await options.definitionNames?.taken(
              group.partition,
              kept,
              options.signal,
            );
          if (taken !== undefined) {
            throw new CommitRejectedError(
              "name-taken",
              `Another definition already has the name ${taken.name}`,
            );
          }
          if (
            group.expectedSeq !== undefined && head.seq !== group.expectedSeq
          ) {
            throw new StaleSeqError(
              group.partition,
              group.expectedSeq,
              head.seq,
            );
          }
          const commit = Commit.create({
            seq: head.seq + 1,
            partition: group.partition,
            namespace: options.namespace,
            txnId: group.txnId,
            writer: options.writer,
            ...(fenceOf(options) === undefined
              ? {}
              : { fence: fenceOf(options) }),
            ...(group.principal === undefined
              ? {}
              : { principal: group.principal }),
            ...executionOf(options, group),
            at: clock().toISOString(),
            ops: kept,
          });
          if (
            outbox !== undefined && base !== undefined &&
            sweepBefore !== undefined
          ) {
            // Prepared with the head just read, under the partition's lock; a
            // rebuild prepares again with its new base. Tracked first, so a
            // prepare that persisted and then failed is still discarded.
            unitOutbox.prepared.set(
              group.txnId,
              outboxKeyOfGroup(options, group),
            );
            const offline =
              await options.sink.queuesOffline?.(group.partition) === true;
            await outbox.prepare({
              commit,
              unitId: unitOutbox.unitId,
              base,
              ...(offline ? { queuedOffline: true } : {}),
            });
            if (sweepMayOverlap(sweepBefore, await outbox.sweepState())) {
              // a batch in flight may have judged a chunk unreferenced before the
              // prepare and delete it after this check; once re-checked with the
              // entry present, the check holds
              await outbox.sweepBatch?.();
              try {
                await restoreMissingChunks(storedKept(), options);
              } catch (error) {
                throw storagePhase(error);
              }
            }
          }
          unitOutbox.sent.set(group.txnId, group.partition.toString());
          options.tracker?.sending?.(group.txnId);
          try {
            if (batched !== undefined && !batched.used) {
              batched.used = true;
              await batched.batch.append(batched.slot, commit);
            } else {
              await options.sink.append(commit);
            }
            return;
          } catch (error) {
            if (error instanceof CommitNotTriedError) {
              unitOutbox.sent.delete(group.txnId);
              options.tracker?.notSent?.(group.txnId);
              throw error;
            }
            // queued in the outbox while serve is unreachable: the entry stays,
            // marked, for the next command to land, and the unit goes on as if it
            // had landed
            if (
              error instanceof CommitQueuedOfflineError && outbox?.queue &&
              unitOutbox.prepared.has(group.txnId)
            ) {
              const key = unitOutbox.prepared.get(group.txnId)!;
              await outbox.queue([key]);
              unitOutbox.prepared.delete(group.txnId);
              queued = true;
              onQueued?.();
              return;
            }
            if (
              attempt - refusalRetries <
                (options.sink.seqGapAttempts ?? SEQ_GAP_ATTEMPTS) &&
              error instanceof CommitRejectedError && error.reason === "seq-gap"
            ) {
              continue;
            }
            const refused = refusedVersionDir(error, kept, refusedDirs);
            // one lookup for every version the commit records, so a unit whose
            // versions were all removed rebuilds once rather than once for each
            const gone = refused === undefined
              ? new Set<string>()
              : await removedSinceOpened(
                recordedVersionDirs(kept),
                group.partition,
                options,
                removed,
              );
            if (refused !== undefined && gone.has(refused)) {
              for (const dir of gone) {
                refusedDirs.add(dir);
                logger
                  .warn`Data version ${dir} was removed by another writer before this commit recorded it; the version is left out of this commit`;
              }
              refusalRetries++;
              continue;
            }
            if (await landedDespite(error, group, options, unitOutbox)) return;
            throw error;
          }
        }
      },
      options.held,
    );
    if (withdrawn) return true;
    if (queued) return false;
    // the commit has landed: a failing check is a warning, never a failure that
    // would drop landed work
    try {
      await restoreMissingChunks(storedKept(), options);
    } catch (error) {
      logger
        .warn`A v3 commit to partition ${group.partition.toString()} landed, but checking the content it names failed; reads of that content may fail: ${error}`;
    }
    if (outbox !== undefined) {
      const key = unitOutbox.prepared.get(group.txnId);
      unitOutbox.prepared.delete(group.txnId);
      // A settle that fails costs a duplicate on the next recovery, never the
      // commit, which has landed.
      if (key !== undefined) {
        await outbox.settle([key]).catch((error) =>
          logger
            .debug`Settling the outbox entry of a landed commit failed; the next recovery settles it: ${error}`
        );
      }
    }
    return false;
  };
  const { definitionNames } = options;
  const landNamed = () =>
    definitionNames === undefined
      ? land()
      : definitionNames.exclusively(names, land);
  try {
    if (options.commitSection === undefined) return await landNamed();
    let entered = false;
    try {
      return await options.commitSection(() => {
        entered = true;
        return landNamed();
      });
    } catch (error) {
      // the section's lease was never taken, so nothing of the commit was sent
      throw entered ? error : sectionUntaken(error);
    }
  } finally {
    await unstage();
  }
}

function putsDefinition({ partition: { identity }, changes }: Group): boolean {
  return (identity.kind === "definition" ||
    (identity.kind === "config" && identity.definitionKind === "model")) &&
    changes.some((change) => "put" in change || change.op.kind === "put");
}

function fenceOf(options: CommitLogUnitOptions): number | undefined {
  return options.fenceNow === undefined ? options.fence : options.fenceNow();
}

function isWithdrawn(group: Group): boolean {
  return group.changes.some((change) =>
    "put" in change && change.put.withdrawn?.() === true
  );
}

function opsNotWithdrawn(
  group: Group,
  ops: readonly Op[],
  storedOps: WeakMap<PendingPut, PutOp>,
): readonly Op[] {
  const dropped = new Set<Op | undefined>();
  for (const change of group.changes) {
    if ("put" in change && change.put.withdrawn?.()) {
      dropped.add(storedOps.get(change.put));
    }
  }
  return dropped.size === 0 ? ops : ops.filter((op) => !dropped.has(op));
}

/**
 * a save that commits after a greater version did must not move latest back;
 * removals and renames may lower it on purpose, so their markers pass. A
 * forwarded commit lands as its client built it
 */
async function withoutLateLatest(
  ops: readonly Op[],
  group: Group,
  options: CommitLogUnitOptions,
): Promise<readonly Op[]> {
  const { sink } = options;
  if (sink.liveVersions === undefined || group.expectedSeq !== undefined) {
    return ops;
  }
  const removed = new Set<string>();
  for (const op of ops) {
    if (op.kind !== "tombstone") continue;
    const { intent } = op;
    if (
      (intent.kind === "data.delete" || intent.kind === "data.gc") &&
      intent.version !== undefined
    ) {
      removed.add(JSON.stringify([intent.name, intent.version]));
    }
  }
  const kept: Op[] = [];
  for (const op of ops) {
    if (op.kind === "put") {
      const { intent } = op;
      if (
        (intent.kind === "data.save" || intent.kind === "data.append") &&
        op.key.toString().endsWith(`/${intent.name}/latest`)
      ) {
        const live = await sink.liveVersions(
          options.namespace.toString(),
          group.partition,
          intent.name,
        );
        if (
          live.some((version) =>
            version > intent.version &&
            !removed.has(JSON.stringify([intent.name, version]))
          )
        ) {
          continue;
        }
      }
    }
    kept.push(op);
  }
  return kept.length === ops.length ? ops : kept;
}

/**
 * a retry reuses the content stored the first time, so it never reads a stream
 * twice or reopens a file removed since
 */
async function storeGroup(
  group: Group,
  options: CommitLogUnitOptions,
  storedOps: WeakMap<PendingPut, PutOp>,
  superseded: WeakSet<PendingPut>,
  chunks: ChunkBatch,
  ops: Op[],
  stored: StoredContent[],
  removed?: RemovedElsewhere,
): Promise<void> {
  const gone = new Set<string>();
  const removedVersion = async (
    change: { readonly partition: PartitionKey; readonly put: PendingPut },
    error: unknown,
  ): Promise<boolean> => {
    if (removed?.puts.has(change.put)) return true;
    if (!(error instanceof Deno.errors.NotFound)) return false;
    if (!await removedElsewhere(change, options, removed)) return false;
    removed!.puts.add(change.put);
    superseded.add(change.put);
    logger
      .warn`A staged version's content ${change.put.key.toString()} was removed by another writer before it committed; the version is left out of this commit`;
    return true;
  };
  for (const change of group.changes) {
    if ("op" in change) {
      ops.push(change.op);
      continue;
    }
    // Stores nothing for a put that cannot land. The source may hold the new
    // owner's bytes by now, and a failed store would fail a commit with nothing
    // to land. The check under the partition's lock is the one that decides.
    if (change.put.withdrawn?.()) continue;
    if (removed?.puts.has(change.put)) {
      gone.add(versionDirOfRawKey(change.put.key.toString())!);
      continue;
    }
    let op = storedOps.get(change.put);
    if (op === undefined) {
      if (superseded.has(change.put)) continue;
      try {
        op = await storePut(change.put, options, chunks);
      } catch (error) {
        // Superseded while this group was being stored: its file may be
        // gone, and a later change records what the key ends as.
        if (superseded.has(change.put)) continue;
        if (await removedVersion(change, error)) {
          gone.add(versionDirOfRawKey(change.put.key.toString())!);
          continue;
        }
        throw error;
      }
      storedOps.set(change.put, op);
    } else if ("blob" in op.content) {
      // a retry refreshes what it stored the first time, and stores again what
      // a sweep deleted or a failed barrier never stored, before it prepares
      const missing = await options.chunkStore.refresh(
        options.namespace,
        op.content.blob,
        options.signal,
      );
      if (missing.length > 0) {
        // Superseded since it was stored: its source may be gone, and a
        // later change records what the key ends as, as for a first store.
        if (superseded.has(change.put)) continue;
        try {
          await storeAgain(
            change.put.content,
            op.content.blob,
            missing,
            options,
            chunks,
          );
        } catch (error) {
          if (await removedVersion(change, error)) {
            gone.add(versionDirOfRawKey(change.put.key.toString())!);
            continue;
          }
          throw error;
        }
      }
    }
    // Every blob the commit names gets the barrier and the post-commit
    // check, a reused op included: a sweep may have deleted its chunks
    // since they were stored.
    if ("blob" in op.content) {
      chunks.include(op.content.blob.chunkHashes());
      stored.push({
        key: change.put.key.toString(),
        source: change.put.content,
        blob: op.content.blob,
      });
    }
    ops.push(op);
  }
  if (gone.size === 0) return;
  let kept = 0;
  for (const op of ops) {
    if (!inVersionDirs(op, gone)) ops[kept++] = op;
  }
  ops.length = kept;
}

/**
 * a version left out takes its metadata, record and a latest marker naming it,
 * so the commit neither brings it back nor points at it
 */
function inVersionDirs(op: Op, dirs: ReadonlySet<string>): boolean {
  if (!("key" in op)) return false;
  const key = op.key.toString();
  if (op.kind === "put" && key.endsWith("/latest") && "inline" in op.content) {
    const marked = atob(op.content.inline).trim();
    return dirs.has(`${key.slice(0, -"/latest".length)}/${marked}`);
  }
  return keyInVersionDirs(key, dirs);
}

function keyInVersionDirs(key: string, dirs: ReadonlySet<string>): boolean {
  return [...dirs].some((dir) => key.startsWith(`${dir}/`));
}

function recordedVersionDirs(ops: readonly Op[]): string[] {
  return ops.flatMap((op) =>
    op.kind === "data-version"
      ? [op.key.toString().slice(0, -"/metadata.yaml".length)]
      : []
  );
}

interface RemovedElsewhere {
  /** the unit's open time: a removal before it cannot be of its versions */
  readonly since: number;
  readonly puts: WeakSet<PendingPut>;
}

function withoutVersionDirs(
  ops: readonly Op[],
  dirs: ReadonlySet<string>,
): readonly Op[] {
  return dirs.size === 0 ? ops : ops.filter((op) => !inVersionDirs(op, dirs));
}

/**
 * a rename's two versions land together or not at all, so a refused one is
 * never left out of its commit
 */
function refusedVersionDir(
  error: unknown,
  ops: readonly Op[],
  refused: ReadonlySet<string>,
): string | undefined {
  if (
    !(error instanceof CommitRejectedError) ||
    error.reason !== "version-reused" || error.key === undefined ||
    ops.some((op) => "intent" in op && op.intent.kind === "data.rename")
  ) {
    return undefined;
  }
  const key = error.key.toString();
  if (!key.endsWith("/metadata.yaml")) return undefined;
  const dir = key.slice(0, -"/metadata.yaml".length);
  if (refused.has(dir)) return undefined;
  const dirs = new Set([dir]);
  return ops.some((op) => inVersionDirs(op, dirs)) ? dir : undefined;
}

/**
 * a refusal only says the number was removed at some point: a recorded version
 * whose number this unit reused off a stale copy still refuses the commit
 */
async function removedSinceOpened(
  dirs: readonly string[],
  partition: PartitionKey,
  options: CommitLogUnitOptions,
  removed: RemovedElsewhere | undefined,
): Promise<ReadonlySet<string>> {
  if (removed === undefined || options.removedUnrecordedSince === undefined) {
    return new Set();
  }
  try {
    return await options.removedUnrecordedSince(partition, dirs, removed.since);
  } catch (lookupError) {
    logger
      .warn`Looking up whether another writer removed the versions of ${partition.toString()} failed: ${lookupError}`;
    return new Set();
  }
}

function versionDirOfRawKey(key: string): string | undefined {
  if (dataNameOfKey(key) === undefined || !key.endsWith("/raw")) {
    return undefined;
  }
  const dir = key.slice(0, -"/raw".length);
  return /\/\d+$/.test(dir) ? dir : undefined;
}

async function removedElsewhere(
  change: { readonly partition: PartitionKey; readonly put: PendingPut },
  options: CommitLogUnitOptions,
  removed: RemovedElsewhere | undefined,
): Promise<boolean> {
  if (
    removed === undefined || options.tombstonedSince === undefined ||
    change.put.expect !== undefined ||
    typeof change.put.content !== "function" ||
    versionDirOfRawKey(change.put.key.toString()) === undefined
  ) {
    return false;
  }
  try {
    return await options.tombstonedSince(
      change.partition,
      change.put.key.toString(),
      removed.since,
    );
  } catch (lookupError) {
    logger
      .warn`Looking up whether another writer removed ${change.put.key.toString()} failed: ${lookupError}`;
    return false;
  }
}

export class CommitQueuedOfflineError extends Error {
  constructor(readonly partition: PartitionKey) {
    super(
      `Serve is unreachable: the commit to ${partition} was queued in the outbox`,
    );
    this.name = "CommitQueuedOfflineError";
  }
}

function executionOf(
  options: CommitLogUnitOptions,
  group: Group,
): { executedAt?: string; clockOffsetMs?: number } {
  if (options.clockOffsetMs === undefined) return {};
  const offset = options.clockOffsetMs();
  return {
    executedAt: new Date(group.formedAt).toISOString(),
    ...(offset !== undefined && Number.isFinite(offset)
      ? { clockOffsetMs: offset }
      : {}),
  };
}

export class StaleSeqError extends Error {
  readonly code = "stale_seq";
  constructor(
    readonly partition: PartitionKey,
    readonly expectedSeq: number,
    readonly seq: number,
  ) {
    super(
      `Partition ${partition} is at seq ${seq}, not ${expectedSeq}: catch up and retry`,
    );
    this.name = "StaleSeqError";
  }
}

export interface ForwardedCommit {
  readonly partition: PartitionKey;
  readonly txnId: string;
  readonly expectedSeq: number;
  readonly principal: string;
  readonly ops: readonly Op[];
}

/**
 * the head is checked against `expectedSeq` under the lock and the content must
 * already be stored; a refused or stale commit is discarded from the outbox
 */
export async function appendForwardedCommit(
  options: CommitLogUnitOptions,
  forwarded: ForwardedCommit,
): Promise<void> {
  const clock = options.clock ?? (() => new Date());
  const group: Group = {
    partition: forwarded.partition,
    txnId: forwarded.txnId,
    formedAt: clock().getTime(),
    changes: forwarded.ops.map((op) => ({
      partition: forwarded.partition,
      op,
    })),
    formation: 0,
    expectedSeq: forwarded.expectedSeq,
    principal: forwarded.principal,
  };
  const unitOutbox: UnitOutbox = {
    unitId: crypto.randomUUID(),
    prepared: new Map(),
    // Never read: a forwarded commit has no tracker to report to.
    sent: new Map(),
  };
  try {
    await appendGroup(
      group,
      options,
      clock,
      new WeakMap(),
      new WeakSet(),
      unitOutbox,
    );
  } catch (error) {
    // A refused or stale commit never lands: give up its entry. Any other
    // failure keeps it, so recovery lands it once and a retry under the
    // same txnId finds it.
    if (
      error instanceof CommitRejectedError || error instanceof StaleSeqError
    ) {
      await discardEntries(options, unitOutbox, [group]);
    }
    throw error;
  }
}

interface UnitOutbox {
  readonly unitId: string;
  readonly prepared: Map<string, OutboxKey>;
  /**
   * noted before the append, since one that fails may still have landed; a
   * dropped unit reports them
   */
  readonly sent: Map<string, string>;
}

function outboxKeyOfGroup(
  options: CommitLogUnitOptions,
  group: Group,
): OutboxKey {
  return {
    namespace: options.namespace,
    partition: group.partition.toString(),
    txnId: group.txnId,
  };
}

/**
 * a writer that took over may have landed the prepared entry; only a prepared
 * group can have, and a landing that cannot be read may have happened
 */
async function landedDespite(
  error: unknown,
  group: Group,
  options: CommitLogUnitOptions,
  unitOutbox: UnitOutbox,
): Promise<boolean> {
  // refused for its name, so another definition holds it and this one is not in
  // the datastore; serve cannot be asked for a partition it never had
  if (putsDefinition(group) && isNameRefusal(error)) return false;
  const outbox = options.sink.outbox;
  if (
    outbox?.landedSeq === undefined || !unitOutbox.prepared.has(group.txnId)
  ) {
    return false;
  }
  try {
    return await outbox.landedSeq(
      options.namespace,
      group.partition,
      group.txnId,
    ) !== undefined;
  } catch (readError) {
    noteMayHaveLanded([group]);
    throw new MayLandLaterError(error, readError);
  }
}

/**
 * errors met storing or checking content before the append: only one of these
 * can say the storage was unreachable
 */
const storagePhaseErrors = new WeakSet<object>();

function storagePhase(error: unknown): unknown {
  if (typeof error === "object" && error !== null) {
    storagePhaseErrors.add(error);
  }
  return error;
}

const untakenSectionErrors = new WeakSet<object>();

function sectionUntaken(error: unknown): unknown {
  if (typeof error === "object" && error !== null) {
    untakenSectionErrors.add(error);
  }
  return error;
}

function failedAccessingStorage(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (storagePhaseErrors.has(error) || untakenSectionErrors.has(error)) &&
    !(error instanceof UserError) && isAccessDenied(error);
}

export function failedReachingStorage(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    storagePhaseErrors.has(error) && isNetworkFailure(error);
}

/** kept with a discarded create, so what it left is not found by its name */
function nameRefusalOf(error: unknown): OutboxRefusal | undefined {
  if (!(error instanceof CommitRejectedError) || !isNameRefusal(error)) {
    return undefined;
  }
  return { reason: error.message, code: error.reason };
}

/**
 * each entry is marked abandoned, fsynced, then removed; a failed removal is
 * retried at close and recovery drops a marked entry meanwhile; resolves with
 * the reason when neither could be written
 */
async function discardEntries(
  options: CommitLogUnitOptions,
  unitOutbox: UnitOutbox,
  groups: readonly Group[],
  refusedBy?: unknown,
): Promise<
  { readonly reason: unknown; readonly groups: readonly Group[] } | undefined
> {
  const outbox = options.sink.outbox;
  if (outbox === undefined) return undefined;
  const keys: OutboxKey[] = [];
  const kept: Group[] = [];
  for (const group of groups) {
    const key = unitOutbox.prepared.get(group.txnId);
    if (key === undefined) continue;
    unitOutbox.prepared.delete(group.txnId);
    keys.push(key);
    kept.push(group);
  }
  if (keys.length === 0) return undefined;
  let marked = false;
  if (outbox.abandon !== undefined) {
    try {
      await outbox.abandon(keys);
      marked = true;
    } catch (error) {
      logger
        .debug`Marking ${keys.length} outbox entries of failed v3 commits abandoned failed: ${error}`;
    }
  }
  try {
    await outbox.discard(keys, nameRefusalOf(refusedBy));
    return undefined;
  } catch (error) {
    if (marked) {
      logger
        .warn`Discarding ${keys.length} outbox entries of failed v3 commits failed; they are marked abandoned, so no recovery lands them, and are discarded again when the datastore closes: ${error}`;
      return undefined;
    }
    logger
      .warn`Discarding ${keys.length} outbox entries of failed v3 commits failed, and so did marking them abandoned; a later swamp command may commit them: ${error}`;
    return { reason: error, groups: kept };
  }
}

interface StoredContent {
  readonly key: string;
  readonly source: ContentSource;
  readonly blob: BlobRef;
}

/**
 * a sweep can delete a chunk after its commit landed; any missing chunk is
 * stored again from the put's source, which must give the same reference. One
 * blob's failure does not cost the others
 */
async function restoreMissingChunks(
  stored: readonly StoredContent[],
  options: CommitLogUnitOptions,
): Promise<void> {
  const { chunkStore, namespace, signal } = options;
  const chunks = chunkStore.beginBatch(namespace);
  const errors: unknown[] = [];
  try {
    let restored = false;
    for (const content of stored) {
      signal?.throwIfAborted();
      try {
        const missing = await chunkStore.missing(
          namespace,
          content.blob,
          signal,
        );
        if (missing.length === 0) continue;
        restored = true;
        await storeAgain(
          content.source,
          content.blob,
          missing,
          options,
          chunks,
        );
        chunks.include(content.blob.chunkHashes());
      } catch (error) {
        // An abort ends the check: it is not one blob's failure.
        signal?.throwIfAborted();
        errors.push(error);
      }
    }
    // Chunks staged for a blob that then failed are committed too: no
    // commit names them, so they are as harmless as any unreferenced chunk.
    if (restored) {
      try {
        await chunks.commit(signal);
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    await chunks.discard();
  }
  signal?.throwIfAborted();
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `Storing the content of a landed v3 commit again failed ${errors.length} times; the first: ${
        errors[0]
      }`,
    );
  }
}

async function storeAgain(
  source: ContentSource,
  blob: BlobRef,
  missing: readonly string[],
  options: CommitLogUnitOptions,
  chunks: ChunkBatch,
): Promise<void> {
  const { chunkStore, namespace, signal } = options;
  const again = await chunkStore.write(
    namespace,
    source instanceof Uint8Array ? source : await source(),
    signal,
    chunks,
  );
  if (!again.equals(blob)) {
    throw new Error(
      `A commit names chunk ${
        missing[0]
      }, which is missing, and its content source no longer gives content ${blob.sha256}`,
    );
  }
}

const SEQ_GAP_ATTEMPTS = 2;

async function storePut(
  put: PendingPut,
  options: CommitLogUnitOptions,
  chunks: ChunkBatch,
): Promise<PutOp> {
  const content = await storeContent(put.content, options, chunks);
  return await putOp({
    intent: put.intent,
    key: put.key,
    ...content,
    ...(put.expect === undefined ? {} : { expect: put.expect }),
    ...(put.access === undefined ? {} : { access: put.access }),
  });
}

async function storeContent(
  source: ContentSource,
  options: CommitLogUnitOptions,
  chunks: ChunkBatch,
): Promise<{ inline: string } | { blob: BlobRef }> {
  const { chunkStore, namespace, signal } = options;
  signal.throwIfAborted();
  if (source instanceof Uint8Array) {
    return source.length <= MAX_INLINE_BYTES
      ? { inline: toBase64(source) }
      : { blob: await chunkStore.write(namespace, source, signal, chunks) };
  }
  const reader = (await source()).getReader();
  const head: Uint8Array[] = [];
  let headBytes = 0;
  let handedOn = false;
  try {
    while (headBytes <= MAX_INLINE_BYTES) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return { inline: toBase64(concat(head, headBytes)) };
      head.push(value);
      headBytes += value.length;
    }
    // The chunk store now owns the stream: it cancels it, and so the
    // source, when the write fails or aborts.
    handedOn = true;
    return {
      blob: await chunkStore.write(
        namespace,
        resume(head, reader),
        signal,
        chunks,
      ),
    };
  } finally {
    if (!handedOn) await reader.cancel().catch(() => {});
  }
}

/**
 * A stream of the pieces already read followed by the rest of `reader`.
 * Cancelling it cancels the source.
 */
function resume(
  pieces: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next < pieces.length) {
        controller.enqueue(pieces[next++]);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

function concat(pieces: readonly Uint8Array[], length: number): Uint8Array {
  const joined = new Uint8Array(length);
  let at = 0;
  for (const piece of pieces) {
    joined.set(piece, at);
    at += piece.length;
  }
  return joined;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function partitionLockCountForTesting(sink: CommitSink): number {
  return partitionLocksOf(sink).size;
}
