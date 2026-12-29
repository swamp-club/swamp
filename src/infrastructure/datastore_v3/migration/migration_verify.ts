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

import { join } from "@std/path";
import {
  type AfterSwitch,
  compareMigration,
  type MigrationVerdict,
  rootCoverageMismatches,
  type V2FloorView,
  type V3ControlPlaneKey,
} from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { ModelChanges } from "../../../domain/datastore_v3/repository_changes.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { createHash } from "node:crypto";
import { isCarriedControlKey } from "../../../domain/datastore/control_plane_carry.ts";
import {
  V3_BUCKET_NAMESPACED_PREFIX,
  V3_BUCKET_SOLO_SEGMENT,
  v3NamespacedStore,
} from "../v3_datastore_binding.ts";

const V3_SOLO_CONTROL_SEGMENTS = [
  V3_BUCKET_NAMESPACED_PREFIX,
  V3_BUCKET_SOLO_SEGMENT,
];

/** v2's floor files as v2 reads them: anything but a positive integer is none */
async function* v2FloorsOf(
  datastoreRoot: string,
  manifest: Pick<V2Manifest, "entries">,
  signal: AbortSignal,
): AsyncIterable<V2FloorView> {
  for (const entry of manifest.entries()) {
    if (
      entry.excluded?.reason !== "version_floor" || entry.data === undefined
    ) {
      continue;
    }
    signal.throwIfAborted();
    let floor = 0;
    try {
      floor = Number.parseInt(
        (await Deno.readTextFile(join(datastoreRoot, entry.path))).trim(),
        10,
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (!Number.isSafeInteger(floor) || floor <= 0) continue;
    yield {
      path: entry.path,
      partition: new ModelChanges(
        ModelType.create(entry.data.type),
        entry.data.modelId,
      ).partition.toString(),
      name: entry.data.name,
      floor,
    };
  }
}

/**
 * carried keys a filesystem v3 wrote after `afterMs`, judged by modification
 * time alone; a key removed between the listing and its lstat is skipped
 */
export async function controlPlaneKeysModifiedAfter(
  root: string,
  afterMs: number,
): Promise<string[]> {
  const store = v3NamespacedStore(new FileSystemControlPlaneStore(root), "");
  const keys: string[] = [];
  for (const key of await store.list("")) {
    if (key.endsWith(".tmp") || !isCarriedControlKey(key)) continue;
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(
        join(root, "_control", ...V3_SOLO_CONTROL_SEGMENTS, ...key.split("/")),
      );
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    if ((info.mtime?.getTime() ?? 0) > afterMs) keys.push(`_control/${key}`);
  }
  return keys;
}

/** the target's control plane keys, through the store serve reads them with */
async function* controlPlaneKeysOf(
  root: string,
  switchedAtMs: number | undefined,
  signal: AbortSignal,
): AsyncIterable<V3ControlPlaneKey> {
  // serve on v3 reads its control plane through the namespaced store
  const store = v3NamespacedStore(new FileSystemControlPlaneStore(root), "");
  for (const key of await store.list("")) {
    signal.throwIfAborted();
    if (key.endsWith(".tmp")) continue;
    const bytes = await store.get(key);
    if (bytes === null) continue;
    let changedAfterSwitch = false;
    if (switchedAtMs !== undefined) {
      const info = await Deno.lstat(
        join(root, "_control", ...V3_SOLO_CONTROL_SEGMENTS, ...key.split("/")),
      );
      changedAfterSwitch = (info.mtime?.getTime() ?? 0) > switchedAtMs;
    }
    yield {
      path: `_control/${key}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      changedAfterSwitch,
    };
  }
}
import type { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import type { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { swampPath } from "../../persistence/paths.ts";
import { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";
import {
  v2NamesFromRepository,
  v2PendingVersions,
} from "./v2_repository_enumerator.ts";
import { v3PartitionsOf } from "./v3_target_inspector.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../../../domain/datastore/datastore_config.ts";
import { classifyV2RootName } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { v2RecordsFromRepositories } from "./v2_records_enumerator.ts";
import { compareMaterialised } from "./materialised_compare.ts";

export interface MigrationVerifyInput {
  /** read only through the v2 repositories */
  readonly v2: {
    readonly repoDir: string;
    readonly datastoreRoot: string;
    readonly namespace: string;
    /** v2's catalog, where the switch left it; the checkout's by default */
    readonly catalogPath?: string;
  };
  readonly manifest: V2Manifest;
  readonly v3: {
    readonly commitStore: SqliteCommitStore;
    readonly chunkStore: ChunkStore;
    readonly namespace: string;
    /** the directory whose _control the cut-over copies serve's into */
    readonly controlPlaneRoot?: string;
  };
  /** set in a rehearsal: catch up into this directory and compare trees */
  readonly materialise?: { readonly scratchDir: string };
  readonly signal: AbortSignal;
  /** set after the switch: what later commits touched only shows as notes */
  readonly afterSwitch?: AfterSwitch;
  /** the switch's time: a control plane key written later is the target's own */
  readonly switchedAtMs?: number;
  /** paths the bucket lost whose file this checkout's cache still holds */
  readonly cacheHeldLost?: ReadonlySet<string>;
  /** the version each such latest marker's cache copy names, by its path */
  readonly cacheHeldMarkers?: ReadonlyMap<string, number>;
}

/** the migration's verdict on v2, its manifest and the v3 log it built */
export async function verifyMigration(
  input: MigrationVerifyInput,
): Promise<MigrationVerdict> {
  // a catalog of the verifier's own, so v2's is only ever read
  const scratch = await Deno.makeTempDir({ prefix: "swamp-migrate-verify-" });
  const catalog = new CatalogStore(join(scratch, "catalog.db"));
  try {
    const repository = new FileSystemUnifiedDataRepository(
      input.v2.repoDir,
      join(input.v2.datastoreRoot, "data"),
      catalog,
    );
    const pending = v2PendingVersions(
      input.v2.catalogPath ??
        swampPath(input.v2.repoDir, "data", "_catalog.db"),
    );
    let verdict = await compareMigration(
      {
        manifest: input.manifest,
        v2Names: (signal) =>
          v2NamesFromRepository(
            repository,
            input.v2.datastoreRoot,
            pending,
            signal,
            (path) => input.manifest.get(path)?.fingerprint,
          ),
        v3Partitions: (signal) =>
          v3PartitionsOf(input.v3.commitStore, input.v3.namespace, signal),
        ...(input.v3.controlPlaneRoot === undefined ? {} : {
          v3ControlPlane: (signal: AbortSignal) =>
            controlPlaneKeysOf(
              input.v3.controlPlaneRoot!,
              input.switchedAtMs,
              signal,
            ),
        }),
        v2Floors: (signal) =>
          v2FloorsOf(input.v2.datastoreRoot, input.manifest, signal),
        partitionOfModel: (type, modelId) =>
          new ModelChanges(ModelType.create(type), modelId).partition
            .toString(),
        v2Records: (signal) =>
          v2RecordsFromRepositories(
            input.v2.repoDir,
            input.v2.datastoreRoot,
            signal,
          ),
        ...(input.cacheHeldLost !== undefined
          ? { cacheHeldLost: input.cacheHeldLost }
          : {}),
        ...(input.cacheHeldMarkers !== undefined
          ? { cacheHeldMarkers: input.cacheHeldMarkers }
          : {}),
      },
      input.signal,
      undefined,
      input.afterSwitch,
    );
    // every name at v2's root, listed here rather than taken from the walk
    const rootNames: string[] = [];
    for await (const entry of Deno.readDir(input.v2.datastoreRoot)) {
      rootNames.push(entry.name);
    }
    const rootMismatches = rootCoverageMismatches(
      rootNames,
      (name) => {
        const known = classifyV2RootName(name, DEFAULT_DATASTORE_SUBDIRS);
        return known === undefined
          ? undefined
          : known.kind === "walked"
          ? { kind: "synced" }
          : { kind: "excluded", reason: known.reason };
      },
    );
    if (rootMismatches.length > 0) {
      verdict = {
        ...verdict,
        ok: false,
        mismatches: verdict.mismatches.concat(rootMismatches),
      };
    }
    if (input.materialise === undefined) return verdict;
    const started = performance.now();
    const materialised = await compareMaterialised(
      input.v3.commitStore,
      input.v3.chunkStore,
      input.v3.namespace,
      input.manifest,
      input.materialise.scratchDir,
      input.signal,
    );
    return {
      ...verdict,
      ok: verdict.ok && materialised.mismatches.length === 0,
      mismatches: [...verdict.mismatches, ...materialised.mismatches],
      checked: { ...verdict.checked, "materialised.files": materialised.files },
      durationsMs: {
        ...verdict.durationsMs,
        materialised: Math.round(performance.now() - started),
      },
    };
  } finally {
    catalog.close();
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
}
