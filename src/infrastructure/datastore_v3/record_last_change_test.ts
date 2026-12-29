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

import { assertEquals } from "@std/assert";
import type { Commit, CommitProps } from "../../domain/datastore_v3/commit.ts";
import { putOp, tombstoneOp } from "../../domain/datastore_v3/op.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  type CommitChange,
  CommitsCompactedError,
} from "../../domain/datastore_v3/commit_store.ts";
import {
  dataKey,
  deleteVersion,
  metadata,
  modelCommit,
  modelIntent,
  modelPartition,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  recordLastChange,
  removedUnrecordedSince,
  tombstonedSince,
} from "./record_last_change.ts";

function storeOf(commits: readonly Commit[], compacted = false) {
  return {
    head: () =>
      Promise.resolve({ seq: commits.length, highestFence: undefined }),
    readPartition: (): Promise<readonly CommitChange[]> =>
      compacted
        ? Promise.reject(new CommitsCompactedError(5, "read"))
        : Promise.resolve(
          commits.map((commit, i) => ({ cursor: i + 1, commit })),
        ),
  };
}

Deno.test("recordLastChange: names the newest commit that touched the key, its principal before its host", async () => {
  const commits = [
    modelCommit(1, [await savePut("a", 1)], { principal: "alice" }),
    modelCommit(2, [await savePut("a", 1, "x")], {
      principal: "bob",
      at: "2026-10-29T10:00:00.000Z",
    }),
    modelCommit(3, [await savePut("b", 1)], { principal: "carol" }),
  ];
  assertEquals(
    await recordLastChange(
      storeOf(commits),
      "",
      modelPartition(),
      dataKey("a", 1).toString(),
    ),
    { seq: 3, changedBy: "bob", changedAt: "2026-10-29T10:00:00.000Z" },
  );
  const unsigned = modelCommit(1, [await savePut("a", 1)]);
  const byHost = await recordLastChange(
    storeOf([unsigned]),
    "",
    modelPartition(),
    dataKey("a", 1).toString(),
  );
  assertEquals(byHost.changedBy, unsigned.writer.host);
});

Deno.test("recordLastChange: a key no recent commit touched, or compacted history, gives only the head", async () => {
  const commits = [modelCommit(1, [await savePut("b", 1)])];
  assertEquals(
    await recordLastChange(
      storeOf(commits),
      "",
      modelPartition(),
      dataKey("a", 1).toString(),
    ),
    { seq: 1 },
  );
  assertEquals(
    await recordLastChange(
      storeOf(commits, true),
      "",
      modelPartition(),
      dataKey("a", 1).toString(),
    ),
    { seq: 1 },
  );
});

const AT = Date.parse("2026-10-11T00:00:00.000Z");

/** a store that serves each page as asked, from fromSeq for at most limit */
function pagedStoreOf(commits: readonly Commit[], compacted = false) {
  return {
    head: () =>
      Promise.resolve({ seq: commits.length, highestFence: undefined }),
    readPartition: (
      _namespace: string,
      _partition: unknown,
      fromSeq: number,
      limit: number,
    ): Promise<readonly CommitChange[]> =>
      compacted
        ? Promise.reject(new CommitsCompactedError(5, "read"))
        : Promise.resolve(
          commits.slice(fromSeq - 1, fromSeq - 1 + limit).map((commit) => ({
            cursor: commit.seq,
            commit,
          })),
        ),
  };
}

function tombstoned(
  commits: readonly Commit[],
  sinceMs = AT,
  compacted = false,
) {
  return tombstonedSince(
    pagedStoreOf(commits, compacted),
    "",
    modelPartition(),
    dataKey("a", 1).toString(),
    sinceMs,
  );
}

Deno.test("tombstonedSince: true when the key's newest change is a tombstone, false once a put follows it", async () => {
  const removed = [
    modelCommit(1, [await savePut("a", 1)]),
    modelCommit(2, [deleteVersion("a", 1)]),
  ];
  assertEquals(await tombstoned(removed), true);
  assertEquals(
    await tombstoned([...removed, modelCommit(3, [await savePut("a", 1)])]),
    false,
  );
  assertEquals(
    await tombstoned([modelCommit(1, [await savePut("b", 1)])]),
    false,
  );
});

Deno.test("tombstonedSince: finds the tombstone behind more than a page of later commits", async () => {
  const commits = [modelCommit(1, [deleteVersion("a", 1)])];
  for (let seq = 2; seq <= 450; seq++) {
    commits.push(modelCommit(seq, [await savePut("b", seq)]));
  }
  assertEquals(await tombstoned(commits), true);
});

Deno.test("tombstonedSince: a tombstone committed well before sinceMs, or compacted history, is not taken", async () => {
  const commits = [modelCommit(1, [deleteVersion("a", 1)])];
  assertEquals(await tombstoned(commits, AT + 60 * 60 * 1000), false);
  assertEquals(await tombstoned(commits, AT, true), false);
});

