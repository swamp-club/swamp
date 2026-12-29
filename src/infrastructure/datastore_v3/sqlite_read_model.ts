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
 * per commit: files, then the catalog, then one state transaction; effects are
 * idempotent, so a crash is repaired by catching up from the unchanged cursor,
 * and the index is never ahead of the files
 */

import { getLogger } from "@logtape/logtape";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, SEPARATOR } from "@std/path";
import { DataMetadataSchema } from "../../domain/data/data_metadata.ts";
import {
  type CatalogAction,
  type CatalogProjection,
  type LiveDataVersion,
  projectCatalog,
} from "../../domain/datastore_v3/catalog_projection.ts";
import {
  ChunkIntegrityError,
  ChunkMissingError,
  ChunkPutError,
  type ChunkStore,
  type ContentPart,
  type ContentParts,
  type ContentRangeReader,
  storageNamespaceOf,
} from "../../domain/datastore_v3/chunk_store.ts";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import {
  type CommitChange,
  CommitsCompactedError,
  type CommitStore,
  type CompactedBaseEntry,
  type PartitionBase,
  type PartitionPageOfNames,
} from "../../domain/datastore_v3/commit_store.ts";
import {
  scopeCovers,
  scopeKey,
  WHOLE_CHECKOUT_SCOPE,
} from "./touched_scope_journal.ts";
import {
  catalogActionsForNames,
  catalogNamesOfCommit,
} from "../../domain/datastore_v3/name_history_replay.ts";
import {
  type CatalogNameKey,
  dataNameOfKey,
  dataNamePrefix,
  keyBindsToPartition,
  type PendingScope,
  RecoveryScope,
  type ScopedPartition,
} from "../../domain/datastore_v3/recovery_scope.ts";
import type {
  PendingChange,
  PendingWrites,
} from "../../domain/datastore_v3/pending_writes.ts";
import {
  MAX_INLINE_BYTES,
  type PutExpect,
  type PutOp,
} from "../../domain/datastore_v3/op.ts";
import {
  decideFile,
  finalKeyStates,
  isManagedConfigKey,
  type KeyChange,
  type NetReplayCommit,
  type NetReplayPlan,
  NetReplayPlanner,
} from "../../domain/datastore_v3/materialisation.ts";
import type { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import {
  DEFINITION_PARTITION_RANGE,
  PartitionKey,
} from "../../domain/datastore_v3/partition_key.ts";
import {
  type CatchUpResult,
  CheckoutCopyAtRiskError,
  type LiveRecord,
  type ReadModel,
  ReadModelApplyError,
  ReadModelApplyRefusedError,
  ReadModelBusyError,
  ReadModelIncompleteError,
  type UnreadableRecord,
  unreadableRecordAdvice,
} from "../../domain/datastore_v3/read_model.ts";
import { retryableServeRefusal } from "../../domain/datastore_v3/serve_leader.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  type Namespace,
  restoreNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import {
  cleanupEmptyDirsTogether,
  cleanupEmptyParentDirs,
} from "../persistence/directory_cleanup.ts";
import {
  assertContainedPath,
  PathTraversalError,
  resolveRealPath,
} from "../persistence/safe_path.ts";
import { DurableWriteBatch, syncDirectory } from "./atomic_stream_write.ts";
import {
  type FileAccess,
  satisfiesAccess,
} from "../../domain/datastore_v3/file_access.ts";
import { currentBootIdentity } from "./boot_identity.ts";
import { CatchUpStats } from "./catch_up_stats.ts";
import { type Span, withSpan } from "../tracing/tracer.ts";
import {
  type AppliedRecord,
  type FileOwnership,
  type LiveRecordWriter,
  type LoadKey,
  type LoadName,
  type LoadResume,
  type LoadWindowRow,
  type OwedFile,
  type QueuedLeftover,
  ReadModelState,
  type RebuildReason,
  type RecordContent,
  REPLAY_PENDING,
  type ShownOutputs,
  type StoredAtRiskCopy,
  type StoredUnreadableRecord,
  type UnsyncedFile,
  type WrittenFile,
} from "./read_model_state.ts";
import {
  CATALOG_V3_FILE,
  isCheckoutLocalKey,
  isUnprojectedNamespace,
  MATERIALISED_SUBDIRS,
  refusedKeyReason,
} from "./record_path_guard.ts";
import {
  foldSpelling,
  probeSpellingFolding,
  type SpellingFolding,
  spellingFoldingOf,
} from "./spelling_folding.ts";
import {
  type CatalogDirtyTracking,
  type DirtyNamePin,
  ProjectedCatalog,
  type ReadModelCatalog,
  type TouchedScope,
  V3Catalog,
} from "./v3_catalog.ts";
import { writerInstance } from "./writer_instance.ts";
import { isNetworkFailure } from "./network_failure.ts";
import { TimeSlice } from "../persistence/scan_permits.ts";
import { OrderedLookahead } from "./ordered_lookahead.ts";
import { RebuildProgress } from "./rebuild_progress.ts";

export const UNSYNCED_SYNC_BATCH = 500;

const MAX_UNSYNCED_SYNC_BATCHES = 1_000;

const logger = getLogger(["swamp", "datastore", "read-model"]);

/** long enough to cost little, short enough that the writer lease renews on time */
const RECOVERY_SLICE_MS = 50;

const PRESENT_KEYS_PAGE = 1_000;

/** data/<type>/<id>/<name>/<version>/raw; a type may hold a slash */
const DATA_CONTENT_KEY = /^data\/.+\/[0-9]+\/raw$/;

/** owed files a hydration writes per lock section */
const OWED_PAGE = 256;

/** files whose targets are resolved ahead of the one being written, at most */
const TARGET_LOOKAHEAD = 16;

type Target = { path: string; existing?: string };

interface TargetItem {
  readonly namespace: string;
  readonly key: string;
  readonly recordKey?: RecordKey;
  readonly isPut: boolean;
  readonly source: string;
}

interface ResolvedTarget {
  readonly target: Target | undefined;
  /** the folded path and the folded directories its write would create */
  readonly folded?: string;
  readonly creates: readonly string[];
  readonly generation: number;
}

// a page of large commits commits its state in parts this size, so no one
// transaction's commit writes the whole page
const PAGE_OPS = 5_000;

function pageTargetKey(cursor: number, key: string): string {
  return `${cursor}\0${key}`;
}

function pageTarget(commit: Commit, change: KeyChange): TargetItem {
  return {
    namespace: commit.namespace,
    key: change.key.toString(),
    recordKey: change.key,
    isPut: change.put !== null,
    source: `commit ${commit.seq} of ${commit.partition.toString()}`,
  };
}

function missingChunkKey(storageNamespace: string, sha256: string): string {
  return `${storageNamespace}\0${sha256}`;
}

/** the page's key changes in the order its commits materialise them */
function pageTargets(
  page: readonly CommitChange[],
): { key: string; item: TargetItem }[] {
  return page.flatMap(({ cursor, commit }) =>
    finalKeyStates(commit).map((change) => ({
      key: pageTargetKey(cursor, change.key.toString()),
      item: pageTarget(commit, change),
    }))
  );
}

/** leaves off disk what either plan does */
function eitherPlan(
  first: NetReplayPlan | undefined,
  second: NetReplayPlan | undefined,
): NetReplayPlan | undefined {
  if (first === undefined || second === undefined) return first ?? second;
  return {
    ...first,
    bound: Math.max(first.bound, second.bound),
    skipsWrite: (...at) => first.skipsWrite(...at) || second.skipsWrite(...at),
    skipsRemoval: (...at) =>
      first.skipsRemoval(...at) || second.skipsRemoval(...at),
    leavesInPlace: (...at) =>
      first.leavesInPlace(...at) || second.leavesInPlace(...at),
  };
}

/** consecutive parts of at most PAGE_OPS ops; a larger commit stands alone */
function pageParts(
  page: readonly CommitChange[],
): (readonly CommitChange[])[] {
  const parts: CommitChange[][] = [];
  let ops = Infinity;
  for (const change of page) {
    const size = change.commit.ops.length;
    if (ops + size > PAGE_OPS) {
      parts.push([]);
      ops = 0;
    }
    parts[parts.length - 1].push(change);
    ops += size;
  }
  return parts;
}

export const DEFAULT_READ_MODEL_PAGE_SIZE = 500;
/** files written between flushes of the done list */
const LOAD_DONE_FLUSH = 256;
/** names a base load holds in memory before committing their catalog rows */
const BASE_CATALOG_NAMES = 1_000;
const BASE_STAGE_ENTRIES = 5_000;
/** how long a resumable sweep's removals run before its place is kept */
const SWEEP_CHECKPOINT_MS = 2_000;
/** a killed command runs no cleanup, so done marks also flush on a timer */
const DONE_FLUSH_MS = 1_000;
/** base files fetched together before they are written */
const BASE_WRITE_WINDOW = 1_000;

/** a walk in name order that skips what an earlier walk finished */
interface OrderedWalk {
  /** the key segments of the last directory an earlier walk finished */
  readonly after?: readonly string[];
  completed(segments: readonly string[]): Promise<void>;
}

/** by UTF-16 code unit, which is all a resumed walk needs: the same each time */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPrefixOf(
  prefix: readonly string[],
  full: readonly string[],
): boolean {
  return prefix.length < full.length &&
    prefix.every((segment, index) => segment === full[index]);
}

function catalogNameKey(name: LoadName): string {
  return JSON.stringify([name.namespace, name.partition, name.name]);
}

export { CATALOG_V3_FILE };

export const READ_MODEL_STATE_FILE = "_read_model_v3.db";

export const READ_MODEL_LOCK_FILE = "read_model.lock";

/** how long a command's end waits for a catch-up under way */
const CLOSE_WAIT_MS = 500;

/** inline writes of a catch-up's page that run at once */
export const POOLED_WRITES = 16;
/** owed files fetched and written together before a hydrate checks its budget */
const HYDRATE_GROUP = 16;
const POOLED_BLOB_BYTES = 256 * 1024;

interface PooledWrite {
  readonly folded: string;
  /** directories the write creates, which a later key under them waits for */
  readonly creates: readonly string[];
  done: Promise<void>;
  /** set as done resolves, so a full pool drops what has landed */
  settled: boolean;
}

interface PendingCleanup {
  readonly root: string;
  readonly exact: boolean;
}

function pruneSettled(pool: PooledWrite[]): void {
  let kept = 0;
  for (const write of pool) if (!write.settled) pool[kept++] = write;
  pool.length = kept;
}

/**
 * case-folded and NFC, as case-insensitive or normalising filesystems compare;
 * the round trip through upper case folds ß and ẞ to ss, as APFS and ext4 do
 */
function foldPath(path: string): string {
  return path.toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

/** a longer tail is replayed in full rather than held in memory to be netted */
export const TAIL_NET_MAX_COMMITS = 5_000;
/** a shorter tail, a write's own catch-up among them, is never read twice to be netted */
export const TAIL_NET_MIN_COMMITS = 16;
/**
 * a base's net plan seeds every staged file, so it costs what the base holds;
 * a shorter tail past the base replaces too few writes to repay it
 */
export const BASE_NET_MIN_COMMITS = 500;
/** past it no own file is trusted until all are settled, so the set is bounded */
const MAX_REWRITTEN_PATHS = 50_000;

export const AT_RISK_DIR = "at-risk";

export const DEFAULT_AT_RISK_COPY_BYTES = 1024 * 1024 * 1024;

const AT_RISK_RETRIES = 8;

const UNREADABLE_RETRIES = 32;

export const RETRY_INTERVAL_MS = 60 * 60 * 1000;

export const AT_RISK_LIST_EVERY_MS = 10_000;

/**
 * a crash mid-copy leaves a temp file that adoption removes after this long;
 * one this process is still writing is never removed
 */
export const AT_RISK_TEMP_GRACE_MS = 60 * 60 * 1000;

/**
 * Releases counted as references by the checkout-copy guard: none. A chunk
 * history compaction released may already be gone, and storing it again
 * would only feed the next sweep.
 */
export const NOT_RELEASED = new Date(8.64e15);

export function atRiskCopyPath(
  stateDir: string,
  namespace: string,
  sha256: string,
): string {
  return join(
    stateDir,
    AT_RISK_DIR,
    storageNamespaceOf(namespaceOf(namespace)),
    sha256,
  );
}

export interface ReadModelCheckout {
  readonly namespace: string;
  readonly admits: (key: string) => boolean;
}

/**
 * reserved: namespace named after one of swamp's .swamp/ directories; local: a
 * solo or own-namespace key the checkout's filter leaves out, whose file and
 * rows are the checkout's own local data
 */
export function unprojectedReason(
  namespace: string,
  key: string,
  checkout: ReadModelCheckout | undefined,
): "reserved" | "local" | undefined {
  if (isUnprojectedNamespace(namespace)) return "reserved";
  if (
    checkout !== undefined &&
    (namespace === "" || namespace === checkout.namespace) &&
    !checkout.admits(key)
  ) {
    return "local";
  }
  return undefined;
}

export type ReadModelSettlingCause =
  | "replay-pending"
  | "repair-pending"
  | "incomplete"
  | "closed";

export interface QueuedOverlay {
  readonly commit: Commit;
  readonly foreignKeys: { has(key: string): boolean } | "all";
}

/** the files this process writes itself, before it commits them */
export interface OwnFiles {
  /** asked only where nothing can have put an older file back since */
  wrote(commit: Commit): boolean;
  /** no file is written whose commit is still to be sent or applied */
  settled(): boolean;
}

export interface SqliteReadModelOptions {
  readonly commitStore: CommitStore;
  readonly chunkStore: ChunkStore;
  readonly cacheRoot: (namespace: string) => string;
  readonly stateDir: string;
  readonly pageSize?: number;
  readonly catalog?: ReadModelCatalog;
  readonly checkout?: ReadModelCheckout;
  /**
   * by default a batch that does not sync when the boot can be named, since
   * files are checked after a reboot instead, and one that syncs when it cannot
   */
  readonly writeBatch?: () => DurableWriteBatch;
  readonly bootIdentity?: () => Promise<string | undefined>;
  /**
   * the chunks the checkout-copy guard stores again; released chunks never
   * count. By default the commit store's references without releases
   */
  readonly referencedChunks?: (
    namespace: string,
    hashes: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  readonly clock?: () => Date;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly syncDirectory?: (dir: string) => Promise<void>;
  readonly readDir?: (dir: string) => AsyncIterable<Deno.DirEntry>;
  /** lets tests open two read models in one process as two processes */
  readonly pid?: number;
  readonly syncFile?: (path: string) => Promise<void>;
  readonly atRiskCopyBytes?: number;
  readonly recoverySliceMs?: number;
  /** how a full rebuild sizes its durable steps; the defaults suit a real copy */
  readonly rebuildSteps?: {
    readonly stageEntries?: number;
    readonly catalogNames?: number;
    readonly sweepCheckpointMs?: number;
    readonly doneFlushMs?: number;
    readonly writeWindow?: number;
  };
  readonly os?: typeof Deno.build.os;
  /**
   * false replays every commit in full; by default a replay leaves off disk
   * what a later commit replaces, and a recovery does so for config files only
   */
  readonly netReplay?: boolean;
  readonly baseNetMinCommits?: number;
  /** inline writes a catch-up's page runs at once; 1 writes one at a time */
  readonly pooledWrites?: number;
  /** called as the page waits for its pooled writes */
  readonly onPoolDrain?: () => void;
  readonly spellingFolding?: SpellingFolding;
  /** false probes every path its target resolution meets; tests compare both */
  readonly pathFacts?: boolean;
  /**
   * a partition's seqs can have holes where serve left out commits the caller
   * may not read, so any commit past the applied seq applies; off by default,
   * since the solo read model refuses a gap
   */
  readonly follower?: boolean;
  /**
   * told the keys whose files a page rewrote or removed, once applied, so
   * repositories can reindex; a file left as it was is not told; a failure is a
   * warning, as the page has landed
   */
  readonly recordsChanged?: (
    namespace: string,
    keys: readonly string[],
  ) => Promise<void>;
  /**
   * when set, a commit of another writer that changes a managed-config file
   * records the digest the file held before, the base a user's later edit
   * expects
   */
  readonly writerInstance?: string;
  /**
   * whether files already hold the commit's changes or newer ones, as a
   * catch-up during an open unit would replay its checkpoint over a later
   * write; state and catalog still apply; never asked in recover
   */
  readonly holdsOwnWork?: (commit: Commit) => boolean;
  readonly ownFiles?: OwnFiles;
  /**
   * this checkout's writes still queued for serve, oldest first, with the keys
   * another writer changed since each one's base; shown after every recovery
   */
  readonly queuedOverlay?: (namespace: string) => Promise<QueuedOverlay[]>;
  /**
   * told once a commit is applied or found applied, which the read model never
   * replays but in a recovery; the caller of holdsOwnWork forgets it then
   */
  readonly ownWorkApplied?: (commit: Commit) => void;
  /**
   * the tokens of the other processes writing this checkout: a replay leaves
   * the files under their journaled scopes, which their own commits write, or
   * their recovery restores
   */
  readonly liveWriters?: () => Promise<ReadonlyMap<string, string>>;
  /** MAX_TARGETED_SHARE by default; a benchmark lifts it to compare */
  readonly targetedShare?: number;
  /** TARGETED_COMMITS_CEILING by default */
  readonly targetedCommitsCeiling?: number;
  /**
   * a base load and a catch-up record a model partition's data content files
   * as owed rather than writing them; they are written when hydrated. Off by
   * default
   */
  readonly lazyModelFiles?: boolean;
  /** whether the checkout works offline, when an owed file cannot be fetched */
  readonly offline?: () => boolean;
}

interface ChangeSource {
  readonly partition: string;
  readonly seq: number;
}

const NO_COMMIT: ChangeSource = { partition: "", seq: 0 };

/** what asked for a recovery, recorded on its span */
export type RecoveryEntry =
  | "view_change"
  | "rebuilt"
  | "interrupted_writer"
  | "dropped_work";

/** a tracking start this close to the writer's may have missed its first rows */
const DIRTY_TRACKING_MARGIN_MS = 2_000;

const BASE_READ_ATTEMPTS = 3;

/** past this share of owned files touched, a full replay is the cheaper path */
export const MAX_TARGETED_SHARE = 0.25;

/** below this many such files the choice between the paths does not matter */
export const TARGETED_FILES_FLOOR = 500;

/** below this many touched names the share cap does not apply */
export const TARGETED_NAMES_FLOOR = 100;

/**
 * past this many commits of the touched names a targeted recovery would hold
 * them all in memory at once; a full replay pages instead
 */
export const TARGETED_COMMITS_CEILING = 100_000;

/** why a recovery ran in full rather than targeted, recorded on its span */
export type RecoveryFallback =
  | "not_requested"
  | "entry"
  | "rebuild_in_progress"
  | "dirty_tracking_missing"
  | "dirty_tracking_recent"
  | "full_recovery_required"
  | "state_reset"
  | "behind_compaction"
  | "unknown_name"
  | "base_compacted"
  | "seq_not_reached"
  | "versions_mismatch"
  | "restore_failed"
  | "scope_too_large"
  | "partition_kind"
  | "head_moved"
  | "base_load_staged"
  | "key_outside_partition"
  | "unprojected_key"
  | "shared_key"
  | "folded_alias"
  | "path_conflict"
  | "scope_incomplete"
  | "base_held"
  | "error";

interface ReprojectCounts {
  commits: number;
  baseNames: number;
  actions: number;
  liveVersions: number;
  replayMs: number;
  compareMs: number;
  writeMs: number;
}

/** the scopes no other one contains, as a walk of each covers its subtree */
function outermostScopes(scopes: readonly string[]): string[] {
  const unique = new Set(scopes);
  return [...unique].filter((scope) => {
    const segments = scope.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      if (unique.has(segments.slice(0, depth).join("/"))) return false;
    }
    return true;
  }).sort();
}

function nameIdentity(name: CatalogNameKey): string {
  return [name.namespace, name.type, name.modelId, name.name].join("\0");
}

function listedPerSubdir(listed: ReadonlySet<string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of listed) {
    const subdir = key.slice(0, key.indexOf("/"));
    const attribute =
      `swamp.datastore.v3.readmodel.recover.files_listed.${subdir}`;
    counts[attribute] = (counts[attribute] ?? 0) + 1;
  }
  return counts;
}

/** false for a file on disk whose path is no record key */
function bindsTo(partition: PartitionKey, key: string): boolean {
  try {
    return keyBindsToPartition(partition, RecordKey.create(key));
  } catch {
    return false;
  }
}

function newReprojectCounts(): ReprojectCounts {
  return {
    commits: 0,
    baseNames: 0,
    actions: 0,
    liveVersions: 0,
    replayMs: 0,
    compareMs: 0,
    writeMs: 0,
  };
}

function reprojectAttributes(counts: ReprojectCounts): Record<string, number> {
  const prefix = "swamp.datastore.v3.readmodel.recover.reproject";
  return {
    [`${prefix}.actions`]: counts.actions,
    [`${prefix}.live_versions`]: counts.liveVersions,
    [`${prefix}.replay_ms`]: Math.round(counts.replayMs),
    [`${prefix}.compare_ms`]: Math.round(counts.compareMs),
    [`${prefix}.write_ms`]: Math.round(counts.writeMs),
  };
}

class TargetedRecoveryFallback extends Error {
  constructor(readonly reason: RecoveryFallback, detail: string) {
    super(detail);
    this.name = "TargetedRecoveryFallback";
  }
}

export interface RecoverOptions {
  readonly since: number;
  readonly admits: (key: string) => boolean;
  readonly signal: AbortSignal;
  readonly droppedDirs?: readonly string[];
  readonly entry?: RecoveryEntry;
  /** repair only what the dead writer could have touched, when that can be judged */
  readonly targeted?: boolean;
  /** the writer recorded where it wrote before writing, so its scopes bound the walk */
  readonly journaled?: boolean;
  /** the token the dead writer's journaled scopes carry; every writer's when undefined */
  readonly instance?: string;
  /** writers still writing the checkout: their journaled scopes are kept */
  readonly liveInstances?: readonly string[];
  /**
   * every writer judged gone: any other writer's journaled scope is kept,
   * read again before each repair, so one that starts writing meanwhile is too
   */
  readonly deadInstances?: readonly string[];
  /**
   * every writer a marker file names, judged or not; with `pending` set, a row
   * of a writer named by none has ended, so it is never waited on
   */
  readonly markedInstances?: readonly string[];
  /**
   * lists the markers again once the journal is read: a writer marks before it
   * journals, so one that started meanwhile is marked by then
   */
  readonly markedNow?: () => Promise<readonly string[]>;
  /** what the outbox has yet to land: its keys keep the bytes it will land */
  readonly pending?: PendingWrites;
}

export interface RestoreDroppedOptions {
  readonly admits: (key: string) => boolean;
  /** true for a scope recorded by a unit still open, here or in another process */
  readonly keeps: (scope: TouchedScope) => boolean;
  readonly signal: AbortSignal;
}

export interface PartitionRepairScope {
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly minCursor: number;
}

/** what commits a restore dropped wrote in one partition */
export interface DroppedPartition {
  readonly namespace: string;
  readonly partition: string;
  readonly keys: readonly string[];
  readonly names: readonly string[];
  /**
   * the least position a dropped commit held in the copy the read model
   * applied it from; absent when the read model was replayed since, so holds
   * nothing of them
   */
  readonly minCursor?: number;
}

/**
 * a restore that kept the copy's commits through restoredMax and dropped only
 * those above it, read from the copy before the restore replaced it
 */
export interface DroppedTail {
  readonly restoredMax: number;
  /** the copy's last position when its dropped commits were read */
  readonly copyMax: number;
  readonly partitions: readonly DroppedPartition[];
}

export interface DroppedCommitsRepair {
  readonly partitions: readonly DroppedPartition[];
  /**
   * set when the read model still holds the dropped commits as applied from
   * the copy before the restore
   */
  readonly applied?: { readonly restoredMax: number; readonly copyMax: number };
}

export interface RepairPartitionOptions {
  /** where a full rebuild's sweep starts, should the repair need one */
  readonly since: number;
  readonly admits: (key: string) => boolean;
  readonly signal: AbortSignal;
}

interface KeptKey {
  record: AppliedRecord | null;
  file: FileOwnership | undefined;
}

/** an owed file is fetched only from serve, so offline it stays owed */
export class OwedContentOfflineError extends Error {
  constructor() {
    super(
      "This data has not been fetched from serve yet, and the checkout is offline. It is fetched once serve is reachable again.",
    );
    this.name = "OwedContentOfflineError";
  }
}

/**
 * another writer still writes the checkout, and this recovery would have to
 * rebuild it whole or walk it unbounded, under that writer's feet; the next
 * command retries once it is quiet
 */
export class RecoveryDeferredError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "RecoveryDeferredError";
  }
}

/** a queued write's content is not here yet: recovery waits, never rebuilds */
export class PendingContentUnavailableError extends RecoveryDeferredError {
  constructor(names: readonly string[]) {
    super(
      `the content queued offline for ${
        names.join(", ")
      } is not in this checkout`,
    );
    this.name = "PendingContentUnavailableError";
  }
}

function othersWrite(options: RecoverOptions): boolean {
  const own = writerInstance();
  return (options.liveInstances ?? []).some((token) => token !== own);
}

interface NameHistory {
  readonly base: PartitionBase;
  /** only those with an op on a scoped name */
  readonly commits: readonly Commit[];
  /** the last seq read, whether or not its commit touched a scoped name */
  readonly reached: number;
}

interface ScanResult {
  /** files no commit owns that the sweep removes */
  readonly unowned: readonly { readonly key: string; readonly path: string }[];
  readonly changed: readonly string[];
  /** every listed key, in both spellings */
  readonly listed: ReadonlySet<string>;
}

