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
  CommitsCompactedError,
  type CommitStore,
} from "../../domain/datastore_v3/commit_store.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";

const CHANGED_BY_SCAN = 200;

export interface RecordLastChange {
  readonly changedBy?: string;
  readonly changedAt?: string;
}

export async function recordLastChange(
  commitStore: Pick<CommitStore, "head" | "readPartition">,
  namespace: string,
  partition: PartitionKey,
  key: string,
): Promise<RecordLastChange & { readonly seq: number }> {
  const head = await commitStore.head(namespace, partition);
  try {
    const recent = await commitStore.readPartition(
      namespace,
      partition,
      Math.max(1, head.seq - CHANGED_BY_SCAN + 1),
      CHANGED_BY_SCAN,
    );
    for (const { commit } of [...recent].reverse()) {
      const touched = commit.ops.some((op) =>
        (op.kind === "put" || op.kind === "tombstone") &&
        op.key.toString() === key
      );
      if (!touched) continue;
      return {
        seq: head.seq,
        changedBy: commit.principal ?? commit.writer.host,
        changedAt: commit.at,
      };
    }
  } catch (readError) {
    if (!(readError instanceof CommitsCompactedError)) throw readError;
  }
  return { seq: head.seq };
}

// a commit stamped by another writer's clock may read a little early
const TOMBSTONE_SCAN_SKEW_MS = 10 * 60 * 1000;

type KeyChange =
  | {
    readonly kind: "put" | "tombstone";
    readonly key: string;
    readonly at: number;
  }
  /** the rest of the history is in the partition's compacted base */
  | { readonly kind: "compacted" };

/**
 * the keys' puts and tombstones, newest first, back to `floorMs` when given and
 * otherwise to the partition's compaction point or first commit
 */
async function* keyChanges(
  commitStore: Pick<CommitStore, "head" | "readPartition">,
  namespace: string,
  partition: PartitionKey,
  keys: ReadonlySet<string>,
  floorMs?: number,
): AsyncGenerator<KeyChange> {
  const head = await commitStore.head(namespace, partition);
  for (let to = head.seq; to >= 1; to -= CHANGED_BY_SCAN) {
    let from = Math.max(1, to - CHANGED_BY_SCAN + 1);
    let page;
    let compacted = false;
    try {
      page = await commitStore.readPartition(
        namespace,
        partition,
        from,
        to - from + 1,
      );
    } catch (readError) {
      const below = readError instanceof CommitsCompactedError
        ? readError.compactedSeq
        : undefined;
      if (below === undefined) throw readError;
      compacted = true;
      from = below + 1;
      page = from > to ? [] : await commitStore.readPartition(
        namespace,
        partition,
        from,
        to - from + 1,
      );
    }
    for (const { commit } of [...page].reverse()) {
      const at = Date.parse(commit.at);
      if (floorMs !== undefined && at < floorMs) return;
      for (const op of [...commit.ops].reverse()) {
        if (op.kind !== "put" && op.kind !== "tombstone") continue;
        const key = op.key.toString();
        if (keys.has(key)) yield { kind: op.kind, key, at };
      }
    }
    if (compacted) {
      yield { kind: "compacted" };
      return;
    }
  }
}

/**
 * whether the key's newest change committed since `sinceMs` is a tombstone;
 * false when that history is compacted or holds no change of the key
 */
export async function tombstonedSince(
  commitStore: Pick<CommitStore, "head" | "readPartition">,
  namespace: string,
  partition: PartitionKey,
  key: string,
  sinceMs: number,
): Promise<boolean> {
  try {
    for await (
      const change of keyChanges(
        commitStore,
        namespace,
        partition,
        new Set([key]),
        sinceMs - TOMBSTONE_SCAN_SKEW_MS,
      )
    ) {
      return change.kind === "tombstone";
    }
  } catch (readError) {
    if (!(readError instanceof CommitsCompactedError)) throw readError;
  }
  return false;
}

/**
 * which of the data versions in `versionDirs` had raw and metadata.yaml each
 * last changed by a tombstone committed since `sinceMs`, with no put of either
 * above the compaction point and the version not live in the compacted base
 */
export async function removedUnrecordedSince(
  commitStore: Pick<
    CommitStore,
    "head" | "readPartition" | "readPartitionBase"
  >,
  namespace: string,
  partition: PartitionKey,
  versionDirs: readonly string[],
  sinceMs: number,
): Promise<ReadonlySet<string>> {
  const dirOfKey = new Map<string, string>();
  for (const dir of versionDirs) {
    dirOfKey.set(`${dir}/raw`, dir);
    dirOfKey.set(`${dir}/metadata.yaml`, dir);
  }
  const floor = sinceMs - TOMBSTONE_SCAN_SKEW_MS;
  const recorded = new Set<string>();
  const removed = new Set<string>();
  for await (
    const change of keyChanges(
      commitStore,
      namespace,
      partition,
      new Set(dirOfKey.keys()),
    )
  ) {
    if (change.kind === "compacted") {
      for (
        const dir of await liveInBase(
          commitStore,
          namespace,
          partition,
          versionDirs,
        )
      ) {
        recorded.add(dir);
      }
      break;
    }
    if (change.kind === "put") {
      recorded.add(dirOfKey.get(change.key)!);
    } else if (!removed.has(change.key) && change.at >= floor) {
      removed.add(change.key);
    } else if (!removed.has(change.key)) {
      recorded.add(dirOfKey.get(change.key)!);
    }
  }
  return new Set(
    versionDirs.filter((dir) =>
      !recorded.has(dir) && removed.has(`${dir}/raw`) &&
      removed.has(`${dir}/metadata.yaml`)
    ),
  );
}

async function liveInBase(
  commitStore: Pick<CommitStore, "readPartitionBase">,
  namespace: string,
  partition: PartitionKey,
  versionDirs: readonly string[],
): Promise<string[]> {
  const byName = new Map<string, { dir: string; version: number }[]>();
  for (const dir of versionDirs) {
    const segments = dir.split("/");
    const version = Number(segments[segments.length - 1]);
    const name = segments[segments.length - 2];
    byName.set(name, [...(byName.get(name) ?? []), { dir, version }]);
  }
  const base = await commitStore.readPartitionBase(namespace, partition, [
    ...byName.keys(),
  ]);
  return [...byName].flatMap(([name, dirs]) => {
    const live = new Set(
      (base.names.get(name)?.versions ?? []).map((entry) => entry.version),
    );
    return dirs.filter(({ version }) => live.has(version)).map(({ dir }) =>
      dir
    );
  });
}
