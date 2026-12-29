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
  assert,
  assertEquals,
  assertGreater,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { ModelType } from "../../domain/models/model_type.ts";
import { DatabaseSync } from "node:sqlite";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import { createIntent, modelRef } from "../../domain/datastore_v3/intent.ts";
import {
  leaseOp,
  type Op,
  putOp,
  tombstoneOp,
} from "../../domain/datastore_v3/op.ts";
import {
  type PartitionKey,
  partitionOf,
  RUN_PARTITION_RANGE,
} from "../../domain/datastore_v3/partition_key.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { DatastoreOwner } from "../../domain/datastore_v3/datastore_owner.ts";
import { WriterFencedError } from "../../domain/datastore_v3/writer_lease.ts";
import {
  blobPut,
  dataKey,
  deleteVersion,
  MODEL_TYPE,
  modelCommit,
  modelPartition,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import fc from "fast-check";
import { catalogNamesOfCommit } from "../../domain/datastore_v3/name_history_replay.ts";
import {
  CommitsCompactedError,
  CommitStoreCorruptError,
  type CompactionProgress,
  InvalidBasePageTokenError,
  ObservedDropRefusedError,
} from "../../domain/datastore_v3/commit_store.ts";
import { DataMetadataSchema } from "../../domain/data/data_metadata.ts";
import { metadata as fixtureMetadata } from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  COMMIT_STORE_SCHEMA_VERSION,
  CommitStoreTruncateRefusedError,
  type InstallFileStep,
  ObservedBaseStaging,
  readDatastoreOwnerStrict,
  RUN_PARTITIONS_SQL,
  SqliteCommitStore,
  type SqliteCommitStoreOptions,
  stopAutoCheckpointAt,
  storeConnectionsAt,
} from "./sqlite_commit_store.ts";

const NEVER_OPENED = join("never", "created", "commits.db");

Deno.test("SqliteCommitStore.open: refuses a cache size that is not a positive integer", () => {
  for (const cachedPartitions of [0, -1, 1.5, Number.NaN]) {
    assertThrows(
      () => SqliteCommitStore.open(NEVER_OPENED, { cachedPartitions }),
      Error,
      "cachedPartitions must be a positive integer",
    );
  }
});

Deno.test("SqliteCommitStore.open: refuses a snapshot interval that is not a positive integer", () => {
  for (const snapshotInterval of [0, -3, 2.5, Infinity]) {
    assertThrows(
      () => SqliteCommitStore.open(NEVER_OPENED, { snapshotInterval }),
      Error,
      "snapshotInterval must be a positive integer",
    );
  }
});

async function withTempDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "swamp-commit-store-" });
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

async function withStore(
  fn: (store: SqliteCommitStore, path: string) => Promise<void>,
  options: SqliteCommitStoreOptions = {},
): Promise<void> {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path, options);
    try {
      await fn(store, path);
    } finally {
      await store.close();
    }
  });
}

async function save(seq: number, namespace = ""): Promise<Commit> {
  return modelCommit(
    seq,
    [await savePut("a", seq), versionOp("a", seq)],
    { fence: 1, namespace },
  );
}

function otherPartition(): PartitionKey {
  return partitionOf({
    kind: "model",
    type: MODEL_TYPE,
    id: "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b",
  });
}

function leaseCommit(seq: number, fence: number): Commit {
  return modelCommit(seq, [leaseOp({ holder: "serve", fence })], {
    partition: otherPartition(),
    fence,
    txnId: `lease-${seq}`,
  });
}

function hash(char: string): string {
  return char.repeat(64);
}

const ONE_CHUNK = BlobRef.create({ sha256: hash("a"), size: 10 });
const TWO_CHUNKS = BlobRef.create({
  sha256: hash("b"),
  size: 3,
  parts: [{ sha256: hash("c"), size: 1 }, { sha256: hash("d"), size: 2 }],
});
const OTHER_TWO = BlobRef.create({
  sha256: hash("f"),
  size: 3,
  parts: [{ sha256: hash("d"), size: 2 }, { sha256: hash("e"), size: 1 }],
});

function rawRows(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function chunkRefs(path: string): Record<string, unknown>[] {
  return rawRows(
    path,
    "SELECT namespace, sha256, refs FROM chunk_refs ORDER BY namespace, sha256",
  );
}

Deno.test("SqliteCommitStore.highWaterMark: is cursor 0 on an empty store", async () => {
  await withStore((store) => {
    assertEquals(store.highWaterMark(), { cursor: 0 });
    return Promise.resolve();
  });
});

Deno.test("SqliteCommitStore.highWaterMark: names the last stored commit", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    await store.append(leaseCommit(1, 2));
    await store.append(await save(2));
    assertEquals(store.highWaterMark(), {
      cursor: 3,
      commit: {
        namespace: "",
        partition: modelPartition().toString(),
        seq: 2,
        txnId: "txn-2",
      },
    });
    await assertRejects(() => save(5).then((c) => store.append(c)));
    assertEquals(store.highWaterMark().cursor, 3);
  });
});

Deno.test("SqliteCommitStore.highWaterMark: is the compaction point once every commit is compacted", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    assertEquals(store.highWaterMark().cursor, 3);
    assertEquals(store.highWaterMark().commit?.seq, 3);
    await store.compactHistory(3);
    assertEquals(store.highWaterMark(), { cursor: 3 });
  });
});

async function rowsWrittenByOneFold(live: number): Promise<number> {
  let written = 0;
  await withStore(async (store, path) => {
    for (let seq = 1; seq <= live; seq++) {
      await store.append(modelCommit(seq, [versionOp("n", seq)]));
    }
    await store.compactHistory(live);
    await store.append(
      modelCommit(live + 1, [versionOp("n", live + 1), deleteVersion("n", 1)]),
    );
    const [db] = storeConnectionsAt(path);
    const changes = () =>
      (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    await store.compactHistory(live + 1);
    written = changes() - before;
  });
  return written;
}

Deno.test("SqliteCommitStore.compactHistory: folding a commit writes only the versions and catalog rows it changes, however many versions its name holds (swamp-club#4981)", async () => {
  const small = await rowsWrittenByOneFold(20);
  const large = await rowsWrittenByOneFold(200);
  assertEquals(large, small);
});

Deno.test("stopAutoCheckpointAt: turns auto-checkpoint off on every open store at the path and on stores opened there later, never at another path (swamp-club#4679)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const other = join(dir, "other.db");
    const autoCheckpoints = (at: string) =>
      storeConnectionsAt(at).map((db) =>
        (db.prepare("PRAGMA wal_autocheckpoint").get() as {
          wal_autocheckpoint: number;
        }).wal_autocheckpoint
      );
    const first = SqliteCommitStore.open(path);
    const second = SqliteCommitStore.open(path);
    const elsewhere = SqliteCommitStore.open(other);
    let later: SqliteCommitStore | undefined;
    try {
      assertEquals(autoCheckpoints(path), [1000, 1000]);
      stopAutoCheckpointAt(path);
      assertEquals(autoCheckpoints(path), [0, 0]);
      later = SqliteCommitStore.open(path);
      assertEquals(autoCheckpoints(path), [0, 0, 0]);
      assertEquals(autoCheckpoints(other), [1000]);
    } finally {
      await first.close();
      await second.close();
      await later?.close();
      await elsewhere.close();
    }
    assertEquals(storeConnectionsAt(path), []);
  });
});

Deno.test("SqliteCommitStore.compactHistory: an append issued during a compaction of many batches lands after at most one batch, and the compaction still folds its target (swamp-club#4679)", async () => {
  await withStore(async (store) => {
    const commits = 8;
    for (let seq = 1; seq <= commits; seq++) {
      await store.append(leaseCommit(seq, 1));
    }
    const late = await save(1);
    const order: string[] = [];
    let appended: Promise<unknown> | undefined;
    const report = await store.compactHistory(commits, {
      batchSize: 1,
      beforeCommit: () => {
        order.push("batch");
        appended ??= store.append(late).then(() => {
          order.push("append");
        });
      },
    });
    await appended;
    assertEquals(report.batches, commits);
    assertEquals(report.point, commits);
    // Issued inside the first batch: the append's turn comes before the
    // second batch's.
    assertEquals(order.indexOf("append"), 1);
    assertEquals(order.filter((step) => step === "batch").length, commits);
    assertEquals(store.highWaterMark().cursor, commits + 1);
  });
});

Deno.test("SqliteCommitStore.compactHistory: never folds past its target, though appends land between its batches (swamp-club#4679)", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 4; seq++) {
      await store.append(leaseCommit(seq, 1));
    }
    let extra = 0;
    const appends: Promise<unknown>[] = [];
    const report = await store.compactHistory(3, {
      batchSize: 1,
      beforeCommit: () => {
        extra++;
        appends.push(store.append(leaseCommit(4 + extra, 1)));
      },
    });
    await Promise.all(appends);
    assertEquals(report.point, 3);
    assertEquals(report.compacted, 3);
    assertEquals((await store.history()).storedCommits, 1 + extra);
  });
});

async function basePages(store: SqliteCommitStore): Promise<unknown[]> {
  const pages: unknown[] = [];
  let after: string | undefined;
  do {
    const page = await store.readCompactedBase(after, 100);
    pages.push({ ...page, next: undefined });
    after = page.next;
  } while (after !== undefined);
  return pages;
}

Deno.test("SqliteCommitStore.compactHistory: a batch stopped in its second transaction keeps the first's fold, and the next compaction ends where one transaction does", async () => {
  await withStore(async (whole) => {
    await withStore(async (sliced) => {
      for (let seq = 1; seq <= 4; seq++) {
        await whole.append(await save(seq));
        await sliced.append(await save(seq));
      }
      await whole.compactHistory(4);
      let transactions = 0;
      await assertRejects(() =>
        sliced.compactHistory(4, {
          sliceMs: 0,
          beforeCommit: () => {
            if (++transactions === 2) throw new Error("stopped");
          },
        })
      );
      assertEquals(await sliced.compactionPoint(), 1);
      assertEquals((await sliced.history()).storedCommits, 3);
      const report = await sliced.compactHistory(4, { sliceMs: 0 });
      assertEquals(report.compacted, 3);
      assertEquals(await sliced.compactionPoint(), 4);
      assertEquals(await basePages(sliced), await basePages(whole));
    });
  });
});

Deno.test("SqliteCommitStore.oldestStoredCommitAt: is the oldest commit above the compaction point", async () => {
  await withStore(async (store, path) => {
    assertEquals(await store.oldestStoredCommitAt(), null);
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    const atOf = (cursor: number) =>
      rawRows(path, `SELECT at FROM commits WHERE cursor = ${cursor}`)[0].at;
    assertEquals(await store.oldestStoredCommitAt(), atOf(1));
    await store.compactHistory(1);
    assertEquals(await store.oldestStoredCommitAt(), atOf(2));
    await store.compactHistory(3);
    assertEquals(await store.oldestStoredCommitAt(), null);
  });
});

Deno.test("SqliteCommitStore.checkMark: matches the store's own mark and any earlier commit", async () => {
  await withStore(async (store) => {
    assertEquals(store.checkMark({ cursor: 0 }), "match");
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    assertEquals(store.checkMark(store.highWaterMark()), "match");
    assertEquals(store.checkMark({ cursor: 0 }), "match");
    assertEquals(store.checkMark({ cursor: 2 }), "match");
    assertEquals(
      store.checkMark({
        cursor: 2,
        commit: {
          namespace: "",
          partition: modelPartition().toString(),
          seq: 2,
          txnId: "txn-2",
        },
      }),
      "match",
    );
  });
});

Deno.test("SqliteCommitStore.checkMark: a mismatch when the commit at the cursor differs or the store is behind", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    const commit = {
      namespace: "",
      partition: modelPartition().toString(),
      seq: 2,
      txnId: "txn-2",
    };
    assertEquals(
      store.checkMark({ cursor: 2, commit: { ...commit, txnId: "other" } }),
      "mismatch",
    );
    assertEquals(
      store.checkMark({ cursor: 2, commit: { ...commit, seq: 3 } }),
      "mismatch",
    );
    assertEquals(
      store.checkMark({ cursor: 2, commit: { ...commit, namespace: "acme" } }),
      "mismatch",
    );
    assertEquals(store.checkMark({ cursor: 4 }), "mismatch");
    assertEquals(store.checkMark({ cursor: 0, commit }), "mismatch");
  });
});

Deno.test("SqliteCommitStore.checkMark: compacted-past when compaction passed the mark, a match at the point by txnId", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 4; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    const commit = {
      namespace: "",
      partition: modelPartition().toString(),
      seq: 2,
      txnId: "txn-2",
    };
    assertEquals(store.checkMark({ cursor: 1 }), "compacted-past");
    assertEquals(store.checkMark({ cursor: 0 }), "compacted-past");
    assertEquals(store.checkMark({ cursor: 2, commit }), "match");
    assertEquals(
      store.checkMark({ cursor: 2, commit: { ...commit, seq: 1 } }),
      "mismatch",
    );
    await store.compactHistory(4);
    assertEquals(store.checkMark({ cursor: 4 }), "match");
    assertEquals(store.checkMark({ cursor: 5 }), "mismatch");
  });
});

Deno.test("SqliteCommitStore.checkMark: refuses a mark that is not a cursor", async () => {
  await withStore((store) => {
    for (const cursor of [-1, 1.5, Number.NaN]) {
      assertThrows(() => store.checkMark({ cursor }), Error, "cursor");
    }
    return Promise.resolve();
  });
});