export class SqliteReadModel implements ReadModel {
  readonly #commitStore: CommitStore;
  readonly #chunkStore: ChunkStore;
  readonly #cacheRoot: (namespace: string) => string;
  readonly #stateDir: string;
  readonly #os: typeof Deno.build.os;
  readonly #pageSize: number;
  readonly #recoverySliceMs: number;
  readonly #stageEntries: number;
  readonly #catalogNames: number;
  readonly #sweepCheckpointMs: number;
  readonly #doneFlushMs: number;
  readonly #writeWindow: number;
  readonly #catalog: ReadModelCatalog;
  readonly #state: ReadModelState;
  readonly #writeBatch: () => DurableWriteBatch;
  readonly #bootIdentity: () => Promise<string | undefined>;
  readonly #referencedChunks: (
    namespace: string,
    hashes: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  readonly #clock: () => Date;
  #atRiskListedAt: number | undefined;
  readonly #recordsWrittenFiles: boolean;
  /**
   * written-file records a base load or hydrate holds back to land in one
   * transaction, instead of one per file
   */
  #writtenBuffer: WrittenFile[] | undefined;
  readonly #rename: (from: string, to: string) => Promise<void>;
  readonly #readDir: (dir: string) => AsyncIterable<Deno.DirEntry>;
  readonly #syncDirectory: (dir: string) => Promise<void>;
  readonly #syncFile: (path: string) => Promise<void>;
  readonly #atRiskCopyBytes: number;
  readonly #netReplay: boolean;
  readonly #baseNetMinCommits: number;
  readonly #pooledWrites: number;
  readonly #onPoolDrain: (() => void) | undefined;
  readonly #follower: boolean;
  readonly #writerInstance: string | undefined;
  readonly #holdsOwnWork: ((commit: Commit) => boolean) | undefined;
  readonly #ownFiles: OwnFiles | undefined;
  #trustsOwnFiles = false;
  /**
   * folded paths a catch-up changed: they may no longer hold what this process
   * wrote, so its later commits do, until its files are settled at a feed's end
   */
  readonly #rewrittenPaths = new Set<string>();
  /** as if every path were rewritten: a replay, a base or a recovery */
  #rewroteAnyPath = false;
  readonly #queuedOverlay:
    | ((namespace: string) => Promise<QueuedOverlay[]>)
    | undefined;
  readonly #ownWorkApplied: ((commit: Commit) => void) | undefined;
  readonly #liveWriters:
    | (() => Promise<ReadonlyMap<string, string>>)
    | undefined;
  #othersWork: readonly { scope: TouchedScope; commits: string }[] = [];
  readonly #targetedShare: number;
  readonly #targetedCommitsCeiling: number;
  readonly #lazyModelFiles: boolean;
  readonly #offline: () => boolean;
  /**
   * set while recover replays: it puts back every file, so no commit is taken
   * for work the files hold; a root waiting on the recovery counts as open
   */
  #recovering = false;
  /** set while a full rebuild runs, so its phases report how far they are */
  #progress?: (phase: string, detail: string, fraction?: number) => void;
  readonly #recordsChanged:
    | ((namespace: string, keys: readonly string[]) => Promise<void>)
    | undefined;
  #rewritten: Map<string, string | undefined> | undefined;
  /**
   * only the first change in a catch-up can replace what the checkout held, so
   * only it records a base
   */
  #catchUpTouched: Set<string> | undefined;
  #pageChanges: Map<string, Set<string>> | undefined;
  readonly #checkout: ReadModelCheckout | undefined;
  readonly #forcedFolding: SpellingFolding | undefined;
  #probedFolding: SpellingFolding | undefined;
  readonly #rootFolding = new Map<string, SpellingFolding>();
  readonly #warnedReserved = new Set<string>();
  /**
   * The files this exclusive section wrote, removed, or guarded already:
   * the guard never hashes one twice, nor one this section wrote.
   */
  readonly #guarded = new Set<string>();
  /**
   * set when this section replays commits over files it did not write (after a
   * reset, or a recovery): the guard then also reads stored parts of the right
   * size and guards overwrites on storage that cannot read sizes
   */
  #replaying = false;
  #resets = 0;
  #atRiskRefused = false;
  #pageInFlight: Promise<void> | undefined;
  /** what opening the current exclusive section cost, for recovery's span */
  #sectionOpen: { lockWaitMs: number; checksMs: number } | undefined;
  #boot: string | undefined;
  #stats: CatchUpStats | undefined;
  #outsideReset = false;
  #net: NetReplayPlan | undefined;
  /**
   * set while a net catch-up from an empty checkout runs: a compacted base it
   * meets first is netted with the tail after it
   */
  #netBase = false;
  /** set while a catch-up runs over an incomplete index: config files stay put */
  #keepsConfig = false;
  /**
   * a catch-up's inline writes under way, set only for a batch that does not
   * sync; anything else on the disk that could meet one waits for it first
   */
  #pool: PooledWrite[] | undefined;
  /** the first pooled write that failed: the page then rolls back whole */
  #poolFailure: { readonly error: unknown } | undefined;
  /**
   * directories a pooled removal emptied, cleaned before the page's next put,
   * at its barrier and on its error path
   */
  readonly #pendingCleanup = new Map<string, PendingCleanup>();
  /** the page's chunk prefetch, which a write that reads a chunk waits for */
  #prefetched: Promise<unknown> | undefined;
  /**
   * chunks a read found missing during this run, never kept past it, so a
   * chunk stored later is read again by the next run
   */
  #missingChunks: Set<string> | undefined;
  /** the targets of a page's or a base load's next files, resolved ahead */
  #targets: OrderedLookahead<TargetItem, ResolvedTarget> | undefined;
  /** pages the tail net plan read, applied before the store is read again */
  #readAhead: (readonly CommitChange[])[] = [];
  readonly #paths: PathCache;
  /** set when this section reset the state, which a targeted recovery cannot build on */
  #resetInSection = false;
  /** set while a targeted recovery catches up: a compacted base sends it to full */
  #forbidBase = false;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  private constructor(
    options: SqliteReadModelOptions,
    pageSize: number,
    catalog: ReadModelCatalog,
    state: ReadModelState,
  ) {
    this.#commitStore = options.commitStore;
    this.#chunkStore = options.chunkStore;
    this.#cacheRoot = options.cacheRoot;
    this.#stateDir = options.stateDir;
    this.#os = options.os ?? Deno.build.os;
    this.#pageSize = pageSize;
    this.#recoverySliceMs = options.recoverySliceMs ?? RECOVERY_SLICE_MS;
    this.#stageEntries = options.rebuildSteps?.stageEntries ??
      BASE_STAGE_ENTRIES;
    this.#catalogNames = options.rebuildSteps?.catalogNames ??
      BASE_CATALOG_NAMES;
    this.#sweepCheckpointMs = options.rebuildSteps?.sweepCheckpointMs ??
      SWEEP_CHECKPOINT_MS;
    this.#doneFlushMs = options.rebuildSteps?.doneFlushMs ?? DONE_FLUSH_MS;
    this.#writeWindow = options.rebuildSteps?.writeWindow ?? BASE_WRITE_WINDOW;
    const checkout = options.checkout;
    this.#checkout = checkout;
    // one filter for every catalog action, from commits and the compacted base
    // alike
    this.#catalog = new ProjectedCatalog(
      catalog,
      (namespace, key) =>
        unprojectedReason(namespace, key, checkout) !== undefined,
    );
    this.#state = state;
    this.#writeBatch = options.writeBatch ??
      (() => new DurableWriteBatch({ sync: this.#boot === undefined }));
    this.#bootIdentity = options.bootIdentity ?? currentBootIdentity;
    const commitStore = options.commitStore;
    this.#referencedChunks = options.referencedChunks ??
      ((namespace, hashes) =>
        commitStore.referencedChunks(namespace, hashes, NOT_RELEASED));
    this.#clock = options.clock ?? (() => new Date());
    // Deno reports an NTFS file id as a number that loses its low bits past
    // 2^53, so it does not name one file, and SQLite cannot read it back.
    this.#recordsWrittenFiles = (options.os ?? Deno.build.os) !== "windows";
    this.#rename = options.rename ?? Deno.rename;
    this.#readDir = options.readDir ?? Deno.readDir;
    this.#syncDirectory = options.syncDirectory ?? syncDirectory;
    this.#syncFile = options.syncFile ?? syncExistingFile;
    this.#atRiskCopyBytes = options.atRiskCopyBytes ??
      DEFAULT_AT_RISK_COPY_BYTES;
    this.#netReplay = options.netReplay ?? true;
    this.#baseNetMinCommits = options.baseNetMinCommits ??
      BASE_NET_MIN_COMMITS;
    this.#pooledWrites = options.pooledWrites ?? POOLED_WRITES;
    this.#onPoolDrain = options.onPoolDrain;
    this.#follower = options.follower === true;
    this.#recordsChanged = options.recordsChanged;
    this.#writerInstance = options.writerInstance;
    this.#holdsOwnWork = options.holdsOwnWork;
    this.#ownFiles = options.ownFiles;
    this.#queuedOverlay = options.queuedOverlay;
    this.#ownWorkApplied = options.ownWorkApplied;
    this.#liveWriters = options.liveWriters;
    this.#forcedFolding = options.spellingFolding;
    this.#paths = new PathCache(
      (name, n) => this.#stats?.bump(name, n),
      options.pathFacts ?? true,
    );
    this.#targetedShare = options.targetedShare ?? MAX_TARGETED_SHARE;
    this.#targetedCommitsCeiling = options.targetedCommitsCeiling ??
      TARGETED_COMMITS_CEILING;
    this.#lazyModelFiles = options.lazyModelFiles === true;
    this.#offline = options.offline ?? (() => false);
  }

  static open(options: SqliteReadModelOptions): SqliteReadModel {
    const pageSize = options.pageSize ?? DEFAULT_READ_MODEL_PAGE_SIZE;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
      throw new Error(`pageSize must be a positive integer: ${pageSize}`);
    }
    const state = ReadModelState.open(
      join(options.stateDir, READ_MODEL_STATE_FILE),
      { pid: options.pid },
    );
    try {
      const catalog = options.catalog ??
        V3Catalog.open(join(options.stateDir, CATALOG_V3_FILE));
      return new SqliteReadModel(options, pageSize, catalog, state);
    } catch (error) {
      state.close();
      throw error;
    }
  }

  /** an unfinished full rebuild, which a later recovery resumes */
  rebuildInProgress(): boolean {
    return this.#state.rebuildInProgress() !== undefined;
  }

  cursor(): number {
    return this.#state.cursor();
  }

  /** false until a catch-up has reached the end of the feed */
  isComplete(): boolean {
    return this.#state.isComplete();
  }

  // rows may show an older point in history until a catch-up completes after a
  // reset, replay mark or partition rollback; read per request, so it takes no
  // lock section, and a closed state counts as settling
  settlingCause(): ReadModelSettlingCause | undefined {
    try {
      if (this.#state.catalogGeneration() === REPLAY_PENDING) {
        return "replay-pending";
      }
      if (this.#state.partitionRepairPending()) return "repair-pending";
      return this.#state.isComplete() ? undefined : "incomplete";
    } catch {
      return "closed";
    }
  }

  /** moves at every reset and partition rollback this instance makes */
  resetCount(): number {
    return this.#resets;
  }

  catchUp(signal: AbortSignal): Promise<CatchUpResult> {
    return this.#exclusive(
      () =>
        this.#counted("swamp.datastore.v3.readmodel.catchup", async (span) => {
          if (this.#sectionOpen !== undefined) {
            span.setAttributes({
              "swamp.datastore.v3.readmodel.lock_wait_ms":
                this.#sectionOpen.lockWaitMs,
              "swamp.datastore.v3.readmodel.open_checks_ms":
                this.#sectionOpen.checksMs,
            });
          }
          await this.#time("at_risk", () => this.#retryAtRiskCopies(signal));
          return await this.#catchUpFeed(signal, { net: true });
        }),
      signal,
    );
  }

  #time<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    return this.#stats === undefined ? fn() : this.#stats.time(phase, fn);
  }

  #timeSync<T>(phase: string, fn: () => T): T {
    return this.#stats === undefined ? fn() : this.#stats.timeSync(phase, fn);
  }

  #counted<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return withSpan(name, {}, async (span) => {
      const stats = new CatchUpStats();
      this.#stats = stats;
      const outer = this.#missingChunks;
      this.#missingChunks ??= new Set();
      try {
        return await fn(span);
      } finally {
        if (outer === undefined) {
          this.#missingChunks = undefined;
          this.#chunkStore.discardReadAhead();
        }
        this.#stats = undefined;
        span.setAttributes(stats.attributes());
        if (this.#outsideReset) {
          span.setAttributes({
            "swamp.datastore.v3.readmodel.outside_reset": 1,
          });
          this.#outsideReset = false;
        }
      }
    });
  }

  /**
   * synchronous, so a process killed before its next catch-up still replays;
   * catalog rows are kept and the replay rewrites them
   */
  markReplayPending(): void {
    this.#state.markReplayPending();
  }

  /** read before a replay, for removeNoLongerShown after it */
  shownOutputs(): ShownOutputs {
    return this.#state.shownOutputs();
  }

  // needs no writer lock: only a file still holding the content this read
  // model wrote is removed, so another writer's file at that path is left
  removeNoLongerShown(
    before: ShownOutputs,
    signal: AbortSignal,
  ): Promise<void> {
    return this.#exclusive(async () => {
      if (!this.#state.isComplete()) return;
      const now = this.#state.shownOutputs();
      const present = new Set(
        now.files.map((file) => JSON.stringify([file.namespace, file.key])),
      );
      const batch = new DurableWriteBatch();
      try {
        for (const file of before.files) {
          signal.throwIfAborted();
          if (present.has(JSON.stringify([file.namespace, file.key]))) continue;
          const path = join(
            this.#cacheRoot(file.namespace),
            ...file.key.split("/"),
          );
          if (await fileDigest(path) !== file.sha256) continue;
          await this.#removeRecord(
            file.namespace,
            file.key,
            path,
            batch,
            signal,
            NO_COMMIT,
          );
        }
        await batch.barrier();
      } finally {
        batch.discard();
      }
      const live = new Set(
        now.versions.map((v) =>
          JSON.stringify([v.namespace, v.partition, v.name, v.version])
        ),
      );
      const stale = new Map<string, CatalogAction[]>();
      for (const v of before.versions) {
        if (
          live.has(
            JSON.stringify([v.namespace, v.partition, v.name, v.version]),
          )
        ) {
          continue;
        }
        const group = JSON.stringify([v.namespace, v.partition]);
        stale.set(group, [
          ...stale.get(group) ?? [],
          { kind: "remove-version", name: v.name, version: v.version },
        ]);
      }
      if (stale.size === 0) return;
      this.#catalog.beginBatch();
      try {
        for (const [group, actions] of stale) {
          const [namespace, partition] = JSON.parse(group) as [string, string];
          const key = PartitionKey.parse(partition);
          if (key.identity.kind !== "model") continue;
          this.#catalog.apply(namespace, key, actions);
        }
        await this.#commitCatalog(signal);
      } finally {
        this.#catalog.rollbackBatch();
      }
    }, signal);
  }

  #warnOutsideReset(recorded: number, generation: number): void {
    this.#outsideReset = true;
    // On v3 only a catalog schema upgrade should get here, once.
    logger
      .warn`The query catalog was invalidated or rebuilt outside the read model (generation ${recorded}, now ${generation}), so every commit is applied again. This is expected once after a swamp upgrade; if it repeats, report it`;
  }

  /**
   * for a reader of a checkout another process writes: false at once while the
   * index is complete; otherwise waits up to lockWaitMs for the catch-up's
   * lock, then catches up itself if still incomplete
   */
  catchUpUnlessComplete(
    signal: AbortSignal,
    lockWaitMs: number,
    writerPid?: number,
  ): Promise<boolean> {
    if (this.#state.isComplete()) return Promise.resolve(false);
    return this.#exclusive(
      async () => {
        if (this.#state.isComplete()) return false;
        // the live writer left it so mid-command: its files are the newest;
        // a writer catches up in full when its command starts, so an older
        // incomplete state never carries its pid
        if (
          writerPid !== undefined &&
          this.#state.incompletePid() === writerPid
        ) {
          return false;
        }
        await this.#counted(
          "swamp.datastore.v3.readmodel.catchup",
          async () => {
            await this.#retryAtRiskCopies(signal);
            return await this.#catchUpFeed(signal, { net: true });
          },
        );
        return true;
      },
      signal,
      lockWaitMs,
    );
  }

  /**
   * replays every commit, then removes files no commit owns that the writer may
   * have written; names are judged as listed and NFC-composed since HFS+ lists
   * decomposed; run only under the writer lock. Targeted, it repairs only the
   * names and files the writer could have touched, and falls back to that full
   * replay whenever it cannot judge them
   */
  recover(namespace: string, options: RecoverOptions): Promise<string[]> {
    return this.#exclusive(
      () =>
        this.#counted("swamp.datastore.v3.readmodel.recover", async (span) => {
          // before anything is cleared, so a stopped recovery leaves the state
          options.signal.throwIfAborted();
          this.#rewroteAnyPath = true;
          const rebuild = this.#state.rebuildInProgress();
          const resuming = rebuild?.resumable === true &&
            options.entry === "interrupted_writer";
          span.setAttributes({
            "swamp.datastore.v3.readmodel.recover.entry": options.entry ??
              "unknown",
            "swamp.datastore.v3.readmodel.boot_named": this.#boot !== undefined,
            ...(this.#sectionOpen === undefined ? {} : {
              "swamp.datastore.v3.readmodel.recover.lock_wait_ms":
                this.#sectionOpen.lockWaitMs,
              "swamp.datastore.v3.readmodel.recover.open_checks_ms":
                this.#sectionOpen.checksMs,
            }),
          });
          let fallbackDetail: string | undefined;
          let fallback: RecoveryFallback | undefined = rebuild !== undefined
            ? (options.targeted === true ? "rebuild_in_progress" : undefined)
            : await this.#targetedFallback(options);
          if (rebuild === undefined && fallback === undefined) {
            try {
              const removed = await this.#recoverTargeted(
                namespace,
                options,
                span,
              );
              span.setAttributes({
                "swamp.datastore.v3.readmodel.recover.path": "targeted",
              });
              await this.#overlayQueued(namespace, options, span);
              return removed;
            } catch (error) {
              if (error instanceof PendingContentUnavailableError) throw error;
              if (!(error instanceof TargetedRecoveryFallback)) {
                if (options.signal.aborted) throw options.signal.reason;
                if (!fallsBackToFull(error)) throw error;
              }
              fallback = error instanceof TargetedRecoveryFallback
                ? error.reason
                : "error";
              fallbackDetail = errorMessage(error);
              logger
                .info`A targeted recovery could not finish (${
                errorMessage(error)
              }); rebuilding the whole read model instead`;
            }
          }
          if (othersWrite(options)) {
            throw new RecoveryDeferredError(
              `it needs the whole checkout rebuilt (${
                fallback ?? "a rebuild is in progress"
              })`,
            );
          }
          const removed = await this.#recoverFull(
            namespace,
            options,
            span,
            rebuild,
            resuming,
            fallback,
            fallbackDetail,
          );
          await this.#overlayQueued(namespace, options, span);
          return removed;
        }),
      options.signal,
    );
  }

  /**
   * never over a key another writer changed since the entry's base nor at a
   * number an applied commit holds; no applied row, so a landing replaces it
   */
  async #overlayQueued(
    namespace: string,
    options: Pick<RecoverOptions, "admits" | "signal">,
    span: Span,
  ): Promise<void> {
    if (this.#queuedOverlay === undefined) return;
    let queued: QueuedOverlay[];
    try {
      queued = await this.#queuedOverlay(namespace);
    } catch (error) {
      if (options.signal.aborted) throw error;
      logger
        .debug`Could not read this checkout's queued writes to show them after the recovery: ${error}`;
      return;
    }
    let shown = 0;
    let hidden = 0;
    let unavailable = 0;
    // a run's own stash: one a failed restore left may hold the only copy
    const undoRoot = join(this.#cacheRoot(namespace), OVERLAY_UNDO_DIR);
    const stash = join(undoRoot, crypto.randomUUID());
    try {
      for (const { commit, foreignKeys } of queued) {
        options.signal.throwIfAborted();
        const identity = commit.partition.identity;
        // a queued removal stays unseen until it lands
        if (
          identity.kind !== "model" ||
          commit.ops.some((op) => op.kind === "tombstone")
        ) {
          hidden++;
          continue;
        }
        const partition = commit.partition.toString();
        const prefix = `data/${identity.type}/${identity.id}/`;
        const nameOf = (key: string) =>
          key.startsWith(prefix)
            ? key.slice(prefix.length).split("/")[0]
            : undefined;
        const foreign = (key: string) =>
          foreignKeys === "all" || foreignKeys.has(key);
        const puts = finalKeyStates(commit).filter((change) =>
          change.put !== null
        );
        const skipped = (key: string) => !options.admits(key) || foreign(key);
        // a name is shown whole or not at all, so its files and rows agree
        const hiddenNames = new Set<string>();
        for (const op of commit.ops) {
          if (op.kind !== "data-version") continue;
          const { name, version } = op.metadata;
          if (
            this.#state.holdsLiveVersion(namespace, partition, name, version) ||
            foreign(`${prefix}${name}/latest`)
          ) {
            hiddenNames.add(name);
          }
        }
        for (const change of puts) {
          const key = change.key.toString();
          const name = nameOf(key);
          if (name !== undefined && skipped(key)) hiddenNames.add(name);
        }
        hidden += hiddenNames.size;
        const writes = puts.filter((change) => {
          const key = change.key.toString();
          const name = nameOf(key);
          return name === undefined ? !skipped(key) : !hiddenNames.has(name);
        });
        const ns = namespaceOf(namespace);
        const written: { key: string; path: string }[] = [];
        const stashed: { saved: string; path: string }[] = [];
        const batch = new DurableWriteBatch();
        try {
          for (const change of writes) {
            const content = change.put!.content;
            if (
              "blob" in content &&
              (await this.#chunkStore.missing(ns, content.blob, options.signal))
                  .length > 0
            ) {
              throw new Error(`a chunk of ${change.key} is not cached`);
            }
          }
          // new paths first, existing files last, so a failure before the last
          // leaves only new files to take back
          const targets: {
            key: string;
            path: string;
            fresh: boolean;
            content: RecordContent;
          }[] = [];
          for (const change of writes) {
            const target = await this.#targetOf(
              namespace,
              change.key,
              true,
              `queued commit ${commit.txnId}`,
            );
            if (target === undefined) continue;
            const content = change.put!.content;
            if (
              target.existing !== undefined &&
              ("inline" in content
                ? await holdsBytes(target.path, decodeBase64(content.inline))
                : await holdsSha256(target.path, change.put!.sha256))
            ) {
              continue;
            }
            targets.push({
              key: change.key.toString(),
              path: target.path,
              fresh: target.existing === undefined,
              content,
            });
          }
          targets.sort((a, b) => Number(b.fresh) - Number(a.fresh));
          for (const { key, path, fresh, content } of targets) {
            if (!fresh) {
              stashed.push({ saved: await stashOf(path, stash), path });
            }
            const absentDirectories = this.#paths.takeAbsent(path);
            await batch.write(
              path,
              "inline" in content
                ? decodeBase64(content.inline)
                : this.#chunkStore.read(ns, content.blob, options.signal),
              options.signal,
              absentDirectories === undefined ? {} : { absentDirectories },
            );
            if (fresh) written.push({ key, path });
          }
          if (targets.length > 0) await batch.barrier();
          const ops = commit.ops.filter((op) =>
            op.kind === "data-version"
              ? !hiddenNames.has(op.metadata.name)
              : !("key" in op) ||
                !hiddenNames.has(nameOf(op.key.toString()) ?? "\0")
          );
          const projection = projectCatalog(
            ops,
            (name, excluding) =>
              this.#state.greatestLiveVersion(
                namespace,
                partition,
                name,
                excluding,
              ).found,
          );
          this.#catalog.apply(namespace, commit.partition, projection.actions);
        } catch (error) {
          // new files are taken back and overwritten ones restored, abort or not
          await this.#undoOverlay(namespace, written, stashed).catch(
            (undoError) => {
              logger
                .debug`Showing ${commit.txnId} again failed, and so did taking it back: ${error}`;
              throw undoError;
            },
          );
          if (options.signal.aborted) throw error;
          unavailable++;
          logger
            .debug`Could not show ${commit.txnId}, queued for serve, again after the recovery; it lands with the next writing command: ${error}`;
          continue;
        } finally {
          batch.discard();
        }
        for (const { saved } of stashed) await removeQuietly(saved);
        shown++;
      }
    } finally {
      await removeEmptyDir(stash);
      await removeEmptyDir(undoRoot);
    }
    span.setAttributes({
      "swamp.datastore.v3.readmodel.recover.queued_shown": shown,
      "swamp.datastore.v3.readmodel.recover.queued_hidden": hidden,
      "swamp.datastore.v3.readmodel.recover.queued_unavailable": unavailable,
    });
    if (hidden + unavailable > 0) {
      logger
        .info`${
        hidden + unavailable
      } change(s) this checkout queued for serve are not shown until they land: another member's write took their version meanwhile, they remove data, or their content is not in this checkout's cache. The next command that writes to the datastore sends them.`;
    }
  }

  async #undoOverlay(
    namespace: string,
    written: readonly { key: string; path: string }[],
    stashed: readonly { saved: string; path: string }[],
  ): Promise<void> {
    const signal = AbortSignal.timeout(OVERLAY_UNDO_TIMEOUT_MS);
    const undo = new DurableWriteBatch();
    try {
      for (const { key, path } of written) {
        await this.#removeRecord(namespace, key, path, undo, signal, NO_COMMIT);
      }
      for (const { saved, path } of stashed) {
        await Deno.rename(saved, path);
        // a rename onto its own hard link leaves both names in place
        await removeQuietly(saved);
      }
      await undo.barrier();
    } finally {
      undo.discard();
    }
  }

  /**
   * run only under the behavior's lock and the writer lease; never rebuilds.
   * False, with nothing put back, while another run, which may hold no lock,
   * has uncommitted work on the data
   */
  restoreDropped(
    namespace: string,
    partition: PartitionKey,
    paths: readonly string[],
    options: RestoreDroppedOptions,
  ): Promise<boolean> {
    return this.#exclusive(
      () =>
        this.#counted(
          "swamp.datastore.v3.readmodel.restore_dropped",
          async (span) => {
            if (this.#state.rebuildInProgress() !== undefined) {
              throw new RecoveryDeferredError("a full rebuild is unfinished");
            }
            const tracking = this.#catalog.dirtyTracking?.();
            if (tracking === undefined) {
              throw new Error("the catalog keeps no dirty names");
            }
            const signal = options.signal;
            await this.#catchUpFeed(signal);
            const scope = new RecoveryScope();
            for (const path of paths) {
              if (path.split("/").includes("..")) continue;
              for (const key of await this.#keysAtOrUnder(namespace, path)) {
                if (
                  options.admits(key) && !this.#unprojected(namespace, key) &&
                  bindsTo(partition, key)
                ) {
                  scope.addKeyToCheck(namespace, key);
                }
              }
            }
            const names = scope.names();
            const markers = names.map((name) =>
              `${dataNamePrefix(name)}/latest`
            );
            for (const marker of markers) {
              scope.addKeyToCheck(namespace, marker);
            }
            const inUse = () =>
              this.#hasOpenWork(namespace, names, paths, tracking, options);
            if (await inUse()) return false;
            const held = { commits: 0 };
            const histories = [];
            for (const scoped of scope.partitions()) {
              histories.push({
                scoped,
                history: await this.#readHistory(scoped, signal, held),
              });
            }
            const keys = scope.keysToCheck().flatMap((entry) => entry.keys);
            // reading the history took time, and a read run takes no lock
            if (await inUse()) return false;
            const counts = { restored: 0 };
            const restore = async (part: readonly string[]) => {
              const expected = this.#state.expectedFiles(namespace, part);
              if (
                !await this.#restoreFiles(
                  expected,
                  {
                    syncMatching: false,
                    rethrowRefusals: true,
                    undoing: true,
                    counts,
                  },
                  signal,
                )
              ) {
                throw new Error(
                  "a file could not be put back to what its commits say",
                );
              }
            };
            // readers, some in other processes, resolve a version from the
            // marker and the catalog: both name a committed one before the
            // dropped one's files go
            const first = new Set(markers);
            await restore(keys.filter((key) => first.has(key)));
            await this.#reprojectWhole(histories, tracking, options, signal);
            await restore(keys.filter((key) => !first.has(key)));
            await this.#tellRecordsChanged(
              new Map([[namespace, new Set(keys)]]),
            );
            span.setAttributes({
              "swamp.datastore.v3.partition": partition.toString(),
              "swamp.datastore.v3.readmodel.restore_dropped.keys": keys.length,
              "swamp.datastore.v3.readmodel.restore_dropped.files_restored":
                counts.restored,
            });
            return true;
          },
        ),
      options.signal,
    );
  }

  async #reprojectWhole(
    histories: readonly {
      readonly scoped: ScopedPartition;
      readonly history: NameHistory;
    }[],
    tracking: CatalogDirtyTracking,
    options: RestoreDroppedOptions,
    signal: AbortSignal,
  ): Promise<void> {
    // readers wait on #pageInFlight until the reproject ends
    const reprojecting = Promise.withResolvers<void>();
    this.#pageInFlight = reprojecting.promise;
    try {
      for (const { scoped, history } of histories) {
        await this.#reprojectNames(
          scoped,
          history,
          tracking,
          options.admits,
          newReprojectCounts(),
          signal,
        );
      }
    } finally {
      this.#pageInFlight = undefined;
      reprojecting.resolve();
    }
  }

  /**
   * whether a name another open unit wrote holds anything, but for the dropped
   * paths, that differs from what the commits say. A unit's rows alone cannot
   * tell: they stay until it ends, long after it committed
   */
  async #hasOpenWork(
    namespace: string,
    names: readonly CatalogNameKey[],
    dropped: readonly string[],
    tracking: CatalogDirtyTracking,
    options: RestoreDroppedOptions,
  ): Promise<boolean> {
    const rows = tracking.touchedScopes().filter((row) =>
      row.namespace === namespace && row.scope !== WHOLE_CHECKOUT_SCOPE &&
      options.keeps(row)
    );
    for (const name of names) {
      const prefix = dataNamePrefix(name);
      const touched = rows.some((row) =>
        scopeCovers(row.scope, prefix) ||
        scopeKey(row.scope).startsWith(`${prefix}/`)
      );
      if (!touched) continue;
      // the marker may name the dropped version, and the restore decides it
      const keys = [...await this.#keysAtOrUnder(namespace, prefix)].filter(
        (key) =>
          key !== `${prefix}/latest` &&
          !dropped.some((path) => key === path || key.startsWith(`${path}/`)),
      );
      for (const file of this.#state.expectedFiles(namespace, keys)) {
        // expected but never fetched here
        if (
          file.expect === "present" &&
          this.#owedFile(namespace, file.record_key) !== undefined
        ) {
          continue;
        }
        const path = join(
          this.#cacheRoot(namespace),
          ...file.record_key.split("/"),
        );
        if (!await holdsExpected(path, file)) return true;
      }
    }
    return false;
  }

  /** every key a commit decided or a file on disk has at `path` or under it */
  async #keysAtOrUnder(namespace: string, path: string): Promise<Set<string>> {
    const keys = new Set(this.#state.decidedKeysAtOrUnder(namespace, path));
    const root = this.#cacheRoot(namespace);
    const walk = async (key: string): Promise<void> => {
      for await (const entry of this.#readDir(join(root, ...key.split("/")))) {
        const under = `${key}/${entry.name.normalize("NFC")}`;
        if (entry.isDirectory) await walk(under);
        else keys.add(under);
      }
    };
    try {
      if ((await Deno.lstat(join(root, ...path.split("/")))).isDirectory) {
        await walk(path);
        return keys;
      }
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound) &&
        !(error instanceof Deno.errors.NotADirectory)
      ) {
        throw error;
      }
    }
    return keys.add(path);
  }

  // a full rebuild whenever the rollback cannot be shown equal to a replay;
  // run only under the writer lock
  repairPartition(
    namespace: string,
    partition: PartitionKey,
    keep: number,
    scope: PartitionRepairScope,
    options: RepairPartitionOptions,
  ): Promise<void> {
    return this.#exclusive(
      () =>
        this.#counted(
          "swamp.datastore.v3.readmodel.repair_partition",
          async (span) => {
            options.signal.throwIfAborted();
            span.setAttributes({
              "swamp.datastore.v3.partition": partition.toString(),
              "swamp.datastore.v3.readmodel.repair_partition.keep": keep,
              "swamp.datastore.v3.readmodel.repair_partition.keys":
                scope.keys.length,
              "swamp.datastore.v3.readmodel.repair_partition.names":
                scope.names.length,
            });
            let fallback: RecoveryFallback;
            try {
              await this.#repairPartitionTargeted(
                namespace,
                partition,
                keep,
                scope,
                options,
                span,
              );
              span.setAttributes({
                "swamp.datastore.v3.readmodel.repair_partition.path":
                  "targeted",
              });
              return;
            } catch (error) {
              if (!(error instanceof TargetedRecoveryFallback)) {
                if (options.signal.aborted) throw options.signal.reason;
                if (!fallsBackToFull(error)) throw error;
              }
              fallback = error instanceof TargetedRecoveryFallback
                ? error.reason
                : "error";
              logger
                .info`Repairing partition ${partition.toString()} alone could not be shown sound (${
                errorMessage(error)
              }); rebuilding the whole read model instead`;
            }
            span.setAttributes({
              "swamp.datastore.v3.readmodel.repair_partition.path": "full",
              "swamp.datastore.v3.readmodel.repair_partition.fallback":
                fallback,
            });
            await this.#recoverFull(
              namespace,
              options,
              span,
              this.#state.rebuildInProgress(),
              false,
              fallback,
            );
          },
        ),
      options.signal,
    );
  }

  leftoversSwept(namespace: string): boolean {
    return this.#state.leftoversSwept(namespace);
  }

  markLeftoversSwept(namespace: string): void {
    this.#state.markLeftoversSwept(namespace);
  }

  addQueuedLeftovers(
    namespace: string,
    leftovers: readonly QueuedLeftover[],
  ): void {
    this.#state.addQueuedLeftovers(namespace, leftovers);
  }

  queuedLeftovers(namespace: string): QueuedLeftover[] {
    return this.#state.queuedLeftovers(namespace);
  }

  removeQueuedLeftover(namespace: string, leftover: QueuedLeftover): void {
    this.#state.removeQueuedLeftover(namespace, leftover);
  }

  bumpQueuedLeftoverTries(
    namespace: string,
    leftover: QueuedLeftover,
  ): number {
    return this.#state.bumpQueuedLeftoverTries(namespace, leftover);
  }

  tombstonedVersionsSwept(namespace: string): boolean {
    return this.#state.tombstonedVersionsSwept(namespace);
  }

  markTombstonedVersionsSwept(namespace: string): void {
    this.#state.markTombstonedVersionsSwept(namespace);
  }

  noteTombstonedLeft(namespace: string): void {
    this.#state.noteTombstonedLeft(namespace);
  }

  tombstonedLeftInWalk(namespace: string): boolean {
    return this.#state.tombstonedLeftInWalk(namespace);
  }

  setTombstonedPending(namespace: string, dir: string, pending: boolean): void {
    this.#state.setTombstonedPending(namespace, dir, pending);
  }

  tombstonedPending(namespace: string): boolean {
    return this.#state.tombstonedPending(namespace);
  }

  bumpTombstonedTries(namespace: string, dir: string): number {
    return this.#state.bumpTombstonedTries(namespace, dir);
  }

  clearTombstonedTries(namespace: string): void {
    this.#state.clearTombstonedTries(namespace);
  }

  /** a file with no ownership row is local work the retire would take too, so its directory is never a candidate */
  tombstonedVersionDirs(
    namespace: string,
    options: { readonly signal: AbortSignal; readonly until: number },
  ): Promise<{
    readonly dirs: readonly TombstonedVersionDir[];
    readonly finished: boolean;
  }> {
    return this.#exclusive(async () => {
      const root = this.#cacheRoot(namespace);
      const after = this.#state.tombstonedWalkAfter(namespace);
      // a walk from the top forgets what an earlier walk kept, which it finds again
      if (after === undefined) this.#state.clearTombstonedLeft(namespace);
      const dirs: TombstonedVersionDir[] = [];
      let saved = this.#clock().getTime();
      const walk = async (segments: string[]): Promise<boolean> => {
        options.signal.throwIfAborted();
        let entries: Deno.DirEntry[];
        try {
          entries = await Array.fromAsync(
            Deno.readDir(join(root, ...segments)),
          );
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return true;
          throw error;
        }
        entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const files = entries.filter((entry) => entry.isFile).map((entry) =>
          [...segments, entry.name].join("/")
        );
        // committed keys are files of the version directory itself; the retire
        // walks it whole, so anything else in it keeps it
        const flat = entries.every((entry) => entry.isFile);
        if (flat && files.length > 0 && !walkedPast(after, segments)) {
          const found = this.#tombstonedDir(namespace, segments, files);
          if (found !== undefined) dirs.push(found);
        }
        for (const entry of entries) {
          if (!entry.isDirectory) continue;
          const child = [...segments, entry.name];
          if (
            after !== undefined && walkedPast(after, child) &&
            !isPrefixOf(child, after)
          ) continue;
          if (!await walk(child)) return false;
          if (dataVersionDirOf(child) === undefined) continue;
          const now = this.#clock().getTime();
          if (now >= options.until) {
            this.#state.setTombstonedWalkAfter(namespace, child);
            return false;
          }
          // a cut keeps most of the walk without a write per directory
          if (now - saved >= TOMBSTONED_WALK_SAVE_MS) {
            this.#state.setTombstonedWalkAfter(namespace, child);
            saved = now;
          }
        }
        return true;
      };
      const finished = await walk(["data"]);
      // a finished walk starts again from the top, so a directory it found but
      // the retire kept is found again
      if (finished) this.#state.clearTombstonedWalk(namespace);
      return { dirs, finished };
    }, options.signal);
  }

  #tombstonedDir(
    namespace: string,
    segments: readonly string[],
    files: readonly string[],
  ): TombstonedVersionDir | undefined {
    const version = dataVersionDirOf(segments);
    if (version === undefined) return undefined;
    const rows = this.#state.ownershipOf(namespace, files);
    let owner: string | undefined;
    for (const file of files) {
      const row = rows.get(file);
      if (row === undefined || row.present) return undefined;
      // where the filesystem folds case or normalisation, a present key of
      // another spelling may be this very file
      for (
        const other of this.#state.presentKeysFoldedTo(
          namespace,
          foldSpelling(file),
        )
      ) {
        if (other !== file) return undefined;
      }
      if (owner !== undefined && row.owner !== owner) return undefined;
      owner = row.owner;
    }
    if (owner === undefined) return undefined;
    let partition: PartitionKey;
    try {
      partition = PartitionKey.parse(owner);
    } catch {
      return undefined;
    }
    return {
      partition,
      name: version.name,
      version: version.version,
      dir: segments.join("/"),
    };
  }

  /** a commit holding that number keeps it whole; a queued sibling's rows and files stay */
  retireQueuedVersion(
    namespace: string,
    partition: PartitionKey,
    retired: {
      readonly name: string;
      readonly version: number;
      readonly dir: string;
    },
    options: {
      readonly admits: (key: string) => boolean;
      readonly signal: AbortSignal;
    },
  ): Promise<number> {
    return this.#exclusive(async () => {
      const { name, version, dir } = retired;
      if (
        this.#state.holdsLiveVersion(
          namespace,
          partition.toString(),
          name,
          version,
        )
      ) {
        return 0;
      }
      // the row first: a cut between leaves files nothing lists, never a
      // listed version without its files
      this.#catalog.apply(namespace, partition, [{
        kind: "remove-version",
        name,
        version,
      }]);
      const scan = await this.#scanSince(namespace, {
        since: Number.MAX_SAFE_INTEGER,
        admits: options.admits,
        signal: options.signal,
        droppedDirs: [dir],
        owned: false,
        scopes: [dir],
      });
      const batch = new DurableWriteBatch();
      try {
        for (const { key, path } of scan.unowned) {
          await this.#removeRecord(
            namespace,
            key,
            path,
            batch,
            options.signal,
            NO_COMMIT,
          );
        }
        await batch.barrier();
      } finally {
        batch.discard();
      }
      return scan.unowned.length;
    });
  }

  /**
   * repairs the partitions dropped commits wrote, or rebuilds whole when that
   * cannot be shown equal to a rebuild; writer lock only
   */
  repairDroppedCommits(
    namespace: string,
    repair: DroppedCommitsRepair,
    options: RepairPartitionOptions,
  ): Promise<"partitions" | "full"> {
    return this.#exclusive(
      () =>
        this.#counted(
          "swamp.datastore.v3.readmodel.repair_dropped",
          async (span) => {
            options.signal.throwIfAborted();
            this.#rewroteAnyPath = true;
            span.setAttribute(
              "swamp.datastore.v3.readmodel.repair_dropped.partitions",
              repair.partitions.length,
            );
            let fallback: RecoveryFallback;
            try {
              await this.#repairDroppedTargeted(repair, options);
              span.setAttribute(
                "swamp.datastore.v3.readmodel.repair_dropped.path",
                "partitions",
              );
              return "partitions" as const;
            } catch (error) {
              if (!(error instanceof TargetedRecoveryFallback)) {
                if (options.signal.aborted) throw options.signal.reason;
                if (!fallsBackToFull(error)) throw error;
              }
              fallback = error instanceof TargetedRecoveryFallback
                ? error.reason
                : "error";
              logger
                .info`Repairing only the partitions a restore dropped commits of could not be shown sound (${
                errorMessage(error)
              }); rebuilding the whole read model instead`;
            }
            span.setAttributes({
              "swamp.datastore.v3.readmodel.repair_dropped.path": "full",
              "swamp.datastore.v3.readmodel.repair_dropped.fallback": fallback,
            });
            await this.#recoverFull(
              namespace,
              { ...options, entry: "rebuilt" },
              span,
              this.#state.rebuildInProgress(),
              false,
              fallback,
            );
            return "full" as const;
          },
        ),
      options.signal,
    );
  }

  async #repairDroppedTargeted(
    repair: DroppedCommitsRepair,
    options: RepairPartitionOptions,
  ): Promise<void> {
    const refuse = (reason: RecoveryFallback, detail: string) =>
      new TargetedRecoveryFallback(reason, detail);
    if (this.#resetInSection) {
      throw refuse("state_reset", "the read model's state was reset");
    }
    const applied = repair.applied;
    if (applied === undefined) {
      // replayed since the restore: what it lacks of the store is applied
      // first, so each partition stands at its head
      await this.#catchUpFeed(options.signal);
      if (this.#resetInSection) {
        throw refuse("state_reset", "the read model's state was reset");
      }
    } else {
      const cursor = this.#state.cursor();
      // a position past the read is a commit whose partition was not read
      if (cursor > applied.copyMax) {
        throw refuse(
          "scope_incomplete",
          `the read model applied position ${cursor}, past the ${applied.copyMax} read`,
        );
      }
      // a commit landed since the install holds a position the cursor skips
      if (
        (await this.#commitStore.changesSince(applied.restoredMax, 1))
          .length > 0
      ) {
        throw refuse(
          "head_moved",
          `the copy holds commits past position ${applied.restoredMax}`,
        );
      }
    }
    this.#state.beginDroppedTailRepair(
      applied !== undefined && this.#state.cursor() > applied.restoredMax
        ? applied.restoredMax
        : undefined,
    );
    const ordered = [...repair.partitions].sort((a, b) =>
      a.namespace === b.namespace
        ? (a.partition < b.partition ? -1 : a.partition > b.partition ? 1 : 0)
        : (a.namespace < b.namespace ? -1 : 1)
    );
    for (const dropped of ordered) {
      options.signal.throwIfAborted();
      let partition: PartitionKey;
      try {
        partition = PartitionKey.parse(dropped.partition);
      } catch {
        throw refuse(
          "partition_kind",
          `${dropped.partition} is not a partition key`,
        );
      }
      const keep =
        (await this.#commitStore.head(dropped.namespace, partition)).seq;
      await withSpan(
        "swamp.datastore.v3.readmodel.repair_partition",
        {},
        (partitionSpan) =>
          this.#repairPartitionTargeted(
            dropped.namespace,
            partition,
            keep,
            {
              keys: dropped.keys,
              names: dropped.names,
              // nothing past the store's last position is the read model's
              minCursor: dropped.minCursor ?? Number.MAX_SAFE_INTEGER,
            },
            options,
            partitionSpan,
          ),
      );
    }
    this.#state.finishDroppedTailRepair();
  }

  async #repairPartitionTargeted(
    namespace: string,
    partition: PartitionKey,
    keep: number,
    scope: PartitionRepairScope,
    options: RepairPartitionOptions,
    span: Span,
  ): Promise<void> {
    const signal = options.signal;
    const owner = partition.toString();
    const refuse = (reason: RecoveryFallback, detail: string) =>
      new TargetedRecoveryFallback(reason, detail);
    if (this.#state.rebuildInProgress() !== undefined) {
      throw refuse("rebuild_in_progress", "a full rebuild is unfinished");
    }
    // a section that reset holds nothing to roll back from
    if (this.#resetInSection) {
      throw refuse("state_reset", "the read model's state was reset");
    }
    const kind = partition.identity.kind;
    if (kind !== "model" && kind !== "run") {
      throw refuse(
        "partition_kind",
        `a ${kind} partition may share its keys with another`,
      );
    }
    if (kind === "run" && scope.names.length > 0) {
      throw refuse("partition_kind", "a run partition names data");
    }
    const head = (await this.#commitStore.head(namespace, partition)).seq;
    if (head !== keep) {
      throw refuse(
        "head_moved",
        `partition ${owner} is at seq ${head} in the copy, not ${keep}`,
      );
    }
    if (this.#state.appliedSeq(namespace, owner) < keep) {
      throw refuse(
        "seq_not_reached",
        `the read model has not applied partition ${owner} to seq ${keep}`,
      );
    }
    if (this.#state.hasStagedLoad()) {
      throw refuse("base_load_staged", "a base load is part way");
    }
    const keys = [...new Set(scope.keys)].sort();
    for (const key of keys) {
      let recordKey: RecordKey;
      try {
        recordKey = RecordKey.create(key);
      } catch {
        throw refuse("key_outside_partition", `${key} is not a record key`);
      }
      if (!keyBindsToPartition(partition, recordKey)) {
        throw refuse(
          "key_outside_partition",
          `${key} does not lie in partition ${owner}'s aggregate`,
        );
      }
      if (this.#unprojected(namespace, key)) {
        throw refuse("unprojected_key", `${key} is not projected`);
      }
    }
    for (const live of this.#state.liveRecordPartitions(namespace, keys)) {
      if (live.partition !== owner) {
        throw refuse(
          "shared_key",
          `${live.key} is live in partition ${live.partition} too`,
        );
      }
    }
    for (const key of keys) {
      const shown = this.#state.fileOwnership(namespace, key);
      if (shown !== undefined && shown.owner !== owner) {
        throw refuse(
          "shared_key",
          `${key}'s file shows partition ${shown.owner}'s put`,
        );
      }
      if (this.#pathConflictsInState(namespace, key)) {
        throw refuse(
          "path_conflict",
          `${key}'s path is a file's or directory's another key decides`,
        );
      }
    }
    await this.#foldingOf(this.#cacheRoot(namespace));
    if (!this.#foldsNothing(namespace)) {
      const alike = this.#state.keysFoldingLike(namespace, keys);
      if (alike.length > 0) {
        throw refuse(
          "folded_alias",
          `${alike[0]} folds to the spelling of a key the repair restores`,
        );
      }
    }
    const scoped = new Set(keys);
    const outside = this.#state.keysOwnedFrom(
      namespace,
      owner,
      scope.minCursor,
    ).find((key) => !scoped.has(key));
    if (outside !== undefined) {
      throw refuse(
        "scope_incomplete",
        `${outside}'s file shows a put of partition ${owner} the repair does not name`,
      );
    }
    const tracking = this.#catalog.dirtyTracking?.();
    if (scope.names.length > 0 && tracking === undefined) {
      throw refuse(
        "dirty_tracking_missing",
        "the catalog keeps no dirty names",
      );
    }
    const kept = await this.#keptState(
      namespace,
      partition,
      keep,
      keys,
      scope.names,
      signal,
    );
    span.setAttributes({
      "swamp.datastore.v3.readmodel.repair_partition.kept_commits":
        kept.commits,
    });
    // fetched before anything rolls back, so a serve refusal leaves the
    // projection as it was rather than half restored
    const blobs = [...kept.keys.values()].flatMap((state) =>
      state.file?.present === true && state.record?.blob !== undefined &&
        state.record.blob.legacyKey === undefined
        ? [state.record.blob]
        : []
    );
    if (blobs.length > 0) {
      await this.#chunkStore.prefetch(namespaceOf(namespace), blobs, signal);
    }
    signal.throwIfAborted();
    this.#resets++;
    this.#state.rollBackPartition({
      namespace,
      partition: owner,
      keep,
      records: new Map(
        [...kept.keys].map(([key, state]) => [key, state.record]),
      ),
      versions: new Map(
        scope.names.map((name) => [name, kept.replay.live.get(name) ?? []]),
      ),
      ownership: new Map(
        [...kept.keys].map(([key, state]) => [key, state.file]),
      ),
      minCursor: scope.minCursor,
    });
    const counts = { restored: 0 };
    const restored = await this.#restoreFiles(
      this.#state.expectedFiles(namespace, keys),
      { syncMatching: false, rethrowRefusals: true, counts },
      signal,
    );
    // the marker stays, and the full rebuild below resets past it
    if (!restored) {
      throw refuse(
        "restore_failed",
        "a file could not be put back to what the kept commits say",
      );
    }
    span.setAttributes({
      "swamp.datastore.v3.readmodel.repair_partition.files_restored":
        counts.restored,
    });
    if (tracking !== undefined && scope.names.length > 0) {
      const identity = partition.identity;
      if (identity.kind !== "model") {
        throw refuse("partition_kind", "only a model partition names data");
      }
      const nameKeys: CatalogNameKey[] = scope.names.map((name) => ({
        namespace,
        type: identity.type,
        modelId: identity.id,
        name,
      }));
      // readers wait on #pageInFlight until the catalog is whole again
      const reprojecting = Promise.withResolvers<void>();
      this.#pageInFlight = reprojecting.promise;
      try {
        this.#catalog.beginBatch();
        try {
          tracking.clearNames(nameKeys, options.admits);
          this.#catalog.apply(namespace, partition, kept.replay.actions);
          await this.#commitCatalog(signal);
        } finally {
          this.#catalog.rollbackBatch();
        }
      } finally {
        this.#pageInFlight = undefined;
        reprojecting.resolve();
      }
    }
    await this.#tellRecordsChanged(new Map([[namespace, new Set(keys)]]));
    this.#state.finishPartitionRepair();
  }

  /** a file or directory of another decided key already claims the path */
  #pathConflictsInState(namespace: string, key: string): boolean {
    const segments = key.split("/");
    for (let i = 1; i < segments.length; i++) {
      const prefix = segments.slice(0, i).join("/");
      if (this.#state.fileOwnership(namespace, prefix) !== undefined) {
        return true;
      }
    }
    return this.#state.decidedKeysUnder(namespace, key).length > 0;
  }

  /**
   * the scope keys' records and files and the names' catalog history as an
   * in-order replay of the store leaves them at `keep`: the compacted base a
   * fresh read model loads, then the partition's kept commits by feed position
   */
  async #keptState(
    namespace: string,
    partition: PartitionKey,
    keep: number,
    keys: readonly string[],
    names: readonly string[],
    signal: AbortSignal,
  ): Promise<{
    readonly keys: ReadonlyMap<string, KeptKey>;
    readonly replay: ReturnType<typeof catalogActionsForNames>;
    readonly commits: number;
  }> {
    const owner = partition.toString();
    const point = await this.#commitStore.compactionPoint();
    for (let attempt = 1;; attempt++) {
      signal.throwIfAborted();
      const base = await this.#commitStore.readPartitionBase(
        namespace,
        partition,
        names,
      );
      const states = new Map<string, KeptKey>();
      for (const key of keys) {
        states.set(
          key,
          await this.#baseKey(namespace, partition, key, base, point),
        );
      }
      const named = new Set(names);
      const history: Commit[] = [];
      let read = 0;
      try {
        let from = base.compactedSeq + 1;
        while (from <= keep) {
          signal.throwIfAborted();
          const page = await this.#commitStore.readPartition(
            namespace,
            partition,
            from,
            this.#pageSize,
          );
          if (page.length === 0) break;
          for (const change of page) {
            const commit = change.commit;
            if (commit.seq > keep) break;
            read++;
            for (const keyChange of finalKeyStates(commit)) {
              const key = keyChange.key.toString();
              const state = states.get(key);
              if (state === undefined) continue;
              state.record = appliedRecord(keyChange.put, commit.principal);
              const decision = decideFile(
                state.file,
                owner,
                change.cursor,
                keyChange.put !== null,
              );
              if (decision.kind !== "keep") state.file = decision.next;
            }
            if (
              named.size > 0 &&
              catalogNamesOfCommit(commit).some((name) => named.has(name))
            ) {
              history.push(commit);
              if (history.length > this.#targetedCommitsCeiling) {
                throw new TargetedRecoveryFallback(
                  "scope_too_large",
                  `more than ${this.#targetedCommitsCeiling} commits of the repaired names to hold`,
                );
              }
            }
          }
          const last = page[page.length - 1].commit.seq;
          if (last >= keep || page.length < this.#pageSize) break;
          from = last + 1;
        }
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        if (attempt >= BASE_READ_ATTEMPTS) {
          throw new TargetedRecoveryFallback(
            "base_compacted",
            `partition ${owner} kept being compacted while its history was read`,
          );
        }
        continue;
      }
      return {
        keys: states,
        replay: catalogActionsForNames(base, history, named),
        commits: read,
      };
    }
  }

  /**
   * what a base load gives a scope key before any kept commit applies: the
   * base's file row and record, which a replay stages as they are
   */
  async #baseKey(
    namespace: string,
    partition: PartitionKey,
    key: string,
    base: PartitionBase,
    point: number,
  ): Promise<KeptKey> {
    const owner = partition.toString();
    const read = this.#commitStore.baseFileOwnership;
    if (read === undefined) {
      throw new TargetedRecoveryFallback(
        "base_held",
        "the commit store cannot say what its base shows",
      );
    }
    const file = await read.call(this.#commitStore, namespace, key);
    const record = base.compactedSeq === 0
      ? undefined
      : await this.#commitStore.readBaseRecord(namespace, partition, key);
    if (file !== undefined && (file.owner !== owner || file.mark > point)) {
      throw new TargetedRecoveryFallback(
        "base_held",
        `the base shows ${key} at another partition's put or past its point`,
      );
    }
    // a base row for a put with no record of it, or the reverse, is not what
    // a replay builds from
    if ((file?.present === true) !== (record !== undefined)) {
      throw new TargetedRecoveryFallback(
        "base_held",
        `the base's file and record of ${key} disagree`,
      );
    }
    return {
      record: record === undefined ? null : withAccess(
        "blob" in record.content
          ? { sha256: record.sha256, blob: record.content.blob }
          : { sha256: record.sha256 },
        record.access,
      ),
      file,
    };
  }

  async #recoverFull(
    namespace: string,
    options: RecoverOptions,
    span: Span,
    rebuild:
      | {
        readonly resumable: boolean;
        readonly since: number;
        readonly reason?: RebuildReason;
      }
      | undefined,
    resuming: boolean,
    fallback: RecoveryFallback | undefined,
    fallbackDetail?: string,
  ): Promise<string[]> {
    // a targeted attempt stopped just now must not clear the catalog
    options.signal.throwIfAborted();
    // the earlier start, so the sweep still reaches what the first
    // interrupted writer left
    const since = resuming
      ? Math.min(rebuild!.since, options.since)
      : options.since;
    span.setAttributes({
      "swamp.datastore.v3.readmodel.recover.path": resuming
        ? "resumed"
        : "full",
      ...(fallback === undefined
        ? {}
        : { "swamp.datastore.v3.readmodel.recover.fallback": fallback }),
    });
    // a rebuild started again keeps the reason the first one gave
    const why: RebuildReason = rebuild?.reason !== undefined &&
        (fallback === undefined || fallback === "rebuild_in_progress")
      ? rebuild.reason
      : {
        // an entry that always rebuilds in full is the reason, not the fallback
        reason: fallback === "entry" && options.entry !== undefined
          ? options.entry
          : fallback ?? "unknown",
        ...(fallbackDetail === undefined ? {} : { detail: fallbackDetail }),
      };
    span.setAttribute(
      "swamp.datastore.v3.readmodel.recover.reason",
      why.reason,
    );
    if (resuming) {
      if (why.reason === "view_change") {
        logger
          .info`Resuming the local read model rebuild (started because this checkout now reads the datastore through another view)`;
      } else if (why.reason === "rebuilt") {
        logger
          .info`Resuming the local read model rebuild (started because a restore of the datastore dropped commits it was built from)`;
      } else {
        logger
          .info`Resuming the local read model rebuild (started because ${why.reason})`;
      }
    } else {
      if (why.reason === "view_change") {
        logger
          .warn`Rebuilding the local read model because this checkout now reads the datastore through another view; a command cut short resumes it`;
      } else if (why.reason === "rebuilt") {
        logger
          .warn`Rebuilding the local read model because a restore of the datastore dropped commits it was built from; a command cut short resumes it`;
      } else if (why.detail === undefined) {
        logger
          .warn`Rebuilding the local read model because ${why.reason}; a command cut short resumes it`;
      } else {
        logger
          .warn`Rebuilding the local read model because ${why.reason}: ${why.detail}; a command cut short resumes it`;
      }
      // Every namespace's rows are judged by this checkout's filter: the
      // replay below rebuilds every namespace, and a checkout writes one.
      const generation = await this.#clearCatalog(
        options.admits,
        options.signal,
      );
      this.#reset(generation);
      this.#catalog.markPopulated(generation);
      this.#state.markRebuildStarted(
        options.entry === "interrupted_writer",
        options.since,
        why,
      );
    }
    const progress = new RebuildProgress((line) => logger.info`${line}`);
    this.#progress = (phase, detail, fraction) =>
      progress.report(phase, detail, fraction);
    try {
      return await this.#rebuildFrom(namespace, options, since, resuming);
    } finally {
      this.#progress = undefined;
    }
  }

  async #rebuildFrom(
    namespace: string,
    options: RecoverOptions,
    since: number,
    resuming: boolean,
  ): Promise<string[]> {
    // a resumed rebuild replays as the run it continues did
    if (resuming) this.#replaying = true;
    await withSpan(
      "swamp.datastore.v3.readmodel.recover.at_risk",
      {},
      () => this.#retryAtRiskCopies(options.signal),
    );
    this.#recovering = true;
    try {
      await withSpan(
        "swamp.datastore.v3.readmodel.recover.replay",
        {},
        () => this.#catchUpFeed(options.signal),
      );
    } finally {
      this.#recovering = false;
    }
    const removed = await withSpan(
      "swamp.datastore.v3.readmodel.recover.sweep",
      {},
      () =>
        this.#sweepUnowned(namespace, {
          ...options,
          since,
          resumable: true,
        }),
    );
    this.#catalog.dirtyTracking?.()?.forgetAllDirty();
    this.#state.clearRebuild();
    return removed;
  }

  /** undefined when a targeted recovery can be judged safe to run */
  async #targetedFallback(
    options: RecoverOptions,
  ): Promise<RecoveryFallback | undefined> {
    if (options.targeted !== true) return "not_requested";
    if (options.entry === "view_change" || options.entry === "rebuilt") {
      return "entry";
    }
    const tracking = this.#catalog.dirtyTracking?.();
    const trackedSince = tracking?.dirtyTrackingSince();
    if (tracking === undefined || trackedSince === undefined) {
      return "dirty_tracking_missing";
    }
    if (trackedSince >= options.since - DIRTY_TRACKING_MARGIN_MS) {
      return "dirty_tracking_recent";
    }
    if (tracking.fullRecoveryRequired()) return "full_recovery_required";
    // a state never loaded resets in this section too
    if (this.#resetInSection) {
      return "state_reset";
    }
    if (await this.#commitStore.compactionPoint() > this.#state.cursor()) {
      return "behind_compaction";
    }
    return undefined;
  }

  /**
   * idempotent and writes no rebuild marker: stopped part way, finished
   * partitions are whole with their dirty names forgotten, and running it
   * again repairs the rest
   */
  async #recoverTargeted(
    namespace: string,
    options: RecoverOptions,
    span: Span,
  ): Promise<string[]> {
    const tracking = this.#catalog.dirtyTracking?.();
    if (tracking === undefined) {
      throw new TargetedRecoveryFallback(
        "dirty_tracking_missing",
        "the catalog keeps no dirty names",
      );
    }
    const signal = options.signal;
    await this.#retryAtRiskCopies(signal);
    this.#recovering = true;
    this.#forbidBase = true;
    try {
      await withSpan(
        "swamp.datastore.v3.readmodel.recover.catch_up",
        {},
        () => this.#catchUpFeed(signal),
      );
    } finally {
      this.#recovering = false;
      this.#forbidBase = false;
    }
    const scanStarted = performance.now();
    const allRows = tracking.touchedScopes();
    const live = new Set(options.liveInstances ?? []);
    const dead = options.deadInstances === undefined
      ? undefined
      : new Set(options.deadInstances);
    const pending = options.pending;
    const marked =
      pending === undefined || options.markedInstances === undefined
        ? undefined
        : new Set(options.markedInstances);
    const seen = new Set(allRows.map((row) => row.instance));
    if (marked !== undefined && options.markedNow !== undefined) {
      for (const token of await options.markedNow()) marked.add(token);
    }
    // with the outbox read, a writer no marker names has ended and its queued
    // writes are judged key by key; an unnamed or newly seen one may be live
    const keptRows = (rows: readonly TouchedScope[]) =>
      rows.filter((row) =>
        marked !== undefined
          ? !(dead?.has(row.instance) ?? false) &&
            (live.has(row.instance) || row.instance === "" ||
              !seen.has(row.instance) || marked.has(row.instance))
          : dead === undefined
          ? live.has(row.instance)
          : !dead.has(row.instance)
      );
    const covers = (
      rows: readonly TouchedScope[],
      namespace: string,
      key: string,
    ) =>
      rows.some((row) =>
        row.namespace === namespace &&
        (scopeCovers(row.scope, key) ||
          scopeKey(row.scope).startsWith(`${key}/`))
      );
    const keptScopes = keptRows(allRows);
    const deadRows = allRows.filter((row) =>
      row.namespace === namespace &&
      (options.instance === undefined || row.instance === options.instance)
    );
    const deadDirs = options.droppedDirs ?? [];
    const queued = marked === undefined ? undefined : pending;
    const pendingScope: PendingScope | undefined = queued === undefined
      ? undefined
      : {
        key: (ns, key) => pendingChangeOf(queued, ns, key) !== undefined,
        name: (ns, prefix) => queued.hasName(ns, prefix),
      };
    const scope = new RecoveryScope(
      (ns, key) => covers(keptScopes, ns, key),
      (ns, key) =>
        covers(deadRows, ns, key) ||
        (ns === namespace && deadDirs.some((dir) => scopeCovers(dir, key))),
      pendingScope,
    );
    const dirty = tracking.dirtyNames();
    this.#judgeNameShare([
      ...dirty,
      ...(options.droppedDirs ?? []).flatMap((dir) => {
        const name = dataNameOfKey(dir);
        return name === undefined ? [] : [{ namespace, ...name }];
      }),
    ]);
    const touchedRows = allRows.filter((row) =>
      row.namespace === namespace &&
      (options.instance === undefined || row.instance === options.instance)
    );
    let boundedWalk: readonly string[] | undefined;
    const scanned = await withSpan(
      "swamp.datastore.v3.readmodel.recover.scan",
      {},
      async (scanSpan) => {
        const bounded = await this.#boundedScopes(
          namespace,
          options,
          tracking,
          dirty,
          touchedRows,
        );
        if (bounded === undefined && othersWrite(options)) {
          throw new RecoveryDeferredError(
            "the interrupted writer's scopes cannot be bounded",
          );
        }
        const boundedAttributes = {
          "swamp.datastore.v3.readmodel.recover.bounded": bounded !== undefined,
          ...(bounded === undefined ? {} : {
            "swamp.datastore.v3.readmodel.recover.walked_scopes":
              bounded.walk.length,
          }),
        };
        scanSpan.setAttributes(boundedAttributes);
        span.setAttributes(boundedAttributes);
        const scan = await this.#scanSince(namespace, {
          ...options,
          owned: true,
          ...(bounded === undefined ? {} : { scopes: bounded.walk }),
        });
        for (const name of dirty) scope.addName(name, { others: true });
        for (const name of bounded?.names ?? []) scope.addName(name);
        for (const dir of options.droppedDirs ?? []) {
          const name = dataNameOfKey(dir);
          if (name !== undefined) scope.addName({ namespace, ...name });
        }
        const listing = new TimeSlice(signal, this.#recoverySliceMs);
        for (const { key, path } of scan.unowned) {
          if (listing.over) await listing.next();
          scope.addRemoval(namespace, key, path);
        }
        for (const key of scan.changed) {
          if (listing.over) await listing.next();
          scope.addKeyToCheck(namespace, key);
        }
        const missing = await this.#missingKeys(
          namespace,
          scan,
          options,
          bounded?.missing,
        );
        for (const key of missing) scope.addKeyToCheck(namespace, key);
        // checked first, as rewriting files one by one is what costs
        const suspect = scan.changed.length + scan.unowned.length +
          missing.length;
        const present = this.#state.presentKeyCount(namespace);
        if (
          suspect > TARGETED_FILES_FLOOR &&
          suspect > this.#targetedShare * Math.max(present, 1)
        ) {
          throw new TargetedRecoveryFallback(
            "scope_too_large",
            `${suspect} files changed, appeared or went missing against ${present} the read model owns`,
          );
        }
        if (scope.unscopable !== undefined) {
          throw new TargetedRecoveryFallback(
            "unknown_name",
            `a touched name has no model partition: ${scope.unscopable}`,
          );
        }
        const slice = new TimeSlice(signal, this.#recoverySliceMs);
        if (bounded === undefined) {
          // every file of a touched name a commit decided, whatever its mtime
          for (const name of scope.names()) {
            if (slice.over) await slice.next();
            for (
              const key of this.#state.decidedKeysUnder(
                name.namespace,
                dataNamePrefix(name),
              )
            ) {
              scope.addKeyToCheck(name.namespace, key);
            }
            // a queued file the writer removed is on no disk and in no state
            for (const key of queued?.keysOf(name.namespace) ?? []) {
              if (key.startsWith(`${dataNamePrefix(name)}/`)) {
                scope.addKeyToCheck(name.namespace, key);
              }
            }
          }
        } else {
          // every file a commit decided where the writer wrote, whatever its
          // mtime
          for (const walked of outermostScopes(bounded.walk)) {
            if (slice.over) await slice.next();
            for (
              const key of this.#state.decidedKeysAtOrUnder(namespace, walked)
            ) {
              scope.addKeyToCheck(namespace, key);
            }
          }
          for (const key of queued?.keysOf(namespace) ?? []) {
            if (bounded.walk.some((walked) => scopeCovers(walked, key))) {
              scope.addKeyToCheck(namespace, key);
            }
          }
        }
        boundedWalk = bounded?.walk;
        // a reprojected name's marker must name a version its files still hold
        if (queued !== undefined) {
          for (const name of scope.names()) {
            scope.addMarkerToCheck(
              name.namespace,
              `${dataNamePrefix(name)}/latest`,
            );
          }
        }
        this.#judgeNameShare(scope.names());
        scanSpan.setAttributes({
          "swamp.datastore.v3.readmodel.recover.files_listed": scan.listed.size,
          ...listedPerSubdir(scan.listed),
        });
        return scan;
      },
    );
    const histories = await withSpan(
      "swamp.datastore.v3.readmodel.recover.history",
      {},
      async () => {
        const histories: {
          scoped: ScopedPartition;
          history: NameHistory;
        }[] = [];
        const held = { commits: 0 };
        const slice = new TimeSlice(signal, this.#recoverySliceMs);
        for (const scoped of scope.partitions()) {
          signal.throwIfAborted();
          if (slice.over) await slice.next();
          const history = await this.#readHistory(scoped, signal, held);
          histories.push({ scoped, history });
          // a tombstone of a key no commit owned yet leaves no state row, and
          // a replay removes whatever file sits there
          const names = new Set(scoped.names);
          for (const commit of history.commits) {
            for (const op of commit.ops) {
              if (op.kind !== "tombstone") continue;
              const key = op.key.toString();
              const name = dataNameOfKey(key)?.name;
              // bounded, only where the writer wrote can a file sit there
              if (
                name !== undefined && names.has(name) &&
                (boundedWalk === undefined ||
                  boundedWalk.some((walked) => scopeCovers(walked, key)))
              ) {
                scope.addKeyToCheck(scoped.namespace, key);
              }
            }
          }
        }
        return histories;
      },
    );
    const scanMs = Math.round(performance.now() - scanStarted);
    // what a live writer covers is its own to land or to leave for its own
    // recovery: this writer's marker and rows stay until the checkout is free
    if (scope.leftToLiveWriters) {
      throw new RecoveryDeferredError(
        "a live writer has journaled where the interrupted writer wrote",
      );
    }
    const stillOthers = (namespace: string, key: string) =>
      covers(keptRows(tracking.touchedScopes()), namespace, key);
    const unavailable = new Set<string>();
    const removed = await withSpan(
      "swamp.datastore.v3.readmodel.recover.restore",
      {},
      async (restoreSpan) => {
        const removed: string[] = [];
        const batch = new DurableWriteBatch();
        try {
          for (const removal of scope.removals()) {
            // a writer journals before it writes: read again just before
            if (stillOthers(removal.namespace, removal.key)) {
              throw new RecoveryDeferredError(
                "a live writer started writing where the interrupted writer wrote",
              );
            }
            await this.#removeRecord(
              removal.namespace,
              removal.key,
              removal.path,
              batch,
              signal,
              NO_COMMIT,
            );
            removed.push(removal.key);
          }
          await batch.barrier();
        } finally {
          batch.discard();
        }
        const counts = { restored: 0 };
        let filesRead = 0;
        const slice = new TimeSlice(signal, this.#recoverySliceMs);
        for (const { namespace: ns, keys } of scope.keysToCheck()) {
          if (slice.over) await slice.next();
          if (keys.some((key) => stillOthers(ns, key))) {
            throw new RecoveryDeferredError(
              "a live writer started writing where the interrupted writer wrote",
            );
          }
          const expected = this.#state.expectedFiles(ns, keys);
          filesRead += expected.length;
          if (
            !await this.#restoreFiles(
              expected,
              { syncMatching: false, rethrowRefusals: true, counts },
              signal,
            )
          ) {
            throw new TargetedRecoveryFallback(
              "restore_failed",
              "a file could not be put back to what the read model applied",
            );
          }
        }
        for (const { namespace: ns, keys } of scope.pendingKeys()) {
          if (slice.over) await slice.next();
          if (keys.some((key) => stillOthers(ns, key))) {
            throw new RecoveryDeferredError(
              "a live writer started writing where the interrupted writer wrote",
            );
          }
          // one the read model applied is put back to that, whatever is queued
          const applied = this.#state.expectedFiles(ns, keys)
            .filter((file) => file.expect === "present");
          filesRead += keys.length;
          if (
            !await this.#restoreFiles(
              applied,
              { syncMatching: false, rethrowRefusals: true, counts },
              signal,
            )
          ) {
            throw new TargetedRecoveryFallback(
              "restore_failed",
              "a file could not be put back to what the read model applied",
            );
          }
          const owned = new Set(applied.map((file) => file.record_key));
          for (const key of keys) {
            if (owned.has(key)) continue;
            const change = pendingChangeOf(queued!, ns, key)!;
            if (!await this.#restorePending(ns, key, change, counts, signal)) {
              unavailable.add(dataNameOfKey(key)?.name ?? key);
            }
          }
        }
        restoreSpan.setAttributes({
          "swamp.datastore.v3.readmodel.recover.files_restored":
            counts.restored,
          "swamp.datastore.v3.readmodel.recover.restore.files_read": filesRead,
        });
        span.setAttributes({
          "swamp.datastore.v3.readmodel.recover.files_restored":
            counts.restored,
        });
        return removed;
      },
    );
    const reprojected = await withSpan(
      "swamp.datastore.v3.readmodel.recover.reproject",
      {},
      async (reprojectSpan) => {
        const counts = newReprojectCounts();
        // readers wait on #pageInFlight until the reproject ends
        const reprojecting = Promise.withResolvers<void>();
        this.#pageInFlight = reprojecting.promise;
        try {
          const slice = new TimeSlice(signal, this.#recoverySliceMs);
          for (const { scoped, history } of histories) {
            signal.throwIfAborted();
            if (slice.over) await slice.next();
            await this.#reprojectNames(
              scoped,
              history,
              tracking,
              options.admits,
              counts,
              signal,
            );
          }
        } finally {
          this.#pageInFlight = undefined;
          reprojecting.resolve();
        }
        reprojectSpan.setAttributes(reprojectAttributes(counts));
        return {
          historyCommits: counts.commits,
          baseNames: counts.baseNames,
        };
      },
    );
    span.setAttributes({
      "swamp.datastore.v3.readmodel.recover.dirty_names": dirty.length,
      "swamp.datastore.v3.readmodel.recover.touched_names": scope.nameCount,
      "swamp.datastore.v3.readmodel.recover.touched_partitions":
        scope.partitionCount,
      "swamp.datastore.v3.readmodel.recover.history_commits":
        reprojected.historyCommits,
      "swamp.datastore.v3.readmodel.recover.base_names": reprojected.baseNames,
      "swamp.datastore.v3.readmodel.recover.files_checked":
        scope.keysToCheckCount,
      "swamp.datastore.v3.readmodel.recover.files_removed": removed.length,
      "swamp.datastore.v3.readmodel.recover.scan_ms": scanMs,
      "swamp.datastore.v3.readmodel.recover.files_listed": scanned.listed.size,
    });
    // the names stay as the read model applied them; the marker stays too
    if (unavailable.size > 0) {
      throw new PendingContentUnavailableError([...unavailable].sort());
    }
    // a queued unit's rows stay until its entry lands, as teardown keeps them
    tracking.forgetTouched(
      touchedRows
        .filter((row) => queued === undefined || !queued.holdsUnit(row.unitId))
        .map((row) => row.id),
    );
    return removed;
  }

  /**
   * a key only a queued write holds gets the bytes that write will land, never
   * the interrupted writer's; false when those bytes are not in this checkout
   */
  async #restorePending(
    namespace: string,
    key: string,
    change: PendingChange,
    counts: { restored: number },
    signal: AbortSignal,
  ): Promise<boolean> {
    const put = change.put;
    const path = await this.#target(
      namespace,
      RecordKey.create(key),
      put !== null,
      "the check of a file a queued offline write holds",
    );
    if (path === undefined) {
      throw new TargetedRecoveryFallback(
        "restore_failed",
        `${key} cannot be checked against the write queued offline for it`,
      );
    }
    const expected: UnsyncedFile = put === null
      ? { namespace, record_key: key, expect: "absent" }
      : {
        namespace,
        record_key: key,
        expect: "present",
        sha256: put.sha256,
        owner: "",
        mark: 0,
      };
    if (await holdsExpected(path, expected)) return true;
    counts.restored++;
    const batch = new DurableWriteBatch();
    try {
      if (put === null) {
        await this.#removeRecord(
          namespace,
          key,
          path,
          batch,
          signal,
          NO_COMMIT,
        );
      } else {
        try {
          await this.#writeContent(
            namespace,
            key,
            path,
            withAccess(put.content, put.access),
            signal,
            batch,
            NO_COMMIT,
          );
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          if (!isChunkError(error) && !isNetworkFailure(error)) throw error;
          logger
            .info`The content queued offline for ${key} is not in this checkout; its recovery waits for it`;
          return false;
        }
      }
      await batch.barrier();
    } finally {
      batch.discard();
    }
    return true;
  }

  /**
   * what an unfinished writer could have touched, from the scopes writers
   * recorded before writing; undefined when they cannot be trusted
   */
  async #boundedScopes(
    namespace: string,
    options: RecoverOptions,
    tracking: CatalogDirtyTracking,
    dirty: readonly CatalogNameKey[],
    rows: readonly TouchedScope[],
  ): Promise<
    | {
      readonly walk: string[];
      readonly missing: string[];
      readonly names: CatalogNameKey[];
    }
    | undefined
  > {
    const since = tracking.touchedTrackingSince();
    if (
      options.journaled !== true || since === undefined ||
      since >= options.since - DIRTY_TRACKING_MARGIN_MS
    ) {
      return undefined;
    }
    if (rows.some((row) => row.scope === WHOLE_CHECKOUT_SCOPE)) {
      return undefined;
    }
    const nameScopes = new Set<string>();
    const walk: string[] = [...options.droppedDirs ?? []];
    const names: CatalogNameKey[] = [];
    for (const name of dirty) {
      if (name.namespace === namespace) nameScopes.add(dataNamePrefix(name));
    }
    for (const row of rows) {
      const scope = scopeKey(row.scope);
      const name = dataNameOfKey(scope);
      if (name !== undefined) {
        names.push({ namespace, ...name });
        // a writer under a name may move its latest marker or drop a version
        // without naming them, so the name is always listed too
        const prefix = dataNamePrefix({ namespace, ...name });
        nameScopes.add(prefix);
        if (scope === row.scope && scope === prefix) continue;
      }
      walk.push(scope);
    }
    for (const dir of options.droppedDirs ?? []) {
      const name = dataNameOfKey(dir);
      if (name !== undefined) names.push({ namespace, ...name });
    }
    const missing = [...walk];
    for (const prefix of nameScopes) {
      options.signal.throwIfAborted();
      const expanded = await this.#nameScope(namespace, prefix);
      for (const scope of expanded.walk) {
        walk.push(scope);
        missing.push(scope);
      }
      for (const scope of expanded.missing) missing.push(scope);
    }
    return { walk, missing, names };
  }

  /**
   * a writer under a name creates version directories, prunes whole ones and
   * appends only to the latest: one listing of the name's directory finds
   * what it could have changed without visiting every version
   */
  async #nameScope(
    namespace: string,
    prefix: string,
  ): Promise<{ readonly walk: string[]; readonly missing: string[] }> {
    const versions = new Map<string, number>();
    for (const key of this.#state.presentKeysAtOrUnder(namespace, prefix)) {
      const rest = key.slice(prefix.length + 1);
      const slash = rest.indexOf("/");
      if (slash > 0) versions.set(rest.slice(0, slash), 1);
    }
    let entries: Deno.DirEntry[] = [];
    try {
      entries = await Array.fromAsync(
        this.#readDir(join(this.#cacheRoot(namespace), ...prefix.split("/"))),
      );
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound) &&
        !(error instanceof Deno.errors.NotADirectory)
      ) {
        throw error;
      }
    }
    const walk: string[] = [];
    const listed = new Set<string>();
    for (const entry of entries) {
      if (entry.isSymlink) continue;
      const name = entry.name.normalize("NFC");
      listed.add(name);
      // a known version but the latest holds what a commit left there
      if (!entry.isDirectory || !versions.has(name)) {
        walk.push(`${prefix}/${name}`);
      }
    }
    const latest = [...versions.keys()].reduce<string | undefined>(
      (newest, version) =>
        newest === undefined || Number(version) > Number(newest)
          ? version
          : newest,
      undefined,
    );
    if (latest !== undefined) walk.push(`${prefix}/${latest}`);
    const missing = [...versions.keys()]
      .filter((version) => !listed.has(version))
      .map((version) => `${prefix}/${version}`);
    // files directly under the name, such as its latest marker
    for (const key of this.#state.presentKeysAtOrUnder(namespace, prefix)) {
      if (!key.slice(prefix.length + 1).includes("/")) missing.push(key);
    }
    return { walk, missing };
  }

  /**
   * judged before the walk on the names already known, and again after it; a
   * full replay costs every file, so many names owning few of them stay targeted
   */
  #judgeNameShare(names: readonly CatalogNameKey[]): void {
    const unique = new Map(names.map((name) => [nameIdentity(name), name]));
    const touched = unique.size;
    if (touched <= TARGETED_NAMES_FLOOR) return;
    const liveNames = this.#state.liveNameCount();
    if (touched <= this.#targetedShare * Math.max(liveNames, 1)) return;
    const prefixes = new Map<string, string[]>();
    for (const name of unique.values()) {
      const list = prefixes.get(name.namespace) ?? [];
      list.push(dataNamePrefix(name));
      prefixes.set(name.namespace, list);
    }
    let owned = 0;
    let present = 0;
    for (const [namespace, list] of prefixes) {
      owned += this.#state.presentKeyCountUnder(namespace, list);
      present += this.#state.presentKeyCount(namespace);
    }
    if (owned > this.#targetedShare * Math.max(present, 1)) {
      throw new TargetedRecoveryFallback(
        "scope_too_large",
        `${touched} data names touched against ${liveNames} the read model holds, owning ${owned} of its ${present} files`,
      );
    }
  }

  async *#presentKeysPaged(namespace: string): AsyncGenerator<string> {
    let after = "";
    for (;;) {
      const page = this.#state.presentKeysAfter(
        namespace,
        after,
        PRESENT_KEYS_PAGE,
      );
      yield* page;
      if (page.length < PRESENT_KEYS_PAGE) return;
      after = page[page.length - 1];
    }
  }

  async #missingKeys(
    namespace: string,
    scan: ScanResult,
    options: RecoverOptions,
    scopes?: readonly string[],
  ): Promise<string[]> {
    const missing: string[] = [];
    const root = this.#cacheRoot(namespace);
    const present = scopes === undefined
      ? this.#presentKeysPaged(namespace)
      : new Set(
        outermostScopes(scopes).flatMap((scope) =>
          this.#state.presentKeysAtOrUnder(namespace, scope)
        ),
      );
    const slice = new TimeSlice(options.signal, this.#recoverySliceMs);
    for await (const key of present) {
      if (slice.over) await slice.next();
      if (scan.listed.has(key) || scan.listed.has(key.normalize("NFC"))) {
        continue;
      }
      const segments = key.split("/");
      if (
        !MATERIALISED_SUBDIRS.has(segments[0]) ||
        isCheckoutLocalKey(segments) ||
        !options.admits(key) ||
        unprojectedReason(namespace, key, this.#checkout) !== undefined
      ) {
        continue;
      }
      // absent by design until hydrated, never missing
      if (this.#owedFile(namespace, key) !== undefined) continue;
      // a filesystem that folds spellings lists the file under another one
      try {
        await Deno.lstat(join(root, ...segments));
        continue;
      } catch (error) {
        if (
          !(error instanceof Deno.errors.NotFound) &&
          !(error instanceof Deno.errors.NotADirectory)
        ) {
          throw error;
        }
      }
      missing.push(key);
    }
    return missing;
  }

  /** readers wait on #pageInFlight until the clear ends */
  async #clearCatalog(
    admits: (key: string) => boolean,
    signal: AbortSignal,
  ): Promise<number> {
    if (this.#catalog.clearInSlices === undefined) {
      return this.#catalog.clear(admits);
    }
    const clearing = Promise.withResolvers<void>();
    this.#pageInFlight = clearing.promise;
    try {
      return await this.#catalog.clearInSlices(admits, async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }, this.#recoverySliceMs);
    } finally {
      this.#pageInFlight = undefined;
      clearing.resolve();
    }
  }

  #commitCatalog(signal: AbortSignal): Promise<void> {
    if (this.#catalog.commitBatchInSlices === undefined) {
      this.#catalog.commitBatch();
      return Promise.resolve();
    }
    return this.#catalog.commitBatchInSlices(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }, this.#recoverySliceMs);
  }

  /**
   * one partition's names from its compacted base and later commits up to the
   * applied seq, checked against the state, then cleared, re-projected and
   * forgotten as dirty
   */
  async #reprojectNames(
    scoped: ScopedPartition,
    { base, commits }: NameHistory,
    tracking: CatalogDirtyTracking,
    admits: (key: string) => boolean,
    counts: ReprojectCounts,
    signal: AbortSignal,
  ): Promise<void> {
    const { namespace, partition, names } = scoped;
    const identity = partition.identity;
    if (identity.kind !== "model") return;
    const key = partition.toString();
    let started = performance.now();
    const replay = catalogActionsForNames(base, commits, new Set(names));
    counts.replayMs += performance.now() - started;
    started = performance.now();
    for (const name of names) {
      const held = this.#state.liveVersionRows(namespace, key, name);
      counts.liveVersions += held.length;
      const replayed = replay.live.get(name) ?? [];
      if (!sameStoredVersions(held, replayed)) {
        throw new TargetedRecoveryFallback(
          "versions_mismatch",
          `the live versions of ${name} in partition ${key} replay differently from the read model's`,
        );
      }
    }
    counts.compareMs += performance.now() - started;
    const nameKeys: CatalogNameKey[] = names.map((name) => ({
      namespace,
      type: identity.type,
      modelId: identity.id,
      name,
    }));
    started = performance.now();
    this.#catalog.beginBatch();
    try {
      tracking.clearNames(nameKeys, admits);
      this.#catalog.apply(namespace, partition, replay.actions);
      tracking.forgetDirty(nameKeys);
      await this.#commitCatalog(signal);
    } finally {
      this.#catalog.rollbackBatch();
    }
    counts.writeMs += performance.now() - started;
    counts.actions += replay.actions.length;
    counts.commits += replay.commits;
    counts.baseNames += base.names.size;
  }

  /** checked to reach the seq the state applied */
  async #readHistory(
    scoped: ScopedPartition,
    signal: AbortSignal,
    held: { commits: number },
  ): Promise<NameHistory> {
    const key = scoped.partition.toString();
    const applied = this.#state.appliedSeq(scoped.namespace, key);
    const history = await this.#nameHistory(
      scoped.namespace,
      scoped,
      applied,
      signal,
      held,
    );
    const reached = history.reached;
    if (reached !== applied) {
      throw new TargetedRecoveryFallback(
        "seq_not_reached",
        `partition ${key} reads to seq ${reached}, but the read model applied ${applied}`,
      );
    }
    return history;
  }

  /** a commit on other names projects nothing for these, so none is kept */
  async #pageOfNames(
    namespace: string,
    partition: PartitionKey,
    from: number,
    names: ReadonlySet<string>,
  ): Promise<PartitionPageOfNames> {
    const store = this.#commitStore;
    if (store.readPartitionOfNames !== undefined) {
      return await store.readPartitionOfNames(
        namespace,
        partition,
        from,
        this.#pageSize,
        names,
      );
    }
    const page = await store.readPartition(
      namespace,
      partition,
      from,
      this.#pageSize,
    );
    return {
      changes: page.filter((change) =>
        catalogNamesOfCommit(change.commit).some((name) => names.has(name))
      ),
      seqs: page.map((change) => change.commit.seq),
    };
  }

  async #nameHistory(
    namespace: string,
    scoped: ScopedPartition,
    applied: number,
    signal: AbortSignal,
    held: { commits: number },
  ): Promise<NameHistory> {
    const names = new Set(scoped.names);
    for (let attempt = 1;; attempt++) {
      signal.throwIfAborted();
      const base = await this.#commitStore.readPartitionBase(
        namespace,
        scoped.partition,
        scoped.names,
      );
      const commits: Commit[] = [];
      let reached = base.compactedSeq;
      const heldBefore = held.commits;
      try {
        let from = base.compactedSeq + 1;
        while (from <= applied) {
          signal.throwIfAborted();
          const page = await this.#pageOfNames(
            namespace,
            scoped.partition,
            from,
            names,
          );
          for (const seq of page.seqs) {
            if (seq > applied) break;
            reached = seq;
          }
          for (const change of page.changes) {
            if (change.commit.seq > applied) break;
            commits.push(change.commit);
            if (++held.commits > this.#targetedCommitsCeiling) {
              throw new TargetedRecoveryFallback(
                "scope_too_large",
                `more than ${this.#targetedCommitsCeiling} commits of the touched names to hold`,
              );
            }
          }
          const last = page.seqs.at(-1);
          if (page.seqs.length < this.#pageSize || last === undefined) break;
          from = last + 1;
        }
        return { base, commits, reached };
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        held.commits = heldBefore;
        if (attempt >= BASE_READ_ATTEMPTS) {
          throw new TargetedRecoveryFallback(
            "base_compacted",
            `partition ${scoped.partition} kept being compacted while its history was read`,
          );
        }
      }
    }
  }

  /**
   * dirty names no outbox entry still holds are forgotten once a writer ends
   * cleanly; an entry's names stay dirty until it is found landed, so a
   * refused or abandoned entry's rows are rebuilt by the next recovery
   */
  async releaseDirtyNames(
    pending: readonly DirtyNamePin[],
    landed: (pin: DirtyNamePin) => Promise<boolean>,
    keepUnits: readonly string[] = [],
  ): Promise<void> {
    if (this.#closed) return;
    const tracking = this.#catalog.dirtyTracking?.();
    if (tracking === undefined || tracking.dirtyTrackingSince() === undefined) {
      return;
    }
    const held = new Set(
      pending.map((pin) => `${pin.partition}\0${pin.txnId}`),
    );
    const gone = new Map<string, DirtyNamePin>();
    for (const pin of tracking.dirtyPins()) {
      const id = `${pin.partition}\0${pin.txnId}`;
      if (!held.has(id)) gone.set(id, pin);
    }
    const landedPins: { partition: string; txnId: string }[] = [];
    for (const pin of gone.values()) {
      if (await landed(pin)) {
        landedPins.push({ partition: pin.partition, txnId: pin.txnId });
      }
    }
    tracking.releaseDirty(pending, landedPins, keepUnits, writerInstance());
  }

  #ensureDirtyTracking(): void {
    const tracking = this.#catalog.dirtyTracking?.();
    if (tracking === undefined) return;
    try {
      tracking.ensureDirtyTracking(this.#clock().getTime());
    } catch (error) {
      // left missing, every recovery runs in full
      logger.debug`Cannot install the catalog's dirty-name tracking: ${error}`;
    }
    try {
      tracking.ensureTouchedTracking(this.#clock().getTime());
    } catch (error) {
      // left missing, every targeted recovery walks the whole checkout
      logger
        .debug`Cannot install the catalog's touched-scope tracking: ${error}`;
    }
  }

  async #catchUpFeed(
    signal: AbortSignal,
    options: { readonly net?: boolean } = {},
  ): Promise<CatchUpResult> {
    try {
      this.#beginTrustingOwnFiles();
      this.#keepsConfig = this.#netReplay &&
        (this.#replaying || !this.#state.isComplete());
      if (options.net === true && this.#netReplay) {
        if (this.#state.cursor() === 0) {
          this.#netBase = true;
          this.#net = await this.#planNetReplay(signal);
        } else {
          this.#net = await this.#time(
            "tail_plan",
            () => this.#planTailNet(signal),
          );
        }
      }
      // a plan from the start of the feed already covers config files
      if (this.#keepsConfig && !this.#netBase) {
        this.#net = eitherPlan(await this.#planConfigNet(signal), this.#net);
      }
      return await this.#catchUpFeedNow(signal);
    } finally {
      this.#net = undefined;
      this.#netBase = false;
      this.#keepsConfig = false;
      this.#trustsOwnFiles = false;
      this.#readAhead = [];
    }
  }

  #beginTrustingOwnFiles(): void {
    if (this.#ownFiles === undefined) return;
    if (this.#replaying || !this.#state.isComplete()) {
      this.#rewroteAnyPath = true;
    }
    this.#trustsOwnFiles = !this.#rewroteAnyPath;
  }

  #noteRewritten(path: string): void {
    if (!this.#trustsOwnFiles) return;
    this.#rewrittenPaths.add(foldPath(path));
    if (this.#rewrittenPaths.size > MAX_REWRITTEN_PATHS) {
      this.#rewroteAnyPath = true;
      this.#trustsOwnFiles = false;
      this.#rewrittenPaths.clear();
    }
  }

  /**
   * undefined when the feed starts below a compaction point, which loads the
   * base instead
   */
  #planNetReplay(signal: AbortSignal): Promise<NetReplayPlan | undefined> {
    return withSpan(
      "swamp.datastore.v3.readmodel.net_plan",
      {},
      (span) => this.#readNetPlan(this.#netPlanner(), 0, signal, span),
    );
  }

  /** undefined when the feed was compacted past the cursor: the base load plans */
  #planConfigNet(signal: AbortSignal): Promise<NetReplayPlan | undefined> {
    return withSpan(
      "swamp.datastore.v3.readmodel.config_net_plan",
      {},
      (span) =>
        this.#readNetPlan(
          this.#netPlanner({ configOnly: true }),
          this.#state.cursor(),
          signal,
          span,
        ),
    );
  }

  // a store that cannot count is read as long enough, so it still nets
  async #tailAtLeast(cursor: number, commits: number): Promise<boolean> {
    const counted = await this.#commitStore.countChangesSince?.(
      cursor,
      commits,
    );
    return counted === undefined || counted >= commits;
  }

  /**
   * undefined when the feed was compacted past point meanwhile: the base then
   * loads in full
   */
  #planBaseNet(
    point: number,
    signal: AbortSignal,
    options: { readonly configOnly?: boolean } = {},
  ): Promise<NetReplayPlan | undefined> {
    return withSpan(
      options.configOnly === true
        ? "swamp.datastore.v3.readmodel.base_config_net_plan"
        : "swamp.datastore.v3.readmodel.base_net_plan",
      {},
      (span) => {
        const planner = this.#netPlanner(options);
        for (const file of this.#state.stagedFiles()) {
          planner.seed(file.namespace, file.record_key, {
            owner: file.owner,
            mark: file.mark,
            present: file.present,
          });
        }
        return this.#readNetPlan(planner, point, signal, span);
      },
    );
  }

  /**
   * a tail over files already on disk skips only writes a later write of the
   * key replaces, never a removal, and only of a key whose path holds nothing
   * the read model does not own; undefined when there is nothing to net
   */
  #planTailNet(signal: AbortSignal): Promise<NetReplayPlan | undefined> {
    return withSpan(
      "swamp.datastore.v3.readmodel.tail_net_plan",
      {},
      async (span) => {
        const tail: NetReplayCommit[] = [];
        let cursor = this.#state.cursor();
        const counted = await this.#commitStore.countChangesSince?.(
          cursor,
          TAIL_NET_MIN_COMMITS,
        );
        if (counted === undefined || counted < TAIL_NET_MIN_COMMITS) {
          return undefined;
        }
        const slice = new TimeSlice(signal, this.#recoverySliceMs);
        for (;;) {
          signal.throwIfAborted();
          if (slice.over) await slice.next();
          let page;
          try {
            page = await this.#time(
              "feed",
              () => this.#commitStore.changesSince(cursor, this.#pageSize),
            );
          } catch (error) {
            if (error instanceof CommitsCompactedError) return undefined;
            throw error;
          }
          this.#readAhead.push(page);
          for (const change of page) {
            tail.push({
              namespace: change.commit.namespace,
              partition: change.commit.partition.toString(),
              position: change.cursor,
              changes: finalKeyStates(change.commit),
            });
            cursor = change.cursor;
          }
          if (tail.length > TAIL_NET_MAX_COMMITS) return undefined;
          if (page.length < this.#pageSize) break;
        }
        span.setAttribute("swamp.datastore.v3.commits", tail.length);
        if (tail.length < 2) return undefined;
        // a write at or below a recorded mark is kept off disk skipped or not, so no seeding
        const planner = this.#netPlanner();
        for (const commit of tail) {
          if (slice.over) await slice.next();
          planner.add(commit);
        }
        const plan = await planner.finishInSlices(
          () => true,
          () => slice.over ? slice.next() : undefined,
        );
        // only a key with a write to skip is looked at on disk
        const judged = new Map<string, boolean>();
        let skippable = 0;
        for (const commit of tail) {
          if (slice.over) await slice.next();
          for (const change of commit.changes) {
            const key = change.key.toString();
            if (
              change.put === null ||
              !plan.skipsWrite(commit.namespace, key, commit.position)
            ) {
              continue;
            }
            const id = `${commit.namespace}\0${key}`;
            let owned = judged.get(id);
            if (owned === undefined) {
              owned = this.#state.fileOwnership(commit.namespace, key) !==
                  undefined || await this.#nothingAt(commit.namespace, key);
              judged.set(id, owned);
            }
            if (owned) skippable++;
          }
        }
        const skips = (namespace: string, key: string, position: number) =>
          judged.get(`${namespace}\0${key}`) === true &&
          plan.skipsWrite(namespace, key, position);
        span.setAttributes({
          "swamp.datastore.v3.bound": plan.bound,
          "swamp.datastore.v3.writes_skippable": skippable,
          "swamp.datastore.v3.writes_kept_for_prefix": plan.keptForPrefix,
        });
        if (skippable === 0) return undefined;
        return {
          ...plan,
          skipsWrite: skips,
          skipsRemoval: () => false,
        };
      },
    );
  }

  /** the owed row only while the state still shows the put it was owed for */
  #owedFile(namespace: string, key: string): OwedFile | undefined {
    const owed = this.#state.owedOf(namespace, key);
    if (owed === undefined) return undefined;
    const file = this.#state.fileOwnership(namespace, key);
    return file?.present === true && file.owner === owed.owner &&
        file.mark === owed.mark
      ? owed
      : undefined;
  }

  /** a refused or unprojected key counts as occupied: it is never netted */
  async #nothingAt(namespace: string, key: string): Promise<boolean> {
    try {
      await Deno.lstat(join(this.#cacheRoot(namespace), ...key.split("/")));
      return false;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return true;
      return false;
    }
  }

  #netPlanner(
    options: { readonly configOnly?: boolean } = {},
  ): NetReplayPlanner {
    return new NetReplayPlanner((namespace, key) =>
      (options.configOnly === true && !isManagedConfigKey(key)) ||
      unprojectedReason(namespace, key, this.#checkout) !== undefined ||
      refusedKeyReason(
          RecordKey.create(key),
          this.#cacheRoot(namespace),
          this.#stateDir,
          this.#os,
        ) !== undefined
    );
  }

  /**
   * a file the read model never showed, or one standing under another spelling,
   * is not the key's own to leave in place
   */
  async #leavableConfig(
    planner: NetReplayPlanner,
    slice: TimeSlice,
  ): Promise<Set<string>> {
    const leavable = new Set<string>();
    if (!this.#keepsConfig) return leavable;
    const shown = new Set(
      this.#state.shownConfigKeys().map((key) =>
        `${key.namespace}\0${key.record_key}`
      ),
    );
    for (const { namespace, key } of planner.managedConfigKeys()) {
      if (slice.over) await slice.next();
      const id = `${namespace}\0${key}`;
      if (
        await this.#nothingAt(namespace, key) ||
        (shown.has(id) && await this.#standsAsSpelled(namespace, key))
      ) {
        leavable.add(id);
      }
    }
    // a tail may name only one of two keys that are one file on this disk
    for (const id of shown) {
      const at = id.indexOf("\0");
      planner.note(id.slice(0, at), id.slice(at + 1));
    }
    return leavable;
  }

  async #standsAsSpelled(namespace: string, key: string): Promise<boolean> {
    const root = this.#cacheRoot(namespace);
    const path = join(root, ...key.split("/"));
    try {
      if (!(await Deno.lstat(path)).isFile) return false;
      const real = relative(
        await Deno.realPath(root),
        await Deno.realPath(path),
      );
      return real.split(SEPARATOR).join("/").normalize("NFC") ===
        key.normalize("NFC");
    } catch (error) {
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
      ) {
        return false;
      }
      throw error;
    }
  }

  async #readNetPlan(
    planner: NetReplayPlanner,
    from: number,
    signal: AbortSignal,
    span: Span,
  ): Promise<NetReplayPlan | undefined> {
    let cursor = from;
    let commits = 0;
    const slice = new TimeSlice(signal, this.#recoverySliceMs);
    for (;;) {
      signal.throwIfAborted();
      let page;
      try {
        page = await this.#commitStore.changesSince(cursor, this.#pageSize);
      } catch (error) {
        if (error instanceof CommitsCompactedError) return undefined;
        throw error;
      }
      for (const change of page) {
        if (slice.over) await slice.next();
        planner.add({
          namespace: change.commit.namespace,
          partition: change.commit.partition.toString(),
          position: change.cursor,
          changes: finalKeyStates(change.commit),
        });
        cursor = change.cursor;
        commits++;
      }
      if (page.length < this.#pageSize) break;
    }
    const absent = new Set<string>();
    for (const { namespace, segment } of planner.directories()) {
      if (slice.over) await slice.next();
      try {
        await Deno.lstat(join(this.#cacheRoot(namespace), segment));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        absent.add(`${namespace}\0${segment}`);
      }
    }
    const leavable = await this.#leavableConfig(planner, slice);
    const plan = await planner.finishInSlices(
      (namespace, segment) => absent.has(`${namespace}\0${segment}`),
      () => slice.over ? slice.next() : undefined,
      (namespace, key) => leavable.has(`${namespace}\0${key}`),
    );
    span.setAttributes({
      "swamp.datastore.v3.commits": commits,
      "swamp.datastore.v3.bound": plan.bound,
      "swamp.datastore.v3.writes_replaceable": plan.replaceable,
      "swamp.datastore.v3.writes_kept_for_prefix": plan.keptForPrefix,
      "swamp.datastore.v3.writes_kept_for_directory": plan.keptForDirectory,
    });
    return plan;
  }

  async #catchUpFeedNow(signal: AbortSignal): Promise<CatchUpResult> {
    this.#catchUpTouched = new Set();
    try {
      return await this.#catchUpFeedRun(signal);
    } finally {
      this.#catchUpTouched = undefined;
    }
  }

  /**
   * an install can fold a partition while an older commit of another holds the
   * point at 0, where the feed skips the folded commits without refusing
   */
  async #refuseFoldedAtPointZero(): Promise<void> {
    let after: string | undefined;
    do {
      const page = await this.#commitStore.readCompactedBase(
        after,
        this.#pageSize,
      );
      if (page.point !== 0) return;
      for (const entry of page.entries) {
        if (entry.kind !== "partition") return;
        const applied = this.#state.appliedSeq(
          entry.namespace,
          entry.partition,
        );
        if (applied < entry.seq) {
          throw new CommitsCompactedError(
            0,
            `Partition ${entry.partition} is folded through ${entry.seq} and applied through ${applied}`,
          );
        }
      }
      after = page.next;
    } while (after !== undefined);
  }

  async #catchUpFeedRun(signal: AbortSignal): Promise<CatchUpResult> {
    const wasComplete = this.#state.isComplete();
    let applied = 0;
    let loadedBase: number | undefined;
    const slice = new TimeSlice(signal, this.#recoverySliceMs);
    let checksBase = this.#state.cursor() === 0;
    for (;;) {
      signal.throwIfAborted();
      if (slice.over) await slice.next();
      let page;
      try {
        if (checksBase) {
          checksBase = false;
          await this.#refuseFoldedAtPointZero();
        }
        page = this.#readAhead.shift() ?? await this.#time(
          "feed",
          () =>
            this.#commitStore.changesSince(
              this.#state.cursor(),
              this.#pageSize,
            ),
        );
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        if (this.#forbidBase) {
          throw new TargetedRecoveryFallback(
            "behind_compaction",
            "the commits after the read model's cursor were compacted",
          );
        }
        // the base reconciles files with the state, which a net replay's
        // skipped writes leave ahead of them: the rest replays in full, unless
        // nothing was applied yet, then the base is netted with the tail
        this.#net = undefined;
        const net = this.#netBase && this.#state.cursor() === 0;
        this.#netBase = false;
        if (loadedBase !== undefined) {
          logger
            .info`The commit log was compacted past the base this catch-up just loaded (position ${loadedBase}, now ${error.point}); loading the newer base, keeping the files that already match it`;
        }
        await this.#loadBase(signal, net);
        loadedBase = this.#state.cursor();
        continue;
      }
      for (const part of pageParts(page)) {
        applied += await this.#time(
          "apply",
          () => this.#applyPage(part, true, signal),
        );
      }
      if (page.length < this.#pageSize) break;
    }
    await this.#time("unreadable", () => this.#retryUnreadable(signal));
    if (this.#ownFiles?.settled() === true) {
      this.#rewrittenPaths.clear();
      this.#rewroteAnyPath = false;
    }
    // The whole feed is applied: the index holds every live record. This is
    // its own transaction; a crash before it leaves the index marked
    // incomplete until the next catch-up, which only delays reads.
    if (!wasComplete || applied > 0 || loadedBase !== undefined) {
      this.#timeSync("complete", () => this.#state.markComplete());
    }
    return { applied, cursor: this.#state.cursor() };
  }

  async #sweepUnowned(
    namespace: string,
    options: {
      readonly since: number;
      readonly admits: (key: string) => boolean;
      readonly signal: AbortSignal;
      readonly droppedDirs?: readonly string[];
      /** a full rebuild's sweep, which removes as it walks and keeps its place */
      readonly resumable?: boolean;
    },
  ): Promise<string[]> {
    if (options.resumable === true) {
      return await this.#sweepResumably(namespace, options);
    }
    const { unowned } = await this.#scanSince(namespace, {
      ...options,
      owned: false,
    });
    const removed: string[] = [];
    const batch = new DurableWriteBatch();
    try {
      for (const { key, path } of unowned) {
        await this.#removeRecord(
          namespace,
          key,
          path,
          batch,
          options.signal,
          NO_COMMIT,
        );
        removed.push(key);
      }
      await batch.barrier();
    } finally {
      batch.discard();
    }
    return removed;
  }

  /**
   * walks in name order, removing each unowned file as it is found, and keeps
   * the last directory walked whole once its removals are durable; whether a
   * file is unowned turns on its own spellings alone, so the order is free
   */
  async #sweepResumably(
    namespace: string,
    options: {
      readonly since: number;
      readonly admits: (key: string) => boolean;
      readonly signal: AbortSignal;
      readonly droppedDirs?: readonly string[];
    },
  ): Promise<string[]> {
    const after = this.#state.sweepCheckpoint();
    if (after !== undefined) {
      logger.info`Resuming the read model rebuild's sweep after ${
        after.join("/")
      }`;
    }
    const isUnowned = this.#unownedJudge(namespace, options);
    const removed: string[] = [];
    let checked = 0;
    let walked: string[] | undefined;
    let kept = performance.now();
    const batch = new DurableWriteBatch();
    try {
      await this.#forEachMaterialisedFile(
        namespace,
        options.admits,
        options.signal,
        async (key, path, spellings) => {
          checked++;
          if (await isUnowned(key, path, spellings)) {
            await this.#removeRecord(
              namespace,
              key,
              path,
              batch,
              options.signal,
              NO_COMMIT,
            );
            removed.push(key);
          }
          this.#progress?.(
            "sweeping files no commit owns",
            `${checked} files checked, ${removed.length} removed`,
          );
          return true;
        },
        undefined,
        {
          ...(after === undefined ? {} : { after }),
          completed: async (segments) => {
            walked = [...segments];
            if (performance.now() - kept < this.#sweepCheckpointMs) return;
            await batch.barrier();
            this.#state.setSweepCheckpoint(walked);
            kept = performance.now();
          },
        },
      );
      await batch.barrier();
    } finally {
      batch.discard();
    }
    return removed;
  }

  /** whether a walked file is one no commit owns that the sweep removes */
  #unownedJudge(
    namespace: string,
    options: {
      readonly since: number;
      readonly droppedDirs?: readonly string[];
    },
  ): (
    key: string,
    path: string,
    spellings: readonly string[],
  ) => Promise<boolean> {
    const droppedDirs = new Set(options.droppedDirs);
    // One lookup per ancestor, so a unit that created many versions does
    // not make the walk quadratic.
    const inDroppedDir = (segments: readonly string[]) => {
      for (let depth = segments.length - 1; depth > 0; depth--) {
        if (droppedDirs.has(segments.slice(0, depth).join("/"))) return true;
      }
      return false;
    };
    return async (key, path, spellings) => {
      if (
        spellings.some((spelling) =>
          this.#state.fileOwnership(namespace, spelling)?.present === true
        )
      ) {
        return false;
      }
      const segments = key.split("/");
      const composed = spellings[spellings.length - 1].split("/");
      if (!inDroppedDir(segments) && !inDroppedDir(composed)) {
        const modified = (await Deno.lstat(path)).mtime?.getTime();
        if (modified === undefined || modified < options.since) return false;
      }
      return true;
    };
  }

  /**
   * one walk: files no commit owns modified at or after since or in a dropped
   * directory, and with owned, owned files modified since; the walk finishes
   * before anything is removed
   */
  async #scanSince(
    namespace: string,
    options: {
      readonly since: number;
      readonly admits: (key: string) => boolean;
      readonly signal: AbortSignal;
      readonly droppedDirs?: readonly string[];
      readonly owned: boolean;
      /** record keys to walk under instead of every materialised file */
      readonly scopes?: readonly string[];
    },
  ): Promise<ScanResult> {
    const unowned: { key: string; path: string }[] = [];
    const changed: string[] = [];
    const listed = new Set<string>();
    const droppedDirs = new Set(options.droppedDirs);
    // One lookup per ancestor, so a unit that created many versions does
    // not make the walk quadratic.
    const inDroppedDir = (segments: readonly string[]) => {
      for (let depth = segments.length - 1; depth > 0; depth--) {
        if (droppedDirs.has(segments.slice(0, depth).join("/"))) return true;
      }
      return false;
    };
    const classify = async (
      key: string,
      path: string,
      spellings: readonly string[],
    ): Promise<boolean> => {
      for (const spelling of spellings) listed.add(spelling);
      const owner = spellings.find((spelling) =>
        this.#state.fileOwnership(namespace, spelling)?.present === true
      );
      if (owner !== undefined) {
        // a file this section wrote or checked holds what the state says
        if (!options.owned || this.#guarded.has(path)) return true;
        const modified = (await Deno.lstat(path)).mtime?.getTime();
        if (modified === undefined || modified >= options.since) {
          changed.push(owner);
        }
        return true;
      }
      const segments = key.split("/");
      const composed = spellings[spellings.length - 1].split("/");
      if (!inDroppedDir(segments) && !inDroppedDir(composed)) {
        const modified = (await Deno.lstat(path)).mtime?.getTime();
        if (modified === undefined || modified < options.since) return true;
      }
      unowned.push({ key, path });
      return true;
    };
    if (options.scopes === undefined) {
      await this.#forEachMaterialisedFile(
        namespace,
        options.admits,
        options.signal,
        classify,
      );
    } else {
      for (const scope of outermostScopes(options.scopes)) {
        await this.#forEachFileUnder(
          namespace,
          scope,
          options.admits,
          options.signal,
          classify,
        );
      }
    }
    return { unowned, changed, listed };
  }

  /**
   * every regular file in the materialised directories the checkout projects,
   * by its listed key and both spellings (see recover); never the checkout's
   * own files or a symlink; fn returns false to stop the walk
   */
  async #forEachMaterialisedFile(
    namespace: string,
    admits: (key: string) => boolean,
    signal: AbortSignal,
    fn: (
      key: string,
      path: string,
      spellings: readonly string[],
    ) => Promise<boolean>,
    from?: { readonly dir: string; readonly segments: readonly string[] },
    ordered?: OrderedWalk,
  ): Promise<void> {
    const root = this.#cacheRoot(namespace);
    const slice = new TimeSlice(signal, this.#recoverySliceMs);
    const after = ordered?.after;
    const visit = async (
      dir: string,
      segments: readonly string[],
    ): Promise<boolean> => {
      let entries: Deno.DirEntry[];
      try {
        entries = await Array.fromAsync(this.#readDir(dir));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return true;
        throw error;
      }
      // names before the completed directory's on its path were walked whole
      let cut: string | undefined;
      if (ordered !== undefined) {
        entries.sort((a, b) => compareNames(a.name, b.name));
        if (after !== undefined && isPrefixOf(segments, after)) {
          cut = after[segments.length];
        }
      }
      for (const entry of entries) {
        signal.throwIfAborted();
        if (slice.over) await slice.next();
        // A symlink is never followed or removed: the read model writes none.
        if (entry.isSymlink) continue;
        if (cut !== undefined) {
          const order = compareNames(entry.name, cut);
          if (order < 0) continue;
          if (order === 0 && segments.length + 1 === after!.length) continue;
        }
        const path = join(dir, entry.name);
        const keySegments = [...segments, entry.name];
        const composed = keySegments.map((segment) => segment.normalize("NFC"));
        if (isCheckoutLocalKey(keySegments) || isCheckoutLocalKey(composed)) {
          continue;
        }
        if (entry.isDirectory) {
          if (!await visit(path, keySegments)) return false;
          await ordered?.completed(keySegments);
          continue;
        }
        if (!entry.isFile) continue;
        const key = keySegments.join("/");
        const spellings = [...new Set([key, composed.join("/")])];
        if (
          spellings.some((spelling) =>
            !admits(spelling) ||
            unprojectedReason(namespace, spelling, this.#checkout) !== undefined
          )
        ) {
          continue;
        }
        if (!await fn(key, path, spellings)) return false;
      }
      return true;
    };
    if (from !== undefined) {
      await visit(from.dir, from.segments);
      return;
    }
    const subdirs = [...MATERIALISED_SUBDIRS];
    if (ordered !== undefined) subdirs.sort(compareNames);
    for (const subdir of subdirs) {
      if (after !== undefined) {
        const order = compareNames(subdir, after[0]);
        if (order < 0 || (order === 0 && after.length === 1)) continue;
      }
      if (!await visit(join(root, subdir), [subdir])) return;
      await ordered?.completed([subdir]);
    }
  }

  /**
   * every file at or under one record key, judged as #forEachMaterialisedFile
   * judges it; nothing when the key is absent
   */
  async #forEachFileUnder(
    namespace: string,
    scope: string,
    admits: (key: string) => boolean,
    signal: AbortSignal,
    fn: (
      key: string,
      path: string,
      spellings: readonly string[],
    ) => Promise<boolean>,
  ): Promise<void> {
    const segments = scope.split("/");
    if (!MATERIALISED_SUBDIRS.has(segments[0])) return;
    const root = this.#cacheRoot(namespace);
    const path = join(root, ...segments);
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch (error) {
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
      ) {
        return;
      }
      throw error;
    }
    if (info.isSymlink) return;
    if (info.isDirectory) {
      await this.#forEachMaterialisedFile(namespace, admits, signal, fn, {
        dir: path,
        segments,
      });
      return;
    }
    if (!info.isFile) return;
    const composed = segments.map((segment) => segment.normalize("NFC"));
    if (isCheckoutLocalKey(segments) || isCheckoutLocalKey(composed)) return;
    const spellings = [...new Set([scope, composed.join("/")])];
    if (
      spellings.some((spelling) =>
        !admits(spelling) ||
        unprojectedReason(namespace, spelling, this.#checkout) !== undefined
      )
    ) {
      return;
    }
    await fn(scope, path, spellings);
  }

  catchUpPartition(
    namespace: string,
    partition: PartitionKey,
    signal: AbortSignal,
  ): Promise<CatchUpResult> {
    return this.#exclusive(
      () =>
        this.#counted(
          "swamp.datastore.v3.readmodel.catchup_partition",
          async () => {
            this.#catchUpTouched = new Set();
            this.#beginTrustingOwnFiles();
            try {
              return await this.#catchUpPartition(namespace, partition, signal);
            } finally {
              this.#catchUpTouched = undefined;
              this.#trustsOwnFiles = false;
            }
          },
        ),
      signal,
    );
  }

  async #catchUpPartition(
    namespace: string,
    partition: PartitionKey,
    signal: AbortSignal,
  ): Promise<CatchUpResult> {
    await this.#retryAtRiskCopies(signal);
    let applied = 0;
    for (;;) {
      signal.throwIfAborted();
      const from = this.#state.appliedSeq(namespace, partition.toString()) +
        1;
      let page;
      try {
        page = await this.#commitStore.readPartition(
          namespace,
          partition,
          from,
          this.#pageSize,
        );
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        await this.#loadBase(signal);
        continue;
      }
      applied += await this.#applyPage(page, false, signal);
      if (page.length < this.#pageSize) break;
    }
    return { applied, cursor: this.#state.cursor() };
  }

  appliedDefinitionSeqs(
    namespace: string,
  ): Promise<ReadonlyMap<string, number>> {
    return this.#afterPage(() =>
      this.#state.appliedSeqsIn(namespace, DEFINITION_PARTITION_RANGE)
    );
  }

  appliedSeq(namespace: string, partition: PartitionKey): Promise<number> {
    return this.#afterPage(() =>
      this.#state.appliedSeq(namespace, partition.toString())
    );
  }

  liveKeysUnder(
    namespace: string,
    partition: PartitionKey,
    prefix: string,
  ): Promise<readonly string[]> {
    return this.#afterPage(() =>
      this.#state.liveKeysUnder(namespace, partition.toString(), prefix)
    );
  }

  presentFilesUnder(
    namespace: string,
    dir: string,
  ): Promise<readonly { readonly key: string; readonly owner: string }[]> {
    return this.#afterPage(() => this.#state.presentFilesUnder(namespace, dir));
  }

  liveRecords(
    namespace: string,
    partition: PartitionKey,
  ): Promise<readonly LiveRecord[]> {
    return this.#afterPage(() => {
      const records = this.#state.liveRecordsIfComplete(
        namespace,
        partition.toString(),
      );
      if (records === undefined) throw new ReadModelIncompleteError();
      return records;
    });
  }

  /**
   * as of the last commit applied; serve checks a forwarded put against it,
   * after catching up
   */
  fileOwner(
    namespace: string,
    key: string,
  ): Promise<FileOwnership | undefined> {
    return this.#afterPage(() => this.#state.fileOwnership(namespace, key));
  }

  /**
   * undefined when no commit replaced it since the user last loaded it or the
   * checkout last committed it
   */
  configBase(
    namespace: string,
    partition: PartitionKey,
    key: string,
  ): PutExpect | undefined {
    return this.#state.configBase(namespace, partition.toString(), key);
  }

  configBases(
    namespace: string,
    partition: PartitionKey,
  ): { readonly key: string; readonly base: PutExpect }[] {
    return this.#state.configBases(namespace, partition.toString());
  }

  clearConfigBases(
    namespace: string,
    partition: PartitionKey,
    key?: string,
  ): void {
    this.#state.clearConfigBases(namespace, partition.toString(), key);
  }

  liveRecord(
    namespace: string,
    partition: PartitionKey,
    key: string,
  ): Promise<LiveRecordWriter | undefined> {
    return this.#afterPage(() =>
      this.#state.liveRecord(namespace, partition.toString(), key)
    );
  }

  /** each partition of the range a member's forwarded commit wrote, and who */
  memberWritersIn(
    namespace: string,
    range: { readonly from: string; readonly to: string },
  ): Promise<readonly { partition: string; writer: string }[]> {
    return this.#afterPage(() => {
      const writers = this.#state.memberWritersIfComplete(namespace, range);
      if (writers === undefined) throw new ReadModelIncompleteError();
      return writers;
    });
  }

  /** "" is a commit no member forwarded, null a writer nobody recorded */
  writersOf(
    namespace: string,
    partition: PartitionKey,
  ): Promise<readonly (string | null)[]> {
    return this.#afterPage(() => {
      const writers = this.#state.writersIfComplete(
        namespace,
        partition.toString(),
      );
      if (writers === undefined) throw new ReadModelIncompleteError();
      return writers;
    });
  }

  holdsRecordsUnder(namespace: string, prefix: string): Promise<boolean> {
    return this.#afterPage(() =>
      this.#state.holdsRecordsUnder(namespace, prefix)
    );
  }

  /**
   * undefined when the partition holds no such record or the checkout's file is
   * absent, unprojected or holds other bytes; serve checks a forwarded edit
   * against these bytes
   */
  async recordBytes(
    namespace: string,
    partition: PartitionKey,
    key: string,
    maxBytes = Number.POSITIVE_INFINITY,
  ): Promise<
    | { readonly record: LiveRecordWriter; readonly bytes: Uint8Array }
    | undefined
  > {
    const record = await this.liveRecord(namespace, partition, key);
    if (record === undefined || this.#unprojected(namespace, key)) {
      return undefined;
    }
    const root = this.#cacheRoot(namespace);
    if (
      refusedKeyReason(RecordKey.create(key), root, this.#stateDir, this.#os)
    ) {
      return undefined;
    }
    const path = join(root, ...key.split("/"));
    let bytes: Uint8Array;
    try {
      if ((await Deno.stat(path)).size > maxBytes) return undefined;
      bytes = await Deno.readFile(path);
    } catch {
      return undefined;
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    return digest === record.sha256 ? { record, bytes } : undefined;
  }

  chunksInUse(namespace: string): Promise<ReadonlySet<string>> {
    return this.#afterPage(() => {
      const chunks = this.#state.chunksInUseIfComplete(namespace);
      if (chunks === undefined) throw new ReadModelIncompleteError();
      return chunks;
    });
  }

  /**
   * a page's state is uncommitted until its barrier, so a read mid-page would
   * see what a failed page rolls back; it waits for no catch-up and no other
   * process's lock
   */
  async #afterPage<T>(read: () => T): Promise<T> {
    if (this.#closed) throw closedError();
    while (this.#pageInFlight !== undefined) await this.#pageInFlight;
    if (this.#closed) throw closedError();
    return read();
  }

  /**
   * a catch-up still writing after waitMs is left to finish: the stores close
   * once it settles, and the next command catches up whatever it did not
   */
  async close(waitMs = CLOSE_WAIT_MS): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const closeStores = () => {
      this.#catalog.close();
      this.#state.close();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.#queue.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (settled) {
      closeStores();
      return;
    }
    this.#queue.then(closeStores).catch((error) => {
      logger.debug`Closing the read model after its catch-up failed: ${error}`;
    });
  }

  /**
   * compare paths as the repository spells them first, and resolve both only
   * when the path is not under the root as written (a symlinked checkout, macOS
   * /tmp)
   */
  async unreadableRecord(
    namespace: string,
    recordKey: string,
  ): Promise<UnreadableRecord | undefined> {
    if (this.#closed) return undefined;
    let stored: StoredUnreadableRecord | undefined;
    try {
      stored = await this.#afterPage(() =>
        this.#state.unreadableRecord(namespace, recordKey)
      );
    } catch (error) {
      if (this.#closed) return undefined;
      throw error;
    }
    if (stored === undefined) return undefined;
    const { chunkSize: _size, chunkMtime: _mtime, ...record } = stored;
    return record;
  }

  async unreadableRecordsUnder(
    namespace: string,
    keyPrefix: string,
  ): Promise<UnreadableRecord[]> {
    if (this.#closed) return [];
    let stored: StoredUnreadableRecord[];
    try {
      stored = await this.#afterPage(() =>
        this.#state.unreadableRecordsUnder(namespace, keyPrefix)
      );
    } catch (error) {
      if (this.#closed) return [];
      throw error;
    }
    return stored.map(({ chunkSize: _size, chunkMtime: _mtime, ...record }) =>
      record
    );
  }

  owedCount(): number {
    return this.#state.owedCount();
  }

  /**
   * writes the owed file at absPath when the state still shows the put it was
   * owed for; "not_owed" means the path is not owed, or a commit or another
   * process wrote it since. Throws when the section cannot be taken
   */
  async hydrateOwedPath(
    absPath: string,
    signal: AbortSignal,
  ): Promise<"hydrated" | "not_owed"> {
    const namespaces = await this.#afterPage(() =>
      this.#state.owedNamespaces()
    );
    if (namespaces.length === 0) return "not_owed";
    const candidates = await this.#keysAt(absPath, namespaces);
    const found = await this.#afterPage(() =>
      candidates.find((c) => this.#state.owedOf(c.namespace, c.key))
    );
    if (found === undefined) return "not_owed";
    if (this.#offline()) throw new OwedContentOfflineError();
    return await this.#exclusive(async () => {
      await this.#completeBeforeHydrating(signal);
      const owed = this.#state.owedOf(found.namespace, found.key);
      if (owed === undefined) return "not_owed";
      const { hydrated } = await this.#hydrate([owed], signal);
      return hydrated > 0 ? "hydrated" : "not_owed";
    }, signal);
  }

  /** every owed file of the partition; the number written */
  hydrateOwedPartition(
    namespace: string,
    partition: string,
    signal: AbortSignal,
  ): Promise<number> {
    if (this.#state.owedCount() === 0) return Promise.resolve(0);
    if (this.#offline()) return Promise.reject(new OwedContentOfflineError());
    return this.#exclusive(async () => {
      await this.#completeBeforeHydrating(signal);
      let written = 0;
      for (;;) {
        signal.throwIfAborted();
        const page = this.#state.owedPage(OWED_PAGE, { namespace, partition });
        if (page.length === 0) return written;
        written += (await this.#hydrate(page, signal)).hydrated;
      }
    }, signal);
  }

  /**
   * writes owed files until budgetMs has passed, a page per section so other
   * commands are not held back; `left` is what is still owed
   */
  async drainOwed(
    budgetMs: number,
    signal: AbortSignal,
  ): Promise<{ hydrated: number; left: number }> {
    if (this.#state.owedCount() > 0 && this.#offline()) {
      throw new OwedContentOfflineError();
    }
    const until = this.#clock().getTime() + budgetMs;
    let hydrated = 0;
    while (this.#clock().getTime() < until && this.#state.owedCount() > 0) {
      signal.throwIfAborted();
      const { written, settled } = await this.#exclusive(async () => {
        await this.#completeBeforeHydrating(signal);
        const page = this.#state.owedPage(OWED_PAGE);
        if (page.length === 0) return { written: 0, settled: 0 };
        const result = await this.#hydrate(page, signal, until);
        return { written: result.hydrated, settled: result.settled };
      }, signal);
      hydrated += written;
      if (settled === 0) break;
    }
    return { hydrated, left: this.#state.owedCount() };
  }

  async #prefetchOwed(
    rows: readonly OwedFile[],
    signal: AbortSignal,
  ): Promise<void> {
    const byNamespace = new Map<string, BlobRef[]>();
    for (const row of rows) {
      if (!("blob" in row.content)) continue;
      const refs = byNamespace.get(row.namespace) ?? [];
      refs.push(row.content.blob);
      byNamespace.set(row.namespace, refs);
    }
    for (const [namespace, refs] of byNamespace) {
      await this.#chunkStore.prefetch(namespaceOf(namespace), refs, signal);
    }
  }

  /** a reset leaves no ownership to judge an owed row by until the catch-up */
  async #completeBeforeHydrating(signal: AbortSignal): Promise<void> {
    if (this.#state.isComplete()) return;
    await this.#counted("swamp.datastore.v3.readmodel.catchup", async () => {
      await this.#retryAtRiskCopies(signal);
      return await this.#catchUpFeed(signal, { net: true });
    });
  }

  /** every (namespace, key) whose file absPath could be, as written or resolved */
  async #keysAt(
    absPath: string,
    namespaces: readonly string[],
  ): Promise<{ readonly namespace: string; readonly key: string }[]> {
    const keyUnder = (root: string, path: string): string | undefined => {
      if (path === root || !within(path, root)) return undefined;
      return relative(root, path).split(SEPARATOR).join("/");
    };
    const found: { namespace: string; key: string }[] = [];
    let resolved: string | undefined;
    for (const namespace of namespaces) {
      const root = this.#cacheRoot(namespace);
      let key = keyUnder(root, absPath);
      if (key === undefined) {
        resolved ??= await resolveRealPath(absPath);
        key = keyUnder(await resolveRealPath(root), resolved);
      }
      if (key !== undefined) found.push({ namespace, key });
    }
    return found;
  }

  /**
   * writes each row the state still shows, then forgets them all: a stale row
   * was replaced by a commit, which wrote or removed its file. Rows are tried
   * until `until` on the clock; settled counts those forgotten
   */
  async #hydrate(
    rows: readonly OwedFile[],
    signal: AbortSignal,
    until = Number.POSITIVE_INFINITY,
  ): Promise<{ hydrated: number; settled: number }> {
    return await withSpan(
      "swamp.datastore.v3.readmodel.hydrate",
      {},
      async (span) => {
        const batch = this.#writeBatch();
        const written: LoadKey[] = [];
        const settled: LoadKey[] = [];
        const unreadable: StoredUnreadableRecord[] = [];
        const others = await this.#othersJournaled();
        try {
          // a few at a time, each group's chunks fetched just before it is
          // written, so the budget bounds the fetching and the first group
          // always lands: every pass makes progress
          for (let i = 0; i < rows.length; i += HYDRATE_GROUP) {
            if (i > 0 && this.#clock().getTime() >= until) break;
            const group = rows.slice(i, i + HYDRATE_GROUP);
            // what an earlier group read ahead and never took would hold the
            // read-ahead's budget from this one
            this.#chunkStore.discardReadAhead();
            if (group.length > 1) await this.#prefetchOwed(group, signal);
            for (const row of group) {
              signal.throwIfAborted();
              const key = {
                namespace: row.namespace,
                record_key: row.recordKey,
              };
              settled.push(key);
              if (this.#owedFile(row.namespace, row.recordKey) === undefined) {
                continue;
              }
              // another live writer's file stands there: its commit or its
              // recovery decides it, as a catch-up leaves it
              if (
                others.some(({ scope }) =>
                  scope.namespace === row.namespace &&
                  scopeCovers(scope.scope, row.recordKey)
                ) && !await this.#nothingAt(row.namespace, row.recordKey)
              ) {
                continue;
              }
              const path = await this.#target(
                row.namespace,
                RecordKey.create(row.recordKey),
                true,
                "an owed file",
              );
              if (path === undefined) continue;
              const source = { partition: row.owner, seq: 0 };
              try {
                await this.#writeContent(
                  row.namespace,
                  row.recordKey,
                  path,
                  row.content,
                  signal,
                  batch,
                  source,
                );
                written.push(key);
              } catch (error) {
                const content = row.content;
                if (
                  !("blob" in content) || !isChunkError(error) || signal.aborted
                ) {
                  throw error;
                }
                // offline, a chunk the cache lacks was never fetched, not lost
                if (this.#offline()) throw new OwedContentOfflineError();
                unreadable.push(
                  await this.#unreadable(
                    row.namespace,
                    row.recordKey,
                    withAccess(
                      { ...source, position: row.mark },
                      content.access,
                    ),
                    content.blob,
                    error,
                    signal,
                  ),
                );
              }
            }
          }
          await batch.barrier();
          await this.#releaseFetched(signal);
        } finally {
          this.#chunkStore.discardReadAhead();
          batch.discard();
        }
        // unsynced like a catch-up's files, so the reboot check covers them
        this.#state.clearOwed(settled, {
          unreadable,
          ...(batch.syncs || this.#boot === undefined
            ? {}
            : { unsynced: { keys: written, boot: this.#boot } }),
        });
        for (const record of unreadable) warnUnreadable(record);
        span.setAttributes({
          "swamp.datastore.v3.readmodel.hydrate.written": written.length,
          "swamp.datastore.v3.readmodel.hydrate.settled": settled.length,
          "swamp.datastore.v3.readmodel.hydrate.unreadable": unreadable.length,
        });
        return { hydrated: written.length, settled: settled.length };
      },
    );
  }

  #exclusive<T>(
    body: () => Promise<T>,
    signal?: AbortSignal,
    lockWaitMs?: number,
  ): Promise<T> {
    if (this.#closed) return Promise.reject(closedError());
    const run = this.#queue.then(async () => {
      const sectionStarted = performance.now();
      await Deno.mkdir(this.#stateDir, { recursive: true });
      const lock = await Deno.open(join(this.#stateDir, READ_MODEL_LOCK_FILE), {
        read: true,
        write: true,
        create: true,
      });
      try {
        if (lockWaitMs === undefined) {
          if (!await lock.tryLock(true)) {
            logger
              .info`Waiting for another swamp command to finish updating this checkout's read model`;
            // polled when there is a signal, since a blocking lock cannot be aborted
            if (signal === undefined) {
              await lock.lock(true);
            } else {
              while (!await lock.tryLock(true)) {
                signal.throwIfAborted();
                await new Promise((done) => setTimeout(done, 50));
              }
            }
          }
        } else {
          const until = Date.now() + lockWaitMs;
          while (!await lock.tryLock(true)) {
            signal?.throwIfAborted();
            if (Date.now() >= until) throw new ReadModelBusyError(lockWaitMs);
            await new Promise((done) => setTimeout(done, 50));
          }
        }
        const locked = performance.now();
        // Another process may have changed the tree since the last section.
        this.#paths.startSection();
        this.#state.forgetFoldedKeys();
        this.#guarded.clear();
        this.#replaying = false;
        this.#outsideReset = false;
        this.#resetInSection = false;
        const generation = this.#catalog.generation();
        // first, so a reset below cannot drop the list unchecked
        this.#boot = await this.#bootIdentity();
        await this.#checkUnsyncedAfterReboot(
          generation,
          signal ?? new AbortController().signal,
        );
        // A catalog rebuilt, invalidated or created afresh holds none of the
        // commits the state says are applied: start over.
        const recorded = this.#state.catalogGeneration();
        // a partition repair cut short left its projection half rolled back
        const repairCutShort = this.#state.partitionRepairPending();
        if (
          recorded !== generation || !this.#catalog.isPopulated() ||
          repairCutShort
        ) {
          if (repairCutShort) {
            logger
              .info`A repair of one partition of this checkout's read model was cut short; applying every commit again`;
          } else if (recorded !== undefined && recorded !== REPLAY_PENDING) {
            this.#warnOutsideReset(recorded, generation);
          }
          this.#reset(generation);
          this.#catalog.markPopulated(generation);
        }
        this.#ensureDirtyTracking();
        this.#sectionOpen = {
          lockWaitMs: Math.round(locked - sectionStarted),
          checksMs: Math.round(performance.now() - locked),
        };
        return await body();
      } finally {
        lock.close();
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  /**
   * works in batches, each in its own lock section so a long list never holds
   * other commands back; in a batch each file is synced, then directories
   * deepest first
   */
  async syncUnsyncedFiles(
    options: { readonly signal?: AbortSignal; readonly batch?: number } = {},
  ): Promise<number> {
    const { signal, batch: size = UNSYNCED_SYNC_BATCH } = options;
    const batches = Math.ceil(
      MAX_UNSYNCED_SYNC_BATCHES * UNSYNCED_SYNC_BATCH / size,
    );
    let synced = 0;
    // Bounded: entries that keep arriving wait for the next tick.
    for (let batch = 0; batch < batches; batch++) {
      if (signal?.aborted) break;
      const { listed, forgotten } = await this.#exclusive(
        () => this.#syncUnsyncedBatch(size),
        signal,
      );
      synced += forgotten;
      // A short batch was the last; one that forgot nothing holds only
      // files that could not be synced, which stay listed for the reboot
      // check.
      if (listed < size || forgotten === 0) break;
    }
    return synced;
  }

  /**
   * a file that cannot be synced stays listed, so the reboot check still covers
   * it
   */
  async #syncUnsyncedBatch(
    size: number,
  ): Promise<{ listed: number; forgotten: number }> {
    const keys = this.#state.unsyncedKeys(size);
    const dirs = new Set<string>();
    const done: typeof keys = [];
    for (const key of keys) {
      const path = join(
        this.#cacheRoot(key.namespace),
        ...key.record_key.split("/"),
      );
      dirs.add(dirname(path));
      let handle: Deno.FsFile;
      try {
        // Writable: Windows flushes only a handle opened for writing.
        handle = await Deno.open(path, { read: true, write: true });
      } catch (error) {
        if (
          error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.NotADirectory ||
          error instanceof Deno.errors.IsADirectory
        ) {
          // Gone: its directory's sync below makes that durable.
          done.push(key);
          continue;
        }
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        // A read-only file: POSIX syncs a read handle. Windows flushes only
        // a writable one, so there, and for a file that cannot be read
        // either, it stays listed for the reboot check.
        if (Deno.build.os === "windows") continue;
        try {
          handle = await Deno.open(path, { read: true });
        } catch (reopen) {
          if (reopen instanceof Deno.errors.PermissionDenied) continue;
          throw reopen;
        }
      }
      try {
        await handle.sync();
      } finally {
        handle.close();
      }
      done.push(key);
    }
    // A path is longer than any of its ancestors: deepest first.
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      try {
        await syncDirectory(dir);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    this.#state.forgetUnsynced(done);
    return { listed: keys.length, forgotten: done.length };
  }

  /**
   * resets to replay every commit, keeping removal candidates: the unsynced
   * keys too when written in another boot or the current one cannot be named
   */
  #reset(generation: number): void {
    this.#resets++;
    this.#resetInSection = true;
    const listed = this.#state.unsyncedBoot();
    this.#state.reset(
      generation,
      listed !== undefined &&
        (this.#boot === undefined || listed !== this.#boot),
    );
    this.#replaying = true;
  }

  /**
   * a file a crash lost or tore is rewritten to what the state says, or
   * removed; one whose expected content is unknown or unreadable resets the
   * state so every commit applies again
   */
  async #checkUnsyncedAfterReboot(
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    const written = this.#state.unsyncedBoot();
    if (written === undefined || written === this.#boot) return;
    // Whether the boot ended is unknown, so a file that matches may be held
    // only by the page cache: it is synced, never trusted as on disk.
    const unnamed = this.#boot === undefined;
    if (unnamed) {
      logger
        .warn`The current boot cannot be named, so files written unsynced in an earlier one are checked and synced`;
    }
    if (
      !await this.#restoreFiles(
        this.#state.unsyncedFiles(),
        { syncMatching: unnamed },
        signal,
      )
    ) {
      this.#reset(generation);
      return;
    }
    this.#state.clearUnsynced();
  }

  /**
   * puts each file back to what the state says it holds; false where only
   * applying every commit again can; with syncMatching a file that already
   * matches is synced too
   */
  async #restoreFiles(
    files: readonly UnsyncedFile[],
    options: {
      readonly syncMatching: boolean;
      /** a serve refusal or lost connection fails the restore, never a reset */
      readonly rethrowRefusals?: boolean;
      /** the files are known to differ, so putting one back is no news */
      readonly undoing?: boolean;
      readonly counts?: { restored: number };
    },
    signal: AbortSignal,
  ): Promise<boolean> {
    const batch = new DurableWriteBatch();
    const commits = new Map<number, Commit | undefined>();
    // owed files found on disk, which hold what the state says once restored
    const hydrated: LoadKey[] = [];
    try {
      for (const file of files) {
        signal.throwIfAborted();
        // a key the checkout never projects is skipped, not a reason to apply
        // every commit again: older state may list one, and its file is the
        // checkout's own now
        if (this.#unprojected(file.namespace, file.record_key)) continue;
        // a key this host refuses has no file to check, as apply skips it
        if (
          refusedKeyReason(
            RecordKey.create(file.record_key),
            this.#cacheRoot(file.namespace),
            this.#stateDir,
            this.#os,
          ) !== undefined
        ) {
          continue;
        }
        if (
          file.expect === "present" &&
          this.#owedFile(file.namespace, file.record_key) !== undefined
        ) {
          // absent by design until hydrated, never torn
          if (await this.#nothingAt(file.namespace, file.record_key)) continue;
          hydrated.push(file);
        }
        if (file.expect === "unknown") {
          logger
            .warn`The read model's state has no live record for ${file.record_key}; applying every commit again`;
          return false;
        }
        const source = file.expect === "present"
          ? { partition: file.owner, seq: 0 }
          : NO_COMMIT;
        const path = await this.#target(
          file.namespace,
          RecordKey.create(file.record_key),
          file.expect === "present",
          "the check of a file the read model applied",
        );
        if (path === undefined) {
          logger
            .warn`${file.record_key} cannot be checked; applying every commit again`;
          return false;
        }
        // A guarded file that matches stays, its chunks stored or a copy
        // aside; one that changed since it was checked is rewritten below.
        if (
          await holdsExpected(path, file) &&
          (file.expect !== "present" || file.blob === undefined ||
            !this.#chunkStore.readsSizes ||
            await this.#guardExisting(
              file.namespace,
              file.record_key,
              path,
              file.blob,
              signal,
              source,
              false,
            ))
        ) {
          if (options.syncMatching) {
            if (file.expect === "present") await this.#syncFile(path);
            batch.touch(dirname(path));
          }
          continue;
        }
        if (options.undoing) {
          logger.debug`Putting ${file.record_key} back to its commits`;
        } else {
          logger
            .info`${file.record_key} does not hold what the read model applied; rewriting it`;
        }
        if (options.counts !== undefined) options.counts.restored++;
        if (file.expect !== "present") {
          await this.#removeRecord(
            file.namespace,
            file.record_key,
            path,
            batch,
            signal,
            source,
          );
          continue;
        }
        const stored = file.blob !== undefined
          ? (file.blob.sha256 === file.sha256 ? { blob: file.blob } : undefined)
          : await this.#inlineAt(file, commits);
        if (stored === undefined) {
          logger
            .warn`The content ${file.record_key} should hold cannot be found; applying every commit again`;
          return false;
        }
        await this.#writeContent(
          file.namespace,
          file.record_key,
          path,
          withAccess(stored, file.access),
          signal,
          batch,
          source,
        );
      }
      await batch.barrier();
      this.#state.clearOwed(hydrated);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof CheckoutCopyAtRiskError) throw error;
      if (options.rethrowRefusals === true && !fallsBackToFull(error)) {
        throw error;
      }
      logger
        .warn`Cannot put files back to what the read model applied (${error}); applying every commit again`;
      return false;
    } finally {
      batch.discard();
    }
    return true;
  }

  async #inlineAt(
    file: UnsyncedFile & { readonly expect: "present" },
    commits: Map<number, Commit | undefined>,
  ): Promise<{ readonly inline: string } | undefined> {
    if (!commits.has(file.mark)) {
      let page: readonly CommitChange[];
      try {
        page = await this.#commitStore.changesSince(file.mark - 1, 1);
      } catch (error) {
        if (!(error instanceof CommitsCompactedError)) throw error;
        return await this.#inlineInBase(file);
      }
      commits.set(
        file.mark,
        page[0]?.cursor === file.mark ? page[0].commit : undefined,
      );
    }
    const commit = commits.get(file.mark);
    if (
      commit === undefined || commit.namespace !== file.namespace ||
      commit.partition.toString() !== file.owner
    ) {
      return undefined;
    }
    for (const change of finalKeyStates(commit)) {
      if (change.key.toString() !== file.record_key) continue;
      const content = change.put?.content;
      if (content === undefined || !("inline" in content)) return undefined;
      const digest = createHash("sha256")
        .update(decodeBase64(content.inline))
        .digest("hex");
      return digest === file.sha256 ? { inline: content.inline } : undefined;
    }
    return undefined;
  }

  /** a compacted put is the base's record of the key, when its digest agrees */
  async #inlineInBase(
    file: UnsyncedFile & { readonly expect: "present" },
  ): Promise<{ readonly inline: string } | undefined> {
    let partition: PartitionKey;
    try {
      partition = PartitionKey.parse(file.owner);
    } catch {
      return undefined;
    }
    const record = await this.#commitStore.readBaseRecord(
      file.namespace,
      partition,
      file.record_key,
    );
    if (record === undefined || !("inline" in record.content)) return undefined;
    const digest = createHash("sha256")
      .update(decodeBase64(record.content.inline))
      .digest("hex");
    return digest === file.sha256 && record.sha256 === file.sha256
      ? { inline: record.content.inline }
      : undefined;
  }

  async #prefetchBaseChunks(
    writes: readonly { namespace: string; record_key: string }[],
    staged: ReadonlyMap<string, LoadWindowRow>,
    signal: AbortSignal,
  ): Promise<void> {
    const byNamespace = new Map<string, BlobRef[]>();
    for (const { namespace, record_key } of writes) {
      const row = staged.get(`${namespace}\0${record_key}`);
      const content = row?.content;
      if (content === undefined || !("blob" in content)) continue;
      if (content.blob.legacyKey !== undefined) continue;
      if (unprojectedReason(namespace, record_key, this.#checkout)) continue;
      const owner = row?.file;
      if (
        owner !== undefined &&
        (this.#net?.skipsWrite(namespace, record_key, owner.mark) === true ||
          this.#owesLazily(owner.owner, record_key))
      ) {
        continue;
      }
      if (await this.#prefetchSkips(namespace, record_key, content.blob)) {
        continue;
      }
      const refs = byNamespace.get(namespace) ?? [];
      refs.push(content.blob);
      byNamespace.set(namespace, refs);
    }
    if (byNamespace.size === 0) return;
    await withSpan(
      "swamp.datastore.v3.readmodel.prefetch",
      {},
      async (span) => {
        const totals = {
          requested: 0,
          fetched: 0,
          retries: 0,
          failed: 0,
          batches: 0,
        };
        for (const [namespace, refs] of byNamespace) {
          const report = await this.#chunkStore.prefetch(
            namespaceOf(namespace),
            refs,
            signal,
          );
          if (report === undefined) continue;
          totals.requested += report.requested;
          totals.fetched += report.fetched;
          totals.retries += report.retries;
          totals.failed += report.failed;
          totals.batches += report.batches ?? 0;
        }
        span.setAttributes({
          "swamp.datastore.v3.readmodel.prefetch.requested": totals.requested,
          "swamp.datastore.v3.readmodel.prefetch.fetched": totals.fetched,
          "swamp.datastore.v3.readmodel.prefetch.retries": totals.retries,
          "swamp.datastore.v3.readmodel.prefetch.failed": totals.failed,
          "swamp.datastore.v3.readmodel.prefetch.batches": totals.batches,
        });
      },
    );
  }

  /**
   * the chunks the page's apply will read, fetched together: never a key this
   * checkout does not project, nor a write a net replay skips
   */
  async #prefetchChunks(
    page: readonly CommitChange[],
    signal: AbortSignal,
  ): Promise<void> {
    const byNamespace = new Map<string, BlobRef[]>();
    for (const change of page) {
      const { commit } = change;
      for (const keyChange of finalKeyStates(commit)) {
        const put = keyChange.put;
        if (put === null || !("blob" in put.content)) continue;
        if (put.content.blob.legacyKey !== undefined) continue;
        const key = keyChange.key.toString();
        if (unprojectedReason(commit.namespace, key, this.#checkout)) continue;
        if (this.#net?.skipsWrite(commit.namespace, key, change.cursor)) {
          continue;
        }
        if (this.#owesLazily(commit.partition.toString(), key)) continue;
        if (
          await this.#prefetchSkips(commit.namespace, key, put.content.blob)
        ) {
          continue;
        }
        const refs = byNamespace.get(commit.namespace) ?? [];
        refs.push(put.content.blob);
        byNamespace.set(commit.namespace, refs);
      }
    }
    if (byNamespace.size === 0) return;
    await withSpan(
      "swamp.datastore.v3.readmodel.prefetch",
      {},
      async (span) => {
        const totals = {
          requested: 0,
          fetched: 0,
          retries: 0,
          failed: 0,
          batches: 0,
        };
        for (const [namespace, refs] of byNamespace) {
          const report = await this.#chunkStore.prefetch(
            namespaceOf(namespace),
            refs,
            signal,
          );
          if (report === undefined) continue;
          totals.requested += report.requested;
          totals.fetched += report.fetched;
          totals.retries += report.retries;
          totals.failed += report.failed;
          totals.batches += report.batches ?? 0;
        }
        span.setAttributes({
          "swamp.datastore.v3.readmodel.prefetch.requested": totals.requested,
          "swamp.datastore.v3.readmodel.prefetch.fetched": totals.fetched,
          "swamp.datastore.v3.readmodel.prefetch.retries": totals.retries,
          "swamp.datastore.v3.readmodel.prefetch.failed": totals.failed,
          "swamp.datastore.v3.readmodel.prefetch.batches": totals.batches,
        });
      },
    );
  }

  /**
   * state transactions are held in one batch that commits after the page's
   * barrier; on failure earlier commits are kept, and if the barrier fails too
   * the page rolls back and the apply failure is still thrown
   */
  async #othersJournaled(): Promise<
    readonly { scope: TouchedScope; commits: string }[]
  > {
    if (this.#liveWriters === undefined) return [];
    const live = await this.#liveWriters();
    if (live.size === 0) return [];
    const rows = this.#catalog.dirtyTracking?.()?.touchedScopes() ?? [];
    return rows.flatMap((row) => {
      const commits = live.get(row.instance);
      return commits === undefined ? [] : [{ scope: row, commits }];
    });
  }

  // a journal row outlives its writer's lock: only that writer's own commits
  // are its files to keep, another's newer commit is applied
  #othersWrite(namespace: string, key: string, commit: Commit): boolean {
    return this.#othersWork.some(({ scope, commits }) =>
      commit.writer.instance === commits && scope.namespace === namespace &&
      scopeCovers(scope.scope, key)
    );
  }

  async #applyPage(
    page: readonly CommitChange[],
    advance: boolean,
    signal: AbortSignal,
  ): Promise<number> {
    if (page.length === 0) return 0;
    this.#othersWork = this.#recovering
      ? []
      : await this.#time("others_journaled", () => this.#othersJournaled());
    this.#paths.forgetListings();
    const batch = this.#writeBatch();
    this.#state.beginBatch();
    this.#catalog.beginBatch();
    // Set only once the batch is open, so the finally below always clears it.
    const settled = Promise.withResolvers<void>();
    this.#pageInFlight = settled.promise;
    const changes = new Map<string, Set<string>>();
    this.#pageChanges = changes;
    const met: Commit[] = [];
    const tellOwnWorkApplied = () => {
      if (this.#ownWorkApplied === undefined) return;
      for (const commit of met) this.#ownWorkApplied(commit);
    };
    try {
      let applied = 0;
      // the inline writes before a page's first chunked one go on while its
      // chunks arrive; the outcome is held so it is never left unhandled
      const prefetched = this.#prefetchChunks(page, signal).then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      this.#prefetched = prefetched;
      this.#pool = batch.syncs || this.#recovering || this.#pooledWrites < 2
        ? undefined
        : [];
      this.#poolFailure = undefined;
      try {
        // the page's batches already stay open across awaits; readers wait on
        // #pageInFlight and writers on #exclusive
        const slice = new TimeSlice(signal, this.#recoverySliceMs);
        this.#targets = this.#lookahead(() => pageTargets(page), signal);
        try {
          for (const change of page) {
            signal.throwIfAborted();
            if (slice.over) await slice.next();
            if (
              await this.#time(
                "changes",
                () => this.#apply(change, advance, signal, batch),
              )
            ) applied++;
            met.push(change.commit);
          }
        } finally {
          const targets = this.#targets;
          this.#targets = undefined;
          await targets?.settle();
        }
        await this.#time("pool", async () => {
          await this.#awaitPrefetched();
          await this.#drainPool();
        });
        await this.#time("cleanup", () => this.#flushCleanup());
      } catch (error) {
        await prefetched;
        // with a pooled write lost, which commits' files landed is unknown:
        // the page rolls back, as after a crash, and is applied again
        if (await this.#settlePool() !== undefined) throw error;
        try {
          await this.#flushCleanup();
          await batch.barrier();
          this.#catalog.commitBatch();
          this.#state.commitBatch();
          tellOwnWorkApplied();
          // The commits before the failure are kept, with their files.
          this.#pageChanges = undefined;
          await this.#tellRecordsChanged(changes);
        } catch {
          // The page rolls back below; the apply failure is the one to report.
        }
        throw error;
      }
      await this.#time("barrier", () => batch.barrier());
      // the page's catalog actions after its files and before its state: a
      // crash between them leaves the catalog ahead, and the page is applied
      // again
      const catalogStarted = performance.now();
      await this.#time("catalog", () => this.#commitCatalog(signal));
      // a turn only when the catalog spent a slice, so a quick page pays none
      if (performance.now() - catalogStarted >= this.#recoverySliceMs) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      this.#timeSync("state_commit", () => this.#state.commitBatch());
      tellOwnWorkApplied();
      await this.#time("release", () => this.#releaseFetched(signal));
      if (this.#stats !== undefined) {
        this.#stats.pages++;
        this.#stats.commits += applied;
      }
      this.#pageChanges = undefined;
      await this.#time("tell", () => this.#tellRecordsChanged(changes));
      return applied;
    } finally {
      await this.#settlePool();
      this.#pool = undefined;
      // a page that rolls back is applied again, which collects them again
      this.#pendingCleanup.clear();
      this.#prefetched = undefined;
      this.#pageChanges = undefined;
      batch.discard();
      this.#catalog.rollbackBatch();
      this.#state.rollbackBatch();
      this.#pageInFlight = undefined;
      settled.resolve();
    }
  }

  /** waits for room in the pool; a write lost meanwhile fails the page */
  async #poolSlot(pool: PooledWrite[]): Promise<void> {
    pruneSettled(pool);
    if (pool.length >= this.#pooledWrites) {
      await this.#time("pool_wait", async () => {
        while (pool.length >= this.#pooledWrites) {
          await Promise.race(pool.map((write) => write.done));
          pruneSettled(pool);
        }
      });
    }
    if (this.#poolFailure !== undefined) throw this.#poolFailure.error;
  }

  #notePendingCleanup(file: string, root: string, exact: boolean): void {
    const dir = dirname(file);
    if (!this.#pendingCleanup.has(dir)) {
      this.#pendingCleanup.set(dir, { root, exact });
    }
  }

  /** after the pool has landed, ending as each removal's own cleanup would */
  async #flushCleanup(): Promise<void> {
    if (this.#pendingCleanup.size === 0) return;
    await this.#drainPool();
    const byRoot = new Map<string, { dirs: string[]; exact: boolean }>();
    for (const [dir, { root, exact }] of this.#pendingCleanup) {
      const group = byRoot.get(root) ?? { dirs: [], exact };
      group.dirs.push(dir);
      byRoot.set(root, group);
    }
    this.#pendingCleanup.clear();
    const removed: string[] = [];
    let clear = false;
    for (const [root, { dirs, exact }] of byRoot) {
      const cleaned = await cleanupEmptyDirsTogether(
        dirs,
        root,
        this.#pooledWrites,
      );
      for (const dir of cleaned.removed) removed.push(dir);
      if (cleaned.linked || !exact) clear = true;
    }
    if (clear) this.#paths.clear();
    else this.#paths.forgetDirectories(removed, true);
  }

  async #settlePool(): Promise<{ readonly error: unknown } | undefined> {
    const pending = this.#pool?.splice(0) ?? [];
    await Promise.all(pending.map((write) => write.done));
    return this.#poolFailure;
  }

  async #drainPool(): Promise<void> {
    if ((this.#pool?.length ?? 0) > 0) this.#onPoolDrain?.();
    const drainStarted = performance.now();
    const failure = await this.#settlePool();
    this.#stats?.bump(
      "pool_drain_ms",
      Math.round(performance.now() - drainStarted),
    );
    if (failure !== undefined) throw failure.error;
  }

  /** a pooled write at, above or below the path, or making a directory over it */
  async #drainOverlapping(path: string): Promise<void> {
    const pool = this.#pool;
    if (pool === undefined || pool.length === 0) return;
    const folded = foldPath(path);
    // a link makes two spellings of one path, which no lexical test sees
    const overlapping = this.#paths.linked
      ? pool
      : pool.filter((write) =>
        within(folded, write.folded) || within(write.folded, folded) ||
        write.creates.some((dir) => within(folded, dir))
      );
    if (overlapping.length === 0) return;
    // only the writes this path meets: the others go on in the pool
    this.#onPoolDrain?.();
    const waitStarted = performance.now();
    await Promise.all(overlapping.map((write) => write.done));
    this.#stats?.bump(
      "drain_wait_ms",
      Math.round(performance.now() - waitStarted),
    );
    if (this.#poolFailure !== undefined) throw this.#poolFailure.error;
  }

  /** a chunk this run already found missing is not read again */
  #throwIfKnownMissing(namespace: string, blob: BlobRef): void {
    const missing = this.#missingChunks;
    if (missing === undefined || missing.size === 0) return;
    const ns = storageNamespaceOf(namespaceOf(namespace));
    for (const sha256 of blob.chunkHashes()) {
      if (missing.has(missingChunkKey(ns, sha256))) {
        this.#stats?.bump("missing_known");
        throw new ChunkMissingError(ns, sha256);
      }
    }
  }

  /**
   * whether a prefetch should leave blob out: one of its chunks is known
   * missing, or a replay on a storage that cannot prefetch itself meets a
   * file already at the key's path, which the guard will likely keep
   */
  async #prefetchSkips(
    namespace: string,
    key: string,
    blob: BlobRef,
  ): Promise<boolean> {
    const missing = this.#missingChunks;
    if (missing !== undefined && missing.size > 0) {
      const ns = storageNamespaceOf(namespaceOf(namespace));
      if (
        blob.chunkHashes().some((sha256) =>
          missing.has(missingChunkKey(ns, sha256))
        )
      ) return true;
    }
    if (!this.#replaying || this.#chunkStore.nativePrefetch) return false;
    // the plain key path: a wrong guess costs a get, never a wrong file
    try {
      await Deno.lstat(join(this.#cacheRoot(namespace), ...key.split("/")));
      return true;
    } catch {
      return false;
    }
  }

  async #awaitPrefetched(): Promise<void> {
    const outcome = await this.#prefetched;
    if (outcome !== undefined) throw (outcome as { error: unknown }).error;
  }

  async #releaseFetched(signal: AbortSignal): Promise<void> {
    try {
      await this.#chunkStore.releaseFetched(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      logger
        .debug`Removing chunks fetched for files already written failed: ${error}`;
    }
  }

  async #noteRewriting(key: string, path: string): Promise<void> {
    const rewritten = this.#rewritten;
    if (rewritten === undefined || rewritten.has(key)) return;
    rewritten.set(key, await fileDigest(path));
  }

  #notePageChange(namespace: string, key: string): void {
    const changes = this.#pageChanges;
    if (changes === undefined || this.#recordsChanged === undefined) return;
    let keys = changes.get(namespace);
    if (keys === undefined) changes.set(namespace, keys = new Set());
    keys.add(key);
  }

  async #tellRecordsChanged(
    changes: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<void> {
    const tell = this.#recordsChanged;
    if (tell === undefined) return;
    for (const [namespace, keys] of changes) {
      try {
        await tell(namespace, [...keys]);
      } catch (error) {
        logger
          .warn`Telling the checkout which records of namespace ${namespace} a catch-up changed failed: ${error}`;
      }
    }
  }

  async #apply(
    change: CommitChange,
    advance: boolean,
    signal: AbortSignal,
    batch: DurableWriteBatch,
  ): Promise<boolean> {
    const commit = change.commit;
    const cursor = advance ? change.cursor : undefined;
    const namespace = commit.namespace;
    const partition = commit.partition.toString();
    const appliedSeq = this.#state.appliedSeq(namespace, partition);
    if (commit.seq <= appliedSeq) {
      if (cursor !== undefined) this.#state.recordSkipped(cursor);
      return false;
    }
    const fail = (detail: string, cause?: unknown) =>
      new ReadModelApplyError(namespace, partition, commit.seq, detail, {
        cause,
      });
    if (!this.#follower && commit.seq !== appliedSeq + 1) {
      throw fail(
        `the read model has applied seq ${appliedSeq} of this partition, so the next commit must be seq ${
          appliedSeq + 1
        }`,
      );
    }
    try {
      const records = new Map<string, AppliedRecord | null>();
      const files = new Map<string, FileOwnership>();
      const touched = new Set<string>();
      const touchedFolded = new FoldedKeys();
      const unreadable = new Map<string, StoredUnreadableRecord>();
      const owed: OwedFile[] = [];
      const isConfig = commit.partition.kind === "config";
      const recordsBases = isConfig && this.#writerInstance !== undefined &&
        commit.writer.instance !== this.#writerInstance;
      const ownWork = !this.#recovering &&
        this.#holdsOwnWork?.(commit) === true;
      const wroteFiles = this.#trustsOwnFiles &&
        this.#ownFiles?.wrote(commit) === true;
      const slice = new TimeSlice(signal, this.#recoverySliceMs);
      for (const keyChange of finalKeyStates(commit)) {
        signal.throwIfAborted();
        if (slice.over) await slice.next();
        const key = keyChange.key.toString();
        // only the first change of a record's bytes in a catch-up replaces what
        // the checkout held; a commit leaving the file's bytes as they are (the
        // checkout's own, replayed) changes nothing
        const touchedId = JSON.stringify([namespace, partition, key]);
        const rewritten = isConfig &&
            this.#catchUpTouched?.has(touchedId) !== true
          ? new Map<string, string | undefined>()
          : undefined;
        records.set(key, appliedRecord(keyChange.put, commit.principal));
        this.#rewritten = rewritten;
        let file: FileOwnership | undefined;
        try {
          file = await this.#materialise(
            commit,
            change.cursor,
            keyChange,
            signal,
            batch,
            touched,
            touchedFolded,
            unreadable,
            ownWork || this.#othersWrite(namespace, key, commit),
            wroteFiles,
            owed,
          );
        } finally {
          this.#rewritten = undefined;
        }
        if (file !== undefined) files.set(key, file);
        if (rewritten?.has(key) === true) {
          const before = rewritten.get(key);
          if (before !== keyChange.put?.sha256) {
            this.#catchUpTouched?.add(touchedId);
            // A record the checkout held no file for has no version a
            // user's edit could have started from.
            if (recordsBases && before !== undefined) {
              this.#state.recordConfigBase(namespace, partition, key, before);
            }
          }
        }
      }
      const projection: CatalogProjection = this.#timeSync(
        "catalog_project",
        () => {
          const projection = projectCatalog(
            commit.ops,
            (name, excluding) => {
              const { found, rowsRead } = this.#state.greatestLiveVersion(
                namespace,
                partition,
                name,
                excluding,
              );
              this.#stats?.bump("versions_read", rowsRead);
              return found;
            },
          );
          for (const changes of projection.versions.values()) {
            this.#stats?.bump(
              "versions_written",
              changes.put.length + changes.removed.length,
            );
          }
          for (const action of projection.actions) {
            this.#stats?.bump(`catalog_${action.kind.replaceAll("-", "_")}`);
          }
          return projection;
        },
      );
      this.#timeSync(
        "catalog_store",
        () =>
          this.#catalog.apply(namespace, commit.partition, projection.actions),
      );
      const unwritten = new Set(owed.map((file) => file.recordKey));
      const leftInPlace: LoadKey[] = [];
      for (const key of touched) {
        if (this.#net?.leavesInPlace(namespace, key, change.cursor) === true) {
          unwritten.add(key);
          leftInPlace.push({ namespace, record_key: key });
        }
      }
      // the state may now show no file where one stands, so a base met before
      // the key's last change must still find it to remove
      if (leftInPlace.length > 0) this.#state.touchKeys(leftInPlace);
      this.#timeSync("state", () =>
        this.#state.recordApplied({
          namespace,
          partition,
          seq: commit.seq,
          cursor,
          records,
          versions: projection.versions,
          files,
          // an owed file was not written, so it has nothing to sync, and one
          // left in place would be put back to an older version by the check
          unsynced: this.#boot === undefined ? undefined : {
            keys: unwritten.size === 0 ? touched : touched.difference(
              unwritten,
            ),
            boot: this.#boot,
          },
          decided: touched,
          unreadable,
          owed,
        }));
      for (const record of unreadable.values()) warnUnreadable(record);
      return true;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ReadModelApplyError) throw error;
      const refusal = retryableServeRefusal(error);
      if (refusal !== undefined) {
        throw new ReadModelApplyRefusedError(
          namespace,
          partition,
          commit.seq,
          refusal,
        );
      }
      throw fail(errorMessage(error), error);
    }
  }

  /**
   * the file follows the change feed, not apply order: a put writes only when
   * newer in the feed than the put the file shows; a tombstone removes it only
   * while it shows the tombstoning partition's put
   */
  async #materialise(
    commit: Commit,
    position: number,
    change: KeyChange,
    signal: AbortSignal,
    batch: DurableWriteBatch,
    touched: Set<string>,
    touchedFolded: FoldedKeys,
    unreadable: Map<string, StoredUnreadableRecord>,
    ownWork: boolean,
    wroteFiles: boolean,
    owed: OwedFile[],
  ): Promise<FileOwnership | undefined> {
    const key = change.key.toString();
    const from = `commit ${commit.seq} of ${commit.partition.toString()}`;
    // removals before writes: a directory a removal emptied goes first; once a
    // link is seen any path may reach one
    if (
      this.#pendingCleanup.size > 0 &&
      (change.put !== null || this.#paths.linked)
    ) {
      await this.#time("cleanup", () => this.#flushCleanup());
    }
    const target = await this.#time(
      "target",
      () =>
        this.#takeTarget(
          pageTargetKey(position, key),
          pageTarget(commit, change),
        ),
    );
    if (target === undefined) return undefined;
    const path = target.path;

    const owner = commit.partition.toString();
    const prior = this.#state.fileOwnership(commit.namespace, key);
    const decision = decideFile(prior, owner, position, change.put !== null);
    if (decision.kind === "keep") return undefined;
    touched.add(key);
    touchedFolded.add(key);
    const source = { partition: owner, seq: commit.seq };
    // a key with no file of its own can still reach another key's file where
    // the filesystem folds spellings (VPC/1/raw to vpc/1/raw), which its
    // tombstone must not remove nor its put overwrite
    const existing = target.existing;
    if (
      prior?.present !== true && existing !== undefined &&
      !this.#foldsNothing(commit.namespace) &&
      await this.#time(
        "alias",
        () =>
          this.#reachesAnotherKeysFile(
            commit.namespace,
            key,
            existing,
            touchedFolded,
          ),
      )
    ) {
      logger
        .warn`Not materialising ${key} from ${from}: its path reaches another key's file on a filesystem that folds case or Unicode normalisation`;
      this.#paths.takeAbsent(path);
      this.#paths.takeExisting(path);
      this.#stats?.bump("aliased_skipped");
      return change.put === null && decision.kind === "remove"
        ? decision.next
        : undefined;
    }
    // the file holds this commit's change or a newer one this process's open
    // unit made, which its own commit reads
    if (
      ownWork ||
      (wroteFiles && this.#trustsOwnFiles &&
        (change.put === null || existing !== undefined) &&
        !(this.#rewrittenPaths.size > 0 &&
          this.#rewrittenPaths.has(foldPath(path))))
    ) {
      this.#paths.takeAbsent(path);
      this.#paths.takeExisting(path);
      this.#stats?.bump("own_work_kept");
      return decision.next;
    }
    if (decision.kind === "remove" || change.put === null) {
      if (this.#net?.skipsRemoval(commit.namespace, key, position) === true) {
        this.#stats?.bump("removals_skipped");
        return decision.kind === "remove" ? decision.next : undefined;
      }
      this.#noteRewritten(path);
      await this.#removeRecord(
        commit.namespace,
        key,
        path,
        batch,
        signal,
        source,
        this.#pool !== undefined,
      );
      return decision.kind === "remove" ? decision.next : undefined;
    }
    const blob = "blob" in change.put.content
      ? change.put.content.blob
      : undefined;
    // a later change of the key in a net replay replaces this content before
    // anything reads it: its chunks are never fetched, so no unreadable record
    // is made
    if (
      blob?.legacyKey === undefined &&
      this.#net?.skipsWrite(commit.namespace, key, position) === true
    ) {
      this.#paths.takeAbsent(path);
      this.#paths.takeExisting(path);
      this.#stats?.bump("writes_skipped");
      if (blob !== undefined) this.#stats?.bump("chunked_writes_skipped");
      return decision.next;
    }
    if (blob?.legacyKey !== undefined) {
      throw new ReadModelApplyError(
        commit.namespace,
        commit.partition.toString(),
        commit.seq,
        legacyBlobDetail(key, blob.legacyKey.toString()),
      );
    }
    // only a path holding nothing is owed, so a file on disk is never stale
    if (target.existing === undefined && this.#owesLazily(owner, key)) {
      this.#paths.takeAbsent(path);
      this.#paths.takeExisting(path);
      this.#stats?.bump("writes_owed");
      owed.push({
        namespace: commit.namespace,
        recordKey: key,
        owner: decision.next.owner,
        mark: decision.next.mark,
        content: withAccess(change.put.content, change.put.access),
      });
      return decision.next;
    }
    this.#noteRewritten(path);
    try {
      await this.#writeContent(
        commit.namespace,
        key,
        path,
        withAccess(change.put.content, change.put.access),
        signal,
        batch,
        source,
      );
    } catch (error) {
      if (blob === undefined || !isChunkError(error) || signal.aborted) {
        throw error;
      }
      if (position <= await this.#commitStore.compactionPoint()) throw error;
      unreadable.set(
        key,
        await this.#unreadable(
          commit.namespace,
          key,
          withAccess(
            { partition: owner, seq: commit.seq, position },
            change.put.access,
          ),
          blob,
          error,
          signal,
        ),
      );
      await this.#removeRecord(
        commit.namespace,
        key,
        path,
        batch,
        signal,
        source,
      );
    }
    return decision.next;
  }

  async #unreadable(
    namespace: string,
    key: string,
    put: {
      readonly partition: string;
      readonly seq: number;
      readonly position: number;
      readonly access?: FileAccess;
    },
    blob: BlobRef,
    error: ChunkMissingError | ChunkIntegrityError,
    signal: AbortSignal,
  ): Promise<StoredUnreadableRecord> {
    const ns = namespaceOf(namespace);
    let chunk: string | undefined;
    let reason: "missing" | "damaged" = "missing";
    if (error instanceof ChunkMissingError) {
      this.#missingChunks?.add(missingChunkKey(error.namespace, error.sha256));
      chunk = error.sha256;
    } else if (error.sha256 !== undefined) {
      // The read named the chunk of the wrong size or hash: no part needs
      // reading again to find it. As missing() counts it, one held at the
      // wrong size (or not at all) is missing; one of the right size whose
      // bytes are wrong is damaged.
      chunk = error.sha256;
      if (!(await this.#chunkStore.missing(ns, blob, signal)).includes(chunk)) {
        reason = "damaged";
      }
    } else {
      // A whole-content digest mismatch names no chunk: find the one that
      // is missing, or else the first that does not verify.
      chunk = (await this.#chunkStore.missing(ns, blob, signal))[0];
      if (chunk === undefined) {
        reason = "damaged";
        chunk =
          (await this.#chunkStore.verifyParts(ns, partsOf(blob), signal))[0]
            ?.sha256;
      }
    }
    const seen = chunk === undefined
      ? undefined
      : (await this.#chunkStore.stat(ns, [chunk], signal))?.get(chunk);
    return {
      namespace,
      recordKey: key,
      ...put,
      blob,
      ...(chunk === undefined ? {} : { chunk }),
      reason,
      lastAttempt: this.#clock(),
      ...(seen === undefined ? {} : {
        chunkSize: seen.size,
        chunkMtime: seen.lastModified.getTime(),
      }),
    };
  }

  /**
   * logged once per reserved namespace, and only at debug level for a key the
   * checkout keeps local, which is expected on every commit of another checkout
   */
  #unprojected(namespace: string, key: string): boolean {
    const reason = unprojectedReason(namespace, key, this.#checkout);
    if (reason === "reserved") {
      if (!this.#warnedReserved.has(namespace)) {
        this.#warnedReserved.add(namespace);
        logger
          .warn`Not materialising the records of namespace ${namespace}: it is named after one of swamp's own .swamp directories, so its files would land in that directory. They stay in the datastore, unmaterialised`;
      }
      return true;
    }
    if (reason === "local") {
      logger
        .debug`Not materialising ${key} of namespace ${namespace}: this checkout's directories keep it local`;
      return true;
    }
    return false;
  }

  /** a key left alone gets no file ownership and stays in the records index */
  async #target(
    namespace: string,
    recordKey: RecordKey,
    isPut: boolean,
    source: string,
  ): Promise<string | undefined> {
    return (await this.#targetOf(namespace, recordKey, isPut, source))?.path;
  }

  /**
   * only with the write pool: a target resolves ahead only when no file before
   * it still to land meets its path, so it finds what it would find in turn
   */
  #lookahead(
    entries: () => readonly {
      readonly key: string;
      readonly item: TargetItem;
    }[],
    signal: AbortSignal,
  ): OrderedLookahead<TargetItem, ResolvedTarget> | undefined {
    if (this.#pool === undefined) return undefined;
    // the lookahead resolves an item right after its run-ahead check passes,
    // and resolves anything else only when its take asks
    let ahead = false;
    return new OrderedLookahead(entries(), {
      depth: TARGET_LOOKAHEAD,
      resolve: (item) => {
        this.#stats?.bump(ahead ? "lookahead_ahead" : "lookahead_by_take");
        ahead = false;
        return this.#resolveTarget(item);
      },
      runsAhead: (item, pending) => {
        ahead = !signal.aborted && item.isPut && !this.#paths.linked &&
          !this.#meetsUnlanded(item, pending);
        if (!ahead) this.#stats?.bump("lookahead_held");
        return ahead;
      },
      // a removal can take emptied directories with it
      schedulesAfter: (item) => item.isPut,
      // a link seen since may lead to a file still landing
      fresh: (resolved) =>
        resolved.generation === this.#paths.generation && !this.#paths.linked,
      discard: ({ target }) => {
        if (target === undefined) return;
        this.#paths.takeAbsent(target.path);
        this.#paths.takeExisting(target.path);
      },
    });
  }

  async #resolveTarget(item: TargetItem): Promise<ResolvedTarget> {
    const generation = this.#paths.generation;
    const target = await this.#targetOf(
      item.namespace,
      item.recordKey ?? RecordKey.create(item.key),
      item.isPut,
      item.source,
    );
    if (target === undefined) return { target, creates: [], generation };
    return {
      target,
      folded: foldPath(target.path),
      creates: (this.#paths.absentOf(target.path) ?? []).map(foldPath),
      generation,
    };
  }

  /** as #drainOverlapping meets a pooled write, and files not yet pooled too */
  #meetsUnlanded(
    item: TargetItem,
    pending: readonly ResolvedTarget[],
  ): boolean {
    const folded = foldPath(
      join(this.#cacheRoot(item.namespace), ...item.key.split("/")),
    );
    const meets = (other: string, creates: readonly string[]) =>
      within(folded, other) || within(other, folded) ||
      creates.some((dir) => within(folded, dir));
    return pending.some((p) =>
      p.folded !== undefined && meets(p.folded, p.creates)
    ) || (this.#pool ?? []).some((write) => meets(write.folded, write.creates));
  }

  /** the target the lookahead resolved for key, or one resolved now */
  async #takeTarget(
    key: string,
    item: TargetItem,
  ): Promise<Target | undefined> {
    const targets = this.#targets;
    if (targets === undefined) {
      return await this.#targetOf(
        item.namespace,
        item.recordKey ?? RecordKey.create(item.key),
        item.isPut,
        item.source,
      );
    }
    return (await targets.take(key, item)).target;
  }

  async #targetOf(
    namespace: string,
    recordKey: RecordKey,
    isPut: boolean,
    source: string,
  ): Promise<{ path: string; existing?: string } | undefined> {
    const key = recordKey.toString();
    if (this.#unprojected(namespace, key)) return undefined;
    const linked = this.#paths.linked;
    const attempt = () =>
      this.#findTarget(namespace, recordKey, isPut).then(
        (found) => ({ found }),
        (error: unknown) => ({ error }),
      );
    let outcome = await attempt();
    if (!linked && this.#paths.linked && this.#pool !== undefined) {
      // judged with only the lexically overlapping writes landed
      const path = join(this.#cacheRoot(namespace), ...key.split("/"));
      this.#paths.takeAbsent(path);
      this.#paths.takeExisting(path);
      // and, for a removal (never resolved ahead), with no cleanup pending,
      // whose directories the link may reach
      if (!isPut) await this.#flushCleanup();
      outcome = await attempt();
    }
    if ("error" in outcome) throw outcome.error;
    const found = outcome.found;
    if (found !== undefined && "skip" in found) {
      logger.warn`Not materialising ${key} from ${source}: ${found.skip}`;
      return undefined;
    }
    return found;
  }

  async #findTarget(
    namespace: string,
    recordKey: RecordKey,
    isPut: boolean,
  ): Promise<
    { path: string; existing?: string } | { skip: string } | undefined
  > {
    const key = recordKey.toString();
    const root = this.#cacheRoot(namespace);
    const skip = (reason: string) => ({ skip: reason });
    const refused = refusedKeyReason(
      recordKey,
      root,
      this.#stateDir,
      this.#os,
    );
    if (refused !== undefined) return skip(refused);
    assertContainedPath(key, root);
    const segments = key.split("/");
    const path = join(root, ...segments);
    this.#paths.noteNothingAt(path, false);
    await this.#drainOverlapping(path);
    // A file and a directory claiming one path is permanent: retrying would
    // block every later commit. A put is skipped like a refused key, and stays
    // indexed. Under a file, a tombstone has nothing to remove.
    const { conflict, missingFrom } = await pathConflict(
      root,
      segments,
      this.#paths,
      this.#foldsNothing(namespace),
    );
    if (conflict?.kind === "under-file") {
      return isPut ? skip(conflict.reason) : undefined;
    }
    if (conflict?.kind === "directory" && isPut) {
      return skip(conflict.reason);
    }
    // A path whose prefix of `missingFrom` segments does not exist resolves,
    // as `resolveRealPath` resolves it, under its longest existing prefix,
    // and a write must create the directories from that prefix down.
    // Every segment, the file's own included, exists when none is missing.
    let resolved: string;
    const existing = missingFrom === undefined;
    if (existing) {
      resolved = await this.#paths.resolve(path);
      if (isPut) {
        this.#paths.noteAbsent(path, []);
        this.#paths.noteExisting(path);
      }
    } else {
      resolved = join(
        await this.#paths.resolveDirectory(
          join(root, ...segments.slice(0, missingFrom - 1)),
        ),
        ...segments.slice(missingFrom - 1),
      );
      const absent: string[] = [];
      for (let i = segments.length - 1; i >= missingFrom; i--) {
        absent.push(join(root, ...segments.slice(0, i)));
      }
      if (isPut) {
        this.#paths.noteAbsent(path, absent);
        this.#paths.noteNothingAt(path, true);
      }
    }
    if (!within(resolved, await this.#paths.resolveDirectory(root))) {
      throw new PathTraversalError(path, root, resolved);
    }
    // The lexical guard cannot see a symlink already in the cache that leads
    // into the state directory; the resolved path can.
    if (within(resolved, await this.#paths.resolveDirectory(this.#stateDir))) {
      return skip("it resolves into the read model's state directory");
    }
    return existing ? { path, existing: resolved } : { path };
  }

  /**
   * on a case- or normalisation-insensitive filesystem VPC/1/raw reaches
   * vpc/1/raw: the file is another key's when a different key folding to its
   * spelling, present or decided in this commit, reaches the same file
   */
  async #reachesAnotherKeysFile(
    namespace: string,
    key: string,
    existing: string,
    decided: FoldedKeys,
  ): Promise<boolean> {
    const root = this.#cacheRoot(namespace);
    const folding = await this.#foldingOf(root);
    if (folding === "off") return false;
    const onDisk = folding === "canonical"
      ? relative(await this.#paths.resolveDirectory(root), existing)
        .split(SEPARATOR).join("/")
      : await this.#listedSpelling(root, key);
    // No listed name matches a segment as the filesystem might fold it.
    if (onDisk === undefined) return true;
    const folded = foldSpelling(onDisk);
    const others = decided.others(folded, key);
    for (const other of this.#state.presentKeysFoldedTo(namespace, folded)) {
      if (other !== key) others.push(other);
    }
    if (others.length === 0) return false;
    return await this.#reachesSameFile(root, existing, others);
  }

  // the fold only finds candidates; the filesystem decides, so a root that
  // keeps case apart reports no false alias
  async #reachesSameFile(
    root: string,
    existing: string,
    keys: readonly string[],
  ): Promise<boolean> {
    let file: Deno.FileInfo;
    try {
      file = await Deno.stat(existing);
    } catch (error) {
      // gone since the guard saw it: nothing left to alias
      if (error instanceof Deno.errors.NotFound) return false;
      return true;
    }
    // no inode on this platform: trust the fold
    if (file.ino === null) return true;
    for (const other of keys) {
      try {
        const info = await Deno.stat(join(root, ...other.split("/")));
        if (info.ino === file.ino && info.dev === file.dev) return true;
      } catch (error) {
        // undecidable counts as an alias: skip the write, never stop the catch-up
        if (!(error instanceof Deno.errors.NotFound)) return true;
      }
    }
    return false;
  }

  async #listedSpelling(
    root: string,
    key: string,
  ): Promise<string | undefined> {
    const names: string[] = [];
    let dir = root;
    for (const segment of key.split("/")) {
      const name = await this.#paths.listedName(dir, segment, this.#readDir);
      if (name === undefined) return undefined;
      names.push(name);
      dir = join(dir, segment);
    }
    return names.join("/");
  }

  #foldsNothing(namespace: string): boolean {
    return (this.#forcedFolding ??
      this.#rootFolding.get(this.#cacheRoot(namespace))) === "off";
  }

  /**
   * the probe of the state directory runs once, inside an exclusive section,
   * for a root on its device; a root on another device is listed
   */
  async #foldingOf(root: string): Promise<SpellingFolding> {
    if (this.#forcedFolding !== undefined) return this.#forcedFolding;
    let folding = this.#rootFolding.get(root);
    if (folding === undefined) {
      this.#probedFolding ??= await probeSpellingFolding(this.#stateDir);
      folding = await spellingFoldingOf(
        root,
        this.#stateDir,
        this.#probedFolding,
      );
      this.#rootFolding.set(root, folding);
    }
    return folding;
  }

  /**
   * only a data version's content file, the one reader that hydrates; its
   * metadata, latest marker, outputs and every other partition are written
   */
  #owesLazily(owner: string, key: string): boolean {
    if (!this.#lazyModelFiles) return false;
    if (!DATA_CONTENT_KEY.test(key)) return false;
    try {
      return PartitionKey.parse(owner).identity.kind === "model";
    } catch {
      return false;
    }
  }

  /**
   * each step can run again and the state moves last, so a crash anywhere
   * repeats the load; touched keys and names let a retry against a newer base
   * reconcile what an earlier attempt wrote
   */
  #loadBase(signal: AbortSignal, net = false): Promise<void> {
    this.#trustsOwnFiles = false;
    this.#rewroteAnyPath = true;
    return withSpan(
      "swamp.datastore.v3.readmodel.load_base",
      {},
      (span) => this.#loadBaseNow(signal, net, span),
    );
  }

  async #loadBaseNow(
    signal: AbortSignal,
    net: boolean,
    span: Span,
  ): Promise<void> {
    const started = performance.now();
    let point: number | undefined;
    const kept = this.#state.loadStage();
    // an earlier attempt's staging stands only for the base it was reading
    let resumeStage = kept !== undefined &&
      kept.point === await this.#commitStore.compactionPoint();
    if (kept !== undefined && resumeStage) {
      span.setAttribute(
        "swamp.datastore.v3.readmodel.load_base.resumed_stage",
        kept.complete ? "complete" : "partial",
      );
      if (kept.complete) {
        logger
          .info`Resuming the read model rebuild's base load at position ${kept.point}, already staged`;
      } else {
        logger
          .info`Resuming the read model rebuild's base load at position ${kept.point}`;
      }
    }
    for (let staged = false; !staged;) {
      let after: string | undefined;
      if (resumeStage && kept !== undefined) {
        point = kept.point;
        after = kept.next;
        resumeStage = false;
        if (kept.complete) break;
      } else {
        this.#state.beginLoad();
        point = undefined;
      }
      staged = true;
      // only flushed pages count as staged: a crash re-reads from the last flush
      let held: CompactedBaseEntry[] = [];
      let pages = 0;
      do {
        signal.throwIfAborted();
        const page = await this.#time(
          "base_stage_read",
          () => this.#commitStore.readCompactedBase(after, this.#pageSize),
        );
        if (point !== undefined && page.point !== point) {
          logger
            .info`The commit log was compacted while its base was staged (position ${point}, now ${page.point}); staging the newer base`;
          staged = false;
          break;
        }
        point = page.point;
        for (const entry of page.entries) held.push(entry);
        after = page.next;
        pages++;
        if (held.length >= this.#stageEntries || after === undefined) {
          const checkpoint = { point, next: after };
          this.#timeSync(
            "base_stage_write",
            () => this.#state.stageBase(held, checkpoint),
          );
          held = [];
          this.#progress?.(
            "staging the base",
            `${pages} pages read at position ${point}`,
          );
        }
      } while (after !== undefined);
    }
    this.#stats?.bump("base_stage_ms", Math.round(performance.now() - started));
    if (point === undefined) return;

    const planStarted = performance.now();
    if (net && await this.#tailAtLeast(point, this.#baseNetMinCommits)) {
      this.#net = await this.#planBaseNet(point, signal);
    } else if (this.#keepsConfig) {
      this.#net = await this.#planBaseNet(point, signal, { configOnly: true });
    }
    this.#stats?.bump(
      "base_net_plan_ms",
      Math.round(performance.now() - planStarted),
    );
    const listStarted = performance.now();
    // a boot-named load writes unsynced, so only this boot's earlier attempt
    // at this point is trusted to have left its files in place
    const resume: LoadResume | undefined = this.#boot === undefined
      ? undefined
      : { point, boot: this.#boot };
    // a file the tail writes again stays, though the base lacks it
    const { left = [], removals = [] } = Object.groupBy(
      this.#state.loadRemovals(resume),
      (key) =>
        this.#net?.leavesInPlace(key.namespace, key.record_key, point) === true
          ? "left"
          : "removals",
    );
    const writes = this.#state.loadWrites(resume);
    this.#stats?.bump(
      "base_list_ms",
      Math.round(performance.now() - listStarted),
    );
    span.setAttributes({
      "swamp.datastore.v3.readmodel.load_base.point": point,
      "swamp.datastore.v3.readmodel.load_base.removals": removals.length,
      "swamp.datastore.v3.readmodel.load_base.writes": writes.length,
      "swamp.datastore.v3.readmodel.load_base.resumed_files": resume ===
          undefined
        ? 0
        : this.#state.loadDoneCount(resume),
      "swamp.datastore.v3.readmodel.load_base.resumed_removals": resume ===
          undefined
        ? 0
        : this.#state.loadRemovedCount(resume),
    });
    const touchStarted = performance.now();
    this.#state.touchKeys([...removals, ...writes]);
    this.#stats?.bump(
      "base_touch_ms",
      Math.round(performance.now() - touchStarted),
    );
    this.#stats?.bump("base_removals", removals.length);
    this.#stats?.bump("base_writes", writes.length);
    // unsynced like a page's files: keys are listed with the boot and checked
    // on the first open in a later boot; syncing each file made a load slower
    // than replaying the commits it folds
    const batch = this.#writeBatch();
    let unreadable: StoredUnreadableRecord[];
    const filesStarted = performance.now();
    let skipped: Set<string>;
    try {
      ({ unreadable, skipped } = await this.#loadFiles(
        removals,
        writes,
        batch,
        signal,
        resume,
      ));
      await batch.barrier();
      const releaseStarted = performance.now();
      await this.#releaseFetched(signal);
      this.#stats?.bump(
        "base_release_ms",
        Math.round(performance.now() - releaseStarted),
      );
    } finally {
      batch.discard();
    }
    this.#stats?.bump(
      "base_files_ms",
      Math.round(performance.now() - filesStarted),
    );

    const catalogStarted = performance.now();
    const names = this.#state.loadCatalogNames();
    this.#state.touchNames(names);
    // a group is applied whole and committed before its checkpoint, so a crash
    // between the two re-applies one group, which leaves the same rows
    const applied = this.#state.loadStage();
    let first = 0;
    if (
      applied !== undefined && applied.point === point &&
      applied.catalogDone > 0 && applied.catalogDone <= names.length &&
      catalogNameKey(names[applied.catalogDone - 1]) === applied.catalogLast
    ) {
      first = applied.catalogDone;
    }
    span.setAttribute(
      "swamp.datastore.v3.readmodel.load_base.resumed_names",
      first,
    );
    const slice = new TimeSlice(signal, this.#recoverySliceMs);
    for (let next = first; next < names.length;) {
      this.#catalog.beginBatch();
      try {
        const until = Math.min(names.length, next + this.#catalogNames);
        for (; next < until; next++) {
          signal.throwIfAborted();
          if (slice.over) await slice.next();
          const name = names[next];
          const partition = PartitionKey.parse(name.partition);
          if (partition.identity.kind !== "model") continue;
          const state = this.#state.loadCatalogName(name);
          this.#catalog.apply(name.namespace, partition, [
            { kind: "remove-name", name: name.name },
            { kind: "end-forward", name: name.name },
            ...state.rows.map((metadata) => ({
              kind: "upsert-version" as const,
              metadata,
            })),
            ...(state.forward === undefined ? [] : [
              { kind: "forward" as const, name: name.name, to: state.forward },
            ]),
          ]);
        }
        await this.#commitCatalog(signal);
        this.#state.markCatalogApplied(next, catalogNameKey(names[next - 1]));
        this.#progress?.(
          "applying the catalog",
          `${next} of ${names.length} names`,
          next / names.length,
        );
      } finally {
        this.#catalog.rollbackBatch();
      }
    }
    this.#stats?.bump("base_names", names.length);
    this.#stats?.bump(
      "base_catalog_ms",
      Math.round(performance.now() - catalogStarted),
    );
    const finishStarted = performance.now();
    this.#state.finishLoad(
      point,
      unreadable,
      batch.syncs || this.#boot === undefined ? undefined : {
        keys: [
          ...removals,
          ...writes.filter((key) =>
            !skipped.has(`${key.namespace}\0${key.record_key}`)
          ),
        ],
        boot: this.#boot,
      },
      left,
    );
    this.#stats?.bump(
      "base_finish_ms",
      Math.round(performance.now() - finishStarted),
    );
    for (const record of unreadable) warnUnreadable(record);
  }

  /**
   * records whose content could not be read have their files removed and never
   * fail the load, since no commit is left to retry them from; writes the net
   * plan skips are left off disk
   */
  async #loadFiles(
    removals: readonly LoadKey[],
    writes: readonly LoadKey[],
    batch: DurableWriteBatch,
    signal: AbortSignal,
    resume: LoadResume | undefined,
  ): Promise<{ unreadable: StoredUnreadableRecord[]; skipped: Set<string> }> {
    const unreadable: StoredUnreadableRecord[] = [];
    const skipped = new Set<string>();
    const done: LoadKey[] = [];
    const removed: LoadKey[] = [];
    const owed: OwedFile[] = [];
    const kept: StoredUnreadableRecord[] = [];
    let landedCount = 0;
    let flushed = performance.now();
    // a file joins the done list only once its own write has landed, pooled or
    // not, so the list never names one not yet in place
    const recordDone = (force: boolean) => {
      // what a done mark skips must be kept first: an owed file is never
      // marked done without its debt
      const due = force ||
        (resume !== undefined &&
          (performance.now() - flushed >= this.#doneFlushMs ||
            done.length >= LOAD_DONE_FLUSH));
      if (due || owed.length >= LOAD_DONE_FLUSH) {
        this.#state.oweFiles(owed);
        owed.length = 0;
      }
      if (due || kept.length >= LOAD_DONE_FLUSH) {
        this.#state.noteUnreadableAttempts(kept.splice(0));
      }
      const written = this.#writtenBuffer;
      if (
        written !== undefined && (due || written.length >= LOAD_DONE_FLUSH)
      ) {
        this.#state.recordWrittenFiles(written.splice(0));
      }
      if (resume === undefined) return;
      if (due || removed.length >= LOAD_DONE_FLUSH) {
        this.#state.markLoadRemoved(removed, resume);
        removed.length = 0;
      }
      if (!due) return;
      this.#state.markLoadDone(done, resume);
      done.length = 0;
      flushed = performance.now();
    };
    this.#pool = batch.syncs || this.#recovering || this.#pooledWrites < 2
      ? undefined
      : [];
    this.#poolFailure = undefined;
    this.#writtenBuffer = [];
    let result;
    try {
      result = await this.#loadFilesInto(
        removals,
        writes,
        batch,
        signal,
        unreadable,
        skipped,
        (key) => {
          done.push(key);
          recordDone(false);
          landedCount++;
          this.#progress?.(
            "writing files",
            `${landedCount} of ${writes.length} files`,
            landedCount / writes.length,
          );
        },
        (file) => {
          owed.push(file);
          // settled once its debt is kept, which recordDone saves first
          done.push({ namespace: file.namespace, record_key: file.recordKey });
          recordDone(false);
        },
        (key, index) => {
          removed.push(key);
          recordDone(false);
          this.#progress?.(
            "removing files",
            `${index + 1} of ${removals.length} files`,
            (index + 1) / removals.length,
          );
        },
        (record) => {
          // settled once its unreadable record is kept, which recordDone saves first
          kept.push(record);
          done.push({
            namespace: record.namespace,
            record_key: record.recordKey,
          });
          recordDone(false);
        },
      );
      await this.#drainPool();
    } catch (error) {
      // a load cut off keeps what it wrote for the retry; its own error wins
      try {
        await this.#settlePool();
        recordDone(true);
      } catch { /* the load's error is the one to report */ }
      throw error;
    } finally {
      await this.#settlePool();
      this.#pool = undefined;
      // a record of a file that landed is kept even when the load failed
      try {
        this.#state.recordWrittenFiles(this.#writtenBuffer ?? []);
      } catch { /* a missing record only costs a later re-read */ }
      this.#writtenBuffer = undefined;
    }
    recordDone(true);
    return result;
  }

  async #loadFilesInto(
    removals: readonly LoadKey[],
    writes: readonly LoadKey[],
    batch: DurableWriteBatch,
    signal: AbortSignal,
    unreadable: StoredUnreadableRecord[],
    skipped: Set<string>,
    landed: (key: LoadKey) => void,
    owe: (file: OwedFile) => void,
    gone: (key: LoadKey, index: number) => void,
    unreadableKept: (record: StoredUnreadableRecord) => void,
  ): Promise<{ unreadable: StoredUnreadableRecord[]; skipped: Set<string> }> {
    for (let index = 0; index < removals.length; index++) {
      const { namespace, record_key } = removals[index];
      signal.throwIfAborted();
      const path = await this.#target(
        namespace,
        RecordKey.create(record_key),
        false,
        "the compacted base",
      );
      if (path !== undefined) {
        await this.#removeRecord(
          namespace,
          record_key,
          path,
          batch,
          signal,
          NO_COMMIT,
        );
      }
      gone({ namespace, record_key }, index);
    }
    const baseItem = (namespace: string, record_key: string): TargetItem => ({
      namespace,
      key: record_key,
      isPut: true,
      source: "the compacted base",
    });
    // a window is fetched, then written, so a command cut off still keeps
    // what it wrote rather than spending its time fetching for every file
    for (let start = 0; start < writes.length; start += this.#writeWindow) {
      const window = writes.slice(start, start + this.#writeWindow);
      const staged = this.#timeSync(
        "base_sql",
        () => this.#state.loadWindow(window),
      );
      await this.#prefetchBaseChunks(window, staged, signal);
      this.#targets = this.#lookahead(
        () =>
          window.map(({ namespace, record_key }) => ({
            key: `${namespace}\0${record_key}`,
            item: baseItem(namespace, record_key),
          })),
        signal,
      );
      try {
        await this.#loadWrites(
          window,
          staged,
          batch,
          signal,
          unreadable,
          skipped,
          landed,
          owe,
          baseItem,
          unreadableKept,
        );
      } finally {
        const targets = this.#targets;
        this.#targets = undefined;
        await targets?.settle();
      }
    }
    return { unreadable, skipped };
  }

  async #loadWrites(
    writes: readonly LoadKey[],
    staged: ReadonlyMap<string, LoadWindowRow>,
    batch: DurableWriteBatch,
    signal: AbortSignal,
    unreadable: StoredUnreadableRecord[],
    skipped: Set<string>,
    landed: (key: LoadKey) => void,
    owe: (file: OwedFile) => void,
    baseItem: (namespace: string, record_key: string) => TargetItem,
    unreadableKept: (record: StoredUnreadableRecord) => void,
  ): Promise<void> {
    for (const { namespace, record_key } of writes) {
      signal.throwIfAborted();
      const row = staged.get(`${namespace}\0${record_key}`);
      const content = row?.content;
      if (content === undefined) {
        throw new Error(
          `The compacted base shows ${record_key} present but holds no record for it`,
        );
      }
      if ("blob" in content && content.blob.legacyKey !== undefined) {
        throw new Error(
          legacyBlobDetail(record_key, content.blob.legacyKey.toString()),
        );
      }
      const target = await this.#time(
        "base_target",
        () =>
          this.#takeTarget(
            `${namespace}\0${record_key}`,
            baseItem(namespace, record_key),
          ),
      );
      if (target === undefined) {
        // A replay never records ownership of a key the guards skip; the
        // fold judged it from the key string alone, so forget it here.
        this.#state.dropLoadFile(namespace, record_key);
        continue;
      }
      const path = target.path;
      const owner = row?.file;
      // a later commit of the tail replaces or removes this content before
      // anything reads it: its chunks are never fetched
      if (
        owner !== undefined &&
        this.#net?.skipsWrite(namespace, record_key, owner.mark) === true
      ) {
        this.#paths.takeAbsent(path);
        this.#paths.takeExisting(path);
        skipped.add(`${namespace}\0${record_key}`);
        this.#stats?.bump("base_writes_skipped");
        if ("blob" in content) this.#stats?.bump("base_chunked_writes_skipped");
        continue;
      }
      // only a path holding nothing is owed, so a file on disk is never stale
      if (
        owner !== undefined && target.existing === undefined &&
        this.#owesLazily(owner.owner, record_key)
      ) {
        this.#paths.takeAbsent(path);
        this.#paths.takeExisting(path);
        skipped.add(`${namespace}\0${record_key}`);
        owe({
          namespace,
          recordKey: record_key,
          owner: owner.owner,
          mark: owner.mark,
          content,
        });
        this.#stats?.bump("base_writes_owed");
        continue;
      }
      const source = { partition: owner?.owner ?? "", seq: 0 };
      try {
        await this.#writeContent(
          namespace,
          record_key,
          path,
          content,
          signal,
          batch,
          source,
          () => landed({ namespace, record_key }),
        );
      } catch (error) {
        if (
          !("blob" in content) || !isChunkError(error) || signal.aborted ||
          owner === undefined
        ) {
          throw error;
        }
        const record = await this.#unreadable(
          namespace,
          record_key,
          withAccess({ ...source, position: owner.mark }, content.access),
          content.blob,
          error,
          signal,
        );
        unreadable.push(record);
        await this.#removeRecord(
          namespace,
          record_key,
          path,
          batch,
          signal,
          source,
        );
        unreadableKept(record);
      }
    }
  }

  /**
   * has batch sync the deepest directory still standing, since syncing the
   * file's own directory does nothing once cleanup removed it; guarded first
   */
  #removeRecord(
    namespace: string,
    key: string,
    path: string,
    batch: DurableWriteBatch,
    signal: AbortSignal,
    source: ChangeSource,
    pooled = false,
  ): Promise<void> {
    return this.#time(
      "remove",
      () =>
        this.#removeRecordNow(
          namespace,
          key,
          path,
          batch,
          signal,
          source,
          pooled,
        ),
    );
  }

  async #removeRecordNow(
    namespace: string,
    key: string,
    path: string,
    batch: DurableWriteBatch,
    signal: AbortSignal,
    source: ChangeSource,
    pooled: boolean,
  ): Promise<void> {
    const root = this.#cacheRoot(namespace);
    const exact = await this.#foldingOf(root) === "off";
    // a link makes a directory's cleanup depend on when its target emptied,
    // and a folding root's alias checks read listings: both clean up in turn,
    // as one removal at a time would
    const pool = pooled && exact && !batch.syncs && !this.#paths.linked
      ? this.#pool
      : undefined;
    // a removal can take emptied directories with it
    await this.#targets?.settle();
    if (pool === undefined) {
      await this.#flushCleanup();
      await this.#drainPool();
    } else {
      await this.#drainOverlapping(path);
    }
    await this.#noteRewriting(key, path);
    await this.#guardExisting(
      namespace,
      key,
      path,
      undefined,
      signal,
      source,
      true,
    );
    if (pool !== undefined) {
      // before the unlink lands: a failed pooled removal rolls the page back
      this.#paths.forgetFile(path, exact);
      this.#state.forgetWrittenFile(namespace, key);
      this.#stats?.noteRemoved(namespace, key);
      this.#notePageChange(namespace, key);
      this.#notePendingCleanup(path, root, exact);
      await this.#poolSlot(pool);
      this.#stats?.bump("removals_pooled");
      const entry: PooledWrite = {
        folded: foldPath(path),
        creates: [],
        settled: false,
        done: Promise.resolve(),
      };
      pool.push(entry);
      entry.done = removeRecordFile(path, batch).then((removed) => {
        if (removed === "directory") {
          this.#paths.forgetDirectories([path], exact);
        }
      }).catch((error: unknown) => {
        this.#poolFailure ??= { error };
        this.#paths.clear();
      }).finally(() => {
        entry.settled = true;
      });
      return;
    }
    const removed = await removeRecordFile(path, batch);
    this.#state.forgetWrittenFile(namespace, key);
    this.#stats?.noteRemoved(namespace, key);
    this.#notePageChange(namespace, key);
    const cleaned = await cleanupEmptyParentDirs(path, root);
    if (cleaned.linked) {
      this.#paths.clear();
    } else {
      this.#paths.forgetFile(path, exact);
      this.#paths.forgetDirectories(
        removed === "directory" ? [path, ...cleaned.removed] : cleaned.removed,
        exact,
      );
    }
    if (!batch.syncs) return;
    for (let dir = dirname(path);; dir = dirname(dir)) {
      if (dir === root || !dir.startsWith(root + SEPARATOR)) {
        batch.touch(root);
        return;
      }
      try {
        await Deno.lstat(dir);
        batch.touch(dir);
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  }

  /**
   * a file already holding the content is left as is; if chunks are unreadable
   * and the guard did not read the file, it reads it then: a file holding the
   * content may be the only copy of a lost chunk
   */
  async #writeContent(
    namespace: string,
    key: string,
    path: string,
    content: RecordContent,
    signal: AbortSignal,
    batch: DurableWriteBatch,
    source: ChangeSource,
    landed?: () => void,
  ): Promise<void> {
    await this.#noteRewriting(key, path);
    const intended = "blob" in content ? content.blob : undefined;
    const keep = async () => {
      // The file stays as it is: nothing under the checkout was replaced.
      this.#rewritten?.delete(key);
      if (batch.syncs) {
        await this.#syncFile(path);
        batch.touch(dirname(path));
      }
      landed?.();
    };
    // a replay runs over files already there: one already holding its inline
    // bytes, read and compared, keeps its access; chunked content is compared
    // by the guard below
    if (
      "inline" in content && this.#replaying && !this.#paths.nothingAt(path) &&
      await this.#time(
        "guard",
        () => holdsBytes(path, decodeBase64(content.inline)),
      ) &&
      await hasAccess(path, content.access)
    ) {
      this.#stats?.bump("writes_kept");
      await keep();
      return;
    }
    let wrongAccess = false;
    if (
      await this.#time("guard", () =>
        this.#guardExisting(
          namespace,
          key,
          path,
          intended,
          signal,
          source,
          false,
        ))
    ) {
      wrongAccess = content.access !== undefined &&
        !await hasAccess(path, content.access);
      if (!wrongAccess) {
        await keep();
        return;
      }
    }
    const root = this.#cacheRoot(namespace);
    const absentDirectories = this.#paths.takeAbsent(path);
    const existed = this.#paths.takeExisting(path);
    const creates = !existed || (absentDirectories?.length ?? 0) > 0;
    if (creates) this.#paths.noteCreating();
    const written: { info?: Deno.FileInfo } = {};
    const stats = this.#stats;
    const started = performance.now();
    try {
      if (!("inline" in content)) {
        await this.#awaitPrefetched();
        this.#throwIfKnownMissing(namespace, content.blob);
      }
      const pool = this.#pool;
      const stream = "inline" in content
        ? undefined
        : this.#chunkStore.read(namespaceOf(namespace), content.blob, signal);
      // a small blob is read whole so it can join the pool; a large one streams
      const bytes = "inline" in content
        ? decodeBase64(content.inline)
        : pool !== undefined && content.blob.size <= POOLED_BLOB_BYTES
        ? await new Response(
          stats === undefined ? stream : stats.count(stream!),
        ).bytes()
        : stream!;
      // an inline file has no written record, so its write need not stat it
      const noteInfo = intended === undefined ? undefined : {
        written: (info: Deno.FileInfo) => {
          written.info = info;
        },
      };
      if (pool !== undefined && bytes instanceof Uint8Array) {
        pruneSettled(pool);
        if (pool.length >= this.#pooledWrites) {
          await this.#time("pool_wait", async () => {
            while (pool.length >= this.#pooledWrites) {
              await Promise.race(pool.map((write) => write.done));
              pruneSettled(pool);
            }
          });
        }
        if (this.#poolFailure !== undefined) throw this.#poolFailure.error;
        this.#stats?.bump("writes_pooled");
        const entry: PooledWrite = {
          folded: foldPath(path),
          creates: (absentDirectories ?? []).map(foldPath),
          settled: false,
          done: Promise.resolve(),
        };
        pool.push(entry);
        entry.done = batch.write(path, bytes, signal, {
          ...(absentDirectories === undefined ? {} : { absentDirectories }),
          ...(content.access === undefined ? {} : { access: content.access }),
          ...noteInfo,
        }).then(async () => {
          // a pooled chunked file keeps its written record, as one written
          // directly does, so the next guard need not re-hash it
          const info = written.info;
          if (intended !== undefined && info !== undefined) {
            await this.#time(
              "note",
              () => this.#noteWritten(namespace, key, path, intended, info),
            );
          }
          landed?.();
        }).catch((error: unknown) => {
          this.#poolFailure ??= { error };
          // the facts noted when it was queued may never have come true
          this.#paths.clear();
        }).finally(() => {
          if (creates) this.#paths.noteCreating();
          entry.settled = true;
        });
      } else {
        await batch.write(
          path,
          stats === undefined || bytes instanceof Uint8Array
            ? bytes
            : stats.count(bytes),
          signal,
          {
            absentDirectories,
            ...noteInfo,
            ...(content.access === undefined ? {} : { access: content.access }),
          },
        );
        landed?.();
      }
    } catch (error) {
      // A failed write leaves the file as it was. One that only meant to
      // fix the access keeps the right bytes rather than lose them.
      if (wrongAccess && isChunkError(error) && !signal.aborted) {
        logger
          .warn`${key} holds its committed bytes without its ${content.access} access, and its chunks cannot be read to rewrite it: ${error}`;
        await keep();
        return;
      }
      if (
        intended === undefined || !isChunkError(error) || signal.aborted ||
        this.#guarded.has(path)
      ) {
        throw error;
      }
      if (
        await this.#guardExisting(
          namespace,
          key,
          path,
          intended,
          signal,
          source,
          false,
          true,
        )
      ) {
        await keep();
        return;
      }
      throw error;
    } finally {
      if (creates) this.#paths.noteCreating();
      if (stats !== undefined) stats.contentMs += performance.now() - started;
    }
    stats?.noteWritten(namespace, key, intended?.size ?? 0);
    this.#notePageChange(namespace, key);
    // It holds the chunks' content now: never hashed again this section.
    this.#guarded.add(path);
    if (intended !== undefined && written.info !== undefined) {
      const info = written.info;
      await this.#time(
        "note",
        () => this.#noteWritten(namespace, key, path, intended, info),
      );
    }
    // The write made every directory above the file, up to the root, and
    // the ones it created are real directories under their parents.
    for (const dir of [...absentDirectories ?? []].reverse()) {
      this.#paths.markCreated(dir);
    }
    this.#paths.noteWritten(path, existed);
    // A new name in some directory, under whichever spelling it was listed.
    if (!existed || (absentDirectories?.length ?? 0) > 0) {
      this.#paths.forgetListings();
    }
    for (
      let dir = dirname(path);
      dir !== root && dir.startsWith(root + SEPARATOR);
      dir = dirname(dir)
    ) {
      this.#paths.markDirectory(dir);
    }
  }

  /**
   * only a regular file over MAX_INLINE_BYTES not yet written or guarded is
   * read; parts the storage lacks are stored again from it; a refused put moves
   * the file aside and the overwrite goes on
   */
  async #guardExisting(
    namespace: string,
    key: string,
    path: string,
    intended: BlobRef | undefined,
    signal: AbortSignal,
    source: ChangeSource,
    removal: boolean,
    force = false,
  ): Promise<boolean> {
    if (this.#guarded.has(path)) return false;
    const file = await this.#readGuarded(
      namespace,
      key,
      path,
      intended,
      removal,
      force,
      signal,
    );
    // not read: unguarded, so a later removal or a failed write still reads it
    if (file === "skipped") return false;
    if (file === undefined) {
      // Whatever this section writes there next comes from the chunks.
      this.#guarded.add(path);
      return false;
    }
    const ns = namespaceOf(namespace);
    const same = intended !== undefined && file.sha256 === intended.sha256 &&
      file.size === intended.size;
    const missing = new Set(
      await this.#chunkStore.missing(ns, file.ref, signal),
    );
    const absent = uniqueParts(file.parts.filter((p) => missing.has(p.sha256)));
    // Damage of the right size is looked for only in a replay, and never
    // when the file is what is about to be written.
    const held = this.#replaying && !same && this.#chunkStore.readsSizes
      ? uniqueParts(file.parts.filter((p) => !missing.has(p.sha256)))
      : [];
    let toStore: ContentPart[] = [];
    if (absent.length > 0 || held.length > 0) {
      const referenced = await this.#referencedChunks(
        namespace,
        [...absent, ...held].map((part) => part.sha256),
      );
      toStore = absent.filter((part) => referenced.has(part.sha256));
      const named = held.filter((part) => referenced.has(part.sha256));
      if (named.length > 0) {
        for (
          const part of await this.#chunkStore.verifyParts(ns, named, signal)
        ) {
          toStore.push(part);
        }
      }
    }
    // Still in place and unchanged since it was read.
    let kept = true;
    if (toStore.length > 0) {
      try {
        const { stored, changed } = await this.#chunkStore.putParts(
          ns,
          fileRangeReader(path),
          toStore,
          signal,
        );
        await this.#chunkStore.syncStored(ns, stored, signal);
        kept = changed.length === 0;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!(error instanceof ChunkPutError)) throw error;
        if (same) {
          // The right bytes stay in place; a copy waits for the put.
          await this.#copyAside(namespace, key, path, file, error, signal);
        } else {
          await this.#moveAside(
            namespace,
            key,
            path,
            file,
            error,
            source,
            signal,
          );
          kept = false;
        }
      }
    }
    this.#guarded.add(path);
    return same && kept;
  }

  /**
   * a file this read model wrote whose stat still shows it as written has its
   * blob's parts without being read, unless forced, in a replay, or intended is
   * that blob: only reading decides it holds the content
   */
  async #readGuarded(
    namespace: string,
    key: string,
    path: string,
    intended: BlobRef | undefined,
    removal: boolean,
    force: boolean,
    signal: AbortSignal,
  ): Promise<ContentParts | undefined | "skipped"> {
    if (
      !this.#chunkStore.readsSizes && !removal && !force && !this.#replaying
    ) {
      return "skipped";
    }
    // Target resolution just found nothing there; an existing file is always
    // looked at again, as it stands just before its overwrite.
    if (!removal && !force && this.#paths.nothingAt(path)) return undefined;
    let file: Deno.FsFile;
    try {
      const info = await Deno.lstat(path);
      if (!info.isFile || info.size <= MAX_INLINE_BYTES) return undefined;
      if (!force && !this.#replaying && this.#recordsWrittenFiles) {
        const written = this.#state.writtenFile(namespace, key);
        if (
          written !== undefined && stillAsWritten(written, info) &&
          intended?.sha256 !== written.blob.sha256
        ) {
          return contentPartsOf(written.blob);
        }
      }
      file = await Deno.open(path, { read: true });
    } catch (error) {
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
      ) {
        return undefined;
      }
      throw error;
    }
    return await refOfFile(this.#chunkStore, file, signal);
  }

  /**
   * records only when the path still shows the temp file's inode, unchanged, so
   * a file another process put there is never taken for this one; on Windows
   * nothing is recorded and the guard reads the file
   */
  async #noteWritten(
    namespace: string,
    key: string,
    path: string,
    blob: BlobRef,
    temp: Deno.FileInfo,
  ): Promise<void> {
    if (
      !this.#recordsWrittenFiles || blob.size <= MAX_INLINE_BYTES ||
      temp.ino === null
    ) {
      return;
    }
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch {
      return;
    }
    if (
      !info.isFile || info.ino !== temp.ino || info.dev !== temp.dev ||
      info.size !== temp.size || info.size !== blob.size ||
      info.mtime === null || info.mtime.getTime() !== temp.mtime?.getTime()
    ) {
      return;
    }
    const file: WrittenFile = {
      namespace,
      recordKey: key,
      blob,
      size: info.size,
      ino: temp.ino,
      dev: info.dev,
      mtime: info.mtime.getTime(),
      ...(info.ctime === null ? {} : { ctime: info.ctime.getTime() }),
    };
    if (this.#writtenBuffer !== undefined) this.#writtenBuffer.push(file);
    else this.#state.recordWrittenFile(file);
  }

  /**
   * a copy made by hard link shares its inode with a checkout file, so an
   * in-place edit would change the copy too; across devices it is copied,
   * synced, then removed
   */
  async #moveAside(
    namespace: string,
    key: string,
    path: string,
    file: ContentParts,
    cause: ChunkPutError,
    source: ChangeSource,
    signal: AbortSignal,
  ): Promise<void> {
    const target = atRiskCopyPath(this.#stateDir, namespace, file.sha256);
    const dir = dirname(target);
    const fail = (reason: string, error: unknown) =>
      new CheckoutCopyAtRiskError(
        namespace,
        source.partition,
        source.seq,
        path,
        reason,
        { cause: error },
      );
    try {
      await Deno.mkdir(dir, { recursive: true });
    } catch (error) {
      throw fail(errorMessage(error), error);
    }
    // The copy's entries, up to the state directory (the mkdir may have
    // made `at-risk/` itself), are durable before the checkout's entry
    // for the file can go.
    const syncTarget = async () => {
      for (const synced of [dir, dirname(dir), this.#stateDir]) {
        await this.#syncDirectory(synced);
      }
    };
    if (
      this.#state.hasAtRiskCopy(namespace, file.sha256) &&
      await this.#holdsContent(target, file, signal)
    ) {
      await syncTarget();
      await Deno.remove(path);
    } else {
      // Across devices the source stays until its copy is durable.
      let copied = false;
      try {
        await this.#rename(path, target);
      } catch (error) {
        if (!isCrossDevice(error)) throw fail(errorMessage(error), error);
        if (this.#state.atRiskBytes() + file.size > this.#atRiskCopyBytes) {
          throw fail(
            `copying it across devices would take the at-risk copies past ${this.#atRiskCopyBytes} bytes`,
            error,
          );
        }
        try {
          await copyDurably(path, target);
        } catch (copyError) {
          throw fail(errorMessage(copyError), copyError);
        }
        copied = true;
      }
      await syncTarget();
      if (copied) await Deno.remove(path);
    }
    await this.#syncDirectory(dirname(path));
    const now = this.#clock();
    this.#state.recordAtRiskCopy({
      namespace,
      sha256: file.sha256,
      recordKey: key,
      blob: file.ref,
      size: file.size,
      createdAt: now,
      lastAttempt: now,
    });
    this.#paths.clear();
    if (!warnedAtRisk) {
      warnedAtRisk = true;
      logger
        .warn`The datastore refused to store chunks only ${key} in this checkout still held (${cause.message}), so the file was moved aside into ${dir}; a later command with write access to the datastore stores them. Run \`swamp doctor datastores\` for details`;
    }
  }

  /**
   * leaves the file in place and puts a copy in at-risk/; a hard link costs no
   * space, else it is copied within the cap; a copy that cannot be made is only
   * logged and the next guard of the file tries again
   */
  async #copyAside(
    namespace: string,
    key: string,
    path: string,
    file: ContentParts,
    cause: ChunkPutError,
    signal: AbortSignal,
  ): Promise<void> {
    const target = atRiskCopyPath(this.#stateDir, namespace, file.sha256);
    const dir = dirname(target);
    try {
      // A copy of the same bytes may be aside already, recorded or not.
      if (!await this.#holdsContent(target, file, signal)) {
        await Deno.mkdir(dir, { recursive: true });
        await Deno.remove(target).catch((error) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
        try {
          await Deno.link(path, target);
          // The checkout's bytes may never have been synced.
          await this.#syncFile(target);
        } catch (error) {
          await Deno.remove(target).catch(() => {});
          if (this.#state.atRiskBytes() + file.size > this.#atRiskCopyBytes) {
            throw error;
          }
          await copyDurably(path, target);
        }
        for (const synced of [dir, dirname(dir), this.#stateDir]) {
          await this.#syncDirectory(synced);
        }
      }
    } catch (error) {
      logger
        .warn`The datastore refused to store chunks only ${key} in this checkout still holds (${cause.message}), and no copy of it could be put aside (${error}); the file stays, and a later command stores them`;
      return;
    }
    const now = this.#clock();
    this.#state.recordAtRiskCopy({
      namespace,
      sha256: file.sha256,
      recordKey: key,
      blob: file.ref,
      size: file.size,
      createdAt: now,
      lastAttempt: now,
    });
    if (!warnedAtRisk) {
      warnedAtRisk = true;
      logger
        .warn`The datastore refused to store chunks only ${key} in this checkout still holds (${cause.message}), so a copy of the file was put aside into ${dir}; a later command with write access to the datastore stores them. Run \`swamp doctor datastores\` for details`;
    }
  }

  /**
   * by size and then hash: a hard-link copy shares its inode with a checkout
   * file, so an in-place edit changes the copy while the old hash still names
   * it; size alone proves nothing
   */
  async #holdsContent(
    path: string,
    content: { readonly sha256: string; readonly size: number },
    signal: AbortSignal,
  ): Promise<boolean> {
    if (await sizeOf(path) !== content.size) return false;
    let file: Deno.FsFile;
    try {
      file = await Deno.open(path, { read: true });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
    const held = await refOfFile(this.#chunkStore, file, signal);
    return held.sha256 === content.sha256 && held.size === content.size;
  }

  /**
   * a copy whose hash does not match its name (a hard link edited in place) is
   * deleted with a warning; after an unauthorised refusal no copy is tried
   * again in this process; never fails the section
   */
  async #retryAtRiskCopies(signal: AbortSignal): Promise<void> {
    if (this.#atRiskRefused) return;
    const now = this.#clock().getTime();
    if (
      this.#atRiskListedAt === undefined ||
      now - this.#atRiskListedAt >= AT_RISK_LIST_EVERY_MS
    ) {
      this.#atRiskListedAt = now;
      this.#stats?.bump("at_risk_listed");
      try {
        await this.#adoptAtRiskCopies();
      } catch (error) {
        logger.warn`Cannot list the read model's at-risk copies: ${error}`;
      }
    }
    const due = this.#state.atRiskDue(
      AT_RISK_RETRIES,
      now - RETRY_INTERVAL_MS,
    );
    for (const copy of due) {
      signal.throwIfAborted();
      const path = atRiskCopyPath(this.#stateDir, copy.namespace, copy.sha256);
      try {
        if (!await this.#storeAtRiskCopy(copy, path, signal)) {
          logger
            .warn`The at-risk copy ${path} no longer holds the content it is named for, so it cannot store that content's chunks and was deleted`;
        }
        await Deno.remove(path).catch((error) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
        this.#state.deleteAtRiskCopy(copy.namespace, copy.sha256);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof Deno.errors.NotFound) {
          // Deleted by hand: nothing is left to store.
          this.#state.deleteAtRiskCopy(copy.namespace, copy.sha256);
          continue;
        }
        this.#state.noteAtRiskAttempt(copy.namespace, copy.sha256, now);
        logger.debug`Cannot store the at-risk copy ${path} yet: ${error}`;
        if (error instanceof ChunkPutError && isUnauthorised(error.cause)) {
          this.#atRiskRefused = true;
          return;
        }
      }
    }
  }

  /**
   * checks the storage before reading the copy, and the copy's hash against its
   * name before storing, resolving false and storing nothing on a mismatch;
   * rejects with NotFound when the copy is gone
   */
  async #storeAtRiskCopy(
    copy: StoredAtRiskCopy,
    path: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const ns = namespaceOf(copy.namespace);
    await Deno.lstat(path);
    // A copy recorded without its reference, after a crash, is cut first.
    const { ref, parts } = copy.blob !== undefined
      ? { ref: copy.blob, parts: partsWithOffsets(copy.blob) }
      : await refOfFile(
        this.#chunkStore,
        await Deno.open(path, { read: true }),
        signal,
      );
    if (copy.blob === undefined && ref.sha256 !== copy.sha256) return false;
    const missing = new Set(await this.#chunkStore.missing(ns, ref, signal));
    const absent = uniqueParts(
      parts.filter((part) => missing.has(part.sha256)),
    );
    // `missing` reports a chunk of the right size as present, so on a
    // storage that reads sizes the rest are read: a copy moved aside for a
    // damaged chunk of the right size is the only good copy of it.
    const held = this.#chunkStore.readsSizes
      ? uniqueParts(parts.filter((part) => !missing.has(part.sha256)))
      : [];
    if (absent.length === 0 && held.length === 0) return true;
    const referenced = await this.#referencedChunks(
      copy.namespace,
      [...absent, ...held].map((part) => part.sha256),
    );
    const need = absent.filter((part) => referenced.has(part.sha256));
    const named = held.filter((part) => referenced.has(part.sha256));
    if (named.length > 0) {
      for (
        const part of await this.#chunkStore.verifyParts(ns, named, signal)
      ) {
        need.push(part);
      }
    }
    if (need.length === 0) return true;
    if (
      copy.blob !== undefined &&
      !await this.#holdsContent(path, copy.blob, signal)
    ) {
      // Gone between the lstat and now reads as gone.
      await Deno.lstat(path);
      return false;
    }
    const { stored, changed } = await this.#chunkStore.putParts(
      ns,
      fileRangeReader(path),
      need,
      signal,
    );
    await this.#chunkStore.syncStored(ns, stored, signal);
    if (changed.length > 0) {
      throw new Error(
        `the copy no longer holds chunk ${changed[0]} at its offset`,
      );
    }
    return true;
  }

  /**
   * records copies a crash left without their row (moved aside, row never
   * committed); removes stale temp files from a crash mid-copy that this
   * process is not writing
   */
  async #adoptAtRiskCopies(): Promise<void> {
    const root = join(this.#stateDir, AT_RISK_DIR);
    let namespaces: Deno.DirEntry[];
    try {
      namespaces = await Array.fromAsync(Deno.readDir(root));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of namespaces) {
      if (!entry.isDirectory) continue;
      const namespace = entry.name === storageNamespaceOf(SOLO_NAMESPACE)
        ? ""
        : entry.name;
      for await (const copy of Deno.readDir(join(root, entry.name))) {
        if (copy.isFile && AT_RISK_TEMP.test(copy.name)) {
          await this.#removeStaleTemp(join(root, entry.name, copy.name));
          continue;
        }
        if (!copy.isFile || !/^[0-9a-f]{64}$/.test(copy.name)) continue;
        if (this.#state.hasAtRiskCopy(namespace, copy.name)) continue;
        const size = await sizeOf(join(root, entry.name, copy.name));
        if (size === undefined) continue;
        this.#state.recordAtRiskCopy({
          namespace,
          sha256: copy.name,
          recordKey: "",
          size,
          createdAt: this.#clock(),
          lastAttempt: new Date(0),
        });
      }
    }
  }

  async #removeStaleTemp(path: string): Promise<void> {
    if (copiesInFlight.has(path)) return;
    try {
      const modified = (await Deno.lstat(path)).mtime?.getTime();
      if (
        modified !== undefined &&
        this.#clock().getTime() - modified < AT_RISK_TEMP_GRACE_MS
      ) {
        return;
      }
      await Deno.remove(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  /**
   * on a storage that reads chunk sizes a record is retried only once its chunk
   * appeared or changed; otherwise once per RETRY_INTERVAL_MS from its last
   * try; never fails the catch-up
   */
  async #retryUnreadable(signal: AbortSignal): Promise<void> {
    // a retry reads again, so a chunk stored since this run met it is found
    this.#missingChunks?.clear();
    const attempts: StoredUnreadableRecord[] = [];
    try {
      await this.#retryUnreadableRecords(signal, attempts);
    } catch (error) {
      try {
        this.#state.noteUnreadableAttempts(attempts);
      } catch (noted) {
        logger.debug`Could not record the unreadable records tried: ${noted}`;
      }
      throw error;
    }
    this.#state.noteUnreadableAttempts(attempts);
  }

  async #retryUnreadableRecords(
    signal: AbortSignal,
    attempts: StoredUnreadableRecord[],
  ): Promise<void> {
    const now = this.#clock();
    for (const record of this.#state.unreadableDue(UNREADABLE_RETRIES)) {
      signal.throwIfAborted();
      const blob = record.blob;
      const owner = this.#state.fileOwnership(
        record.namespace,
        record.recordKey,
      );
      if (
        owner === undefined || !owner.present ||
        owner.owner !== record.partition || owner.mark !== record.position ||
        // a key the checkout never projects has no file of the read model's to
        // retry
        this.#unprojected(record.namespace, record.recordKey)
      ) {
        // The file no longer shows this put. Every commit that moves a
        // key's ownership decides the key and forgets its row with it, so
        // no later commit would: the row would head every retry forever.
        // A compacted-base load drops such rows the same way.
        this.#state.forgetUnreadable(record.namespace, record.recordKey);
        continue;
      }
      let seen: StoredUnreadableRecord = { ...record, lastAttempt: now };
      if (blob === undefined) {
        // Nothing to retry: looked at, so the next catch-up looks at
        // others first.
        attempts.push(seen);
        continue;
      }
      const ns = namespaceOf(record.namespace);
      const chunk = record.chunk;
      if (this.#chunkStore.readsSizes && chunk !== undefined) {
        let stat:
          | { readonly size: number; readonly lastModified: Date }
          | undefined;
        try {
          stat = (await this.#chunkStore.stat(ns, [chunk], signal))?.get(
            chunk,
          );
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          // Looked at: the next catch-up looks at others first, and sees
          // the chunk as it was.
          attempts.push(seen);
          logger
            .debug`Could not look at ${chunk} for ${record.recordKey}: ${error}`;
          continue;
        }
        const { chunkSize: _size, chunkMtime: _mtime, ...rest } = seen;
        seen = stat === undefined ? rest : {
          ...rest,
          chunkSize: stat.size,
          chunkMtime: stat.lastModified.getTime(),
        };
        if (
          seen.chunkSize === record.chunkSize &&
          seen.chunkMtime === record.chunkMtime
        ) {
          // Looked at: the next catch-up looks at others first.
          attempts.push(seen);
          continue;
        }
      } else if (
        // No chunk to watch: once per interval, measured from the last
        // retry, so a skip leaves the time as it was.
        now.getTime() - record.lastAttempt.getTime() < RETRY_INTERVAL_MS
      ) {
        continue;
      }
      let path: string | undefined;
      try {
        path = await this.#target(
          record.namespace,
          RecordKey.create(record.recordKey),
          true,
          "the retry of an unreadable record",
        );
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        logger.warn`Not retrying ${record.recordKey}: ${error}`;
        path = undefined;
      }
      if (path === undefined) {
        attempts.push(seen);
        continue;
      }
      const batch = this.#writeBatch();
      try {
        await this.#writeContent(
          record.namespace,
          record.recordKey,
          path,
          withAccess({ blob }, record.access),
          signal,
          batch,
          { partition: record.partition, seq: record.seq },
        );
        await batch.barrier();
        this.#state.clearUnreadable(
          record.namespace,
          record.recordKey,
          this.#boot,
        );
        logger.info`${record.recordKey} is readable again and was written`;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof CheckoutCopyAtRiskError) throw error;
        attempts.push(await this.#failedRetry(seen, blob, error, signal));
        logger.debug`${record.recordKey} is still unreadable: ${error}`;
      } finally {
        batch.discard();
      }
    }
  }

  /**
   * so the next retry waits for the chunk failing now, not one that came back;
   * a failure naming no chunk, or a chunk that cannot be found, keeps seen
   */
  async #failedRetry(
    seen: StoredUnreadableRecord,
    blob: BlobRef,
    error: unknown,
    signal: AbortSignal,
  ): Promise<StoredUnreadableRecord> {
    if (!isChunkError(error)) return seen;
    try {
      const failing = await this.#unreadable(
        seen.namespace,
        seen.recordKey,
        withAccess(
          { partition: seen.partition, seq: seen.seq, position: seen.position },
          seen.access,
        ),
        blob,
        error,
        signal,
      );
      return failing.chunk === undefined ? seen : failing;
    } catch (lookup) {
      if (signal.aborted) throw signal.reason;
      logger
        .debug`Cannot tell which chunk of ${seen.recordKey} fails: ${lookup}`;
      return seen;
    }
  }
}

