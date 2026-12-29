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
  refusedDefinitionsOf,
  runRefusalOf,
} from "../persistence/refused_definitions.ts";
import { refreshRefusedDefinitions } from "./refused_definitions_refresh.ts";
import {
  type FinishedName,
  finishedNameChanges,
  finishedNames,
} from "./finished_write_recovery.ts";
import { isUuid } from "../../domain/models/uuid.ts";
import {
  ensureV3BaseFilesOwnerIndex,
  ensureV3BaseFilesRemovedIndex,
} from "./base_files_owner_index.ts";
import type { PendingWrites } from "../../domain/datastore_v3/pending_writes.ts";
import { withSpan, withSyncSpan } from "../tracing/tracer.ts";
import {
  type FollowCompactionReport,
  ServeCompactionFollower,
} from "./serve_compaction_follow.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";
import { DatabaseSync } from "node:sqlite";
import {
  commitsDbGatePath,
  openGatedDatabase,
  withGatedDatabase,
} from "./commits_db_gate.ts";
import { ensureDirSync } from "@std/fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "@std/path";
import { dirname as posixDirname } from "@std/path/posix";
import {
  CheckoutCopyAtRiskError,
  ReadModelApplyError,
  ReadModelApplyRefusedError,
  ReadModelCatchUpUnreachableError,
} from "../../domain/datastore_v3/read_model.ts";
import {
  isNetworkFailure,
  isTransientStorageFailure,
} from "./network_failure.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import {
  V3_SERVE_UNREACHABLE_CODE,
  V3_STORAGE_UNREACHABLE_CODE,
} from "../../domain/datastore_v3/writer_lease.ts";
import {
  restoreNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type { UnitOfWork } from "../../domain/datastore/unit_of_work.ts";
import {
  DEFAULT_DATASTORE_SUBDIRS,
  getDatastoreDirectories,
  isAlwaysLocal,
} from "../../domain/datastore/datastore_config.ts";
import {
  DATASTORE_FORMAT_MARKER_FILE,
  DATASTORE_FORMAT_MARKER_MAX_BYTES,
  isBlankDatastoreFormatMarker,
  parseDatastoreFormatMarker,
  V3_DATASTORE_FORMAT,
} from "../../domain/datastore/datastore_format.ts";
import {
  compilePatterns,
  isExcludedCompiled,
} from "../../domain/datastore/datastore_pattern_matcher.ts";
import {
  type ChunkCollectionReport,
  ChunkCollector,
  type SweepBatchStats,
} from "../../domain/datastore_v3/chunk_collector.ts";
import {
  type ChunkReadRetryPolicy,
  ChunkStore,
} from "../../domain/datastore_v3/chunk_store.ts";
import type { ConfigEditBases } from "../../domain/datastore_v3/config_edit_bases.ts";
import { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  type CommitOutbox,
  COMPACTED_TXN_RETENTION_MS,
  OUTBOX_RETRY_BOUND_MS,
  type OutboxEntry,
} from "../../domain/datastore_v3/commit_outbox.ts";
import type {
  CommitStore,
  CompactionProgress,
  CompactionReport,
} from "../../domain/datastore_v3/commit_store.ts";
import type { CommitLogHistory } from "../../domain/datastore_v3/commit_log_entry.ts";
import {
  compactionBound,
  compactionTarget,
  DEFAULT_COMPACTION_POLICY,
  type HistoryCompactionRun,
  notDueRun,
  retentionOf,
  withheldDue,
} from "../../domain/datastore_v3/compaction_policy.ts";
import type { WorkflowRunRepository } from "../../domain/workflows/repositories.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { V3CopySetupRacedError } from "../../domain/datastore_v3/copy_setup_raced_error.ts";
import { CatalogStore } from "../persistence/catalog_store.ts";
import { writeDatastoreFormatMarker } from "../persistence/datastore_format_marker_writer.ts";
import { FileSystemStorage } from "../persistence/fs_datastore_storage.ts";
import {
  LockCatchUpBehindError,
  serveAccessCheck,
  ServeCatchUp,
  serveLogCheck,
} from "./serve_catch_up.ts";
import { COMMIT_SECTION_LEASE_POLL, v3WriterFence } from "./v3_writer_lock.ts";
import {
  createServeCommitSink,
  type ServeUpstreamCommitStore,
} from "./serve_commit_sink.ts";
import type {
  CatchUpRequest,
  DeliveredCatchUp,
} from "./serve_datastore_client.ts";
import {
  CachedServeStorage,
  ServeChunkStorage,
} from "./serve_datastore_storage.ts";
import {
  ServeCommitMayLandError,
  ServeCommitRefusedError,
  ServeCommitsCompactedError,
  ServeNeverReadError,
  ServePartitionUnreadableError,
  ServeUnreachableError,
} from "./serve_upstream_errors.ts";
import {
  SERVE_UPSTREAM_STATE_FILE,
  ServeUpstreamState,
} from "./serve_upstream_state.ts";
import {
  noteServeInitiator,
  serveInitiatorAt,
  serveUpstreamAt,
} from "./serve_upstream_registry.ts";
import type { OfflineFlushPort } from "./offline_flush.ts";
import { createQuarantineDeposit } from "./quarantine_deposit.ts";
import { ModelChanges } from "../../domain/datastore_v3/repository_changes.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type DataMetadata,
  DataMetadataSchema,
} from "../../domain/data/data_metadata.ts";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { Commit, type CommitWriter } from "../../domain/datastore_v3/commit.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import {
  emitServeOfflineNotice,
  enterServeOffline,
  noteQueuedOffline,
  offlineContextAt,
  offlineRegisteredAt,
  serveClockOf,
  serveOfflineAt,
} from "./serve_offline.ts";
import {
  checkOfflineCommit,
  OfflineConfigEditError,
  OfflineLeaseRequiredError,
} from "../../domain/datastore_v3/offline_write_policy.ts";
import {
  dropUnconfirmedServeLease,
  heldServeLeaseOf,
  raiseServeLeaseFloor,
  shortestServeLeaseLeftMs,
} from "./serve_lease_registry.ts";
import { raiseExplicitLeaseFloor } from "./explicit_model_leases.ts";
import { syncDirectory } from "../persistence/sync_directory.ts";
import { swampPath } from "../persistence/paths.ts";
import { dropRunIndexEntries } from "../persistence/workflow_run_index.ts";
import type {
  CommitLogEngine,
  CommitLogRootRunOptions,
  CommitLogRootView,
  OpenUnitCheckpoint,
} from "../persistence/repo_unit_of_work.ts";
import { currentUnitOfWork } from "../persistence/unit_of_work_scope.ts";
import {
  appendForwardedCommit,
  appendNowFrom,
  checkpointFrom,
  commitLogParentFor,
  commitLogRootFor,
  createCommitLogUnitOfWork,
  type DataNameOfKey,
  type ForwardedCommit,
  type LostWrites,
  type UnitTracker,
} from "./commit_log_unit_of_work.ts";
import {
  AppendUnrecordedError,
  type CommitLogUnitOfWork,
  leaseLostRefusalOf,
  MayLandLaterError,
  PartitionsRefusedError,
  type TypedChange,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { isNameRefusal } from "../../domain/definitions/definition_name_taken.ts";
import { readPriorFile } from "../persistence/config_staging.ts";
import { recoverySince } from "./interrupted_writer_recovery.ts";
import { intentKindsOfOps } from "./command_landed.ts";
import {
  type CommitLogRoot,
  runInCommitLogRoot,
  wasThrownAfterCommit,
} from "./commit_log_root.ts";
import {
  createOutboxCommitSink,
  type OutboxCommitSink,
} from "./outbox_commit_sink.ts";
import { SqliteCommitOutbox } from "./sqlite_commit_outbox.ts";
import {
  recoverCommitOutbox,
  registerOwnCommitWriter,
} from "./commit_outbox_recovery.ts";
import {
  type DefinitionNames,
  definitionNamesOf,
  namesInChanges,
} from "./definition_name_claim.ts";
import { localProcess } from "./process_identity.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  DEEP_SCOPE_SUFFIX,
  type DroppedWrites,
  scopeCovers,
  scopeKey,
  TouchedScopeJournal,
  touchedScopeOf,
  WHOLE_CHECKOUT_SCOPE,
} from "./touched_scope_journal.ts";
import { writerInstance } from "./writer_instance.ts";
import { dataNameOfKey } from "../../domain/datastore_v3/recovery_scope.ts";
import { commandStopSignal } from "../process/shutdown_handlers.ts";
import {
  recordLastChange,
  removedUnrecordedSince,
  tombstonedSince,
} from "./record_last_change.ts";
import {
  type HeldPartitionLocks,
  partitionLockKey,
  partitionLocksOf,
} from "./partition_locks.ts";
import { readModelStateDir, v3CatalogPath } from "./record_path_guard.ts";
import { reconcileRefusedRuns } from "./refused_run_records.ts";
import {
  COMMIT_STORE_SCHEMA_VERSION,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";
import {
  type DroppedCommitsRepair,
  NOT_RELEASED,
  type QueuedOverlay,
  READ_MODEL_STATE_FILE,
  type RecoveryEntry,
  SqliteReadModel,
} from "./sqlite_read_model.ts";
import { ReadModelState } from "./read_model_state.ts";
import { V3Catalog } from "./v3_catalog.ts";
import {
  litestreamStateDirName,
  replicationDirName,
} from "./litestream/replication_files.ts";
import type { DatastoreStorage } from "../../domain/datastore/datastore_storage.ts";
import {
  V3_LOCAL_COPIES_DIR,
  v3BucketBindingAt,
  v3ReplicaFor,
  v3ReplicatesAt,
} from "./v3_datastore_binding.ts";

export { V3_LOCAL_COPIES_DIR };

/**
 * a read-only command holds no writer lock, so a change it stages must not be
 * committed
 */
export class ReadOnlyV3WriteError extends Error {
  constructor(readonly key: string) {
    super(
      `A read-only command tried to change ${key} on a v3 datastore; it holds ` +
        "no writer lock, so the change was refused",
    );
    this.name = "ReadOnlyV3WriteError";
  }
}

/**
 * ask the outbox first: a writer appends to commits.db then settles its outbox
 * entry, so the reverse order could miss a commit that named the chunk
 * throughout
 */
export async function referencedChunksOf(
  commitStore: Pick<CommitStore, "referencedChunks">,
  outbox: Pick<CommitOutbox, "referencedChunks">,
  namespace: string,
  hashes: readonly string[],
): Promise<Set<string>> {
  const names = await outbox.referencedChunks(namespace, hashes);
  const rest = hashes.filter((hash) => !names.has(hash));
  for (
    const hash of await commitStore.referencedChunks(
      namespace,
      rest,
      NOT_RELEASED,
    )
  ) {
    names.add(hash);
  }
  return names;
}

export const COMMITS_DB_FILE = "commits.db";

export const COMMIT_OUTBOX_FILE = "commits-outbox.db";

export function v3OutboxPath(commitsDbPath: string): string {
  return join(dirname(commitsDbPath), COMMIT_OUTBOX_FILE);
}

const logger = getSwampLogger(["datastore", "v3"]);

/**
 * under 24 s of backoff in all: a catch-up holds the read model while it waits,
 * and an outage outlasting this still fails the read
 */
export function chunkReadRetryPolicy(
  overrides: Partial<ChunkReadRetryPolicy> = {},
): ChunkReadRetryPolicy {
  return {
    attempts: 8,
    baseDelayMs: 250,
    maxDelayMs: 8_000,
    isTransient: isTransientStorageFailure,
    onRetry: ({ namespace, sha256, attempt, attempts, delayMs, error }) => {
      logger
        .warn`Reading chunk ${sha256} of storage namespace ${namespace} failed (attempt ${attempt} of ${attempts}); retrying in ${delayMs} ms: ${error}`;
    },
    ...overrides,
  };
}

/**
 * a compacted version's file larger than this is not restated for an offline
 * rebase, and its time not read
 */
const COMPACTED_VERSION_MAX_BYTES = 64 * 1024 * 1024;

/**
 * without replication, the datastore's own commits.db shared by every checkout;
 * with a replica or on a bucket, the checkout's own copy under .swamp/ keyed by
 * the datastore's canonical path
 */
export function v3CommitsDbPath(
  datastorePath: string,
  repoDir: string,
): string {
  if (v3BucketBindingAt(datastorePath) !== undefined) {
    return join(resolve(datastorePath), COMMITS_DB_FILE);
  }
  if (v3ReplicaFor(datastorePath) === undefined) {
    return v3SharedCommitsDbPath(datastorePath);
  }
  const key = createHash("sha256").update(canonicalPath(datastorePath))
    .digest("hex").slice(0, 16);
  return swampPath(
    canonicalPath(repoDir),
    V3_LOCAL_COPIES_DIR,
    key,
    COMMITS_DB_FILE,
  );
}

/**
 * every checkout shares it while replication is off; while on, only the first
 * writer reads it, to seed its copy as the first lineage
 */
export function v3SharedCommitsDbPath(datastorePath: string): string {
  return join(datastorePath, COMMITS_DB_FILE);
}

/**
 * undefined on a bucket or while replicating, so every chunk sync is full:
 * Litestream can ship a commit before its chunks are on disk, and a power loss
 * could leave the replica naming a lost chunk
 */
export function v3ChunksOrderedBefore(
  datastorePath: string,
  commitsDbPath: string,
): string | undefined {
  if (v3BucketBindingAt(datastorePath) !== undefined) return undefined;
  if (v3ReplicaFor(datastorePath) !== undefined) return undefined;
  return commitsDbPath;
}

/**
 * resolves symlinks via the nearest existing parent when path is missing, so
 * the key is the same before and after creation (/tmp/x and /private/tmp/x on
 * macOS)
 */
function canonicalPath(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    const parent = dirname(resolve(path));
    if (parent === resolve(path)) return resolve(path);
    return join(canonicalPath(parent), basename(path));
  }
}

export function v3CacheRoot(repoDir: string, namespace: string): string {
  return namespace === "" ? swampPath(repoDir) : swampPath(repoDir, namespace);
}

/**
 * another checkout's or a rollback's removal of the same number leaves this
 * checkout's files in place, so a version whose raw is still here was not removed
 */
export async function versionsGoneFromCheckout(
  cacheRoot: string,
  versionDirs: Iterable<string>,
): Promise<ReadonlySet<string>> {
  const gone = new Set<string>();
  for (const dir of versionDirs) {
    try {
      await Deno.lstat(join(cacheRoot, dir, "raw"));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      gone.add(dir);
    }
  }
  return gone;
}

/** a raw file a lazy checkout owes is hydrated first; one that cannot be is left unread */
export async function compactedVersionInCheckout(
  readModel: Pick<SqliteReadModel, "recordBytes" | "hydrateOwedPath">,
  cacheRoot: string,
  at: {
    readonly namespace: string;
    readonly partition: PartitionKey;
    readonly name: string;
    readonly version: number;
  },
  signal: AbortSignal,
): Promise<
  { readonly metadata: DataMetadata; readonly raw?: Uint8Array } | undefined
> {
  const identity = at.partition.identity;
  if (identity.kind !== "model") return undefined;
  const model = new ModelChanges(ModelType.create(identity.type), identity.id);
  const keyOf = (file: "metadata.yaml" | "raw") =>
    model.dataKey(at.name, at.version, file).toString();
  const read = (file: "metadata.yaml" | "raw") =>
    readModel.recordBytes(
      at.namespace,
      at.partition,
      keyOf(file),
      COMPACTED_VERSION_MAX_BYTES,
    );
  const metadataFile = await read("metadata.yaml");
  if (metadataFile === undefined) return undefined;
  let parsed;
  try {
    parsed = DataMetadataSchema.safeParse(
      parseYaml(new TextDecoder().decode(metadataFile.bytes)),
    );
  } catch {
    return undefined;
  }
  if (!parsed.success) return undefined;
  try {
    await readModel.hydrateOwedPath(
      join(cacheRoot, ...keyOf("raw").split("/")),
      signal,
    );
  } catch (error) {
    logger
      .debug`Could not hydrate ${at.name}@${at.version} to restate it: ${error}`;
  }
  const raw = await read("raw");
  return {
    metadata: parsed.data,
    ...(raw !== undefined ? { raw: raw.bytes } : {}),
  };
}