Deno.test("SqliteCommitStore.truncateAfter: removes the commits past the mark and keeps heads, snapshots and chunk refs consistent", async () => {
  await withTempDir(async (dir) => {
    const options = { snapshotInterval: 2 };
    const truncated = join(dir, "truncated.db");
    const reference = join(dir, "reference.db");
    const prefix = async () => [
      modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], { fence: 1 }),
      leaseCommit(1, 2),
      modelCommit(2, [await blobPut("y", 1, TWO_CHUNKS)], { fence: 1 }),
    ];
    const suffix = async () => [
      modelCommit(3, [await blobPut("z", 1, OTHER_TWO)], { fence: 1 }),
      leaseCommit(2, 5),
      modelCommit(4, [await blobPut("w", 1, ONE_CHUNK)], { fence: 1 }),
      modelCommit(1, [await blobPut("x", 1, TWO_CHUNKS)], {
        namespace: "acme",
        fence: 1,
      }),
    ];

    const store = SqliteCommitStore.open(truncated, options);
    try {
      for (const commit of await prefix()) await store.append(commit);
      const mark = store.highWaterMark();
      for (const commit of await suffix()) await store.append(commit);
      assertEquals(
        rawRows(truncated, "SELECT seq FROM partition_snapshots WHERE seq = 4")
          .length,
        1,
      );
      assertEquals(await store.truncateAfter(mark), { removed: 4 });
      assertEquals(store.highWaterMark(), mark);
      assertEquals(await store.head("", modelPartition()), {
        seq: 2,
        highestFence: 1,
      });
      assertEquals(await store.head("", otherPartition()), {
        seq: 1,
        highestFence: 2,
      });
      assertEquals(await store.head("acme", modelPartition()), {
        seq: 0,
        highestFence: undefined,
      });
      assertEquals(
        (await store.changesSince(0, 100)).map((c) => c.commit.txnId),
        ["txn-1", "lease-1", "txn-2"],
      );
      assertEquals(
        rawRows(
          truncated,
          "SELECT namespace, sha256 FROM released_chunks ORDER BY namespace, sha256",
        ),
        [
          { namespace: "", sha256: hash("e") },
          { namespace: "acme", sha256: hash("c") },
          { namespace: "acme", sha256: hash("d") },
        ],
      );
    } finally {
      await store.close();
    }

    const expected = SqliteCommitStore.open(reference, options);
    try {
      for (const commit of await prefix()) await expected.append(commit);
    } finally {
      await expected.close();
    }
    const tables = [
      "SELECT namespace, partition, seq, highest_fence FROM partition_heads ORDER BY namespace, partition",
      "SELECT namespace, partition, seq, body FROM partition_snapshots ORDER BY namespace, partition",
      "SELECT namespace, sha256, refs FROM chunk_refs ORDER BY namespace, sha256",
      "SELECT cursor, namespace, partition, seq, txn_id, body FROM commits ORDER BY cursor",
    ];
    for (const sql of tables) {
      assertEquals(rawRows(truncated, sql), rawRows(reference, sql), sql);
    }
  });
});

Deno.test("SqliteCommitStore.truncateAfter: later appends continue each partition's seq at cursors past the removed ones", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    await store.append(await save(2));
    const mark = store.highWaterMark();
    await store.append(await save(3));
    await store.append(await save(4));
    await store.truncateAfter(mark);
    assertEquals(
      await store.append(
        modelCommit(3, [await savePut("a", 5), versionOp("a", 5)], {
          fence: 1,
        }),
      ),
      { kind: "appended", seq: 3 },
    );
    const changes = await store.changesSince(0, 100);
    assertEquals(changes.map((c) => c.cursor), [1, 2, 5]);
    assertGreater(store.highWaterMark().cursor, 4);
    assertEquals(
      (await store.readPartition("", modelPartition(), 3, 10)).length,
      1,
    );
  });
});

Deno.test("SqliteCommitStore.history: the head cursor is the last cursor issued, and neither a compaction folding every commit nor a truncation lowers it", async () => {
  await withStore(async (store) => {
    assertEquals(await store.history(), {
      storedCommits: 0,
      compactedThrough: 0,
      headCursor: 0,
    });
    for (let seq = 1; seq <= 4; seq++) {
      await store.append(leaseCommit(seq, 1));
    }
    assertEquals((await store.history()).headCursor, 4);
    const mark = store.highWaterMark();
    await store.append(leaseCommit(5, 1));
    await store.append(leaseCommit(6, 1));
    await store.truncateAfter(mark);
    assertEquals(await store.history(), {
      storedCommits: 4,
      compactedThrough: 0,
      headCursor: 6,
    });
    await store.compactHistory(4);
    assertEquals(await store.history(), {
      storedCommits: 0,
      compactedThrough: 4,
      headCursor: 6,
    });
    await store.append(leaseCommit(5, 1));
    assertEquals((await store.history()).headCursor, 7);
  });
});

Deno.test("SqliteCommitStore.storedCursorRange: spans the stored rows above the compaction point, not the head a truncation leaves behind", async () => {
  await withStore(async (store) => {
    assertEquals(await store.storedCursorRange(), { compactedThrough: 0 });
    for (let seq = 1; seq <= 4; seq++) {
      await store.append(leaseCommit(seq, 1));
    }
    const mark = store.highWaterMark();
    await store.append(leaseCommit(5, 1));
    await store.truncateAfter(mark);
    assertEquals(await store.storedCursorRange(), {
      oldest: 1,
      newest: 4,
      compactedThrough: 0,
    });
    assertEquals((await store.history()).headCursor, 5);
    await store.compactHistory(2);
    assertEquals(await store.storedCursorRange(), {
      oldest: 3,
      newest: 4,
      compactedThrough: 2,
    });
  });
});

Deno.test("SqliteCommitStore.newestChanges: the newest commits above the compaction point, oldest first, a full page across cursor gaps", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    await store.append(await save(2));
    const mark = store.highWaterMark();
    await store.append(await save(3));
    await store.truncateAfter(mark);
    // a removed version number stays held, so the later ones are new
    for (const [seq, version] of [[3, 5], [4, 6]]) {
      await store.append(
        modelCommit(
          seq,
          [await savePut("a", version), versionOp("a", version)],
          {
            fence: 1,
          },
        ),
      );
    }
    assertEquals(
      (await store.newestChanges(3)).map((c) => c.cursor),
      [2, 4, 5],
    );
    await store.compactHistory(2);
    assertEquals(
      (await store.newestChanges(10)).map((c) => c.commit.seq),
      [3, 4],
    );
  });
});

Deno.test("SqliteCommitStore.truncateAfter: a cursor-0 mark empties the store", async () => {
  await withStore(async (store, path) => {
    await store.append(
      modelCommit(1, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    await store.append(leaseCommit(1, 3));
    assertEquals(await store.truncateAfter({ cursor: 0 }), { removed: 2 });
    assertEquals(store.highWaterMark(), { cursor: 0 });
    assertEquals(await store.changesSince(0, 10), []);
    assertEquals(rawRows(path, "SELECT * FROM partition_heads"), []);
    assertEquals(rawRows(path, "SELECT * FROM partition_snapshots"), []);
    assertEquals(chunkRefs(path), []);
    assertEquals(await store.append(await save(1)), {
      kind: "appended",
      seq: 1,
    });
    assertEquals((await store.changesSince(0, 10))[0].cursor, 3);
  });
});

Deno.test("SqliteCommitStore.truncateAfter: refuses a mark compaction passed, or a mismatched one, and changes nothing", async () => {
  await withStore(async (store, path) => {
    for (let seq = 1; seq <= 4; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    const before = rawRows(path, "SELECT cursor, body FROM commits");
    const refusals: [
      Parameters<SqliteCommitStore["truncateAfter"]>[0],
      string,
    ][] = [
      [{ cursor: 1 }, "compacted-past"],
      [{ cursor: 7 }, "mismatch"],
      [{
        cursor: 3,
        commit: {
          namespace: "",
          partition: modelPartition().toString(),
          seq: 3,
          txnId: "zombie",
        },
      }, "mismatch"],
    ];
    for (const [mark, reason] of refusals) {
      const error = await assertRejects(
        () => store.truncateAfter(mark),
        CommitStoreTruncateRefusedError,
      );
      assertEquals(error.reason, reason);
    }
    assertEquals(rawRows(path, "SELECT cursor, body FROM commits"), before);
    assertEquals(await store.truncateAfter({ cursor: 3 }), { removed: 1 });
  });
});

Deno.test("SqliteCommitStore.truncateAfter: compacted-past when a compacted partition's snapshot is past the mark", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    await store.compactHistory(1);
    const mark = store.highWaterMark();
    await store.append(await save(4));
    assertEquals(store.checkMark(mark), "compacted-past");
    const error = await assertRejects(
      () => store.truncateAfter(mark),
      CommitStoreTruncateRefusedError,
    );
    assertEquals(error.reason, "compacted-past");
  }, { snapshotInterval: 4 });
});

Deno.test("SqliteCommitStore.truncateAfter: puts back the snapshot an append would have left when the last one is past the mark", async () => {
  await withTempDir(async (dir) => {
    const options = { snapshotInterval: 2 };
    const reference = join(dir, "reference.db");
    const expected = SqliteCommitStore.open(reference, options);
    try {
      for (let seq = 1; seq <= 3; seq++) await expected.append(await save(seq));
    } finally {
      await expected.close();
    }
    const snapshots =
      "SELECT namespace, partition, seq, body FROM partition_snapshots";

    const truncated = join(dir, "truncated.db");
    const store = SqliteCommitStore.open(truncated, options);
    try {
      for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
      const mark = store.highWaterMark();
      await store.append(await unversioned(4));
      assertEquals(rawRows(truncated, "SELECT seq FROM partition_snapshots"), [
        { seq: 4 },
      ]);
      await store.truncateAfter(mark);
      assertEquals(
        rawRows(truncated, snapshots),
        rawRows(reference, snapshots),
      );
      assertEquals(rawRows(truncated, "SELECT seq FROM partition_snapshots"), [
        { seq: 2 },
      ]);
      assertEquals(await store.append(await save(4)), {
        kind: "appended",
        seq: 4,
      });
    } finally {
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.truncateAfter: leaves no snapshot when the new head is below the first interval", async () => {
  await withStore(async (store, path) => {
    await store.append(await save(1));
    const mark = store.highWaterMark();
    await store.append(await unversioned(2));
    assertEquals(rawRows(path, "SELECT seq FROM partition_snapshots"), [
      { seq: 2 },
    ]);
    await store.truncateAfter(mark);
    assertEquals(rawRows(path, "SELECT seq FROM partition_snapshots"), []);
    assertEquals(await store.append(await save(2)), {
      kind: "appended",
      seq: 2,
    });
  }, { snapshotInterval: 2 });
});

Deno.test("SqliteCommitStore.truncateAfter: keeps the versions it removes from being recorded again (swamp-club#3532)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    try {
      await store.append(await save(1));
      await store.append(await save(2));
      const mark = store.highWaterMark();
      await store.append(await save(3));
      await store.append(await save(4));
      await store.truncateAfter(mark);

      assertEquals(
        await store.dataHighWater("", modelPartition(), "a"),
        4,
      );
      assertEquals(rawRows(path, "SELECT seq FROM partition_snapshots"), [
        { seq: 2 },
      ]);
      const error = await assertRejects(
        async () => store.append(await save(3)),
        CommitRejectedError,
      );
      assertEquals(error.reason, "version-reused");
    } finally {
      await store.close();
    }

    const reopened = SqliteCommitStore.open(path);
    try {
      assertEquals(
        await reopened.dataHighWater("", modelPartition(), "a"),
        4,
      );
      const error = await assertRejects(
        async () => reopened.append(await save(3)),
        CommitRejectedError,
      );
      assertEquals(error.reason, "version-reused");
      assertEquals(
        await reopened.append(
          modelCommit(3, [await savePut("a", 5), versionOp("a", 5)], {
            fence: 1,
          }),
        ),
        { kind: "appended", seq: 3 },
      );
    } finally {
      await reopened.close();
    }
  });
});

Deno.test("SqliteCommitStore.truncateAfter: a second truncation below the first's head keeps the versions the first retained", async () => {
  await withStore(async (store) => {
    const versioned = async (seq: number, version: number) =>
      modelCommit(seq, [await savePut("a", version), versionOp("a", version)], {
        fence: 1,
      });
    await store.append(await save(1));
    await store.append(await save(2));
    const first = store.highWaterMark();
    await store.append(await save(3));
    await store.append(await save(4));
    await store.truncateAfter(first);

    await store.append(await versioned(3, 5));
    const second = store.highWaterMark();
    await store.append(await versioned(4, 6));
    await store.truncateAfter(second);

    assertEquals(await store.dataHighWater("", modelPartition(), "a"), 6);
    for (const version of [3, 4, 6]) {
      const error = await assertRejects(
        async () => store.append(await versioned(4, version)),
        CommitRejectedError,
      );
      assertEquals(error.reason, "version-reused", `version ${version}`);
    }
    assertEquals(await store.append(await versioned(4, 7)), {
      kind: "appended",
      seq: 4,
    });
  }, { snapshotInterval: 2 });
});

Deno.test("SqliteCommitStore.truncateAfter: keeps the versions of a partition it removes whole", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    await store.append(await save(2));
    assertEquals(await store.truncateAfter({ cursor: 0 }), { removed: 2 });
    assertEquals((await store.head("", modelPartition())).seq, 0);
    assertEquals(await store.dataHighWater("", modelPartition(), "a"), 2);
    const error = await assertRejects(
      async () => store.append(await save(1)),
      CommitRejectedError,
    );
    assertEquals(error.reason, "version-reused");
  });
});

Deno.test("SqliteCommitStore.dataHighWater: reads a partition another connection wrote", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const reader = SqliteCommitStore.open(path);
    const writer = SqliteCommitStore.open(path);
    try {
      await reader.append(await save(1));
      assertEquals(await reader.dataHighWater("", modelPartition(), "a"), 1);
      await writer.append(await save(2));
      await writer.append(await save(3));
      assertEquals(await reader.dataHighWater("", modelPartition(), "a"), 3);
      assertEquals(await reader.dataHighWater("", modelPartition(), "b"), 0);
    } finally {
      await writer.close();
      await reader.close();
    }
  });
});

Deno.test("SqliteCommitStore.liveDataVersions: reads a partition another connection wrote", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const reader = SqliteCommitStore.open(path);
    const writer = SqliteCommitStore.open(path);
    try {
      await reader.append(await save(1));
      assertEquals(await reader.liveDataVersions("", modelPartition(), "a"), [
        1,
      ]);
      await writer.append(await save(2));
      await writer.append(await save(3));
      assertEquals(await reader.liveDataVersions("", modelPartition(), "a"), [
        1,
        2,
        3,
      ]);
      assertEquals(
        await reader.liveDataVersions("", modelPartition(), "b"),
        [],
      );
    } finally {
      await writer.close();
      await reader.close();
    }
  });
});