const warnedUnreadable = new Set<string>();

let warnedAtRisk = false;

function warnUnreadable(record: UnreadableRecord): void {
  const id = `${record.namespace}\u0000${record.recordKey}`;
  if (warnedUnreadable.has(id)) return;
  warnedUnreadable.add(id);
  logger.warn`${record.recordKey} cannot be read: chunk ${
    record.chunk ?? "(unknown)"
  } is ${record.reason} in the datastore, so its file is absent from this checkout. ${
    unreadableRecordAdvice(record.recordKey)
  }`;
}

function isChunkError(
  error: unknown,
): error is ChunkMissingError | ChunkIntegrityError {
  return error instanceof ChunkMissingError ||
    error instanceof ChunkIntegrityError;
}

function isCrossDevice(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as { code?: unknown }).code === "EXDEV" ||
    /cross-device|os error 18\b/i.test(error.message) ||
    // ERROR_NOT_SAME_DEVICE; on POSIX 17 is EEXIST.
    (Deno.build.os === "windows" && /os error 17\b/.test(error.message));
}

const UNAUTHORISED_CODES = new Set([
  "accessdenied",
  "accessdeniedexception",
  "allaccessdisabled",
  "eacces",
  "eperm",
  "forbidden",
  "invalidaccesskeyid",
  "permissiondenied",
  "unauthenticated",
  "unauthorized",
]);

