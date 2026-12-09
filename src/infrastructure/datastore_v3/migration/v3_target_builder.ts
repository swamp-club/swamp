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
import { hostname } from "node:os";
import { parse as parseYaml } from "@std/yaml";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import type { TypedChange } from "../../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { ModelChanges } from "../../../domain/datastore_v3/repository_changes.ts";
import { dataVersionOp } from "../../../domain/datastore_v3/op.ts";
import { placeholderMetadata, planFloorCarry } from "./version_floors.ts";
import {
  changeForTarget,
  v2RecordTarget,
} from "../../../domain/datastore_v3/migration/migration_mapping.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { SOLO_NAMESPACE } from "../../../domain/data/namespace.ts";
import type {
  V2Manifest,
  V2ManifestEntry,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { createCommitLogUnitOfWork } from "../commit_log_unit_of_work.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { initializeV3Datastore } from "../v3_datastore.ts";

export interface BuildV3TargetInput {
  readonly v2Root: string;
  readonly manifest: V2Manifest;
  /** a new, empty directory on the target's filesystem */
  readonly stagingDir: string;
  readonly signal: AbortSignal;
}

export interface BuiltV3Target {
  readonly stagingDir: string;
  readonly commitsDbPath: string;
  readonly chunkDir: string;
  readonly partitions: number;
  readonly versions: number;
  /** non-data records: outputs, runs, evaluated records, config, lockfile */
  readonly records: number;
  /** names whose high-water mark was raised to v2's next-version floor */
  readonly floorsCarried: number;
  /** names v2 reads at a lower version than their greatest; built as v2 reads them */
  readonly backwardsLatest: readonly BackwardsLatest[];
  /** versions v3's first retention pass will trim, by each name's integer limit */
  readonly overDeclaredLimit: OverDeclaredLimitSummary;
}

/** names over their declared garbageCollection count; durations are not counted */
export interface OverDeclaredLimitSummary {
  readonly total: number;
  /** the most-trimmed names, at most OVER_LIMIT_SHOWN */
  readonly names: readonly OverDeclaredLimit[];
}

export interface OverDeclaredLimit {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  readonly versions: number;
  readonly limit: number;
  readonly trimmed: number;
}

export const OVER_LIMIT_SHOWN = 20;

/** the newest version's declaration decides, as v3's retention judges a name */
function integerLimitOf(metadata: unknown): number | undefined {
  const declared = (metadata as { garbageCollection?: unknown } | null)
    ?.garbageCollection;
  const limit = typeof declared === "number"
    ? declared
    : typeof declared === "string" && /^\d+$/.test(declared)
    ? Number(declared)
    : undefined;
  return limit !== undefined && Number.isSafeInteger(limit) && limit >= 1
    ? limit
    : undefined;
}

export interface BackwardsLatest {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  readonly latest: number;
  readonly greatest: number;
}

/** where a build leaves its commit log in its staging directory */
export function stagedCommitsDbPath(stagingDir: string): string {
  return join(stagingDir, "commits.db");
}

export class MigrationBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationBuildError";
  }
}

interface NameRecords {
  readonly type: string;
  readonly modelId: string;
  readonly name: string;
  readonly versions: Map<
    number,
    { raw?: V2ManifestEntry; metadata?: V2ManifestEntry }
  >;
  latest?: V2ManifestEntry;
}

const MIGRATION_WRITE = { kind: "data.save" } as const;
/** under MAX_COMMIT_OPS, leaving room for the lease op a commit may carry */
export const OPS_PER_COMMIT = 9_000;

function namesOf(manifest: V2Manifest): Map<string, NameRecords> {
  const names = new Map<string, NameRecords>();
  for (const entry of manifest.moved()) {
    const data = entry.data;
    if (data === undefined) continue;
    const id = `${data.type}\0${data.modelId}\0${data.name}`;
    let records = names.get(id);
    if (records === undefined) {
      records = { ...data, versions: new Map() };
      names.set(id, records);
    }
    if (entry.moved!.kind === "data_latest") {
      records.latest = entry;
      continue;
    }
    const slot = records.versions.get(data.version!) ?? {};
    if (entry.moved!.kind === "data_raw") slot.raw = entry;
    else slot.metadata = entry;
    records.versions.set(data.version!, slot);
  }
  return names;
}