Deno.test("SqliteCommitStore.recordSha256: reads a record's digest as the file holds it, after another connection wrote (swamp-club#4097)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const reader = SqliteCommitStore.open(path);
    const writer = SqliteCommitStore.open(path);
    try {
      await reader.append(await save(1));
      assertEquals(
        await reader.recordSha256("", modelPartition(), dataKey("a", 1)),
        (await savePut("a", 1)).sha256,
      );
      assertEquals(
        await reader.recordSha256("", modelPartition(), dataKey("a", 2)),
        undefined,
      );
      await writer.append(await save(2));
      assertEquals(
        await reader.recordSha256("", modelPartition(), dataKey("a", 2)),
        (await savePut("a", 2)).sha256,
      );
    } finally {
      await writer.close();
      await reader.close();
    }
  });
});

Deno.test("SqliteCommitStore: a stored reuse from before version-reused still rebuilds (swamp-club#3532)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    try {
      await store.append(await save(1));
      await store.append(modelCommit(2, [deleteVersion("a", 1)], { fence: 1 }));
      await store.append(await save(3));
    } finally {
      await store.close();
    }
    // write a reuse an earlier store accepted: seq 3 re-records the removed
    // version 1
    const reuse = modelCommit(3, [await savePut("a", 1), versionOp("a", 1)], {
      fence: 1,
    });
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE commits SET body = ? WHERE seq = 3").run(
        JSON.stringify(reuse.toJSON()),
      );
    } finally {
      db.close();
    }

    const reopened = SqliteCommitStore.open(path);
    try {
      assertEquals(
        await reopened.dataHighWater("", modelPartition(), "a"),
        1,
      );
      assertEquals(
        await reopened.append(
          modelCommit(4, [await savePut("a", 2), versionOp("a", 2)], {
            fence: 1,
          }),
        ),
        { kind: "appended", seq: 4 },
      );
    } finally {
      await reopened.close();
    }
  });
});

async function unversioned(seq: number): Promise<Commit> {
  return modelCommit(seq, [await savePut("a", seq)], { fence: 1 });
}

