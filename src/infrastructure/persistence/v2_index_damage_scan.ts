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

import { exists, walk } from "@std/fs";
import { createHash } from "node:crypto";
import { basename, join, relative, SEPARATOR } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import type { DatastoreSyncService } from "../../domain/datastore/datastore_sync_service.ts";
import {
  isReadableV2Version,
  keyOfV2DataName,
  parseLatestMarker,
  parseV2DataPath,
  type V2DataNameKey,
  type V2DataNameView,
  V2DataNameViewBuilder,
  type V2IndexDamageRepair,
  v2SalvageDestination,
  type V2SalvageVersion,
} from "../../domain/datastore/v2_index_damage.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { assertContainedPath } from "./safe_path.ts";
import { maxOf } from "../../domain/array_extrema.ts";

const MARKER_READS_AT_ONCE = 8;
import type { FileSystemUnifiedDataRepository } from "./unified_data_repository.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  CLOCK_SKEW_MARGIN_MS,
  serveHeartbeatFresh,
} from "../datastore_v3/migration/bucket_freeze.ts";

const encode = (text: string) => new TextEncoder().encode(text);

export async function scanV2BucketIndex(
  service: DatastoreSyncService,
  options: {
    readonly namespace?: string;
    readonly signal?: AbortSignal;
    /** the cache's copy; a marker's is used only when it holds the bytes the index records */
    readonly readLocal?: (relPath: string) => Promise<Uint8Array | null>;
    readonly fetchRemote: (relPath: string) => Promise<Uint8Array | null>;
  },
): Promise<V2DataNameView[]> {
  if (typeof service.readRemoteIndex !== "function") {
    throw new UserError(
      "This datastore extension cannot list its remote index, which the v2 index damage repair needs; update the extension, then retry.",
    );
  }
  const snapshot = await service.readRemoteIndex({
    ...(options.namespace ? { namespace: options.namespace } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const builder = new V2DataNameViewBuilder();
  const markerSha = new Map<string, string | undefined>();
  const sha = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  for await (const entry of snapshot.entries) {
    options.signal?.throwIfAborted();
    const present = entry.object !== undefined;
    // any local copy of a lost object counts, as migrate-v3's own refusal treats it: it is never deleted
    const cached = !present && parseV2DataPath(entry.relPath) !== undefined &&
      await options.readLocal?.(entry.relPath) != null;
    builder.add(entry.relPath, present, cached, entry.sha256);
    if (entry.relPath.endsWith("/latest")) {
      markerSha.set(entry.relPath, entry.sha256);
    }
  }
  const newest = new Map<string, number>();
  for (const view of builder.views()) {
    const readable = [...view.versions]
      .filter(([, files]) => isReadableV2Version(files))
      .map(([version]) => version);
    const top = maxOf(readable);
    if (top !== undefined) newest.set(keyOfV2DataName(view), top);
  }
  const pending: Array<() => Promise<void>> = [];
  for (const marker of builder.markers()) {
    const indexed = markerSha.get(marker.relPath);
    const top = newest.get(keyOfV2DataName(marker));
    // a sound marker is the newest version's number, which its index hash proves without a read
    if (
      top !== undefined && indexed !== undefined &&
      sha(encode(String(top))) === indexed
    ) {
      builder.setLatest(marker, encode(String(top)));
      continue;
    }
    pending.push(async () => {
      const local = await options.readLocal?.(marker.relPath) ?? null;
      builder.setLatest(
        marker,
        local !== null && indexed !== undefined && sha(local) === indexed
          ? local
          : await options.fetchRemote(marker.relPath),
      );
    });
  }
  for (let at = 0; at < pending.length; at += MARKER_READS_AT_ONCE) {
    options.signal?.throwIfAborted();
    await Promise.all(
      pending.slice(at, at + MARKER_READS_AT_ONCE).map((read) => read()),
    );
  }
  return builder.views();
}

/** a filesystem v2 datastore lists what its disk holds, every file present */
export async function scanV2LocalData(
  datastoreRoot: string,
): Promise<V2DataNameView[]> {
  const builder = new V2DataNameViewBuilder();
  const dataRoot = join(datastoreRoot, "data");
  try {
    for await (
      const entry of walk(dataRoot, {
        includeDirs: false,
        followSymlinks: false,
      })
    ) {
      builder.add(
        relative(datastoreRoot, entry.path).split(SEPARATOR).join("/"),
        true,
      );
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  for (const marker of builder.markers()) {
    builder.setLatest(
      marker,
      await readLocalMarker(join(datastoreRoot, ...marker.relPath.split("/"))),
    );
  }
  return builder.views();
}

/** a legacy marker is a symlink to its version's directory */
export async function readLocalMarker(
  path: string,
): Promise<Uint8Array | null> {
  try {
    const info = await Deno.lstat(path);
    if (info.isSymlink) return encode(basename(await Deno.readLink(path)));
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** one salvage run's directory name: UTC time without separators Windows refuses, and a suffix */
export function v2SalvageRunName(now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}/, "").replace(/[-:]/g, "");
  return `${stamp}-${crypto.randomUUID().slice(0, 8)}`;
}

export interface V2SalvageTarget {
  /** this run's own directory under the repository's salvaged-v2-data */
  readonly dir: string;
  readonly datastore: { readonly type: string; readonly namespace?: string };
}

const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function writeDurably(path: string, bytes: Uint8Array): Promise<void> {
  const file = await Deno.open(path, {
    write: true,
    create: true,
    truncate: true,
  });
  try {
    let written = 0;
    while (written < bytes.length) {
      written += await file.write(bytes.subarray(written));
    }
    await file.sync();
  } finally {
    file.close();
  }
}

interface V2SalvagedName extends V2DataNameKey {
  /** what the latest marker names before anything is removed */
  readonly latestFrom?: number | "unreadable";
}

/**
 * copies what survives of a version aside with a manifest; the version is
 * removed only after this returns, so a failure here removes nothing
 */
async function salvageV2Version(
  name: V2SalvagedName,
  salvage: V2SalvageVersion,
  options: {
    readonly root: string;
    readonly target: V2SalvageTarget;
    readonly hydrate?: (absPath: string) => Promise<void>;
  },
): Promise<string> {
  const versionRel = [
    "data",
    ...name.modelType.split("/"),
    name.modelId,
    name.dataName,
    String(salvage.version),
  ].join("/");
  assertContainedPath(versionRel, options.root);
  const versionDir = join(options.root, ...versionRel.split("/"));
  const rawPath = join(versionDir, "raw");
  if (options.hydrate !== undefined && !await exists(rawPath)) {
    await options.hydrate(rawPath);
  }
  const files: Array<{ file: string; bytes: Uint8Array }> = [];
  for await (const entry of Deno.readDir(versionDir)) {
    if (!entry.isFile) continue;
    files.push({
      file: entry.name,
      bytes: await Deno.readFile(join(versionDir, entry.name)),
    });
  }
  const raw = files.find((f) => f.file === "raw");
  if (raw === undefined) {
    throw new UserError(
      `${versionRel}/raw is not here to salvage; nothing was changed for its data name`,
    );
  }
  if (
    salvage.rawSha256 !== undefined &&
    sha256Hex(raw.bytes) !== salvage.rawSha256
  ) {
    throw new UserError(
      `${versionRel}/raw does not hold the bytes the index records, so it is not salvaged as that version; nothing was changed for its data name`,
    );
  }
  const dest = v2SalvageDestination(
    options.target.dir,
    name,
    salvage.version,
  );
  assertContainedPath(relative(options.target.dir, dest), options.target.dir);
  await Deno.mkdir(dest, { recursive: true, mode: 0o700 });
  for (const { file, bytes } of files) {
    await writeDurably(join(dest, file), bytes);
  }
  const manifest = {
    v: 1,
    modelType: name.modelType,
    modelId: name.modelId,
    dataName: name.dataName,
    version: salvage.version,
    latestAtSalvage: name.latestFrom ?? null,
    datastore: options.target.datastore,
    files: files.map(({ file, bytes }) => ({
      file,
      sha256: sha256Hex(bytes),
      ...(file === "raw" && salvage.rawSha256 !== undefined
        ? { indexedSha256: salvage.rawSha256 }
        : {}),
    })),
    // never synthesized: what metadata.yaml held is not known
    metadata: "unknown",
    salvagedAt: new Date().toISOString(),
  };
  await writeDurably(
    join(dest, "manifest.json"),
    encode(JSON.stringify(manifest, null, 2) + "\n"),
  );
  return dest;
}

/** copies each version aside, then holds its number: its bytes still exist, so it is never given out again */
async function salvageV2Versions(
  dataRepo: FileSystemUnifiedDataRepository,
  name: V2SalvagedName,
  versions: readonly V2SalvageVersion[],
  options: {
    readonly root: string;
    readonly target: V2SalvageTarget;
    readonly hydrate?: (absPath: string) => Promise<void>;
  },
): Promise<Array<{ version: number; destination: string }>> {
  const salvaged: Array<{ version: number; destination: string }> = [];
  for (const version of versions) {
    salvaged.push({
      version: version.version,
      destination: await salvageV2Version(name, version, options),
    });
  }
  const top = maxOf(salvaged.map((s) => s.version));
  if (top !== undefined) {
    await dataRepo.raiseVersionFloor(
      ModelType.create(name.modelType),
      name.modelId,
      name.dataName,
      top,
    );
  }
  return salvaged;
}

/** for the unreadable-versions repair, which has no index: call it under the model's lock, before the rollback */
export function salvageUnreadableV2Versions(
  dataRepo: FileSystemUnifiedDataRepository,
  options: {
    /** the directory holding data/ */
    readonly root: string;
    readonly target: V2SalvageTarget;
  },
): (
  name: V2DataNameKey,
  versions: readonly number[],
) => Promise<Array<{ version: number; destination: string }>> {
  return async (name, versions) => {
    const marker = await dataRepo.latestMarkerState(
      ModelType.create(name.modelType),
      name.modelId,
      name.dataName,
    );
    return await salvageV2Versions(
      dataRepo,
      {
        modelType: name.modelType,
        modelId: name.modelId,
        dataName: name.dataName,
        ...(marker.kind === "absent" ? {} : {
          latestFrom: marker.kind === "version" ? marker.version : "unreadable",
        }),
      },
      versions.map((version) => ({ version })),
      options,
    );
  };
}

/** through the repository, so the catalog follows; the target caps the reset, which may land lower */
export function repairV2DataName(
  dataRepo: FileSystemUnifiedDataRepository,
  options: {
    /** the directory holding data/, the cache's for a bucket */
    readonly root: string;
    readonly hydrate?: (absPath: string) => Promise<void>;
    /** given, a repair's salvageVersions are copied aside before removal */
    readonly salvage?: V2SalvageTarget;
  },
): (repair: V2IndexDamageRepair) => Promise<number | null> {
  return async (repair) => {
    const type = ModelType.create(repair.modelType);
    const nameDir = [
      "data",
      ...repair.modelType.split("/"),
      repair.modelId,
      repair.dataName,
    ].join("/");
    // fetched before anything is deleted, or salvaged, so a failed download changes nothing
    if (options.hydrate !== undefined) {
      for (const file of ["metadata.yaml", "raw"]) {
        const rel = `${nameDir}/${repair.becomesLatest}/${file}`;
        assertContainedPath(rel, options.root);
        const path = join(options.root, ...rel.split("/"));
        if (!await exists(path)) await options.hydrate(path);
      }
    }
    const salvaged = repair.salvageVersions ?? [];
    if (salvaged.length > 0 && options.salvage === undefined) {
      throw new Error(
        "Internal error: a repair names versions to salvage, but no salvage directory was given",
      );
    }
    if (salvaged.length > 0) {
      await salvageV2Versions(dataRepo, repair, salvaged, {
        root: options.root,
        target: options.salvage!,
        ...(options.hydrate !== undefined ? { hydrate: options.hydrate } : {}),
      });
    }
    for (const version of repair.removeVersions) {
      await dataRepo.delete(type, repair.modelId, repair.dataName, version);
    }
    await dataRepo.resetLatestMarkerToReadable(
      type,
      repair.modelId,
      repair.dataName,
      repair.becomesLatest,
    );
    // what the push will carry: a delete moves the marker too, even when the reset does not
    assertContainedPath(`${nameDir}/latest`, options.root);
    const marker = parseLatestMarker(
      await readLocalMarker(
        join(options.root, ...`${nameDir}/latest`.split("/")),
      ),
    );
    return typeof marker === "number" ? marker : null;
  };
}

/** a fresh heartbeat, or one that can't be read, refuses: a running serve is never assumed away */
export async function liveServeRefusal(
  stores: readonly Pick<ControlPlaneStore, "list" | "get">[],
  clock: () => number = Date.now,
): Promise<string | undefined> {
  // judged as if this host's clock were behind theirs: refusing errs safe
  const now = clock() - CLOCK_SKEW_MARGIN_MS;
  for (const store of stores) {
    let keys: string[];
    try {
      keys = await store.list("heartbeats/");
    } catch (error) {
      return `Serve heartbeats could not be read (${
        error instanceof Error ? error.message : String(error)
      }), so a running serve can't be ruled out; nothing was repaired.`;
    }
    for (const key of keys) {
      const bytes = await store.get(key).catch(() => undefined);
      if (bytes === null) continue;
      const fresh = bytes === undefined
        ? undefined
        : serveHeartbeatFresh(bytes, now);
      if (fresh !== false) {
        return `A swamp serve is running against this datastore (_control/${key}); the repair rewrites records serve writes, so stop serve, then run 'swamp doctor datastores --repair -y' again. Nothing was repaired.`;
      }
    }
  }
  return undefined;
}

/** a namespace's heartbeats as its serve writes them, read once; refused as text when they can't be read */
export async function namespaceHeartbeats(
  service: DatastoreSyncService,
  namespace: string,
  signal?: AbortSignal,
): Promise<Pick<ControlPlaneStore, "list" | "get"> | string> {
  if (typeof service.readControlPlane !== "function") {
    return "This datastore extension cannot read a namespace's control plane, so a running serve can't be ruled out; update it, then run the repair again. Nothing was repaired.";
  }
  const keys = new Map<string, Uint8Array>();
  try {
    const read = await service.readControlPlane({
      namespace,
      ...(signal ? { signal } : {}),
    });
    for await (const entry of read.own) {
      if (entry.key.startsWith("heartbeats/")) keys.set(entry.key, entry.bytes);
    }
  } catch (error) {
    return `Serve heartbeats in namespace ${namespace} could not be read (${
      error instanceof Error ? error.message : String(error)
    }), so a running serve can't be ruled out; nothing was repaired.`;
  }
  return {
    list: (prefix: string) =>
      Promise.resolve([...keys.keys()].filter((k) => k.startsWith(prefix))),
    get: (key: string) => Promise.resolve(keys.get(key) ?? null),
  };
}

/** a bucket's own reasons to refuse: unpushed writes the repair would overwrite, or a live serve */
export async function v2BucketWriteRefusal(
  service: DatastoreSyncService,
  options: {
    readonly datastoreType: string;
    readonly namespace?: string;
    readonly signal?: AbortSignal;
  },
): Promise<string | undefined> {
  const scope = {
    ...(options.namespace ? { namespace: options.namespace } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const local = await service.localSyncState?.(scope);
  if (local === undefined) {
    return `${options.datastoreType} cannot report whether this cache holds unpushed writes, so the repair could overwrite them; nothing was repaired.`;
  }
  if (local.dirty) {
    return "This cache holds writes the datastore never received; push them with 'swamp datastore sync --push', then run 'swamp doctor datastores --repair -y' again. Nothing was repaired.";
  }
  const planes: Array<Pick<ControlPlaneStore, "list" | "get">> = [];
  const plane = service.controlPlaneStore?.();
  if (plane) planes.push(plane);
  if (options.namespace !== undefined) {
    const view = await namespaceHeartbeats(
      service,
      options.namespace,
      options.signal,
    );
    if (typeof view === "string") return view;
    planes.push(view);
  }
  return await liveServeRefusal(planes);
}
