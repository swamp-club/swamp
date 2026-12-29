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

import { dirname, join, relative, SEPARATOR } from "@std/path";
import { createHash } from "node:crypto";
import { UserError } from "../../../domain/errors.ts";
import {
  type ControlPlaneCandidate,
  type DatastoreSyncService,
  type LocalSyncState,
  missingMigrationReadMembers,
  type RemoteIndexEntry,
  type RemoteUnindexedObject,
} from "../../../domain/datastore/datastore_sync_service.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../../domain/datastore/datastore_format.ts";
import {
  ALWAYS_LOCAL_SUBDIRS,
  DEFAULT_DATASTORE_SUBDIRS,
} from "../../../domain/datastore/datastore_config.ts";
import {
  classifyV2Path,
  classifyV2RootName,
  REFUSING_EXCLUSIONS,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { CONTROL_PLANE_NOT_CARRIED_PREFIXES } from "../../../domain/datastore/control_plane_carry.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { pendingPublishDir } from "../../persistence/pending_publish_store.ts";

/** a live serve's beat, which the freeze refuses on, beside the shared rule */
const SKIPPED_CONTROL_PREFIXES = [
  "heartbeats/",
  ...CONTROL_PLANE_NOT_CARRIED_PREFIXES,
] as const;

const MD5_CANDIDATE = /^[0-9a-f]{32}$/;
const MAX_LISTED_PATHS = 50;

export class V2BucketReadRefusedError extends UserError {
  readonly paths: readonly string[];

  constructor(code: string, message: string, paths: readonly string[] = []) {
    const shown = paths.slice(0, MAX_LISTED_PATHS);
    const more = paths.length > shown.length
      ? ` (and ${paths.length - shown.length} more)`
      : "";
    super(
      shown.length > 0 ? `${message}: ${shown.join(", ")}${more}` : message,
      code,
    );
    this.name = "V2BucketReadRefusedError";
    this.paths = [...paths];
  }
}

export interface ReadV2BucketTreeOptions {
  readonly service: DatastoreSyncService;
  readonly namespace?: string;
  /** the checkout's cache root, or a full read through fetchContent */
  readonly source: { readonly cacheRoot: string } | "full-read";
  /** created 0700 when absent; an existing one must be empty and 0700 */
  readonly scratchDir: string;
  /** authoritative only while the caller holds the datastore lock */
  readonly mode: "authoritative" | "rehearsal";
  readonly fetchConcurrency?: number;
  /** bytes of fetched objects held at once; a larger object runs alone */
  readonly fetchBudgetBytes?: number;
  readonly maxObjectBytes?: number;
  readonly signal?: AbortSignal;
  /** a test seam between judging a cached file and re-reading its stat */
  readonly afterCopy?: (relPath: string) => Promise<void>;
  /** the freeze's nonce, so the reads pass the migration's own marker */
  readonly migrationNonce?: string;
}

export interface FrozenEntry {
  readonly relPath: string;
  readonly objectKey: string;
  readonly size: number;
  readonly sha256?: string;
  /** absent for an entry the listing held no object for */
  readonly version?: string;
}

export interface V2BucketFreezePoint {
  readonly mode: "authoritative" | "rehearsal";
  /** the namespace read; absent for the root */
  readonly namespace?: string;
  readonly fingerprint: string;
  readonly entries: readonly FrozenEntry[];
  /** each copied key's sha256, and its version when the provider read one */
  readonly controlPlane: Readonly<
    Record<string, { readonly sha256: string; readonly version?: string }>
  >;
  /** the index objects the read used; compare the whole map, keys included */
  readonly indexVersions?: Readonly<Record<string, string>>;
  /** root keys a confirmed move left behind, outside the namespace's lock */
  readonly rootControlPlane?: Readonly<
    Record<string, { readonly sha256: string; readonly version: string }>
  >;
}

export interface V2BucketReadReport {
  readonly mode: "authoritative" | "rehearsal";
  readonly trustedByVersion: number;
  readonly trustedByMd5: number;
  readonly fetched: number;
  readonly refetched: number;
  readonly bytesFetched: number;
  /** index entries the listing held no object for */
  readonly droppedNoObject: readonly string[];
  /** cache files the remote index no longer lists */
  readonly droppedFromCache: readonly string[];
  /** indexed, cached and gone from the bucket, but never moved, so not refused */
  readonly missingNotMoved: readonly string[];
  /** entries whose bytes do not hash to the index's sha256 */
  readonly indexDisagreements: readonly string[];
  /** cached files that were neither proven nor edited: replaced by a fetch */
  readonly replacedUnproven: readonly string[];
  readonly controlPlaneFiles: number;
  /** objects the index does not name, left in v2; unchecked when unlisted */
  readonly orphans: V2Orphans;
}

export interface V2Orphans {
  /** false when the provider could not list them: never read as none */
  readonly checked: boolean;
  /** by top-level path, largest first */
  readonly groups: readonly {
    readonly prefix: string;
    readonly count: number;
    readonly bytes: number;
  }[];
}

export interface V2BucketTree {
  readonly report: V2BucketReadReport;
  readonly freezePoint: V2BucketFreezePoint;
}

interface Counts {
  version: number;
  md5: number;
  fetched: number;
  refetched: number;
  bytes: number;
  disagreements: string[];
  replaced: string[];
  edited: string[];
}

/** writes nothing to the cache or the remote */
export async function readV2BucketTree(
  options: ReadV2BucketTreeOptions,
): Promise<V2BucketTree> {
  const { service, mode, signal } = options;
  const namespace = options.namespace || undefined;
  const missing = missingMigrationReadMembers(service);
  if (missing.length > 0) {
    throw new V2BucketReadRefusedError(
      "missing_members",
      `The datastore provider cannot be read for migration; it lacks ${
        missing.join(", ")
      }`,
    );
  }
  if (
    namespace !== undefined && typeof service.readControlPlane !== "function"
  ) {
    throw new V2BucketReadRefusedError(
      "namespaced_source_unsupported",
      `Namespace ${
        JSON.stringify(namespace)
      } cannot be migrated with this datastore extension: its control plane needs readControlPlane; update the extension, then retry`,
    );
  }
  const cache = options.source === "full-read" ? undefined : options.source;
  const scratch = await prepareScratch(options.scratchDir, cache?.cacheRoot);

  let state: LocalSyncState | undefined;
  if (cache) {
    state = await service.localSyncState!({ namespace, signal });
    await refuseUncleanCache(state, cache.cacheRoot);
  }

  const snapshot = await readSnapshot(
    service,
    namespace,
    signal,
    options.migrationNonce,
  );
  const entries = new Map<string, RemoteIndexEntry>();
  for (const entry of snapshot.entries) entries.set(entry.relPath, entry);
  const working = [...entries.values()].filter((e) => e.object !== undefined);
  const droppedNoObject = [...entries.values()]
    .filter((e) => e.object === undefined).map((e) => e.relPath).sort();
  await refuseUnmigratablePaths(working, scratch);

  const plane = await readPlane(
    service,
    namespace,
    state,
    signal,
    options.migrationNonce,
  );
  const cacheDir = cache === undefined
    ? undefined
    : namespace === undefined
    ? cache.cacheRoot
    : join(cache.cacheRoot, namespace);
  const { dropped: droppedFromCache, missingNotMoved } =
    cacheDir !== undefined && state
      ? await classifyCacheFiles(service, state, cacheDir, entries, namespace)
      : { dropped: [], missingNotMoved: [] };

  const counts: Counts = {
    version: 0,
    md5: 0,
    fetched: 0,
    refetched: 0,
    bytes: 0,
    disagreements: [],
    replaced: [],
    edited: [],
  };
  await placeEntries(
    options,
    scratch,
    working,
    cacheDir,
    state,
    counts,
  );
  if (counts.edited.length > 0) {
    throw new V2BucketReadRefusedError(
      "edited_outside_swamp",
      "Cached files differ from the objects they were downloaded as, so they were edited outside swamp; push or discard the edits, then retry",
      counts.edited.sort(),
    );
  }

  const controlPlane = await writePlane(plane.entries, scratch);
  return {
    report: {
      mode,
      trustedByVersion: counts.version,
      trustedByMd5: counts.md5,
      fetched: counts.fetched,
      refetched: counts.refetched,
      bytesFetched: counts.bytes,
      droppedNoObject,
      droppedFromCache,
      missingNotMoved,
      indexDisagreements: counts.disagreements.sort(),
      replacedUnproven: counts.replaced.sort(),
      controlPlaneFiles: Object.keys(controlPlane).length,
      orphans: snapshot.orphans,
    },
    freezePoint: freezePointOf(
      mode,
      namespace,
      snapshot,
      entries,
      controlPlane,
      plane.ignored,
    ),
  };
}

/**
 * The freeze point as `readV2BucketTree` would record it, read again with no
 * data fetched and nothing written, to compare against the one recorded.
 */
export async function readFreezePointOnly(
  service: DatastoreSyncService,
  options: {
    readonly namespace?: string;
    readonly signal?: AbortSignal;
    readonly migrationNonce?: string;
  } = {},
): Promise<V2BucketFreezePoint> {
  const namespace = options.namespace || undefined;
  const { signal } = options;
  const missing = missingMigrationReadMembers(service);
  if (missing.length > 0) {
    throw new V2BucketReadRefusedError(
      "missing_members",
      `The datastore provider cannot be read for migration; it lacks ${
        missing.join(", ")
      }`,
    );
  }
  // root keys are judged against the cache's own record, as the frozen read did
  const state = await service.localSyncState!({ namespace, signal });
  const snapshot = await readSnapshot(
    service,
    namespace,
    signal,
    options.migrationNonce,
  );
  const entries = new Map<string, RemoteIndexEntry>();
  for (const entry of snapshot.entries) entries.set(entry.relPath, entry);
  const plane = await readPlane(
    service,
    namespace,
    state,
    signal,
    options.migrationNonce,
  );
  return freezePointOf(
    "authoritative",
    namespace,
    snapshot,
    entries,
    hashPlane(plane.entries),
    plane.ignored,
  );
}

function freezePointOf(
  mode: "authoritative" | "rehearsal",
  namespace: string | undefined,
  snapshot: {
    fingerprint: string;
    indexVersions?: Readonly<Record<string, string>>;
  },
  entries: ReadonlyMap<string, RemoteIndexEntry>,
  controlPlane: Record<string, { sha256: string; version?: string }>,
  ignored: readonly ControlPlaneCandidate[],
): V2BucketFreezePoint {
  return {
    mode,
    ...(namespace === undefined ? {} : { namespace }),
    fingerprint: snapshot.fingerprint,
    entries: [...entries.values()].map((e) => ({
      relPath: e.relPath,
      objectKey: e.objectKey,
      size: e.size,
      ...(e.sha256 ? { sha256: e.sha256 } : {}),
      ...(e.object ? { version: e.object.version } : {}),
    })).sort((a, b) => a.relPath < b.relPath ? -1 : 1),
    controlPlane,
    ...(ignored.length === 0 ? {} : {
      rootControlPlane: Object.fromEntries(
        ignored.map((c) => [c.objectKey, {
          sha256: createHash("sha256").update(c.bytes).digest("hex"),
          version: c.version,
        }]),
      ),
    }),
    ...(snapshot.indexVersions === undefined
      ? {}
      : { indexVersions: snapshot.indexVersions }),
  };
}

/** the scratch root, created first so its real path can be compared */
async function prepareScratch(
  scratchDir: string,
  cacheRoot: string | undefined,
): Promise<string> {
  try {
    // Not recursive: a missing parent is the caller's mistake, not ours.
    await Deno.mkdir(scratchDir, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    const info = await Deno.lstat(scratchDir);
    if (!info.isDirectory) {
      throw new V2BucketReadRefusedError(
        "scratch_not_fresh",
        `${scratchDir} is not a directory`,
      );
    }
    for await (const _ of Deno.readDir(scratchDir)) {
      throw new V2BucketReadRefusedError(
        "scratch_not_fresh",
        `${scratchDir} is not empty; the tree is built in a fresh directory`,
      );
    }
    // Windows reports 0o777 for every directory: its access is in ACLs, not mode bits
    if (
      Deno.build.os !== "windows" && info.mode !== null &&
      (info.mode & 0o077) !== 0
    ) {
      throw new V2BucketReadRefusedError(
        "scratch_mode",
        `${scratchDir} is readable by others; the tree can hold control-plane secrets, so it must be 0700`,
      );
    }
  }
  const scratch = await Deno.realPath(scratchDir);
  if (cacheRoot !== undefined) {
    const cache = await Deno.realPath(cacheRoot);
    if (isWithin(scratch, cache) || isWithin(cache, scratch)) {
      throw new V2BucketReadRefusedError(
        "scratch_overlaps_cache",
        `${scratchDir} and the cache ${cacheRoot} overlap; the tree is never built in the cache`,
      );
    }
  }
  return scratch;
}

function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(SEPARATOR) &&
    !/^[A-Za-z]:/.test(rel));
}

