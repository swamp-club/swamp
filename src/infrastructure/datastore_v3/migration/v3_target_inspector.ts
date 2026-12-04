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

import type { V3PartitionView } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";
import type { SqliteCommitStore } from "../sqlite_commit_store.ts";

const PAGE = 500;

function isoOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

/** each partition of a built v3 log: its records, live versions and catalog */
export async function* v3PartitionsOf(
  store: SqliteCommitStore,
  namespace: string,
  signal: AbortSignal,
): AsyncIterable<V3PartitionView> {
  let after: string | undefined;
  for (;;) {
    const keys = await store.partitionKeys(namespace, PAGE, after);
    if (keys.length === 0) return;
    for (const key of keys) {
      signal.throwIfAborted();
      const state = await store.partitionState(namespace, key);
      const records = new Map<string, string>();
      for (const record of state.recordKeys()) {
        const found = state.record(RecordKey.create(record));
        if (found !== undefined) records.set(record, found.sha256);
      }
      const versions = new Map<string, readonly number[]>();
      const latest = new Map<string, number | undefined>();
      const highWater = new Map<string, number>();
      for (const name of state.dataNames()) {
        versions.set(name, state.versions(name));
        latest.set(name, state.latest(name));
        highWater.set(name, state.highWater(name));
      }
      // the migration writes a fresh log, so every commit from the first is
      // there to read; a compacted partition throws rather than compare less
      const catalog = new Map<
        string,
        { createdAt: string | undefined; tags: Record<string, string> }
      >();
      for (let from = 1;;) {
        const page = await store.readPartition(namespace, key, from, PAGE);
        for (const change of page) {
          for (const op of change.commit.ops) {
            if (op.kind !== "data-version") continue;
            catalog.set(`${op.metadata.name}\0${op.metadata.version}`, {
              createdAt: isoOf(op.metadata.createdAt),
              tags: op.metadata.tags,
            });
          }
        }
        if (page.length < PAGE) break;
        from = page[page.length - 1].commit.seq + 1;
      }
      yield {
        partition: key.toString(),
        records,
        versions,
        latest,
        highWater,
        catalog,
      };
    }
    after = keys[keys.length - 1].toString();
  }
}