function allTables(path: string): Record<string, unknown> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all() as { name: string }[]).map((row) => row.name);
    const rows: Record<string, unknown> = {};
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all().length;
      const order = Array.from({ length: columns }, (_, i) => i + 1).join(", ");
      rows[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY ${order}`)
        .all();
    }
    return rows;
  } finally {
    db.close();
  }
}

async function writeSource(path: string): Promise<void> {
  const source = SqliteCommitStore.open(path, { snapshotInterval: 2 });
  try {
    await source.raiseWriterFence(1);
    for (let seq = 1; seq <= 3; seq++) {
      await source.append(
        modelCommit(seq, [await blobPut(`n${seq}`, 1, TWO_CHUNKS)], {
          fence: 1,
          txnId: `source-${seq}`,
        }),
      );
    }
    await source.append(leaseCommit(1, 4));
    await source.compactHistory(1, { fence: 4 });
    await source.raiseWriterFence(4);
    await source.append(
      modelCommit(1, [await savePut("a", 1)], { namespace: "acme", fence: 4 }),
    );
    await source.truncateAfter({ cursor: 4 });
  } finally {
    await source.close();
  }
}

Deno.test("SqliteCommitStore.replaceContentFrom: the store holds exactly the restored file's content", async () => {
  await withTempDir(async (dir) => {
    const sourcePath = join(dir, "restored.db");
    await writeSource(sourcePath);
    const targetPath = join(dir, "commits.db");
    const target = SqliteCommitStore.open(targetPath);
    try {
      for (let seq = 1; seq <= 6; seq++) await target.append(await save(seq));
      await target.append(
        modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], {
          namespace: "acme",
          fence: 1,
        }),
      );
      await target.replaceContentFrom(sourcePath);

      assertEquals(allTables(targetPath), allTables(sourcePath));
      const expected = SqliteCommitStore.open(sourcePath);
      try {
        assertEquals(target.highWaterMark(), expected.highWaterMark());
        assertEquals(await target.history(), await expected.history());
        assertEquals(target.writerFence(), 4);
        for (
          const [namespace, partition] of [
            ["", modelPartition()],
            ["", otherPartition()],
            ["acme", modelPartition()],
          ] as const
        ) {
          assertEquals(
            await target.head(namespace, partition),
            await expected.head(namespace, partition),
          );
        }
        const feed = (store: SqliteCommitStore) =>
          store.changesSince(1, 100).then((changes) =>
            changes.map((c) => [c.cursor, c.commit.toJSON()])
          );
        assertEquals(await feed(target), await feed(expected));
        assertEquals(
          (await target.readPartition("", modelPartition(), 2, 100)).map((
            c,
          ) => c.commit.txnId),
          ["source-2", "source-3"],
        );
      } finally {
        await expected.close();
      }

      assertEquals(
        await target.append(
          modelCommit(4, [await blobPut("n4", 1, ONE_CHUNK)], {
            fence: 4,
            txnId: "after",
          }),
        ),
        { kind: "appended", seq: 4 },
      );
      assertEquals(target.highWaterMark().cursor, 6);
    } finally {
      await target.close();
    }
  });
});

Deno.test("SqliteCommitStore.replaceContentFrom: another connection to the file sees the new content and appends after it", async () => {
  await withTempDir(async (dir) => {
    const sourcePath = join(dir, "restored.db");
    await writeSource(sourcePath);
    const targetPath = join(dir, "commits.db");
    const target = SqliteCommitStore.open(targetPath);
    const other = SqliteCommitStore.open(targetPath);
    try {
      for (let seq = 1; seq <= 5; seq++) await other.append(await save(seq));
      await target.replaceContentFrom(sourcePath);
      assertEquals(await other.head("", modelPartition()), {
        seq: 3,
        highestFence: 1,
      });
      assertEquals(other.highWaterMark(), target.highWaterMark());
      assertEquals(
        await other.append(
          modelCommit(4, [await blobPut("n4", 1, ONE_CHUNK)], {
            fence: 4,
            txnId: "other-4",
          }),
        ),
        { kind: "appended", seq: 4 },
      );
      assertEquals(
        (await target.readPartition("", modelPartition(), 2, 100)).map((c) =>
          c.commit.txnId
        ),
        ["source-2", "source-3", "other-4"],
      );
      assertEquals(other.highWaterMark().cursor, 6);
    } finally {
      await other.close();
      await target.close();
    }
  });
});

Deno.test("SqliteCommitStore.replaceContentFrom: refuses a newer-schema file and changes nothing", async () => {
  await withTempDir(async (dir) => {
    const sourcePath = join(dir, "restored.db");
    await writeSource(sourcePath);
    const db = new DatabaseSync(sourcePath);
    try {
      db.exec("PRAGMA user_version=999");
    } finally {
      db.close();
    }
    const targetPath = join(dir, "commits.db");
    const target = SqliteCommitStore.open(targetPath);
    try {
      for (let seq = 1; seq <= 3; seq++) await target.append(await save(seq));
      const before = allTables(targetPath);
      await assertRejects(
        () => target.replaceContentFrom(sourcePath),
        Error,
        "newer",
      );
      assertEquals(allTables(targetPath), before);
      assertEquals(await target.append(await save(4)), {
        kind: "appended",
        seq: 4,
      });
    } finally {
      await target.close();
    }
  });
});

Deno.test("SqliteCommitStore.replaceContentFrom: an empty restored file empties the store", async () => {
  await withTempDir(async (dir) => {
    const sourcePath = join(dir, "restored.db");
    SqliteCommitStore.open(sourcePath).close();
    const targetPath = join(dir, "commits.db");
    const target = SqliteCommitStore.open(targetPath);
    try {
      await target.append(
        modelCommit(1, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
      );
      await target.raiseWriterFence(2);
      await target.replaceContentFrom(sourcePath);
      assertEquals(target.highWaterMark(), { cursor: 0 });
      assertEquals(await target.changesSince(0, 10), []);
      assertEquals(await target.head("", modelPartition()), {
        seq: 0,
        highestFence: undefined,
      });
      assertEquals(target.writerFence(), undefined);
      assertEquals(chunkRefs(targetPath), []);
      assertEquals(await target.append(await save(1)), {
        kind: "appended",
        seq: 1,
      });
    } finally {
      await target.close();
    }
  });
});

function otherBlobPut(name: string, blob: BlobRef) {
  const id = "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b";
  return putOp({
    intent: createIntent({
      kind: "data.save",
      model: modelRef(MODEL_TYPE, id),
      name,
      version: 1,
    }),
    key: RecordKey.create(`data/${MODEL_TYPE.normalized}/${id}/${name}/1/raw`),
    blob,
  });
}

async function referencing(
  store: SqliteCommitStore,
  sha256: string,
  namespace = "",
): Promise<string[]> {
  return (await store.partitionsReferencing(namespace, sha256, 10)).map((
    key,
  ) => key.toString());
}

function chunkPartitions(path: string): Record<string, unknown>[] {
  return rawRows(
    path,
    "SELECT namespace, sha256, partition, refs FROM chunk_partitions ORDER BY namespace, sha256, partition",
  );
}

Deno.test("SqliteCommitStore.partitionsReferencing: an append indexes the partitions naming each chunk, per namespace", async () => {
  await withStore(async (store) => {
    const model = modelPartition().toString();
    const other = otherPartition().toString();
    await store.append(
      modelCommit(1, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    await store.append(
      modelCommit(1, [await otherBlobPut("y", OTHER_TWO)], {
        partition: otherPartition(),
        fence: 1,
      }),
    );
    await store.append(
      modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], {
        namespace: "acme",
        fence: 1,
      }),
    );
    assertEquals(await referencing(store, hash("b")), []);
    assertEquals(await referencing(store, hash("c")), [model]);
    assertEquals(
      await referencing(store, hash("d")),
      [model, other].sort(),
    );
    assertEquals(await referencing(store, hash("e")), [other]);
    assertEquals(await referencing(store, hash("a")), []);
    assertEquals(await referencing(store, hash("a"), "acme"), [model]);
    assertEquals(await referencing(store, hash("d"), "acme"), []);
    assertEquals(
      (await store.partitionsReferencing("", hash("d"), 1)).length,
      1,
    );
    await assertRejects(
      () => store.partitionsReferencing("", hash("d"), 0),
      Error,
      "limit must be a positive integer",
    );
  });
});

Deno.test("SqliteCommitStore.partitionsReferencing: compaction keeps a partition while a stored commit or base record names the chunk, and drops it after", async () => {
  await withStore(async (store, path) => {
    const model = modelPartition().toString();
    await store.append(
      modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], { fence: 1 }),
    );
    await store.append(
      modelCommit(2, [await blobPut("w", 1, ONE_CHUNK)], { fence: 1 }),
    );
    await store.append(
      modelCommit(3, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    assertEquals(
      chunkPartitions(path).filter((row) => row.sha256 === hash("a")),
      [{ namespace: "", sha256: hash("a"), partition: model, refs: 2 }],
    );

    await store.compactHistory(1);
    assertEquals(await referencing(store, hash("a")), [model]);
    await store.compactHistory(3);
    assertEquals(await referencing(store, hash("a")), [model]);
    assertEquals(await referencing(store, hash("c")), [model]);
    await store.append(
      modelCommit(4, [deleteVersion("w", 1)], { fence: 1 }),
    );
    await store.compactHistory(4);
    assertEquals(await referencing(store, hash("a")), []);
    assertEquals(
      chunkPartitions(path),
      [
        { namespace: "", sha256: hash("c"), partition: model, refs: 1 },
        { namespace: "", sha256: hash("d"), partition: model, refs: 1 },
      ],
    );
    assertEquals(
      chunkRefs(path).map((row) => row.sha256),
      [hash("c"), hash("d")],
    );
  });
});

Deno.test("SqliteCommitStore.partitionsReferencing: pages in key order from just past `after` (swamp-club#4260)", async () => {
  await withStore(async (store, path) => {
    await store.append(
      modelCommit(1, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    await store.append(
      modelCommit(1, [await otherBlobPut("y", OTHER_TWO)], {
        partition: otherPartition(),
        fence: 1,
      }),
    );
    const all = [modelPartition().toString(), otherPartition().toString()]
      .sort();
    const first = await store.partitionsReferencing("", hash("d"), 1);
    assertEquals(first.map((key) => key.toString()), [all[0]]);
    const second = await store.partitionsReferencing(
      "",
      hash("d"),
      1,
      first[0].toString(),
    );
    assertEquals(second.map((key) => key.toString()), [all[1]]);
    // Past the last one, and past a key that names nothing, in order.
    assertEquals(
      await store.partitionsReferencing("", hash("d"), 5, all[1]),
      [],
    );
    assertEquals(
      (await store.partitionsReferencing("", hash("d"), 5, "")).map((key) =>
        key.toString()
      ),
      all,
    );
    // The cursor stays inside the namespace.
    assertEquals(
      await store.partitionsReferencing("acme", hash("d"), 5, ""),
      [],
    );
    // A returned key prints as the stored text, so it pages exactly.
    assertEquals(
      chunkPartitions(path)
        .filter((row) => row.sha256 === hash("d"))
        .map((row) => row.partition),
      all,
    );
  });
});

Deno.test("SqliteCommitStore.baseRecordKeysNaming: a partition's base records whose blob names the chunk, by its parts or its own digest (swamp-club#4260)", async () => {
  await withStore(async (store) => {
    await store.append(
      modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], { fence: 1 }),
    );
    await store.append(
      modelCommit(2, [await blobPut("w", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    await store.append(
      modelCommit(1, [await otherBlobPut("y", OTHER_TWO)], {
        partition: otherPartition(),
        fence: 1,
      }),
    );
    // Nothing is compacted yet: the base names nothing.
    assertEquals(
      await store.baseRecordKeysNaming("", modelPartition(), hash("a")),
      [],
    );
    await store.compactHistory(Number.MAX_SAFE_INTEGER);
    const named = await store.baseRecordKeysNaming(
      "",
      modelPartition(),
      hash("a"),
    );
    assertEquals(named.length, 1);
    assertStringIncludes(named[0], "/x/");
    // A part names it; the digest of content with parts does not.
    const part = await store.baseRecordKeysNaming(
      "",
      modelPartition(),
      hash("c"),
    );
    assertEquals(part.length, 1);
    assertStringIncludes(part[0], "/w/");
    assertEquals(
      await store.baseRecordKeysNaming("", modelPartition(), hash("b")),
      [],
    );
    // Per partition and per namespace.
    assertEquals(
      (await store.baseRecordKeysNaming("", modelPartition(), hash("d")))
        .length,
      1,
    );
    assertEquals(
      (await store.baseRecordKeysNaming("", otherPartition(), hash("d")))
        .length,
      1,
    );
    assertEquals(
      await store.baseRecordKeysNaming("acme", modelPartition(), hash("a")),
      [],
    );
    // A later write over x, compacted, leaves the base naming a no more.
    await store.append(
      modelCommit(3, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    await store.compactHistory(Number.MAX_SAFE_INTEGER);
    assertEquals(
      await store.baseRecordKeysNaming("", modelPartition(), hash("a")),
      [],
    );
  });
});

Deno.test("SqliteCommitStore.partitionsReferencing: a truncation drops the removed commits' references", async () => {
  await withStore(async (store) => {
    await store.append(
      modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], { fence: 1 }),
    );
    const mark = store.highWaterMark();
    await store.append(
      modelCommit(2, [await blobPut("y", 1, TWO_CHUNKS)], { fence: 1 }),
    );
    assertEquals(await referencing(store, hash("c")), [
      modelPartition().toString(),
    ]);
    await store.truncateAfter(mark);
    assertEquals(await referencing(store, hash("c")), []);
    assertEquals(await referencing(store, hash("a")), [
      modelPartition().toString(),
    ]);
  });
});

Deno.test("SqliteCommitStore: migrating a schema-7 store backfills the chunk partitions a fresh store builds (swamp-club#3915)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    try {
      await store.append(
        modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], { fence: 1 }),
      );
      await store.append(
        modelCommit(2, [await blobPut("x", 1, TWO_CHUNKS)], { fence: 1 }),
      );
      await store.append(
        modelCommit(3, [await blobPut("y", 1, TWO_CHUNKS)], { fence: 1 }),
      );
      await store.append(
        modelCommit(1, [await otherBlobPut("z", OTHER_TWO)], {
          partition: otherPartition(),
          fence: 1,
        }),
      );
      await store.append(
        modelCommit(1, [await blobPut("x", 1, ONE_CHUNK)], {
          namespace: "acme",
          fence: 1,
        }),
      );
      await store.compactHistory(2);
    } finally {
      await store.close();
    }
    const built = chunkPartitions(path);
    assertGreater(built.length, 0);

    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE chunk_partitions; PRAGMA user_version=7");
    } finally {
      db.close();
    }
    const migrated = SqliteCommitStore.open(path);
    await migrated.close();
    assertEquals(chunkPartitions(path), built);
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
  });
});

Deno.test("SqliteCommitStore: a store with the chunk partition index is at a schema a schema-7 swamp refuses as newer (swamp-club#3915)", () => {
  // A swamp at schema 7 appends without indexing chunk partitions, so it
  // must see the store as newer and ask to be upgraded, not write it.
  const LAST_SCHEMA_WITHOUT_CHUNK_PARTITIONS = 7;
  assertGreater(
    COMMIT_STORE_SCHEMA_VERSION,
    LAST_SCHEMA_WITHOUT_CHUNK_PARTITIONS,
  );
});

Deno.test("SqliteCommitStore.logId: minted once per log, kept across a reopen and by a copy of the file (swamp-club#4049)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    const id = store.logId();
    await store.close();
    assert(/^[0-9a-f]{32}$/.test(id), id);

    const reopened = SqliteCommitStore.open(path);
    assertEquals(reopened.logId(), id);
    await reopened.close();

    const copy = join(dir, "restored.db");
    await Deno.copyFile(path, copy);
    const restored = SqliteCommitStore.open(copy);
    assertEquals(restored.logId(), id);
    await restored.close();

    const fresh = SqliteCommitStore.open(join(dir, "fresh.db"));
    assert(fresh.logId() !== id);
    await fresh.close();
  });
});

Deno.test("SqliteCommitStore.logId: a store from before log ids gets one when it migrates, at a schema a schema-8 swamp refuses as newer (swamp-club#4049)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await (SqliteCommitStore.open(path)).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE log_identity; PRAGMA user_version=8");
    } finally {
      db.close();
    }
    const migrated = SqliteCommitStore.open(path);
    const id = migrated.logId();
    await migrated.close();
    assert(/^[0-9a-f]{32}$/.test(id), id);
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    // A swamp at schema 8 would serve this log without its id.
    assertGreater(COMMIT_STORE_SCHEMA_VERSION, 8);
  });
});

function owner(address = "https://swamp.example.com"): DatastoreOwner {
  return DatastoreOwner.create({
    address,
    claimedAt: "2026-10-28T00:00:00.000Z",
    claimedAtCursor: 3,
  });
}

Deno.test("SqliteCommitStore.claimOwner: a claim is read back from the file by another connection, and a release removes it (swamp-club#4063)", async () => {
  await withStore(async (store, path) => {
    assertEquals(store.owner(), undefined);
    await store.raiseWriterFence(2);
    await store.claimOwner(2, owner("HTTPS://Swamp.Example.com:443/"));

    const other = SqliteCommitStore.open(path);
    try {
      const read = other.owner();
      assertEquals(read?.address, "https://swamp.example.com");
      assertEquals(read?.claimedAt, "2026-10-28T00:00:00.000Z");
      assertEquals(read?.claimedAtCursor, 3);
    } finally {
      await other.close();
    }

    await store.claimOwner(2, owner("https://other.example.com"));
    assertEquals(store.owner()?.address, "https://other.example.com");

    await store.releaseOwner(2);
    assertEquals(store.owner(), undefined);
    await store.releaseOwner(2);
  });
});

Deno.test("SqliteCommitStore.claimOwner: a writer below the store's fence can neither claim nor release (swamp-club#4063)", async () => {
  await withStore(async (store) => {
    await store.raiseWriterFence(5);
    await assertRejects(
      () => store.claimOwner(4, owner()),
      WriterFencedError,
    );
    assertEquals(store.owner(), undefined);

    await store.claimOwner(5, owner());
    await assertRejects(() => store.releaseOwner(4), WriterFencedError);
    assertEquals(store.owner()?.address, "https://swamp.example.com");
  });
});

Deno.test("SqliteCommitStore.claimOwner: a serve-mode copy is never claimed or released (swamp-club#4063)", async () => {
  await withStore(async (store) => {
    await assertRejects(
      () => store.claimOwner(1, owner()),
      Error,
      "serve-mode copy",
    );
    await assertRejects(() => store.releaseOwner(1), Error, "serve-mode copy");
    assertEquals(store.owner(), undefined);
  }, { follower: true });
});

Deno.test("SqliteCommitStore.owner: a store from before owners migrates with none, at a schema a schema-9 swamp refuses as newer (swamp-club#4063)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await (SqliteCommitStore.open(path)).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE datastore_owner; PRAGMA user_version=9");
    } finally {
      db.close();
    }
    const migrated = SqliteCommitStore.open(path);
    try {
      assertEquals(migrated.owner(), undefined);
    } finally {
      await migrated.close();
    }
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    // A swamp at schema 9 would write past a claim it cannot see.
    assertGreater(COMMIT_STORE_SCHEMA_VERSION, 9);
  });
});

Deno.test("readDatastoreOwnerStrict: reads none for an absent file or a store from before owners, and the claim once one is made", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    assertEquals(readDatastoreOwnerStrict(path), undefined);
    const store = SqliteCommitStore.open(path);
    try {
      assertEquals(readDatastoreOwnerStrict(path), undefined);
      await store.claimOwner(1, owner());
      // read while the writer still holds its connection open
      assertEquals(
        readDatastoreOwnerStrict(path)?.address,
        "https://swamp.example.com",
      );
    } finally {
      await store.close();
    }
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE datastore_owner");
    } finally {
      db.close();
    }
    assertEquals(readDatastoreOwnerStrict(path), undefined);
  });
});

Deno.test("readDatastoreOwnerStrict: a file that cannot be read as a store throws instead of reading no owner", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await Deno.writeTextFile(
      path,
      "not a sqlite database, long enough to be read as one",
    );
    assertThrows(() => readDatastoreOwnerStrict(path));
  });
});

Deno.test("SqliteCommitStore: a store from schema 10 migrates to a schema a schema-10 swamp refuses as newer, since tombstones may expect a digest (swamp-club#4097)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await (SqliteCommitStore.open(path)).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA user_version=10");
    } finally {
      db.close();
    }
    await (SqliteCommitStore.open(path)).close();
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    // A swamp at schema 10 would call a digest-expecting tombstone corrupt.
    assertGreater(COMMIT_STORE_SCHEMA_VERSION, 10);
  });
});

Deno.test("SqliteCommitStore: a store from schema 11 migrates to a schema a schema-11 swamp refuses as newer, since snapshots may carry a lease fence (swamp-club#4121)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await (SqliteCommitStore.open(path)).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA user_version=11");
    } finally {
      db.close();
    }
    await (SqliteCommitStore.open(path)).close();
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    // A swamp at schema 11 would call a snapshot with a lease fence corrupt.
    assertGreater(COMMIT_STORE_SCHEMA_VERSION, 11);
  });
});

Deno.test("SqliteCommitStore: a store from schema 12 migrates to a schema a schema-12 swamp refuses as newer, since a run's partition may hold step starts (swamp-club#4319)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await (SqliteCommitStore.open(path)).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA user_version=12");
    } finally {
      db.close();
    }
    await (SqliteCommitStore.open(path)).close();
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    // A swamp at schema 12 would call a commit holding a step start corrupt.
    assertGreater(COMMIT_STORE_SCHEMA_VERSION, 12);
  });
});

Deno.test("SqliteCommitStore: a long-cached partition holds at most a snapshot interval of txnIds and still detects older duplicates", async () => {
  await withStore(async (store) => {
    const key = modelPartition();
    for (let seq = 1; seq <= 23; seq++) {
      assertEquals(await store.append(await save(seq)), {
        kind: "appended",
        seq,
      });
      const count = store.cachedTxnIdCount("", key);
      assert(count !== undefined && count <= 5, `seq ${seq}: ${count}`);
    }
    assertEquals(store.cachedTxnIdCount("", key), 3);
    assertEquals(await store.append(await save(2)), {
      kind: "duplicate",
      seq: 2,
    });
    assertEquals(await store.append(await save(17)), {
      kind: "duplicate",
      seq: 17,
    });
    assertEquals(await store.append(await save(22)), {
      kind: "duplicate",
      seq: 22,
    });
    assertEquals(await store.append(await save(24)), {
      kind: "appended",
      seq: 24,
    });
  }, { snapshotInterval: 5 });
});

Deno.test("SqliteCommitStore: without the bound a cached partition keeps every txnId", async () => {
  await withStore(async (store) => {
    for (let seq = 1; seq <= 23; seq++) await store.append(await save(seq));
    assertEquals(store.cachedTxnIdCount("", modelPartition()), 23);
  }, { snapshotInterval: 5, boundTxnIds: false });
});

Deno.test("SqliteCommitStore.append: a solo append is one transaction, and a burst shares them", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    assertEquals(store.appendTransactions, 1);
    // Built before any is appended: a commit whose build finished first
    // would otherwise be appended out of order and refused as a seq gap.
    const commits = await Promise.all([2, 3, 4, 5, 6].map((seq) => save(seq)));
    const burst = await Promise.all(
      commits.map((commit) => store.append(commit)),
    );
    assertEquals(burst.map((result) => result.seq), [2, 3, 4, 5, 6]);
    assert(store.appendTransactions < 6, `${store.appendTransactions}`);
  });
});

Deno.test("SqliteCommitStore.append: a refused commit in a burst fails alone", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    const commits = [await save(2), await save(9), await save(3)];
    const settled = await Promise.allSettled(
      commits.map((commit) => store.append(commit)),
    );
    assertEquals(settled[0], {
      status: "fulfilled",
      value: { kind: "appended", seq: 2 },
    });
    assertEquals(settled[1].status, "rejected");
    assertEquals(
      ((settled[1] as PromiseRejectedResult).reason as CommitRejectedError)
        .reason,
      "seq-gap",
    );
    assertEquals(settled[2], {
      status: "fulfilled",
      value: { kind: "appended", seq: 3 },
    });
  });
});

Deno.test("SqliteCommitStore.append: a burst whose partition another connection wrote rebuilds and retries that commit alone", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const grouped = SqliteCommitStore.open(path);
    const other = SqliteCommitStore.open(path);
    try {
      await grouped.append(await save(1));
      await other.append(await save(2));
      const commits = [
        leaseCommit(1, 1),
        await save(3),
        await save(4),
        leaseCommit(2, 1),
      ];
      const results = await Promise.all(
        commits.map((commit) => grouped.append(commit)),
      );
      assertEquals(results, [
        { kind: "appended", seq: 1 },
        { kind: "appended", seq: 3 },
        { kind: "appended", seq: 4 },
        { kind: "appended", seq: 2 },
      ]);
      assertEquals(await grouped.head("", modelPartition()), {
        seq: 4,
        highestFence: 1,
      });
    } finally {
      await other.close();
      await grouped.close();
    }
  });
});

const GAPPED = [2, 5, 9, 10, 14];

Deno.test("SqliteCommitStore follower: appends gapped seqs and keeps the head at the highest one (swamp-club#3985)", async () => {
  await withStore(async (store, path) => {
    for (const seq of GAPPED) {
      assertEquals(await store.append(await save(seq)), {
        kind: "appended",
        seq,
      });
      assertEquals((await store.head("", modelPartition())).seq, seq);
    }
    assertEquals(
      rawRows(path, "SELECT seq FROM partition_heads"),
      [{ seq: 14 }],
    );
    assertEquals(
      rawRows(path, "SELECT MAX(seq) AS seq FROM commits"),
      [{ seq: 14 }],
    );
    assertEquals(
      (await store.readPartition("", modelPartition(), 1, 100)).map((c) =>
        c.commit.seq
      ),
      GAPPED,
    );
    assertEquals(
      (await store.readPartition("", modelPartition(), 6, 100)).map((c) =>
        c.commit.seq
      ),
      [9, 10, 14],
    );
    assertEquals(await store.headIdentity("", modelPartition()), {
      seq: 14,
      txnId: "txn-14",
    });
  }, { follower: true });
});

Deno.test("SqliteCommitStore follower: a retry is still a duplicate, and a seq at or below the head is refused", async () => {
  await withStore(async (store) => {
    for (const seq of GAPPED) await store.append(await save(seq));
    assertEquals(await store.append(await save(5)), {
      kind: "duplicate",
      seq: 5,
    });
    const stale = modelCommit(12, [await savePut("b", 1)], {
      fence: 1,
      txnId: "fresh",
    });
    const error = await assertRejects(
      () => store.append(stale),
      CommitRejectedError,
    );
    assertEquals(error.reason, "seq-gap");
    assertEquals((await store.head("", modelPartition())).seq, 14);
  }, { follower: true });
});

Deno.test("SqliteCommitStore: a solo store still refuses the gap a follower takes", async () => {
  await withStore(async (store) => {
    for (const seq of [2, 1, 5]) {
      if (seq === 1) {
        await store.append(await save(1));
        continue;
      }
      const commit = await save(seq);
      const error = await assertRejects(
        () => store.append(commit),
        CommitRejectedError,
      );
      assertEquals(error.reason, "seq-gap");
    }
    assertEquals((await store.head("", modelPartition())).seq, 1);
  });
});

Deno.test("SqliteCommitStore follower: snapshots on crossing each interval, and a reopened store rebuilds and appends past the gaps", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const options = { follower: true, snapshotInterval: 3 };
    const store = SqliteCommitStore.open(path, options);
    try {
      for (const seq of GAPPED) await store.append(await save(seq));
      assertEquals(
        rawRows(path, "SELECT seq FROM partition_snapshots"),
        [{ seq: 14 }],
      );
    } finally {
      await store.close();
    }

    const reopened = SqliteCommitStore.open(path, options);
    try {
      assertEquals(await reopened.append(await save(9)), {
        kind: "duplicate",
        seq: 9,
      });
      assertEquals(await reopened.dataHighWater("", modelPartition(), "a"), 14);
      assertEquals(await reopened.append(await save(20)), {
        kind: "appended",
        seq: 20,
      });
      assertEquals(
        rawRows(path, "SELECT seq FROM partition_snapshots"),
        [{ seq: 20 }],
      );
    } finally {
      await reopened.close();
    }

    const fresh = SqliteCommitStore.open(path, {
      follower: true,
      snapshotInterval: 1000,
    });
    try {
      assertEquals(await fresh.append(await save(23)), {
        kind: "appended",
        seq: 23,
      });
    } finally {
      await fresh.close();
    }
    const solo = SqliteCommitStore.open(path, { snapshotInterval: 1000 });
    try {
      await assertRejects(
        async () => await solo.append(await save(24)),
        Error,
        "seq",
      );
    } finally {
      await solo.close();
    }
  });
});

Deno.test("SqliteCommitStore follower: truncateAfter takes a partition back to the highest seq it keeps", async () => {
  await withStore(async (store, path) => {
    await store.append(await save(2));
    await store.append(await save(5));
    const mark = store.highWaterMark();
    await store.append(await save(9));
    await store.append(await save(10));
    assertEquals(
      rawRows(path, "SELECT seq FROM partition_snapshots"),
      [{ seq: 9 }],
    );
    assertEquals(await store.truncateAfter(mark), { removed: 2 });
    assertEquals((await store.head("", modelPartition())).seq, 5);
    assertEquals(
      rawRows(path, "SELECT seq FROM partition_snapshots"),
      [{ seq: 5 }],
    );
    assertEquals(await store.append(await save(7)), {
      kind: "appended",
      seq: 7,
    });
    assertEquals(
      (await store.readPartition("", modelPartition(), 1, 100)).map((c) =>
        c.commit.seq
      ),
      [2, 5, 7],
    );
  }, { follower: true, snapshotInterval: 4 });
});

Deno.test("SqliteCommitStore follower: compaction over gapped seqs keeps rebuilding and reading", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const options = { follower: true, snapshotInterval: 1000 };
    const store = SqliteCommitStore.open(path, options);
    try {
      for (const seq of GAPPED) await store.append(await save(seq));
      await store.compactHistory(2);
      assertEquals(
        (await store.readPartition("", modelPartition(), 6, 100)).map((c) =>
          c.commit.seq
        ),
        [9, 10, 14],
      );
      await assertRejects(() =>
        store.readPartition("", modelPartition(), 5, 100)
      );
    } finally {
      await store.close();
    }
    const reopened = SqliteCommitStore.open(path, options);
    try {
      assertEquals(await reopened.append(await save(5)), {
        kind: "duplicate",
        seq: 5,
      });
      assertEquals(await reopened.append(await save(17)), {
        kind: "appended",
        seq: 17,
      });
    } finally {
      await reopened.close();
    }
  });
});

Deno.test("SqliteCommitStore follower: a snapshot truncateAfter puts back is at a seq the follower holds", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const options = { follower: true, snapshotInterval: 4 };
    const put = async (seq: number) =>
      modelCommit(seq, [await savePut("b", seq)], { fence: 1 });
    const store = SqliteCommitStore.open(path, options);
    try {
      await store.append(await put(2));
      await store.append(await put(5));
      await store.append(await put(6));
      const mark = store.highWaterMark();
      await store.append(await put(9));
      assertEquals(
        rawRows(path, "SELECT seq FROM partition_snapshots"),
        [{ seq: 9 }],
      );
      assertEquals(await store.truncateAfter(mark), { removed: 1 });
      assertEquals((await store.head("", modelPartition())).seq, 6);
      const rows = rawRows(path, "SELECT seq, body FROM partition_snapshots");
      assertEquals(rows.map((row) => row.seq), [2]);
      assertEquals(JSON.parse(String(rows[0].body)).seq, 2);
    } finally {
      await store.close();
    }
    const reopened = SqliteCommitStore.open(path, options);
    try {
      assertEquals(await reopened.append(await put(5)), {
        kind: "duplicate",
        seq: 5,
      });
      assertEquals(await reopened.append(await put(7)), {
        kind: "appended",
        seq: 7,
      });
    } finally {
      await reopened.close();
    }
  });
});

async function stageBase(
  dir: string,
  seq: number,
  names: { name: string; highWater: number; removed?: [number, number][] }[],
  live: number[] = [],
): Promise<ObservedBaseStaging> {
  const staging = ObservedBaseStaging.create(join(dir, "staging.db"), "");
  const partition = modelPartition().toString();
  const put = await savePut("a", 1);
  staging.add([
    { kind: "partition", namespace: "", partition, seq, names },
    {
      kind: "record",
      namespace: "",
      partition,
      key: put.key.toString(),
      record: { sha256: put.sha256, content: { inline: btoa("a@1") } },
    },
    ...live.map((version) => ({
      kind: "version" as const,
      namespace: "",
      partition,
      version: {
        version,
        metadata: DataMetadataSchema.parse(fixtureMetadata("a", version)),
      },
    })),
  ]);
  return staging;
}

Deno.test("SqliteCommitStore.installObservedBase: a follower takes serve's base in place of its commits (swamp-club#4006)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path, { follower: true });
    try {
      for (const seq of [1, 2]) await store.append(await save(seq));
      const logId = store.logId();
      const staging = await stageBase(
        dir,
        7,
        [{ name: "a", highWater: 9, removed: [[2, 3], [5, 5]] }],
        [3, 4],
      );
      try {
        await store.installObservedBase(staging, 1);
      } finally {
        staging.close();
      }
      assertEquals(await store.compactionPoint(), 3);
      assertEquals(store.highWaterMark().cursor, 3);
      assertEquals(store.logId(), logId);
      assertEquals((await store.head("", modelPartition())).seq, 7);
      await assertRejects(
        () => store.readPartition("", modelPartition(), 7, 10),
        CommitsCompactedError,
      );
      assertEquals(await store.dataHighWater("", modelPartition(), "a"), 9);
      // serve's base row for row, so a later difference may build on it
      assertEquals(
        (await store.basePositions("")).get(modelPartition().toString()),
        { compacted: 7, source: 7 },
      );
      const base = await store.readCompactedBase(undefined, 100);
      assertEquals(base.point, 3);
      assertEquals(
        base.entries.map((entry) => entry.kind),
        ["partition", "record", "version", "version"],
      );

      assertEquals(await store.append(await save(9)), {
        kind: "appended",
        seq: 9,
      });
      assertEquals(
        (await store.changesSince(3, 10)).map((change) => change.cursor),
        [4],
      );
    } finally {
      await store.close();
    }
    const reopened = SqliteCommitStore.open(path, { follower: true });
    try {
      assertEquals(
        await reopened.dataHighWater("", modelPartition(), "a"),
        9,
      );
      assertEquals((await reopened.head("", modelPartition())).seq, 9);
    } finally {
      await reopened.close();
    }
  });
});

Deno.test("SqliteCommitStore.installObservedBase: only a follower loads serve's base, and a bad point is refused", async () => {
  await withTempDir(async (dir) => {
    const solo = SqliteCommitStore.open(join(dir, "solo.db"));
    const follower = SqliteCommitStore.open(join(dir, "copy.db"), {
      follower: true,
    });
    const staging = await stageBase(dir, 2, []);
    try {
      await assertRejects(
        () => solo.installObservedBase(staging, 5),
        Error,
        "only a serve-mode copy",
      );
      await assertRejects(
        () => follower.installObservedBase(staging, 0),
        Error,
        "point must be a positive integer",
      );
      assertEquals(await follower.compactionPoint(), 0);
    } finally {
      staging.close();
      await solo.close();
      await follower.close();
    }
  });
});

Deno.test("ObservedBaseStaging: one partition at two seqs is refused, and create removes a cut-off load's file", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "staging.db");
    const partition = modelPartition().toString();
    const staging = ObservedBaseStaging.create(path, "");
    try {
      staging.add([{
        kind: "partition",
        namespace: "",
        partition,
        seq: 2,
        names: [],
      }]);
      assertThrows(
        () =>
          staging.add([
            { kind: "partition", namespace: "", partition, seq: 3, names: [] },
          ]),
        Error,
        "at seqs 2 and 3",
      );
      assertThrows(
        () =>
          staging.add([
            {
              kind: "partition",
              namespace: "other",
              partition,
              seq: 2,
              names: [],
            },
          ]),
        Error,
        "namespace",
      );
    } finally {
      staging.close();
    }
    const again = ObservedBaseStaging.create(path, "");
    try {
      assertEquals(
        rawRows(path, "SELECT COUNT(*) AS n FROM compacted_partitions"),
        [{ n: 0 }],
      );
    } finally {
      again.close();
    }
    ObservedBaseStaging.remove(path);
    await assertRejects(() => Deno.stat(path));
  });
});

Deno.test("SqliteCommitStore.compactedPartition: a compacted partition's seq and its names' marks now", async () => {
  await withStore(async (store) => {
    for (const seq of [1, 2, 3]) await store.append(await save(seq));
    assertEquals(
      await store.compactedPartition("", modelPartition()),
      undefined,
    );
    await store.compactHistory(2);
    assertEquals(await store.compactedPartition("", modelPartition()), {
      seq: 2,
      names: [{ name: "a", highWater: 3 }],
    });
  });
});

Deno.test("SqliteCommitStore.readCompactedBase: a token it never handed out is refused as such", async () => {
  await withStore(async (store) => {
    for (const token of ["not json", "null", '{"section":99,"key":[]}']) {
      await assertRejects(
        () => store.readCompactedBase(token, 10),
        InvalidBasePageTokenError,
      );
    }
  });
});

Deno.test("SqliteCommitStore.dropObservedFrom: drops a follower partition's commits from a seq, takes the head back, replaces the snapshot past it and leaves other partitions (swamp-club#4581)", async () => {
  await withStore(async (store, path) => {
    for (const seq of [1, 2, 3, 4, 5]) await store.append(await save(seq));
    await store.append(leaseCommit(1, 2));
    assertEquals(
      rawRows(
        path,
        `SELECT seq FROM partition_snapshots WHERE partition = '${modelPartition()}'`,
      ),
      [{ seq: 3 }],
    );

    const dropped = await store.dropObservedFrom("", modelPartition(), 3);

    assertEquals(dropped.map((commit) => commit.seq), [3, 4, 5]);
    assertEquals((await store.head("", modelPartition())).seq, 2);
    assertEquals(
      (await store.readPartition("", modelPartition(), 1, 10)).map((c) =>
        c.commit.seq
      ),
      [1, 2],
    );
    assertEquals(
      rawRows(
        path,
        `SELECT seq FROM partition_snapshots WHERE partition = '${modelPartition()}'`,
      ),
      [{ seq: 2 }],
    );
    assertEquals((await store.head("", otherPartition())).seq, 1);
    assertEquals(
      await store.landedSeq("", modelPartition(), dropped[0].txnId),
      undefined,
    );
    // the leader's commit at the dropped seq appends where the dropped one was
    assertEquals(await store.append(await save(3)), {
      kind: "appended",
      seq: 3,
    });
    assertEquals(await store.dataHighWater("", modelPartition(), "a"), 3);
    // dropping again past the head drops nothing
    assertEquals(await store.dropObservedFrom("", modelPartition(), 4), []);
  }, { follower: true, snapshotInterval: 3 });
});

Deno.test("SqliteCommitStore.dropObservedFrom: a solo store refuses it, and a compacted seq cannot be dropped (swamp-club#4581)", async () => {
  await withStore(async (store) => {
    await store.append(await save(1));
    await assertRejects(
      () => store.dropObservedFrom("", modelPartition(), 1),
      Error,
      "only a serve-mode copy",
    );
    assertEquals((await store.head("", modelPartition())).seq, 1);
  });
  await withStore(async (store) => {
    for (const seq of [1, 2, 3]) await store.append(await save(seq));
    await store.compactHistory(2);
    await assertRejects(
      () => store.dropObservedFrom("", modelPartition(), 2),
      ObservedDropRefusedError,
    );
    assertEquals((await store.head("", modelPartition())).seq, 3);
  }, { follower: true });
});

Deno.test("SqliteCommitStore.readPartitionBase: reads only the names asked for, with the partition's compacted seq, and omits a name the base does not hold (swamp-club#4581)", async () => {
  await withStore(async (store) => {
    assertEquals(
      await store.readPartitionBase("", modelPartition(), ["a"]),
      { compactedSeq: 0, names: new Map() },
    );
    await store.append(
      modelCommit(1, [await savePut("a", 1), versionOp("a", 1)]),
    );
    await store.append(
      modelCommit(2, [await savePut("b", 1), versionOp("b", 1)]),
    );
    await store.append(
      modelCommit(3, [await savePut("a", 2), versionOp("a", 2)]),
    );
    await store.compactHistory(Number.MAX_SAFE_INTEGER);
    await store.append(
      modelCommit(4, [await savePut("a", 3), versionOp("a", 3)]),
    );
    const base = await store.readPartitionBase("", modelPartition(), [
      "a",
      "missing",
    ]);
    assertEquals(base.compactedSeq, 3);
    assertEquals([...base.names.keys()], ["a"]);
    const a = base.names.get("a")!;
    assertEquals(a.versions.map((v) => v.version), [1, 2]);
    assertEquals(a.catalogRows.map((m) => m.version), [1, 2]);
    assertEquals(a.forward, undefined);
    assertEquals(
      (await store.readBaseRecord(
        "",
        modelPartition(),
        dataKey("a", 2).toString(),
      ))
        ?.sha256 !== undefined,
      true,
    );
    assertEquals(
      await store.readBaseRecord(
        "",
        modelPartition(),
        dataKey("a", 3).toString(),
      ),
      undefined,
    );
  });
});

Deno.test("SqliteCommitStore.readPartitionOfNames: holds exactly the page's commits of the names, and every seq the page held (swamp-club#4702)", async () => {
  const arbStep = fc.record({
    name: fc.constantFrom("a", "b", "c"),
    kind: fc.constantFrom("save", "delete", "put"),
  });
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 1, maxLength: 12 }),
      fc.subarray(["a", "b", "c"]),
      fc.integer({ min: 1, max: 5 }),
      async (steps, chosen, limit) => {
        await withStore(async (store) => {
          const versions = new Map<string, number>();
          for (const [i, step] of steps.entries()) {
            const version = (versions.get(step.name) ?? 0) + 1;
            const ops = step.kind === "save"
              ? [
                await savePut(step.name, version),
                versionOp(step.name, version),
              ]
              : step.kind === "put"
              ? [await savePut(step.name, version)]
              : [deleteVersion(step.name, Math.max(1, version - 1))];
            // a removed number is never recorded after, so saves go above it
            if (step.kind === "save") versions.set(step.name, version);
            if (step.kind === "delete") {
              versions.set(step.name, Math.max(version - 1, 1));
            }
            await store.append(modelCommit(i + 1, ops, { fence: 1 }));
          }
          const names = new Set(chosen);
          let from = 1;
          for (;;) {
            const whole = await store.readPartition(
              "",
              modelPartition(),
              from,
              limit,
            );
            const page = await store.readPartitionOfNames(
              "",
              modelPartition(),
              from,
              limit,
              names,
            );
            assertEquals(
              page.seqs,
              whole.map((change) => change.commit.seq),
            );
            assertEquals(
              page.changes.map((change) => change.commit.seq),
              whole.filter((change) =>
                catalogNamesOfCommit(change.commit).some((name) =>
                  names.has(name)
                )
              ).map((change) => change.commit.seq),
            );
            if (whole.length < limit) break;
            from = whole.at(-1)!.commit.seq + 1;
          }
        });
      },
    ),
    { numRuns: 100 },
  );
});

Deno.test("SqliteCommitStore.readPartitionOfNames: decodes only commits of the names, so a damaged commit of another name is not read (swamp-club#4702)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    try {
      await store.append(await save(1));
      await store.append(
        modelCommit(2, [await savePut("b", 1), versionOp("b", 1)], {
          fence: 1,
        }),
      );
      await store.append(await save(3));
    } finally {
      await store.close();
    }
    const db = new DatabaseSync(path);
    try {
      const row = db.prepare("SELECT body FROM commits WHERE seq = 2")
        .get() as {
          body: string;
        };
      db.prepare("UPDATE commits SET body = ? WHERE seq = 2").run(
        JSON.stringify({ ...JSON.parse(row.body), damaged: true }),
      );
    } finally {
      db.close();
    }
    const reopened = SqliteCommitStore.open(path);
    try {
      await assertRejects(
        () => reopened.readPartition("", modelPartition(), 1, 10),
        CommitStoreCorruptError,
      );
      const page = await reopened.readPartitionOfNames(
        "",
        modelPartition(),
        1,
        10,
        new Set(["a"]),
      );
      assertEquals(page.seqs, [1, 2, 3]);
      assertEquals(page.changes.map((change) => change.commit.seq), [1, 3]);
      await assertRejects(
        () =>
          reopened.readPartitionOfNames(
            "",
            modelPartition(),
            1,
            10,
            new Set(["b"]),
          ),
        CommitStoreCorruptError,
      );
    } finally {
      await reopened.close();
    }
  });
});

/** a budget that runs out after `checks` looks, standing in for time passing */
function budgetOf(checks: number): AbortSignal {
  let looked = 0;
  const reason = new DOMException("budget spent", "TimeoutError");
  return {
    get aborted() {
      return looked > checks;
    },
    reason,
    throwIfAborted() {
      looked++;
      if (looked > checks) throw reason;
    },
  } as unknown as AbortSignal;
}

async function interleavedHistory(store: SqliteCommitStore): Promise<void> {
  for (let seq = 1; seq <= 3; seq++) {
    await store.append(await save(seq));
    await store.append(leaseCommit(seq, 1));
  }
}

Deno.test("SqliteCommitStore.compactHistory: a budget spent inside a batch stops before its next snapshot rebuild, not after the batch (swamp-club#4702)", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    // two looks: the first and second batches' starts
    await assertRejects(() =>
      store.compactHistory(Number.MAX_SAFE_INTEGER, {
        batchSize: 2,
        signal: budgetOf(2),
      })
    );
    assertEquals((await store.history()).compactedThrough, 2);
  });
});

Deno.test("SqliteCommitStore.compactHistory: onBatch hears each committed batch's running totals, and the last matches the report", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    const heard: CompactionProgress[] = [];
    const report = await store.compactHistory(Number.MAX_SAFE_INTEGER, {
      batchSize: 2,
      onBatch: (totals) => heard.push(totals),
    });
    assertEquals(heard.map((t) => t.batches), [1, 2, 3]);
    assertEquals(heard.map((t) => t.compacted), [2, 4, 6]);
    assertEquals(heard.map((t) => t.point), [2, 4, 6]);
    const last = heard.at(-1)!;
    assertEquals(
      {
        point: last.point,
        compacted: last.compacted,
        batches: last.batches,
        released: last.released,
        partitions: last.partitions,
      },
      {
        point: report.point,
        compacted: report.compacted,
        batches: report.batches,
        released: report.released,
        partitions: report.partitions,
      },
    );
  });
});

Deno.test("SqliteCommitStore.compactHistory: a run stopped by its budget has told onBatch what its committed batches folded", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    const heard: CompactionProgress[] = [];
    await assertRejects(() =>
      store.compactHistory(Number.MAX_SAFE_INTEGER, {
        batchSize: 2,
        signal: budgetOf(2),
        onBatch: (totals) => heard.push(totals),
      })
    );
    assertEquals(heard.at(-1)?.compacted, 2);
    assertEquals(
      heard.at(-1)?.point,
      (await store.history()).compactedThrough,
    );
  });
});

Deno.test("SqliteCommitStore.compactHistory: budgeted runs each fold at least one batch, so a backlog still folds run by run (swamp-club#4702)", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    let runs = 0;
    while ((await store.history()).compactedThrough < 6) {
      assert(++runs <= 3, "a budgeted run folded nothing");
      await store.compactHistory(Number.MAX_SAFE_INTEGER, {
        batchSize: 2,
        // spent as soon as the first batch has started
        signal: budgetOf(1),
      }).catch((error) => {
        if (!(error instanceof DOMException)) throw error;
      });
    }
    assertEquals((await store.history()).compactedThrough, 6);
  });
});

async function baseOf(store: SqliteCommitStore): Promise<unknown[]> {
  const entries: unknown[] = [];
  let after: string | undefined;
  do {
    const page = await store.readCompactedBase(after, 100);
    entries.push(...page.entries.map((entry) => JSON.stringify(entry)));
    after = page.next;
  } while (after !== undefined);
  return entries;
}

Deno.test("SqliteCommitStore.compactHistory: a batch whose rebuilds spend half its budget folds only rows of partitions it snapshotted, and the next batch rebuilds none of them (swamp-club#5375)", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    const heard: CompactionProgress[] = [];
    const report = await store.compactHistory(Number.MAX_SAFE_INTEGER, {
      batchBudgetMs: 100,
      batchElapsedMs: (phase) => phase === "rebuild" ? 100 : 0,
      onBatch: (totals) => heard.push(totals),
    });
    assertEquals(heard.map((t) => t.compacted), [1, 6]);
    assertEquals(heard.map((t) => t.partitions), [1, 2]);
    assertEquals(
      heard.map((t) => t.lastBatch && { ...t.lastBatch, durationMs: 0 }),
      [
        { durationMs: 0, folded: 1, rebuilds: 1, carried: 5 },
        { durationMs: 0, folded: 5, rebuilds: 1, carried: 0 },
      ],
    );
    assertEquals(report.point, 6);
    await withStore(async (whole) => {
      await interleavedHistory(whole);
      await whole.compactHistory(Number.MAX_SAFE_INTEGER);
      assertEquals(await baseOf(store), await baseOf(whole));
    });
  });
});

Deno.test("SqliteCommitStore.compactHistory: a batch whose fold spends its budget ends after the slice, and an append queued meanwhile lands before the next batch (swamp-club#5375)", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    const heard: CompactionProgress[] = [];
    let landed = false;
    let append: Promise<unknown> | undefined;
    const report = await store.compactHistory(6, {
      batchBudgetMs: 100,
      sliceMs: 0,
      batchElapsedMs: (phase) => phase === "fold" ? 100 : 0,
      onBatch: (totals) => {
        if (totals.batches === 2) assertEquals(landed, true);
        heard.push(totals);
        append ??= store.append(leaseCommit(4, 1)).then(() => {
          landed = true;
        });
      },
    });
    await append;
    assertEquals(heard.map((t) => t.compacted), [1, 2, 3, 4, 5, 6]);
    assertEquals(
      heard.map((t) => t.lastBatch?.rebuilds),
      [2, 0, 0, 0, 0, 0],
    );
    assertEquals(report.point, 6);
    assertEquals(store.highWaterMark().cursor, 7);
  });
});

Deno.test("SqliteCommitStore.compactHistory: a batch whose reads spend a quarter of its budget takes the rows read so far, at least one (swamp-club#5375)", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    const heard: CompactionProgress[] = [];
    await store.compactHistory(Number.MAX_SAFE_INTEGER, {
      batchBudgetMs: 100,
      batchElapsedMs: (phase) => phase === "read" ? 25 : 0,
      onBatch: (totals) => heard.push(totals),
    });
    assertEquals(heard.map((t) => t.lastBatch?.folded), [1, 1, 1, 1, 1, 1]);
    assertEquals((await store.history()).compactedThrough, 6);
  });
});

Deno.test("SqliteCommitStore.compactHistory: the snapshots a batch writes count against its budget, so it stops rebuilding once they spent half (swamp-club#5375)", async () => {
  await withStore(async (store, path) => {
    await interleavedHistory(store);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const written = () =>
        (db.prepare("SELECT COUNT(*) AS n FROM partition_snapshots").get() as {
          n: number;
        }).n;
      const heard: CompactionProgress[] = [];
      await store.compactHistory(Number.MAX_SAFE_INTEGER, {
        batchBudgetMs: 100,
        // each snapshot written costs 60 ms of a 100 ms budget
        batchElapsedMs: (phase) => phase === "rebuild" ? written() * 60 : 0,
        onBatch: (totals) => heard.push(totals),
      });
      assertEquals(heard[0].lastBatch?.rebuilds, 1);
      assertEquals(heard[0].lastBatch?.folded, 1);
      assertEquals((await store.history()).compactedThrough, 6);
    } finally {
      db.close();
    }
  });
});

Deno.test("SqliteCommitStore.compactHistory: a run its budget stops while the fold budget cuts every batch still prunes compacted txnIds (swamp-club#5375)", async () => {
  await withStore(async (store, path) => {
    await interleavedHistory(store);
    // two looks at the run budget: the first and second batches' starts
    await assertRejects(() =>
      store.compactHistory(6, {
        batchBudgetMs: 100,
        sliceMs: 0,
        batchElapsedMs: (phase) => phase === "fold" ? 100 : 0,
        signal: budgetOf(2),
        pruneTxnsBefore: new Date(Date.now() + 60_000),
      })
    );
    assertEquals((await store.history()).compactedThrough, 2);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      // all but the compaction point's own commit's
      assertEquals(
        (db.prepare("SELECT COUNT(*) AS n FROM compacted_txns").get() as {
          n: number;
        }).n,
        1,
      );
    } finally {
      db.close();
    }
  });
});

Deno.test("SqliteCommitStore.compactHistory: refuses a negative batch budget", async () => {
  await withStore(async (store) => {
    await interleavedHistory(store);
    await assertRejects(
      () => store.compactHistory(6, { batchBudgetMs: -1 }),
      Error,
      "batchBudgetMs",
    );
  });
});

Deno.test("SqliteCommitStore.compactHistory: each base row a fold writes carries the seq of the commit that wrote it", async () => {
  await withStore(async (store, path) => {
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    assertEquals(
      rawRows(
        path,
        "SELECT record_key, changed_seq FROM base_records ORDER BY record_key",
      ).map((
        row,
      ) => [String(row.record_key).split("/").at(-2), row.changed_seq]),
      [["1", 1], ["2", 2]],
    );
    assertEquals(
      rawRows(
        path,
        "SELECT version, changed_seq FROM base_versions ORDER BY version",
      )
        .map((row) => row.changed_seq),
      [1, 2],
    );
    assertEquals(rawRows(path, "SELECT * FROM base_removed"), []);
  });
});

Deno.test("SqliteCommitStore.compactHistory: a fold logs the rows it removes, and only rows that are gone", async () => {
  await withStore(async (store, path) => {
    for (let seq = 1; seq <= 2; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    await store.append(modelCommit(3, [deleteVersion("a", 1)], { fence: 1 }));
    await store.compactHistory(3);
    const removed = rawRows(
      path,
      "SELECT section, row_key, removed_seq FROM base_removed ORDER BY section, row_key",
    ).map((row) => [row.section, row.row_key, row.removed_seq]);
    assertEquals(removed.filter(([section]) => section !== "record"), [
      ["catalog", "1/a", 3],
      ["version", "1/a", 3],
    ]);
    assertEquals(
      removed.filter(([section]) => section === "record").length,
      1,
    );
    // version a@2 was written again by the fold but never removed
    assertEquals(
      removed.some(([, key]) => key === "2/a"),
      false,
    );
  });
});

Deno.test("SqliteCommitStore.compactHistory: a row written again after its removal is no longer logged as removed", async () => {
  await withStore(async (store, path) => {
    const id = "55555555-5555-4555-8555-555555555555";
    const partition = partitionOf({ kind: "definition", id });
    const key = RecordKey.create(`auto-definitions/${id}.yaml`);
    const intent = (kind: "auto-definition.save" | "auto-definition.delete") =>
      createIntent({ kind, autoDefinition: { id } });
    const commit = (seq: number, ops: Op[]) =>
      modelCommit(seq, ops, { partition, fence: 1, txnId: `auto-${seq}` });
    const removed = () =>
      rawRows(path, "SELECT row_key FROM base_removed WHERE section = 'record'")
        .map((r) => r.row_key);
    await store.append(
      commit(1, [
        await putOp({
          intent: intent("auto-definition.save"),
          key,
          inline: btoa("a"),
        }),
      ]),
    );
    await store.append(
      commit(2, [
        tombstoneOp({ intent: intent("auto-definition.delete"), key }),
      ]),
    );
    await store.compactHistory(2);
    assertEquals(removed(), [key.toString()]);
    await store.append(
      commit(3, [
        await putOp({
          intent: intent("auto-definition.save"),
          key,
          inline: btoa("b"),
        }),
      ]),
    );
    await store.compactHistory(3);
    assertEquals(removed(), []);
    assertEquals(
      rawRows(path, "SELECT changed_seq FROM base_records")[0].changed_seq,
      3,
    );
  });
});

Deno.test("SqliteCommitStore: migrating to schema 14 starts each difference horizon at its partition's compacted seq, and a re-run after a rollback resets them", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path);
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    await store.compactHistory(2);
    await store.close();
    const db = new DatabaseSync(path);
    try {
      // as if an older swamp folded on after a rollback, recording nothing
      db.exec(
        "UPDATE compacted_partitions SET seq = 3; DELETE FROM difference_horizons; PRAGMA user_version=13",
      );
    } finally {
      db.close();
    }
    await (SqliteCommitStore.open(path)).close();
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      COMMIT_STORE_SCHEMA_VERSION,
    );
    assertEquals(
      rawRows(path, "SELECT seq FROM difference_horizons").map((r) => r.seq),
      [3],
    );
  });
});

Deno.test("SqliteCommitStore.compactHistory: pruning removals raises each partition's difference horizon past them first", async () => {
  await withStore(async (store, path) => {
    const at = (ms: number) => () => new Date(ms);
    for (let seq = 1; seq <= 2; seq++) await store.append(await save(seq));
    await store.compactHistory(2, { clock: at(1_000) });
    await store.append(modelCommit(3, [deleteVersion("a", 1)], { fence: 1 }));
    await store.compactHistory(3, { clock: at(2_000) });
    const horizon = () =>
      rawRows(path, "SELECT seq FROM difference_horizons").map((r) => r.seq);
    const removed = () => rawRows(path, "SELECT 1 FROM base_removed").length;
    assertGreater(removed(), 0);
    await store.append(await save(4));
    await store.compactHistory(4, {
      clock: at(3_000),
      pruneRemovedBefore: new Date(1_500),
    });
    assertGreater(removed(), 0);
    await store.append(await save(5));
    await store.compactHistory(5, {
      clock: at(4_000),
      pruneRemovedBefore: new Date(2_500),
    });
    assertEquals(removed(), 0);
    assertEquals(horizon(), [3]);
  });
});

const FUTURE = new Date(8_000_000_000_000);

/** a loaded host outlasts the default budget, which leaves rows for the next fold */
const UNHURRIED_MS = 600_000;

const removedFiles = (path: string) =>
  rawRows(
    path,
    "SELECT record_key FROM base_files WHERE present = 0 ORDER BY record_key",
  ).map((r) => String(r.record_key));

const presentFiles = (path: string) =>
  rawRows(
    path,
    "SELECT record_key FROM base_files WHERE present = 1 ORDER BY record_key",
  ).map((r) => String(r.record_key));

Deno.test("SqliteCommitStore.compactHistory: a deleted file's row goes once its removal is past the retention, and not before (swamp-club#6427)", async () => {
  await withStore(async (store, path) => {
    await store.ensureBaseFilesRemovedIndex();
    const at = (ms: number) => () => new Date(ms);
    for (let seq = 1; seq <= 3; seq++) await store.append(await save(seq));
    await store.append(modelCommit(4, [deleteVersion("a", 1)], { fence: 1 }));
    await store.compactHistory(4, { clock: at(1_000) });
    await store.append(modelCommit(5, [deleteVersion("a", 2)], { fence: 1 }));
    await store.compactHistory(5, {
      clock: at(2_000),
      pruneRemovedBefore: new Date(500),
      removedFilesSliceMs: UNHURRIED_MS,
    });
    assertEquals(removedFiles(path), [
      dataKey("a", 1).toString(),
      dataKey("a", 2).toString(),
    ]);
    await store.append(await save(6));
    await store.compactHistory(6, {
      clock: at(3_000),
      pruneRemovedBefore: new Date(1_500),
      removedFilesSliceMs: UNHURRIED_MS,
    });
    assertEquals(removedFiles(path), [dataKey("a", 2).toString()]);
    await store.append(await save(7));
    await store.compactHistory(7, {
      clock: at(4_000),
      pruneRemovedBefore: new Date(2_500),
      removedFilesSliceMs: UNHURRIED_MS,
    });
    assertEquals(removedFiles(path), []);
    assertEquals(
      presentFiles(path),
      [3, 6, 7].map((version) => dataKey("a", version).toString()),
    );
  });
});

/** one commit saving `count` versions, one deleting them all, folded */
async function deletedVersions(
  store: SqliteCommitStore,
  count: number,
): Promise<void> {
  const versions = Array.from({ length: count }, (_, i) => i + 1);
  await store.append(
    modelCommit(
      1,
      await Promise.all(versions.map((version) => savePut("a", version))),
      { fence: 1 },
    ),
  );
  await store.append(
    modelCommit(2, versions.map((version) => deleteVersion("a", version)), {
      fence: 1,
    }),
  );
  await store.compactHistory(2, { pruneRemovedBefore: FUTURE });
}

Deno.test("SqliteCommitStore.compactHistory: rows an older swamp left go a chunk a batch once the index is built, whether or not they carry a seq (swamp-club#6427)", async () => {
  await withStore(async (store, path) => {
    // without the index nothing expires and nothing fails
    await deletedVersions(store, 1_100);
    assertEquals(removedFiles(path).length, 1_100);
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "UPDATE base_files SET changed_seq = NULL WHERE record_key LIKE '%7/raw'",
      );
    } finally {
      db.close();
    }
    assertEquals(await store.ensureBaseFilesRemovedIndex(), true);
    const left: number[] = [];
    for (let seq = 3; seq <= 6; seq++) {
      await store.append(
        modelCommit(seq, [await savePut("b", seq)], { fence: 1 }),
      );
      await store.compactHistory(seq, {
        pruneRemovedBefore: FUTURE,
        removedFilesSliceMs: 0,
      });
      left.push(removedFiles(path).length);
    }
    assertEquals(left, [600, 100, 0, 0]);
    assertEquals(presentFiles(path).length, 4);
  });
});

Deno.test("SqliteCommitStore.compactHistory: a batch whose budget ran out goes on at the next partition, and round to the first again (swamp-club#6427)", async () => {
  await withStore(async (store, path) => {
    await store.ensureBaseFilesRemovedIndex();
    const ids = [1, 2, 3].map((n) => `${n}e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b`);
    const cursor = { seq: 0 };
    const removeOne = async () => {
      cursor.seq += 2;
      for (const id of ids) {
        const partition = partitionOf({ kind: "model", type: MODEL_TYPE, id });
        const key = RecordKey.create(
          `data/${MODEL_TYPE.normalized}/${id}/a/${cursor.seq}/raw`,
        );
        const intent = (kind: "data.save" | "data.delete") =>
          createIntent({
            kind,
            name: "a",
            version: cursor.seq,
            model: modelRef(MODEL_TYPE, id),
          });
        const fields = { partition, fence: 1 };
        await store.append(modelCommit(cursor.seq - 1, [
          await putOp({ intent: intent("data.save"), key, inline: btoa("a") }),
        ], { ...fields, txnId: `save-${id}-${cursor.seq}` }));
        await store.append(modelCommit(cursor.seq, [
          tombstoneOp({ intent: intent("data.delete"), key }),
        ], { ...fields, txnId: `delete-${id}-${cursor.seq}` }));
      }
    };
    const left: number[] = [];
    const fold = async () => {
      await store.compactHistory(store.lastCursor(), {
        pruneRemovedBefore: FUTURE,
        removedFilesSliceMs: 0,
      });
      left.push(removedFiles(path).length);
    };
    await removeOne();
    await fold();
    for (let seq = 1; seq <= 2; seq++) {
      await store.append(await save(seq));
      await fold();
    }
    assertEquals(left, [2, 1, 0]);
    // the walk stands past the last partition, so one batch only turns it round
    await removeOne();
    await fold();
    await store.append(await save(3));
    await fold();
    assertEquals(left.slice(3), [3, 2]);
  });
});

Deno.test("SqliteCommitStore.compactHistory: a deleted definition's row stays while another partition still holds a record at its key (swamp-club#6427)", async () => {
  await withStore(async (store, path) => {
    await store.ensureBaseFilesRemovedIndex();
    const key = RecordKey.create(
      "config/models/aws/3f0e7d1c-2b4a-4c6d-8e9f-0a1b2c3d4e5f.yaml",
    );
    const commit = async (name: string, seq: number, put: boolean) => {
      const definition = { kind: "model" as const, name };
      await store.append(modelCommit(seq, [
        put
          ? await putOp({
            intent: { kind: "definition.edit", definition },
            key,
            inline: btoa(name),
          })
          : tombstoneOp({
            intent: { kind: "definition.delete", definition },
            key,
          }),
      ], {
        partition: partitionOf({
          kind: "config",
          definitionKind: "model",
          name,
        }),
        fence: 1,
        txnId: `${name}-${seq}`,
      }));
      await store.compactHistory(store.lastCursor(), {
        pruneRemovedBefore: FUTURE,
        removedFilesSliceMs: UNHURRIED_MS,
      });
    };
    await commit("old", 1, true);
    await commit("new", 1, true);
    await commit("new", 2, false);
    assertEquals(removedFiles(path), [key.toString()]);
    await commit("old", 2, false);
    assertEquals(removedFiles(path), []);
  });
});

function grantLeaseCommit(seq: number): Commit {
  return modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
    partition: partitionOf({
      kind: "model",
      type: ModelType.create("@swamp/grant"),
      id: "2e3d4c5b-6a79-4888-9b7c-6d5e4f3a2b1c",
    }),
    fence: 1,
    txnId: `grant-${seq}`,
  });
}

Deno.test("SqliteCommitStore.authorityCursor: moves with a commit that changes what others are judged against, not with any other", async () => {
  await withStore(async (store) => {
    assertEquals(store.authorityCursor(), 0);
    await store.append(await save(1));
    assertEquals(store.authorityCursor(), 0);
    await store.append(grantLeaseCommit(1));
    const granted = store.lastCursor();
    assertEquals(store.authorityCursor(), granted);
    await store.append(await save(2));
    assert(store.lastCursor() > granted);
    assertEquals(store.authorityCursor(), granted);
  });
});

Deno.test("SqliteCommitStore.authorityCursor: a store opened on history counts all of it", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const first = SqliteCommitStore.open(path);
    await first.append(await save(1));
    await first.append(await save(2));
    await first.close();
    const reopened = SqliteCommitStore.open(path);
    try {
      assertEquals(reopened.authorityCursor(), reopened.lastCursor());
      assert(reopened.lastCursor() > 0);
    } finally {
      await reopened.close();
    }
  });
});

Deno.test("SqliteCommitStore.partitionHeadCursor: names its last commit, or says it was never written", async () => {
  await withStore(async (store) => {
    assertEquals(store.partitionHeadCursor("", otherPartition()), "none");
    await store.append(await save(1));
    const [{ commit }] = await store.readPartition(
      "",
      (await save(1)).partition,
      1,
      1,
    );
    assertEquals(
      store.partitionHeadCursor("", commit.partition),
      store.lastCursor(),
    );
  });
});

Deno.test("SqliteCommitStore.runPartitionsOf: finds a run's partition by its id alone, per namespace", async () => {
  await withStore(async (store) => {
    const workflowId = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a82";
    const runId = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a83";
    const otherRunId = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a84";
    const run = partitionOf({ kind: "run", workflowId, runId });
    const otherRun = partitionOf({
      kind: "run",
      workflowId,
      runId: otherRunId,
    });
    const commits: ReadonlyArray<readonly [PartitionKey, string]> = [
      [run, ""],
      [otherRun, "acme"],
    ];
    for (const [partition, namespace] of commits) {
      const identity = partition.identity;
      if (identity.kind !== "run") throw new Error("not a run partition");
      const start = await putOp({
        intent: createIntent({
          kind: "run-start.save",
          run: { workflowId: identity.workflowId, runId: identity.runId },
        }),
        key: RecordKey.create(
          `workflow-runs/${identity.workflowId}/starts/${identity.runId}/a`,
        ),
        inline: btoa("a"),
      });
      await store.append(
        modelCommit(1, [start], { partition, namespace, fence: 1 }),
      );
    }
    await store.append(await save(1));
    assertEquals(
      store.runPartitionsOf("", runId.toUpperCase()).map(String),
      [run.toString()],
    );
    assertEquals(store.runPartitionsOf("acme", runId), []);
    assertEquals(store.runPartitionsOf("", otherRunId), []);
    assertEquals(
      store.runPartitionsOf("acme", otherRunId).map(String),
      [otherRun.toString()],
    );
  });
});

Deno.test("SqliteCommitStore.runPartitionsOf: reads a run's rows through the run-tail index, not every run's head", async () => {
  await withStore(async (store, path) => {
    const workflowId = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a82";
    let last = "";
    for (let i = 0; i < 200; i++) {
      const runId = crypto.randomUUID();
      last = runId;
      const start = await putOp({
        intent: createIntent({
          kind: "run-start.save",
          run: { workflowId, runId },
        }),
        key: RecordKey.create(`workflow-runs/${workflowId}/starts/${runId}/a`),
        inline: btoa("a"),
      });
      await store.append(
        modelCommit(1, [start], {
          partition: partitionOf({ kind: "run", workflowId, runId }),
          fence: 1,
          txnId: `run-${i}`,
        }),
      );
    }
    assertEquals(store.runPartitionsOf("", last).length, 1);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${RUN_PARTITIONS_SQL}`).all(
        "",
        last,
        RUN_PARTITION_RANGE.from,
        RUN_PARTITION_RANGE.to,
      ) as { detail: string }[];
      // a search keyed on the run id's tail, never a range over every run
      assertEquals(plan.length, 1);
      assertStringIncludes(
        plan[0].detail,
        "partition_heads_by_tail (namespace=? AND <expr>=?",
      );
    } finally {
      db.close();
    }
  });
});