async function refuseUncleanCache(
  state: LocalSyncState,
  cacheRoot: string,
): Promise<void> {
  if (state.lazy) {
    throw new V2BucketReadRefusedError(
      "cache_lazy",
      "The cache was pulled lazily, so it lacks raw data; pull it in full or read the datastore in full",
    );
  }
  if (state.fingerprint === undefined) {
    throw new V2BucketReadRefusedError(
      "no_sync_state",
      "The cache has no sync state to judge it by; pull it, or read the datastore in full",
    );
  }
  if (state.dirtyPathsOverflowed) {
    throw new V2BucketReadRefusedError(
      "cache_dirty",
      "The cache has more unpushed changes than it lists; push them, then retry",
    );
  }
  if (state.dirtyPaths.length > 0) {
    throw new V2BucketReadRefusedError(
      "cache_dirty",
      "The cache has unpushed changes; push them, then retry",
      [...state.dirtyPaths].sort(),
    );
  }
  if (state.dirty) {
    throw new V2BucketReadRefusedError(
      "cache_dirty",
      "The cache has unpushed work; push it, then retry",
    );
  }
  // Keyed by the cache root, not a namespace's directory. Any record refuses,
  // parseable or not: telling a stale one apart needs the version's data id.
  const pending: string[] = [];
  try {
    for await (const item of Deno.readDir(pendingPublishDir(cacheRoot))) {
      if (item.isFile && item.name.endsWith(".json")) pending.push(item.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (pending.length > 0) {
    throw new V2BucketReadRefusedError(
      "pending_publish",
      `Data versions are waiting to be published from ${
        pendingPublishDir(cacheRoot)
      }; run a sync to publish them, or remove a record whose model is gone, then retry`,
      pending.sort(),
    );
  }
}

/** report only: a listing that fails is unchecked, never an error */
async function orphansOf(
  service: DatastoreSyncService,
  unindexed: AsyncIterable<RemoteUnindexedObject> | undefined,
): Promise<V2Orphans> {
  if (unindexed === undefined) return { checked: false, groups: [] };
  const groups = new Map<string, { count: number; bytes: number }>();
  try {
    for await (const object of unindexed) {
      if (service.isInternalPath?.(object.relPath) === true) continue;
      const prefix = object.relPath.split("/")[0];
      const group = groups.get(prefix) ?? { count: 0, bytes: 0 };
      group.count++;
      group.bytes += object.size;
      groups.set(prefix, group);
    }
  } catch {
    return { checked: false, groups: [] };
  }
  return {
    checked: true,
    groups: [...groups].map(([prefix, g]) => ({ prefix, ...g }))
      .sort((a, b) => b.bytes - a.bytes || a.prefix.localeCompare(b.prefix)),
  };
}

async function readSnapshot(
  service: DatastoreSyncService,
  namespace: string | undefined,
  signal: AbortSignal | undefined,
  migrationNonce: string | undefined,
): Promise<
  {
    fingerprint: string;
    entries: RemoteIndexEntry[];
    indexVersions?: Readonly<Record<string, string>>;
    orphans: V2Orphans;
  }
> {
  try {
    const snapshot = await service.readRemoteIndex!({
      namespace,
      signal,
      migrationNonce,
    });
    const entries: RemoteIndexEntry[] = [];
    for await (const entry of snapshot.entries) entries.push(entry);
    return {
      fingerprint: snapshot.fingerprint,
      entries,
      orphans: await orphansOf(service, snapshot.unindexed),
      ...(snapshot.indexVersions === undefined
        ? {}
        : { indexVersions: snapshot.indexVersions }),
    };
  } catch (error) {
    throw remoteRefusal(error);
  }
}

/** a provider's coded refusal, its paths read from the fields it carries */
function remoteRefusal(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return error;
  const missing = (error as { missing?: unknown }).missing;
  const rejected = (error as { rejected?: unknown }).rejected;
  const paths = Array.isArray(missing)
    ? missing.filter((p): p is string => typeof p === "string")
    : Array.isArray(rejected)
    ? rejected.map((r) => (r as { relPath?: unknown })?.relPath)
      .filter((p): p is string => typeof p === "string")
    : [];
  return new V2BucketReadRefusedError(code, error.message, paths);
}

/** refused before any write: what the pipeline would refuse, and collisions */
async function refuseUnmigratablePaths(
  working: readonly RemoteIndexEntry[],
  scratch: string,
): Promise<void> {
  const unknown = working.filter((e) =>
    classifyV2RootName(e.relPath.split("/")[0], DEFAULT_DATASTORE_SUBDIRS) ===
      undefined
  ).map((e) => e.objectKey);
  if (unknown.length > 0) {
    throw new V2BucketReadRefusedError(
      "path_unclassified",
      "Objects sit under top-level names the v2 layout does not have",
      unknown.sort(),
    );
  }
  const paths = new Set(working.map((e) => e.relPath));
  const clashes = working.filter((e) => {
    const parts = e.relPath.split("/");
    return parts.slice(1).some((_, i) =>
      paths.has(parts.slice(0, i + 1).join("/"))
    );
  }).map((e) => e.relPath);
  if (clashes.length > 0) {
    throw new V2BucketReadRefusedError(
      "path_conflict",
      "Objects sit under a path that is itself a file",
      clashes.sort(),
    );
  }
  const folding = await probeFolding(scratch);
  if (!folding.caseInsensitive && !folding.normalizes) return;
  const seen = new Map<string, string>();
  const collisions: string[] = [];
  for (const entry of working) {
    let key = entry.relPath;
    if (folding.normalizes) key = key.normalize("NFC");
    if (folding.caseInsensitive) key = key.toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) collisions.push(`${prior} / ${entry.relPath}`);
    else seen.set(key, entry.relPath);
  }
  if (collisions.length > 0) {
    throw new V2BucketReadRefusedError(
      "path_collision",
      "The scratch filesystem folds these paths into one file",
      collisions.sort(),
    );
  }
}

async function probeFolding(
  scratch: string,
): Promise<{ caseInsensitive: boolean; normalizes: boolean }> {
  const id = crypto.randomUUID();
  const upper = join(scratch, `.probe-${id}-A`);
  const decomposed = join(scratch, `.probe-${id}-é`);
  await Deno.writeFile(upper, new Uint8Array());
  await Deno.writeFile(decomposed, new Uint8Array());
  try {
    const exists = async (path: string) => {
      try {
        await Deno.lstat(path);
        return true;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    };
    return {
      caseInsensitive: await exists(join(scratch, `.probe-${id}-a`)),
      normalizes: await exists(join(scratch, `.probe-${id}-é`)),
    };
  } finally {
    await Deno.remove(upper);
    await Deno.remove(decomposed);
  }
}

/**
 * Cache files the remote index does not list: dropped when a peer deleted
 * them or their record still matches them, refused as unpushed otherwise.
 */
async function classifyCacheFiles(
  service: DatastoreSyncService,
  state: LocalSyncState,
  cacheRoot: string,
  entries: ReadonlyMap<string, RemoteIndexEntry>,
  namespace: string | undefined,
): Promise<{ dropped: string[]; missingNotMoved: string[] }> {
  const peerDeleted = new Set(state.peerDeleted);
  const dropped: string[] = [];
  const missingNotMoved: string[] = [];
  const unpushed: string[] = [];
  const lost: string[] = [];
  const symlinks: string[] = [];
  for await (const { rel, info } of walkCache(cacheRoot)) {
    if (service.isInternalPath!(rel) || isStrayNamespacePath(rel, namespace)) {
      continue;
    }
    if (info.isSymlink) {
      symlinks.push(rel);
      continue;
    }
    const entry = entries.get(rel);
    if (entry !== undefined) {
      if (entry.object === undefined) {
        (notMoved(rel) ? missingNotMoved : lost).push(rel);
      }
      continue;
    }
    if (peerDeleted.has(rel) || recordMatches(state, rel, info)) {
      dropped.push(rel);
    } else {
      unpushed.push(rel);
    }
  }
  if (symlinks.length > 0) {
    throw new V2BucketReadRefusedError(
      "cache_symlink",
      "Cache files are symbolic links, which a v2 sync never writes; replace them with the files, then retry",
      symlinks.sort(),
    );
  }
  if (lost.length > 0) {
    throw new V2BucketReadRefusedError(
      "object_missing_cached",
      "The index lists these files and the cache holds them, but the bucket has lost their objects; restore the objects, then retry",
      lost.sort(),
    );
  }
  if (unpushed.length > 0) {
    throw new V2BucketReadRefusedError(
      "unpushed_files",
      "Cache files are in no index and have no download record, so they were never pushed; push them or remove them, then retry",
      unpushed.sort(),
    );
  }
  return { dropped: dropped.sort(), missingNotMoved: missingNotMoved.sort() };
}

/** a path the manifest leaves behind without refusing, as a catalog export */
function notMoved(rel: string): boolean {
  const parts = rel.split("/");
  const root = classifyV2RootName(parts[0], DEFAULT_DATASTORE_SUBDIRS);
  if (root?.kind === "excluded") return !REFUSING_EXCLUSIONS.has(root.reason);
  if (root?.kind !== "walked" || parts.length === 1) return false;
  const classified = classifyV2Path(rel);
  return "excluded" in classified &&
    !REFUSING_EXCLUSIONS.has(classified.excluded.reason);
}

/** files and symlinks under the cache root, namespace directories left out */
async function* walkCache(
  root: string,
): AsyncGenerator<{ rel: string; info: Deno.FileInfo }> {
  const stack: string[] = [""];
  while (stack.length > 0) {
    const dirRel = stack.pop()!;
    const dir = dirRel === "" ? root : join(root, ...dirRel.split("/"));
    let items: Deno.DirEntry[];
    try {
      items = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    for (const item of items) {
      const rel = dirRel === "" ? item.name : `${dirRel}/${item.name}`;
      if (item.isDirectory) {
        // another namespace's directory never belongs to this source
        if (
          dirRel === "" &&
          await exists(join(root, item.name, ".namespace.json"))
        ) {
          continue;
        }
        stack.push(rel);
      } else if (item.isFile || item.isSymlink) {
        yield { rel, info: await Deno.lstat(join(root, ...rel.split("/"))) };
      }
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/**
 * a doubled <ns>/<ns>/data/ copy an old hydrate left, which push skips; a
 * namespace named like a layout directory makes the path ambiguous, so never
 */
function isStrayNamespacePath(rel: string, namespace: string | undefined) {
  if (
    namespace === undefined ||
    (DEFAULT_DATASTORE_SUBDIRS as readonly string[]).includes(namespace) ||
    (ALWAYS_LOCAL_SUBDIRS as readonly string[]).includes(namespace)
  ) {
    return false;
  }
  return rel.startsWith(`${namespace}/data/`);
}

function recordMatches(
  state: LocalSyncState,
  rel: string,
  info: Deno.FileInfo,
): boolean {
  const record = state.fileRecord(rel);
  return record !== undefined && info.mtime !== null &&
    record.mtime === info.mtime.toISOString() && record.size === info.size;
}

async function placeEntries(
  options: ReadV2BucketTreeOptions,
  scratch: string,
  working: readonly RemoteIndexEntry[],
  cacheRoot: string | undefined,
  state: LocalSyncState | undefined,
  counts: Counts,
): Promise<void> {
  const concurrency = options.fetchConcurrency ?? 32;
  const budget = options.fetchBudgetBytes ?? 256 * 1024 * 1024;
  const cap = options.maxObjectBytes ?? 1024 * 1024 * 1024;
  const tooLarge = working.filter((e) => e.object!.size > cap)
    .map((e) => e.objectKey);
  if (tooLarge.length > 0) {
    throw new V2BucketReadRefusedError(
      "object_too_large",
      `Objects exceed the ${cap}-byte limit a fetch may hold in memory`,
      tooLarge.sort(),
    );
  }
  let inFlightBytes = 0;
  let inFlight = 0;
  const waiters: (() => void)[] = [];
  const admit = async (size: number) => {
    // An object over the budget waits for an empty pipe and runs alone.
    while (
      inFlight >= concurrency ||
      (inFlight > 0 && inFlightBytes + size > budget)
    ) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    inFlight++;
    inFlightBytes += size;
  };
  const release = (size: number) => {
    inFlight--;
    inFlightBytes -= size;
    for (const wake of waiters.splice(0)) wake();
  };
  const tasks: Promise<void>[] = [];
  let failure: unknown;
  try {
    for (const entry of working) {
      options.signal?.throwIfAborted();
      if (failure !== undefined) break;
      const size = entry.object!.size;
      await admit(size);
      // a failure or an abort while this one waited stops the rest
      if (failure !== undefined || options.signal?.aborted) {
        release(size);
        options.signal?.throwIfAborted();
        break;
      }
      tasks.push(
        placeEntry(options, scratch, entry, cacheRoot, state, counts)
          .catch((error) => {
            failure ??= error;
          })
          .finally(() => release(size)),
      );
    }
  } finally {
    // Nothing may still be writing once this rejects.
    await Promise.allSettled(tasks);
  }
  if (failure !== undefined) throw failure;
}

async function placeEntry(
  options: ReadV2BucketTreeOptions,
  scratch: string,
  entry: RemoteIndexEntry,
  cacheRoot: string | undefined,
  state: LocalSyncState | undefined,
  counts: Counts,
): Promise<void> {
  const object = entry.object!;
  const target = join(scratch, ...entry.relPath.split("/"));
  if (!isWithin(target, scratch)) {
    throw new V2BucketReadRefusedError(
      "path_unclassified",
      "An index entry leaves the tree",
      [entry.relPath],
    );
  }
  await Deno.mkdir(dirname(target), { recursive: true });
  const local = cacheRoot === undefined
    ? undefined
    : join(cacheRoot, ...entry.relPath.split("/"));
  const record = state?.fileRecord(entry.relPath);
  let info: Deno.FileInfo | undefined;
  if (local !== undefined) {
    try {
      info = await Deno.lstat(local);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (info !== undefined && !info.isFile) info = undefined;
  }

  if (local && info && info.size === object.size) {
    const byVersion = record?.readVersion !== undefined &&
      record.readVersion === object.version && info.mtime !== null &&
      record.mtime === info.mtime.toISOString() && record.size === info.size;
    const byMd5 = object.md5 !== undefined && MD5_CANDIDATE.test(object.md5);
    if (byVersion || byMd5) {
      const copied = await copyHashing(local, target);
      await options.afterCopy?.(entry.relPath);
      const after = await Deno.lstat(local).catch(() => undefined);
      const unchanged = after !== undefined && sameStat(info, after);
      // A same-size edit with its mtime put back keeps the stat; the index's
      // sha256, when there is one, still tells, and the fetch then judges it.
      const indexAgrees = entry.sha256 === undefined ||
        entry.sha256 === copied.sha256;
      if (byVersion && unchanged && indexAgrees) {
        counts.version++;
        return;
      }
      // The MD5 is of the bytes copied, so a later change cannot matter.
      if (byMd5 && copied.md5 === object.md5) {
        noteDisagreement(entry, copied.sha256, counts);
        counts.md5++;
        return;
      }
      await Deno.remove(target).catch(() => {});
    }
  }

  const bytes = await fetchChecked(options, entry, counts);
  await writeAtomic(target, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  noteDisagreement(entry, sha256, counts);
  counts.fetched++;
  counts.bytes += bytes.length;
  if (local && info) {
    // Only a cache file still at the version it was downloaded as can be
    // shown edited; any other difference proves nothing.
    const sameObject = record?.readVersion !== undefined &&
      record.readVersion === object.version;
    const localSha = (await hashFile(local)).sha256;
    if (localSha !== sha256) {
      if (sameObject) counts.edited.push(entry.relPath);
      else counts.replaced.push(entry.relPath);
    }
  }
}

function sameStat(a: Deno.FileInfo, b: Deno.FileInfo): boolean {
  return a.size === b.size && a.mtime?.getTime() === b.mtime?.getTime() &&
    a.ino === b.ino && a.ctime?.getTime() === b.ctime?.getTime();
}

function noteDisagreement(
  entry: RemoteIndexEntry,
  sha256: string,
  counts: Counts,
): void {
  if (entry.sha256 !== undefined && entry.sha256 !== sha256) {
    counts.disagreements.push(entry.relPath);
  }
}

/** the object's bytes, fetched again once when they do not match the listing */
async function fetchChecked(
  options: ReadV2BucketTreeOptions,
  entry: RemoteIndexEntry,
  counts: Counts,
): Promise<Uint8Array> {
  const object = entry.object!;
  const fetchOptions = options.namespace &&
      entry.objectKey.startsWith(`${options.namespace}/`)
    ? {
      namespace: options.namespace,
      signal: options.signal,
      migrationNonce: options.migrationNonce,
    }
    : { signal: options.signal, migrationNonce: options.migrationNonce };
  for (let attempt = 1;; attempt++) {
    const bytes = await options.service.fetchContent!(
      entry.objectKey,
      fetchOptions,
    );
    if (bytes !== null && bytes.length === object.size) return bytes;
    if (attempt >= 2) {
      throw new V2BucketReadRefusedError(
        bytes === null ? "object_vanished" : "object_mismatch",
        bytes === null
          ? "Objects the listing held were gone when fetched"
          : "Objects fetched twice did not match the size the listing gave",
        [entry.objectKey],
      );
    }
    counts.refetched++;
  }
}

async function copyHashing(
  from: string,
  to: string,
): Promise<{ md5: string; sha256: string }> {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  const temp = join(dirname(to), `.${crypto.randomUUID()}.tmp`);
  const source = await Deno.open(from, { read: true });
  let sink: Deno.FsFile;
  try {
    sink = await Deno.open(temp, { write: true, createNew: true });
  } catch (error) {
    source.close();
    throw error;
  }
  try {
    await source.readable.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          md5.update(chunk);
          sha256.update(chunk);
          controller.enqueue(chunk);
        },
      }),
    ).pipeTo(sink.writable);
    await Deno.rename(temp, to);
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
  return { md5: md5.digest("hex"), sha256: sha256.digest("hex") };
}

async function hashFile(path: string): Promise<{ sha256: string }> {
  const sha256 = createHash("sha256");
  const file = await Deno.open(path, { read: true });
  for await (const chunk of file.readable) sha256.update(chunk);
  return { sha256: sha256.digest("hex") };
}

async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const temp = join(dirname(path), `.${crypto.randomUUID()}.tmp`);
  try {
    await Deno.writeFile(temp, bytes, { createNew: true });
    await Deno.rename(temp, path);
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
}

interface PlaneEntry {
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly version?: string;
}

/** read before any write, so a refusal leaves the scratch empty */
async function readPlane(
  service: DatastoreSyncService,
  namespace: string | undefined,
  state: LocalSyncState | undefined,
  signal: AbortSignal | undefined,
  migrationNonce: string | undefined,
  heartbeats?: Map<string, Uint8Array>,
): Promise<{ entries: PlaneEntry[]; ignored: ControlPlaneCandidate[] }> {
  const skipped = heartbeats === undefined
    ? SKIPPED_CONTROL_PREFIXES
    : SKIPPED_CONTROL_PREFIXES.filter((p) => p !== "heartbeats/");
  // Re-applied here: a provider that reads too much must not widen the tree.
  const kept = (key: string) =>
    key !== DATASTORE_FORMAT_MARKER_KEY &&
    !SKIPPED_CONTROL_PREFIXES.some((prefix) => key.startsWith(prefix));
  const collect = (key: string, bytes: Uint8Array) => {
    if (heartbeats !== undefined && key.startsWith("heartbeats/")) {
      heartbeats.set(key, bytes);
    }
  };
  const entries: PlaneEntry[] = [];
  let ignored: ControlPlaneCandidate[] = [];
  if (typeof service.readControlPlane === "function") {
    let candidates: ControlPlaneCandidate[];
    try {
      const snapshot = await service.readControlPlane({
        namespace,
        signal,
        skipPrefixes: skipped,
        migrationNonce,
      });
      for await (const entry of snapshot.own) {
        collect(entry.key, entry.bytes);
        if (kept(entry.key)) entries.push(entry);
      }
      candidates = snapshot.rootCandidates.filter((c) => kept(c.key));
    } catch (error) {
      throw remoteRefusal(error);
    }
    if (candidates.length > 0) {
      ignored = judgeCandidates(
        candidates,
        entries,
        state?.controlPlaneKeysMigrated === true,
      );
    }
  } else {
    const source = service.controlPlaneStore!();
    for (const key of (await source.list("")).sort()) {
      if (heartbeats !== undefined && key.startsWith("heartbeats/")) {
        const beat = await source.get(key);
        if (beat !== null) collect(key, beat);
        continue;
      }
      if (!kept(key)) continue;
      const bytes = await source.get(key);
      if (bytes !== null) entries.push({ key, bytes });
    }
  }
  refuseUnsupportedKeys(entries.map((e) => e.key));
  return { entries, ignored };
}

/** a conflict refuses before the unmoved push remedy, which would overwrite the namespace's copy */
function judgeCandidates(
  candidates: readonly ControlPlaneCandidate[],
  own: readonly PlaneEntry[],
  moved: boolean,
): ControlPlaneCandidate[] {
  const ownByKey = new Map(own.map((e) => [e.key, e]));
  const conflicts: string[] = [];
  const missing: string[] = [];
  for (const candidate of candidates) {
    const mine = ownByKey.get(candidate.key);
    if (mine === undefined) missing.push(candidate.objectKey);
    else if (!sameBytes(candidate.bytes, mine.bytes)) {
      conflicts.push(`${candidate.objectKey} / _control/${candidate.key}`);
    }
  }
  if (conflicts.length > 0) {
    throw new V2BucketReadRefusedError(
      "control_plane_conflict",
      "Control-plane keys differ between the root and the namespace, and a move would overwrite the namespace's copy; decide which is right and remove the other, then retry",
      conflicts.sort(),
    );
  }
  if (moved && missing.length > 0) {
    throw new V2BucketReadRefusedError(
      "control_plane_root_after_move",
      "Root control-plane keys appeared after this namespace's control plane was moved, as a writer on an older extension leaves them; move or remove them, then retry",
      missing.sort(),
    );
  }
  if (!moved) {
    throw new V2BucketReadRefusedError(
      "control_plane_unmoved",
      "This namespace's control plane has root keys its sync has not moved; before the window, run 'swamp datastore sync --push' for this namespace with a datastore extension release that offers readControlPlane, then retry",
      candidates.map((c) => c.objectKey).sort(),
    );
  }
  return [...candidates];
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** keys FileSystemControlPlaneStore cannot hold, or would hide from the pipeline */
function refuseUnsupportedKeys(keys: readonly string[]): void {
  const all = new Set(keys);
  const bad = keys.filter((key) =>
    key.endsWith(".tmp") || key.startsWith("/") || key.endsWith("/") ||
    key.includes("\\") || /^[A-Za-z]:/.test(key) ||
    key.split("/").some((seg) => seg === "" || seg === "." || seg === "..") ||
    [...all].some((other) => other.startsWith(`${key}/`))
  );
  if (bad.length > 0) {
    throw new V2BucketReadRefusedError(
      "control_plane_key_unsupported",
      "Control-plane keys cannot be laid out as files in the tree",
      bad.sort(),
    );
  }
}

async function writePlane(
  entries: readonly PlaneEntry[],
  scratch: string,
): Promise<
  Record<string, { sha256: string; version?: string }>
> {
  const target = new FileSystemControlPlaneStore(scratch);
  for (const entry of [...entries].sort((a, b) => a.key < b.key ? -1 : 1)) {
    await target.put(entry.key, entry.bytes);
  }
  return hashPlane(entries);
}

function hashPlane(
  entries: readonly PlaneEntry[],
): Record<string, { sha256: string; version?: string }> {
  const hashed: Record<string, { sha256: string; version?: string }> = {};
  for (const entry of [...entries].sort((a, b) => a.key < b.key ? -1 : 1)) {
    hashed[entry.key] = {
      sha256: createHash("sha256").update(entry.bytes).digest("hex"),
      ...(entry.version === undefined ? {} : { version: entry.version }),
    };
  }
  return hashed;
}

export interface BucketControlPlane {
  /** the plane by key, before any carry rule */
  readonly entries: ReadonlyMap<string, Uint8Array>;
  /** root keys a namespace move would still have to carry */
  readonly leftAtRoot: readonly string[];
  readonly heartbeats: ReadonlyMap<string, Uint8Array>;
}

/**
 * the plane of a bucket datastore that setup moves away from, read the way the
 * migration reads it; writes nothing
 */
export async function readBucketControlPlane(
  service: DatastoreSyncService,
  namespace: string | undefined,
  signal?: AbortSignal,
): Promise<BucketControlPlane> {
  if (
    typeof service.readControlPlane !== "function" &&
    (namespace !== undefined || service.controlPlaneStore === undefined)
  ) {
    throw new V2BucketReadRefusedError(
      "namespaced_source_unsupported",
      namespace === undefined
        ? "The datastore extension offers no control-plane read; update the extension, then retry"
        : `Namespace ${
          JSON.stringify(namespace)
        } cannot have its control plane read by this datastore extension; update the extension, then retry`,
    );
  }
  const state = typeof service.localSyncState === "function"
    ? await service.localSyncState({ namespace, signal }).catch(() => undefined)
    : undefined;
  const heartbeats = new Map<string, Uint8Array>();
  const { entries, ignored } = await readPlane(
    service,
    namespace,
    state,
    signal,
    undefined,
    heartbeats,
  );
  return {
    entries: new Map(entries.map((e) => [e.key, e.bytes])),
    leftAtRoot: ignored.map((c) => c.objectKey).sort(),
    heartbeats,
  };
}
