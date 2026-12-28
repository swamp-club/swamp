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

import type { Data } from "./data.ts";
import type { DataId } from "./data_id.ts";
import type { ReplacedSpec } from "./data_kind.ts";
import type { ModelType, ModelTypeInput } from "../models/model_type.ts";
import { isForeignToReader, type Namespace } from "./namespace.ts";
import type { ResourceLoadGuard } from "./resource_load_guard.ts";
import type { ResourceSizePolicy } from "./resource_size_policy.ts";

export type ContentAvailability = "current" | "acceptedShort" | "missing";

/**
 * reads from the remote datastore on v2, from the namespace's cache root in the
 * checkout on v3; null when the file does not exist, and nothing is written to
 * local storage
 */
export type ForeignContentFetcher =
  & ((
    namespace: string,
    relPath: string,
  ) => Promise<Uint8Array | null>)
  & {
    /**
     * reads the solo namespace too, so a solo row in a namespaced repository is
     * another namespace's (v3); otherwise it is the repository's own and never
     * fetched
     */
    readonly readsSoloNamespace?: boolean;
  };

/**
 * a foreign row's content is never in the repository's own layout and is read
 * only through the fetcher; a solo row is own unless the fetcher reads the solo
 * namespace
 */
export function isForeignNamespace(
  namespace: string,
  repo: {
    readonly namespace: string;
    readonly fetchForeignContent?: ForeignContentFetcher;
  },
): boolean {
  return isForeignToReader(namespace, {
    namespace: repo.namespace,
    readsSoloNamespace: repo.fetchForeignContent?.readsSoloNamespace === true,
  });
}

export class OwnershipValidationError extends Error {
  constructor(
    readonly dataName: string,
    readonly existingOwner: { ownerType: string; ownerRef: string },
    readonly newOwner: { ownerType: string; ownerRef: string },
  ) {
    super(
      `Ownership validation failed for "${dataName}": ` +
        `existing owner "${existingOwner.ownerType}:${existingOwner.ownerRef}" ` +
        `does not match new owner "${newOwner.ownerType}:${newOwner.ownerRef}"`,
    );
    this.name = "OwnershipValidationError";
  }
}

export class EphemeralBudgetExceededError extends Error {
  constructor(
    readonly currentBytes: number,
    readonly contentBytes: number,
    readonly maxBytes: number,
  ) {
    const usedMB = Math.round(currentBytes / 1024 / 1024);
    const maxMB = Math.round(maxBytes / 1024 / 1024);
    super(
      `Ephemeral data budget exceeded: ${usedMB} MB used, ` +
        `write of ${contentBytes} bytes would exceed ${maxMB} MB limit. ` +
        `Use "workflow" or "infinite" lifetime for large data.`,
    );
    this.name = "EphemeralBudgetExceededError";
  }
}

export interface GarbageCollectionResult {
  versionsRemoved: number;
  bytesReclaimed: number;
  /** versions past their limit kept because a surviving log still shows them */
  versionsPinned?: number;
  /** the versions versionsPinned counts */
  pinnedVersions?: Array<{ dataName: string; version: number }>;
}

export interface FinalizeVersionOptions {
  /**
   * the caller synced content on the handle that wrote it; otherwise a durable
   * repository syncs it before publishing the version
   */
  readonly contentSynced?: boolean;
  /** what the caller counted and hashed as it wrote, so the content is not read back */
  readonly written?: { readonly size: number; readonly checksum: string };
}

export interface DeferredWriteReceipt {
  readonly type: ModelType;
  readonly modelId: string;
  readonly dataName: string;
  readonly version: number;
  readonly replacedSpec?: ReplacedSpec;
}

export interface RenameForward {
  modelType: ModelType;
  modelId: string;
  dataName: string;
  renamedTo: string;
}

export interface FindAllGlobalOptions {
  renames?: RenameForward[];
  /** checked between model directories, so a walk stops within one model */
  signal?: AbortSignal;
}

export interface UnreadableModelRecord {
  modelType: ModelType;
  modelId: string;
  dataName?: string;
  error: unknown;
}

export interface FindAllForTypeOptions {
  unreadable?: UnreadableModelRecord[];
}

export interface AgedDataVersion {
  type: ModelType;
  modelId: string;
  dataName: string;
  version: number;
  createdAt: Date;
  size: number;
}

export interface AgedDataVersionPage {
  versions: AgedDataVersion[];
  cursor?: string;
}

export interface FindVersionsCreatedBeforeOptions {
  limit: number;
  cursor?: string;
  excludeTypes?: readonly string[];
}

export interface BehaviorRef {
  modelType: string;
  modelId: string;
}

/**
 * false leaves a behavior's data for a later pass: a writer may be changing it,
 * and a latest marker rewritten under it would move backwards
 */
export type BehaviorDataGuard = (
  modelType: string,
  modelId: string,
) => Promise<boolean>;