Deno.test("SqliteCommitStore.open: the run-tail index is made without raising the schema, so an older swamp still opens a shared commits.db", async () => {
  await withStore((_store, path) => {
    const indexes = rawRows(
      path,
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'partition_heads_by_tail'",
    );
    assertEquals(indexes.length, 1);
    // the version main's swamp writes: every checkout of a filesystem
    // datastore shares this file, so no checkout may move it on alone
    assertEquals(COMMIT_STORE_SCHEMA_VERSION, 14);
    assertEquals(
      rawRows(path, "PRAGMA user_version")[0].user_version,
      14,
    );
    return Promise.resolve();
  });
});

Deno.test("SqliteCommitStore.setBatchReadRefused: a refused batch read is remembered per namespace until cleared, and refused once closed (swamp-club#5489)", async () => {
  await withTempDir(async (dir) => {
    const store = SqliteCommitStore.open(join(dir, "commits.db"), {
      follower: true,
    });
    assertEquals(await store.batchReadRefused("ns"), false);
    await store.setBatchReadRefused("ns", true);
    await store.setBatchReadRefused("ns", true);
    assertEquals(await store.batchReadRefused("ns"), true);
    assertEquals(await store.batchReadRefused("other"), false);
    await store.setBatchReadRefused("ns", false);
    assertEquals(await store.batchReadRefused("ns"), false);
    await store.close();
    await assertRejects(() => store.batchReadRefused("ns"));
    await assertRejects(() => store.setBatchReadRefused("ns", true));
  });
});