export interface OpenV3DatastoreOptions {
  readonly repoDir: string;
  readonly datastorePath: string;
  readonly namespace?: string;
  readonly writer?: CommitWriter;
  /**
   * a record key outside directories or matching exclude stays in the checkout
   * and is never committed, as v2 never syncs it
   */
  readonly directories?: readonly string[];
  readonly exclude?: readonly string[];
  /**
   * every commit a unit makes names the fence the lease held when the unit
   * opened
   */
  readonly writerFence?: () => number | undefined;
  /**
   * defined while this process writes a filesystem datastore locally: the lease
   * is taken only around each commit, so a unit opened then lands inside the
   * returned section and reads its fence there
   */
  readonly commitSection?: () =>
    | (<T>(land: () => Promise<T>) => Promise<T>)
    | undefined;
  /**
   * the other processes writing this checkout: each token with the writer
   * instance its commits carry
   */
  readonly liveWriters?: () => Promise<ReadonlyMap<string, string>>;
  /** the journal tokens of the checkout's writers, as their markers judge them */
  readonly peers?: () => Promise<{
    readonly live: readonly string[];
    readonly dead: readonly string[];
  }>;
  /**
   * throws when the writer lease was taken over or released; checked before
   * each commit is appended
   */
  readonly assertWriterCurrent?: () => void;
  /**
   * checked before chunk collection, which deletes chunks no commit in the copy
   * names
   */
  readonly assertCopyCurrent?: () => void;
  /**
   * while replicating, chunks are collected only when no lineage but the copy's
   * current one can still be restored; awaited after assertCopyCurrent
   */
  readonly assertCollectable?: () => Promise<void>;
  readonly clock?: () => Date;
  /**
   * the commit cursor a replica has confirmed, or undefined for a datastore
   * that does not replicate, whose landed commits are already durable
   */
  readonly replicatedMark?: () => number | undefined;
  /**
   * syncs the replica and publishes what it confirmed; a compaction the
   * replicated cursor holds back from a due run asks once before it waits
   */
  readonly confirmReplicated?: (signal: AbortSignal) => Promise<boolean>;
  /**
   * a serve follower's copy: another node's sidecar replicates the lineage, so
   * the copy keeps SQLite's auto-checkpoint until this node starts one
   */
  readonly serveFollower?: boolean;
  /**
   * told of each append that failed and each read-model catch-up that failed
   * or applied a commit; never told of a catch-up that had nothing to apply
   */
  readonly onCommitOutcome?: (outcome: V3CommitOutcome) => void;
  /**
   * a catch-up leaves data content files owed, written when hydrated; off by
   * default
   */
  readonly lazyModelFiles?: boolean;
}

export type V3CommitOutcome =
  | { readonly kind: "applied" }
  | { readonly kind: "failed"; readonly error: unknown };

export interface CutoffCompaction {
  /** the earlier of the cutoff and the policy's safety window */
  readonly bound: Date;
  readonly compactedThrough: number;
  readonly report: CompactionReport | undefined;
}

/** the same rule DefaultDatastorePathResolver.resolvePath applies on v2 */
export function datastoreKeyFilter(
  directories: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): (key: string) => boolean {
  const subdirs = new Set(
    getDatastoreDirectories({
      type: "filesystem",
      path: "",
      ...(directories !== undefined ? { directories: [...directories] } : {}),
    }),
  );
  const patterns = compilePatterns([...(exclude ?? [])]);
  return (key) => {
    const first = key.split("/")[0];
    if (!subdirs.has(first) || isAlwaysLocal(first)) return false;
    return patterns.length === 0 || !isExcludedCompiled(key, patterns);
  };
}

export const V3_CHECKOUT_FILTER_CHANGED_CODE =
  "datastore_v3_directories_changed";

/**
 * null stands for the default directories; exclude order matters only with a !
 * pattern (last match wins), so it is kept then and sorted away otherwise
 */
function checkoutFilterInputs(
  directories: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): string {
  // Setup writes the default set out in full while an override such as
  // SWAMP_DATASTORE gives none: both are the default set.
  const listed = directories === undefined
    ? undefined
    : [...new Set(directories)].sort();
  const defaults = [...new Set<string>(DEFAULT_DATASTORE_SUBDIRS)].sort();
  const isDefault = listed === undefined ||
    (listed.length === defaults.length &&
      listed.every((dir, i) => dir === defaults[i]));
  // As compilePatterns reads them: trimmed, blank and comment lines dropped.
  const patterns = (exclude ?? []).map((p) => p.trim())
    .filter((p) => p !== "" && !p.startsWith("#"));
  return JSON.stringify({
    directories: isDefault ? null : listed,
    exclude: patterns.some((p) => p.startsWith("!"))
      ? patterns
      : [...new Set(patterns)].sort(),
  });
}

function localSubdirsOf(inputs: string): string[] {
  try {
    const parsed = JSON.parse(inputs) as { directories: string[] | null };
    if (parsed.directories === null) return [];
    const listed = new Set(parsed.directories);
    return DEFAULT_DATASTORE_SUBDIRS.filter((dir) =>
      !listed.has(dir) && !isAlwaysLocal(dir)
    );
  } catch {
    return [];
  }
}

function describeCheckoutFilter(inputs: string): string {
  try {
    const parsed = JSON.parse(inputs) as {
      directories: string[] | null;
      exclude: string[];
    };
    const directories = parsed.directories === null
      ? "the default directories"
      : `directories [${parsed.directories.join(", ")}]`;
    return parsed.exclude.length === 0
      ? `${directories} and no exclude patterns`
      : `${directories} and exclude [${parsed.exclude.join(", ")}]`;
  } catch {
    return inputs;
  }
}

/**
 * the read model never projects keys the filter keeps local, and a rebuild
 * would lose the checkout's ownership of its files, so there is no
 * re-projection
 */
export class V3CheckoutFilterChangedError extends UserError {
  constructor(repoDir: string, projected: string, current: string) {
    const local = localSubdirsOf(projected);
    const localFiles = local.length === 0
      ? "the files its exclude patterns keep out of the datastore"
      : `${
        local.map((dir) => join(repoDir, ".swamp", dir)).join(", ")
      } and any file its exclude patterns keep out of the datastore`;
    super(
      `Changing directories on an existing v3 checkout is not supported ` +
        `yet. The repository's datastore config now gives ` +
        `${describeCheckoutFilter(current)}, but the checkout at ${repoDir} ` +
        `was built with ${describeCheckoutFilter(projected)}. The config is ` +
        `committed with the repository, so every existing checkout of it ` +
        `refuses on its next command until the two match again. Nothing was ` +
        `changed. Restore the previous directories (and exclude patterns) in ` +
        `the repository's datastore config. Otherwise, make a fresh checkout ` +
        `of the repository: it will not have this checkout's local-only ` +
        `files (${localFiles}), which were never committed, so copy them ` +
        `out of this checkout first.`,
      V3_CHECKOUT_FILTER_CHANGED_CODE,
    );
    this.name = "V3CheckoutFilterChangedError";
  }
}

/**
 * runs before anything of the datastore is opened, so a refusal leaves nothing
 * open and nothing written but the state's own schema
 */
function assertCheckoutFilterUnchanged(
  repoDir: string,
  directories: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): void {
  const current = checkoutFilterInputs(directories, exclude);
  const state = ReadModelState.open(
    join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE),
  );
  let projected: string;
  try {
    projected = state.stampFilterInputs(current);
  } finally {
    state.close();
  }
  if (projected !== current) {
    throw markErrorPaths(
      new V3CheckoutFilterChangedError(repoDir, projected, current),
      [repoDir],
    );
  }
}

export function v3CheckoutFilterRefusal(
  repoDir: string,
  directories: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): string | undefined {
  let path: string;
  try {
    path = join(
      readModelStateDir(Deno.realPathSync(repoDir)),
      READ_MODEL_STATE_FILE,
    );
    if (!Deno.statSync(path).isFile) return undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  let projected: string | undefined;
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'checkout_filter'",
    ).get();
    if (table === undefined) return undefined;
    projected = (db.prepare(
      "SELECT inputs FROM checkout_filter WHERE only = 0",
    ).get() as { inputs: string } | undefined)?.inputs;
  } finally {
    db.close();
  }
  const current = checkoutFilterInputs(directories, exclude);
  return projected === undefined || projected === current
    ? undefined
    : new V3CheckoutFilterChangedError(repoDir, projected, current).message;
}

export interface V3ChunkVerify {
  readonly bytes: number;
  readonly from?: string;
}

function randomShardPrefix(): string {
  const [byte] = crypto.getRandomValues(new Uint8Array(1));
  return byte.toString(16).padStart(2, "0");
}

export interface V3Datastore {
  /** the checkout, by its real path */
  readonly repoDir: string;
  readonly datastorePath: string;
  readonly commitsDbPath: string;
  readonly commitStore: SqliteCommitStore;
  readonly outbox: SqliteCommitOutbox;
  readonly storage: DatastoreStorage;
  readonly chunkStore: ChunkStore;
  readonly readModel: SqliteReadModel;
  readonly catalogStore: CatalogStore;
  readonly namespace: string;
  readonly writer: CommitWriter;
  readonly definitionNames: DefinitionNames;
  catchUp(signal?: AbortSignal, options?: CatchUpOptions): Promise<void>;
  /**
   * a catch-up that first resets the read model to apply every commit again,
   * then removes the files and catalog versions only dropped commits held
   */
  replayEveryCommit(signal?: AbortSignal): Promise<void>;
  /**
   * with mayGoOffline, a copy that has read serve's feed puts the checkout
   * offline at the writer hold's catch-up; later catch-ups of the command then
   * read the copy as it is
   */
  catchUpForWrite?(
    signal?: AbortSignal,
    options?: {
      readonly mayGoOffline?: boolean;
      /** a first page serve sent with a lock, used while still current */
      readonly delivered?: DeliveredCatchUp;
      /** more to apply than this rejects with LockCatchUpBehindError */
      readonly maxCommits?: number;
    },
  ): Promise<void>;
  /**
   * LockCatchUpBehindError when the read model has more than `maxCommits` of
   * the copy's commits still to apply, or the copy compacted past it
   */
  assertReadModelWithin?(maxCommits: number): Promise<void>;
  /** where the copy's feed stands, for serve to answer with what it lacks */
  serveCatchUpRequest?(): CatchUpRequest;
  followServeCompaction?(budgetMs: number): Promise<FollowCompactionReport>;
  /**
   * the writer hold's offline rule, for a write whose first contact with serve
   * is its lock; true when the checkout went offline
   */
  goOfflineOnUnreachable?(error: unknown): boolean;
  /** whether the copy finished its first read of serve, so it may go offline */
  serveFirstReadDone?(): boolean;
  /** the read model alone, for a copy just caught up with catchUpForWrite */
  catchUpReadModel?(
    signal?: AbortSignal,
    options?: CatchUpOptions,
  ): Promise<void>;
  serveFeedCursor?(): number;
  sentToServe?(txnId: string): boolean;
  readonly serveUpstreamStore?: ServeUpstreamCommitStore;
  /** false when serve answers a read of the partition as if it were not there */
  servePartitionShown?(
    partition: PartitionKey,
    signal: AbortSignal,
  ): Promise<boolean>;
  readonly offlineFlushPort?: OfflineFlushPort;
  readonly serveCopyId?: string;
  /** the principal serve last said this checkout's token acts as */
  readonly servePrincipal?: string;
  /**
   * nothing while the read model is complete; otherwise waits up to lockWaitMs
   * for the catch-up in progress, then catches up itself if still incomplete,
   * unless the live writer `writerPid` left it so
   */
  catchUpUnlessComplete(lockWaitMs: number, writerPid?: number): Promise<void>;
  /**
   * the outbox note and the store fence share no transaction; the note lets the
   * next record tell this copy's fence from another copy's if the record is
   * lost
   */
  raiseWriterFence(fence: number): Promise<void>;
  writerFence(): number | undefined;
  /** the writer instance this handle's commits carry */
  readonly commitWriterInstance: string;
  /** whether a writer left whole versions it had not committed */
  hasFinishedWrites?(instance: string): boolean;
  /** the behaviors those versions belong to */
  finishedWritePartitions?(instance: string): PartitionKey[];
  /**
   * run only while this process holds the writer lease. Each behavior's lock is
   * taken first, or a live run could lose the version number it picked; one
   * `lockOf` cannot take is deferred
   */
  landFinishedWrites?(
    instance: string,
    lockOf: (
      partition: PartitionKey,
    ) => Promise<(() => Promise<void>) | undefined>,
    options?: LandFinishedWritesOptions,
  ): Promise<{ readonly landed: number; readonly deferred: boolean }>;
  forgetFinishedWrites?(instance: string): void;
  /** run only while this process holds the writer lock */
  recoverInterruptedWriter(
    since: number,
    signal?: AbortSignal,
    options?: {
      readonly entry?: RecoveryEntry;
      /** the interrupted writer recorded where it wrote before writing */
      readonly journaled?: boolean;
      /** the token its journaled scopes carry; every writer's when undefined */
      readonly instance?: string;
      /** writers still writing the checkout, whose scopes are kept */
      readonly liveInstances?: readonly string[];
      /** every writer judged gone; any other writer's scopes are kept */
      readonly deadInstances?: readonly string[];
      /** every writer a marker names; with `pending`, any other has ended */
      readonly markedInstances?: readonly string[];
      /** lists the markers again once the journal is read */
      readonly markedNow?: () => Promise<readonly string[]>;
      readonly pending?: PendingWrites;
    },
  ): Promise<string[]>;
  /**
   * a restore's rebuild limited to the partitions its dropped commits wrote,
   * whole when that cannot be shown equal; run only while this process holds
   * the writer lock
   */
  repairDroppedCommits?(
    repair: DroppedCommitsRepair,
    signal?: AbortSignal,
  ): Promise<"partitions" | "full">;
  droppedWork():
    | { readonly since: number; readonly openUnits: number }
    | undefined;
  /** versions this process's flush landed under another number */
  hasQueuedRetirements?(): boolean;
  /** false when one could not be retired: the marker stays for the next command */
  retireQueuedVersions?(signal?: AbortSignal): Promise<boolean>;
  /**
   * once per checkout, queues the versions earlier swamp builds left at the
   * numbers offline writes landed away from, for retireQueuedVersions
   */
  queueLeftoverRetirements?(): Promise<void>;
  /** once per checkout, until a whole walk keeps none: version directories whose every file a commit removed */
  queueTombstonedRetirements?(until: number): Promise<void>;
  /**
   * run only while this process holds a current writer lease; roots wait while
   * it runs
   */
  recoverDroppedWork(
    signal?: AbortSignal,
  ): Promise<"clean" | "busy" | "recovered">;
  forgetDroppedWork(): void;
  /**
   * run only by a holder of the behavior's lock. "may-land" while a commit that
   * wrote some may still land; "in-use" while another run has uncommitted work
   * on the same data. Either way the next holder tries again
   */
  restoreDroppedWrites(
    partition: PartitionKey,
  ): Promise<"none" | "restored" | "may-land" | "in-use">;
  engineFor(
    markDirty: MarkDirtyHook,
    runRepo: () => WorkflowRunRepository,
    options?: {
      readonly readOnly?: boolean;
      readonly heldByServe?: () => boolean;
    },
  ): CommitLogEngine;
  /**
   * queues behind this process's own commits to the partition; the content must
   * already be stored
   */
  appendForwarded(
    forwarded: ForwardedCommit,
    held?: HeldPartitionLocks,
  ): Promise<void>;
  /**
   * the locks every writer through this handle appends under: a forwarded
   * section holds its partitions here, so serve's own units queue behind it
   */
  holdPartitions<T>(
    keys: Iterable<string>,
    fn: (held: HeldPartitionLocks) => Promise<T>,
  ): Promise<T>;
  /** run only while this process holds the writer lock */
  collectChunks(
    signal: AbortSignal,
    verify?: V3ChunkVerify,
  ): Promise<ChunkCollectionReport>;
  /**
   * run only while this process holds the writer lock: compaction is the single
   * writer's
   */
  compactIfDue(signal: AbortSignal): Promise<CompactionReport | undefined>;
  /**
   * from here on a compaction catches the read model up first, for a serve that
   * reads its checkout while it compacts; one that cannot finish folds nothing
   */
  foldBehindReadModel?(): void;
  /**
   * compactIfDue for an operator who asked: says how far off a run that is not
   * due is. Run only while this process holds the writer lock
   */
  compactHistoryNow(
    signal: AbortSignal,
    onBatch?: (totals: CompactionProgress) => void,
  ): Promise<HistoryCompactionRun>;
  /**
   * never folds a commit inside the default policy's last day; a remove is
   * folded, and its chunks released, only once older than the bound. Run only
   * while this process holds the writer lock
   */
  compactBefore(cutoff: Date, signal: AbortSignal): Promise<CutoffCompaction>;
  describe(): Promise<CommitLogHistory>;
  /** releases settled units whose commits the replica now confirms */
  releaseReplicated(): void;
  /** see SqliteReadModel.hydrateOwedPath */
  hydrateOwedPath(
    absPath: string,
    signal: AbortSignal,
  ): Promise<"hydrated" | "not_owed">;
  hydrateOwedPartition(
    namespace: string,
    partition: string,
    signal: AbortSignal,
  ): Promise<number>;
  drainOwed(
    budgetMs: number,
    signal: AbortSignal,
  ): Promise<{ hydrated: number; left: number }>;
  owedCount(): number;
  close(): Promise<void>;
}