/**
 * a put refused for want of rights: PermissionDenied, or an error or cause
 * carrying HTTP 401/403 or an access-denied code; a message alone counts only
 * when it names both status and refusal
 */
function isUnauthorised(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    if (current instanceof Deno.errors.PermissionDenied) return true;
    if (typeof current !== "object") break;
    const fields = current as Record<string, unknown>;
    const nested = (holder: unknown, name: string): unknown =>
      typeof holder === "object" && holder !== null
        ? (holder as Record<string, unknown>)[name]
        : undefined;
    const statuses = [
      fields.status,
      fields.statusCode,
      fields.httpStatusCode,
      fields.code,
      nested(fields.$metadata, "httpStatusCode"),
      nested(fields.response, "status"),
    ];
    if (statuses.some((status) => status === 401 || status === 403)) {
      return true;
    }
    for (const name of [fields.code, fields.Code, fields.name]) {
      if (
        typeof name === "string" && UNAUTHORISED_CODES.has(name.toLowerCase())
      ) {
        return true;
      }
    }
    current = fields.cause;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b40[13]\b.*\b(?:unauthori[sz]ed|forbidden|access ?denied)\b|\b(?:unauthori[sz]ed|forbidden|access ?denied)\b.*\b40[13]\b/i
    .test(message);
}