/**
 * a partition compacted through `compactedSeq`, whose base holds `live` versions
 * of data name a; commits are numbered from 1 and those at or below the point
 * cannot be read
 */
function compactedStoreOf(
  commits: readonly Commit[],
  compactedSeq: number,
  live: readonly number[] = [],
) {
  return {
    head: () =>
      Promise.resolve({ seq: commits.length, highestFence: undefined }),
    readPartition: (
      _namespace: string,
      _partition: unknown,
      fromSeq: number,
      limit: number,
    ): Promise<readonly CommitChange[]> =>
      fromSeq <= compactedSeq
        ? Promise.reject(new CommitsCompactedError(9, "read", compactedSeq))
        : Promise.resolve(
          commits.slice(fromSeq - 1, fromSeq - 1 + limit).map((commit) => ({
            cursor: commit.seq,
            commit,
          })),
        ),
    readPartitionBase: () =>
      Promise.resolve({
        compactedSeq,
        names: new Map(
          live.length === 0 ? [] : [["a", {
            versions: live.map((version) => ({
              version,
              metadata: metadata("a", version) as never,
            })),
            catalogRows: [],
            forward: undefined,
          }]],
        ),
      }),
  };
}

const A1 = dataKey("a", 1).toString().replace(/\/raw$/, "");

function removedUnrecorded(
  commits: readonly Commit[],
  options: { sinceMs?: number; compactedSeq?: number; live?: number[] } = {},
) {
  return removedUnrecordedSince(
    compactedStoreOf(commits, options.compactedSeq ?? 0, options.live),
    "",
    modelPartition(),
    [A1],
    options.sinceMs ?? AT,
  ).then((gone) => gone.has(A1));
}

function removal(seq: number, extra: Partial<CommitProps> = {}) {
  const intent = modelIntent({ kind: "data.gc", name: "a", version: 1 });
  return modelCommit(seq, [
    tombstoneOp({ intent, key: dataKey("a", 1) }),
    tombstoneOp({ intent, key: RecordKey.create(`${A1}/metadata.yaml`) }),
  ], extra);
}

function metadataOnly(seq: number, extra: Partial<CommitProps> = {}) {
  return putOp({
    intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
    key: RecordKey.create(`${A1}/metadata.yaml`),
    inline: btoa("name: a"),
  }).then((op) => modelCommit(seq, [op, versionOp("a", 1)], extra));
}

Deno.test("removedUnrecordedSince: true when both of a version's files were removed since, and never put (swamp-club#5940)", async () => {
  const commits = [removal(1)];
  for (let seq = 2; seq <= 450; seq++) {
    commits.push(modelCommit(seq, [await savePut("b", seq)]));
  }
  assertEquals(await removedUnrecorded(commits), true);
});

Deno.test("removedUnrecordedSince: false once either file was put, at any age, or only one was removed (swamp-club#5940)", async () => {
  const old = new Date(AT - 60 * 60 * 1000).toISOString();
  assertEquals(
    await removedUnrecorded([
      modelCommit(1, [await savePut("a", 1)], { at: old }),
      removal(2),
    ]),
    false,
  );
  assertEquals(
    await removedUnrecorded([await metadataOnly(1), removal(2)]),
    false,
  );
  assertEquals(
    await removedUnrecorded([
      removal(1),
      modelCommit(2, [await savePut("a", 1)]),
    ]),
    false,
  );
  assertEquals(
    await removedUnrecorded([modelCommit(1, [deleteVersion("a", 1)])]),
    false,
  );
});

Deno.test("removedUnrecordedSince: a removal well before sinceMs is not taken (swamp-club#5940)", async () => {
  assertEquals(
    await removedUnrecorded([removal(1)], { sinceMs: AT + 60 * 60 * 1000 }),
    false,
  );
});

Deno.test("removedUnrecordedSince: reads down to the compaction point and asks the compacted base below it (swamp-club#5940)", async () => {
  const commits = [
    modelCommit(1, [await savePut("b", 1)]),
    modelCommit(2, [await savePut("b", 2)]),
    removal(3),
  ];
  assertEquals(await removedUnrecorded(commits, { compactedSeq: 2 }), true);
  assertEquals(
    await removedUnrecorded(commits, { compactedSeq: 2, live: [1] }),
    false,
  );
  assertEquals(await removedUnrecorded(commits, { compactedSeq: 3 }), false);
});

Deno.test("tombstonedSince: finds a tombstone above the compaction point when a page reaches below it (swamp-club#5940)", async () => {
  const commits = [
    modelCommit(1, [await savePut("b", 1)]),
    modelCommit(2, [deleteVersion("a", 1)]),
  ];
  assertEquals(
    await tombstonedSince(
      compactedStoreOf(commits, 1),
      "",
      modelPartition(),
      dataKey("a", 1).toString(),
      AT,
    ),
    true,
  );
});