Deno.test("SqliteCommitStore.open: the refused-batch table is made without raising the schema, on a schema-14 file that lacks it (swamp-club#5489)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    await SqliteCommitStore.open(path).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE follow_batch_refused");
    } finally {
      db.close();
    }
    const store = SqliteCommitStore.open(path);
    try {
      await store.setBatchReadRefused("", true);
      assertEquals(await store.batchReadRefused(""), true);
    } finally {
      await store.close();
    }
    assertEquals(rawRows(path, "PRAGMA user_version")[0].user_version, 14);
  });
});

Deno.test("SqliteCommitStore.installObservedBase: a copy holding nothing takes the staged base whole by rename, and reads it back", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path, { follower: true });
    try {
      const logId = store.logId();
      const staging = await stageBase(dir, 7, [{ name: "a", highWater: 9 }], [
        3,
      ]);
      let method;
      try {
        method = await store.installObservedBase(staging, 4);
      } finally {
        staging.close();
      }
      assertEquals(
        method,
        Deno.build.os === "windows" ? "rows" : "rename",
      );
      assertEquals(store.logId(), logId);
      assertEquals(await store.compactionPoint(), 4);
      const page = await store.readCompactedBase(undefined, 100);
      assertEquals(page.entries.some((entry) => entry.kind === "record"), true);
    } finally {
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installObservedBase: a copy that holds a commit keeps the row copy", async () => {
  await withTempDir(async (dir) => {
    const store = SqliteCommitStore.open(join(dir, "commits.db"), {
      follower: true,
    });
    try {
      await store.append(await save(1));
      const staging = await stageBase(dir, 7, [{ name: "a", highWater: 9 }]);
      try {
        assertEquals(await store.installObservedBase(staging, 4), "rows");
      } finally {
        staging.close();
      }
    } finally {
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installObservedBase: another connection to the copy, as a racing command holds one, keeps the row copy", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "commits.db");
    const store = SqliteCommitStore.open(path, { follower: true });
    const racer = SqliteCommitStore.open(path, { follower: true });
    try {
      const staging = await stageBase(dir, 7, [{ name: "a", highWater: 9 }]);
      try {
        assertEquals(await store.installObservedBase(staging, 4), "rows");
      } finally {
        staging.close();
      }
      assertEquals(await racer.compactionPoint(), 4);
    } finally {
      await racer.close();
      await store.close();
    }
  });
});