function uniqueParts(parts: readonly ContentPart[]): ContentPart[] {
  const seen = new Set<string>();
  return parts.filter((part) => {
    if (seen.has(part.sha256)) return false;
    seen.add(part.sha256);
    return true;
  });
}

function partsOf(ref: BlobRef): readonly ContentPart[] {
  return partsWithOffsets(ref);
}

function contentPartsOf(blob: BlobRef): ContentParts {
  return {
    ref: blob,
    sha256: blob.sha256,
    size: blob.size,
    parts: partsWithOffsets(blob),
  };
}

/**
 * Whether `info`, a stat of the file at a written file's path, shows it as
 * the read model wrote it: the same inode, size, and modification and change
 * times. Any write, truncation, rename over it or `utime` changes one.
 */
function stillAsWritten(written: WrittenFile, info: Deno.FileInfo): boolean {
  return info.ino === written.ino && info.dev === written.dev &&
    info.size === written.size &&
    info.mtime?.getTime() === written.mtime &&
    (info.ctime?.getTime() ?? undefined) === written.ctime;
}

function partsWithOffsets(ref: BlobRef): ContentPart[] {
  const parts = ref.parts ?? [{ sha256: ref.sha256, size: ref.size }];
  let offset = 0;
  return parts.map(({ sha256, size }) => {
    const part = { sha256, size, offset };
    offset += size;
    return part;
  });
}