/**
 * read as v2 reads it: the text's leading integer, then a link's target, then
 * the highest version; a marker v2 would fall back on keeps its own bytes
 */
async function latestVersionOf(
  v2Root: string,
  entry: V2ManifestEntry,
  versions: readonly number[],
): Promise<number> {
  const path = join(v2Root, entry.path);
  const parsed = (text: string) => {
    const version = parseInt(text, 10);
    // v3 numbers versions from 1, so a marker naming 0 falls back too
    return Number.isNaN(version) || version < 1 ? undefined : version;
  };
  const fromText = await Deno.readTextFile(path).then(
    (text) => parsed(text.trim()),
    () => undefined,
  );
  if (fromText !== undefined) return fromText;
  const fromLink = await Deno.readLink(path).then(
    (target) => parsed(target.replace(/\/$/, "")),
    () => undefined,
  );
  if (fromLink !== undefined) return fromLink;
  const highest = versions.reduce((max, v) => Math.max(max, v), 0);
  if (highest < 1) {
    throw new MigrationBuildError(
      `The latest marker ${entry.path} names no version, and its name has none to fall back on`,
    );
  }
  return highest;
}

async function changesForName(
  v2Root: string,
  records: NameRecords,
  changes: ModelChanges,
): Promise<
  {
    groups: TypedChange[][];
    versions: number;
    backwards?: BackwardsLatest;
    overLimit?: OverDeclaredLimit;
  }
> {
  const groups: TypedChange[][] = [];
  let newestMetadata: unknown;
  const ordered = [...records.versions.entries()].sort(([a], [b]) => a - b);
  for (const [version, { raw, metadata }] of ordered) {
    if (raw === undefined || metadata === undefined) {
      throw new MigrationBuildError(
        `${records.type}/${records.modelId}/${records.name} version ${version} is missing its raw or metadata`,
      );
    }
    const metadataBytes = await Deno.readFile(join(v2Root, metadata.path));
    const rawPath = join(v2Root, raw.path);
    newestMetadata = parseYaml(new TextDecoder().decode(metadataBytes));
    const written = changes.writeVersion(MIGRATION_WRITE, {
      name: records.name,
      version,
      metadata: newestMetadata as Parameters<
        ModelChanges["writeVersion"]
      >[1]["metadata"],
      metadataBytes,
      raw: async () => (await Deno.open(rawPath, { read: true })).readable,
    });
    groups.push(written);
  }
  const limit = integerLimitOf(newestMetadata);
  const overLimit: OverDeclaredLimit | undefined =
    limit !== undefined && ordered.length > limit
      ? {
        type: records.type,
        modelId: records.modelId,
        name: records.name,
        versions: ordered.length,
        limit,
        trimmed: ordered.length - limit,
      }
      : undefined;
  let backwards: BackwardsLatest | undefined;
  if (records.latest !== undefined) {
    const version = await latestVersionOf(
      v2Root,
      records.latest,
      ordered.map(([v]) => v),
    );
    const greatest = ordered.at(-1)?.[0];
    if (greatest !== undefined && version < greatest) {
      backwards = {
        type: records.type,
        modelId: records.modelId,
        name: records.name,
        latest: version,
        greatest,
      };
    }
    const bytes = await Deno.readFile(join(v2Root, records.latest.path))
      .catch(() => new TextEncoder().encode(String(version)));
    groups.push([
      changes.latestPut(
        MIGRATION_WRITE,
        records.name,
        version,
        (await Deno.lstat(join(v2Root, records.latest.path))).isSymlink
          ? new TextEncoder().encode(String(version))
          : bytes,
      ),
    ]);
  }
  return {
    groups,
    versions: ordered.length,
    ...(backwards !== undefined ? { backwards } : {}),
    ...(overLimit !== undefined ? { overLimit } : {}),
  };
}

/**
 * builds every moved record into a fresh commit log and chunk store in the
 * staging directory; nothing outside it is written
 */