function stagingTables(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('staging_progress', 'staging_partitions') ORDER BY name",
    ).all() as { name: string }[]).map((row) => row.name);
  } finally {
    db.close();
  }
}

Deno.test({
  name:
    "SqliteCommitStore.installObservedBase: a rename install leaves none of the staging file's own tables in the copy",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const path = join(dir, "commits.db");
      const store = SqliteCommitStore.open(path, { follower: true });
      const staging = await stageBase(dir, 7, [{ name: "a", highWater: 9 }]);
      try {
        assertEquals(stagingTables(staging.path).length > 0, true);
        assertEquals(await store.installObservedBase(staging, 4), "rename");
      } finally {
        staging.close();
        await store.close();
      }
      assertEquals(stagingTables(path), []);
    });
  },
});

Deno.test({
  name:
    "SqliteCommitStore.installObservedBase: a commit another process lands after the staging is finished keeps the row copy",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withTempDir(async (dir) => {
      const source = join(dir, "source.db");
      const writer = SqliteCommitStore.open(source);
      await writer.append(await save(1));
      await writer.close();
      const reader = new DatabaseSync(source, { readOnly: true });
      const row = reader.prepare("SELECT * FROM commits").get() as Record<
        string,
        string | number | Uint8Array | null
      >;
      reader.close();

      const path = join(dir, "commits.db");
      let landed = false;
      const store = SqliteCommitStore.open(path, {
        follower: true,
        // after finish, before the exclusive hold: as another process's write
        installFault: (step) => {
          if (step !== "prepare") return;
          const other = new DatabaseSync(path);
          try {
            const columns = Object.keys(row);
            other.prepare(
              `INSERT INTO commits (${columns.join(", ")}) VALUES (${
                columns.map(() => "?").join(", ")
              })`,
            ).run(...columns.map((column) => row[column]));
          } finally {
            other.close();
          }
          landed = true;
        },
      });
      const staging = await stageBase(dir, 7, [{ name: "a", highWater: 9 }]);
      try {
        assertEquals(await store.installObservedBase(staging, 4), "rows");
        assertEquals(landed, true);
        assertEquals(await store.compactionPoint(), 4);
      } finally {
        staging.close();
        await store.close();
      }
    });
  },
});