function fileRangeReader(path: string): ContentRangeReader {
  return async (offset, length, signal) => {
    signal.throwIfAborted();
    const file = await Deno.open(path, { read: true });
    try {
      await file.seek(offset, Deno.SeekMode.Start);
      const bytes = new Uint8Array(length);
      let read = 0;
      while (read < length) {
        signal.throwIfAborted();
        const n = await file.read(bytes.subarray(read));
        if (n === null) break;
        read += n;
      }
      return bytes.subarray(0, read);
    } finally {
      file.close();
    }
  };
}

/**
 * Cuts the open `file` as `chunkStore` would, closing it on every path: its
 * readable closes it when read to the end, and an abort or a failure before
 * or during the read leaves it to this.
 */
async function refOfFile(
  chunkStore: ChunkStore,
  file: Deno.FsFile,
  signal: AbortSignal,
): Promise<ContentParts> {
  try {
    return await chunkStore.refOf(file.readable, signal);
  } finally {
    try {
      file.close();
    } catch {
      // Already closed by its readable.
    }
  }
}

/**
 * Syncs the existing file at `path`: through a writable handle, which
 * Windows needs, or a read handle where it cannot be opened for writing
 * (POSIX syncs either).
 */
async function syncExistingFile(path: string): Promise<void> {
  let handle: Deno.FsFile;
  try {
    handle = await Deno.open(path, { read: true, write: true });
  } catch (error) {
    if (
      !(error instanceof Deno.errors.PermissionDenied) ||
      Deno.build.os === "windows"
    ) {
      throw error;
    }
    handle = await Deno.open(path, { read: true });
  }
  try {
    await handle.sync();
  } finally {
    handle.close();
  }
}