export async function buildV3Target(
  input: BuildV3TargetInput,
): Promise<BuiltV3Target> {
  await initializeV3Datastore(input.stagingDir, "swamp datastore migrate-v3");
  const commitsDbPath = stagedCommitsDbPath(input.stagingDir);
  const store = SqliteCommitStore.open(commitsDbPath);
  const chunkStore = new ChunkStore(new FileSystemStorage(input.stagingDir));
  const byModel = new Map<string, NameRecords[]>();
  for (const records of namesOf(input.manifest).values()) {
    const model = `${records.type}\0${records.modelId}`;
    const list = byModel.get(model) ?? [];
    list.push(records);
    byModel.set(model, list);
  }
  const others = new Map<string, V2ManifestEntry[]>();
  for (const entry of input.manifest.moved()) {
    if (
      entry.moved!.kind.startsWith("data_") ||
      entry.moved!.kind === "control_plane"
    ) continue;
    const partition = entry.moved!.partition;
    if (partition === undefined) {
      throw new MigrationBuildError(`${entry.path} has no v3 partition`);
    }
    const list = others.get(partition) ?? [];
    list.push(entry);
    others.set(partition, list);
  }
  const unitFor = () =>
    createCommitLogUnitOfWork(() => Promise.resolve(), {
      sink: store,
      chunkStore,
      namespace: SOLO_NAMESPACE,
      writer: { host: hostname(), pid: Deno.pid, instance: "migrate-v3" },
      signal: input.signal,
      clock: () => new Date(),
    });
  // one partition's changes, committed whenever the next group would pass
  // the limit; a group (a version, or a record) never splits across commits
  let pending: TypedChange[] = [];
  const flush = async () => {
    if (pending.length === 0) return;
    const unit = unitFor();
    await unit.stageOps(pending);
    await unit.commit();
    pending = [];
  };
  const add = async (group: readonly TypedChange[]) => {
    if (pending.length + group.length > OPS_PER_COMMIT) await flush();
    for (const change of group) pending.push(change);
  };
  let versions = 0;
  let records = 0;
  let floorsCarried = 0;
  const backwardsLatest: BackwardsLatest[] = [];
  const overLimit: OverDeclaredLimit[] = [];
  try {
    for (const names of byModel.values()) {
      input.signal.throwIfAborted();
      const changes = new ModelChanges(
        ModelType.create(names[0].type),
        names[0].modelId,
      );
      for (const records of names.sort((a, b) => a.name < b.name ? -1 : 1)) {
        const built = await changesForName(input.v2Root, records, changes);
        for (const group of built.groups) await add(group);
        versions += built.versions;
        if (built.backwards !== undefined) {
          backwardsLatest.push(built.backwards);
        }
        if (built.overLimit !== undefined) overLimit.push(built.overLimit);
      }
      await flush();
    }
    // a placeholder version at the floor, recorded and removed in one commit,
    // leaves the name's high-water mark there and the number never reissued
    const floors = await planFloorCarry(input.v2Root, input.manifest);
    for (const floor of floors.carried) {
      input.signal.throwIfAborted();
      const changes = new ModelChanges(
        ModelType.create(floor.type),
        floor.modelId,
      );
      const metadata = await placeholderMetadata(input.v2Root, floor);
      await add([
        {
          partition: changes.partition,
          op: dataVersionOp({
            key: changes.dataKey(floor.name, floor.highWater, "metadata.yaml"),
            metadata,
          }),
        },
        ...changes.removeVersion("data.delete", floor.name, floor.highWater),
      ]);
      floorsCarried++;
    }
    await flush();
    for (const entries of others.values()) {
      input.signal.throwIfAborted();
      for (const entry of entries) {
        const bytes = await Deno.readFile(join(input.v2Root, entry.path));
        const kind = entry.moved!.kind as Parameters<typeof v2RecordTarget>[0];
        await add([
          changeForTarget(
            v2RecordTarget(kind, entry.path, bytes),
            entry.path,
            bytes,
          ),
        ]);
      }
      await flush();
      records += entries.length;
    }
  } finally {
    await store.close();
  }
  return {
    stagingDir: input.stagingDir,
    commitsDbPath,
    chunkDir: join(input.stagingDir, "_blobs"),
    partitions: new Set([
      ...[...byModel.values()].map((names) =>
        new ModelChanges(ModelType.create(names[0].type), names[0].modelId)
          .partition.toString()
      ),
      ...others.keys(),
    ]).size,
    versions,
    records,
    floorsCarried,
    backwardsLatest,
    overDeclaredLimit: {
      total: overLimit.reduce((n, o) => n + o.trimmed, 0),
      names: overLimit.sort((a, b) => b.trimmed - a.trimmed)
        .slice(0, OVER_LIMIT_SHOWN),
    },
  };
}