export interface DeclaredGarbageBatchOptions {
  /** versions removed per call, and names examined, at most */
  limit: number;
  cursor?: string;
  /** the clock a duration limit is judged by */
  now: number;
  mayChange?: BehaviorDataGuard;
  /**
   * whether the guard was asked to lock the behavior before the batch; a
   * refusal it was never offered ends the batch rather than counting as busy
   */
  offered?: (modelType: string, modelId: string) => boolean;
}

export interface DeclaredGarbageBatchResult {
  versionsRemoved: number;
  bytesReclaimed: number;
  /** names that lost versions, so a pass can count each name once */
  touched: string[];
  failed: number;
  /** names left for a later pass because their behavior was busy */
  busy?: number;
  /** versions past their limit kept because a surviving log still shows them */
  versionsPinned?: number;
  /** absent once every name has been examined */
  cursor?: string;
}

export interface UnifiedDataRepository {
  /**
   * catalog rows this repository produces, at runtime and in backfill, are
   * stamped with it; SOLO_NAMESPACE ('') in solo mode
   */
  readonly namespace: Namespace;

  /**
   * save, committed now as its own commit instead of joining the open unit;
   * where writes are already durable or cannot commit early, an ordinary save
   */
  saveNow?(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<{ version: number; checksum?: string }>;

  /**
   * not scoped to namespace and never touches local storage; absent when the
   * datastore has no remote to read from
   */
  readonly fetchForeignContent?: ForeignContentFetcher;

  /** decoders of stored content consult it; absent means the default guard */
  readonly loadGuard?: ResourceLoadGuard;

  /** the resource writer's size limits; absent means the defaults */
  resolveResourceSizePolicy?(): Promise<ResourceSizePolicy>;

  findAllGlobal(options?: FindAllGlobalOptions): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  >;

  findAllForType(
    type: ModelTypeInput,
    options?: FindAllForTypeOptions,
  ): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  >;

  findByName(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Data | null>;

  findById(
    type: ModelType,
    modelId: string,
    dataId: DataId,
    version?: number,
  ): Promise<Data | null>;

  listVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<number[]>;

  findAllForModel(
    type: ModelTypeInput,
    modelId: string,
    options?: FindAllGlobalOptions,
  ): Promise<Data[]>;

  /**
   * every data name stored under the model, including one renamed away;
   * absent where only findAllForModel can list names
   */
  listDataNames?(type: ModelType, modelId: string): Promise<string[]>;

  /**
   * reads each data name only when the consumer asks for it, so a caller that
   * stops early does not pay for the rest
   */
  iterateForModel(type: ModelTypeInput, modelId: string): AsyncIterable<Data>;

  save(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<
    { version: number; checksum?: string; replacedSpec?: ReplacedSpec }
  >;

  append(
    type: ModelType,
    modelId: string,
    dataName: string,
    content: Uint8Array,
  ): Promise<void>;

  stream(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array>;

  getContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null>;

  /**
   * the bytes as stored, never resolved through a content reference: for
   * checksums, copies and restatement of the version itself
   */
  getStoredContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null>;

  streamStored(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array>;

  /**
   * a lazily hydrating cache can hold metadata without content, or older
   * content; a missing or short file is downloaded via the hydrate hook.
   * acceptedShort: still short after a refresh, so the remote's is short too
   */
  ensureContentLocal(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
    knownSize?: number,
  ): Promise<ContentAvailability>;

  /**
   * true when an absent content file may be one the datastore owes this
   * checkout, filled on an async read; a synchronous read must not judge it gone
   */
  contentMayBeOwed?(): boolean;

  /**
   * true when the file is not shorter than size, or a recent refresh found the
   * remote's copy short too; always true when the repository cannot hydrate,
   * since nothing would replace the file
   */
  isContentAcceptedSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
    size: number,
  ): boolean;

  delete(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<void>;

  /**
   * soft delete: version directories remain on disk but the data becomes
   * inaccessible
   */
  removeLatestMarker(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<void>;

  /**
   * deferred registers the version as pending before any content is written;
   * durable means content written through the caller's own handle is synced on
   * it before finalizing, via syncContent when set, naming the temp file the
   * handle wrote when it is not contentPath
   */
  allocateVersion(
    type: ModelType,
    modelId: string,
    data: Data,
    options?: { deferred?: boolean },
  ): Promise<
    {
      version: number;
      contentPath: string;
      priorVersions: number[];
      durable?: boolean;
      syncContent?: (file: Deno.FsFile, temp?: string) => Promise<void>;
      replacedSpec?: ReplacedSpec;
    }
  >;

  /**
   * sha256 is set where save would report its checksum
   */
  finalizeVersion(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    priorVersions?: number[],
    options?: FinalizeVersionOptions,
  ): Promise<{ size: number; checksum: string; sha256?: string }>;

  /**
   * inserts a catalog row with both latest flags 0, so the data is invisible to
   * latest-based reads until advanceLatestMarkers is called
   */
  saveDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<DeferredWriteReceipt>;

  finalizeVersionDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    priorVersions?: number[],
    options?: FinalizeVersionOptions,
  ): Promise<{ receipt: DeferredWriteReceipt; size: number; checksum: string }>;

  /**
   * partial failure is tolerated: one failed marker is logged and the rest
   * continue
   */
  advanceLatestMarkers(receipts: DeferredWriteReceipt[]): Promise<void>;

  rollbackVersions(receipts: DeferredWriteReceipt[]): Promise<void>;

  nextId(): DataId;

  getPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string;

  /** the stored content's file, never a resolved copy */
  getContentPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string;

  /**
   * a local file holding what getContent returns: the stored file, or for a
   * referenced log a resolved copy materialised on first use
   */
  readablePath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<string>;

  collectGarbage(
    type: ModelType,
    modelId: string,
    options?: { dryRun?: boolean },
  ): Promise<GarbageCollectionResult>;

  rename(
    type: ModelType,
    modelId: string,
    oldName: string,
    newName: string,
  ): Promise<
    {
      oldName: string;
      newName: string;
      copiedVersion: number;
      newVersion: number;
    }
  >;

  getLatestVersionSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number | null;

  findByNameSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Data | null;

  listVersionsSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number[];

  getContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null;

  getStoredContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null;

  findAllForModelSync(type: ModelType, modelId: string): Data[];

  /**
   * findAllForModelSync, plus the newest live version of each other spec a
   * name's history holds since its last deletion marker
   */
  findSpecLatestForModelSync(type: ModelType, modelId: string): Data[];

  findAllGlobalSync(options?: FindAllGlobalOptions): Array<
    { data: Data; modelType: ModelType; modelId: string }
  >;

  /**
   * a name whose latest version is a deletion marker is returned (it is a
   * catalog row); a rename marker is not
   */
  findByTaggedName(
    modelName: string,
    dataName: string,
  ): Promise<Array<{ data: Data; modelType: ModelType; modelId: string }>>;

  /**
   * in-flight deferred writes are never listed; absent when the repository
   * cannot list by age
   */
  /**
   * later writes allocate above version so numbers never go back once retention
   * deletes the newest versions; optional, absent means numbers may be reused
   */
  raiseVersionFloor?(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<void>;

  findVersionsCreatedBefore?(
    cutoff: Date,
    options: FindVersionsCreatedBeforeOptions,
  ): Promise<AgedDataVersionPage>;

  /**
   * applies each name's declared garbageCollection a bounded batch at a time,
   * resuming from cursor; absent when the repository has no catalog to page
   */
  collectDeclaredGarbageBatch?(
    options: DeclaredGarbageBatchOptions,
  ): Promise<DeclaredGarbageBatchResult>;

  /**
   * read-only: the behaviors of the names the next declared-limit batch from
   * cursor examines, at most limit names
   */
  declaredGarbageCandidates?(
    options: { limit: number; cursor?: string },
  ): Promise<BehaviorRef[]>;

  /**
   * a version written but not yet promoted or rolled back; deleting the name
   * would lose it
   */
  hasPendingVersions?(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<boolean>;

  /**
   * the commit log counts the version as live but holds no record of it, so a
   * delete of it loses nothing; only a format 3 datastore can answer true
   */
  isStrayVersion?(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<boolean>;

  /**
   * each tagged spec's newest live version that is not its name's latest; a
   * nomination only, read the version itself before acting on it
   */
  olderSpecLatestVersions?(
    type: ModelType,
    modelId: string,
  ): Promise<Array<{ dataName: string; version: number }>>;
}

/**
 * which log version a copy resolves, and from which bytes: one log's copy
 * never answers for another's, and a copy is never stale
 */
export interface ResolvedCopyKey {
  readonly modelType: string;
  readonly modelId: string;
  readonly logDataId: string;
  readonly logVersion: number;
  readonly storedChecksum: string;
  readonly resultSha256: string;
}

/**
 * per-machine files holding resolved logs for path readers, evicted least
 * recently used; kept outside every cache and directory a datastore syncs
 */
export interface ResolvedCopyStore {
  /** a complete copy's path, marked as used; null when there is none */
  lookup(key: ResolvedCopyKey): Promise<string | null>;

  /**
   * writes content to a temp file renamed in once it matches expected, then
   * evicts beyond the store's budget, never the copy just written
   */
  put(
    key: ResolvedCopyKey,
    content: ReadableStream<Uint8Array>,
    expected: { readonly size: number; readonly sha256: string },
  ): Promise<string>;

  /** the copy gone, if there was one */
  remove(key: ResolvedCopyKey): Promise<void>;
}