async function sizeOf(path: string): Promise<number | undefined> {
  try {
    const info = await Deno.lstat(path);
    return info.isFile ? info.size : undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/**
 * Copies `from` to `to` through a synced temp file and a rename in `to`'s
 * directory, so `to` never holds a partial copy.
 */
async function copyDurably(from: string, to: string): Promise<void> {
  const tmp = join(dirname(to), `.${crypto.randomUUID()}.tmp`);
  copiesInFlight.add(tmp);
  try {
    await Deno.copyFile(from, tmp);
    const file = await Deno.open(tmp, { read: true, write: true });
    try {
      await file.sync();
    } finally {
      file.close();
    }
    await Deno.rename(tmp, to);
  } catch (error) {
    await Deno.remove(tmp).catch(() => {});
    throw error;
  } finally {
    copiesInFlight.delete(tmp);
  }
}

const AT_RISK_TEMP = /^\.[0-9a-f-]{36}\.tmp$/;

const copiesInFlight = new Set<string>();

function appliedRecord(
  put: PutOp | null,
  principal: string | undefined,
): AppliedRecord | null {
  if (put === null) return null;
  // Only a commit with no principal is serve's own (or an HA peer's); an
  // empty one is recorded as unknown, never as serve's.
  const writer = principal === undefined
    ? ""
    : principal === ""
    ? undefined
    : principal;
  return withAccess(
    "blob" in put.content
      ? {
        sha256: put.sha256,
        blob: put.content.blob,
        ...(writer === undefined ? {} : { writer }),
      }
      : { sha256: put.sha256, ...(writer === undefined ? {} : { writer }) },
    put.access,
  );
}

function withAccess<T extends object>(
  value: T,
  access: FileAccess | undefined,
): T & { readonly access?: FileAccess } {
  return access === undefined ? value : { ...value, access };
}

/**
 * Removes a record's file, after `batch` lets go of it. A missing file is
 * fine. A directory at the key (a tombstone of a name directory) is removed
 * only when empty: its files are other records. The caller has the right
 * directory synced.
 */
async function removeRecordFile(
  path: string,
  batch: DurableWriteBatch,
): Promise<"file" | "directory" | undefined> {
  await batch.release(path);
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  if (info.isDirectory) {
    for await (const _ of Deno.readDir(path)) return undefined;
  }
  await Deno.remove(path);
  return info.isDirectory ? "directory" : "file";
}

interface PathConflict {
  readonly kind: "under-file" | "directory";
  readonly reason: string;
}

async function pathConflict(
  root: string,
  segments: readonly string[],
  paths: PathCache,
  exactSpelling: boolean,
): Promise<{ conflict?: PathConflict; missingFrom?: number }> {
  for (let i = 1; i <= segments.length; i++) {
    const prefix = join(root, ...segments.slice(0, i));
    if (i < segments.length && paths.isDirectory(prefix)) continue;
    const at = segments.slice(0, i).join("/");
    let kind = paths.facts(prefix, exactSpelling);
    if (kind === "absent") return { missingFrom: i };
    if (kind === undefined) {
      const creations = paths.creations;
      paths.count("path_lstats");
      let info: Deno.FileInfo;
      let linked = false;
      try {
        info = await Deno.lstat(prefix);
        if (info.isSymlink) {
          linked = true;
          paths.noteLink();
          paths.count("path_stats");
          info = await Deno.stat(prefix);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        paths.count("path_notfound");
        // mkdir cannot replace a link to nothing, so every retry would fail
        if (linked && i < segments.length) {
          return {
            conflict: {
              kind: "under-file",
              reason: `${at} is a link to nothing, so it cannot hold a record`,
            },
          };
        }
        // only an lstat that found no entry at all, so no link, says absent
        if (!linked && i < segments.length) {
          paths.noteMissing(prefix, creations);
        }
        return { missingFrom: i };
      }
      // the lstat above has noted any link this kind came through
      kind = info.isDirectory ? "directory" : "file";
      paths.noteKind(prefix, kind);
    }
    if (i < segments.length && kind !== "directory") {
      return {
        conflict: {
          kind: "under-file",
          reason: `${at} is a file, so it cannot hold a record`,
        },
      };
    }
    if (i === segments.length && kind === "directory") {
      return {
        conflict: { kind: "directory", reason: `${at} is a directory` },
      };
    }
  }
  return {};
}

/**
 * stat first, as the guard reads a file: a link, a directory or a file
 * hard-linked from elsewhere never holds the bytes
 */
async function holdsBytes(path: string, bytes: Uint8Array): Promise<boolean> {
  let held: Uint8Array;
  try {
    const info = await Deno.lstat(path);
    // A file linked from elsewhere is replaced, as a write replaces it.
    if (!info.isFile || (info.nlink ?? 1) > 1) return false;
    if (info.size !== bytes.length) return false;
    held = await Deno.readFile(path);
  } catch {
    return false;
  }
  if (held.length !== bytes.length) return false;
  for (let i = 0; i < held.length; i++) {
    if (held[i] !== bytes[i]) return false;
  }
  return true;
}

async function holdsSha256(path: string, sha256: string): Promise<boolean> {
  try {
    const info = await Deno.lstat(path);
    if (!info.isFile || (info.nlink ?? 1) > 1) return false;
    const hash = createHash("sha256");
    const file = await Deno.open(path);
    for await (const chunk of file.readable) hash.update(chunk);
    return hash.digest("hex") === sha256;
  } catch {
    return false;
  }
}

const OVERLAY_UNDO_DIR = "_datastore_v3_overlay_undo";
const OVERLAY_UNDO_TIMEOUT_MS = 30_000;

/** a hard link keeps the old bytes once a write renames over the path */
async function stashOf(path: string, stash: string): Promise<string> {
  await Deno.mkdir(stash, { recursive: true });
  const saved = join(stash, crypto.randomUUID());
  try {
    await Deno.link(path, saved);
  } catch {
    await Deno.copyFile(path, saved);
  }
  return saved;
}

/** a stashed copy left behind costs disk, never the recovery */
async function removeQuietly(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      logger.debug`Could not remove ${path}: ${error}`;
    }
  }
}

/** kept while it holds anything */
async function removeEmptyDir(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch {
    // absent, or not empty
  }
}

/**
 * always true on Windows, which keeps no modes; false when it cannot be
 * stat'ed, so the write that follows finds out why
 */
async function hasAccess(
  path: string,
  access: FileAccess | undefined,
): Promise<boolean> {
  if (Deno.build.os === "windows") return true;
  try {
    const { mode } = await Deno.lstat(path);
    return mode === null || satisfiesAccess(mode, access);
  } catch {
    return false;
  }
}

/**
 * a file the state cannot describe, or that cannot be read, never matches: the
 * replay that follows rewrites it, where an error here would refuse every
 * catch-up
 */
async function holdsExpected(
  path: string,
  file: UnsyncedFile,
): Promise<boolean> {
  if (file.expect === "unknown") return false;
  try {
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch (error) {
      // Under a file, the path cannot exist either.
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.NotADirectory
      ) {
        return file.expect === "absent";
      }
      throw error;
    }
    if (file.expect !== "present") return info.isDirectory;
    if (!info.isFile) return false;
    const hash = createHash("sha256");
    // The readable closes the file when it ends or fails.
    const handle = await Deno.open(path, { read: true });
    for await (const piece of handle.readable) hash.update(piece);
    return hash.digest("hex") === file.sha256;
  } catch (error) {
    logger.warn`Cannot check ${path} after a restart: ${error}`;
    return false;
  }
}