export interface LandFinishedWritesOptions {
  /** the records stay until forgetFinishedWrites, so a landing is retried */
  readonly keepRecords?: boolean;
  readonly signal?: AbortSignal;
}

export function processCommitWriter(): CommitWriter {
  return {
    host: Deno.hostname(),
    pid: Deno.pid,
    instance: crypto.randomUUID(),
  };
}

/**
 * every handle on a checkout shares its files and catalog, and the recovery
 * rebuilds them all
 */
interface CheckoutUnits {
  open: number;
  /** the journal ids of the open units, each once per unit */
  readonly openJournals: string[];
  droppedSince?: number;
  /**
   * moves with every drop recorded, so a recovery clears only what was dropped
   * before it started
   */
  droppedGeneration: number;
  /** their recovery sweeps them whatever the mtimes */
  droppedDirs: Map<string, Set<string>>;
  recovering?: Promise<unknown>;
  /**
   * while a unit is open, a catch-up leaves their files as this process wrote
   * them; each is forgotten once the read model applied its commit, so only
   * unapplied ones are kept
   */
  readonly sent: Set<string>;
  /**
   * commits to a log this process writes itself, whose files it wrote first;
   * forgotten once applied, or when their unit drops work over them
   */
  readonly wrote: Set<string>;
}

const datastoreProcessState = processRuntimeSlot<{
  readonly checkoutUnits: Map<string, CheckoutUnits>;
  /**
   * a sweep runs only under the writer lease, so a writer that may overlap one is
   * in the same process
   */
  readonly sweepBatches: Map<string, Promise<void>>;
  /**
   * warned once per command that serve was unreachable and a read used the
   * checkout's copy as it was
   */
  staleReadWarned: boolean;
  faultsForTesting: V3DatastoreFaults | undefined;
}>(() => ({
  checkoutUnits: new Map(),
  sweepBatches: new Map(),
  staleReadWarned: false,
  faultsForTesting: undefined,
}));

const MAX_FORWARDED_REMEMBERED = 4096;
/** above the commits a compaction retains, which a serve may be behind by */
const MAX_WRITTEN_REMEMBERED = 10_000;

function sweepBatchAt(path: string): Promise<void> {
  return datastoreProcessState().sweepBatches.get(path) ?? Promise.resolve();
}

export function resetStaleReadWarningForTesting(): void {
  datastoreProcessState().staleReadWarned = false;
}

export interface V3DatastoreFaults {
  readonly wrapStorage?: (storage: DatastoreStorage) => DatastoreStorage;
  readonly wrapSink?: (sink: OutboxCommitSink) => OutboxCommitSink;
  /** what the read model reads its commits through, so a test can pause a catch-up between pages */
  readonly wrapReadModelCommits?: (commits: CommitStore) => CommitStore;
  readonly wrapOutbox?: (outbox: SqliteCommitOutbox) => SqliteCommitOutbox;
  /** skips queuing retirements, so a test can leave versions behind */
  readonly retireNothing?: boolean;
}

export function setV3DatastoreFaultsForTesting(
  faults: V3DatastoreFaults | undefined,
): void {
  datastoreProcessState().faultsForTesting = faults;
}

export const DROPPED_WORK_RECOVERY_RUNNING_CODE =
  "datastore_v3_dropped_work_recovery_running";

export class DroppedWorkRecoveryRunningError extends UserError {
  constructor() {
    super(
      "Swamp is still removing unfinished writes from this checkout, so a " +
        "change started now was refused and nothing from it was written. " +
        "Run the command again once the current one has finished.",
      DROPPED_WORK_RECOVERY_RUNNING_CODE,
    );
    this.name = "DroppedWorkRecoveryRunningError";
  }
}

function checkoutUnitsFor(stateDir: string): CheckoutUnits {
  let units = datastoreProcessState().checkoutUnits.get(stateDir);
  if (units === undefined) {
    units = {
      open: 0,
      openJournals: [],
      droppedGeneration: 0,
      droppedDirs: new Map(),
      sent: new Set(),
      wrote: new Set(),
    };
    datastoreProcessState().checkoutUnits.set(stateDir, units);
  }
  return units;
}

function offlineRefusalFor(partition: PartitionKey): Error {
  const identity = partition.identity;
  if (identity.kind === "model") {
    return new OfflineLeaseRequiredError(
      `${identity.type} ${identity.id}`,
      "this command",
    );
  }
  return new OfflineConfigEditError(offlineSubjectOf(partition));
}

const SERVE_COMMIT_READ_TIMEOUT_MS = 30_000;

/**
 * the entries still queued for serve, oldest first, each with the keys a commit
 * other than this checkout's own landed offline ones changed after its base
 */
export async function queuedOverlayOf(
  commitStore: Pick<SqliteCommitStore, "landedSeq" | "readPartition">,
  outbox: SqliteCommitOutbox,
  namespace: string,
): Promise<QueuedOverlay[]> {
  const listing = await outbox.entries();
  const queued: OutboxEntry[] = [];
  for (const entry of listing.entries) {
    const { commit } = entry;
    if (commit.namespace !== namespace || entry.abandonedAt !== undefined) {
      continue;
    }
    // a prepared entry may still drop until outbox recovery settles it
    if (entry.state !== "offline") continue;
    if (
      await commitStore.landedSeq(namespace, commit.partition, commit.txnId) !==
        undefined
    ) {
      continue;
    }
    queued.push(entry);
  }
  // each partition is read once, from the oldest base its entries name
  const oldest = new Map<string, OutboxEntry>();
  for (const entry of queued) {
    const key = entry.commit.partition.toString();
    const seen = oldest.get(key);
    if (seen === undefined || entry.base.seq < seen.base.seq) {
      oldest.set(key, entry);
    }
  }
  const histories = new Map<string, ForeignHistory | "all">();
  for (const [key, entry] of oldest) {
    histories.set(
      key,
      await foreignHistory(
        commitStore,
        outbox,
        namespace,
        entry.commit.partition,
        entry.base.seq,
      ),
    );
  }
  return queued.map((entry) => {
    const history = histories.get(entry.commit.partition.toString())!;
    if (history === "all") return { commit: entry.commit, foreignKeys: "all" };
    const base = entry.base.seq;
    return {
      commit: entry.commit,
      foreignKeys: { has: (key) => (history.get(key) ?? 0) > base },
    };
  });
}

type ForeignHistory = ReadonlyMap<string, number>;

/** "all" when the partition's commits since the base cannot be read */
async function foreignHistory(
  commitStore: Pick<SqliteCommitStore, "readPartition">,
  outbox: SqliteCommitOutbox,
  namespace: string,
  partition: PartitionKey,
  baseSeq: number,
): Promise<ForeignHistory | "all"> {
  try {
    const own = await outbox.landedOfflineTxnIds(
      namespace,
      partition.toString(),
    );
    const history = new Map<string, number>();
    for (let from = baseSeq + 1;;) {
      const page = await commitStore.readPartition(
        namespace,
        partition,
        from,
        500,
      );
      if (page.length === 0) return history;
      for (const { commit } of page) {
        if (own.has(commit.txnId)) continue;
        for (const op of commit.ops) {
          if (op.kind === "put" || op.kind === "tombstone") {
            history.set(op.key.toString(), commit.seq);
          }
        }
      }
      from = page[page.length - 1].commit.seq + 1;
    }
  } catch {
    return "all";
  }
}

// a directory every walk keeps (a lasting hold or error) stops costing walks
const TOMBSTONED_MAX_TRIES = 3;

// failed retires only: a hold ends when the outbox lets the number go
const QUEUED_LEFTOVER_MAX_TRIES = 3;

function queuedVersionDir(
  partition: PartitionKey,
  name: string,
  version: number,
): string | undefined {
  const identity = partition.identity;
  if (identity.kind !== "model") return undefined;
  return posixDirname(
    new ModelChanges(ModelType.create(identity.type), identity.id)
      .dataKey(name, version, "raw").toString(),
  );
}

export function offlineSubjectOf(partition: PartitionKey): string {
  const identity = partition.identity;
  switch (identity.kind) {
    case "config": {
      const kind = identity.definitionKind === "model"
        ? "behavior"
        : identity.definitionKind;
      return `the ${kind} definition "${identity.name}"`;
    }
    case "lockfile":
      return "the extension lockfile";
    case "definition":
      return `the behavior definition ${identity.id}`;
    default:
      return partition.toString();
  }
}

export interface CatchUpOptions {
  /** for a publish of what a stopped command produced, which must still land */
  readonly ignoresStop?: boolean;
}

