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
 * one handle per checkout and datastore per process, caught up when a context
 * opens and closed by closeV3Datastores at teardown; a writing context joins
 * the process's hold on the writer lock
 */

import { refusedCreateRecovery } from "./refused_create_recovery.ts";
import { ensureV3BaseFilesOwnerIndex } from "./base_files_owner_index.ts";
import { clearServeUnreachableLatches } from "./serve_datastore_client.ts";
import { bindRenewalUnanswered } from "./explicit_model_leases.ts";
import { dirname, join, resolve } from "@std/path";
import {
  type DatastoreConfig,
  explicitLockTimeoutMs,
  type FilesystemDatastoreConfig,
  isCustomDatastoreConfig,
  resolveLockTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import {
  assertV3BucketHost,
  bindV3BucketDatastore,
  boundV3BucketLocation,
  v3BucketBindingAt,
  v3BucketNamespacedStore,
  v3ControlPlaneAt,
  type V3DatastoreLocation,
  v3NamespacedStore,
  v3ReplicatesAt,
} from "./v3_datastore_binding.ts";
import type { WritableDatastoreControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { resolveCustomProvider } from "../persistence/datastore_global_lock.ts";
import {
  type CatchUpOptions,
  datastoreKeyFilter,
  type LandFinishedWritesOptions,
  openV3Datastore,
  type V3CommitOutcome,
  v3CommitsDbPath,
  type V3Datastore,
  v3OutboxPath,
} from "./v3_datastore.ts";
import {
  compactionBound,
  DEFAULT_COMPACTION_POLICY,
  type HistoryCompactionOutcome,
} from "../../domain/datastore_v3/compaction_policy.ts";
import type { CompactionProgress } from "../../domain/datastore_v3/commit_store.ts";
import type { ChunkCollectionReport } from "../../domain/datastore_v3/chunk_collector.ts";
import {
  acquireV3WriterLock,
  advanceV3WriterLease,
  assertV3WriterCurrent,
  COMMIT_SECTION_LEASE_POLL,
  holdsCurrentV3WriterLease,
  holdsV3WriterLock,
  onV3HoldRetaken,
  onV3LeaseTaken,
  refuseLiveV3LegacyWriter,
  setV3WriterBusyServeAddress,
  tryAcquireV3WriterLock,
  V3WriterBusyError,
  v3WriterFence,
  type V3WriterLeaseHolder,
  v3WriterLeaseHolder,
  type V3WriterLockRelease,
} from "./v3_writer_lock.ts";
import {
  peekDatastoreOwner,
  peekHighWaterCursor,
  readDatastoreOwnerStrict,
} from "./sqlite_commit_store.ts";
import { prewarmForBacklog } from "./recovery_prewarm.ts";
import { minOf } from "../../domain/array_extrema.ts";
import { readModelStateDir, v3CatalogPath } from "./record_path_guard.ts";
import {
  type DroppedCommitsRepair,
  type DroppedPartition,
  READ_MODEL_STATE_FILE,
  type ReadModelSettlingCause,
} from "./sqlite_read_model.ts";
import { countPendingOutboxEntries } from "./sqlite_commit_outbox.ts";
import {
  judgeRecordedProcess,
  type LocalProcess,
  parseProcessIdentity,
  type ProcessIdentity,
} from "../../domain/datastore_v3/process_liveness.ts";
import { hostnameOf, localProcess } from "./process_identity.ts";
import {
  acquireV3Replication,
  MAX_SYNC_DEADLINE_MS,
  type ReplicationHandle,
  setV3ClosingDeadline,
  v3ClosingDeadline,
  v3RequestSyncDeadlineMs,
  v3SyncDeadlineMs,
} from "./litestream/v3_replication.ts";
import {
  assertV3ChunksCollectable,
  clearV3LineageSnapshots,
  collectV3Lineages,
  makeV3CopyCurrent,
  migrateV3CopySchema,
  prepareV3WriterLineage,
  pruneV3Heads,
  publishV3Head,
  recordV3LeaseFence,
  type V3Copy,
  type V3CopyRefresh,
  V3LineageOutrankedError,
  v3ReplicaCheckOf,
} from "./litestream/v3_copy.ts";
import { V3RestoreError } from "./litestream/litestream_restorer.ts";
import { BrokenLineageMoveGuard } from "../../domain/datastore_v3/broken_lineage_move.ts";
import { isLineageBroken } from "../../domain/datastore_v3/replica_verification.ts";
import { atomicWriteTextFile } from "../persistence/atomic_write.ts";
import { catalogNamesOfCommit } from "../../domain/datastore_v3/name_history_replay.ts";
import { OpenWorkElsewhereError } from "../../domain/datastore/datastore_sync_service.ts";
import {
  PartitionKey,
  partitionOf,
} from "../../domain/datastore_v3/partition_key.ts";
import { setRefusedDefinitions } from "../persistence/refused_definitions.ts";
import { isUuid } from "../../domain/models/model_lookup.ts";
import type { DirtyNamePin } from "./v3_catalog.ts";
import {
  announceRecovery,
  checkoutPeers,
  holdsOwnWriterMarker,
  markerPathOfRecoveryError,
  otherLiveWriters,
  recoverInterruptedWriter,
  recoverOwnPredecessor,
  removeOwnWriterMarker,
  writerMarkerPath,
  writeWriterMarker,
} from "./interrupted_writer_recovery.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  DatastoreClaimedError,
  type DatastoreOwner,
  normalizeOwnerAddress,
} from "../../domain/datastore_v3/datastore_owner.ts";
import {
  type ServeLeader,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";
import {
  isReservedNamespaceName,
  reservedV3NamespaceMessage,
  restoreNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import { assertV3CacheSubdirsContained } from "./cache_root_containment.ts";
import { recoverCommitOutbox } from "./commit_outbox_recovery.ts";
import { alignCheckoutView, checkoutViewOf } from "./checkout_view.ts";
import {
  V3StorageUnreachableError,
  WriterFencedError,
} from "../../domain/datastore_v3/writer_lease.ts";
import { isNetworkFailure } from "./network_failure.ts";
import {
  ReadModelCatchUpUnreachableError,
  RECOVERY_FAILED_CODE,
  refusedByServe,
} from "../../domain/datastore_v3/read_model.ts";
import { removeStaleOutputSummaries } from "../persistence/output_summary_index.ts";
import { removeStaleRunIndexes } from "../persistence/workflow_run_index.ts";
import { storageNamespaceOf } from "../../domain/datastore_v3/chunk_store.ts";
import {
  HeadPublishRateLimitedError,
  V3ChunkCollectionDeferredError,
  V3ReplicationError,
  V3ReplicationUnavailableError,
} from "../../domain/datastore_v3/litestream_replication.ts";
import { ReplicationGroupCommit } from "../../domain/datastore_v3/replication_group_commit.ts";
import { HeadPublishPacer } from "../../domain/datastore_v3/head_publish_pacer.ts";
import {
  type DistributedLock,
  LockTimeoutError,
} from "../../domain/datastore/distributed_lock.ts";
import { FileLock } from "../persistence/file_lock.ts";
import { closeServeLockClients, createServeLock } from "./serve_lock.ts";
import {
  heldServeLeaseOf,
  leaseLockKeyOfPartition,
} from "./serve_lease_registry.ts";
import type {
  CatchUpRequest,
  DeliveredCatchUp,
} from "./serve_datastore_client.ts";
import { abortableSleep } from "../http/rate_limit.ts";
import {
  type BucketWriteRefusal,
  bucketWriteRefusal,
  withBucketWriteScope,
} from "./bucket_write_retry.ts";
import type { RepositoryFactoryConfig } from "../persistence/repository_factory.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { commandStopSignal } from "../process/shutdown_handlers.ts";
import {
  activeSpanAttributeSetter,
  getTracer,
  withSpan,
} from "../tracing/tracer.ts";
import { unreadableContentLookup } from "./unreadable_content_lookup.ts";
import {
  drainAllOwed,
  hydrateOwedPartitions,
  type LazyHydration,
  lazyHydrationOf,
  type OwedDrainReport,
  v3OwedFileHook,
} from "./lazy_hydration.ts";
import { assertV3CheckoutJoinable } from "./v3_checkout_join.ts";
import { v3ForeignContentFetcher } from "./v3_foreign_content.ts";
import { isChunkQuarantine } from "../../domain/datastore/datastore_storage.ts";
import { serveUpstreamAt } from "./serve_upstream_registry.ts";
import { ServeUnreachableError } from "./serve_upstream_errors.ts";
import { LockCatchUpBehindError } from "./serve_catch_up.ts";
import { closeSharedServeHttp } from "./serve_shared_http.ts";
import {
  FOLLOW_COMPACTION_BUDGET_MS,
  followEachWithin,
} from "./serve_compaction_follow.ts";
import {
  anyServeOffline,
  reportQueuedOffline,
  resetServeOffline,
  serveOfflineAt,
} from "./serve_offline.ts";
import { type ServeFeedWatch, watchServeFeed } from "./serve_feed_client.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";

import { bridgesV3Replica } from "../../domain/datastore/v3_hosting.ts";
import { ensureReplicaIdentity } from "./litestream/replica_bridge.ts";
import { retryingControlPlane } from "./bucket_write_retry.ts";
import { datastoreWriterLeaseStore } from "./datastore_writer_lease_store.ts";

const logger = getSwampLogger(["datastore", "v3"]);

export { setV3WriterBusyServeAddress, v3ReplicatesAt };

export type V3DatastoreConfig = V3DatastoreLocation | FilesystemDatastoreConfig;

/** call only for a config the format guard opened as v3 */
export async function v3DatastoreConfigOf(
  repoDir: string,
  config: DatastoreConfig,
): Promise<V3DatastoreConfig> {
  if (!isCustomDatastoreConfig(config)) return config;
  const bound = boundV3BucketLocation(config);
  if (bound !== undefined) return bound;
  const provider = await resolveCustomProvider(config);
  // refused before anything is read or written in the user's datastore
  assertV3BucketHost(provider, config.type);
  // the identity is read before the synchronous bind, which keys the copy by it
  const bridgeIdentity = bridgesV3Replica(provider)
    ? await ensureReplicaIdentity(
      retryingControlPlane(datastoreWriterLeaseStore(provider, config.type)),
    )
    : undefined;
  return bindV3BucketDatastore(repoDir, config, provider, {
    ...(bridgeIdentity !== undefined ? { bridgeIdentity } : {}),
  });
}

export function v3BucketNamespacedStoreAt(
  location: V3DatastoreConfig,
): WritableDatastoreControlPlaneStore | undefined {
  const binding = v3BucketBindingAt(location.path);
  return binding === undefined
    ? undefined
    : v3BucketNamespacedStore(binding, location.namespace);
}

export function v3ServeControlPlaneAt(
  location: V3DatastoreConfig,
): WritableDatastoreControlPlaneStore {
  return v3NamespacedStore(v3ControlPlaneAt(location.path), location.namespace);
}

/** a hint for messages only: read without the lease, and none when unreadable */
export function peekV3DatastoreOwner(
  repoDir: string,
  config: V3DatastoreConfig,
): DatastoreOwner | undefined {
  return peekDatastoreOwner(v3CommitsDbPath(config.path, repoDir));
}

/**
 * the claim a direct checkout's control-plane write would meet. Control-plane
 * writes take no lease, so this read is the only check: it fails closed, and a
 * claim that lands between it and the write is not seen
 */
export async function v3DirectWriteRefusal(
  repoDir: string,
  config: V3DatastoreConfig,
  wayOut?: (ownerAddress: string) => string,
): Promise<DatastoreClaimedError | undefined> {
  const path = v3CommitsDbPath(config.path, repoDir);
  try {
    // claims are written under the lease, so none lands while this process holds a current one
    await ensureV3CopyCurrent(repoDir, config, "read", {
      recheck: !holdsCurrentV3WriterLease(config.path),
    });
  } catch (error) {
    // a refusal already says nothing changed and carries its own code
    if (error instanceof UserError) throw error;
    throw markErrorPaths(
      new UserError(
        `Could not bring this checkout's copy of the v3 datastore at ${config.path} up to date to read whether it is claimed: ${
          errorMessage(error).replace(/\.+$/, "")
        }. Nothing was changed; run the command again.`,
      ),
      [config.path],
    );
  }
  let owner: DatastoreOwner | undefined;
  try {
    owner = readDatastoreOwnerStrict(path);
  } catch (error) {
    throw markErrorPaths(
      new UserError(
        `Could not read whether this v3 datastore is claimed from ${path}: ${
          errorMessage(error).replace(/\.+$/, "")
        }. Nothing was changed; run the command again, and if it fails the same way, check that file.`,
      ),
      [path],
    );
  }
  const refusal = claimRefusal(owner, ownerCheckOf(config, undefined));
  if (refusal === undefined || wayOut === undefined) return refusal;
  return new DatastoreClaimedError(
    refusal.owner,
    refusal.detail,
    wayOut(refusal.owner.address),
  );
}

/** a non-owner's writes meet the claim; reads never do */
export function v3DirectControlPlaneAt(
  repoDir: string,
  config: V3DatastoreConfig,
  wayOut?: (ownerAddress: string) => string,
): WritableDatastoreControlPlaneStore {
  const store = v3ServeControlPlaneAt(config);
  // every write checks, so a long-lived process such as the dashboard sees a later claim
  const allowed = async () => {
    const refusal = await v3DirectWriteRefusal(repoDir, config, wayOut);
    if (refusal !== undefined) throw refusal;
  };
  return {
    get: (key, options) => store.get(key, options),
    list: (prefix) => store.list(prefix),
    put: async (key, data) => {
      await allowed();
      await store.put(key, data);
    },
    putIfAbsent: async (key, data) => {
      await allowed();
      return await store.putIfAbsent(key, data);
    },
    delete: async (key) => {
      await allowed();
      await store.delete(key);
    },
  };
}

/** this process runtime's handles, holds and serve registrations */
interface RepoContextState {
  readonly opened: Map<string, V3Datastore>;
  /** the opened handles that owe their checkout model data files, by key */
  readonly lazyCheckouts: Map<string, LazyCheckoutEntry>;
  /**
   * checkouts this process writes locally on a filesystem datastore: the lease
   * is taken only around each commit
   */
  readonly sectionedWriters: Map<string, SectionedWriter>;
  /** tests of the whole-command hold a bucket writer still takes */
  wholeCommandHoldForTesting: boolean;
  /** synced once each at teardown, then released; empty unless replication is on */
  readonly replications: Map<string, ReplicationHandle[]>;
  /**
   * Datastores whose sidecar serve released and could not get back: their
   * commits since then are unconfirmed, so the closing sync must not pass
   * silently.
   */
  readonly owedReplications: Set<string>;
  /**
   * a closing sync that fails after the command's own commits were confirmed
   * covers only later commits (the retention pass's), which never fail the
   * command
   */
  commandConfirmed: boolean;
  /** whether the command committed anything is whether a mark moved */
  readonly commandStartMarks: Map<
    string,
    { readonly path: string; readonly mark: number }
  >;
  lineageListening: boolean;
  /** while replicating, a handle opens only on one of these */
  readonly currentCopies: Set<string>;
  /** restored copies, so their writers restart a lineage */
  readonly restoredCopies: Set<string>;
  /**
   * copies a reader's restore moved the read model of without the lease, so
   * only replayed: the next write-mode refresh repairs the partitions the
   * dropped commits wrote under the lease, or rebuilds whole when undefined
   */
  readonly repairOwed: Map<string, readonly DroppedPartition[] | undefined>;
  /**
   * following copies read as they were though they needed a restore: no
   * leader's feed is followed from them
   */
  readonly unrestoredFollowerCopies: Set<string>;
  readonly trailingFollowerCopies: Set<string>;
  /**
   * kept across teardowns, so a later lease in the process still finds its copy's
   * lineage
   */
  readonly copiesByDatastore: Map<
    string,
    (V3Copy & { readonly key: string })[]
  >;
  readonly releases: (() => Promise<void>)[];
  /** the first hold's recovery and marker write, which later holds wait for */
  readonly markedCheckouts: Map<string, Promise<void>>;
  /** Teardown keeps the writer markers: work may still be uncommitted. */
  keepMarkers: boolean;
  /**
   * dropped work was not recovered, so the next command recovers it; the close
   * resets this
   */
  readonly keptMarkers: Set<string>;
  /**
   * set once the sidecar is written; a hold at the same fence for the same
   * checkout does not write it again
   */
  readonly recordedCheckouts: Map<
    string,
    { readonly repoDir: string; readonly fence: number }
  >;
  retakeListening: boolean;
  /**
   * a retake or move of the lease changes the fence and the next commit checks
   * again, so a claim written while serve's lease had lapsed stops serve writing
   */
  readonly serveHolds: Map<
    string,
    { readonly address: string | undefined; verifiedFence?: number }
  >;
  /**
   * while serve does not hold the current writer lease it follows, and each
   * commit is refused with the leader this names
   */
  readonly serveTeams: Map<string, () => ServeLeader | undefined>;
  /**
   * copies a serve follower opened, by handle key: no sidecar of this process
   * replicates them until acquireV3Replication starts one
   */
  readonly serveFollowerCopies: Set<string>;
  /**
   * handles whose writer hold left serve's catch-up to the command's lock; their
   * feed watch waits for it, so it neither adds requests nor applies commits
   * alongside the lock's page
   */
  readonly deferredCatchUps: Map<V3Datastore, PromiseWithResolvers<void>>;
  /** a writer recovers once per fence it takes */
  readonly outboxRecoveredAt: Map<string, number>;
  readonly publishing: Map<string, Promise<unknown>>;
  // a lineage head is one bucket object per lineage and writer fence
  readonly headPacers: Map<
    string,
    { readonly head: string; readonly pacer: HeadPublishPacer }
  >;
  /** the collections still running; each logs its own failure */
  readonly lineageCollections: Set<Promise<void>>;
  /** when this process last took each datastore's writer lease, for its first image */
  readonly leaseTakenAt: Map<string, number>;
  readonly groupCommits: Map<string, ReplicationGroupCommit>;
  /**
   * not reset when serve's lineage restarts: a restarted lineage's first head is
   * published by the retake's first sync or the next commit, and until then the
   * previous lineage holds the same commits
   */
  readonly publishedMarks: Map<string, number>;
  readonly publishListeners: Map<string, Set<() => void>>;
  readonly deferredCollections: Set<string>;
  /** stopped all at once by closeV3Datastores */
  readonly feedWatches: ServeFeedWatch[];
  readonly commitOutcomeListeners: Set<V3CommitOutcomeListener>;
  /** a follower's copy work in flight, by handle key */
  readonly follows: Map<string, V3FollowInFlight>;
  followWorkForTesting: ((signal: AbortSignal) => Promise<void>) | undefined;
  copyRefreshForTesting: typeof makeV3CopyCurrent | undefined;
  teardownTiming: {
    probeGraceMs: number;
    releaseBoundMs: number;
    closingCompactionBudgetMs?: number;
  };
}

const repoState = processRuntimeSlot<RepoContextState>(() => ({
  opened: new Map(),
  lazyCheckouts: new Map(),
  sectionedWriters: new Map(),
  wholeCommandHoldForTesting: false,
  replications: new Map(),
  owedReplications: new Set(),
  commandConfirmed: false,
  commandStartMarks: new Map(),
  lineageListening: false,
  currentCopies: new Set(),
  restoredCopies: new Set(),
  repairOwed: new Map(),
  unrestoredFollowerCopies: new Set(),
  trailingFollowerCopies: new Set(),
  copiesByDatastore: new Map(),
  releases: [],
  markedCheckouts: new Map(),
  keepMarkers: false,
  keptMarkers: new Set(),
  recordedCheckouts: new Map(),
  retakeListening: false,
  serveHolds: new Map(),
  serveTeams: new Map(),
  serveFollowerCopies: new Set(),
  deferredCatchUps: new Map(),
  outboxRecoveredAt: new Map(),
  publishing: new Map(),
  headPacers: new Map(),
  lineageCollections: new Set(),
  leaseTakenAt: new Map(),
  groupCommits: new Map(),
  publishedMarks: new Map(),
  publishListeners: new Map(),
  deferredCollections: new Set(),
  feedWatches: [],
  commitOutcomeListeners: new Set(),
  follows: new Map(),
  followWorkForTesting: undefined,
  copyRefreshForTesting: undefined,
  teardownTiming: {
    probeGraceMs: STORAGE_PROBE_GRACE_MS,
    releaseBoundMs: UNREACHABLE_RELEASE_BOUND_MS,
  },
}));

interface LazyCheckoutEntry {
  /** resolved, as the locks and teardown name the datastore */
  readonly path: string;
  readonly namespace: string;
  readonly lazy: LazyHydration;
  readonly runPartitionsOf: (runId: string) => readonly string[];
}

/** a follow aborted at close honours it before its install; past this it is left */
const FOLLOW_CLOSE_WAIT_MS = 5_000;

interface V3FollowInFlight {
  readonly done: Promise<void>;
  readonly abort: AbortController;
  readonly startedAt: number;
}

/** serve's own store, once per store and off this thread; see base_files_owner_index.ts */
export function ensureV3BaseFilesOwnerIndexAt(
  repoDir: string,
  config: V3DatastoreConfig,
): Promise<boolean> {
  return ensureV3BaseFilesOwnerIndex(
    v3DatastoreFor(repoDir, config).commitStore,
    v3CommitsDbPath(config.path, repoDir),
  );
}

/** the directory this checkout's copy of the datastore, and its sidecar's files, live in */
export function v3CopyDirAt(
  repoDir: string,
  config: V3DatastoreConfig,
): string {
  return dirname(v3CommitsDbPath(config.path, repoDir));
}

export function setV3FollowWorkForTesting(
  work: ((signal: AbortSignal) => Promise<void>) | undefined,
): void {
  repoState().followWorkForTesting = work;
}

/** stands in for the restore a refresh runs; disposing puts the real one back */
export function setV3CopyRefreshForTesting(
  refresh: typeof makeV3CopyCurrent,
): Disposable {
  repoState().copyRefreshForTesting = refresh;
  return {
    [Symbol.dispose]: () => {
      repoState().copyRefreshForTesting = undefined;
    },
  };
}

export type V3CommitOutcomeListener = (
  datastorePath: string,
  outcome: V3CommitOutcome,
) => void;

function tellCommitOutcome(datastore: string, outcome: V3CommitOutcome): void {
  for (const listener of repoState().commitOutcomeListeners) {
    try {
      listener(datastore, outcome);
    } catch {
      // A listener's failure is its own.
    }
  }
}

/** serve's leader judges from these whether it can still commit */
export function onV3CommitOutcome(
  listener: V3CommitOutcomeListener,
): () => void {
  const listeners = repoState().commitOutcomeListeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type V3CommandCommits =
  | { readonly committed: true }
  | { readonly committed: false; readonly datastorePath: string };

/**
 * a replication error says changes are saved locally, true only if something
 * committed; a process with no replicated writer or open datastore counts as
 * committed. Read before closeV3Datastores
 */
export function v3CommandCommits(): V3CommandCommits {
  if (repoState().commandStartMarks.size === 0) return { committed: true };
  const handles = [...repoState().opened.values()];
  for (const [datastore, { mark }] of repoState().commandStartMarks) {
    const handle = handles.find((h) => resolve(h.datastorePath) === datastore);
    if (handle === undefined) return { committed: true };
    if (handle.commitStore.highWaterMark().cursor > mark) {
      return { committed: true };
    }
  }
  const [{ path }] = repoState().commandStartMarks.values();
  return { committed: false, datastorePath: path };
}

/**
 * a replication error says changes are saved locally only for a command that
 * committed something; one that committed nothing changed nothing
 */
export function reportedV3Failure(
  error: unknown,
  commits: V3CommandCommits,
  options: { readonly closing?: boolean } = {},
): unknown {
  if (!(error instanceof V3ReplicationError) || commits.committed) {
    return error;
  }
  const cause = error.cause ?? error;
  if (!isNetworkFailure(error)) {
    return new V3ReplicationUnavailableError(error.detail, { cause });
  }
  return options.closing === true
    ? new V3StorageUnreachableError(
      commits.datastorePath,
      cause,
      "while confirming its replica as the command ended",
    )
    : new V3StorageUnreachableError(commits.datastorePath, cause);
}

const caughtUpWriters = new WeakSet<V3Datastore>();
/**
 * a direct writer is refused, datastore claim and release change the claim, and
 * serve writes as the owner only when its address is the owner's
 */
export type V3OwnerCheck =
  | { readonly as: "writer" }
  | { readonly as: "claimer" }
  | { readonly as: "serve"; readonly address: string | undefined };

export function enableV3ServeTeamMode(
  datastorePath: string,
  leader: () => ServeLeader | undefined,
): () => void {
  const key = resolve(datastorePath);
  repoState().serveTeams.set(key, leader);
  return () => {
    if (repoState().serveTeams.get(key) === leader) {
      repoState().serveTeams.delete(key);
    }
  };
}

/**
 * backstop for a write no request gate forwarded to the leader; a node whose
 * lease was taken over is refused as fenced by the writer's own check
 */
export function refuseV3FollowerWrite(datastorePath: string): void {
  const leader = repoState().serveTeams.get(resolve(datastorePath));
  // a process that held the lease is the writer's check: a lost one is refused
  // as fenced, which says the request may already have done work, never that
  // nothing was changed
  if (leader === undefined || holdsV3WriterLock(datastorePath)) return;
  throw new ServeNotLeaderError(leader());
}

/**
 * restored from the published lineage when behind, then its read model caught
 * up; does nothing while this process leads
 */
export async function refreshV3FollowerCopy(
  repoDir: string,
  config: V3DatastoreConfig,
  signal?: AbortSignal,
): Promise<void> {
  if (holdsCurrentV3WriterLease(config.path)) return;
  const key = handleKey(repoDir, config);
  if (v3ReplicatesAt(config.path)) {
    repoState().currentCopies.delete(key);
    // A retake by a lost hold's renewal meanwhile makes the copy the
    // writer's: the refresh then leaves it to the retake's own restore.
    const refresh = await ensureV3CopyCurrent(repoDir, config, "read", {
      stillCurrent: () => !holdsCurrentV3WriterLease(config.path),
      following: true,
      ...(signal !== undefined ? { signal } : {}),
    });
    // the tick then follows no feed until a restore runs
    if (refresh.followRestoreSkipped !== undefined) {
      throw new V3RestoreError(
        `this node's copy must be restored from the lineage before it follows the leader, and the restore did not run: ${refresh.followRestoreSkipped}`,
      );
    }
  }
  signal?.throwIfAborted();
  await repoState().opened.get(key)?.catchUp();
}

/** the copy's datastore when this process has it open */
export function openV3DatastoreAt(
  repoDir: string,
  config: V3DatastoreConfig,
): V3Datastore | undefined {
  return repoState().opened.get(handleKey(repoDir, config));
}

export interface V3ReadModelStanding {
  readonly settling: boolean;
  readonly cause: ReadModelSettlingCause | "copy-not-current" | undefined;
  /** a reopened handle restarts its count, so the pair is compared */
  readonly handle: object | undefined;
  readonly resets: number;
}

// never opens a handle: a checkout with none open is settling only while its
// copy is not current
export function v3ReadModelStanding(
  repoDir: string,
  config: V3DatastoreConfig,
): V3ReadModelStanding {
  const key = handleKey(repoDir, config);
  const handle = repoState().opened.get(key);
  if (handle === undefined) {
    const current = repoState().currentCopies.has(key);
    return {
      settling: !current,
      cause: current ? undefined : "copy-not-current",
      handle: undefined,
      resets: 0,
    };
  }
  const cause = handle.readModel.settlingCause();
  return {
    settling: cause !== undefined,
    cause,
    handle,
    resets: handle.readModel.resetCount(),
  };
}

/** a following boot or refresh skipped a restore it needed; a restore clears it */
export function v3FollowerCopyUnrestored(
  repoDir: string,
  config: V3DatastoreConfig,
): boolean {
  return repoState().unrestoredFollowerCopies.has(handleKey(repoDir, config));
}

/** a following boot restored nothing and left the gap to the leader's feed */
export function v3FollowerCopyTrails(
  repoDir: string,
  config: V3DatastoreConfig,
): boolean {
  return repoState().trailingFollowerCopies.has(handleKey(repoDir, config));
}

/**
 * serve calls it when its shutdown drain leaves runs that may still be writing,
 * so the next command recovers the checkout
 */
export function keepV3WriterMarkers(): void {
  repoState().keepMarkers = true;
}

function handleKey(repoDir: string, config: V3DatastoreConfig): string {
  return [resolve(repoDir), resolve(config.path), config.namespace ?? ""]
    .join("\0");
}

export function v3DatastoreFor(
  repoDir: string,
  config: V3DatastoreConfig,
): V3Datastore {
  if (!repoState().lineageListening) {
    // a fence taken outside a writer's hold (read-only recovery, serve's
    // retake) continues the copy's lineage when it may; a writer prepares its
    // own once its copy is current
    repoState().lineageListening = true;
    onV3LeaseTaken(async (path, fence, predecessorClean) => {
      // Safe before the copy is current: a lineage continues only while
      // no other writer started one since.
      for (
        const copy of repoState().copiesByDatastore.get(resolve(path)) ?? []
      ) {
        await recordV3LeaseFence(copy, fence);
      }
      // serve's retake of a lost hold, and a commit section taking over from a
      // holder that left entries, recovers what that holder left; a first hold
      // recovers in recoverAndMark, and a read-only hold recovers its own
      if (
        v3ReplicatesAt(path) || !holdsV3WriterLock(path) ||
        predecessorClean === true
      ) return;
      for (const [key, handle] of repoState().opened) {
        if (
          resolve(handle.datastorePath) === resolve(path) &&
          repoState().markedCheckouts.has(key)
        ) {
          await recoverV3Outbox(handle, fence);
        }
      }
    });
  }
  const key = handleKey(repoDir, config);
  let handle = repoState().opened.get(key);
  if (handle === undefined) {
    if (v3ReplicatesAt(config.path) && !repoState().currentCopies.has(key)) {
      throw markErrorPaths(
        new Error(
          `Internal error: the copy of the v3 datastore at ${config.path} ` +
            `for ${repoDir} was opened before it was made current; call ` +
            `ensureV3CopyCurrent first`,
        ),
        [config.path, repoDir],
      );
    }
    handle = openV3Datastore({
      repoDir,
      datastorePath: config.path,
      namespace: config.namespace ?? "",
      ...(config.directories !== undefined
        ? { directories: config.directories }
        : {}),
      ...(config.exclude !== undefined ? { exclude: config.exclude } : {}),
      ...(repoState().serveFollowerCopies.has(key)
        ? { serveFollower: true }
        : {}),
      ...(lazyModelFilesOf(config) ? { lazyModelFiles: true } : {}),
      writerFence: () => v3WriterFence(config.path),
      liveWriters: () => otherLiveWriters(repoDir),
      peers: () => checkoutPeers(repoDir),
      commitSection: () => {
        const writer = repoState().sectionedWriters.get(key);
        return writer === undefined
          ? undefined
          : <T>(land: () => Promise<T>) => runCommitSection(writer, land);
      },
      onCommitOutcome: (outcome) => {
        // while replicating, a commit counts once replicated, not once applied
        if (outcome.kind === "applied" && v3ReplicatesAt(config.path)) return;
        tellCommitOutcome(resolve(config.path), outcome);
      },
      replicatedMark: () =>
        v3ReplicatesAt(config.path)
          ? repoState().publishedMarks.get(resolve(config.path)) ?? -1
          : undefined,
      confirmReplicated: async (signal) => {
        const datastore = resolve(config.path);
        const use = repoState().replications.get(datastore)?.[0];
        // this handle, not opened's: teardown has emptied it by the closing compaction
        const self = handle;
        if (use === undefined || self === undefined) return false;
        await syncAndPublish(
          datastore,
          use,
          [self],
          v3SyncDeadlineMs(),
          signal,
        );
        return true;
      },
      assertWriterCurrent: () => {
        refuseV3FollowerWrite(config.path);
        assertV3WriterCurrent(config.path);
        // while replicating, nothing commits onto a copy that is not current:
        // after serve's retake, until its restore lands
        if (
          v3ReplicatesAt(config.path) && !repoState().currentCopies.has(key)
        ) {
          throw new WriterFencedError(
            v3WriterFence(config.path),
            undefined,
            "copy-restoring",
          );
        }
        assertServeStillOwner(config.path, key);
      },
      assertCopyCurrent: () => {
        // A lost hold is no lease: its copy may lack the new writer's
        // commits, whose chunks a collection would delete.
        assertV3WriterCurrent(config.path);
        if (
          v3ReplicatesAt(config.path) &&
          (!repoState().currentCopies.has(key) ||
            !holdsV3WriterLock(config.path))
        ) {
          throw markErrorPaths(
            new Error(
              `Internal error: chunks of the v3 datastore at ${config.path} ` +
                `are collected only from a copy made current under the ` +
                `writer lease`,
            ),
            [config.path],
          );
        }
      },
      // nor while another copy may still restore a lineage that names chunks
      // this copy does not, nor before what this copy holds is replicated
      assertCollectable: async () => {
        await assertV3ChunksCollectable(copyOf(repoDir, config));
        if (v3ReplicatesAt(config.path)) {
          await assertSweepReplicated(config.path, repoState().opened.get(key));
        }
      },
    });
    repoState().opened.set(key, handle);
    const opened = handle;
    // registered while it still owes files, lazy or not: a checkout switched to
    // full keeps hydrating what it owed before
    const candidate = lazyHydrationOf(opened);
    const lazy = candidate !== undefined &&
        (lazyModelFilesOf(config) || candidate.owedCount() > 0)
      ? candidate
      : undefined;
    if (lazy !== undefined) {
      repoState().lazyCheckouts.set(key, {
        path: resolve(config.path),
        namespace: opened.namespace,
        lazy,
        runPartitionsOf: (runId) =>
          opened.commitStore.runPartitionsOf(opened.namespace, runId)
            .map(String),
      });
    }
  }
  return handle;
}

function lazyModelFilesOf(config: V3DatastoreConfig): boolean {
  return "lazyModelFiles" in config && config.lazyModelFiles === true;
}

/** a test's stand-in for a lazy checkout's handle; disposing removes it */
export function registerV3LazyCheckoutForTesting(
  key: string,
  entry: LazyCheckoutEntry,
): Disposable {
  repoState().lazyCheckouts.set(key, entry);
  return {
    [Symbol.dispose]: () => {
      repoState().lazyCheckouts.delete(key);
    },
  };
}

function lazyCheckoutsAt(datastorePath: string): LazyCheckoutEntry[] {
  const path = resolve(datastorePath);
  return [...repoState().lazyCheckouts.values()].filter((entry) =>
    entry.path === path
  );
}

/**
 * how long a lock writes its partition's owed files before the work starts;
 * the rest are written as the work reads them
 */
export const LOCK_HYDRATE_BUDGET_MS = 2_000;

/** the behavior's owed files are written, within the budget, before work under its lock reads them */
export async function hydrateV3BehaviorPartition(
  datastorePath: string,
  modelType: string,
  modelId: string,
  budgetMs: number = LOCK_HYDRATE_BUDGET_MS,
): Promise<void> {
  if (!isUuid(modelId)) return;
  const entries = lazyCheckoutsAt(datastorePath);
  if (entries.length === 0) return;
  const partition = PartitionKey.forModel(modelType, modelId).toString();
  for (const entry of entries) {
    await hydrateBestEffort(entry.lazy, entry.namespace, [partition], budgetMs);
  }
}

export async function hydrateV3RunPartitions(
  datastorePath: string,
  runId: string,
  budgetMs: number = LOCK_HYDRATE_BUDGET_MS,
): Promise<void> {
  for (const entry of lazyCheckoutsAt(datastorePath)) {
    await hydrateBestEffort(
      entry.lazy,
      entry.namespace,
      entry.runPartitionsOf(runId),
      budgetMs,
    );
  }
}

/**
 * ahead of the work only: an offline or failing hydrate never fails the lock,
 * since an owed file the work reads hydrates on that read and fails loudly there
 */
async function hydrateBestEffort(
  lazy: LazyHydration,
  namespace: string,
  partitions: readonly string[],
  budgetMs: number,
): Promise<void> {
  const note = activeSpanAttributeSetter();
  let owed: number | undefined;
  try {
    owed = lazy.owedCount();
    const hydrated = await hydrateOwedPartitions(
      lazy,
      namespace,
      partitions,
      AbortSignal.timeout(budgetMs),
    );
    note({
      "swamp.datastore.v3.hydrate.owed": owed,
      "swamp.datastore.v3.hydrate.hydrated": hydrated,
    });
  } catch (error) {
    note({
      ...(owed === undefined
        ? {}
        : { "swamp.datastore.v3.hydrate.owed": owed }),
      "swamp.datastore.v3.hydrate.failed": true,
      "swamp.datastore.v3.hydrate.timed_out": error instanceof DOMException &&
        error.name === "TimeoutError",
    });
    logger
      .debug`Hydrating the locked partition's owed files ahead of the work failed; reads hydrate on demand: ${error}`;
  }
}

export async function drainAllV3Owed(
  signal: AbortSignal,
): Promise<OwedDrainReport> {
  return await drainAllOwed(
    [...repoState().lazyCheckouts.values()].map((entry) => entry.lazy),
    signal,
  );
}

/**
 * a restore of the replica must never name a chunk the sweep deleted, so sweep
 * only after a sync that resolves after the pass's compaction and while no
 * commit landed since (mark read before and after)
 */
async function assertSweepReplicated(
  datastorePath: string,
  handle: V3Datastore | undefined,
): Promise<void> {
  const datastore = resolve(datastorePath);
  const until = "after the next sync that confirms this copy's commits";
  const use = repoState().replications.get(datastore)?.[0];
  if (handle === undefined || use === undefined) {
    throw new V3ChunkCollectionDeferredError(
      datastorePath,
      "no Litestream sidecar is held to confirm this copy's commits",
      until,
    );
  }
  const before = handle.commitStore.highWaterMark().cursor;
  try {
    await syncAndPublish(datastore, use, [handle], v3SyncDeadlineMs());
  } catch (error) {
    throw new V3ChunkCollectionDeferredError(
      datastorePath,
      `this copy's commits are not confirmed replicated (${
        errorMessage(error)
      })`,
      until,
    );
  }
  if (handle.commitStore.highWaterMark().cursor !== before) {
    throw new V3ChunkCollectionDeferredError(
      datastorePath,
      "a commit landed while this copy's commits were being confirmed",
      until,
    );
  }
}

async function evictClosedHandle(
  key: string,
  handle: V3Datastore,
): Promise<void> {
  if (repoState().opened.get(key) === handle) repoState().opened.delete(key);
  repoState().currentCopies.delete(key);
  try {
    await handle.close();
  } catch (error) {
    logger
      .debug`Closing a v3 datastore handle whose store a failed install closed failed: ${error}`;
  }
}

function copyOf(repoDir: string, config: { readonly path: string }): V3Copy {
  return {
    datastorePath: config.path,
    repoDir,
    commitsDb: v3CommitsDbPath(config.path, repoDir),
  };
}

/**
 * stillCurrent is asked just before the copy is marked current, since a retake
 * while the restore ran may follow commits the restored lineage lacks; false
 * leaves it not current and the result says stale
 */
export async function ensureV3CopyCurrent(
  repoDir: string,
  config: V3DatastoreConfig,
  mode: "read" | "write",
  options: EnsureV3CopyOptions = {},
): Promise<V3CopyRefresh & { readonly stale?: true }> {
  const key = handleKey(repoDir, config);
  if (!v3ReplicatesAt(config.path)) {
    repoState().currentCopies.add(key);
    return {};
  }
  if (
    mode === "read" && options.recheck !== true &&
    repoState().currentCopies.has(key)
  ) return {};
  // named, since a first clone spends most of its time here
  return await withSpan(
    "swamp.datastore.v3.copy.ensure",
    { "swamp.datastore.v3.mode": mode },
    () => ensureV3CopyCurrentNow(repoDir, config, mode, key, options),
  );
}

interface EnsureV3CopyOptions {
  /** reads the lineage though the copy is in currentCopies, leaving it there; fails if it cannot be made current */
  readonly recheck?: boolean;
  readonly stillCurrent?: () => boolean;
  /** see decideLocalCopy: only a serve follower's boot and refresh */
  readonly following?: boolean;
  /** see decideLocalCopy: only a serve follower's boot */
  readonly mayTrail?: boolean;
  /** honoured until the restore is installed; the rebuild after it completes */
  readonly signal?: AbortSignal;
}

async function ensureV3CopyCurrentNow(
  repoDir: string,
  config: V3DatastoreConfig,
  mode: "read" | "write",
  key: string,
  options: EnsureV3CopyOptions,
): Promise<V3CopyRefresh & { readonly stale?: true }> {
  await Deno.mkdir(resolve(repoDir), { recursive: true });
  const copy = copyOf(repoDir, config);
  const handle = repoState().opened.get(key);
  const writerFence = mode === "write" ? v3WriterFence(config.path) : undefined;
  let refresh: V3CopyRefresh;
  try {
    refresh = await (repoState().copyRefreshForTesting ?? makeV3CopyCurrent)(
      copy,
      {
        mode,
        ...(handle !== undefined ? { openStore: handle.commitStore } : {}),
        ...(writerFence !== undefined ? { writerFence } : {}),
        lockWaitMs: resolveLockTimeoutMs(),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.following === true ? { following: true } : {}),
        ...(options.mayTrail === true ? { mayTrail: true } : {}),
        ...(options.recheck === true ? { mustBeCurrent: true } : {}),
      },
    );
  } catch (error) {
    // an install that failed midway closed the store: the next use opens anew
    if (handle !== undefined && handle.commitStore.closed) {
      await evictClosedHandle(key, handle);
    }
    throw error;
  }
  if (options.following === true) {
    if (refresh.followRestoreSkipped !== undefined) {
      repoState().unrestoredFollowerCopies.add(key);
    } else {
      repoState().unrestoredFollowerCopies.delete(key);
    }
    if (refresh.trailing === true) {
      repoState().trailingFollowerCopies.add(key);
    } else {
      repoState().trailingFollowerCopies.delete(key);
    }
  }
  const datastore = resolve(config.path);
  const copies = repoState().copiesByDatastore.get(datastore) ?? [];
  if (!copies.some((known) => known.key === key)) {
    repoState().copiesByDatastore.set(datastore, [...copies, { ...copy, key }]);
  }
  if (refresh.restored !== undefined) repoState().restoredCopies.add(key);
  // A stale restore is not marked current, but its read model is still
  // rebuilt below: the copy state already names what it restored, so a
  // later refresh may find the copy current and restore nothing.
  const stale = options.stillCurrent?.() === false;
  if (!stale) repoState().currentCopies.add(key);
  // a write is under the lease, so it finishes what a reader's replay left
  const repairOwed = mode === "write" && !stale &&
    repoState().repairOwed.has(key);
  if (refresh.restored !== undefined || repairOwed) {
    if (refresh.restored?.readModelMoved === true || repairOwed) {
      await withSpan("swamp.datastore.v3.copy.rebuild", {}, async (span) => {
        // rebuild from the restored commits and remove files no commit owns,
        // under the writer lease; a reader that cannot take it replays instead,
        // removing only what the read model itself showed for dropped commits
        const rebuilt = handle ?? v3DatastoreFor(repoDir, config);
        // Before as well as after the replay: this branch does not run again
        // once the copy state names the restore, so a process killed during
        // the replay must already have cleared them.
        await removeStaleOutputSummaries(repoDir);
        try {
          const release = mode === "write"
            ? undefined
            : await tryAcquireV3WriterLock(config.path, {
              fenceStore: rebuilt,
            });
          if (mode === "write" || release !== undefined) {
            // a reader that took the lease finishes what an earlier one owed
            const repair = droppedCommitsRepairOf(
              refresh.restored,
              repoState().repairOwed.has(key),
              repoState().repairOwed.get(key),
            );
            let scope: "partitions" | "full" = "full";
            try {
              if (
                repair !== undefined &&
                rebuilt.repairDroppedCommits !== undefined
              ) {
                try {
                  scope = await rebuilt.repairDroppedCommits(repair);
                } catch (error) {
                  // its state replays at the next catch-up; only a rebuild
                  // removes the dropped commits' files
                  repoState().repairOwed.set(key, undefined);
                  throw error;
                }
              } else {
                await rebuilt.recoverInterruptedWriter(0, undefined, {
                  entry: "rebuilt",
                });
              }
            } catch (error) {
              if (release !== undefined) {
                await releaseAfterFailure(release, error);
              }
              throw error;
            }
            span.setAttributes({
              "swamp.datastore.v3.copy.rebuild.scope": scope,
              "swamp.datastore.v3.copy.rebuild.partitions": scope === "full"
                ? 0
                : repair?.partitions.length ?? 0,
            });
            await release?.();
            repoState().repairOwed.delete(key);
          } else {
            // the replay removes only files still holding what the read model
            // showed; the repair owed finishes the rest under the lease
            const owed = repoState().repairOwed;
            const tail = refresh.restored?.droppedTail;
            if (tail === undefined) {
              // a join or foreign restore owes the take nothing: a full rebuild
              // there would hold the lead for minutes on a large datastore
              owed.delete(key);
            } else {
              const prior = owed.has(key) ? owed.get(key) : [];
              owed.set(
                key,
                prior === undefined ? undefined : mergeDroppedPartitions(
                  prior,
                  // replayed below, the read model holds none of them
                  tail.partitions.map(({ minCursor: _, ...rest }) => rest),
                ),
              );
            }
            await rebuilt.replayEveryCommit();
          }
        } finally {
          // Either way a replay may have put back the records of dropped
          // commits' parents, beneath rows of what they dropped.
          await removeStaleOutputSummaries(repoDir);
        }
      });
    } else if (handle !== undefined) {
      await withSpan(
        "swamp.datastore.v3.copy.catch_up",
        {},
        () => handle.catchUp(),
      );
    }
  }
  return stale ? { ...refresh, stale: true } : refresh;
}

/**
 * undefined when the read model must be rebuilt whole: the restore moved it by
 * more than a dropped tail, or a reader's repair owed names no partitions
 */
function droppedCommitsRepairOf(
  restored: V3CopyRefresh["restored"],
  owed: boolean,
  owedPartitions: readonly DroppedPartition[] | undefined,
): DroppedCommitsRepair | undefined {
  if (owed && owedPartitions === undefined) return undefined;
  const prior = owed ? owedPartitions ?? [] : [];
  if (restored?.readModelMoved !== true) return { partitions: prior };
  const tail = restored.droppedTail;
  if (tail === undefined) return undefined;
  return {
    partitions: mergeDroppedPartitions(prior, tail.partitions),
    applied: { restoredMax: tail.restoredMax, copyMax: tail.copyMax },
  };
}

function mergeDroppedPartitions(
  first: readonly DroppedPartition[],
  second: readonly DroppedPartition[],
): DroppedPartition[] {
  const merged = new Map<string, DroppedPartition>();
  for (const dropped of [...first, ...second]) {
    const id = JSON.stringify([dropped.namespace, dropped.partition]);
    const known = merged.get(id);
    if (known === undefined) {
      merged.set(id, dropped);
      continue;
    }
    const minCursor = minOf(
      [known.minCursor, dropped.minCursor].filter((
        cursor,
      ): cursor is number => cursor !== undefined),
    );
    merged.set(id, {
      namespace: dropped.namespace,
      partition: dropped.partition,
      keys: [...new Set([...known.keys, ...dropped.keys])].sort(),
      names: [...new Set([...known.names, ...dropped.names])].sort(),
      ...(minCursor !== undefined ? { minCursor } : {}),
    });
  }
  return [...merged.values()];
}

/**
 * a writing command calls it before taking any other lock, so it never holds
 * the global or a model lock while waiting for another writer
 */
export async function holdV3Writer(
  config: V3DatastoreConfig,
  repoDir: string,
  options: {
    readonly retakeLost?: boolean;
    readonly ownerCheck?: V3OwnerCheck;
    /**
     * follow instead of waiting: the lease is tried once; a busy one leaves
     * this process reading its own current copy and holding nothing
     */
    readonly follow?: boolean;
    /** past its abort, the copy work a busy lease leaves is not waited for */
    readonly followSignal?: AbortSignal;
    /** copy work still running this long is taken for hung and aborted */
    readonly abandonFollowAfterMs?: number;
    /**
     * the command's lock catches the copy up, or catchUpDeferredAt does; only
     * for a copy that has read serve's feed, so it can go offline at the lock
     */
    readonly catchUpAtLock?: boolean;
    /** the first hold in the process decides; later ones join it */
    readonly ttlMs?: number;
  } = {},
): Promise<"writer" | "follower"> {
  let role: "writer" | "follower";
  try {
    role = takesCommitSections(config, options)
      ? await enterCommitSections(config, repoDir, options.ownerCheck)
      : await takeV3WriterHold(config, repoDir, options);
  } catch (error) {
    if (!(error instanceof UserError) && isNetworkFailure(error)) {
      throw new V3StorageUnreachableError(config.path, error);
    }
    throw error;
  }
  // a serve-upstream checkout holds only a local lease, ordering this machine's
  // processes; serve orders the writers. Its copy is brought up to serve's log
  // before it writes, or goes offline if serve is unreachable
  if (role === "writer" && serveUpstreamAt(config.path) !== undefined) {
    const handle = v3DatastoreFor(repoDir, config);
    if (
      options.catchUpAtLock === true && handle.serveFirstReadDone?.() === true
    ) {
      deferTo(handle);
    } else {
      await handle.catchUpForWrite?.(undefined, { mayGoOffline: true });
    }
    caughtUpFromServe.add(handle);
  }
  return role;
}

/** covers a serve that is just stopping */
const SERVE_HELD_GRACE_MS = 2_000;

interface SectionedWriter {
  readonly config: V3DatastoreConfig;
  readonly repoDir: string;
  readonly ownerCheck?: V3OwnerCheck;
}

// bucket locks are per machine, so only a filesystem writer holds the lease
// just to commit
function takesCommitSections(
  config: V3DatastoreConfig,
  options: {
    readonly retakeLost?: boolean;
    readonly ownerCheck?: V3OwnerCheck;
    readonly follow?: boolean;
  },
): boolean {
  return !repoState().wholeCommandHoldForTesting &&
    options.retakeLost !== true && options.follow !== true &&
    serveUpstreamAt(config.path) === undefined &&
    !v3ReplicatesAt(config.path) &&
    v3BucketBindingAt(config.path) === undefined &&
    ownerCheckOf(config, options.ownerCheck).as === "writer";
}

async function enterCommitSections(
  config: V3DatastoreConfig,
  repoDir: string,
  ownerCheck: V3OwnerCheck | undefined,
): Promise<"writer"> {
  const key = handleKey(repoDir, config);
  if (repoState().sectionedWriters.has(key)) return "writer";
  await refuseUnsafeV3Checkout(repoDir, config);
  await assertV3CheckoutJoinable(repoDir, config.namespace);
  await refuseLiveV3LegacyWriter(config.path);
  const writer: SectionedWriter = {
    config,
    repoDir,
    ...(ownerCheck === undefined ? {} : { ownerCheck }),
  };
  // a claim this writer may not write under, as the file showed before the
  // lease: refused at once rather than after waiting on a lease serve holds;
  // only the check under the lease decides
  const claimHint = claimRefusal(
    peekDatastoreOwner(v3CommitsDbPath(config.path, repoDir)),
    ownerCheckOf(config, ownerCheck),
  );
  // the first section recovers what an interrupted writer left and marks the
  // checkout before this process stages anything into it
  await runCommitSection(writer, async () => {
    if (repoState().markedCheckouts.has(key)) {
      await repoState().markedCheckouts.get(key);
      return;
    }
    const marking = recoverAndMark(config, repoDir, { sections: true });
    repoState().markedCheckouts.set(key, marking);
    try {
      await marking;
    } catch (error) {
      repoState().markedCheckouts.delete(key);
      throw error;
    }
    repoState().releases.push(async () => {
      if (keepsMarker(repoDir)) return;
      try {
        await removeOwnWriterMarker(repoDir);
      } catch (error) {
        logger
          .warn`Removing the v3 writer marker of ${repoDir} failed; the next command will run an unnecessary recovery: ${error}`;
      }
    });
  }, { first: true, ...(claimHint === undefined ? {} : { claimHint }) });
  repoState().sectionedWriters.set(key, writer);
  return "writer";
}

/**
 * the lease around one commit: released clean only when the outbox holds no
 * unsettled entry, so a section that left one makes the next taker recover it
 */
async function runCommitSection<T>(
  writer: SectionedWriter,
  land: () => Promise<T>,
  options: { readonly first?: boolean; readonly claimHint?: Error } = {},
): Promise<T> {
  const { config, repoDir } = writer;
  const { claimHint } = options;
  let release;
  try {
    release = await takeCommitSection(writer, {
      wait: claimHint === undefined,
      first: options.first === true,
    });
  } catch (error) {
    if (claimHint !== undefined && error instanceof V3WriterBusyError) {
      throw claimHint;
    }
    throw error;
  }
  let result: T;
  try {
    refuseUnlessOwner(config, repoDir, writer.ownerCheck);
    result = await land();
  } catch (error) {
    await release({ clean: await outboxClean(writer) }).catch(() => {});
    throw error;
  }
  await release({ clean: await outboxClean(writer) });
  return result;
}

function takeCommitSection(
  writer: SectionedWriter,
  options: { readonly wait: boolean; readonly first: boolean },
): Promise<V3WriterLockRelease> {
  const { config, repoDir } = writer;
  return acquireV3WriterLock(config.path, {
    poll: COMMIT_SECTION_LEASE_POLL,
    maxWaitMs: options.wait ? resolveLockTimeoutMs() : 0,
    // a later section refused early would drop work the command has done
    ...(options.first && explicitLockTimeoutMs() === undefined
      ? { serveGraceMs: SERVE_HELD_GRACE_MS }
      : {}),
    fenceStore: {
      writerFence: () =>
        v3DatastoreFor(repoDir, config).commitStore.writerFence(),
      raiseWriterFence: (fence: number) =>
        v3DatastoreFor(repoDir, config).raiseWriterFence(fence),
    },
  });
}

/**
 * a sectioned writer tears down inside one more section: it waits for the
 * lease to recover work it dropped, and only tries it to compact, which another
 * writer's exit does as well; the release goes with the command's other ones
 */
async function takeTeardownSections(): Promise<
  { readonly handle: V3Datastore; readonly release: V3WriterLockRelease }[]
> {
  const sections: {
    readonly handle: V3Datastore;
    readonly release: V3WriterLockRelease;
  }[] = [];
  for (const [key, writer] of repoState().sectionedWriters) {
    const handle = repoState().opened.get(key);
    if (handle === undefined) continue;
    const dropped = handle.droppedWork() !== undefined;
    let release;
    try {
      release = await acquireV3WriterLock(writer.config.path, {
        poll: COMMIT_SECTION_LEASE_POLL,
        maxWaitMs: dropped ? resolveLockTimeoutMs() : 0,
        fenceStore: {
          writerFence: () => handle.commitStore.writerFence(),
          raiseWriterFence: (fence: number) => handle.raiseWriterFence(fence),
        },
      });
    } catch (error) {
      // the close goes on without this section: its releases must still run
      if (dropped) {
        logger
          .info`Work this command dropped stays in ${writer.repoDir} until the next command recovers it: ${error}`;
      } else if (!(error instanceof V3WriterBusyError)) {
        logger.debug`No teardown section for ${writer.repoDir}: ${error}`;
      }
      continue;
    }
    sections.push({ handle, release });
  }
  return sections;
}

/**
 * another process may have committed to the behavior between this writer's
 * sections; its lock orders this writer after them, so the behavior's own
 * partition catches up before work under the lock reads it
 */
export async function catchUpV3AfterBehaviorLock(
  datastorePath: string,
  modelType: string,
  modelId: string,
): Promise<void> {
  // a lock named for a behavior, not its id, guards no partition
  if (!isUuid(modelId)) return;
  const partition = PartitionKey.forModel(modelType, modelId);
  await catchUpSectionedPartitions(datastorePath, () => [partition]);
  await hydrateV3BehaviorPartition(datastorePath, modelType, modelId);
}

/**
 * run by a holder of the behavior's lock, once taken and before it goes, so
 * nobody builds on what a refused, failed or discarded run left. A process
 * that may no longer write the checkout leaves it to the next holder
 */
export async function restoreV3DroppedWrites(
  datastorePath: string,
  modelType: string,
  modelId: string,
): Promise<void> {
  if (!isUuid(modelId)) return;
  const partition = PartitionKey.forModel(modelType, modelId);
  for (const [key, handle] of repoState().opened) {
    if (resolve(handle.datastorePath) !== resolve(datastorePath)) continue;
    if (
      !repoState().sectionedWriters.has(key) && !writesCurrentCopy(key, handle)
    ) {
      continue;
    }
    const outcome = await handle.restoreDroppedWrites?.(partition);
    if (outcome === "in-use") {
      throw new OpenWorkElsewhereError();
    }
    if (outcome === "may-land") {
      logger
        .warn`${modelType}/${modelId} still shows a write whose commit is not confirmed; a run may build on it before it lands`;
    }
    if (outcome !== "restored") continue;
    await removeStaleOutputSummaries(key.split("\0")[0]);
  }
}

/**
 * as for a behavior's lock, but for the run's record: only its partition, since
 * the process holding the claim may have other work in flight
 */
export async function catchUpV3AfterRunLock(
  datastorePath: string,
  runId: string,
): Promise<void> {
  await catchUpSectionedPartitions(
    datastorePath,
    (handle) => handle.commitStore.runPartitionsOf(handle.namespace, runId),
  );
  await hydrateV3RunPartitions(datastorePath, runId);
}

async function catchUpSectionedPartitions(
  datastorePath: string,
  partitionsOf: (handle: V3Datastore) => readonly PartitionKey[],
): Promise<void> {
  for (const [key, writer] of repoState().sectionedWriters) {
    if (resolve(writer.config.path) !== resolve(datastorePath)) continue;
    const handle = repoState().opened.get(key);
    if (handle === undefined) continue;
    for (const partition of partitionsOf(handle)) {
      await handle.readModel.catchUpPartition(
        handle.namespace,
        partition,
        new AbortController().signal,
      );
    }
  }
}

async function outboxClean(writer: SectionedWriter): Promise<boolean> {
  try {
    return !await v3DatastoreFor(writer.repoDir, writer.config).outbox
      .hasUnsettledEntries();
  } catch {
    return false;
  }
}

/** a filesystem writer in this runtime takes the whole-command hold, as a bucket writer does */
export function wholeCommandHoldForTesting(): Disposable {
  const state = repoState();
  state.wholeCommandHoldForTesting = true;
  return {
    [Symbol.dispose]: () => {
      state.wholeCommandHoldForTesting = false;
    },
  };
}

function deferTo(handle: V3Datastore): void {
  if (!repoState().deferredCatchUps.has(handle)) {
    repoState().deferredCatchUps.set(handle, Promise.withResolvers<void>());
  }
}

function endDeferral(handle: V3Datastore): void {
  repoState().deferredCatchUps.get(handle)?.resolve();
  repoState().deferredCatchUps.delete(handle);
}

/** a lock that gave up: the feed watches it held back read on */
export function endDeferralsAt(datastorePath: string): void {
  const path = resolve(datastorePath);
  for (const [handle] of [...repoState().deferredCatchUps]) {
    if (resolve(handle.datastorePath) === path) endDeferral(handle);
  }
}

/** whether a writer hold at `datastorePath` left its catch-up to a lock */
export function catchUpDeferredTo(datastorePath: string): boolean {
  const path = resolve(datastorePath);
  return [...repoState().deferredCatchUps.keys()].some((handle) =>
    resolve(handle.datastorePath) === path
  );
}

/**
 * the catch-up a deferred writer hold left undone, for a command that takes no
 * lock after all; it may go offline as the hold's would have
 */
export async function catchUpDeferredAt(datastorePath: string): Promise<void> {
  const path = resolve(datastorePath);
  for (const [handle] of [...repoState().deferredCatchUps]) {
    if (resolve(handle.datastorePath) !== path) continue;
    try {
      await handle.catchUpForWrite?.(undefined, { mayGoOffline: true });
      await handle.catchUpReadModel?.();
    } finally {
      endDeferral(handle);
    }
  }
}

/**
 * a lock at serve found it unreachable before a deferred catch-up made any
 * contact: the hold's offline rule applies; true when the checkout went offline
 */
export function goServeOfflineAt(
  datastorePath: string,
  error: unknown,
): boolean {
  const path = resolve(datastorePath);
  let offline = false;
  for (const [handle] of [...repoState().deferredCatchUps]) {
    if (resolve(handle.datastorePath) !== path) continue;
    if (handle.goOfflineOnUnreachable?.(error) === true) {
      offline = true;
      endDeferral(handle);
    }
  }
  return offline;
}

/**
 * a lock that found the copy too far behind to catch up under it: the copy and
 * read model catch up here with the lock released, and may go offline as the
 * writer hold's catch-up may
 */
export async function catchUpBeforeLockAt(
  datastorePath: string,
  options?: CatchUpOptions,
): Promise<void> {
  const path = resolve(datastorePath);
  for (const handle of [...repoState().opened.values()]) {
    if (resolve(handle.datastorePath) !== path) continue;
    if (handle.catchUpForWrite === undefined) {
      await handle.catchUp(undefined, options);
      continue;
    }
    await handle.catchUpForWrite(undefined, { mayGoOffline: true });
    await (handle.catchUpReadModel?.(undefined, options) ??
      handle.catchUp(undefined, options));
  }
}

/**
 * a catch-up under a lock found serve unreachable: the writer hold's offline
 * rule applies to every copy at the path; true when the checkout went offline
 */
export function goServeOfflineAtLock(
  datastorePath: string,
  error: unknown,
): boolean {
  const path = resolve(datastorePath);
  let offline = false;
  for (const handle of [...repoState().opened.values()]) {
    if (resolve(handle.datastorePath) !== path) continue;
    if (handle.goOfflineOnUnreachable?.(error) === true) offline = true;
    endDeferral(handle);
  }
  return offline;
}

/**
 * handles holdV3Writer just caught up from serve: the repository open that
 * follows it brings only the read model up, not serve's feed again
 */
const caughtUpFromServe = new WeakSet<V3Datastore>();

/**
 * does nothing for a datastore not read through serve, so serve itself never
 * watches; the watches stop when the datastores close, before anything else
 * closes
 */
export function watchV3ServeFeeds(): void {
  for (const handle of [...repoState().opened.values()]) {
    const binding = serveUpstreamAt(handle.datastorePath);
    if (binding === undefined) continue;
    repoState().feedWatches.push(watchServeFeed({
      target: binding.target,
      catchUp: (signal) => handle.catchUp(signal),
      // a writer hold that left its catch-up to the lock holds the feed's
      // until the lock's has applied
      ready: async (signal) => {
        const deferred = repoState().deferredCatchUps.get(handle);
        if (deferred === undefined) return;
        signal.throwIfAborted();
        await Promise.race([
          deferred.promise,
          new Promise<void>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        ]);
      },
      ...(handle.serveFeedCursor !== undefined
        ? { appliedCursor: () => handle.serveFeedCursor!() }
        : {}),
      ...(handle.sentToServe !== undefined
        ? { sentHere: (txnId: string) => handle.sentToServe!(txnId) }
        : {}),
      ...(handle.catchUpReadModel !== undefined
        ? { catchUpLocally: (signal) => handle.catchUpReadModel!(signal) }
        : {}),
    }));
  }
}

/**
 * where the one copy read through serve at `datastorePath` stands, which a
 * lock asks serve to answer with what the copy lacks
 */
export function serveCatchUpRequestAt(
  datastorePath: string,
): CatchUpRequest | undefined {
  const path = resolve(datastorePath);
  const handles = [...repoState().opened.values()].filter((handle) =>
    resolve(handle.datastorePath) === path
  );
  return handles.length === 1 ? handles[0].serveCatchUpRequest?.() : undefined;
}

/**
 * a serve-mode checkout calls it once it holds a lock at serve, so the work
 * under the lock reads every version another machine wrote; holdV3Writer's
 * catch-up ran before the lock was taken. With `maxCommits`, more than that
 * many still to apply rejects with LockCatchUpBehindError
 */
export async function catchUpV3HandlesAt(
  datastorePath: string,
  options?: CatchUpOptions,
  delivered?: DeliveredCatchUp,
  maxCommits?: number,
): Promise<void> {
  const path = resolve(datastorePath);
  const handles = [...repoState().opened.values()].filter((handle) =>
    resolve(handle.datastorePath) === path
  );
  for (const handle of handles) {
    if (handle.catchUpForWrite !== undefined) {
      try {
        await handle.catchUpForWrite(undefined, {
          // a page asked for one copy is that copy's alone
          ...(delivered !== undefined && handles.length === 1
            ? { delivered }
            : {}),
          ...(maxCommits !== undefined ? { maxCommits } : {}),
        });
        if (maxCommits !== undefined) {
          await handle.assertReadModelWithin?.(maxCommits);
        }
      } catch (error) {
        // the lock catches up outside itself and retakes, or goes offline:
        // the feed watch keeps waiting until then
        if (
          !(error instanceof LockCatchUpBehindError) &&
          !(error instanceof ServeUnreachableError)
        ) {
          endDeferral(handle);
        }
        throw error;
      }
      endDeferral(handle);
      await (handle.catchUpReadModel?.(undefined, options) ??
        handle.catchUp(undefined, options));
    } else {
      await handle.catchUp(undefined, options);
    }
  }
}

async function takeV3WriterHold(
  config: V3DatastoreConfig,
  repoDir: string,
  options: {
    readonly retakeLost?: boolean;
    readonly ownerCheck?: V3OwnerCheck;
    readonly follow?: boolean;
    readonly followSignal?: AbortSignal;
    readonly abandonFollowAfterMs?: number;
    readonly ttlMs?: number;
  },
): Promise<"writer" | "follower"> {
  // before the lease and the recovery of an interrupted writer, which would
  // meet the same checkout
  await withSpan("swamp.datastore.v3.hold.checkout_checks", {}, async () => {
    await refuseUnsafeV3Checkout(repoDir, config);
    // a checkout that holds records never joins: refused before the lease,
    // which records this checkout in the datastore
    await assertV3CheckoutJoinable(repoDir, config.namespace);
    // Before the handle opens: opening migrates commits.db, which a swamp from
    // before the lease, still writing, could not open again.
    await refuseLiveV3LegacyWriter(config.path);
  });
  const key = handleKey(repoDir, config);
  // a claim this writer may not write under, as the file showed before the
  // lease, so it need not wait on a lease serve holds; only the check under the
  // lease decides
  const claimHint = serveUpstreamAt(config.path) === undefined
    ? claimRefusal(
      peekDatastoreOwner(v3CommitsDbPath(config.path, repoDir)),
      ownerCheckOf(config, options.ownerCheck),
    )
    : undefined;
  // a claim this serve may not write under is refused as before: it never
  // follows
  const follows = options.follow === true && claimHint === undefined &&
    serveUpstreamAt(config.path) === undefined;
  // never the lease while this copy's restore may still install: a winner
  // would wait on it holding the lease, and no other node could take over
  if (
    follows &&
    !await settleFollowInFlight(config, repoDir, options)
  ) {
    return "follower";
  }
  // never while the lease must renew: a migration scans the whole store
  if (options.ownerCheck?.as === "serve") {
    await migrateV3CopySchema(copyOf(repoDir, config));
  }
  let release: () => Promise<void>;
  try {
    release = await withSpan(
      "swamp.datastore.v3.hold.lease",
      {},
      () =>
        acquireV3WriterLock(config.path, {
          maxWaitMs: claimHint === undefined && !follows
            ? resolveLockTimeoutMs()
            : 0,
          // in line behind the checkout's other waiting commands; a timeout the
          // user set still bounds the whole wait
          queue: {
            ...(explicitLockTimeoutMs() !== undefined
              ? { capMs: explicitLockTimeoutMs() }
              : {}),
          },
          // records the lease's fence in commits.db, so a writer that loses the
          // lease can commit nothing; while replicating the copy opens only once
          // current and the first fence is raised then; a retake raises it here
          fenceStore: {
            writerFence: () =>
              !v3ReplicatesAt(config.path) || repoState().currentCopies.has(key)
                ? v3DatastoreFor(repoDir, config).commitStore.writerFence()
                : undefined,
            raiseWriterFence: async (fence: number) => {
              if (
                !v3ReplicatesAt(config.path) ||
                repoState().currentCopies.has(key)
              ) {
                await v3DatastoreFor(repoDir, config).raiseWriterFence(fence);
              }
            },
          },
          ...(options.retakeLost === true ? { retakeLost: true } : {}),
          ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
          ...(ownerCheckOf(config, options.ownerCheck).as === "serve"
            ? { role: "serve" as const }
            : {}),
        }),
    );
  } catch (error) {
    if (follows && error instanceof V3WriterBusyError) {
      await followBounded(
        config,
        repoDir,
        options.ownerCheck,
        options.followSignal,
      );
      return "follower";
    }
    if (claimHint !== undefined && error instanceof V3WriterBusyError) {
      // A replicated checkout read its last copy, which can predate a
      // release: say so, so a stale claim is not taken for a live one.
      if (!v3ReplicatesAt(config.path)) throw claimHint;
      throw withStrandedOutbox(
        new DatastoreClaimedError(
          claimHint.owner,
          [
            "This checkout's last copy of the datastore shows the claim, and " +
            "another process holds the writer lease, so the write was not " +
            "tried. If the claim was released since, run the command again " +
            "once that process is done.",
            claimHint.detail,
          ].filter((part) => part !== undefined).join(" "),
          claimHint.wayOut,
        ),
        config,
        repoDir,
      );
    }
    throw error;
  }
  repoState().leaseTakenAt.set(resolve(config.path), Date.now());
  if (v3ReplicatesAt(config.path)) {
    try {
      // the lease first, then the restore: every commit the previous writer
      // acknowledged is in what this one restores
      await ensureV3CopyCurrent(repoDir, config, "write");
      const handle = v3DatastoreFor(repoDir, config);
      const fence = v3WriterFence(config.path);
      if (fence !== undefined) await handle.raiseWriterFence(fence);
      // before the recovery, lineage and sidecar this hold starts, which can
      // fail before the command commits anything
      // only a CLI command's teardown reads the marks; serve's would go stale
      const datastore = resolve(config.path);
      if (
        ownerCheckOf(config, options.ownerCheck).as !== "serve" &&
        !repoState().commandStartMarks.has(datastore)
      ) {
        repoState().commandStartMarks.set(datastore, {
          path: config.path,
          mark: handle.commitStore.highWaterMark().cursor,
        });
      }
    } catch (error) {
      await releaseAfterFailure(release, error);
      throw error;
    }
  }
  // checked once the lease is held and the copy current, before recovery lands
  // any commit, so a claim written while this writer waited is seen. A
  // serve-mode checkout writes through serve, the owner
  if (serveUpstreamAt(config.path) === undefined) {
    try {
      refuseUnlessOwner(config, repoDir, options.ownerCheck);
    } catch (error) {
      await releaseAfterFailure(release, error);
      throw error;
    }
  }
  const checkout = handleKey(repoDir, config);
  let marking = repoState().markedCheckouts.get(checkout);
  const marks = marking === undefined;
  if (marking === undefined) {
    // a writer that ended without tearing down left files no commit names:
    // recover them before this process writes; later holds in this process wait
    // for the same recovery
    marking = recoverAndMark(config, repoDir);
    // Handled here, awaited below: a recovery that fails while the sidecar
    // write is still pending must not reject unhandled.
    marking.catch(() => {});
    repoState().markedCheckouts.set(checkout, marking);
  }
  try {
    await recordWriterCheckout(config.path, repoDir);
    await marking;
    // a sidecar for this hold's fence once the checkout is recovered and
    // marked, when replication is on
    const fence = v3WriterFence(config.path);
    if (fence !== undefined && v3ReplicatesAt(config.path)) {
      await withSpan(
        "swamp.datastore.v3.hold.lineage",
        {},
        () =>
          prepareV3WriterLineage(copyOf(repoDir, config), fence, {
            restored: repoState().restoredCopies.has(key),
          }),
      );
      repoState().restoredCopies.delete(key);
    }
    const replication = fence === undefined ? undefined : await withSpan(
      "swamp.datastore.v3.hold.replication",
      {},
      () =>
        acquireV3Replication(
          v3DatastoreFor(repoDir, config).commitsDbPath,
          config.path,
          fence,
        ),
    );
    if (replication !== undefined) {
      const datastore = resolve(config.path);
      repoState().replications.set(datastore, [
        ...(repoState().replications.get(datastore) ?? []),
        replication,
      ]);
    }
  } catch (error) {
    if (marks) {
      if (await marking.then(() => true, () => false)) {
        // The marker landed and another hold in this process may already
        // rely on it: it goes at teardown, not now.
        repoState().releases.push(async () => {
          if (!keepsMarker(repoDir)) {
            await removeOwnWriterMarker(repoDir).catch(() => {});
          }
        });
      } else {
        repoState().markedCheckouts.delete(checkout);
      }
    }
    await releaseAfterFailure(release, error);
    throw error;
  }
  repoState().releases.push(async () => {
    // The marker goes once every unit has ended, before the lock does. A
    // marker that cannot be removed costs one needless recovery, never the
    // lock.
    if (marks && !keepsMarker(repoDir)) {
      try {
        await removeOwnWriterMarker(repoDir);
      } catch (error) {
        logger
          .warn`Removing the v3 writer marker of ${repoDir} failed; the next command will run an unnecessary recovery: ${error}`;
      }
    }
    await removeOwnWriterCheckout(config.path);
    await release();
  });
  return "writer";
}

/**
 * true once no follow of this copy is running; one past the hang bound is
 * aborted first, and one still running after the take's own wait is left be
 */
async function settleFollowInFlight(
  config: V3DatastoreConfig,
  repoDir: string,
  options: {
    readonly followSignal?: AbortSignal;
    readonly abandonFollowAfterMs?: number;
  },
): Promise<boolean> {
  const running = repoState().follows.get(handleKey(repoDir, config));
  if (running === undefined) return true;
  const age = Date.now() - running.startedAt;
  if (
    options.abandonFollowAfterMs !== undefined &&
    age >= options.abandonFollowAfterMs
  ) {
    logger
      .warn`Making this follower's copy current has run ${age} ms; it is aborted so the writer lease can be tried`;
    running.abort.abort(new Error("the copy work ran past its bound"));
  }
  return await untilSettled(running.done, options.followSignal);
}

/** true when work settled before the signal aborted */
async function untilSettled(
  work: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal === undefined) {
    await work.catch(() => {});
    return true;
  }
  if (signal.aborted) return false;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work.then(() => true, () => true), aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * one follow per copy at a time; one still running when the take's wait ends
 * goes on, and the lease is tried again on a later take
 */
async function followBounded(
  config: V3DatastoreConfig,
  repoDir: string,
  ownerCheck: V3OwnerCheck | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const key = handleKey(repoDir, config);
  let follow = repoState().follows.get(key);
  if (follow === undefined) {
    const abort = new AbortController();
    const forTesting = repoState().followWorkForTesting;
    const done = (forTesting !== undefined
      ? forTesting(abort.signal)
      : followV3Datastore(config, repoDir, ownerCheck, abort.signal))
      .finally(() => {
        if (repoState().follows.get(key)?.done === done) {
          repoState().follows.delete(key);
        }
      });
    // its failure reaches whoever waits on it, or is logged once nobody does
    done.catch((error) => {
      logger.warn`Making this follower's copy current failed: ${error}`;
    });
    follow = { done, abort, startedAt: Date.now() };
    repoState().follows.set(key, follow);
  }
  if (signal === undefined) return await follow.done;
  if (!await untilSettled(follow.done, signal)) {
    logger
      .warn`Making this follower's copy current did not finish before the writer lease is due to be tried; it goes on, and the lease is tried meanwhile`;
  }
}

/**
 * nothing is marked or replicated: the writer does that; the claim is checked
 * as the lease's hold would, so a serve with another --address is refused here
 * too; its own gone predecessor is recovered now, off the takeover's path
 */
async function followV3Datastore(
  config: V3DatastoreConfig,
  repoDir: string,
  ownerCheck: V3OwnerCheck | undefined,
  signal?: AbortSignal,
): Promise<void> {
  repoState().serveFollowerCopies.add(handleKey(repoDir, config));
  // a restore that fails here leaves the copy read as it was, so serve still
  // boots; its feed is not followed until a tick's refresh restores it
  await ensureV3CopyCurrent(repoDir, config, "read", {
    following: true,
    // later follows are a tick's, whose refresh restores
    mayTrail: !repoState().serveTeams.has(resolve(config.path)),
    ...(signal === undefined ? {} : { signal }),
  });
  const handle = v3DatastoreFor(repoDir, config);
  const refusal = claimRefusal(
    handle.commitStore.owner(),
    ownerCheckOf(config, ownerCheck),
  );
  if (refusal !== undefined) throw refusal;
  await recoverOwnPredecessor(handle, repoDir);
  // Holding no lease, this process must commit nothing from here on, before
  // serve's leadership names the leader: a partition that never saw a fence
  // would take an unfenced commit.
  const key = resolve(config.path);
  if (!repoState().serveTeams.has(key)) {
    repoState().serveTeams.set(key, () => undefined);
  }
}

/**
 * serve's hold is remembered, so a later hold in the same process is serve's
 * too and its commits check the claim again whenever the fence moves
 */
function refuseUnlessOwner(
  config: V3DatastoreConfig,
  repoDir: string,
  ownerCheck: V3OwnerCheck | undefined,
): void {
  const datastore = resolve(config.path);
  const check = ownerCheckOf(config, ownerCheck);
  // A claimer changes the claim whatever it says, so it never reads it: a
  // row that cannot be read still lets `datastore release` remove it.
  const refusal = check.as === "claimer" ? undefined : claimRefusal(
    v3DatastoreFor(repoDir, config).commitStore.owner(),
    check,
  );
  if (refusal !== undefined) throw withStrandedOutbox(refusal, config, repoDir);
  if (check.as === "serve") {
    repoState().serveHolds.set(datastore, {
      address: check.address,
      verifiedFence: v3WriterFence(config.path),
    });
  }
}

function ownerCheckOf(
  config: V3DatastoreConfig,
  ownerCheck: V3OwnerCheck | undefined,
): V3OwnerCheck {
  const serve = repoState().serveHolds.get(resolve(config.path));
  return ownerCheck ??
    (serve !== undefined
      ? { as: "serve", address: serve.address }
      : { as: "writer" });
}

/**
 * a retake or a move of the lease is the only way a claim can change under
 * serve's hold, so check again only when the fence moved since it last named
 * serve
 */
function assertServeStillOwner(datastorePath: string, key: string): void {
  const serve = repoState().serveHolds.get(resolve(datastorePath));
  if (serve === undefined) return;
  const fence = v3WriterFence(datastorePath);
  if (fence === undefined || fence === serve.verifiedFence) return;
  const handle = repoState().opened.get(key);
  if (handle === undefined) return;
  const refusal = claimRefusal(handle.commitStore.owner(), {
    as: "serve",
    address: serve.address,
  });
  if (refusal !== undefined) {
    logger
      .error`The v3 datastore at ${datastorePath} is now claimed by ${refusal.owner.address}: this serve writes nothing to it until it is restarted with that --address, or the claim is released`;
    throw refusal;
  }
  serve.verifiedFence = fence;
}

/**
 * only a replicated checkout has an outbox of its own: on a shared filesystem
 * datastore the claim's own hold lands them before the claim. The command
 * itself still changed nothing
 */
function withStrandedOutbox(
  refusal: DatastoreClaimedError,
  config: V3DatastoreConfig,
  repoDir: string,
): DatastoreClaimedError {
  if (!v3ReplicatesAt(config.path)) return refusal;
  const outbox = v3OutboxPath(v3CommitsDbPath(config.path, repoDir));
  const pending = countPendingOutboxEntries(outbox);
  if (pending === 0) return refusal;
  const commits = pending === 1 ? "1 commit" : `${pending} commits`;
  const stranded = `This checkout also holds ${commits} an earlier ` +
    "command on it made that never reached the datastore. They stay in " +
    `${outbox}: they land if the claim is released and a command runs in ` +
    "this checkout directly, and they are not sent through serve. To keep " +
    "them, release the claim with 'swamp datastore release', run a command " +
    "in this checkout, then claim again; or redo the work through serve.";
  return markErrorPaths(
    new DatastoreClaimedError(
      refusal.owner,
      [refusal.detail, stranded].filter((part) => part !== undefined)
        .join(" "),
      refusal.wayOut,
    ),
    [outbox],
  );
}

function claimRefusal(
  owner: DatastoreOwner | undefined,
  check: V3OwnerCheck,
): DatastoreClaimedError | undefined {
  if (owner === undefined) return undefined;
  switch (check.as) {
    case "claimer":
      return undefined;
    case "writer":
      return new DatastoreClaimedError(owner);
    case "serve":
      if (check.address !== undefined && owner.isAddress(check.address)) {
        return undefined;
      }
      return new DatastoreClaimedError(
        owner,
        check.address === undefined
          ? "This serve was started without --address, so it cannot write as the owner."
          : `This serve's --address is ${
            normalizeOwnerAddress(check.address)
          }, not the owner's.`,
        `Start the owner serve with --address ${owner.address}, or ` +
          "release the claim with 'swamp datastore release'.",
      );
  }
}

/** a hold that was lost records nothing: its sidecar is the new writer's now */
async function recordWriterCheckout(
  datastorePath: string,
  repoDir: string,
): Promise<void> {
  assertV3WriterCurrent(datastorePath);
  const fence = v3WriterFence(datastorePath);
  if (fence === undefined) return;
  const datastore = resolve(datastorePath);
  const canonical = await canonicalPath(repoDir);
  const recorded = repoState().recordedCheckouts.get(datastore);
  if (recorded?.fence === fence && recorded.repoDir === canonical) return;
  const sidecar = writerCheckoutPath(datastorePath);
  // a bucket datastore's local root has no _control/ of its own until this
  // first write
  await Deno.mkdir(dirname(sidecar), { recursive: true });
  const local = await localProcess();
  await atomicWriteTextFile(
    sidecar,
    JSON.stringify({
      repoDir: canonical,
      hostname: Deno.hostname(),
      pid: local.pid,
      process: local.identity,
      fence,
    }),
  );
  repoState().recordedCheckouts.set(datastore, { repoDir: canonical, fence });
  if (!repoState().retakeListening) {
    repoState().retakeListening = true;
    // serve's retake writes the checkout under its new fence, so readers there
    // stay out
    onV3HoldRetaken(async (path, retaken) => {
      const previous = repoState().recordedCheckouts.get(resolve(path));
      if (previous === undefined || previous.fence === retaken) return;
      await recordWriterCheckout(path, previous.repoDir);
    });
  }
}

/**
 * a recovery that fails names the marker, so a user can clear it when the
 * failure persists
 */
function recoverAndMark(
  config: V3DatastoreConfig,
  repoDir: string,
  options: { readonly sections?: boolean } = {},
): Promise<void> {
  return withSpan(
    "swamp.datastore.v3.recover_and_mark",
    {},
    () => recoverAndMarkTraced(config, repoDir, options),
  );
}

async function recoverAndMarkTraced(
  config: V3DatastoreConfig,
  repoDir: string,
  options: { readonly sections?: boolean },
): Promise<void> {
  // what a writer that died left in the outbox lands first, so the
  // interrupted-writer recovery keeps the files its commits own; failures name
  // the outbox, not the marker
  const handle = await withSpan(
    "swamp.datastore.v3.recover_and_mark.open",
    {},
    () => Promise.resolve(v3DatastoreFor(repoDir, config)),
  );
  const fence = v3WriterFence(config.path);
  if (fence !== undefined) {
    await withSpan(
      "swamp.datastore.v3.recover_and_mark.outbox",
      {},
      () => recoverV3Outbox(handle, fence),
    );
  }
  try {
    await withSpan(
      "swamp.datastore.v3.recover_and_mark.interrupted_writer",
      {},
      () =>
        recoverInterruptedWriter(handle, repoDir, {
          holdsWriterLock: true,
          landFinished: (instance) =>
            landFinishedWrites(config, handle, repoDir, instance),
        }),
    );
  } catch (error) {
    // cut off from the storage, the recovery is retried by the next command;
    // the hold gives the failure its code
    if (!(error instanceof UserError) && isNetworkFailure(error)) throw error;
    // serve refused its reads past the client's wait: the marker stays and the
    // next command resumes
    if (refusedByServe(error)) {
      throw new ReadModelCatchUpUnreachableError(error as Error);
    }
    // a stopped command: the marker stays, so the next command resumes
    if (commandStopSignal().aborted) throw error;
    const markerPath = markerPathOfRecoveryError(error) ??
      writerMarkerPath(repoDir);
    const recoveryError = markErrorPaths(
      new UserError(
        `Recovering ${repoDir} after a swamp process ended without finishing ` +
          `its v3 datastore writes failed: ${
            errorMessage(error).replace(/\.+$/, "")
          }. Fix the cause and run the command again. To give up the recovery ` +
          `and keep the checkout's files as they are, delete ${markerPath}.`,
        RECOVERY_FAILED_CODE,
      ),
      [repoDir, markerPath],
    );
    recoveryError.cause = error;
    throw recoveryError;
  }
  // other processes' markers stay: their writers may yet leave uncommitted
  // files; an unreadable one was recovered above
  if (!await holdsOwnWriterMarker(repoDir)) {
    await writeWriterMarker(repoDir, {
      commits: handle.commitWriterInstance,
      ...(options.sections === true ? { sections: true } : {}),
    });
  }
}

/** a live holder ends soon or keeps the behavior for long; neither is waited out */
const FINISHED_WRITE_LOCK_WAIT_MS = 1_000;
/** once one is held the marker is deferred anyway, so the rest barely wait */
const FINISHED_WRITE_LOCK_WAIT_AFTER_HELD_MS = 50;

async function lockForLanding(
  config: V3DatastoreConfig,
  partition: PartitionKey,
  maxWaitMs: number,
): Promise<(() => Promise<void>) | undefined> {
  const key = leaseLockKeyOfPartition(partition);
  if (key === undefined) return undefined;
  const options = { maxWaitMs };
  let lock: DistributedLock | undefined;
  if (serveUpstreamAt(config.path) !== undefined) {
    if (serveOfflineAt(config.path) !== undefined) return undefined;
    // an explicit lease this checkout holds already covers the commit
    if (heldServeLeaseOf(config.path, partition) !== undefined) {
      return () => Promise.resolve();
    }
    lock = createServeLock(config.path, {
      ...options,
      lockKey: key,
      root: config.path,
    });
  } else {
    lock = new FileLock(config.path, {
      ...options,
      lockKey: config.namespace ? `${config.namespace}/${key}` : key,
      fairQueue: true,
      contentionLogLevel: "debug",
    });
  }
  if (lock === undefined) return undefined;
  try {
    await lock.acquire();
  } catch (error) {
    if (
      error instanceof LockTimeoutError ||
      error instanceof ServeUnreachableError
    ) {
      return undefined;
    }
    throw error;
  }
  const held = lock;
  return () => held.release();
}

/** false when a behavior's lock was held, so its versions wait for a later command */
async function landFinishedWrites(
  config: V3DatastoreConfig,
  handle: V3Datastore,
  repoDir: string,
  instance: string,
  options: LandFinishedWritesOptions = {},
): Promise<boolean> {
  let waitMs = FINISHED_WRITE_LOCK_WAIT_MS;
  const outcome = await handle.landFinishedWrites?.(
    instance,
    async (partition) => {
      const release = await lockForLanding(config, partition, waitMs);
      if (release === undefined) {
        waitMs = FINISHED_WRITE_LOCK_WAIT_AFTER_HELD_MS;
      }
      return release;
    },
    options,
  );
  if (outcome === undefined) return true;
  if (outcome.landed > 0) {
    logger
      .info`Committed ${outcome.landed} data version(s) an interrupted command had finished writing in ${repoDir}`;
  }
  return !outcome.deferred;
}

/**
 * a read-only command commits what a killed one finished, except through serve,
 * where it would commit under its reader's token, and on a serve team's node,
 * where a lease it took would move the lead
 */
async function landFinishedWhileReading(
  config: V3DatastoreConfig,
  repoDir: string,
  handle: V3Datastore,
  instance: string,
): Promise<boolean> {
  const replicated = landsOnReplicaWhileReading(config, repoDir);
  if (
    !(replicated || takesCommitSections(config, {})) ||
    claimRefusal(
        handle.commitStore.owner(),
        ownerCheckOf(config, undefined),
      ) !== undefined
  ) {
    return false;
  }
  if (replicated) {
    return await landFinishedOnReplica(config, repoDir, handle, instance);
  }
  let release: V3WriterLockRelease;
  try {
    release = await acquireV3WriterLock(config.path, {
      maxWaitMs: 0,
      fenceStore: handle,
    });
  } catch (error) {
    if (error instanceof V3WriterBusyError) return false;
    throw error;
  }
  try {
    const fence = v3WriterFence(config.path);
    if (fence !== undefined) await recoverV3Outbox(handle, fence);
    return await landFinishedWrites(config, handle, repoDir, instance);
  } finally {
    await release({ clean: false });
  }
}

function landsOnReplicaWhileReading(
  config: V3DatastoreConfig,
  repoDir: string,
): boolean {
  return v3ReplicatesAt(config.path) &&
    serveUpstreamAt(config.path) === undefined &&
    !repoState().serveTeams.has(resolve(config.path)) &&
    !repoState().serveFollowerCopies.has(handleKey(repoDir, config)) &&
    // never joins, and so never ends, a hold this process already has
    !holdsV3WriterLock(config.path) &&
    ownerCheckOf(config, undefined).as === "writer";
}

/**
 * tried before the lease is taken, so a behavior a live run holds costs no
 * lease; long enough to clear the lock the killed run itself left
 */
async function finishedBehaviorsFree(
  config: V3DatastoreConfig,
  handle: V3Datastore,
  instance: string,
): Promise<boolean> {
  for (const partition of handle.finishedWritePartitions?.(instance) ?? []) {
    const release = await lockForLanding(
      config,
      partition,
      FINISHED_WRITE_LOCK_WAIT_MS,
    );
    if (release === undefined) return false;
    await release();
  }
  return true;
}

/**
 * the dead writer's records and marker go only after this returns true, once
 * the replica confirmed: until then the next command tries again
 */
async function landFinishedOnReplica(
  config: V3DatastoreConfig,
  repoDir: string,
  handle: V3Datastore,
  instance: string,
): Promise<boolean> {
  if (!await finishedBehaviorsFree(config, handle, instance)) return false;
  const datastore = resolve(config.path);
  const deadlineMs = v3SyncDeadlineMs();
  const deadlineAt = Date.now() + deadlineMs;
  const left = () => deadlineAt - Date.now();
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new V3ReplicationError(
          `it did not finish within ${Math.round(deadlineMs / 1000)}s`,
        ),
      ),
    deadlineMs,
  );
  const watch = watchStorageDuringSync(datastore, [handle], false);
  const signal = AbortSignal.any([
    deadline.signal,
    commandStopSignal(),
    ...(watch.signal === undefined ? [] : [watch.signal]),
  ]);
  let release: V3WriterLockRelease | undefined;
  let replication: ReplicationHandle | undefined;
  try {
    release = await acquireV3WriterLock(config.path, {
      maxWaitMs: 0,
      fenceStore: handle,
    });
    announceRecovery(handle);
    await ensureV3CopyCurrent(repoDir, config, "write", { signal });
    const fence = v3WriterFence(config.path);
    if (fence === undefined) return false;
    await handle.raiseWriterFence(fence);
    // again, on the copy the lease made current
    if (
      claimRefusal(
        handle.commitStore.owner(),
        ownerCheckOf(config, undefined),
      ) !== undefined
    ) {
      return false;
    }
    await recordWriterCheckout(config.path, repoDir);
    await recoverV3Outbox(handle, fence);
    const key = handleKey(repoDir, config);
    await prepareV3WriterLineage(copyOf(repoDir, config), fence, {
      restored: repoState().restoredCopies.has(key),
    });
    repoState().restoredCopies.delete(key);
    replication = await acquireV3Replication(
      handle.commitsDbPath,
      config.path,
      fence,
    );
    signal.throwIfAborted();
    // a landing the replica has no time to confirm is left to a later command
    if (replication === undefined || left() < deadlineMs / 4) return false;
    const landed = await landFinishedWrites(config, handle, repoDir, instance, {
      keepRecords: true,
      signal,
    });
    // also when nothing landed now: an earlier try may be unconfirmed
    await syncAndPublish(datastore, replication, [handle], left(), signal);
    await boundedLineageCollections(Math.max(0, left()));
    return landed;
  } catch (error) {
    if (error instanceof V3WriterBusyError) return false;
    logger
      .warn`Data an interrupted command had finished writing in ${repoDir} could not be committed yet; the next command tries again: ${
      errorMessage(error)
    }`;
    return false;
  } finally {
    clearTimeout(timer);
    const unreachable = watch.stop() || signal.aborted;
    await replication?.release().catch((error) => {
      logger.debug`Releasing the replication of ${datastore} failed: ${error}`;
    });
    const releaseLease = release;
    if (releaseLease !== undefined) {
      await boundedRelease(
        () => releaseLease({ clean: false }),
        unreachable
          ? repoState().teardownTiming.releaseBoundMs
          : SHUTDOWN_RELEASE_BOUND_MS,
      );
      // a writer of this process that joined the lease keeps the record
      if (!holdsV3WriterLock(config.path)) {
        await removeOwnWriterCheckout(config.path);
      }
    }
  }
}

/**
 * checkouts sharing the datastore's commits.db share its outbox, so recover
 * once per fence per store
 */
async function recoverV3Outbox(
  handle: V3Datastore,
  fence: number,
): Promise<void> {
  const store = resolve(handle.commitsDbPath);
  if (repoState().outboxRecoveredAt.get(store) === fence) return;
  // a serve-mode checkout lands its entries through serve, never only in its
  // copy of serve's log
  const upstream = handle.serveUpstreamStore;
  // the bind's renewal went unanswered or found no leader: this command goes
  // offline, so what the outbox holds waits for the next that reaches serve
  if (upstream !== undefined && bindRenewalUnanswered(handle.datastorePath)) {
    logger
      .debug`Serve did not answer this command's lease renewal; a later command lands this checkout's outbox`;
    return;
  }
  try {
    await recoverCommitOutbox(
      upstream === undefined ? handle : {
        ...handle,
        commitStore: upstream,
        // what the checkout queued offline is flushed here, under the writer
        // hold: read-only commands never flush
        ...(handle.offlineFlushPort !== undefined
          ? { offline: handle.offlineFlushPort }
          : {}),
      },
      {
        fence,
        writer: handle.writer,
        ...(upstream !== undefined ? { forwarded: true } : {}),
      },
    );
  } catch (error) {
    // serve unreachable: what the outbox holds waits for the next command that
    // reaches it; the writer hold's catch-up decides whether this one works
    // offline or is refused
    if (upstream !== undefined && error instanceof ServeUnreachableError) {
      logger
        .debug`Could not reach serve to land this checkout's outbox; a later command lands it: ${error}`;
      return;
    }
    throw error;
  }
  repoState().outboxRecoveredAt.set(store, fence);
  await refreshRefusedDefinitions(handle);
}

/**
 * which creates were refused for good, and whether data of theirs landed, by
 * this checkout's own copy: serve is never asked. A definition the log has had
 * is not refused, so one deleted since is never taken for one
 */
async function refreshRefusedDefinitions(handle: V3Datastore): Promise<void> {
  const { namespace, commitStore, outbox } = handle;
  const ids = new Set<string>();
  const withoutData = new Set<string>();
  const known: string[] = [];
  for (const { id, kind, type } of await outbox.refusedCreates(namespace)) {
    if (kind !== "refused") continue;
    const landed = async (partition: PartitionKey) =>
      (await commitStore.head(namespace, partition)).seq > 0;
    if (await landed(partitionOf({ kind: "definition", id }))) {
      known.push(id);
      continue;
    }
    ids.add(id);
    // without its type its data cannot be looked for, and is left out too
    if (
      type === undefined || !await landed(PartitionKey.forModel(type, id))
    ) withoutData.add(id);
  }
  setRefusedDefinitions(handle.repoDir, { ids, withoutData });
  if (known.length > 0) await outbox.forgetRefusedCreates(namespace, known);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * a reader in that same checkout must not catch up while the writer runs: its
 * files are newer than its last commit, and replaying older commits over them
 * would undo its work
 */
function writerCheckoutPath(datastorePath: string): string {
  return join(datastorePath, "_control", "writer.checkout.json");
}

interface WriterCheckoutRecord {
  readonly repoDir: string;
  readonly hostname: string;
  readonly pid: number;
  readonly process?: ProcessIdentity;
  readonly fence?: number;
}

async function readWriterCheckout(
  datastorePath: string,
): Promise<WriterCheckoutRecord | undefined> {
  try {
    const value = JSON.parse(
      await Deno.readTextFile(writerCheckoutPath(datastorePath)),
    );
    if (
      typeof value?.repoDir !== "string" ||
      typeof value?.hostname !== "string" || !Number.isSafeInteger(value?.pid)
    ) {
      return undefined;
    }
    const process = parseProcessIdentity(value.process);
    return {
      repoDir: value.repoDir,
      hostname: value.hostname,
      pid: value.pid,
      ...(process !== undefined ? { process } : {}),
      ...(Number.isSafeInteger(value.fence) ? { fence: value.fence } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * removes the sidecar only when it is still this process's record at the fence
 * it wrote it with; a writer that took over wrote its own
 */
async function removeOwnWriterCheckout(datastorePath: string): Promise<void> {
  const datastore = resolve(datastorePath);
  const mine = repoState().recordedCheckouts.get(datastore);
  if (mine === undefined) return;
  repoState().recordedCheckouts.delete(datastore);
  try {
    const recorded = await readWriterCheckout(datastorePath);
    if (
      recorded !== undefined && recorded.fence === mine.fence &&
      isThisProcess(recorded, await localProcess())
    ) {
      await Deno.remove(writerCheckoutPath(datastorePath));
    }
  } catch {
    // Gone already: nothing to remove.
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * protects the writer while it runs, whatever its TTL, and until a higher fence
 * fences it when this process cannot judge it; a released fence keeps the
 * protection until a new writer raises its fence
 */
async function anotherProcessWritesCheckout(
  repoDir: string,
  datastorePath: string,
): Promise<WriterCheckoutRecord | undefined> {
  const recorded = await readWriterCheckout(datastorePath);
  if (
    recorded === undefined || recorded.repoDir !== await canonicalPath(repoDir)
  ) {
    return undefined;
  }
  const local = await localProcess();
  // This process's own sidecar, known by the fence it wrote it with: never
  // judged by liveness, which may not place this process when its boot id
  // cannot be read.
  if (isOwnWriterCheckout(datastorePath, recorded, local)) return undefined;
  // Judged before the lease is read: a gone writer's sidecar costs no read
  // of the lease's records.
  if (!mayBeAnotherWriter(recorded, local)) return undefined;
  const holder = await v3WriterLeaseHolder(datastorePath);
  if (holder === null) return undefined;
  const writes = recorded.fence === undefined
    ? legacyWriterWritesCheckout(recorded, holder)
    : holder.fence === recorded.fence;
  return writes ? recorded : undefined;
}

/**
 * no lease is read: a process that never opened a bucket datastore cannot read
 * its lease, and an unknown or gone writer never refuses anything
 */
export async function liveWriterOfCheckout(
  repoDir: string,
  datastorePath: string,
): Promise<number | undefined> {
  const recorded = await readWriterCheckout(datastorePath);
  if (
    recorded === undefined || recorded.process === undefined ||
    recorded.repoDir !== await canonicalPath(repoDir)
  ) {
    return undefined;
  }
  const local = await localProcess();
  if (isOwnWriterCheckout(datastorePath, recorded, local)) return undefined;
  const verdict = judgeRecordedProcess(
    { pid: recorded.pid, process: recorded.process },
    local,
  );
  return verdict === "alive" ? recorded.pid : undefined;
}

function isOwnWriterCheckout(
  datastorePath: string,
  recorded: WriterCheckoutRecord,
  local: LocalProcess,
): boolean {
  const mine = repoState().recordedCheckouts.get(resolve(datastorePath));
  return mine !== undefined && recorded.fence === mine.fence &&
    isThisProcess(recorded, local);
}

/**
 * by pid and identity, whatever the hostname is now; a record without an
 * identity, or one this kernel cannot place, by pid and hostname
 */
function isThisProcess(
  recorded: WriterCheckoutRecord,
  local: LocalProcess,
): boolean {
  if (recorded.pid !== local.pid) return false;
  const verdict = recorded.process === undefined
    ? "unknown"
    : judgeRecordedProcess(
      { pid: recorded.pid, process: recorded.process },
      local,
    );
  if (verdict !== "unknown") return verdict === "alive";
  return recorded.hostname === hostnameOf(local);
}

function mayBeAnotherWriter(
  recorded: WriterCheckoutRecord,
  local: LocalProcess,
): boolean {
  if (recorded.fence === undefined) {
    return !(recorded.pid === local.pid &&
      recorded.hostname === hostnameOf(local));
  }
  const verdict = judgeRecordedProcess(
    {
      pid: recorded.pid,
      ...(recorded.process !== undefined ? { process: recorded.process } : {}),
    },
    local,
  );
  if (verdict === "gone") return false;
  // This process's own record: it is the writer, not another.
  return !(verdict === "alive" && recorded.pid === local.pid);
}

/**
 * a sidecar from before identities, judged by the lease record of the same
 * process: on this host by its pid, else within its TTL
 */
function legacyWriterWritesCheckout(
  recorded: WriterCheckoutRecord,
  holder: V3WriterLeaseHolder,
): boolean {
  const record = holder.record;
  if (
    record === undefined || record.pid !== recorded.pid ||
    record.hostname !== recorded.hostname ||
    (recorded.pid === Deno.pid && recorded.hostname === Deno.hostname())
  ) {
    return false;
  }
  if (holder.process === "gone") return false;
  return holder.process === "alive" || holder.state === "held";
}

/**
 * catches the read model up first, so the context reads every commit made
 * before it opened; fetchForeignContent replaces the v2 sync service's fetcher
 * since builders spread this config after it
 */
export async function v3RepositoryFactoryConfig(
  repoDir: string,
  config: V3DatastoreConfig,
  options: {
    readonly managedConfig?: boolean;
    readonly readOnly?: boolean;
    /** the marker's repoId, which a solo view is keyed on with its location */
    readonly repoId?: string;
  } = {},
): Promise<
  Pick<
    RepositoryFactoryConfig,
    | "commitLog"
    | "catalogStore"
    | "unreadableContent"
    | "fetchForeignContent"
    | "hydrateFile"
    | "refusedCreates"
  >
> {
  if (
    options.managedConfig === true &&
    !datastoreKeyFilter(config.directories, config.exclude)(
      "config/upstream_extensions.json",
    )
  ) {
    throw new UserError(
      "managedConfig needs the datastore's config tier, but the datastore's " +
        "`directories` or `exclude` leave `config` out, so nothing in it " +
        "would be committed. Add `config` to `directories`, or turn " +
        "managedConfig off.",
    );
  }
  // Before recovery and catch-up, which would write into the checkout.
  await refuseUnsafeV3Checkout(repoDir, config);
  // a checkout that holds records never joins: refused before its copy is
  // restored or its read model opens
  await assertV3CheckoutJoinable(repoDir, config.namespace);
  // a sectioned writer holds the lease only while it commits, but writes this
  // checkout for the whole command
  const writer = holdsV3WriterLock(config.path) ||
    repoState().sectionedWriters.has(handleKey(repoDir, config));
  // a reader's copy is made current first, unless another process writes this
  // checkout: that writer keeps it current
  if (
    !writer && v3ReplicatesAt(config.path) &&
    await anotherProcessWritesCheckout(repoDir, config.path) !== undefined
  ) {
    repoState().currentCopies.add(handleKey(repoDir, config));
  } else if (!writer) {
    try {
      await ensureV3CopyCurrent(repoDir, config, "read");
    } catch (error) {
      // cut off from the replica's storage, the reader changed nothing, and the
      // next command makes its copy current
      if (
        error instanceof Error && !(error instanceof UserError) &&
        isNetworkFailure(error)
      ) {
        throw new ReadModelCatchUpUnreachableError(error);
      }
      throw error;
    }
  }
  let handle = v3DatastoreFor(repoDir, config);
  // before the recovery and catch-up: a projection another view built (a serve
  // copy of another token, address or namespace, or the solo log) is rebuilt
  // from this one first
  await withSpan(
    "swamp.datastore.v3.open.align_view",
    {},
    () =>
      alignCheckoutView(
        repoDir,
        handle,
        checkoutViewOf(
          config.path,
          config.namespace ?? "",
          handle.serveCopyId,
          handle.servePrincipal,
          { repoDir, repoId: options.repoId },
        ),
        // a sectioned writer between commits holds no lease: it takes one to
        // rebuild
        {
          holdsWriterLock: holdsV3WriterLock(config.path),
          liveWriterOf: (path) => liveWriterOfCheckout(repoDir, path),
        },
      ),
  );
  // in a checkout another process writes its files are already newest, so
  // catching up would replay older commits over them; a writer catches up once,
  // so a context opened mid-command cannot replay over its rewrites
  if (!writer) {
    // a read-only command recovers a checkout whose writer ended without
    // tearing down, when it can take the writer lock; a failed recovery leaves
    // the marker for the next command and the read goes on
    try {
      await recoverInterruptedWriter(handle, repoDir, {
        holdsWriterLock: false,
        landFinished: (instance) =>
          landFinishedWhileReading(config, repoDir, handle, instance),
      });
    } catch (error) {
      logger
        .warn`Recovering ${repoDir} after an interrupted v3 writer failed; the next command retries: ${error}`;
    }
    // a restore the recovery ran that failed midway closed the store
    if (handle.commitStore.closed) {
      await ensureV3CopyCurrent(repoDir, config, "read");
      handle = v3DatastoreFor(repoDir, config);
    }
  }
  const otherWriter = writer && caughtUpWriters.has(handle)
    ? undefined
    : await anotherProcessWritesCheckout(repoDir, config.path);
  if (writer && caughtUpWriters.has(handle)) {
    // Caught up when this process's first context opened.
  } else if (otherWriter === undefined) {
    if (writer) await prewarmBeforeFirstCatchUp(repoDir, handle);
    if (
      writer && caughtUpFromServe.has(handle) &&
      handle.catchUpReadModel !== undefined
    ) {
      caughtUpFromServe.delete(handle);
      await handle.catchUpReadModel();
    } else {
      await handle.catchUp();
    }
    if (writer) caughtUpWriters.add(handle);
  } else {
    // the writer's files are newest only once the read model is complete; until
    // then a catch-up is in progress or cut short, so wait for it, bounded by
    // the lock timeout, and finish it if cut short
    await handle.catchUpUnlessComplete(
      resolveLockTimeoutMs(),
      otherWriter.pid,
    );
  }
  // after the recovery and catch-up, which change what is refused and what landed
  await refreshRefusedDefinitions(handle);
  const unreadableContent = unreadableContentLookup(repoDir, handle.readModel);
  const lazy = repoState().lazyCheckouts.get(handleKey(repoDir, config))?.lazy;
  const hydrateOwed = lazy !== undefined ? v3OwedFileHook(lazy) : undefined;
  return {
    // a model data file the read model owes is written when first read
    ...(hydrateOwed !== undefined ? { hydrateFile: hydrateOwed } : {}),
    commitLog: (markDirty, runRepo) =>
      handle.engineFor(markDirty, runRepo, {
        readOnly: options.readOnly === true,
        heldByServe: () => repoState().serveHolds.has(resolve(config.path)),
      }),
    catalogStore: handle.catalogStore,
    refusedCreates: refusedCreateRecovery(handle, {
      offline: () => serveOfflineAt(config.path) !== undefined,
      refresh: () => refreshRefusedDefinitions(handle),
    }),
    // a read of a record the read model could not materialise fails loudly
    unreadableContent,
    // another namespace's row is read from its own cache root in this checkout,
    // never from this namespace's
    fetchForeignContent: v3ForeignContentFetcher(
      repoDir,
      config,
      unreadableContent,
      hydrateOwed,
    ),
  };
}

export const V3_RESERVED_NAMESPACE_CODE = "datastore_v3_reserved_namespace";

/**
 * a writer far behind its store (a standby taking over, a copy restored or
 * seeded behind) reads the files its catch-up walks first, as a recovery does
 */
export async function prewarmBeforeFirstCatchUp(
  repoDir: string,
  handle: V3Datastore,
): Promise<void> {
  await prewarmForBacklog({
    head: handle.commitStore.highWaterMark().cursor,
    applied: handle.readModel.cursor(),
    complete: handle.readModel.isComplete(),
    paths: [
      handle.commitsDbPath,
      join(readModelStateDir(repoDir), READ_MODEL_STATE_FILE),
      v3CatalogPath(repoDir),
    ],
  });
}

/**
 * a reserved namespace's cache root is a directory swamp keeps its own files
 * in, and subdirectories linking out of their cache root would fail every
 * catch-up
 */
async function refuseUnsafeV3Checkout(
  repoDir: string,
  config: V3DatastoreConfig,
): Promise<void> {
  const namespace = config.namespace ?? "";
  if (namespace !== "" && isReservedNamespaceName(namespace)) {
    throw new UserError(
      reservedV3NamespaceMessage(namespace),
      V3_RESERVED_NAMESPACE_CODE,
    );
  }
  await assertV3CacheSubdirsContained(repoDir, namespace, config.directories);
}

function keepsMarker(repoDir: string): boolean {
  return repoState().keepMarkers ||
    repoState().keptMarkers.has(resolve(repoDir));
}

/**
 * it holds a current writer lease, and while replicating its copy is current;
 * only then may it rebuild the checkout
 */
function writesCurrentCopy(key: string, handle: V3Datastore): boolean {
  if (!holdsV3WriterLock(handle.datastorePath)) return false;
  try {
    assertV3WriterCurrent(handle.datastorePath);
  } catch {
    return false;
  }
  // A takeover the renewal has not noticed yet shows in the store's fence.
  const fence = v3WriterFence(handle.datastorePath);
  const stored = handle.writerFence();
  if (stored !== undefined && (fence === undefined || stored > fence)) {
    return false;
  }
  return !v3ReplicatesAt(handle.datastorePath) ||
    repoState().currentCopies.has(key);
}

/**
 * what it would confirm replicates with the next write in this checkout, so the
 * command does not wait for it
 */
export const UNREACHABLE_SYNC_DEADLINE_MS = 1_000;

/** a sync that answers sooner, as a healthy one does, is never probed */
export const STORAGE_PROBE_GRACE_MS = 2_000;

/**
 * one that cannot finish leaves the lease to expire by its TTL, as a release
 * that fails does
 */
export const UNREACHABLE_RELEASE_BOUND_MS = 1_000;

/**
 * within what the shutdown deadline has left: a slow bucket otherwise holds it
 * behind a renewal in flight and then its own write; one that misses leaves the
 * lease to expire by its TTL
 */
export const SHUTDOWN_RELEASE_BOUND_MS = 5_000;
// a larger checkout's walk resumes over later commands
const TOMBSTONED_WALK_BUDGET_MS = 2_000;

export function setV3TeardownTimingForTesting(
  timing:
    | {
      probeGraceMs: number;
      releaseBoundMs: number;
      closingCompactionBudgetMs?: number;
    }
    | undefined,
): void {
  repoState().teardownTiming = timing ?? {
    probeGraceMs: STORAGE_PROBE_GRACE_MS,
    releaseBoundMs: UNREACHABLE_RELEASE_BOUND_MS,
  };
}

/** A content hash no chunk has, for a probe that only needs an answer. */
const PROBE_HASH = "0".repeat(64);

/**
 * aborts signal when the storage cannot be reached, so the sync is given up as
 * a definite failure instead of waiting out its deadline; nothing is watched
 * when storage is already known unreachable
 */
function watchStorageDuringSync(
  datastore: string,
  handles: readonly V3Datastore[],
  known: boolean,
): { readonly signal?: AbortSignal; stop(): boolean } {
  const handle = handles.find((h) => resolve(h.datastorePath) === datastore);
  if (known || handle === undefined) return { stop: () => false };
  const controller = new AbortController();
  const probe = new AbortController();
  let found = false;
  const timer = setTimeout(() => {
    handle.storage.has(
      storageNamespaceOf(
        handle.namespace === ""
          ? SOLO_NAMESPACE
          : restoreNamespace(handle.namespace),
      ),
      [PROBE_HASH],
      probe.signal,
    ).then(
      () => {},
      (error) => {
        if (!isNetworkFailure(error)) return;
        found = true;
        controller.abort(
          new Error(
            `the datastore's storage could not be reached: ${
              errorMessage(error)
            }`,
            { cause: error },
          ),
        );
      },
    );
  }, repoState().teardownTiming.probeGraceMs);
  return {
    signal: controller.signal,
    stop: () => {
      clearTimeout(timer);
      probe.abort();
      return found;
    },
  };
}

/**
 * with the storage unreachable a release can only fail, and at serve's shutdown
 * a slow bucket must not hold the process past its deadline; one that misses
 * leaves the lease to expire by its TTL
 */
async function boundedRelease(
  release: () => Promise<void>,
  boundMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running = release().catch((error) => {
    logger
      .debug`A bounded v3 writer lease release failed; the lease expires on its own: ${error}`;
  });
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logger
        .debug`Not waiting longer for a v3 writer lease release; the lease expires on its own`;
      resolve();
    }, boundMs);
  });
  try {
    await Promise.race([running, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * the original failure stays the error reported; a release that fails too, as
 * one cut off from the storage does, is logged and the lease expires by its TTL
 */
async function releaseAfterFailure(
  release: () => Promise<void>,
  failure: unknown,
): Promise<void> {
  try {
    await release();
  } catch (error) {
    logger
      .warn`Releasing the v3 writer lease after a failure also failed; it expires on its own: ${error} (the failure: ${failure})`;
  }
}

/**
 * a clean end leaves dirty only the names of outbox entries not found landed;
 * never fails the teardown, as a name left dirty only widens a later recovery
 */
async function releaseDirtyNames(
  handle: V3Datastore,
  checkout: string,
): Promise<void> {
  try {
    if (!await holdsOwnWriterMarker(checkout)) return;
    const listing = await handle.outbox.entries();
    // an entry that cannot be read names no names to keep
    if (listing.unreadable.length > 0) return;
    const pins: DirtyNamePin[] = [];
    const keepUnits = listing.entries.map((entry) => entry.unitId);
    for (const { commit } of listing.entries) {
      const identity = commit.partition.identity;
      if (identity.kind !== "model") continue;
      for (const name of catalogNamesOfCommit(commit)) {
        pins.push({
          namespace: commit.namespace,
          type: identity.type,
          modelId: identity.id,
          name,
          partition: commit.partition.toString(),
          txnId: commit.txnId,
        });
      }
    }
    // the copy, not serve: a commit serve landed but the copy lacks only widens
    // the next recovery
    await handle.readModel.releaseDirtyNames(
      pins,
      async (pin) =>
        await handle.commitStore.landedSeq(
          pin.namespace,
          PartitionKey.parse(pin.partition),
          pin.txnId,
        ) !== undefined,
      keepUnits,
    );
  } catch (error) {
    logger
      .debug`Forgetting the catalog names ${checkout} left dirty failed; a later recovery repairs them: ${error}`;
  }
}

/**
 * a process that lost its lease, a checkout with a unit still open, or a
 * recovery that fails keeps the writer marker instead, so the next command
 * recovers. Never fails the teardown
 */
async function recoverDroppedWork(
  key: string,
  handle: V3Datastore,
  current: boolean,
  storageUnreachable: boolean,
): Promise<void> {
  const checkout = key.split("\0")[0];
  const keep = (why: string): void => {
    repoState().keptMarkers.add(checkout);
    handle.forgetDroppedWork();
    logger
      .info`Work a command dropped stays in ${checkout} until the next command recovers it: ${why}`;
  };
  if (!current) {
    keep("this process no longer holds the v3 writer lease");
    return;
  }
  if (repoState().keepMarkers) {
    // Serve's drain left runs that may still be writing between units.
    keep("runs may still be writing");
    return;
  }
  if (storageUnreachable) {
    // its replay would wait on the storage too
    keep("the datastore's storage could not be reached");
    return;
  }
  try {
    let outcome: "clean" | "busy" | "recovered" | undefined;
    try {
      outcome = await handle.recoverDroppedWork();
    } finally {
      // A recovery that ran, finished or not, may have rewritten run records.
      if (outcome === undefined || outcome === "recovered") {
        await removeStaleRunIndexes(checkout);
        await removeStaleOutputSummaries(checkout);
      }
    }
    if (outcome === "busy") {
      keep(
        `${
          handle.droppedWork()?.openUnits ?? 0
        } unit(s) of work are still open`,
      );
    }
  } catch (error) {
    keep(`its recovery failed: ${errorMessage(error)}`);
  }
}

/** never fails the command: what it leaves undone the next command resumes */
export async function followServeCompactionAtCommandEnd(
  budgetMs: number = FOLLOW_COMPACTION_BUDGET_MS,
): Promise<void> {
  await followEachWithin(repoState().opened.values(), budgetMs, {
    followsServe: (path) => serveUpstreamAt(path) !== undefined,
    offline: (path) => serveOfflineAt(path) !== undefined,
    onError: (path, error) =>
      logger
        .debug`Following serve's compaction for the copy at ${path} stopped; the next command resumes: ${error}`,
  });
}

/**
 * with the storage known unreachable nothing waits on retries that cannot
 * succeed: compaction and dropped-work recovery are left to the next command,
 * and the sync and lease releases are bounded
 */
export async function closeV3Datastores(
  options: {
    readonly storageUnreachable?: boolean;
    /** a published log must stay exactly as written until it is verified */
    readonly skipCompaction?: boolean;
  } = {},
): Promise<void> {
  // one span per close: each phase is an attribute, not a child span
  await withSpan(
    "swamp.datastore.v3.close",
    {},
    (span) =>
      closeAll(options, async (phase, fn) => {
        const started = performance.now();
        try {
          return await fn();
        } finally {
          span.setAttribute(
            `swamp.datastore.v3.close.${phase}_ms`,
            performance.now() - started,
          );
        }
      }, (counts) => span.setAttributes(counts)),
  );
}

type ClosePhase = <T>(phase: string, fn: () => Promise<T>) => Promise<T>;

async function closeAll(
  options: {
    readonly storageUnreachable?: boolean;
    readonly skipCompaction?: boolean;
  },
  timed: ClosePhase,
  count: (counts: Record<string, number>) => void,
): Promise<void> {
  // copy work a take left running must not reopen a handle after the close
  const follows = [...repoState().follows.values()];
  repoState().follows.clear();
  for (const follow of follows) {
    follow.abort.abort(new Error("the datastore is closing"));
  }
  await Promise.race([
    Promise.all(follows.map((follow) => follow.done.catch(() => {}))),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FOLLOW_CLOSE_WAIT_MS);
      Deno.unrefTimer(timer);
    }),
  ]);
  await timed(
    "feed_stop",
    () =>
      Promise.all(
        repoState().feedWatches.splice(0).map((watch) => watch.stop()),
      ),
  );
  closeServeLockClients();
  let unreachable = options.storageUnreachable === true;
  // Serve's shutdown deadline, kept for the release once the sync's turn
  // has cleared it.
  const shutdownDeadline = v3ClosingDeadline();
  const teardownSections = unreachable ? [] : await takeTeardownSections();
  const pending = repoState().releases.splice(0);
  const marked = new Set(repoState().markedCheckouts.keys());
  repoState().markedCheckouts.clear();
  repoState().sectionedWriters.clear();
  repoState().commandStartMarks.clear();
  repoState().serveHolds.clear();
  repoState().serveTeams.clear();
  repoState().serveFollowerCopies.clear();
  // offline mode lasts the command; json mode says what it queued now, after
  // its result
  reportQueuedOffline();
  // judged before the reset: a command that worked offline sweeps nothing
  const workedOffline = anyServeOffline();
  resetServeOffline();
  const entries = [...repoState().opened.entries()];
  const handles = entries.map(([, handle]) => handle);
  repoState().opened.clear();
  repoState().lazyCheckouts.clear();
  // whether each checkout that dropped work may recover it now, judged while
  // the lease and copy state are here
  const dropped = entries.flatMap(([key, handle]) =>
    handle.droppedWork() === undefined
      ? []
      : [{ key, handle, current: writesCurrentCopy(key, handle) }]
  );
  // only a writer's teardown, whose copy is current, sweeps leftovers
  for (const [key, handle] of entries) {
    if (workedOffline || !writesCurrentCopy(key, handle)) continue;
    try {
      await handle.queueLeftoverRetirements?.();
    } catch (error) {
      logger
        .debug`Could not list versions an earlier swamp left at queued numbers in ${
        key.split("\0")[0]
      }: ${error}`;
    }
    try {
      await handle.queueTombstonedRetirements?.(
        Date.now() +
          (shutdownDeadline?.remaining(TOMBSTONED_WALK_BUDGET_MS) ??
            TOMBSTONED_WALK_BUDGET_MS),
      );
    } catch (error) {
      logger
        .debug`Could not walk ${
        key.split("\0")[0]
      } for versions whose files a commit already removed: ${error}`;
    }
  }
  const retiring = entries.flatMap(([key, handle]) =>
    handle.hasQueuedRetirements?.() === true
      ? [{ key, handle, current: writesCurrentCopy(key, handle) }]
      : []
  );
  // a writer folds history the policy does not retain before it lets go of the
  // lock: compaction is the single writer's
  await timed("compact", async () => {
    for (
      const handle of unreachable || options.skipCompaction === true
        ? []
        : handles
    ) {
      const blocker = await v3CompactionBlocker(handle);
      if (blocker === "sidecar_gone") {
        logger
          .debug`Not compacting the v3 datastore at ${handle.datastorePath} at close: its Litestream sidecar is gone`;
      }
      if (blocker !== undefined) continue;
      await compactQuietly(
        handle,
        repoState().teardownTiming.closingCompactionBudgetMs ??
          CLOSING_COMPACTION_BUDGET_MS,
      );
    }
  });
  // one sync per datastore confirms every commit this process made,
  // compaction's included; before the stores close, since it makes Litestream
  // open commits.db and the WAL must survive for the next sidecar start
  const heldEntries = [...repoState().replications.entries()];
  const held = heldEntries.map(([, uses]) => uses);
  const owed = [...repoState().owedReplications].filter((key) =>
    !repoState().replications.has(key)
  );
  repoState().replications.clear();
  repoState().owedReplications.clear();
  count({
    "swamp.datastore.v3.close.datastores": handles.length,
    "swamp.datastore.v3.close.syncs": heldEntries.length + owed.length,
    "swamp.datastore.v3.close.dropped_work": dropped.length,
    "swamp.datastore.v3.close.retiring": retiring.length,
    "swamp.datastore.v3.close.dirty_checkouts": marked.size,
  });
  const deadlineMs = unreachable
    ? UNREACHABLE_SYNC_DEADLINE_MS
    : v3SyncDeadlineMs();
  const synced = await timed(
    "sync",
    () =>
      Promise.allSettled([
        ...heldEntries.map(async ([datastore, uses]) => {
          const watch = watchStorageDuringSync(datastore, handles, unreachable);
          const startedAt = Date.now();
          try {
            return await syncAndPublish(
              datastore,
              uses[0],
              handles,
              deadlineMs,
              watch.signal,
              // serve's shutdown deadline covers the wait for a probe's sync too
              { queueWaitCounts: shutdownDeadline !== undefined },
            );
          } catch (error) {
            const left = deadlineMs - (Date.now() - startedAt);
            if (
              !(error instanceof V3ReplicationError) ||
              watch.signal?.aborted === true ||
              left < MIN_QUEUED_SYNC_MS || await uses[0].probe()
            ) {
              throw error;
            }
            return await confirmClosedFromReplica(
              datastore,
              uses[0],
              handles,
              left,
              watch.signal,
              error,
            );
          } finally {
            if (watch.stop()) unreachable = true;
          }
        }),
        ...owed.map((datastore) =>
          Promise.reject(
            markErrorPaths(
              new V3ReplicationError(
                `the Litestream sidecar of the v3 datastore at ${datastore} ` +
                  `could not be replaced, so serve's recent commits were never ` +
                  `confirmed`,
              ),
              [datastore],
            ),
          )
        ),
      ]),
  );
  setV3ClosingDeadline(undefined);
  // after the closing sync, which may start one, and before the lease goes;
  // fenced and repeatable, so an outage or serve's deadline leaves the rest
  // to the next writer's first sync
  if (!unreachable) {
    await boundedLineageCollections(
      shutdownDeadline?.remaining(SHUTDOWN_RELEASE_BOUND_MS),
    );
  }
  // After the closing sync, which serve's drain deadline is for, and before
  // the stores close.
  await timed("retire_queued", async () => {
    for (const { key, handle, current } of retiring) {
      // one left undone keeps the marker, whose recovery sweeps the name;
      // serve's drain may leave runs writing there, so none is swept then
      if (
        unreachable || !current || repoState().keepMarkers ||
        await handle.retireQueuedVersions?.() !== true
      ) {
        repoState().keptMarkers.add(key.split("\0")[0]);
      }
    }
    // a landing during the closing sync queued after the list was taken
    for (const [key, handle] of entries) {
      if (handle.hasQueuedRetirements?.() === true) {
        repoState().keptMarkers.add(key.split("\0")[0]);
      }
    }
  });
  await timed("dropped_work", async () => {
    for (const { key, handle, current } of dropped) {
      await recoverDroppedWork(key, handle, current, unreachable);
    }
  });
  // before the stores close; a checkout whose marker stays keeps its names
  await timed("dirty_names", async () => {
    for (const [key, handle] of entries) {
      const checkout = key.split("\0")[0];
      if (!marked.has(key) || keepsMarker(checkout)) continue;
      if (handle.droppedWork() !== undefined) continue;
      await releaseDirtyNames(handle, checkout);
    }
  });
  // once the command's own commits were confirmed, a closing sync that fails
  // covers only what was committed since: kept in commits.db, it replicates
  // with the next write and does not fail the command
  const confirmedEarlier = repoState().commandConfirmed;
  repoState().commandConfirmed = false;
  const closing = synced.map((result) => {
    if (
      confirmedEarlier && result.status === "rejected" &&
      result.reason instanceof V3ReplicationError
    ) {
      logger
        .warn`Commits made after this command's own (retention, housekeeping) are not replicated yet; they are kept and replicate with the next write: ${result.reason.message}`;
      return { status: "fulfilled", value: undefined } as const;
    }
    return result;
  });
  repoState().currentCopies.clear();
  repoState().restoredCopies.clear();
  clearV3LineageSnapshots();
  // judged while the outbox is still open; each section goes with the
  // command's other releases
  for (const section of teardownSections) {
    const clean = await section.handle.outbox.hasUnsettledEntries().then(
      (unsettled) => !unsettled,
      () => false,
    );
    pending.push(() => section.release({ clean }));
  }
  // Close before releasing, so no other writer starts while this process
  // still has the commit log open.
  const closed = await timed(
    "stores",
    () => Promise.allSettled(handles.map((handle) => handle.close())),
  );
  // The sidecars go after the stores, the lease after the sidecars.
  const unheld = await Promise.allSettled(
    held.flat().map((use) => use.release()),
  );
  // counted here: the teardown sections add their releases just above
  count({ "swamp.datastore.v3.close.releases": pending.length });
  const released = await timed(
    "releases",
    () =>
      Promise.allSettled(
        pending.map((release) =>
          unreachable
            ? boundedRelease(release, repoState().teardownTiming.releaseBoundMs)
            : shutdownDeadline !== undefined
            ? boundedRelease(
              release,
              shutdownDeadline.remaining(SHUTDOWN_RELEASE_BOUND_MS),
            )
            : release()
        ),
      ),
  );
  repoState().keepMarkers = false;
  repoState().keptMarkers.clear();
  // last: the dropped-work replay and the releases above still send on it
  await closeSharedServeHttp();
  clearServeUnreachableLatches();
  // A replication failure comes first: it is what the command reports.
  const failed = [...closing, ...closed, ...unheld, ...released].find((
    result,
  ) => result.status === "rejected");
  if (failed !== undefined && failed.status === "rejected") {
    throw failed.reason;
  }
}

/**
 * publishes between the sync and the lease check the head it confirmed (the
 * last commit before the sync is the mark); with queueWaitCounts the wait for a
 * running sync counts against deadlineMs
 */
async function syncAndPublish(
  datastore: string,
  use: ReplicationHandle,
  handles: readonly V3Datastore[],
  deadlineMs: number,
  signal?: AbortSignal,
  options: { readonly queueWaitCounts?: boolean } = {},
): Promise<number | undefined> {
  // One at a time per datastore: serve's probe and a drain can both sync,
  // and a head taken earlier must never be published over a later one.
  const ahead = repoState().publishing.get(datastore);
  const previous = ahead ?? Promise.resolve();
  const startedAt = Date.now();
  const run = (async () => {
    if (options.queueWaitCounts !== true) {
      await previous.catch(() => {});
      return await syncAndPublishNow(
        datastore,
        use,
        handles,
        deadlineMs,
        signal,
      );
    }
    const left = () => deadlineMs - (Date.now() - startedAt);
    // Serve's closing sync otherwise waited out a probe's sync on a slow
    // bucket before its own deadline started. Too little left once the one
    // ahead settles is given up as a wait that never ended.
    if (
      !await settlesWithin(previous, deadlineMs) ||
      (ahead !== undefined && left() < MIN_QUEUED_SYNC_MS)
    ) {
      throw new V3ReplicationError(
        `the sync did not finish within ${
          Math.round(deadlineMs / 1000)
        }s: an earlier sync of this datastore was still running`,
      );
    }
    return await syncAndPublishNow(datastore, use, handles, left(), signal);
  })();
  // The next sync waits for this one and for the one it gave up on.
  const turn = Promise.allSettled([previous, run]);
  repoState().publishing.set(datastore, turn);
  try {
    return await run;
  } finally {
    if (repoState().publishing.get(datastore) === turn) {
      repoState().publishing.delete(datastore);
    }
  }
}

async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = promise.then(() => true, () => true);
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([settled, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * with less left than this, a closing sync that waited for an earlier one gives
 * up instead of starting
 */
const MIN_QUEUED_SYNC_MS = 500;

const HEAD_OBJECT = /\/head-\d+\.json$/;

function headPacerFor(
  datastore: string,
  lineageFence: number,
  writerFence: number,
): HeadPublishPacer | undefined {
  if (v3BucketBindingAt(datastore) === undefined) return undefined;
  const head = `${lineageFence}/${writerFence}`;
  const known = repoState().headPacers.get(datastore);
  if (known?.head === head) return known.pacer;
  const pacer = new HeadPublishPacer();
  repoState().headPacers.set(datastore, { head, pacer });
  return pacer;
}

async function waitForHeadPacer(
  pacer: HeadPublishPacer | undefined,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<number> {
  const wait = pacer?.waitWithin(Date.now(), deadlineMs, MIN_QUEUED_SYNC_MS) ??
    0;
  if (wait <= 0) return 0;
  try {
    await abortableSleep(wait, signal);
  } catch (error) {
    throw new V3ReplicationError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  return wait;
}

/**
 * a sidecar signalled with this process (a unit's whole cgroup) did its own
 * final sync but can no longer say so: the replica is read instead, never a
 * new sidecar, so this process keeps its hold and lease throughout
 */
async function confirmClosedFromReplica(
  datastore: string,
  use: ReplicationHandle,
  handles: readonly V3Datastore[],
  deadlineMs: number,
  signal: AbortSignal | undefined,
  syncError: V3ReplicationError,
): Promise<number | undefined> {
  const handle = handles.find((h) => resolve(h.datastorePath) === datastore);
  if (
    handle !== undefined &&
    handle.commitStore.highWaterMark().cursor <=
      (repoState().publishedMarks.get(datastore) ?? -1)
  ) {
    return repoState().publishedMarks.get(datastore);
  }
  try {
    return await syncAndPublishNow(
      datastore,
      use,
      handles,
      deadlineMs,
      signal,
      "replica",
    );
  } catch (error) {
    if (error instanceof WriterFencedError) throw error;
    logger
      .warn`The closing sync of the v3 datastore at ${datastore} found its Litestream sidecar gone, and reading the replica did not confirm this copy's commits: ${error}`;
    throw syncError;
  }
}

async function syncAndPublishNow(
  datastore: string,
  use: ReplicationHandle,
  handles: readonly V3Datastore[],
  deadlineMs: number,
  signal?: AbortSignal,
  via: "sync" | "replica" = "sync",
): Promise<number | undefined> {
  const handle = handles.find((h) => resolve(h.datastorePath) === datastore);
  const copy = handle === undefined
    ? undefined
    : (repoState().copiesByDatastore.get(datastore) ?? []).find((known) =>
      known.commitsDb === handle.commitsDbPath
    );
  const writerFence = handle === undefined
    ? undefined
    : v3WriterFence(handle.datastorePath);
  if (handle === undefined || copy === undefined || writerFence === undefined) {
    if (via === "replica") throw new V3ReplicationError("no copy to check");
    await use.sync(deadlineMs, signal === undefined ? {} : { signal });
    return undefined;
  }
  const pacer = headPacerFor(datastore, use.lineageFence, writerFence);
  const left = deadlineMs -
    await waitForHeadPacer(pacer, deadlineMs, signal);
  // taken before the sync: what the sync covers. A serve that lost its lease
  // meanwhile still publishes this head before its lease check fails; it covers
  // only commits nobody acknowledged
  const mark = handle.commitStore.highWaterMark();
  let first = false;
  const confirmOptions = {
    ...(signal === undefined ? {} : { signal }),
    beforeLeaseCheck: async (txid: string) => {
      pacer?.attempted(Date.now());
      try {
        first = await publishV3Head(copy, {
          lineageFence: use.lineageFence,
          writerFence,
          txid,
          mark,
        });
      } catch (error) {
        // told apart here, where the object written is known to be the head
        if (bucketWriteRefusal(error) === "rate_limited") {
          throw new HeadPublishRateLimitedError(
            `the replicated state could not be published: ${
              errorMessage(error)
            }`,
            { cause: error },
          );
        }
        throw error;
      } finally {
        // its retries wrote the head too
        pacer?.attempted(Date.now());
      }
    },
  };
  const scope = {
    deadlineAt: Date.now() + left,
    onRefused: (refusal: BucketWriteRefusal, object: string) => {
      if (refusal === "rate_limited" && HEAD_OBJECT.test(object)) {
        pacer?.rateLimited(Date.now());
      }
    },
  };
  try {
    await withBucketWriteScope(scope, async () => {
      if (via === "replica") {
        await use.confirmFromReplica(
          peekHighWaterCursor,
          mark.cursor,
          left,
          confirmOptions,
        );
      } else {
        await use.sync(left, confirmOptions);
      }
    });
  } catch (error) {
    tellCommitOutcome(datastore, { kind: "failed", error });
    throw error;
  }
  if (mark.cursor > (repoState().publishedMarks.get(datastore) ?? -1)) {
    tellCommitOutcome(datastore, { kind: "applied" });
  }
  repoState().publishedMarks.set(
    datastore,
    Math.max(repoState().publishedMarks.get(datastore) ?? 0, mark.cursor),
  );
  for (const opened of handles) {
    if (resolve(opened.datastorePath) === datastore) {
      opened.releaseReplicated();
    }
  }
  for (
    const listener of [...(repoState().publishListeners.get(datastore) ?? [])]
  ) {
    try {
      listener();
    } catch {
      // A listener's failure is its own.
    }
  }
  // the lease check passed: the heads below this writer's are never read again
  await pruneV3Heads(copy, use.lineageFence, writerFence);
  if (first) {
    await reportFirstImage(datastore, copy.commitsDb, use.lineageFence);
    // a bucket datastore's old lineage paths go through its provider's replica
    // paths
    const replicaPaths = v3BucketBindingAt(datastore)?.replicaPaths;
    // Off the confirm's path, so a takeover leads without waiting; deletes are
    // fenced and idempotent, so one may overlap the next sync, and
    // closeV3Datastores awaits any still running under the lease.
    const collection: Promise<void> = collectV3Lineages(
      copy,
      use.lineageFence,
      replicaPaths !== undefined ? { replicaPaths } : {},
    ).catch((error) => {
      logger
        .warn`Removing the replaced replication lineages of the v3 datastore at ${datastore} failed; the next writer's first sync tries again: ${error}`;
    }).finally(() => repoState().lineageCollections.delete(collection));
    repoState().lineageCollections.add(collection);
  }
  return mark.cursor;
}

/**
 * a new lineage's first confirm carries the whole copy, the size of commits.db
 * on disk; its span runs from the lease's take
 */
async function reportFirstImage(
  datastore: string,
  commitsDb: string,
  lineageFence: number,
): Promise<void> {
  const bytes = await Deno.stat(commitsDb).then((info) => info.size, () => 0);
  const now = Date.now();
  const takenAt = repoState().leaseTakenAt.get(datastore);
  const sinceTakeMs = takenAt === undefined ? undefined : now - takenAt;
  getTracer().startSpan(V3_FIRST_IMAGE_SPAN, {
    startTime: takenAt ?? now,
    attributes: {
      "swamp.datastore.v3.lineage_fence": lineageFence,
      "swamp.datastore.v3.first_image_bytes": bytes,
      ...(sinceTakeMs !== undefined
        ? { "swamp.datastore.v3.since_take_ms": sinceTakeMs }
        : {}),
    },
  }).end(now);
  logger
    .info`The first image of replication lineage ${lineageFence} of the v3 datastore at ${datastore} is confirmed: ${bytes} bytes, ${
    sinceTakeMs ?? "unknown"
  } ms after the writer lease was taken`;
}

export const V3_FIRST_IMAGE_SPAN = "swamp.datastore.v3.lineage.first_image";

export function trackV3LineageCollectionForTesting(
  collection: Promise<void>,
): void {
  repoState().lineageCollections.add(collection);
  void collection.finally(() =>
    repoState().lineageCollections.delete(collection)
  );
}

async function boundedLineageCollections(
  boundMs: number | undefined,
): Promise<void> {
  const running = Promise.all([...repoState().lineageCollections]);
  if (boundMs === undefined) {
    await running;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      running,
      new Promise<void>((done) => {
        timer = setTimeout(done, boundMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * called once the action has returned, so a later closing-sync failure covers
 * only the retention pass's own commits, which never fail the command; a head
 * already covering the commits is not synced again
 */
export async function confirmV3CommandReplicated(): Promise<void> {
  const handles = [...repoState().opened.values()];
  for (const [datastore, uses] of [...repoState().replications.entries()]) {
    const handle = handles.find((h) => resolve(h.datastorePath) === datastore);
    if (
      handle !== undefined &&
      handle.commitStore.highWaterMark().cursor <=
        (repoState().publishedMarks.get(datastore) ?? -1)
    ) {
      continue;
    }
    await syncAndPublish(datastore, uses[0], handles, v3SyncDeadlineMs());
  }
  repoState().commandConfirmed = true;
}

/** undefined when nothing needs confirming: no replica, or a head covers it */
function unconfirmedMarkOf(
  datastorePath: string,
): { readonly datastore: string; readonly mark: number } | undefined {
  if (!v3ReplicatesAt(datastorePath)) return undefined;
  const datastore = resolve(datastorePath);
  const handle = [...repoState().opened.values()].find((h) =>
    resolve(h.datastorePath) === datastore
  );
  if (handle === undefined) {
    throw new V3ReplicationError(
      `the v3 datastore at ${datastorePath} is not open in this process`,
    );
  }
  // Read after the request's commits landed: a later mark only covers more.
  const mark = handle.commitStore.highWaterMark().cursor;
  if (mark <= (repoState().publishedMarks.get(datastore) ?? -1)) {
    return undefined;
  }
  return { datastore, mark };
}

/**
 * for a one-off command such as a migration's first publish, whose image can
 * take far longer than serve's request deadline to upload
 */
export async function confirmV3ReplicatedWithin(
  datastorePath: string,
  syncDeadlineMs: number,
): Promise<void> {
  const unconfirmed = unconfirmedMarkOf(datastorePath);
  if (unconfirmed === undefined) return;
  const { datastore, mark } = unconfirmed;
  const use = repoState().replications.get(datastore)?.[0];
  if (use === undefined) {
    throw new V3ReplicationError(
      `no Litestream sidecar is held for the v3 datastore at ${datastore}`,
    );
  }
  const published = await syncAndPublish(
    datastore,
    use,
    [...repoState().opened.values()],
    Math.min(syncDeadlineMs, MAX_SYNC_DEADLINE_MS),
  );
  if (published === undefined || published < mark) {
    throw new V3ReplicationError(
      `no published head covered commit ${mark}`,
    );
  }
}

/**
 * concurrent requests share syncs; one whose commits a published head already
 * covers does not sync; unconfirmed commits stay in commits.db and ship with
 * the next sync
 */
export async function confirmV3Replicated(
  datastorePath: string,
  deadlineAt?: number,
): Promise<void> {
  const unconfirmed = unconfirmedMarkOf(datastorePath);
  if (unconfirmed === undefined) return;
  const { datastore, mark } = unconfirmed;
  let group = repoState().groupCommits.get(datastore);
  if (group === undefined) {
    group = new ReplicationGroupCommit((covering) =>
      syncForRequests(datastore, covering)
    );
    repoState().groupCommits.set(datastore, group);
  }
  await group.confirm(mark, deadlineAt);
}

/**
 * -1 when not open; serve reads it when a write request starts, so a request
 * that committed nothing confirms nothing
 */
export function v3CommitMark(datastorePath: string): number {
  const datastore = resolve(datastorePath);
  const handle = [...repoState().opened.values()].find((h) =>
    resolve(h.datastorePath) === datastore
  );
  return handle?.commitStore.highWaterMark().cursor ?? -1;
}

/**
 * a claim moves no high-water mark, so the command counts it as a change for
 * the closing sync's report, and serve confirms it replicated before it
 * answers, which no commit mark would make it do
 */
export function v3ClaimCommitLog(
  repoDir: string,
  config: V3DatastoreConfig,
  options: { readonly confirmReplicated?: boolean } = {},
): {
  owner(): DatastoreOwner | undefined;
  catchUp(signal: AbortSignal): Promise<void>;
  highWaterCursor(): number;
  claim(owner: DatastoreOwner): Promise<void>;
  release(): Promise<void>;
  confirm(): Promise<void>;
} {
  const handle = v3DatastoreFor(repoDir, config);
  const fence = (): number => {
    const held = v3WriterFence(config.path);
    if (held === undefined) {
      throw markErrorPaths(
        new Error(
          `Internal error: the claim on the v3 datastore at ${config.path} ` +
            "was changed without its writer lease",
        ),
        [config.path],
      );
    }
    // As before a commit: a hold that was lost, or a copy that is not
    // current (serve's restore after a retake), writes no claim, which the
    // restore would drop.
    assertV3WriterCurrent(config.path);
    if (
      v3ReplicatesAt(config.path) &&
      !repoState().currentCopies.has(handleKey(repoDir, config))
    ) {
      throw new WriterFencedError(held, undefined, "copy-restoring");
    }
    return held;
  };
  const confirm = async (): Promise<void> => {
    if (options.confirmReplicated === true && v3ReplicatesAt(config.path)) {
      await syncForRequests(resolve(config.path), 1);
    }
  };
  const changed = async (): Promise<void> => {
    const datastore = resolve(config.path);
    const start = repoState().commandStartMarks.get(datastore);
    if (start !== undefined) {
      repoState().commandStartMarks.set(datastore, { ...start, mark: -1 });
    }
    await confirm();
  };
  return {
    owner: () => handle.commitStore.owner(),
    catchUp: (signal) => handle.catchUp(signal),
    highWaterCursor: () => handle.commitStore.highWaterMark().cursor,
    async claim(owner) {
      await handle.commitStore.claimOwner(fence(), owner);
      await changed();
    },
    async release() {
      await handle.commitStore.releaseOwner(fence());
      await changed();
    },
    confirm,
  };
}

async function syncForRequests(
  datastore: string,
  covering: number,
): Promise<number | undefined> {
  const use = repoState().replications.get(datastore)?.[0];
  if (use === undefined) {
    // Released for a replacement, never got back, or closed: nothing can
    // confirm the commits until a sidecar is held again.
    throw new V3ReplicationError(
      `no Litestream sidecar is held for the v3 datastore at ${datastore}`,
    );
  }
  // Requests queued behind a running sync mean several writers at once: pace
  // the head before the bucket refuses its rewrites, which a provider's own
  // retries otherwise hide.
  if (covering > 1) {
    const handle = [...repoState().opened.values()].find((h) =>
      resolve(h.datastorePath) === datastore
    );
    const writerFence = handle === undefined
      ? undefined
      : v3WriterFence(handle.datastorePath);
    if (writerFence !== undefined) {
      headPacerFor(datastore, use.lineageFence, writerFence)?.contended(
        Date.now(),
      );
    }
  }
  return await syncAndPublish(
    datastore,
    use,
    [...repoState().opened.values()],
    v3RequestSyncDeadlineMs(),
  );
}

export interface V3CommitFeedSource {
  readonly datastore: V3Datastore;
  /**
   * a replicating datastore's writer sends only what it published: an
   * unreplicated commit could be lost to a failover and leave a follower
   * holding a commit the next leader never had
   */
  bound(): number;
  onMoved(listener: (replaced: boolean) => void): () => void;
}

export function v3CommitFeedSource(
  repoDir: string,
  config: V3DatastoreConfig,
): V3CommitFeedSource {
  const datastore = v3DatastoreFor(repoDir, config);
  const key = resolve(config.path);
  return {
    datastore,
    bound() {
      const head = datastore.commitStore.highWaterMark().cursor;
      if (
        !v3ReplicatesAt(config.path) ||
        !holdsCurrentV3WriterLease(config.path)
      ) {
        return head;
      }
      return Math.min(head, repoState().publishedMarks.get(key) ?? 0);
    },
    onMoved(listener) {
      const offHead = datastore.commitStore.onHeadMoved(listener);
      let listeners = repoState().publishListeners.get(key);
      if (listeners === undefined) {
        listeners = new Set();
        repoState().publishListeners.set(key, listeners);
      }
      const published = () => listener(false);
      listeners.add(published);
      return () => {
        offHead();
        repoState().publishListeners.get(key)?.delete(published);
      };
    },
  };
}

export const SERVE_REPLICATION_PROBE_INTERVAL_MS = 30_000;

function leaseLost(datastorePath: string): boolean {
  try {
    assertV3WriterCurrent(datastorePath);
    return false;
  } catch (error) {
    if (error instanceof WriterFencedError) return true;
    throw error;
  }
}

export interface V3ReplicationUpkeep {
  /**
   * a replacement that ends after a bounded wait releases what it acquired
   * rather than keep it
   */
  stop(options?: { readonly waitMs?: number }): Promise<void>;
}

/**
 * two triggers replace it, serve retaking the lease at a new fence and a probe
 * finding the sidecar not answering; both go through one replacement at a time,
 * none starts once stopping has begun
 */
export function startV3ReplicationUpkeep(
  repoDir: string,
  config: V3DatastoreConfig,
  options: { readonly probeIntervalMs?: number } = {},
): V3ReplicationUpkeep {
  if (!v3ReplicatesAt(config.path)) return { stop: () => Promise.resolve() };
  const datastorePath = config.path;
  const key = resolve(datastorePath);
  const copyKey = handleKey(repoDir, config);
  let stopped = false;
  // Aborted once a bounded stop() stops waiting: a probe's sync is given up,
  // and a replacement still running keeps nothing it acquires.
  const stopping = new AbortController();
  let replacing: Promise<void> | undefined;
  let probing: Promise<void> | undefined;
  // Each retake counts, so a replacement knows one came while it ran; the
  // fence it announced is the retake's even before the lease records it.
  let retakes = 0;
  let announced = 0;
  // a replacement asked for while one runs runs again once the running one
  // settles, instead of being dropped
  let again = false;
  // moves away from broken lineages, at most one per outage
  const lineageMoves = new BrokenLineageMoveGuard();
  const replace = (): void => {
    if (stopped) return;
    if (replacing !== undefined) {
      again = true;
      return;
    }
    const startedAt = retakes;
    // a bounded stop() that gave up ends the replacement at its next checkpoint
    // too: teardown is closing the stores it would touch
    const stale = () => retakes !== startedAt || stopping.signal.aborted;
    replacing = (async () => {
      const uses = repoState().replications.get(key) ?? [];
      repoState().replications.delete(key);
      // This process's own shared hold goes first: a replacement waits for
      // the use lock exclusively.
      await Promise.allSettled(uses.map((use) => use.release()));
      // Owed until a sidecar is held again, even while serve has no lease:
      // a shutdown before then must not pass serve's commits as replicated.
      repoState().owedReplications.add(key);
      const held = v3WriterFence(datastorePath);
      if (held === undefined || stopped || stale()) return;
      // A retake's listeners run before its lease is recorded, when the
      // lease still names the lost fence.
      const fence = Math.max(held, announced);
      // A lost lease that no retake replaced yet: nothing commits on this
      // copy, and the retake asks for a replacement of its own, so none
      // restores at the lost fence meanwhile.
      if (fence === held && leaseLost(datastorePath)) return;
      // a retake may follow another writer's commits: make the copy current and
      // prepare the lineage before the sidecar is held again; a retake
      // meanwhile makes the restore stale, so nothing more runs at this fence
      const refresh = await ensureV3CopyCurrent(repoDir, config, "write", {
        stillCurrent: () => !stale(),
      });
      if (refresh.stale === true || stale()) return;
      const handle = v3DatastoreFor(repoDir, config);
      if (refresh.restored !== undefined) {
        await handle.raiseWriterFence(fence);
      }
      // what a writer between serve's two holds left
      await recoverV3Outbox(handle, fence);
      if (stale()) return;
      await prepareV3WriterLineage(copyOf(repoDir, config), fence, {
        restored: repoState().restoredCopies.has(copyKey),
      });
      repoState().restoredCopies.delete(copyKey);
      if (stale()) return;
      const next = await acquireV3Replication(
        handle.commitsDbPath,
        datastorePath,
        fence,
      );
      if (next !== undefined && stopping.signal.aborted) {
        // stop() stopped waiting: the closing teardown may already have
        // taken the sidecars to release, so this one is never added.
        await next.release();
        return;
      }
      if (next !== undefined) {
        // Merged: a writer hold taken meanwhile keeps its own entry, which
        // the closing teardown releases.
        repoState().replications.set(key, [
          ...(repoState().replications.get(key) ?? []),
          next,
        ]);
        repoState().owedReplications.delete(key);
        lineageMoves.replacementSucceeded();
      }
    })().catch((error) => {
      // A newer writer started a lineage: this copy is behind it, so
      // nothing commits onto it until a replacement restores it.
      if (
        error instanceof V3ReplicationError &&
        error.cause instanceof V3LineageOutrankedError
      ) {
        repoState().currentCopies.delete(copyKey);
      }
      // a broken lineage the move did not get away from is left at the next
      // probe by retrying the replacement at the fence the move took, never by
      // moving again
      lineageMoves.replacementFailed();
      logger
        .warn`Replacing the Litestream sidecar of the v3 datastore at ${datastorePath} failed; the next probe retries: ${error}`;
    }).finally(() => {
      replacing = undefined;
      if (again) {
        again = false;
        replace();
      }
    });
  };
  // runs inside the lease's renewal, so it only starts the replacement; the
  // copy stops being current at once, so nothing commits onto it or collects
  // its chunks until the replacement makes it current
  const unsubscribe = onV3LeaseTaken((path, fence) => {
    if (resolve(path) !== key) return;
    retakes++;
    announced = Math.max(announced, fence);
    repoState().leaseTakenAt.set(key, Date.now());
    repoState().currentCopies.delete(copyKey);
    replace();
  });
  const timer = setInterval(() => {
    if (stopped || probing !== undefined || replacing !== undefined) return;
    probing = (async () => {
      const current = repoState().replications.get(key)?.[0];
      // A copy left not current (a replacement that failed after a retake)
      // is replaced as a dead sidecar is.
      if (
        current === undefined || !repoState().currentCopies.has(copyKey) ||
        !await current.probe()
      ) {
        replace();
        return;
      }
      // a lineage the sidecar found unrestorable is restarted at the next
      // fence, once per lineage: from a copy failing its own check the lineage
      // is kept, and moving again would only fence serve's commits
      const check = await v3ReplicaCheckOf(copyOf(repoDir, config));
      const broken = check !== undefined &&
          isLineageBroken(check.verdict, check.lineageFence)
        ? check.lineageFence
        : undefined;
      const move = broken === undefined ? "none" : lineageMoves.decide(broken);
      if (move === "replace") {
        replace();
        return;
      }
      if (move === "advance") {
        logger
          .warn`The replication lineage of the v3 datastore at ${datastorePath} cannot be restored; moving serve's writer lease to a new fence to start a new lineage`;
        try {
          if (await advanceV3WriterLease(datastorePath) !== undefined) {
            lineageMoves.advanced(broken!);
          }
        } catch (error) {
          logger
            .warn`Moving serve's writer lease of the v3 datastore at ${datastorePath} to a new fence failed; the next probe retries: ${error}`;
        }
        return;
      }
      // serve's commits replicate passively; a head is published whenever the
      // last commit moved, so a takeover after serve dies keeps every commit up
      // to the last probe
      const handle = repoState().opened.get(copyKey);
      if (
        handle === undefined ||
        handle.commitStore.highWaterMark().cursor ===
          repoState().publishedMarks.get(key)
      ) {
        return;
      }
      try {
        await syncAndPublish(
          key,
          current,
          [handle],
          SERVE_REPLICATION_PROBE_INTERVAL_MS,
          stopping.signal,
        );
      } catch (error) {
        logger
          .warn`Publishing the replicated state of the v3 datastore at ${datastorePath} failed; the next probe retries: ${error}`;
      }
    })().catch((error) => {
      logger.debug`Probing the Litestream sidecar failed: ${error}`;
    }).finally(() => {
      probing = undefined;
    });
  }, options.probeIntervalMs ?? SERVE_REPLICATION_PROBE_INTERVAL_MS);
  Deno.unrefTimer(timer);
  return {
    async stop(stopOptions = {}) {
      stopped = true;
      clearInterval(timer);
      unsubscribe();
      const settle = async () => {
        await probing;
        // A rerun the settling replacement started before stopping was seen.
        while (replacing !== undefined) await replacing;
      };
      if (stopOptions.waitMs === undefined) {
        await settle();
        return;
      }
      const settling = settle();
      // Neither a probe nor a replacement rejects; handled all the same, as
      // this one is not awaited once stop() stops waiting.
      settling.catch(() => {});
      if (!await settlesWithin(settling, stopOptions.waitMs)) {
        stopping.abort(new Error("serve is shutting down"));
        logger
          .debug`Not waiting longer for the Litestream sidecar upkeep of the v3 datastore at ${datastorePath}; serve is shutting down`;
      }
    },
  };
}

export type V3CompactionBlocker =
  | "serve_upstream"
  | "no_writer_hold"
  | "sidecar_gone";

/** why this process may not fold the handle's history now; undefined when it may */
export async function v3CompactionBlocker(
  handle: V3Datastore,
): Promise<V3CompactionBlocker | undefined> {
  // a copy of serve's log is serve's to compact; folding it at exit stalls
  // every member at once
  if (serveUpstreamAt(handle.datastorePath) !== undefined) {
    return "serve_upstream";
  }
  // a sectioned writer holds the lease only inside a section, which a
  // compaction takes for itself
  const sectioned = [...repoState().opened].some(([key, opened]) =>
    opened === handle && repoState().sectionedWriters.has(key)
  );
  if (!sectioned && !holdsV3WriterLock(handle.datastorePath)) {
    return "no_writer_hold";
  }
  // a sidecar already gone (signalled with this process) replicates nothing
  // more, so no commit is made that no replica could hold
  const use = repoState().replications.get(resolve(handle.datastorePath))?.[0];
  if (use !== undefined && !await use.probe()) return "sidecar_gone";
  return undefined;
}

// same budget as serve's hourly compaction
export const HISTORY_COMPACT_BUDGET_MS = 60_000;

/**
 * a request waiting out a tick or retention pass longer than this is answered
 * busy, well inside a client's request timeout
 */
export const SERVE_HISTORY_COMPACT_WAIT_MS = 15_000;

/**
 * a spent budget is an outcome, with the batches it folded kept; an abort from
 * `stop` and any failure are thrown
 */
export async function compactHistoryReporting(
  handle: V3Datastore,
  budgetMs: number,
  stop?: AbortSignal,
): Promise<HistoryCompactionOutcome> {
  const budget = AbortSignal.timeout(budgetMs);
  let progress: CompactionProgress | undefined;
  try {
    const run = await handle.compactHistoryNow(
      withStop(budget, stop),
      (totals) => {
        progress = totals;
      },
    );
    if (!run.due) {
      return {
        outcome: "not_due",
        eligibleCommits: run.eligibleCommits,
        minCommits: run.minCommits,
        retainCommits: run.retainCommits,
      };
    }
    return {
      outcome: "compacted",
      compacted: run.report.compacted,
      batches: run.report.batches,
      released: run.report.released,
      partitions: run.report.partitions ?? 0,
      compactedThrough: run.report.point,
    };
  } catch (error) {
    if (stop?.aborted && isBudgetAbort(error, stop.reason)) throw error;
    if (!budget.aborted || !isBudgetAbort(error, budget.reason)) throw error;
    return {
      outcome: "timed_out",
      budgetMs,
      compacted: progress?.compacted ?? 0,
      batches: progress?.batches ?? 0,
      released: progress?.released ?? 0,
      partitions: progress?.partitions ?? 0,
      compactedThrough: progress?.point ??
        await handle.commitStore.compactionPoint(),
    };
  }
}

function compactionBlockerMessage(
  blocker: V3CompactionBlocker,
  datastorePath: string,
): string {
  switch (blocker) {
    case "serve_upstream":
      return `This checkout writes the v3 datastore at ${datastorePath} ` +
        "through swamp serve, which compacts its history: run " +
        "`swamp datastore compact --history --server <url>`. Nothing was " +
        "changed.";
    case "no_writer_hold":
      return "This command does not hold the writer lease of the v3 " +
        `datastore at ${datastorePath}, so it cannot compact its history. ` +
        "Nothing was changed.";
    case "sidecar_gone":
      return `The Litestream sidecar of the v3 datastore at ${datastorePath} ` +
        "is gone, so a compaction would commit what no replica holds. Run " +
        "the command again once the sidecar is back. Nothing was changed.";
  }
}

/**
 * the CLI's compaction, under the writer lease and fence its command holds;
 * refused wherever the closing compaction is skipped
 */
export async function compactV3HistoryNow(
  repoDir: string,
  config: V3DatastoreConfig,
  budgetMs: number = HISTORY_COMPACT_BUDGET_MS,
  signal?: AbortSignal,
): Promise<HistoryCompactionOutcome> {
  const handle = v3DatastoreFor(repoDir, config);
  const blocker = await v3CompactionBlocker(handle);
  if (blocker !== undefined) {
    throw new UserError(
      compactionBlockerMessage(blocker, config.path),
      `history_compact_${blocker}`,
    );
  }
  return await compactHistoryReporting(handle, budgetMs, signal);
}

export class V3MaintenanceBusyError extends UserError {
  constructor(waitMs: number) {
    super(
      `Serve's datastore maintenance was still running after ${waitMs} ms, ` +
        "so nothing was compacted. Try again shortly.",
      "maintenance_busy",
    );
    this.name = "V3MaintenanceBusyError";
  }
}

export class V3MaintenanceNotLeadingError extends UserError {
  constructor() {
    super(
      "This serve does not lead its v3 datastore now, so it cannot compact " +
        "its history. Nothing was compacted. Try again.",
      "not_leader",
    );
    this.name = "V3MaintenanceNotLeadingError";
  }
}

/** serve's on-demand history compaction, as a connection sees it */
export interface V3HistoryCompactionPort {
  compactNow(
    budgetMs: number,
    signal: AbortSignal,
    waitMs?: number,
  ): Promise<HistoryCompactionOutcome>;
}

/**
 * each batch commits on its own, so a backlog an upgrade leaves is folded a
 * budget at a time over the next writers rather than at the end of one command
 */
export const CLOSING_COMPACTION_BUDGET_MS = 2_000;

export const SERVE_COMPACTION_TIMEOUT_MS = 60_000;

/**
 * logs rather than throws a failure: the command's work is already committed
 * and the next writer compacts again; running out of budget is not a failure,
 * folded batches stay folded
 */
export async function compactQuietly(
  handle: V3Datastore,
  budgetMs: number,
  stop?: AbortSignal,
): Promise<void> {
  const budget = AbortSignal.timeout(budgetMs);
  try {
    const report = await handle.compactIfDue(withStop(budget, stop));
    if (report !== undefined) {
      logger
        .debug`Compacted ${report.compacted} commits of the v3 datastore at ${handle.datastorePath}`;
    }
  } catch (error) {
    if (stop?.aborted && isBudgetAbort(error, stop.reason)) {
      logger
        .debug`Compacting the v3 datastore at ${handle.datastorePath} stopped for shutdown; the next writer goes on`;
      return;
    }
    if (budget.aborted && isBudgetAbort(error, budget.reason)) {
      logger
        .debug`Compacting the v3 datastore at ${handle.datastorePath} used its ${budgetMs} ms budget; the next writer goes on`;
      return;
    }
    logger
      .warn`Compacting the v3 datastore at ${handle.datastorePath} failed; the next writer retries: ${error}`;
  }
}

function withStop(budget: AbortSignal, stop?: AbortSignal): AbortSignal {
  return stop === undefined ? budget : AbortSignal.any([budget, stop]);
}

// a layer between the signal and the throw may wrap or re-create the reason
function isBudgetAbort(error: unknown, reason: unknown): boolean {
  if (error === reason) return true;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return true;
  }
  return error instanceof Error && error.cause === reason;
}

export const SERVE_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

/** small, since a batch holds the lock a follower applies the leader's commits under */
export const FOLLOWER_SYNC_BATCH = 10;

const SERVE_CHUNK_GC_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * the only place stored chunks are verified, so same-size damage is found while
 * serve runs; a CLI sweep verifies nothing, nor does serve on bucket storage,
 * which cannot move a damaged chunk aside
 */
export const SERVE_CHUNK_VERIFY_BYTES = 64 * 1024 * 1024;

/** logs rather than throws a failure: the next sweep retries */
export async function collectChunksQuietly(
  handle: V3Datastore,
  timeoutMs: number = SERVE_CHUNK_GC_TIMEOUT_MS,
  verifyBytes = 0,
  stop?: AbortSignal,
): Promise<ChunkCollectionReport | undefined> {
  try {
    const report = await handle.collectChunks(
      withStop(AbortSignal.timeout(timeoutMs), stop),
      ...(verifyBytes > 0 ? [{ bytes: verifyBytes }] : []),
    );
    if (report.deleted > 0) {
      logger
        .debug`Deleted ${report.deleted} unreferenced chunks of the v3 datastore at ${handle.datastorePath}`;
    }
    if (report.damaged.length > 0) {
      logger
        .warn`Found ${report.damaged.length} damaged chunks in the v3 datastore at ${handle.datastorePath}; ${
        report.damaged.filter((chunk) => chunk.referenced).length
      } of them named by commits`;
    }
    return report;
  } catch (error) {
    if (stop?.aborted && isBudgetAbort(error, stop.reason)) {
      logger
        .debug`Collecting chunks of the v3 datastore at ${handle.datastorePath} stopped for shutdown; the next sweep goes on`;
      return undefined;
    }
    if (error instanceof V3ChunkCollectionDeferredError) {
      // waiting on another lineage is expected, not a failure, but it can last:
      // said once per datastore at info, so a collection that never runs can be
      // found
      const datastore = resolve(handle.datastorePath);
      if (repoState().deferredCollections.has(datastore)) {
        logger
          .debug`Collecting chunks of the v3 datastore at ${handle.datastorePath} still waits: ${error.message}`;
      } else {
        repoState().deferredCollections.add(datastore);
        logger
          .info`Collecting chunks of the v3 datastore at ${handle.datastorePath} waits: ${error.message}`;
      }
      return undefined;
    }
    logger
      .warn`Collecting chunks of the v3 datastore at ${handle.datastorePath} failed; the next sweep retries: ${error}`;
    return undefined;
  }
}

const RETENTION_COMPACTION_TIMEOUT_MS = 10 * 60 * 1000;

export interface RetentionCompaction {
  /** the earlier of the retention cutoff and the policy's last day */
  readonly bound: Date;
  readonly compactedThrough: number;
  readonly compacted: number;
  /** 0 when the sweep failed or was deferred (logged); the next sweep retries */
  readonly chunksDeleted: number;
}

/**
 * weaker than the cutoff: content a remove took away stays until the remove is
 * folded, which never happens inside the policy's last day, so call on every
 * pass. Run only while holding the writer lock
 */
export async function compactRetentionQuietly(
  handle: V3Datastore,
  cutoff: Date,
  /**
   * a CLI command passes a short one so its exit is not held up; the next pass
   * resumes
   */
  timeoutMs: number = RETENTION_COMPACTION_TIMEOUT_MS,
  stop?: AbortSignal,
): Promise<RetentionCompaction | undefined> {
  let compaction;
  try {
    compaction = await handle.compactBefore(
      cutoff,
      withStop(AbortSignal.timeout(timeoutMs), stop),
    );
  } catch (error) {
    if (stop?.aborted && isBudgetAbort(error, stop.reason)) {
      logger
        .debug`Compacting the history of the v3 datastore at ${handle.datastorePath} stopped for shutdown; the next pass resumes`;
      return undefined;
    }
    logger
      .warn`Compacting the history of the v3 datastore at ${handle.datastorePath} before the retention cutoff failed; the next pass retries: ${error}`;
    return undefined;
  }
  const compacted = compaction.report?.compacted ?? 0;
  if (compacted > 0) {
    logger
      .debug`Compacted ${compacted} commits written before ${compaction.bound.toISOString()} of the v3 datastore at ${handle.datastorePath}`;
  }
  const sweep = stop?.aborted ? undefined : await collectChunksQuietly(
    handle,
    Math.min(timeoutMs, SERVE_CHUNK_GC_TIMEOUT_MS),
    0,
    stop,
  );
  return {
    bound: compaction.bound,
    compactedThrough: compaction.compactedThrough,
    compacted,
    chunksDeleted: sweep?.deleted ?? 0,
  };
}

export interface V3RetentionHistory {
  readonly oldestCommitAt: string | null;
  /** the policy's last day always binds */
  readonly compactionBound: Date;
}

/**
 * read-only: call it after a repository context has made the checkout's copy
 * current
 */
export async function v3RetentionHistory(
  repoDir: string,
  config: V3DatastoreConfig,
  now: Date,
): Promise<V3RetentionHistory> {
  const handle = v3DatastoreFor(repoDir, config);
  return {
    oldestCommitAt: await handle.commitStore.oldestStoredCommitAt(),
    compactionBound: compactionBound(DEFAULT_COMPACTION_POLICY, now, now),
  };
}

/** the next tick retries, and the reboot check still covers the files */
export async function syncUnsyncedQuietly(
  handle: V3Datastore,
  options: { readonly signal?: AbortSignal; readonly batch?: number } = {},
): Promise<void> {
  try {
    const synced = await handle.readModel.syncUnsyncedFiles(options);
    if (synced > 0) {
      logger
        .debug`Synced ${synced} files the read model of the v3 datastore at ${handle.datastorePath} wrote unsynced`;
    }
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return;
    logger
      .warn`Syncing the read model's unsynced files of the v3 datastore at ${handle.datastorePath} failed; the next tick retries: ${error}`;
  }
}

/**
 * a CLI swamp datastore gc cannot run meanwhile because serve holds the lock;
 * runs never overlap, and stop aborts the one in flight and waits for it
 */
export class V3MaintenanceTimer {
  #handle: V3Datastore;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** apart from #timer, which says this node does the leader's work */
  #followTimer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  #stopping = new AbortController();

  constructor(
    handle: V3Datastore,
    private readonly intervalMs: number = SERVE_MAINTENANCE_INTERVAL_MS,
  ) {
    this.#handle = handle;
  }

  /** a node that followed passes its handle: a failed restore replaces it */
  start(handle: V3Datastore = this.#handle): void {
    if (this.#timer !== undefined) return;
    this.#handle = handle;
    clearInterval(this.#followTimer);
    this.#followTimer = undefined;
    this.#handle.foldBehindReadModel?.();
    this.#timer = setInterval(() => this.tick(), this.intervalMs);
    Deno.unrefTimer(this.#timer);
    // Files an earlier serve left unsynced are made durable at once, not an
    // interval later.
    this.#running ??= syncUnsyncedQuietly(this.#handle).finally(() => {
      this.#running = undefined;
    });
  }

  /**
   * only syncs what the read model wrote, now and every interval: the leader
   * compacts and sweeps. current is asked each time, and names none while a
   * failed restore left the copy closed
   */
  startFollowing(current: () => V3Datastore | undefined): void {
    if (this.#timer !== undefined || this.#followTimer !== undefined) return;
    const sync = () => {
      const handle = current();
      if (this.#running !== undefined || handle === undefined) return;
      this.#running = syncUnsyncedQuietly(handle, {
        signal: this.#stopping.signal,
        batch: FOLLOWER_SYNC_BATCH,
      }).finally(() => {
        this.#running = undefined;
      });
    };
    this.#followTimer = setInterval(sync, this.intervalMs);
    Deno.unrefTimer(this.#followTimer);
    sync();
  }

  tick(): void {
    if (this.#running !== undefined) return;
    const stop = this.#stopping.signal;
    this.#running = (async () => {
      await compactQuietly(this.#handle, SERVE_COMPACTION_TIMEOUT_MS, stop);
      if (stop.aborted) return;
      await collectChunksQuietly(
        this.#handle,
        SERVE_CHUNK_GC_TIMEOUT_MS,
        // only storage that quarantines a damaged chunk is verified: the
        // filesystem's own _blobs/
        isChunkQuarantine(this.#handle.storage) ? SERVE_CHUNK_VERIFY_BYTES : 0,
        stop,
      );
      if (stop.aborted) return;
      await syncUnsyncedQuietly(this.#handle);
    })().finally(() => {
      this.#running = undefined;
    });
  }

  /**
   * other work on the same datastore (a retention pass's compaction and chunk
   * sweep) must never overlap a tick: the sweep marker is one row, and two
   * sweeps at once hide a sweep from writers. A waiter whose signal aborts
   * gives up without running fn, so shutdown never waits out a tick for it.
   */
  async runExclusive<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    while (this.#running !== undefined) {
      if (signal?.aborted) return undefined;
      await settledOrAborted(this.#running, signal);
    }
    if (signal?.aborted) return undefined;
    const work = fn();
    this.#running = work.then(() => {}, () => {}).finally(() => {
      this.#running = undefined;
    });
    return await work;
  }

  /**
   * refused unless started and holding the lease: a stopped timer's signal no
   * longer aborts. Never takes the gc mutex, which retention holds while it
   * waits for exclusivity here
   */
  async compactNow(
    budgetMs: number,
    signal: AbortSignal,
    waitMs: number = SERVE_HISTORY_COMPACT_WAIT_MS,
  ): Promise<HistoryCompactionOutcome> {
    if (
      this.#timer === undefined ||
      !holdsV3WriterLock(this.#handle.datastorePath)
    ) {
      throw new V3MaintenanceNotLeadingError();
    }
    const stop = this.#stopping.signal;
    const stopOrCancel = AbortSignal.any([signal, stop]);
    let ran = false;
    const outcome = await this.runExclusive(
      () => {
        ran = true;
        return compactHistoryReporting(this.#handle, budgetMs, stopOrCancel);
      },
      AbortSignal.any([stopOrCancel, AbortSignal.timeout(waitMs)]),
    );
    if (ran) return outcome!;
    stopOrCancel.throwIfAborted();
    throw new V3MaintenanceBusyError(waitMs);
  }

  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    clearInterval(this.#followTimer);
    this.#followTimer = undefined;
    const stopping = this.#stopping;
    stopping.abort();
    try {
      await this.#running;
    } finally {
      // a node that leads again starts a timer whose ticks are not aborted
      if (this.#stopping === stopping) this.#stopping = new AbortController();
    }
  }
}

function settledOrAborted(
  work: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) return work;
  return new Promise((done) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      done();
    };
    signal.addEventListener("abort", finish, { once: true });
    work.then(finish, finish);
  });
}