Deno.test({
  name:
    "SqliteCommitStore.installObservedBase: a fault at any install step leaves the empty copy or the staged base whole, and the next command installs or reads it",
  ignore: Deno.build.os === "windows",
  async fn() {
    const steps: readonly InstallFileStep[] = [
      "prepare",
      "close",
      "rename",
      "sync",
      "reopen",
    ];
    await withTempDir(async (dir) => {
      for (const step of steps) {
        const path = join(dir, `${step}.db`);
        const store = SqliteCommitStore.open(path, {
          follower: true,
          installFault: (at) => {
            if (at === step) throw new Error(`fault at ${at}`);
          },
        });
        await Deno.mkdir(join(dir, step));
        const staging = await stageBase(join(dir, step), 7, [{
          name: "a",
          highWater: 9,
        }]);
        let outcome: string;
        try {
          outcome = await store.installObservedBase(staging, 4);
        } catch (error) {
          outcome = (error as Error).message;
        } finally {
          staging.close();
        }
        const closedByFault = store.closed;
        await store.close();
        assertEquals(storeConnectionsAt(path).length, 0, step);
        const expected = {
          prepare: ["fault at prepare", false],
          close: ["fault at close", true],
          rename: ["rows", false],
          sync: ["fault at sync", true],
          reopen: ["fault at reopen", true],
        }[step];
        assertEquals([outcome, closedByFault], expected, step);

        const next = SqliteCommitStore.open(path, { follower: true });
        try {
          if (await next.compactionPoint() === 0) {
            await Deno.mkdir(join(dir, `${step}-again`));
            const again = await stageBase(join(dir, `${step}-again`), 7, [{
              name: "a",
              highWater: 9,
            }]);
            try {
              await next.installObservedBase(again, 4);
            } finally {
              again.close();
            }
          }
          assertEquals(await next.compactionPoint(), 4, step);
          const page = await next.readCompactedBase(undefined, 100);
          assertEquals(
            page.entries.some((entry) => entry.kind === "record"),
            true,
            step,
          );
        } finally {
          await next.close();
        }
        assertEquals(stagingTables(path), [], step);
      }
    });
  },
});

Deno.test("SqliteCommitStore.baseDefinitionRecords: gives what a compaction folded of each definition's files, and nothing of other partitions", async () => {
  await withStore(async (store) => {
    const id = "00000000-0000-4000-8000-000000000001";
    const partition = partitionOf({ kind: "definition", id });
    const key = RecordKey.create(`auto-definitions/test/${id}.yaml`);
    const inline = btoa(`name: "@acme/a"`);
    await store.append(modelCommit(1, [
      await putOp({
        intent: createIntent({
          kind: "auto-definition.save",
          autoDefinition: { id },
        }),
        key,
        inline,
      }),
    ], { partition, txnId: "definition" }));
    await store.append(modelCommit(1, [await savePut("a", 1)]));
    const read = () => store.baseDefinitionRecords("", [partition.toString()]);
    assertEquals(read(), []);
    await store.compactHistory(Number.MAX_SAFE_INTEGER);
    assertEquals(
      read().map((row) => ({ ...row })),
      [{
        partition: partition.toString(),
        key: key.toString(),
        inline,
        blob: null,
      }],
    );
  });
});

Deno.test("SqliteCommitStore.definitionOpsAfter: gives each op past the seq asked for, with content only for a file named by an id", async () => {
  await withStore(async (store, path) => {
    const [named, byId, other] = [1, 2, 3].map((n) =>
      `00000000-0000-4000-8000-00000000000${n}`
    );
    const partition = (id: string) => partitionOf({ kind: "definition", id });
    const intent = (kind: string, id: string) =>
      createIntent({ kind, autoDefinition: { id } });
    const file = (name: string) =>
      RecordKey.create(`auto-definitions/test/${name}.yaml`);
    const save = async (seq: number, id: string, name: string) =>
      await store.append(modelCommit(seq, [
        await putOp({
          intent: intent("auto-definition.save", id),
          key: file(name),
          inline: btoa(`name: ${name}`),
        }),
      ], { partition: partition(id), txnId: `${id}-${seq}` }));
    await save(1, named, "a");
    await save(2, named, "b");
    await store.append(modelCommit(3, [
      tombstoneOp({
        intent: intent("auto-definition.delete", named),
        key: file("b"),
      }),
    ], { partition: partition(named), txnId: "gone" }));
    await save(1, byId, byId);
    await save(1, other, "not-asked-for");
    const read = () =>
      store.definitionOpsAfter("", [
        { partition: partition(named).toString(), seq: 1 },
        { partition: partition(byId).toString(), seq: 0 },
      ]).map((row) => ({ ...row }));
    const saved = {
      partition: partition(byId).toString(),
      seq: 1,
      kind: "put",
      key: file(byId).toString(),
      inline: btoa(`name: ${byId}`),
      blob: null,
    };
    const at = {
      partition: partition(named).toString(),
      inline: null,
      blob: null,
    };
    const key = file("b").toString();
    assertEquals(read(), [
      { ...at, seq: 2, kind: "put", key },
      { ...at, seq: 3, kind: "tombstone", key },
      saved,
    ]);

    const db = new DatabaseSync(path);
    db.prepare("UPDATE commits SET body = 'damaged' WHERE seq = 2").run();
    db.close();
    assertEquals(read(), [
      { ...at, seq: 2, kind: null, key: null },
      { ...at, seq: 3, kind: "tombstone", key },
      saved,
    ]);
  });
});