export function openV3Datastore(options: OpenV3DatastoreOptions): V3Datastore {
  // SQLite cannot open a database through a symlinked directory here, so the
  // stores open on canonical paths: a checkout or datastore reached through
  // a symlink works as its target does.
  ensureDirSync(readModelStateDir(options.repoDir));
  const repoDir = Deno.realPathSync(options.repoDir);
  const datastorePath = Deno.realPathSync(options.datastorePath);
  const namespace = options.namespace ?? "";
  // before anything else opens: the read model must never catch up, load or
  // recover under another filter than it projected with
  assertCheckoutFilterUnchanged(repoDir, options.directories, options.exclude);
  const writer = options.writer ?? processCommitWriter();
  // its outbox entries belong to units of this process
  registerOwnCommitWriter(writer);
  const admits = datastoreKeyFilter(options.directories, options.exclude);
  const commitsDbPath = v3CommitsDbPath(datastorePath, repoDir);
  ensureDirSync(dirname(commitsDbPath));
  // a checkout whose upstream is serve keeps a follower copy of serve's log;
  // serve leaves out the commits it may not read
  const serve = serveUpstreamAt(datastorePath);
  // opened before the copy's files: the copy id it records is never older than
  // the files this handle reads, so a reset by another command fences this
  // one's catch-up writes
  const serveState = serve !== undefined
    ? ServeUpstreamState.open(
      join(dirname(commitsDbPath), SERVE_UPSTREAM_STATE_FILE),
    )
    : undefined;
  // a schema migration runs here, synchronously
  const commitStore = withSyncSpan(
    "swamp.datastore.v3.open.commit_store",
    {},
    () =>
      SqliteCommitStore.open(commitsDbPath, {
        replicated: v3ReplicatesAt(datastorePath) &&
          options.serveFollower !== true,
        ...(serve !== undefined ? { follower: true } : {}),
      }),
  );
  const baseOutbox = new SqliteCommitOutbox(v3OutboxPath(commitsDbPath), {
    // recovery judges whether this process still runs by it
    writerProcess: async () => (await localProcess()).identity,
  });
  const outbox =
    datastoreProcessState().faultsForTesting?.wrapOutbox?.(baseOutbox) ??
      baseOutbox;
  const bucket = v3BucketBindingAt(datastorePath);
  const serveClient = serve?.client();
  // a filesystem datastore's storage also sweeps stale temp files; a provider's
  // has none. A serve-mode checkout's is its chunk cache, with serve behind it
  const fsStorage = bucket !== undefined
    ? undefined
    : serveClient !== undefined
    ? new CachedServeStorage(
      datastorePath,
      new ServeChunkStorage(serveClient),
      {
        orderedBefore: v3ChunksOrderedBefore(datastorePath, commitsDbPath),
        offline: () => serveOfflineAt(options.datastorePath) !== undefined,
      },
    )
    : new FileSystemStorage(datastorePath, {
      orderedBefore: v3ChunksOrderedBefore(datastorePath, commitsDbPath),
    });
  const baseStorage: DatastoreStorage = bucket?.storage ?? fsStorage!;
  const storage =
    datastoreProcessState().faultsForTesting?.wrapStorage?.(baseStorage) ??
      baseStorage;
  const chunkStore = new ChunkStore(storage, {
    readRetry: chunkReadRetryPolicy(),
  });
  const stateDir = readModelStateDir(repoDir);
  ensureDirSync(stateDir);
  const units = checkoutUnitsFor(stateDir);
  const catalogStore = withSyncSpan(
    "swamp.datastore.v3.open.catalog",
    {},
    () => new CatalogStore(v3CatalogPath(repoDir), { repoDir }),
  );
  const readModel = withSyncSpan(
    "swamp.datastore.v3.open.read_model",
    {},
    () =>
      SqliteReadModel.open({
        commitStore: datastoreProcessState().faultsForTesting
          ?.wrapReadModelCommits?.(commitStore) ?? commitStore,
        chunkStore,
        cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
        stateDir,
        catalog: new V3Catalog(catalogStore),
        // never written onto this checkout's local tier
        checkout: { namespace, admits },
        // the checkout-copy guard stores again the chunks that stored commits, the
        // compacted base or pending commits name, never released ones
        referencedChunks: (ns, hashes) =>
          referencedChunksOf(commitStore, outbox, ns, hashes),
        ...(serve !== undefined ? { follower: true } : {}),
        // a run record another writer changed leaves a stale entry in its
        // workflow's run index; the entry is dropped and the next read repairs it.
        // Only the own namespace is indexed
        recordsChanged: (ns, keys) =>
          ns === namespace
            ? dropRunIndexEntries(repoDir, keys)
            : Promise.resolve(),
        writerInstance: writer.instance,
        queuedOverlay: (ns) => queuedOverlayOf(commitStore, outbox, ns),
        // a commit this process sent, met while one of its units is open; a unit
        // that drops its work forgets the commits it sent, and a recovery's replay
        // never asks
        holdsOwnWork: (commit) =>
          units.open > 0 && units.sent.has(commit.txnId),
        ownWorkApplied: (commit) => {
          units.sent.delete(commit.txnId);
          units.wrote.delete(commit.txnId);
        },
        ...(serve === undefined
          ? {
            ownFiles: {
              wrote: (commit: Commit) => units.wrote.has(commit.txnId),
              settled: () => units.open === 0 && units.wrote.size === 0,
            },
          }
          : {}),
        ...(options.liveWriters !== undefined
          ? { liveWriters: options.liveWriters }
          : {}),
        ...(options.lazyModelFiles === true
          ? {
            lazyModelFiles: true,
            offline: () => serveOfflineAt(options.datastorePath) !== undefined,
          }
          : {}),
      }),
  );
  // one sink for every engine on this handle, so contexts sharing it queue
  // appends behind each other; it refuses commits once the writer lease is lost
  // and keeps each in the outbox until landed
  const lifetime = new AbortController();
  // A command told to stop leaves a catch-up at its next commit; a commit
  // already being sent keeps lifetime.signal alone.
  const catchUpSignal = (
    signal?: AbortSignal,
    options?: CatchUpOptions,
  ): AbortSignal =>
    options?.ignoresStop === true
      ? signal ?? lifetime.signal
      : AbortSignal.any([signal ?? lifetime.signal, commandStopSignal()]);
  if (serveClient !== undefined && serveState !== undefined) {
    serveClient.checkLog(
      serveLogCheck(serveState, serveClient.baseUrl, dirname(commitsDbPath)),
    );
    serveClient.checkAccess(serveAccessCheck(serveState, serveClient.baseUrl));
  }
  // seeded from the checkout, which an offline command runs on; a catch-up
  // that reaches serve replaces it
  if (serveState !== undefined) {
    try {
      const stored = serveState.initiator();
      if (
        stored !== undefined &&
        serveInitiatorAt(options.datastorePath) === undefined
      ) {
        noteServeInitiator(options.datastorePath, stored);
      }
    } catch (readError) {
      logger
        .debug`Could not read what serve said of run initiators: ${readError}`;
    }
  }
  const definitionNames = definitionNamesOf({
    datastorePath: resolve(datastorePath),
    namespace,
    commitStore,
    readModel,
    readContent: async (blob, signal) =>
      new Uint8Array(
        await new Response(chunkStore.read(unitNamespace, blob, signal))
          .arrayBuffer(),
      ),
    isCopy: serveClient !== undefined,
  });
  const serveCatchUp = serveClient !== undefined && serveState !== undefined
    ? new ServeCatchUp({
      client: serveClient,
      commitStore,
      state: serveState,
      copyDir: dirname(commitsDbPath),
      namespace,
      repair: {
        // a unit of this process may have files and outbox entries in flight,
        // which a rebuild's sweep or a resend would disturb
        ready: () => units.open === 0,
        // under the copy's writer lease, which the repair holds
        resendOutbox: async (signal) => {
          const fence = v3WriterFence(dirname(commitsDbPath));
          if (serveSink === undefined || fence === undefined) return;
          try {
            await recoverCommitOutbox({
              outbox,
              commitStore: serveSink.upstream,
              chunkStore,
              definitionNames,
              ...(offlineFlushPort !== undefined
                ? { offline: offlineFlushPort }
                : {}),
            }, { fence, writer, forwarded: true, signal });
          } finally {
            // also after a resend cut short, which may have refused some; its
            // own error is the one to report
            try {
              await refreshRefusedDefinitions({
                repoDir,
                namespace,
                commitStore,
                outbox,
              });
            } catch (refreshError) {
              logger
                .debug`Could not read which creates were refused after a resend: ${refreshError}`;
            }
          }
        },
        rebuildReadModel: async (since, signal) => {
          definitionNames.forget();
          await readModel.recover(namespace, { since, admits, signal });
        },
        repairPartition: async (repair, signal) => {
          definitionNames.forget();
          if (repair.scope === undefined) {
            await readModel.recover(namespace, {
              since: repair.since,
              admits,
              signal,
            });
            return;
          }
          await readModel.repairPartition(
            repair.namespace,
            PartitionKey.parse(repair.partition),
            repair.fromSeq - 1,
            repair.scope,
            { since: repair.since, admits, signal },
          );
        },
        principal: () => serveState.checkedPrincipal(),
      },
    })
    : undefined;
  const serveSink = serveClient !== undefined && serveCatchUp !== undefined
    ? createServeCommitSink({
      client: serveClient,
      commitStore,
      catchUp: serveCatchUp,
      chunkCache: fsStorage!,
      outbox,
      sweepBatch: () => sweepBatchAt(outbox.path),
      signal: () => lifetime.signal,
      leaseOf: (partition) => heldServeLeaseOf(serve!.root, partition),
      leaseLeftMs: () => shortestServeLeaseLeftMs(serve!.root),
      dropUnconfirmedLease: (partition, leaseId) =>
        dropUnconfirmedServeLease(serve!.root, partition, leaseId),
      // offline, commits queue where the rules allow: the backstop for any
      // entry point that skipped the command's check
      offline: () => {
        if (serveOfflineAt(options.datastorePath) === undefined) {
          return undefined;
        }
        return {
          queues: async (partition) => {
            const context = await offlineContextAt(options.datastorePath);
            if (
              checkOfflineCommit(partition, {
                ...context,
                registered: offlineRegisteredAt(options.datastorePath),
              })
            ) {
              return true;
            }
            return offlineRefusalFor(partition);
          },
          noteQueued: (txnId) =>
            noteQueuedOffline(options.datastorePath, txnId),
        };
      },
      onLeasedCommit: async (partition, leaseId, landed) => {
        raiseServeLeaseFloor(serve!.root, partition, leaseId, landed);
        try {
          await raiseExplicitLeaseFloor(serve!.root, leaseId, landed);
        } catch (error) {
          // The commit landed; the next command's floor may lag it.
          logger
            .warn`Could not record a model lease's new floor in this checkout: ${error}`;
        }
      },
    })
    : undefined;
  const retiring: {
    readonly namespace: string;
    readonly partition: PartitionKey;
    readonly name: string;
    readonly version: number;
    readonly dir: string;
    readonly leftover?: true;
    readonly tombstoned?: true;
  }[] = [];
  let sweepingLeftovers = false;
  // set once a walk saw the whole checkout, so its flag may be marked
  let tombstonedWalked = false;
  // run by the outbox recovery under the writer hold, once serve is reachable
  const offlineFlushPort: OfflineFlushPort | undefined =
    serveSink !== undefined && serveCatchUp !== undefined
      ? {
        catchUpPartition: async (ns, partition) => {
          try {
            await serveCatchUp.catchUpPartition(ns, partition, lifetime.signal);
          } catch (error) {
            // the feed still shows the commits of it the caller may read
            if (error instanceof ServePartitionUnreadableError) {
              await serveCatchUp.catchUp(lifetime.signal);
            }
            throw error;
          }
        },
        partitionState: (ns, partition) =>
          commitStore.partitionState(ns, partition),
        partitionCommits: async (ns, partition) => {
          const commits: Commit[] = [];
          let from = 1;
          while (true) {
            let page;
            try {
              page = await commitStore.readPartition(ns, partition, from, 500);
            } catch (error) {
              // what was compacted is not read: those versions' times are
              // unknown to the rebase
              if (
                error instanceof CommitsCompactedError &&
                error.compactedSeq !== undefined && error.compactedSeq >= from
              ) {
                from = error.compactedSeq + 1;
                continue;
              }
              throw error;
            }
            if (page.length === 0) return commits;
            for (const change of page) commits.push(change.commit);
            from = page[page.length - 1].commit.seq + 1;
          }
        },
        head: (ns, partition) => serveCatchUp.headOf(ns, partition),
        send: (commit, leaseId) =>
          serveSink.upstream.appendUnderLease(commit, leaseId),
        sendBatch: async (sends) =>
          await serveSink.upstream.appendBatchUnderLease?.(sends),
        encodeMetadata: (metadata) =>
          new TextEncoder().encode(
            stringifyYaml(
              JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>,
            ),
          ),
        readContent: async (blob) =>
          new Uint8Array(
            await new Response(
              chunkStore.read(unitNamespace, blob, lifetime.signal),
            ).arrayBuffer(),
          ),
        storeChunks: async (_ns, bytes) => {
          const batch = chunkStore.beginBatch(unitNamespace);
          try {
            const blob = await chunkStore.write(
              unitNamespace,
              bytes,
              lifetime.signal,
              batch,
            );
            await batch.commit(lifetime.signal);
            return blob;
          } finally {
            await batch.discard();
          }
        },
        mark: (keys, state, reason, code) =>
          outbox.markState(keys, state, reason, code),
        settle: (keys) => outbox.settle(keys),
        recordOwnLanded: (key, at, carry) =>
          outbox.recordLandedOffline(
            key,
            at,
            COMPACTED_TXN_RETENTION_MS,
            carry,
          ),
        ownLanded: (ns, partition) =>
          outbox.landedOfflineTxnIds(ns, partition.toString()),
        landedCarry: (ns, partition) =>
          outbox.landedOfflineCarry(ns, partition.toString()),
        // kept by serve for an admin to accept
        ...(serveClient !== undefined
          ? {
            quarantined: createQuarantineDeposit({
              client: serveClient,
              chunkCache: fsStorage!,
              signal: () => lifetime.signal,
            }),
            quarantineState: (entry) =>
              serveClient.quarantineState(
                entry.commit.txnId,
                lifetime.signal,
              ),
          }
          : {}),
        markSentMaybe: (key, at) => outbox.markSentMaybe(key, at),
        clearSentMaybe: (key) => outbox.clearSentMaybe(key),
        provenNeverRan: (txnId) => serveSink.upstream.provenNeverRan(txnId),
        heldLease: (_ns, partition) =>
          heldServeLeaseOf(serve!.root, partition)?.leaseId,
        serveCommitOf: async (_ns, partition, txnId, afterSeq, signal) => {
          if (serveClient === undefined) {
            throw new Error("no serve client to read the commit from");
          }
          let compacted: number | undefined;
          for (let after = afterSeq;;) {
            let page;
            try {
              page = await serveClient.partitionCommits(
                partition,
                after,
                AbortSignal.any([
                  signal ?? lifetime.signal,
                  AbortSignal.timeout(SERVE_COMMIT_READ_TIMEOUT_MS),
                ]),
              );
            } catch (error) {
              // serve compacted from where the read stands: read on past it
              if (
                error instanceof ServeCommitsCompactedError &&
                error.compactedSeq !== undefined && error.compactedSeq > after
              ) {
                compacted = error.compactedSeq;
                after = error.compactedSeq;
                continue;
              }
              throw error;
            }
            const from = after;
            for (const raw of page.commits) {
              const commit = await Commit.fromJSON(raw);
              if (commit.txnId === txnId) return commit;
              after = Math.max(after, commit.seq);
            }
            if (after >= page.head) {
              return compacted === undefined
                ? undefined
                : { compactedThrough: compacted };
            }
            // serve leaves out commits this reader may not see, so a page
            // that moves nothing is unread, never proof of absence
            if (after === from) {
              throw new Error(`serve's commits after ${after} did not advance`);
            }
          }
        },
        // retired at teardown, once the landing is applied
        retireQueued: (queued, renumbered) => {
          if (datastoreProcessState().faultsForTesting?.retireNothing) return;
          for (const { name, from, to } of renumbered) {
            if (from === to) continue;
            const dir = queuedVersionDir(queued.partition, name, from);
            if (dir === undefined) continue;
            // best-effort: the outbox's row still names it if recording fails
            try {
              readModel.addQueuedLeftovers(queued.namespace, [{
                partition: queued.partition.toString(),
                name,
                version: from,
              }]);
            } catch (error) {
              logger
                .warn`Could not record version ${from} of ${name}, which an offline write landed away from, for a later sweep: ${error}`;
            }
            retiring.push({
              namespace: queued.namespace,
              partition: queued.partition,
              name,
              version: from,
              dir,
            });
          }
        },
        compactedThrough: async (ns, partition) => {
          try {
            await commitStore.readPartition(ns, partition, 1, 1);
            return 0;
          } catch (error) {
            if (error instanceof CommitsCompactedError) {
              return error.compactedSeq ?? 0;
            }
            throw error;
          }
        },
        // A compacted version's metadata and raw bytes, as the checkout's
        // files hold them: its time is then its writer's `createdAt`.
        compactedVersion: (ns, partition, name, version) =>
          compactedVersionInCheckout(
            readModel,
            v3CacheRoot(options.repoDir, ns),
            { namespace: ns, partition, name, version },
            lifetime.signal,
          ),
      }
      : undefined;
  const baseSink: OutboxCommitSink = serveSink ??
    createOutboxCommitSink({
      commitStore,
      outbox,
      sweepBatch: () => sweepBatchAt(outbox.path),
      ...(options.assertWriterCurrent !== undefined
        ? { assertWriterCurrent: options.assertWriterCurrent }
        : {}),
    });
  const faultedSink =
    datastoreProcessState().faultsForTesting?.wrapSink?.(baseSink) ?? baseSink;
  // noted before it is sent: serve's feed can bring the commit to a catch-up
  // before its reply does. One that never lands never comes back in the feed
  const forwarded = new Set<string>();
  const noteSending = (commit: Commit): void => {
    units.sent.add(commit.txnId);
    forwarded.add(commit.txnId);
    // a long-lived process keeps only its recent sends
    if (forwarded.size > MAX_FORWARDED_REMEMBERED) {
      forwarded.delete(forwarded.values().next().value!);
    }
  };
  const tellOutcome = (outcome: V3CommitOutcome): void => {
    try {
      options.onCommitOutcome?.(outcome);
    } catch (error) {
      logger.debug`Reporting a v3 commit outcome failed: ${error}`;
    }
  };
  const failedAppend = <T>(append: () => Promise<T>): Promise<T> =>
    append().catch((error: unknown) => {
      tellOutcome({ kind: "failed", error });
      throw error;
    });
  const batchOf = faultedSink.beginBatch;
  const ownSink: OutboxCommitSink = options.onCommitOutcome === undefined
    ? faultedSink
    : {
      ...faultedSink,
      append: (commit) => failedAppend(() => faultedSink.append(commit)),
      ...(batchOf === undefined ? {} : {
        beginBatch: async (slots, batchOptions) => {
          const batch = await batchOf(slots, batchOptions);
          return batch === undefined ? undefined : {
            append: (slot, commit) =>
              failedAppend(() => batch.append(slot, commit)),
            skip: (slot) => batch.skip(slot),
          };
        },
      }),
    };
  const sink: OutboxCommitSink = serveSink === undefined ? ownSink : {
    ...faultedSink,
    append: (commit) => {
      noteSending(commit);
      return faultedSink.append(commit);
    },
    ...(batchOf === undefined ? {} : {
      beginBatch: async (slots, batchOptions) => {
        const batch = await batchOf(slots, batchOptions);
        return batch === undefined ? undefined : {
          append: (slot, commit) => {
            noteSending(commit);
            return batch.append(slot, commit);
          },
          skip: (slot) => batch.skip(slot),
        };
      },
    }),
  };
  // a catch-up with nothing to apply says nothing of whether this node can commit
  const observedCatchUp = async <T>(catchUp: () => Promise<T>): Promise<T> => {
    if (options.onCommitOutcome === undefined) return await catchUp();
    const before = readModel.cursor();
    let result: T;
    try {
      result = await catchUp();
    } catch (error) {
      tellOutcome({ kind: "failed", error });
      throw error;
    }
    if (readModel.cursor() > before) tellOutcome({ kind: "applied" });
    return result;
  };
  // data of a refused create may have landed since; nothing is refused in
  // nearly every checkout, which then reads nothing
  const refusedAfterCatchUp = async (): Promise<void> => {
    if (refusedDefinitionsOf(repoDir, namespace) === undefined) return;
    await refreshRefusedDefinitions({
      repoDir,
      namespace,
      commitStore,
      outbox,
    });
  };
  /**
   * a read that cannot reach serve goes on with what the copy holds and says
   * so; a write is refused
   */
  let contactRecorded = false;
  let reachedServe = false;
  /**
   * a copy that has finished its first read goes offline for the rest of the command
   * when serve cannot be reached before a write; false when it may not
   */
  const goOfflineOn = (error: unknown): boolean => {
    if (
      !(error instanceof ServeUnreachableError) || serveState === undefined ||
      !serveState.firstReadDone()
    ) {
      return false;
    }
    const contact = serveState.lastContact();
    enterServeOffline(
      options.datastorePath,
      {
        serveUrl: error.serveUrl,
        since: clock().getTime(),
        ...(contact !== undefined ? { lastContactAt: contact.at } : {}),
        ...(contact?.clockOffsetMs !== undefined
          ? { clockOffsetMs: contact.clockOffsetMs }
          : {}),
      },
      error.cause instanceof Error ? error.cause.message : String(error.cause),
    );
    return true;
  };
  const catchUpFromServe = async (
    signal: AbortSignal,
    mode: "read" | "write",
    mayGoOffline = false,
    delivered?: DeliveredCatchUp,
    maxCommits?: number,
  ): Promise<void> => {
    if (serveCatchUp === undefined) return;
    // offline for the rest of the command: the copy is read as it is, and
    // nothing waits on a serve it could not reach
    if (serveOfflineAt(options.datastorePath) !== undefined) return;
    try {
      await serveCatchUp.catchUp(signal, delivered, maxCommits);
      reachedServe = true;
      // a catch-up that read serve's feed heard serve, whatever its features
      const initiator = serveClient!.initiatorMode() ?? { kind: "not-checked" };
      noteServeInitiator(options.datastorePath, initiator);
      try {
        serveState?.recordInitiator(initiator);
      } catch (recordError) {
        logger
          .debug`Could not record what serve said of run initiators: ${recordError}`;
      }
      // Once per command: the last contact, and serve's clock then, are what
      // a later offline command judges its leases and times by.
      if (!contactRecorded && serveState !== undefined) {
        contactRecorded = true;
        try {
          serveState.recordContact(
            clock(),
            serveClockOf(serveClient!.baseUrl)?.offsetMs,
          );
        } catch (recordError) {
          logger
            .debug`Could not record this checkout's contact with serve: ${recordError}`;
        }
      }
    } catch (error) {
      if (mode === "write" && mayGoOffline && goOfflineOn(error)) return;
      if (mode === "read" && error instanceof ServeUnreachableError) {
        // a part of the datastore would pass for all of it
        if (serveState !== undefined && !serveState.firstReadDone()) {
          throw new ServeNeverReadError(error.serveUrl, error.cause);
        }
        // Said once per command: a command catches up many times.
        if (!datastoreProcessState().staleReadWarned) {
          datastoreProcessState().staleReadWarned = true;
          const reason = error.cause instanceof Error
            ? error.cause.message
            : String(error.cause);
          logger
            .warn`Could not reach serve at ${error.serveUrl}, so this reads the datastore as this checkout last saw it, which may be out of date: ${reason}`;
          // the logger is silent in json mode, so say it there as a notice
          const contact = serveState?.lastContact();
          emitServeOfflineNotice({
            notice: "datastore_offline",
            serveUrl: error.serveUrl,
            ...(contact !== undefined ? { lastContactAt: contact.at } : {}),
            message: `This command reads the datastore as this checkout ` +
              `last saw it, which may be out of date: ${reason}`,
          });
        }
        return;
      }
      throw error;
    }
  };
  const journal = new TouchedScopeJournal(
    v3CatalogPath(repoDir),
    writerInstance(),
  );
  const cacheRoot = v3CacheRoot(repoDir, namespace);
  let canonicalRoot: string | undefined;
  const canonicalCacheRoot = () => canonicalRoot ??= canonicalPath(cacheRoot);
  /** settled units waiting for the replica to confirm their commits */
  let awaitingReplica: {
    readonly journalId: string;
    readonly names: readonly DataNameOfKey[];
    readonly mark: number;
  }[] = [];
  const recordTouched = (journalId: string, scope: string): void => {
    try {
      if (journal.record(journalId, namespace, scope)) return;
    } catch (error) {
      // unrecorded, only a full recovery is sure to see what follows
      logger
        .warn`Recording a v3 write before it lands failed, so the next recovery runs in full: ${error}`;
      catalogStore.markFullRecoveryRequired();
    }
  };
  const release = (
    journalId: string,
    names: readonly DataNameOfKey[],
  ): void => {
    try {
      catalogStore.releaseUnit(
        journalId,
        names.map((name) => ({
          namespace,
          type_normalized: name.type,
          model_id: name.modelId,
          data_name: name.name,
        })),
      );
      journal.forget(journalId);
    } catch (error) {
      // left recorded, a later recovery or teardown only does more
      logger
        .debug`Releasing what a settled v3 unit touched failed: ${error}`;
    }
  };
  const releaseReplicated = (): void => {
    const mark = options.replicatedMark?.();
    const due = awaitingReplica.filter((unit) =>
      mark === undefined || unit.mark <= mark
    );
    if (due.length === 0) return;
    awaitingReplica = awaitingReplica.filter((unit) => !due.includes(unit));
    for (const unit of due) release(unit.journalId, unit.names);
  };
  // an entry the unit could not discard may yet land over what it wrote
  const mayStillLand = async (partition: PartitionKey): Promise<boolean> => {
    const { entries, unreadable } = await outbox.entries();
    return unreadable.some(({ key }) =>
      key.partition === partition.toString()
    ) ||
      entries.some((entry) =>
        entry.abandonedAt === undefined &&
        entry.commit.namespace === namespace &&
        entry.commit.partition.equals(partition)
      );
  };
  // what could not be written to the journal, so this process still restores it
  let unrecorded: (Omit<DroppedWrites, "id"> & { partition: string })[] = [];
  const droppedOf = (partition: string) => [
    ...journal.droppedOf(namespace, partition),
    ...unrecorded.filter((row) => row.partition === partition),
  ];
  const recordLost = (lost: LostWrites): void => {
    const paths = new Map<string, Set<string>>();
    const add = (partition: string, path: string) => {
      const held = paths.get(partition);
      if (held === undefined) paths.set(partition, new Set([path]));
      else held.add(path);
    };
    for (const [partition, keys] of lost.keys) {
      for (const key of keys) {
        // only a behavior named by its id has a lock that restores
        const name = dataNameOfKey(key);
        if (name === undefined || isUuid(name.modelId)) add(partition, key);
      }
    }
    const addData = (path: string, deep = false) => {
      const name = dataNameOfKey(path);
      if (name === undefined || !isUuid(name.modelId)) return;
      const prefix = `data/${name.type}/${name.modelId}/${name.name}`;
      // a whole name is listed only for its marker: its versions are named by
      // their own directories
      add(
        PartitionKey.forModel(name.type, name.modelId).toString(),
        path === prefix && !deep ? `${prefix}/latest` : path,
      );
    };
    for (const dir of lost.versionDirs) addData(dir);
    if (lost.rootEnded) {
      for (const scope of journal.recordedFor(lost.journalId, namespace)) {
        // a whole name's removal cut short may have reached any version
        addData(scopeKey(scope), scope.endsWith(DEEP_SCOPE_SUFFIX));
      }
    }
    for (const [partition, held] of paths) {
      try {
        journal.recordDropped(lost.journalId, namespace, partition, [...held]);
      } catch (error) {
        unrecorded.push({
          unitId: lost.journalId,
          partition,
          paths: [...held],
        });
        logger
          .warn`Recording what a run dropped of ${partition} failed; only this process can remove it before it ends: ${error}`;
      }
    }
  };
  const tracker: UnitTracker = {
    opened: (journalId) => {
      units.open++;
      units.openJournals.push(journalId);
    },
    ended: (journalId) => {
      units.open--;
      const at = units.openJournals.indexOf(journalId);
      if (at >= 0) units.openJournals.splice(at, 1);
    },
    writing: (journalId, change) => {
      if (change.kind === "bulk") {
        recordTouched(journalId, WHOLE_CHECKOUT_SCOPE);
        return;
      }
      const scope = touchedScopeOf(
        cacheRoot,
        change.path,
        canonicalCacheRoot,
      );
      if (scope === undefined) return;
      const name = dataNameOfKey(scope);
      // a name's whole directory removed may be cut short in any version
      const removesName = change.kind === "remove" && name !== undefined &&
        scope === `data/${name.type}/${name.modelId}/${name.name}`;
      recordTouched(
        journalId,
        removesName ? `${scope}${DEEP_SCOPE_SUFFIX}` : scope,
      );
    },
    ...(serve === undefined
      ? {
        sending: (txnId: string) => {
          units.wrote.add(txnId);
          // one forgotten here is replayed over its files, which ends the same
          if (units.wrote.size > MAX_WRITTEN_REMEMBERED) {
            units.wrote.delete(units.wrote.values().next().value!);
          }
        },
        notSent: (txnId: string) => {
          units.wrote.delete(txnId);
        },
      }
      : {}),
    finished: (journalId, keys) => {
      try {
        journal.recordFinished(journalId, namespace, keys.filter(admits));
      } catch (error) {
        logger
          .warn`Recording a finished v3 write failed; a crash before its commit would lose it: ${error}`;
      }
    },
    staging: (journalId, keys) => {
      const scopes = journal.recordedFor(journalId, namespace);
      for (const key of keys) {
        if (!admits(key) || scopes.some((scope) => scopeCovers(scope, key))) {
          continue;
        }
        // a write that signalled nothing first: only a walk of everything
        // is sure to find it
        logger
          .debug`A v3 write of ${key} was not recorded before it landed; the next recovery walks the whole checkout`;
        recordTouched(journalId, WHOLE_CHECKOUT_SCOPE);
        return;
      }
    },
    settled: (journalId, names) => {
      // a unit that wrote nothing holds nothing to release
      if (
        names.length === 0 &&
        journal.recordedFor(journalId, namespace).length === 0
      ) {
        return;
      }
      if (options.replicatedMark?.() === undefined) {
        release(journalId, names);
        return;
      }
      awaitingReplica.push({
        journalId,
        names,
        mark: commitStore.highWaterMark().cursor,
      });
      releaseReplicated();
    },
    holdsDropped: (journalId, partition) =>
      droppedOf(partition.toString()).some((row) => row.unitId === journalId),
    dropped: (openedAt, versionDirs, sentTxnIds, lost) => {
      if (lost !== undefined) {
        recordLost(lost);
        journal.dropFinished(
          lost.journalId,
          namespace,
          [...lost.keys.values()].flat(),
        );
      }
      // its files may hold later writes that never committed over the commits
      // it sent: a catch-up puts those commits back
      for (const txnId of sentTxnIds) {
        units.sent.delete(txnId);
        units.wrote.delete(txnId);
      }
      units.droppedSince = Math.min(units.droppedSince ?? openedAt, openedAt);
      units.droppedGeneration++;
      if (versionDirs.length === 0) return;
      let dirs = units.droppedDirs.get(namespace);
      if (dirs === undefined) {
        dirs = new Set();
        units.droppedDirs.set(namespace, dirs);
      }
      for (const dir of versionDirs) dirs.add(dir);
    },
  };
  const configEditBases: ConfigEditBases = {
    baseOf: (ns, partition, key) =>
      readModel.configBase(ns, PartitionKey.parse(partition), key),
    committed: (ns, partition, key) =>
      readModel.clearConfigBases(ns, PartitionKey.parse(partition), key),
  };
  const unitNamespace = namespace === ""
    ? SOLO_NAMESPACE
    : restoreNamespace(namespace);
  let closed = false;
  const clock = options.clock ?? (() => new Date());

  // a local writer between commits holds no lease, so compaction takes its own
  // section, as the writer-only work it is
  const compact = async (
    signal: AbortSignal,
    now: Date,
    before?: Date,
  ): Promise<CompactionReport | undefined> => {
    const run = await compactRun(signal, now, before);
    return run.due ? run.report : undefined;
  };

  let foldsBehindReadModel = false;

  // a base loaded over a running serve's files would put older versions back
  const catchUpPastFold = async (
    signal: AbortSignal,
    now: Date,
    before?: Date,
  ): Promise<void> => {
    const policy = DEFAULT_COMPACTION_POLICY;
    const kept = before === undefined ? policy.retainCommits : 0;
    if (readModel.cursor() >= commitStore.highWaterMark().cursor - kept) return;
    // without the replicated mark, which may move before the fold reads it
    const through = compactionTarget(
      await commitStore.compactionStatus(retentionOf(policy, now, before)),
      policy,
      before,
    );
    if (through === undefined || readModel.cursor() >= through) return;
    await observedCatchUp(() => readModel.catchUp(catchUpSignal(signal)));
  };

  const compactRun = async (
    signal: AbortSignal,
    now: Date,
    before?: Date,
    onBatch?: (totals: CompactionProgress) => void,
  ): Promise<HistoryCompactionRun> => {
    if (foldsBehindReadModel) await catchUpPastFold(signal, now, before);
    const section = options.commitSection?.();
    return section === undefined
      ? compactHeld(signal, now, before, onBatch)
      : section(() => compactHeld(signal, now, before, onBatch));
  };

  // a CLI process publishes at its closing sync, after the closing compaction,
  // so a mark this process never published would otherwise hold every run
  const confirmWithheld = async (
    signal: AbortSignal,
    now: Date,
    before?: Date,
  ): Promise<string> => {
    if (options.confirmReplicated === undefined) {
      return "the replica has not confirmed further";
    }
    const policy = DEFAULT_COMPACTION_POLICY;
    const candidate = await commitStore.compactionStatus(
      retentionOf(policy, now, before, options.replicatedMark?.()),
    );
    if (!withheldDue(candidate, policy, before)) {
      return "the replica has not confirmed further";
    }
    try {
      return await options.confirmReplicated(signal)
        ? "the replica has not confirmed further"
        : "no replication is held to confirm it";
    } catch (error) {
      if (signal.aborted) throw error;
      return `confirming the replica failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  };
  // said at info once per mark and reason, so an interval's repeats stay quiet
  let heldSaid: string | undefined;

  const compactHeld = async (
    signal: AbortSignal,
    now: Date,
    before?: Date,
    onBatch?: (totals: CompactionProgress) => void,
  ): Promise<HistoryCompactionRun> => {
    const holdReason = await confirmWithheld(signal, now, before);
    const policy = DEFAULT_COMPACTION_POLICY;
    // read once: the mark only grows, so a run folding toward it stays safe
    const replicated = options.replicatedMark?.();
    const candidate = await commitStore.compactionStatus(
      retentionOf(policy, now, before, replicated),
    );
    const target = compactionTarget(candidate, policy, before);
    const through = target !== undefined && foldsBehindReadModel
      ? Math.min(target, readModel.cursor())
      : target;
    if (withheldDue(candidate, policy, before)) {
      const head = commitStore.highWaterMark().cursor;
      const said = `${replicated}\0${holdReason}`;
      if (said !== heldSaid) {
        heldSaid = said;
        logger
          .info`Compacting the v3 datastore at ${options.datastorePath} is held at the replicated cursor ${replicated} (head ${head}) because ${holdReason}; the rest folds once the replica confirms it`;
      } else {
        logger
          .debug`Compacting the v3 datastore at ${options.datastorePath} is still held at the replicated cursor ${replicated} (head ${head}) because ${holdReason}`;
      }
    } else {
      heldSaid = undefined;
    }
    if (through === undefined) return notDueRun(candidate, policy, before);
    // serve builds it at boot; a store no serve opens has it from its first due fold
    await ensureV3BaseFilesRemovedIndex(commitStore, commitsDbPath);
    const fence = options.writerFence?.();
    return await withSpan("swamp.datastore.v3.compact", {}, async (span) => {
      let longestBatchMs = 0;
      let rebuilds = 0;
      const report = await commitStore.compactHistory(through, {
        signal,
        clock,
        ...(fence !== undefined ? { fence } : {}),
        onBatch: (totals) => {
          if (totals.lastBatch !== undefined) {
            longestBatchMs = Math.max(
              longestBatchMs,
              totals.lastBatch.durationMs,
            );
            rebuilds += totals.lastBatch.rebuilds;
          }
          onBatch?.(totals);
        },
        // No retry, from a unit or the outbox, is older than the bound.
        pruneTxnsBefore: new Date(now.getTime() - COMPACTED_TXN_RETENTION_MS),
        pruneRemovedBefore: new Date(now.getTime() - policy.retainMs),
      });
      span.setAttribute("swamp.datastore.v3.compact.commits", report.compacted);
      span.setAttribute(
        "swamp.datastore.v3.compact.partitions",
        report.partitions ?? 0,
      );
      span.setAttribute("swamp.datastore.v3.compact.batches", report.batches);
      span.setAttribute(
        "swamp.datastore.v3.compact.longest_batch_ms",
        Math.round(longestBatchMs),
      );
      span.setAttribute("swamp.datastore.v3.compact.rebuilds", rebuilds);
      return { due: true, report };
    });
  };

  const landFinishedName = async (
    finished: FinishedName,
    signal: AbortSignal | undefined,
  ): Promise<number | "deferred"> => {
    const { partition } = finished.changes;
    const { changes, versions } = await finishedNameChanges(
      cacheRoot,
      finished,
      sink.dataHighWater === undefined
        ? await commitStore.dataHighWater(namespace, partition, finished.name)
        : await sink.dataHighWater(namespace, partition, finished.name),
    );
    if (versions === 0) return 0;
    const fence = options.writerFence?.();
    // untracked: the dead writer's own scopes already cover these files
    const unit = createCommitLogUnitOfWork(() => Promise.resolve(), {
      admits,
      sink,
      chunkStore,
      namespace: unitNamespace,
      writer,
      signal: signal === undefined
        ? lifetime.signal
        : AbortSignal.any([lifetime.signal, signal]),
      ...(fence === undefined ? {} : { fence }),
    });
    try {
      await unit.stageOps(changes);
      await unit.commit();
      return versions;
    } catch (error) {
      if (leaseLostRefusalOf(error) !== undefined) return "deferred";
      if (!(error instanceof PartitionsRefusedError)) throw error;
      logger
        .warn`Data ${finished.name} of ${partition.toString()} that an interrupted command had written was refused by the datastore, so it is removed: ${error}`;
      return 0;
    }
  };
  return {
    // The path as configured: the writer lock and callers key on it.
    datastorePath: options.datastorePath,
    repoDir,
    commitsDbPath,
    commitStore,
    outbox,
    storage,
    chunkStore,
    readModel,
    catalogStore,
    namespace,
    writer,
    definitionNames,
    ...(serveSink !== undefined
      ? { serveUpstreamStore: serveSink.upstream }
      : {}),
    ...(serveCatchUp !== undefined
      ? {
        servePartitionShown: async (
          partition: PartitionKey,
          signal: AbortSignal,
        ) => {
          if (serveOfflineAt(options.datastorePath) !== undefined) return true;
          try {
            await serveCatchUp.catchUpPartition(namespace, partition, signal);
            return true;
          } catch (error) {
            if (error instanceof ServePartitionUnreadableError) return false;
            throw error;
          }
        },
      }
      : {}),
    ...(offlineFlushPort !== undefined ? { offlineFlushPort } : {}),
    ...(serveState !== undefined
      ? {
        serveCopyId: serveState.copyId(),
        ...(serveState.checkedPrincipal() !== undefined
          ? { servePrincipal: serveState.checkedPrincipal() }
          : {}),
        serveFeedCursor: () => serveState.feedCursor(),
        sentToServe: (txnId: string) => forwarded.has(txnId),
      }
      : {}),
    async catchUp(signal, catchUpOptions) {
      await catchUpFromServe(catchUpSignal(signal, catchUpOptions), "read");
      await observedCatchUp(() =>
        unreachableAsCatchUpError(() =>
          readModel.catchUp(catchUpSignal(signal, catchUpOptions))
        )
      );
      await refusedAfterCatchUp();
    },
    async replayEveryCommit(signal) {
      const shown = readModel.shownOutputs();
      // Before any await: a restore does not run again once its copy state is written.
      readModel.markReplayPending();
      await catchUpFromServe(catchUpSignal(signal), "read");
      await unreachableAsCatchUpError(() =>
        readModel.catchUp(catchUpSignal(signal))
      );
      await readModel.removeNoLongerShown(shown, catchUpSignal(signal));
    },
    ...(serveCatchUp !== undefined
      ? {
        async catchUpForWrite(
          signal?: AbortSignal,
          catchUpOptions?: {
            readonly mayGoOffline?: boolean;
            readonly delivered?: DeliveredCatchUp;
            readonly maxCommits?: number;
          },
        ) {
          // a write under way lands after a stop: it never follows commandStopSignal
          await catchUpFromServe(
            signal ?? lifetime.signal,
            "write",
            catchUpOptions?.mayGoOffline === true,
            catchUpOptions?.delivered,
            catchUpOptions?.maxCommits,
          );
        },
        async assertReadModelWithin(maxCommits: number) {
          const cursor = readModel.cursor();
          // as changesSince refuses it: the read model must load a base
          if (cursor < await commitStore.compactionPoint()) {
            throw new LockCatchUpBehindError(undefined);
          }
          const pending = await commitStore.countChangesSince(
            cursor,
            maxCommits + 1,
          );
          if (pending > maxCommits) throw new LockCatchUpBehindError(pending);
        },
        serveCatchUpRequest: () => serveCatchUp.request(),
        followServeCompaction: (budgetMs: number) =>
          new ServeCompactionFollower({
            client: serveClient!,
            commitStore,
            copyDir: dirname(commitsDbPath),
            namespace,
            readModelRebuilding: () => readModel.rebuildInProgress(),
            ensureOwnerIndex: () =>
              ensureV3BaseFilesOwnerIndex(commitStore, commitsDbPath),
          }).follow(budgetMs, () => readModel.cursor()),
        goOfflineOnUnreachable: (error: unknown) => goOfflineOn(error),
        serveFirstReadDone: () => serveState?.firstReadDone() === true,
        async catchUpReadModel(
          signal?: AbortSignal,
          catchUpOptions?: CatchUpOptions,
        ) {
          await observedCatchUp(() =>
            unreachableAsCatchUpError(() =>
              readModel.catchUp(catchUpSignal(signal, catchUpOptions))
            )
          );
          await refusedAfterCatchUp();
        },
      }
      : {}),
    async catchUpUnlessComplete(lockWaitMs, writerPid) {
      await catchUpFromServe(catchUpSignal(), "read");
      await observedCatchUp(() =>
        unreachableAsCatchUpError(() =>
          readModel.catchUpUnlessComplete(
            catchUpSignal(),
            lockWaitMs,
            writerPid,
          )
        )
      );
    },
    async raiseWriterFence(fence) {
      // Noted first: a writer killed, or failing, before the record leaves
      // the note, and the next record continues the chain over it rather
      // than dropping this copy's prepared commits as another copy's.
      await outbox.notePendingFence(fence);
      await commitStore.raiseWriterFence(fence);
      // Only a copy of its own per checkout can meet another copy's fences.
      await outbox.recordFence(fence, {
        replicated: bucket !== undefined ||
          v3ReplicaFor(datastorePath) !== undefined,
      });
    },
    commitWriterInstance: writer.instance,
    hydrateOwedPath: (absPath, signal) =>
      readModel.hydrateOwedPath(absPath, signal),
    hydrateOwedPartition: (ns, partition, signal) =>
      readModel.hydrateOwedPartition(ns, partition, signal),
    drainOwed: (budgetMs, signal) => readModel.drainOwed(budgetMs, signal),
    owedCount: () => readModel.owedCount(),
    writerFence() {
      return commitStore.writerFence();
    },
    hasFinishedWrites: (instance) =>
      journal.finishedBy(instance, namespace).length > 0,
    forgetFinishedWrites: (instance) =>
      journal.forgetFinishedBy(instance, namespace),
    finishedWritePartitions: (instance) => [
      ...new Map(
        finishedNames(journal.finishedBy(instance, namespace)).map((
          { changes: { partition } },
        ) => [partition.toString(), partition]),
      ).values(),
    ],
    async landFinishedWrites(instance, lockOf, landOptions = {}) {
      const partitions = Map.groupBy(
        finishedNames(journal.finishedBy(instance, namespace)),
        ({ changes }) => changes.partition.toString(),
      );
      let landed = 0;
      let deferred = false;
      for (const names of partitions.values()) {
        const release = await lockOf(names[0].changes.partition);
        if (release === undefined) {
          deferred = true;
          continue;
        }
        try {
          for (const finished of names) {
            landOptions.signal?.throwIfAborted();
            const outcome = await landFinishedName(
              finished,
              landOptions.signal,
            );
            if (outcome === "deferred") deferred = true;
            else {
              landed += outcome;
              if (landOptions.keepRecords !== true) {
                journal.forgetFinishedBy(instance, namespace, finished.keys);
              }
            }
          }
        } finally {
          await release();
        }
      }
      return { landed, deferred };
    },
    recoverInterruptedWriter(since, signal, recoverOptions) {
      return readModel.recover(namespace, {
        since,
        admits,
        // a restore's rebuild is not run again once the copy names it
        signal: recoverOptions?.entry === "rebuilt"
          ? signal ?? lifetime.signal
          : catchUpSignal(signal),
        ...(recoverOptions?.entry !== undefined
          ? { entry: recoverOptions.entry }
          : {}),
        ...(recoverOptions?.journaled === true ? { journaled: true } : {}),
        ...(recoverOptions?.instance !== undefined
          ? { instance: recoverOptions.instance }
          : {}),
        ...(recoverOptions?.liveInstances !== undefined
          ? { liveInstances: recoverOptions.liveInstances }
          : {}),
        ...(recoverOptions?.deadInstances !== undefined
          ? { deadInstances: recoverOptions.deadInstances }
          : {}),
        ...(recoverOptions?.markedInstances !== undefined
          ? { markedInstances: recoverOptions.markedInstances }
          : {}),
        ...(recoverOptions?.markedNow !== undefined
          ? { markedNow: recoverOptions.markedNow }
          : {}),
        ...(recoverOptions?.pending !== undefined
          ? { pending: recoverOptions.pending }
          : {}),
        targeted: true,
      });
    },
    repairDroppedCommits(repair, signal) {
      // as a restore's rebuild, which is not run again once the copy names it
      return readModel.repairDroppedCommits(namespace, repair, {
        since: 0,
        admits,
        signal: signal ?? lifetime.signal,
      });
    },
    droppedWork() {
      return units.droppedSince === undefined
        ? undefined
        : { since: units.droppedSince, openUnits: units.open };
    },
    hasQueuedRetirements: () => retiring.length > 0,
    async queueLeftoverRetirements() {
      if (
        sweepingLeftovers ||
        datastoreProcessState().faultsForTesting?.retireNothing
      ) {
        return;
      }
      // an incomplete read model may not show a version another member holds
      // at the number yet, so the retire would take it for a leftover
      if (!readModel.isComplete() || readModel.rebuildInProgress()) return;
      const recorded = readModel.queuedLeftovers(namespace).map((row) => ({
        partition: row.partition,
        name: row.name,
        from: row.version,
        recorded: true,
      }));
      const swept = readModel.leftoversSwept(namespace);
      if (swept && recorded.length === 0) return;
      // the outbox's rows are read once per namespace, for what an older swamp
      // landed before it recorded leftovers itself
      const fromOutbox = swept ? [] : await outbox.renumberedAway(namespace);
      const seen = new Set<string>();
      const candidates = [...recorded, ...fromOutbox].filter((found) => {
        const key = `${found.partition}\0${found.name}\0${found.from}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (candidates.length === 0) {
        readModel.markLeftoversSwept(namespace);
        return;
      }
      const drop = (found: (typeof candidates)[number]) => {
        if (!("recorded" in found)) return;
        readModel.removeQueuedLeftover(namespace, {
          partition: found.partition,
          name: found.name,
          version: found.from,
        });
      };
      for (const found of candidates) {
        // the landing queued it this command: a second entry counts its tries twice
        if (
          retiring.some((due) =>
            due.namespace === namespace &&
            due.partition.toString() === found.partition &&
            due.name === found.name && due.version === found.from
          )
        ) {
          continue;
        }
        let partition: PartitionKey;
        try {
          partition = PartitionKey.parse(found.partition);
        } catch {
          drop(found);
          continue;
        }
        const dir = queuedVersionDir(partition, found.name, found.from);
        if (dir === undefined) {
          drop(found);
          continue;
        }
        retiring.push({
          namespace,
          partition,
          name: found.name,
          version: found.from,
          dir,
          leftover: true,
        });
      }
      sweepingLeftovers = true;
    },
    async queueTombstonedRetirements(until) {
      if (
        retiring.some((due) => due.tombstoned === true) ||
        readModel.tombstonedVersionsSwept(namespace) ||
        datastoreProcessState().faultsForTesting?.retireNothing
      ) {
        return;
      }
      const { dirs, finished } = await readModel.tombstonedVersionDirs(
        namespace,
        { signal: lifetime.signal, until },
      );
      if (
        finished && dirs.length === 0 &&
        !readModel.tombstonedLeftInWalk(namespace) &&
        !readModel.tombstonedPending(namespace)
      ) {
        readModel.markTombstonedVersionsSwept(namespace);
        readModel.clearTombstonedTries(namespace);
        return;
      }
      // a teardown that skips or loses the retire leaves these due, and the
      // walk has saved its place past them
      for (const found of dirs) {
        readModel.setTombstonedPending(namespace, found.dir, true);
      }
      for (const found of dirs) {
        retiring.push({
          namespace,
          partition: found.partition,
          name: found.name,
          version: found.version,
          dir: found.dir,
          leftover: true,
          tombstoned: true,
        });
      }
      tombstonedWalked = finished;
    },
    async retireQueuedVersions(signal) {
      const stop = signal ?? lifetime.signal;
      let all = true;
      let leftoversRemoved = 0;
      let tombstonedRemoved = 0;
      // a leftover left in place needs no recovery, so keeps no marker
      let leftoversLeft = false;
      let tombstonedLeft = false;
      const keepTombstoned = (dir: string) => {
        const tries = readModel.bumpTombstonedTries(namespace, dir);
        if (tries < TOMBSTONED_MAX_TRIES) {
          tombstonedLeft = true;
          return;
        }
        if (tries === TOMBSTONED_MAX_TRIES) {
          logger
            .warn`Gave up removing ${dir}: ${tries} walks kept it, though a commit removed its files`;
        }
      };
      // each leaves the list once handled, so an abort keeps the rest due;
      // teardown is the one caller, so no two runs share the list
      while (retiring.length > 0) {
        const due = retiring[0];
        try {
          if (
            await outbox.holdsQueuedVersion(
              due.namespace,
              due.partition.toString(),
              due.name,
              due.version,
            )
          ) {
            if (due.tombstoned === true) {
              readModel.setTombstonedPending(namespace, due.dir, false);
              keepTombstoned(due.dir);
            } else if (due.leftover === true) leftoversLeft = true;
            else all = false;
            retiring.shift();
            continue;
          }
          const removed = await readModel.retireQueuedVersion(
            due.namespace,
            due.partition,
            due,
            { admits, signal: stop },
          );
          if (due.tombstoned === true) {
            readModel.setTombstonedPending(namespace, due.dir, false);
            if (removed > 0) tombstonedRemoved++;
          } else {
            readModel.removeQueuedLeftover(due.namespace, {
              partition: due.partition.toString(),
              name: due.name,
              version: due.version,
            });
            if (due.leftover === true && removed > 0) leftoversRemoved++;
          }
        } catch (error) {
          if (stop.aborted) throw error;
          if (due.tombstoned === true) {
            readModel.setTombstonedPending(namespace, due.dir, false);
            keepTombstoned(due.dir);
          } else {
            const leftover = {
              partition: due.partition.toString(),
              name: due.name,
              version: due.version,
            };
            let givenUp = false;
            // the rest of the list still runs if the bookkeeping fails
            try {
              const tries = readModel.bumpQueuedLeftoverTries(
                due.namespace,
                leftover,
              );
              if (tries >= QUEUED_LEFTOVER_MAX_TRIES) {
                readModel.removeQueuedLeftover(due.namespace, leftover);
                givenUp = true;
                logger
                  .warn`Gave up removing ${due.dir}: ${tries} retires failed, though an offline write landed away from it`;
              }
            } catch (bookkeeping) {
              logger
                .debug`Counting a failed retire of ${due.dir} failed: ${bookkeeping}`;
            }
            if (!givenUp) {
              if (due.leftover === true) leftoversLeft = true;
              else all = false;
            }
          }
          retiring.shift();
          logger
            .debug`Retiring ${due.dir}, renumbered when its offline write landed, failed: ${error}`;
          continue;
        }
        retiring.shift();
      }
      if (leftoversRemoved > 0) {
        logger
          .info`Removed ${leftoversRemoved} versions an earlier swamp left at the numbers offline writes were queued under`;
      }
      // a sweep left undone is queued again by the next writing command
      if (sweepingLeftovers && !leftoversLeft) {
        readModel.markLeftoversSwept(namespace);
      }
      sweepingLeftovers = false;
      if (tombstonedRemoved > 0) {
        logger
          .info`Removed ${tombstonedRemoved} versions whose files a commit had already removed`;
      }
      // a candidate kept by any command of this walk holds the flag back
      if (tombstonedLeft) readModel.noteTombstonedLeft(namespace);
      if (
        tombstonedWalked && !readModel.tombstonedLeftInWalk(namespace) &&
        !readModel.tombstonedPending(namespace)
      ) {
        readModel.markTombstonedVersionsSwept(namespace);
        readModel.clearTombstonedTries(namespace);
      }
      tombstonedWalked = false;
      return all;
    },
    async recoverDroppedWork(signal) {
      const since = units.droppedSince;
      const generation = units.droppedGeneration;
      if (since === undefined) return "clean";
      if (units.open > 0) return "busy";
      const peers = await options.peers?.();
      const recovery = readModel.recover(namespace, {
        since: recoverySince(since),
        admits,
        // runs at teardown, after a stop has fired; its dropped directories
        // live only in this process, so it must finish
        signal: signal ?? lifetime.signal,
        entry: "dropped_work",
        droppedDirs: [...units.droppedDirs.get(namespace) ?? []],
        // this process's own units, which all record their writes
        journaled: true,
        ...(peers === undefined ? {} : {
          instance: writerInstance(),
          liveInstances: peers.live,
          deadInstances: [...peers.dead, writerInstance()],
        }),
        targeted: true,
      });
      units.recovering = recovery;
      try {
        await recovery;
      } finally {
        units.recovering = undefined;
      }
      // A drop recorded while it ran stays owed to the next recovery.
      if (units.droppedGeneration === generation) {
        units.droppedSince = undefined;
        units.droppedDirs.clear();
      }
      return "recovered";
    },
    async restoreDroppedWrites(partition) {
      const dropped = droppedOf(partition.toString());
      if (dropped.length === 0) return "none";
      const restore = async () => {
        if (await mayStillLand(partition)) return "may-land";
        const live = new Set((await options.peers?.())?.live ?? []);
        const own = writerInstance();
        const whole = await readModel.restoreDropped(
          namespace,
          partition,
          [...new Set(dropped.flatMap((row) => row.paths))],
          {
            admits,
            keeps: (scope) =>
              scope.instance === own
                ? units.openJournals.includes(scope.unitId)
                : live.has(scope.instance),
            signal: lifetime.signal,
          },
        );
        return whole ? "restored" : "in-use";
      };
      const section = options.commitSection?.();
      const outcome = section === undefined
        ? await restore()
        : await section(restore);
      if (outcome === "restored") {
        journal.forgetDropped(dropped.filter((row) => "id" in row));
        unrecorded = unrecorded.filter((row) => !dropped.includes(row));
      }
      return outcome;
    },
    forgetDroppedWork() {
      units.droppedSince = undefined;
      units.droppedDirs.clear();
    },
    appendForwarded(forwarded, held) {
      const fence = options.writerFence?.();
      return appendForwardedCommit({
        sink,
        chunkStore,
        namespace: unitNamespace,
        writer,
        signal: lifetime.signal,
        ...(fence === undefined ? {} : { fence }),
        ...(held === undefined ? {} : { held }),
      }, forwarded);
    },
    holdPartitions(keys, fn) {
      return partitionLocksOf(sink).hold(keys, fn);
    },
    engineFor(markDirty, runRepo, engineOptions = {}) {
      const fenced = () => {
        const commitSection = options.commitSection?.();
        if (commitSection !== undefined) {
          return {
            commitSection,
            fenceNow: () => options.writerFence?.(),
          };
        }
        const fence = options.writerFence?.();
        return fence === undefined ? {} : { fence };
      };
      const unitOptions = {
        admits: engineOptions.readOnly === true
          ? (key: string): boolean => {
            throw new ReadOnlyV3WriteError(key);
          }
          : admits,
        sink,
        chunkStore,
        namespace: unitNamespace,
        writer,
        signal: lifetime.signal,
        definitionNames,
        dataRefusal: (id: string) => runRefusalOf(repoDir, namespace, id),
        tracker,
        configEditBases,
        lastChangeOf: (partition: PartitionKey, key: string) =>
          recordLastChange(
            commitStore,
            unitNamespace.toString(),
            partition,
            key,
          ),
        tombstonedSince: (
          partition: PartitionKey,
          key: string,
          sinceMs: number,
        ) =>
          tombstonedSince(
            commitStore,
            unitNamespace.toString(),
            partition,
            key,
            sinceMs,
          ),
        removedUnrecordedSince: async (
          partition: PartitionKey,
          versionDirs: readonly string[],
          sinceMs: number,
        ) => {
          // a copy behind serve would miss the removal serve refused for
          await serveCatchUp?.catchUpPartition(
            unitNamespace.toString(),
            partition,
            lifetime.signal,
          );
          return await versionsGoneFromCheckout(
            v3CacheRoot(repoDir, namespace),
            await removedUnrecordedSince(
              commitStore,
              unitNamespace.toString(),
              partition,
              versionDirs,
              sinceMs,
            ),
          );
        },
        // a serve-mode commit records when it ran and serve's clock then, so
        // one queued offline is judged by when it ran
        ...(serveClient !== undefined && serveState !== undefined
          ? {
            clockOffsetMs: () =>
              serveClockOf(serveClient.baseUrl)?.offsetMs ??
                serveOfflineAt(options.datastorePath)?.clockOffsetMs ??
                serveState.lastContact()?.clockOffsetMs,
          }
          : {}),
      };
      /** this behavior's own copies that are not under its id, by key */
      const copiesByName = async (
        partition: PartitionKey,
      ): Promise<readonly string[]> => {
        const { identity } = partition;
        if (identity.kind !== "model") return [];
        // the log's, as the read model learns of this process's commits only at
        // its next catch-up
        return (await commitStore.liveRecordKeys(
          unitNamespace.toString(),
          partition,
          "definitions-evaluated/",
        )).filter((key) => !key.endsWith(`/${identity.id}.yaml`));
      };
      /**
       * removes the evaluated copies an older swamp kept under this behavior's
       * names, on its own so a refusal never costs the run its data, and with no
       * outbox so one that fails is never sent later: the next run tries again
       */
      const removeCopiesByName = async (
        partition: PartitionKey,
        fence: ReturnType<typeof fenced>,
      ): Promise<void> => {
        const { identity } = partition;
        if (
          identity.kind !== "model" ||
          serveOfflineAt(options.datastorePath) !== undefined
        ) return;
        try {
          const keys = await copiesByName(partition);
          if (keys.length === 0) return;
          // files first: while a record stands the next run tries again, but a
          // file left with none would refuse every replay
          for (const key of keys) {
            const path = join(cacheRoot, ...key.split("/"));
            if ((await readPriorFile(path))?.id === identity.id) {
              await Deno.remove(path);
            }
          }
          const changes = new ModelChanges(
            ModelType.create(identity.type),
            identity.id,
          );
          await partitionLocksOf(sink).hold(
            [partitionLockKey(unitNamespace, partition)],
            async (held) => {
              const { outbox: _outbox, ...withoutOutbox } = sink;
              const unit = createCommitLogUnitOfWork(() => Promise.resolve(), {
                admits,
                sink: withoutOutbox,
                chunkStore,
                namespace: unitNamespace,
                writer,
                signal: lifetime.signal,
                held,
                ...fence,
              });
              await unit.stageOps(
                keys.map((key) =>
                  changes.removeEvaluatedDefinition(RecordKey.create(key))
                ),
              );
              await unit.commit();
            },
          );
        } catch (error) {
          logger
            .debug`An older copy of ${partition.toString()}'s evaluation was not removed; its next run tries again: ${error}`;
        }
      };
      // by root: in serve one engine flushes every run's own root
      const checkpointedAt = new WeakMap<UnitOfWork, number>();
      return {
        openUnit(): UnitOfWork {
          const parent = currentUnitOfWork();
          // a root opened during recovery would write into a checkout being
          // rewritten; it cannot wait, being synchronous, so it is refused. A
          // child joins an open root, so none runs then
          if (
            units.recovering !== undefined &&
            commitLogParentFor(markDirty, parent) === undefined
          ) {
            throw new DroppedWorkRecoveryRunningError();
          }
          return createCommitLogUnitOfWork(markDirty, {
            ...unitOptions,
            ...fenced(),
            parent,
          });
        },
        hasOpenUnit(): boolean {
          return commitLogParentFor(markDirty, currentUnitOfWork()) !==
            undefined;
        },
        async checkpointOpenUnit(
          checkpointOptions?: { readonly release?: string },
        ): Promise<OpenUnitCheckpoint> {
          const unit = commitLogParentFor(markDirty, currentUnitOfWork());
          if (unit === undefined) return "no-unit";
          try {
            if (!await checkpointFrom(unit, checkpointOptions)) {
              return "no-unit";
            }
            const root = commitLogRootFor(markDirty, unit);
            if (root !== undefined) checkpointedAt.set(root, Date.now());
            return "committed";
          } catch (error) {
            if (error instanceof PartitionsRefusedError) return "refused";
            throw error;
          }
        },
        acknowledgeOpenUnitRefusals(partitions) {
          const root = commitLogRootFor(markDirty, currentUnitOfWork()) as
            | CommitLogUnitOfWork
            | undefined;
          root?.acknowledgeRefusals(partitions);
        },
        commitsInSections: () => options.commitSection?.() !== undefined,
        openUnitSettlement(partitions, whenSettled, since) {
          const root = commitLogRootFor(markDirty, currentUnitOfWork()) as
            | CommitLogUnitOfWork
            | undefined;
          return root?.settlementOf(partitions, whenSettled, since) ??
            "no-unit";
        },
        whenRunCommits(runId, fn) {
          const unit = commitLogParentFor(markDirty, currentUnitOfWork()) as
            | CommitLogUnitOfWork
            | undefined;
          if (unit === undefined) fn();
          else unit.whenRunCommits(runId, fn);
        },
        openUnitRefusalCount() {
          const root = commitLogRootFor(markDirty, currentUnitOfWork()) as
            | CommitLogUnitOfWork
            | undefined;
          return root?.refusalCount() ?? 0;
        },
        openUnitKeptFor(partition) {
          const root = commitLogRootFor(markDirty, currentUnitOfWork()) as
            | CommitLogUnitOfWork
            | undefined;
          return root?.keptFor(partition) ?? false;
        },
        lastCheckpointAt: () => {
          const root = commitLogRootFor(markDirty, currentUnitOfWork());
          return root === undefined ? undefined : checkpointedAt.get(root);
        },
        forwardsToServe: serveSink !== undefined,
        heldByServe: () => engineOptions.heldByServe?.() === true,
        async appendToOpenUnit(changes, appendOptions) {
          const unit = commitLogParentFor(markDirty, currentUnitOfWork());
          if (unit === undefined) return "no-unit";
          if (
            sink.takesStepStarts?.() === false &&
            changes.some(isStepStartChange)
          ) {
            return "unsupported";
          }
          for (let attempt = 1;; attempt++) {
            try {
              return await appendNowFrom(unit, changes, appendOptions) ??
                "no-unit";
            } catch (error) {
              const refused = error instanceof ServeCommitRefusedError ||
                error instanceof PartitionsRefusedError ||
                (error instanceof CommitRejectedError &&
                  error.reason !== "seq-gap");
              if (
                !refused && isTransientAppendFailure(error) &&
                attempt < DIRECT_APPEND_ATTEMPTS
              ) {
                await new Promise((resolve) =>
                  setTimeout(resolve, DIRECT_APPEND_BACKOFF_MS * attempt)
                );
                continue;
              }
              if (
                refused && isNameRefusal(error) && serveCatchUp !== undefined
              ) {
                // the caller looks up what holds the name at serve
                try {
                  await catchUpFromServe(lifetime.signal, "write");
                  for (const name of namesInChanges(changes)) {
                    await definitionNames.catchUp(name, lifetime.signal);
                  }
                } catch (catchUpError) {
                  // the refusal is what the user needs to see
                  logger
                    .debug`Catching up after a refused create failed: ${catchUpError}`;
                }
              }
              throw new AppendUnrecordedError(error, refused);
            }
          }
        },
        admitsKey: admits,
        async storedVersion(partition, key) {
          // The commit store, not the read model, which applies this
          // process's own commits only at its next catch-up.
          const sha256 = await commitStore.recordSha256(
            unitNamespace.toString(),
            partition,
            RecordKey.create(key),
          );
          return sha256 === undefined ? "absent" : { sha256 };
        },
        liveVersions: (partition, dataName) =>
          commitStore.liveDataVersions(
            unitNamespace.toString(),
            partition,
            dataName,
          ),
        async staleConfigEdits(partition) {
          const ns = unitNamespace.toString();
          const stale = [];
          for (const { key, base } of readModel.configBases(ns, partition)) {
            if (base === "absent") continue;
            const head = await commitStore.recordSha256(
              ns,
              partition,
              RecordKey.create(key),
            );
            if (head === base.sha256) continue;
            const last = await recordLastChange(
              commitStore,
              ns,
              partition,
              key,
            );
            stale.push({
              key,
              ...(last.changedBy === undefined
                ? {}
                : { changedBy: last.changedBy }),
              ...(last.changedAt === undefined
                ? {}
                : { changedAt: last.changedAt }),
            });
          }
          return stale;
        },
        configLoaded(partition) {
          readModel.clearConfigBases(unitNamespace.toString(), partition);
        },
        reachedServe: () =>
          reachedServe && serveOfflineAt(options.datastorePath) === undefined,
        committedBeforeThrowing(error: unknown): boolean {
          return wasThrownAfterCommit(error);
        },
        async runRoot<T>(
          rootOptions: CommitLogRootRunOptions<T>,
          fn: (root: CommitLogRootView) => Promise<T>,
        ): Promise<T> {
          // recovery rewrites the checkout, so no root opens while it runs; the
          // root counts as open from the call, so no recovery starts while it
          // waits
          units.open++;
          try {
            await units.recovering?.catch(() => {});
          } finally {
            units.open--;
          }
          const evaluated = new Map<string, PartitionKey>();
          const noteEvaluated = (changes: readonly TypedChange[]) => {
            for (const change of changes) {
              if (!changesEvaluatedCopy(change)) continue;
              evaluated.set(change.partition.toString(), change.partition);
            }
          };
          let view: CommitLogRoot | undefined;
          const value = await runInCommitLogRoot<T>({ markDirty }, {
            ...unitOptions,
            ...fenced(),
            onGroupLanded: (_partition, changes) => noteEvaluated(changes),
            ...(rootOptions.disposition !== undefined
              ? { disposition: rootOptions.disposition }
              : {}),
            ...(rootOptions.reconcileRuns === true
              ? {
                onRefused: (error) => reconcileRefusedRuns(runRepo(), error),
              }
              : {}),
            ...(rootOptions.onEnded !== undefined
              ? { onEnded: rootOptions.onEnded }
              : {}),
            ...(rootOptions.releaseWithEnd !== undefined
              ? {
                // the removal below needs the lease, so then the run's own
                // release gives it back
                endRelease: async () => {
                  noteEvaluated(view?.stagedOps() ?? []);
                  for (const partition of evaluated.values()) {
                    if ((await copiesByName(partition)).length > 0) {
                      return undefined;
                    }
                  }
                  return rootOptions.releaseWithEnd!();
                },
              }
              : {}),
          }, (root) => {
            view = root;
            return fn(root);
          });
          for (const partition of evaluated.values()) {
            await removeCopiesByName(partition, fenced());
          }
          return value;
        },
      };
    },
    async collectChunks(signal, verify) {
      options.assertCopyCurrent?.();
      await options.assertCollectable?.();
      const sweeper = crypto.randomUUID();
      // a staged name past the longest a unit retries names no chunk still to land
      const stagedSince = clock().getTime() - OUTBOX_RETRY_BOUND_MS;
      await outbox.pruneStagedChunks(stagedSince);
      let lastBatch: SweepBatchStats | undefined;
      return await new ChunkCollector({
        // a chunk an outbox entry names is about to be committed, or was by a
        // writer that died before its check; a staged one, by a writer in
        // another process that has not prepared yet
        commitStore: {
          async referencedChunks(ns, hashes, releasedSince) {
            const names = await commitStore.referencedChunks(
              ns,
              hashes,
              releasedSince,
            );
            let rest = hashes.filter((hash) => !names.has(hash));
            for (const hash of await outbox.referencedChunks(ns, rest)) {
              names.add(hash);
            }
            rest = rest.filter((hash) => !names.has(hash));
            for (
              const hash of await outbox.stagedChunks(ns, rest, stagedSince)
            ) {
              names.add(hash);
            }
            return names;
          },
        },
        storage,
        ...(fsStorage !== undefined ? { tempFiles: fsStorage } : {}),
        sweep: {
          begin: () => outbox.beginSweep(sweeper, Date.now()),
          heartbeat: () => outbox.heartbeatSweep(sweeper, Date.now()),
          end: () => outbox.endSweep(sweeper),
          // writers in this process that may overlap a batch wait for it; a
          // local writer's batch runs in a lease section, which a writer in
          // another process waits for to prepare
          batch(run) {
            return withSpan(
              "swamp.datastore.v3.chunks.sweep_batch",
              {},
              async (span) => {
                const section = options.commitSection?.();
                const done = section === undefined ? run() : section(run);
                const settled = done.then(() => {}, () => {});
                datastoreProcessState().sweepBatches.set(outbox.path, settled);
                try {
                  return await done;
                } finally {
                  if (
                    datastoreProcessState().sweepBatches.get(outbox.path) ===
                      settled
                  ) {
                    datastoreProcessState().sweepBatches.delete(outbox.path);
                  }
                  if (lastBatch !== undefined) {
                    span.setAttributes({
                      "swamp.datastore.v3.chunks.storage_calls":
                        lastBatch.storageCalls,
                      "swamp.datastore.v3.chunks.deleted": lastBatch.deleted,
                      "swamp.datastore.v3.chunks.duration_ms":
                        lastBatch.durationMs,
                      "swamp.datastore.v3.chunks.carried": lastBatch.carried,
                    });
                    lastBatch = undefined;
                  }
                }
              },
            );
          },
          batchDone: (stats) => {
            lastBatch = stats;
          },
          // a writer in another process polls for the section: the pause
          // outlasts its longest backoff, so it takes the section first
          betweenBatches: () =>
            options.commitSection?.() === undefined
              ? Promise.resolve()
              : new Promise<void>((resolve) =>
                setTimeout(resolve, COMMIT_SECTION_LEASE_POLL.maxRetryMs + 25)
              ),
        },
        ...(options.assertCopyCurrent !== undefined
          ? { assertMayDelete: options.assertCopyCurrent }
          : {}),
        clock,
      }).collect(unitNamespace, {
        signal,
        ...(verify !== undefined && verify.bytes > 0
          ? {
            verifyBytes: verify.bytes,
            verifyFrom: verify.from ?? randomShardPrefix(),
          }
          : {}),
      });
    },
    foldBehindReadModel() {
      foldsBehindReadModel = true;
    },
    compactIfDue(signal) {
      return compact(signal, clock());
    },
    compactHistoryNow(signal, onBatch) {
      return compactRun(signal, clock(), undefined, onBatch);
    },
    async compactBefore(cutoff, signal) {
      const now = clock();
      const bound = compactionBound(DEFAULT_COMPACTION_POLICY, now, cutoff);
      const report = await compact(signal, now, cutoff);
      return {
        bound,
        compactedThrough: report?.point ??
          (await commitStore.history()).compactedThrough,
        report,
      };
    },
    describe() {
      return commitStore.history();
    },
    releaseReplicated,
    async close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      journal.close();
      try {
        await sink.retryOwedRemovals();
      } catch (error) {
        logger
          .warn`Discarding outbox entries of failed v3 commits failed again; the next writer may land them: ${error}`;
      }
      await readModel.close();
      await commitStore.close();
      await outbox.close();
      serveState?.close();
      serveClient?.close();
    },
  };
}

