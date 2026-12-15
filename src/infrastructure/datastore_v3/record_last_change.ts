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
  const head = await commitStore.head(namespace, partition);
  const floor = sinceMs - TOMBSTONE_SCAN_SKEW_MS;
  try {
    for (let to = head.seq; to >= 1; to -= CHANGED_BY_SCAN) {
      const from = Math.max(1, to - CHANGED_BY_SCAN + 1);
      const page = await commitStore.readPartition(
        namespace,
        partition,
        from,
        to - from + 1,
      );
      for (const { commit } of [...page].reverse()) {
        if (Date.parse(commit.at) < floor) return false;
        const op = commit.ops.findLast((op) =>
          (op.kind === "put" || op.kind === "tombstone") &&
          op.key.toString() === key
        );
        if (op !== undefined) return op.kind === "tombstone";
      }
    }
  } catch (readError) {
    if (!(readError instanceof CommitsCompactedError)) throw readError;
  }
  return false;
}