/**
 * anything else there (a directory, link, FIFO or unreadable file) is left to
 * the guard the write runs next
 */
async function fileDigest(path: string): Promise<string | undefined> {
  try {
    if (!(await Deno.lstat(path)).isFile) return undefined;
    const hash = createHash("sha256");
    // The readable closes the file when it ends or fails.
    const handle = await Deno.open(path, { read: true });
    for await (const piece of handle.readable) hash.update(piece);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + SEPARATOR);
}

/** path or one of its ancestors is in dirs: one lookup per separator */
function atOrUnder(path: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.has(path)) return true;
  for (let at = path.lastIndexOf(SEPARATOR); at > 0;) {
    if (dirs.has(path.slice(0, at))) return true;
    at = path.lastIndexOf(SEPARATOR, at - 1);
  }
  return false;
}

interface ListedNames {
  readonly exact: ReadonlySet<string>;
  readonly folded: ReadonlyMap<string, string>;
}

type PathKind = "file" | "directory";
type PathFact = "absent" | PathKind;

// Two such names reach one file only by ASCII case, on any filesystem: no
// trailing dot or space, short-name tilde, stream colon or device name.
const PLAIN_NAME =
  /^(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[a-z0-9_\-+@=,.]*[a-z0-9_\-+@=,]$/i;

class CreatedNames {
  readonly #exact = new Set<string>();
  readonly #lower = new Set<string>();
  #unplain = false;

  add(name: string): void {
    this.#exact.add(name);
    if (PLAIN_NAME.test(name)) this.#lower.add(name.toLowerCase());
    else this.#unplain = true;
  }

  mayHold(name: string, exactSpelling: boolean): boolean {
    if (exactSpelling) return this.#exact.has(name);
    if (this.#unplain || !PLAIN_NAME.test(name)) return true;
    return this.#lower.has(name.toLowerCase());
  }
}

class FoldedKeys {
  readonly #keys = new Map<string, Set<string>>();

  add(key: string): void {
    const folded = foldSpelling(key);
    const keys = this.#keys.get(folded) ?? new Set<string>();
    keys.add(key);
    this.#keys.set(folded, keys);
  }

  others(folded: string, key: string): string[] {
    const others: string[] = [];
    for (const other of this.#keys.get(folded) ?? []) {
      if (other !== key) others.push(other);
    }
    return others;
  }
}

/**
 * a removal forgets the facts it falsified; moveAside, a failed pooled write
 * and section start clear it; creating anything drops missing facts; no other
 * process writes into the tree within one section
 */
const FORGET_SCAN_PER_DIR = 64;

class PathCache {
  readonly #kinds = new Map<string, PathKind>();
  readonly #missing = new Set<string>();
  /** by real path, so a symlinked spelling of the directory finds it */
  readonly #created = new Map<string, CreatedNames>();
  #creations = 0;
  readonly #count: (name: string, n?: number) => void;
  readonly #factsOn: boolean;
  readonly #resolved = new Map<string, string>();
  readonly #absent = new Map<string, readonly string[]>();
  readonly #existing = new Set<string>();
  readonly #nothingAt = new Set<string>();
  #generation = 0;
  /** kept for one page at most, and forgotten whenever a write adds a name */
  readonly #listings = new Map<string, ListedNames | "unchecked">();
  /** warned about once each, across sections */
  readonly #unlistable = new Set<string>();
  #linked = false;

  get linked(): boolean {
    return this.#linked;
  }

  noteLink(): void {
    this.#linked = true;
  }

  constructor(
    count: (name: string, n?: number) => void,
    factsOn: boolean,
  ) {
    this.#count = count;
    this.#factsOn = factsOn;
  }

  count(name: string): void {
    this.#count(name);
  }

  isDirectory(path: string): boolean {
    return this.#kinds.get(path) === "directory";
  }

  markDirectory(path: string): void {
    this.#kinds.set(path, "directory");
  }

  noteKind(path: string, kind: PathKind): void {
    this.#kinds.set(path, kind);
  }

  /** exactSpelling only where the root folds no spelling; elsewhere names compare as a folding filesystem might join them */
  facts(path: string, exactSpelling: boolean): PathFact | undefined {
    if (!this.#factsOn) return undefined;
    const kind = this.#kinds.get(path);
    if (kind !== undefined) return kind;
    if (this.#missing.size > 0) {
      for (let at = path;; at = dirname(at)) {
        if (this.#missing.has(at)) return "absent";
        if (dirname(at) === at) break;
      }
    }
    const parent = this.#resolved.get(dirname(path));
    const names = parent === undefined ? undefined : this.#created.get(parent);
    if (names !== undefined && !names.mayHold(basename(path), exactSpelling)) {
      return "absent";
    }
    return undefined;
  }

  /** changes whenever this section may create a file or directory */
  get creations(): number {
    return this.#creations;
  }

  /** dropped when something was created since the probe began */
  noteMissing(dir: string, creations: number): void {
    if (this.#factsOn && creations === this.#creations) this.#missing.add(dir);
  }

  /**
   * called as a write that may create a name starts and as it ends: what it
   * creates can be any missing path's alias, through a symlink or a spelling
   */
  noteCreating(): void {
    this.#creations++;
    this.#missing.clear();
  }

  markCreated(dir: string): void {
    this.#kinds.set(dir, "directory");
    const parent = this.#resolved.get(dirname(dir));
    // a new name in a directory of unknown real path could be in any of them
    if (parent === undefined) {
      this.#created.clear();
      return;
    }
    const real = join(parent, basename(dir));
    this.#resolved.set(dir, real);
    this.#created.get(parent)?.add(basename(dir));
    if (!this.#created.has(real)) this.#created.set(real, new CreatedNames());
  }

  /** a file this section wrote or queued; a meeting probe waits for it to land */
  noteWritten(path: string, existed: boolean): void {
    this.#kinds.set(path, "file");
    const parent = this.#resolved.get(dirname(path));
    if (parent !== undefined) this.#created.get(parent)?.add(basename(path));
    else if (!existed) this.#created.clear();
  }

  noteAbsent(path: string, dirs: readonly string[]): void {
    this.#absent.set(path, dirs);
  }

  takeAbsent(path: string): readonly string[] | undefined {
    const dirs = this.#absent.get(path);
    this.#absent.delete(path);
    this.#nothingAt.delete(path);
    return dirs;
  }

  absentOf(path: string): readonly string[] | undefined {
    return this.#absent.get(path);
  }

  /** set by a put's target resolution, until its write takes the path */
  noteNothingAt(path: string, nothing: boolean): void {
    if (nothing) this.#nothingAt.add(path);
    else this.#nothingAt.delete(path);
  }

  nothingAt(path: string): boolean {
    return this.#nothingAt.has(path);
  }

  get generation(): number {
    return this.#generation;
  }

  /**
   * a path that does not exist resolves to its directory's real path and its
   * own name, so only its directory is remembered; an existing path may be a
   * symlink, and its real name may differ from the key's
   */
  async resolve(path: string): Promise<string> {
    try {
      if ((await this.#lstat(path)).isSymlink) this.#linked = true;
      return await resolveRealPath(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const dir = dirname(path);
    if (dir === path) return await resolveRealPath(path);
    return join(await this.resolveDirectory(dir), basename(path));
  }

  async resolveDirectory(dir: string): Promise<string> {
    let real = this.#resolved.get(dir);
    if (real === undefined) {
      real = await this.#resolveUncached(dir);
      this.#resolved.set(dir, real);
    }
    return real;
  }

  // A missing directory is no link and has no spelling of its own on disk, so
  // it resolves under its parent's resolution, which the cache keeps.
  async #resolveUncached(dir: string): Promise<string> {
    const parent = dirname(dir);
    if (parent === dir) return await resolveRealPath(dir);
    // nothing is under a missing directory, so no lstat there can find a link
    if (this.#withinMissing(parent)) {
      return join(await this.resolveDirectory(parent), basename(dir));
    }
    const creations = this.#creations;
    try {
      if ((await this.#lstat(dir)).isSymlink) this.#linked = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      this.noteMissing(dir, creations);
      return join(await this.resolveDirectory(parent), basename(dir));
    }
    return await resolveRealPath(dir);
  }

  async #lstat(path: string): Promise<Deno.FileInfo> {
    this.#count("path_lstats");
    try {
      return await Deno.lstat(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) this.#count("path_notfound");
      throw error;
    }
  }

  #withinMissing(path: string): boolean {
    if (!this.#factsOn || this.#missing.size === 0) return false;
    for (let at = path;; at = dirname(at)) {
      if (this.#missing.has(at)) return true;
      if (dirname(at) === at) return false;
    }
  }

  noteExisting(path: string): void {
    this.#existing.add(path);
  }

  takeExisting(path: string): boolean {
    return this.#existing.delete(path);
  }

  async listedName(
    dir: string,
    segment: string,
    readDir: (dir: string) => AsyncIterable<Deno.DirEntry>,
  ): Promise<string | undefined> {
    let listed = this.#listings.get(dir);
    if (listed === undefined) {
      listed = await this.#list(dir, readDir);
      this.#listings.set(dir, listed);
    }
    if (listed === "unchecked" || listed.exact.has(segment)) return segment;
    return listed.folded.get(foldSpelling(segment));
  }

  async #list(
    dir: string,
    readDir: (dir: string) => AsyncIterable<Deno.DirEntry>,
  ): Promise<ListedNames | "unchecked"> {
    const exact = new Set<string>();
    const folded = new Map<string, string>();
    try {
      for await (const entry of readDir(dir)) {
        exact.add(entry.name);
        folded.set(foldSpelling(entry.name), entry.name);
      }
    } catch (error) {
      // a gone directory holds no alias; an unlistable one cannot be checked
      if (error instanceof Deno.errors.NotFound) return "unchecked";
      if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
      if (!this.#unlistable.has(dir)) {
        this.#unlistable.add(dir);
        logger
          .warn`The directory ${dir} cannot be listed, so the spellings of the keys under it are not checked against other keys' files: ${error}`;
      }
      return "unchecked";
    }
    return { exact, folded };
  }

  forgetListings(): void {
    this.#listings.clear();
  }

  clear(): void {
    this.#kinds.clear();
    this.#missing.clear();
    this.#created.clear();
    this.#creations++;
    this.#resolved.clear();
    this.#absent.clear();
    this.#existing.clear();
    this.#nothingAt.clear();
    this.#listings.clear();
    this.#generation++;
  }

  /**
   * a removed file; exact only where the root folds no spelling, since an
   * alias's facts are keyed by another spelling
   */
  forgetFile(path: string, exact: boolean): void {
    if (this.#linked || !exact) {
      this.clear();
      return;
    }
    this.#kinds.delete(path);
    this.#existing.delete(path);
    this.#nothingAt.delete(path);
    this.#absent.delete(path);
    this.#listings.delete(dirname(path));
    this.#generation++;
  }

  /**
   * removed directories: every fact at or under one goes, in one pass over
   * each map; a missing fact stays, since a removal cannot make one false
   */
  forgetDirectories(dirs: readonly string[], exact: boolean): void {
    if (dirs.length === 0) return;
    if (this.#linked || !exact) {
      this.clear();
      return;
    }
    const size = this.#kinds.size + this.#resolved.size + this.#created.size +
      this.#absent.size + this.#listings.size + this.#existing.size +
      this.#nothingAt.size;
    // scanning a cache a rebuild filled is quadratic over the rebuild, so
    // past a bound the cache is dropped instead
    if (size > FORGET_SCAN_PER_DIR * dirs.length) {
      this.#count("path_forget_cleared");
      this.clear();
      return;
    }
    this.#count("path_forget_scanned", size);
    this.#count("path_dirs_forgotten", dirs.length);
    const gone = new Set(dirs);
    for (const dir of dirs) {
      const real = this.#resolved.get(dir);
      if (real !== undefined) gone.add(real);
      this.#listings.delete(dirname(dir));
    }
    const under = (path: string) => atOrUnder(path, gone);
    for (const key of [...this.#kinds.keys()]) {
      if (under(key)) this.#kinds.delete(key);
    }
    for (const [key, real] of [...this.#resolved]) {
      if (under(key) || under(real)) this.#resolved.delete(key);
    }
    for (const key of [...this.#created.keys()]) {
      if (under(key)) this.#created.delete(key);
    }
    for (const key of [...this.#absent.keys()]) {
      if (under(key)) this.#absent.delete(key);
    }
    for (const key of [...this.#listings.keys()]) {
      if (under(key)) this.#listings.delete(key);
    }
    for (const set of [this.#existing, this.#nothingAt]) {
      for (const key of [...set]) if (under(key)) set.delete(key);
    }
    this.#generation++;
  }

  /** a link seen stays seen until the section ends */
  startSection(): void {
    this.clear();
    this.#linked = false;
  }
}

function legacyBlobDetail(key: string, legacyKey: string): string {
  return `the put of ${key} names a blob still in a pre-v3 layout (${legacyKey}), which the read model cannot read`;
}

function namespaceOf(namespace: string): Namespace {
  return namespace === "" ? SOLO_NAMESPACE : restoreNamespace(namespace);
}

function decodeBase64(inline: string): Uint8Array {
  const binary = atob(inline);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * a serve refusal, a lost connection or an at-risk copy would fail a full
 * rebuild the same way, after it cleared the catalog
 */
function fallsBackToFull(error: unknown): boolean {
  return !(error instanceof ReadModelApplyRefusedError) &&
    retryableServeRefusal(error) === undefined &&
    !(error instanceof CheckoutCopyAtRiskError) && !isNetworkFailure(error);
}

/**
 * numbers first, so a mismatch costs no parse; stored rows may carry fields
 * today's schema drops, so each is compared parsed
 */
function sameStoredVersions(
  held: readonly { readonly version: number; readonly metadata: string }[],
  replayed: readonly LiveDataVersion[],
): boolean {
  if (held.length !== replayed.length) return false;
  for (let i = 0; i < held.length; i++) {
    if (held[i].version !== replayed[i].version) return false;
  }
  for (let i = 0; i < held.length; i++) {
    const parsed = DataMetadataSchema.parse(JSON.parse(held[i].metadata));
    if (canonicalJson(parsed) !== canonicalJson(replayed[i].metadata)) {
      return false;
    }
  }
  return true;
}

/** key order differs between a parsed op and a parsed row */
function canonicalJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, held: unknown) =>
      held !== null && typeof held === "object" && !Array.isArray(held)
        ? Object.fromEntries(
          Object.entries(held as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          ),
        )
        : held,
  );
}

function closedError(): Error {
  return new Error("The read model is closed");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** NFC-composed too, since HFS+ lists names decomposed */
function pendingChangeOf(
  pending: PendingWrites,
  namespace: string,
  key: string,
): PendingChange | undefined {
  return pending.changeOf(namespace, key) ??
    pending.changeOf(namespace, key.normalize("NFC"));
}

const TOMBSTONED_WALK_SAVE_MS = 1_000;

export interface TombstonedVersionDir {
  readonly partition: PartitionKey;
  readonly name: string;
  readonly version: number;
  readonly dir: string;
}

/** a model's data version directory, data/<type>/<id>/<name>/<version> */
function dataVersionDirOf(
  segments: readonly string[],
): { readonly name: string; readonly version: number } | undefined {
  const named = dataNameOfKey(`${segments.join("/")}/f`);
  if (named === undefined) return undefined;
  const typeDepth = named.type.split("/").length;
  if (segments.length !== typeDepth + 4) return undefined;
  const last = segments[segments.length - 1];
  if (!/^[1-9][0-9]{0,14}$/.test(last)) return undefined;
  return { name: named.name, version: Number(last) };
}

/** whether a walk that finished `after` has already passed `segments` */
function walkedPast(
  after: readonly string[] | undefined,
  segments: readonly string[],
): boolean {
  if (after === undefined) return false;
  for (let i = 0; i < Math.min(after.length, segments.length); i++) {
    if (segments[i] < after[i]) return true;
    if (segments[i] > after[i]) return false;
  }
  return segments.length <= after.length;
}