function changesEvaluatedCopy(change: TypedChange): boolean {
  const kinds = "put" in change
    ? [change.put.intent.kind]
    : intentKindsOfOps([change.op]);
  return kinds.some((kind) =>
    kind === "evaluated-definition.save" ||
    kind === "evaluated-definition.delete"
  );
}

/**
 * what a setup that stopped after writing the marker leaves; a missing or blank
 * marker is taken only under a stricter check, so no datastore with history
 * passes for a skeleton
 */
export async function isFreshV3Skeleton(
  datastorePath: string,
): Promise<boolean> {
  const allowed = new Set([
    DATASTORE_FORMAT_MARKER_FILE,
    COMMITS_DB_FILE,
    `${COMMITS_DB_FILE}-wal`,
    `${COMMITS_DB_FILE}-shm`,
    basename(commitsDbGatePath(COMMITS_DB_FILE)),
    "_blobs",
    // a writer's Litestream sidecar state, present only when replication is on
    replicationDirName(COMMITS_DB_FILE),
    litestreamStateDirName(COMMITS_DB_FILE),
    // the commit outbox, while it holds no entries
    COMMIT_OUTBOX_FILE,
    `${COMMIT_OUTBOX_FILE}-wal`,
    `${COMMIT_OUTBOX_FILE}-shm`,
  ]);
  const names = new Set<string>();
  for await (const entry of Deno.readDir(datastorePath)) {
    if (!allowed.has(entry.name)) return false;
    names.add(entry.name);
  }
  const marker = await v3MarkerState(datastorePath);
  if (marker === "other") return false;
  const lost = marker !== "v3";
  if (
    lost && (names.has(replicationDirName(COMMITS_DB_FILE)) ||
      names.has(litestreamStateDirName(COMMITS_DB_FILE)))
  ) {
    return false;
  }
  // Without a regular-file commits.db nothing tells a lost marker's
  // skeleton from another directory; checked before the outbox is opened,
  // which would create it.
  if (lost) {
    try {
      const info = await Deno.lstat(join(datastorePath, COMMITS_DB_FILE));
      if (!info.isFile) return false;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }
  try {
    for await (const _ of Deno.readDir(join(datastorePath, "_blobs"))) {
      return false;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const outbox = new SqliteCommitOutbox(
    join(datastorePath, COMMIT_OUTBOX_FILE),
  );
  try {
    if (await outbox.hasEntries()) return false;
  } catch (error) {
    logger
      .debug`The commit outbox of ${datastorePath} could not be read, so it is not a fresh skeleton: ${error}`;
    return false;
  } finally {
    await outbox.close();
  }
  try {
    await Deno.lstat(join(datastorePath, COMMITS_DB_FILE));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return true;
    throw error;
  }
  if (lost) {
    try {
      const facts = readCommitLogFacts(join(datastorePath, COMMITS_DB_FILE));
      return facts.schemaVersion <= COMMIT_STORE_SCHEMA_VERSION &&
        facts.compactionPoint === 0 &&
        (facts.partitionHeads === 0 || facts.unschemaed);
    } catch (error) {
      logger
        .debug`The commit log of ${datastorePath} could not be read, so it is not a fresh skeleton: ${error}`;
      return false;
    }
  }
  const store = SqliteCommitStore.open(join(datastorePath, COMMITS_DB_FILE));
  try {
    const history = await store.history();
    return history.storedCommits === 0 && history.compactedThrough === 0;
  } finally {
    await store.close();
  }
}

/**
 * opened read-only, so it never creates, migrates or locks the database and
 * runs beside a writer
 */
export function listV3Namespaces(
  datastorePath: string,
  repoDir: string,
): string[] {
  const path = v3CommitsDbPath(datastorePath, repoDir);
  try {
    Deno.statSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return withGatedDatabase(path, { readOnly: true }, queryNamespaces);
}

function queryNamespaces(db: DatabaseSync): string[] {
  // A reader can meet a writer's lock while the WAL index is rebuilt.
  db.exec("PRAGMA busy_timeout=5000");
  // A partition head is written with every commit and never deleted, so
  // it names each namespace that ever committed, compacted or not.
  const rows = db.prepare(
    "SELECT DISTINCT namespace FROM partition_heads WHERE namespace != '' " +
      "ORDER BY namespace",
  ).all() as { namespace: string }[];
  return rows.map((row) => row.namespace);
}

/**
 * the marker is durable before commits.db exists: each created directory's
 * parent is synced first, the marker write syncs the datastore directory, and
 * only then is commits.db created
 */
export async function initializeV3Datastore(
  datastorePath: string,
  writtenBy: string,
  options: {
    readonly syncDirectory?: (dir: string) => Promise<void>;
    readonly rename?: (from: string, to: string) => Promise<void>;
    /**
     * for a copy swamp creates by itself, which two commands may create at
     * once: a v3 marker found after markerSeen was absent is another creator's.
     * Never for datastore setup
     */
    readonly adoptConcurrentMarker?: {
      readonly markerSeen: "absent" | "blank" | "other";
    };
    readonly link?: (from: string, to: string) => Promise<void>;
  } = {},
): Promise<void> {
  const syncDir = options.syncDirectory ?? syncDirectory;
  const created = await absentDirectories(datastorePath);
  await Deno.mkdir(datastorePath, { recursive: true });
  for (const dir of created) await syncDir(dirname(dir));
  const resuming = await isFreshV3Skeleton(datastorePath);
  const marker = resuming ? await v3MarkerState(datastorePath) : "absent";
  const adoptable = resuming ||
    options.adoptConcurrentMarker?.markerSeen === "absent";
  if (marker === "v3") {
    // A marker an older swamp linked without syncing the directory.
    await syncDir(datastorePath);
  } else {
    // A setup resuming beside this one may remove the blank marker and
    // write the v3 one first, as a racing restore may.
    if (marker === "blank") {
      await removeBlankMarker(datastorePath, options.rename);
    }
    try {
      await writeDatastoreFormatMarker(datastorePath, {
        format: V3_DATASTORE_FORMAT,
        minReaderFormat: V3_DATASTORE_FORMAT,
        writtenBy,
      }, {
        syncDirectory: syncDir,
        ...(options.link !== undefined ? { link: options.link } : {}),
      });
    } catch (error) {
      // Only a resume, or a copy that adopts the winner's marker, lost a
      // race: a fresh setup still refuses a marker that appeared meanwhile.
      if (!adoptable || !(error instanceof UserError)) throw error;
      if (await v3MarkerState(datastorePath) !== "v3") {
        // Not yet whole, as an exclusive create shows it: a retry finds it.
        if (options.adoptConcurrentMarker !== undefined) {
          throw markErrorPaths(new V3CopySetupRacedError(datastorePath), [
            datastorePath,
          ]);
        }
        throw error;
      }
      // Durable before commits.db, whether or not the winner has synced.
      await syncDir(datastorePath);
    }
  }
  // while replicating, each checkout keeps its own copy, so the datastore holds
  // no commits.db
  if (v3ReplicaFor(datastorePath) === undefined) {
    const store = SqliteCommitStore.open(
      join(datastorePath, COMMITS_DB_FILE),
    );
    await store.close();
  }
  await Deno.mkdir(join(datastorePath, "_blobs"), { recursive: true });
}

/**
 * commits.db must be a regular file holding a v3 commit log at a schema this
 * swamp reads; it is opened read-write without changing its schema, so SQLite
 * recovers a write-ahead log a crash left
 */
export async function restoreV3FormatMarker(
  datastorePath: string,
  writtenBy: string,
  options: Parameters<typeof writeDatastoreFormatMarker>[2] & {
    readonly rename?: (from: string, to: string) => Promise<void>;
  } = {},
): Promise<string> {
  const commitsDb = join(datastorePath, COMMITS_DB_FILE);
  const markerPath = join(datastorePath, DATASTORE_FORMAT_MARKER_FILE);
  const refuse = (reason: string) =>
    markErrorPaths(
      new UserError(
        `The format marker of ${datastorePath} was not restored: ${reason}. ` +
          "Nothing was changed.",
      ),
      [datastorePath],
    );
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(commitsDb);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw refuse(`${commitsDb} does not exist`);
    }
    throw error;
  }
  if (!info.isFile) throw refuse(`${commitsDb} is not a regular file`);
  let facts: CommitLogFacts;
  try {
    facts = readCommitLogFacts(commitsDb);
  } catch (error) {
    throw refuse(
      `${commitsDb} could not be read as a v3 commit log (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
  if (facts.schemaVersion > COMMIT_STORE_SCHEMA_VERSION) {
    throw refuse(
      `${commitsDb} is at schema version ${facts.schemaVersion}, newer than ` +
        `this swamp's ${COMMIT_STORE_SCHEMA_VERSION}: upgrade swamp`,
    );
  }
  if (facts.schemaVersion < 1 || facts.partitionHeads === undefined) {
    throw refuse(`${commitsDb} is not a v3 commit log`);
  }
  const marker = await v3MarkerState(datastorePath);
  if (marker === "v3") return markerPath;
  if (marker === "other") {
    throw refuse(`${markerPath} is not a marker a crash left blank`);
  }
  if (marker === "blank") {
    await removeBlankMarker(datastorePath, options.rename);
  }
  try {
    await writeDatastoreFormatMarker(datastorePath, {
      format: V3_DATASTORE_FORMAT,
      minReaderFormat: V3_DATASTORE_FORMAT,
      writtenBy,
    }, options);
  } catch (error) {
    // Another restore won the race: it wrote what this one would have.
    if (
      error instanceof UserError &&
      await v3MarkerState(datastorePath) === "v3"
    ) {
      return markerPath;
    }
    throw error;
  }
  return markerPath;
}

/**
 * another setup or restore may have replaced the blank marker, so move it aside
 * and delete it only if still blank; anything else is put back for the marker
 * write to find
 */
async function removeBlankMarker(
  datastorePath: string,
  rename: (from: string, to: string) => Promise<void> = Deno.rename,
): Promise<void> {
  const path = join(datastorePath, DATASTORE_FORMAT_MARKER_FILE);
  const aside = join(datastorePath, `.${crypto.randomUUID()}.tmp`);
  try {
    await rename(path, aside);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const bytes = await Deno.readFile(aside);
  if (!isBlankDatastoreFormatMarker(bytes)) {
    // Another process's marker: put back without replacing one written
    // meanwhile, which then stands instead.
    try {
      await Deno.link(aside, path);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) {
        // A filesystem without hard links: an exclusive create.
        await Deno.writeFile(path, bytes, { createNew: true }).catch(
          (createError) => {
            if (!(createError instanceof Deno.errors.AlreadyExists)) {
              throw createError;
            }
          },
        );
      }
    }
  }
  await Deno.remove(aside);
}

export async function v3MarkerState(
  datastorePath: string,
): Promise<"v3" | "absent" | "blank" | "other"> {
  const path = join(datastorePath, DATASTORE_FORMAT_MARKER_FILE);
  let bytes: Uint8Array;
  try {
    const info = await Deno.lstat(path);
    if (!info.isFile || info.size > DATASTORE_FORMAT_MARKER_MAX_BYTES) {
      return "other";
    }
    bytes = await Deno.readFile(path);
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? "absent" : "other";
  }
  if (isBlankDatastoreFormatMarker(bytes)) return "blank";
  try {
    const marker = parseDatastoreFormatMarker(
      bytes,
      DATASTORE_FORMAT_MARKER_FILE,
    );
    return marker.format === V3_DATASTORE_FORMAT ? "v3" : "other";
  } catch {
    return "other";
  }
}

/**
 * whether anything was committed to a v3 datastore: a commit, a compaction or a
 * content chunk; read while holding its writer lock, so the answer stands
 */
export async function hasV3Commits(datastorePath: string): Promise<boolean> {
  try {
    for await (const _ of Deno.readDir(join(datastorePath, "_blobs"))) {
      return true;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const facts = readCommitLogFacts(join(datastorePath, COMMITS_DB_FILE));
  return (facts.partitionHeads ?? 0) > 0 || facts.compactionPoint > 0;
}

interface CommitLogFacts {
  readonly schemaVersion: number;
  readonly partitionHeads: number | undefined;
  readonly compactionPoint: number;
  /**
   * only what opening a new commits.db leaves before its schema transaction
   * commits; an unrelated SQLite file is neither
   */
  readonly unschemaed: boolean;
}

/**
 * opened read-write so SQLite recovers a write-ahead log a crash left, which a
 * read-only open refuses to do; its schema is never changed
 */
function readCommitLogFacts(path: string): CommitLogFacts {
  const connection = openGatedDatabase(path);
  const db = connection.db;
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const schemaVersion =
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
    const hasTable = (name: string) =>
      db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(name) !== undefined;
    const partitionHeads = hasTable("partition_heads")
      ? Number(
        (db.prepare("SELECT COUNT(*) AS n FROM partition_heads").get() as {
          n: number;
        }).n,
      )
      : undefined;
    const compactionPoint = hasTable("compaction")
      ? Number(
        (db.prepare("SELECT point FROM compaction WHERE id = 1").get() as
          | { point: number }
          | undefined)?.point ?? 0,
      )
      : 0;
    const get = (pragma: string) =>
      Object.values(db.prepare(pragma).get() as Record<string, unknown>)[0];
    const unschemaed = schemaVersion === 0 &&
      Number(get("SELECT COUNT(*) FROM sqlite_master")) === 0 &&
      (Number(get("PRAGMA page_count")) === 0 ||
        get("PRAGMA journal_mode") === "wal");
    return { schemaVersion, partitionHeads, compactionPoint, unschemaed };
  } finally {
    connection.close();
  }
}

async function absentDirectories(dir: string): Promise<string[]> {
  const missing: string[] = [];
  for (let current = resolve(dir);; current = dirname(current)) {
    try {
      await Deno.lstat(current);
      return missing;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    missing.push(current);
    if (dirname(current) === current) return missing;
  }
}

/**
 * a catch-up the storage cut off changed nothing past what it applied, and the
 * next one finishes it
 */
export async function unreachableAsCatchUpError<T>(
  catchUp: () => Promise<T>,
): Promise<T> {
  try {
    return await catchUp();
  } catch (error) {
    if (
      error instanceof ReadModelApplyRefusedError ||
      (error instanceof ReadModelApplyError &&
        !(error instanceof CheckoutCopyAtRiskError) &&
        isNetworkFailure(error))
    ) {
      throw new ReadModelCatchUpUnreachableError(error);
    }
    throw error;
  }
}

/** the bound other v3 commits retry within; no knob of its own */
const DIRECT_APPEND_ATTEMPTS = 3;
const DIRECT_APPEND_BACKOFF_MS = 250;

/**
 * a commit that may have landed is retried too: it lands the same bytes again;
 * serve unreachable is not retried, as the run stops at that commit
 */
export function isTransientAppendFailure(error: unknown): boolean {
  if (fromUnreachableServe(error)) return false;
  // serve holds it and could not confirm it, even when re-sent: a retry would
  // append it again under a new txnId
  if (
    error instanceof MayLandLaterError &&
    causedBy(error, ServeCommitMayLandError)
  ) {
    return false;
  }
  if (isNetworkFailure(error) || error instanceof MayLandLaterError) {
    return true;
  }
  if (error instanceof CommitRejectedError) return error.reason === "seq-gap";
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === V3_SERVE_UNREACHABLE_CODE ||
    code === V3_STORAGE_UNREACHABLE_CODE;
}

function causedBy(
  error: Error,
  type: abstract new (...args: never[]) => Error,
): boolean {
  let current: unknown = error.cause;
  for (let depth = 0; depth < 8; depth++) {
    if (current instanceof type) return true;
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
}

function fromUnreachableServe(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (
      (current as { code?: unknown } | undefined)?.code ===
        V3_SERVE_UNREACHABLE_CODE
    ) {
      return true;
    }
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
}

function isStepStartChange(change: TypedChange): boolean {
  const intent = "put" in change
    ? change.put.intent
    : "intent" in change.op
    ? change.op.intent
    : undefined;
  return intent?.kind === "run-start.save" ||
    intent?.kind === "run-start.delete";
}
