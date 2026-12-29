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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import {
  OUTBOX_SWEEP_STALE_MS,
  outboxKeyOf,
} from "../../domain/datastore_v3/commit_outbox.ts";
import {
  blobPut,
  modelCommit,
  savePut,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  fixtureCommit,
  saveOps,
} from "../../domain/datastore_v3/offline_rebase_test_helpers.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { DISCARDED_AT_SERVE_REASON } from "../../domain/datastore_v3/refused_create.ts";
import {
  COMMIT_OUTBOX_SCHEMA_NEWER_CODE,
  COMMIT_OUTBOX_SCHEMA_VERSION,
  SqliteCommitOutbox,
} from "./sqlite_commit_outbox.ts";

async function withTempDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "swamp-commit-outbox-" });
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

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function blobOf(hash: string): BlobRef {
  return BlobRef.create({ sha256: hash, size: 10 });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("SqliteCommitOutbox: reads see an outbox nothing wrote as empty, and create no file", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    assertEquals(await outbox.entries(), { entries: [], unreadable: [] });
    assertEquals(await outbox.hasEntries(), false);
    assertEquals(await outbox.chain(), undefined);
    assertEquals(await outbox.referencedChunks("", [HASH_A]), new Set());
    assertEquals(await outbox.sweepState(0), { epoch: 0, active: false });
    await outbox.settle([{ namespace: "", partition: "p", txnId: "t" }]);
    await outbox.discard([{ namespace: "", partition: "p", txnId: "t" }]);
    await outbox.raiseFloor(3);
    assertEquals(await exists(path), false);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: an entry keeps the model lease it was prepared under, and a re-prepare replaces it (swamp-club#4121)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const commit = modelCommit(1, [await savePut("a", 1)], { fence: 2 });
    const lease = { leaseId: crypto.randomUUID(), fence: 7 };
    await outbox.prepare({
      commit,
      unitId: "u1",
      base: { seq: 0, txnId: undefined },
      lease,
    });
    await outbox.close();
    const reopened = new SqliteCommitOutbox(path);
    assertEquals((await reopened.entries()).entries[0].lease, lease);
    await reopened.prepare({
      commit,
      unitId: "u1",
      base: { seq: 0, txnId: undefined },
    });
    assertEquals((await reopened.entries()).entries[0].lease, undefined);
    await reopened.close();
  });
});

Deno.test("SqliteCommitOutbox: a prepared entry survives a reopen, and a re-prepare keeps its sequence and creation time", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    let now = 1_000;
    const outbox = new SqliteCommitOutbox(path, { clock: () => new Date(now) });
    const first = modelCommit(1, [await savePut("a", 1)], { fence: 2 });
    await outbox.prepare({
      commit: first,
      unitId: "u1",
      base: { seq: 0, txnId: undefined },
    });
    const other = modelCommit(1, [await savePut("b", 1)], {
      txnId: "txn-other",
      fence: 2,
    });
    await outbox.prepare({
      commit: other,
      unitId: "u2",
      base: { seq: 0, txnId: undefined },
    });
    now = 5_000;
    const rebuilt = modelCommit(2, first.ops, { txnId: "txn-1", fence: 2 });
    await outbox.prepare({
      commit: rebuilt,
      unitId: "u1",
      base: { seq: 1, txnId: "txn-other" },
    });
    await outbox.close();

    const reopened = new SqliteCommitOutbox(path);
    const { entries, unreadable } = await reopened.entries();
    assertEquals(unreadable, []);
    assertEquals(entries.map((entry) => entry.commit.txnId), [
      "txn-1",
      "txn-other",
    ]);
    const [entry] = entries;
    assertEquals(entry.sequence, 1);
    assertEquals(entry.createdAt, 1_000);
    assertEquals(entry.base, { seq: 1, txnId: "txn-other" });
    assertEquals(entry.commit.seq, 2);
    assert(entry.commit.equals(rebuilt));
    await reopened.settle([outboxKeyOf(first)]);
    assertEquals(
      (await reopened.entries()).entries.map((e) => e.commit.txnId),
      ["txn-other"],
    );
    await reopened.close();
  });
});

Deno.test("SqliteCommitOutbox: a discard is fsynced and a settle is not, and later writes are fsynced again", async () => {
  await withTempDir(async (dir) => {
    const modes: number[] = [];
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"), {
      onWrite: (synchronous) => modes.push(synchronous),
    });
    const landed = modelCommit(1, [await savePut("a", 1)]);
    const failed = modelCommit(2, [await savePut("b", 1)]);
    for (const commit of [landed, failed]) {
      await outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: commit.seq - 1, txnId: undefined },
      });
    }
    const FULL = 2;
    const NORMAL = 1;
    assertEquals(modes, [FULL, FULL], "a prepare is fsynced");
    modes.length = 0;
    await outbox.settle([outboxKeyOf(landed)]);
    assertEquals(modes, [NORMAL], "a lost settle is settled again");
    modes.length = 0;
    await outbox.discard([outboxKeyOf(failed)]);
    assertEquals(modes, [FULL], "a discarded failure must stay discarded");
    modes.length = 0;
    await outbox.settle([outboxKeyOf(landed)]);
    await outbox.raiseFloor(1);
    assertEquals(
      modes,
      [NORMAL, FULL],
      "a settle leaves the connection at FULL",
    );
    assertEquals(await outbox.hasEntries(), false);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: names the chunks of its entries until they are removed", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    const commit = modelCommit(1, [await blobPut("a", 1, blobOf(HASH_A))]);
    await outbox.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    assertEquals(
      await outbox.referencedChunks("", [HASH_A, HASH_B]),
      new Set([HASH_A]),
    );
    assertEquals(await outbox.referencedChunks("other", [HASH_A]), new Set());
    await outbox.prepare({
      commit: modelCommit(1, [await blobPut("a", 1, blobOf(HASH_B))]),
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    assertEquals(
      await outbox.referencedChunks("", [HASH_A, HASH_B]),
      new Set([HASH_B]),
    );
    await outbox.discard([outboxKeyOf(commit)]);
    assertEquals(await outbox.referencedChunks("", [HASH_B]), new Set());
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: records fences as a chain and raises the floor no higher than the last fence", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    assertEquals(await outbox.recordFence(3), {
      lastFence: 3,
      chainStart: 3,
      floor: 0,
    });
    await outbox.recordFence(4);
    await outbox.raiseFloor(4);
    await outbox.raiseFloor(9);
    await outbox.raiseFloor(2);
    assertEquals(await outbox.chain(), {
      lastFence: 4,
      chainStart: 3,
      floor: 4,
    });
    assertEquals(await outbox.recordFence(7), {
      lastFence: 7,
      chainStart: 7,
      floor: 4,
    });
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: a sweep is active until it ends or its heartbeat goes stale, and moves the epoch both ways", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    await outbox.beginSweep("s1", 100);
    assertEquals(await outbox.sweepState(100), { epoch: 1, active: true });
    assertEquals(
      await outbox.sweepState(100 + OUTBOX_SWEEP_STALE_MS),
      { epoch: 1, active: false },
      "a sweeper killed mid-sweep stops counting",
    );
    await outbox.heartbeatSweep("s1", 100 + OUTBOX_SWEEP_STALE_MS);
    assertEquals(
      await outbox.sweepState(100 + OUTBOX_SWEEP_STALE_MS),
      { epoch: 1, active: true },
    );
    await outbox.endSweep("s2");
    assertEquals((await outbox.sweepState(100)).epoch, 1);
    await outbox.endSweep("s1");
    assertEquals(await outbox.sweepState(100), { epoch: 2, active: false });
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: lists an entry whose body no longer parses as unreadable", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    await outbox.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    const db = new DatabaseSync(path);
    db.exec("UPDATE outbox_entries SET body = '{\"v\":3}'");
    db.close();
    const listing = await outbox.entries();
    assertEquals(listing.entries, []);
    assertEquals(listing.unreadable.map((entry) => entry.key), [
      outboxKeyOf(commit),
    ]);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox: refuses a file written by a newer schema", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version=${COMMIT_OUTBOX_SCHEMA_VERSION + 1}`);
    db.close();
    const outbox = new SqliteCommitOutbox(path);
    const error = await assertRejects(() => outbox.hasEntries());
    assertEquals(
      (error as { code?: string }).code,
      COMMIT_OUTBOX_SCHEMA_NEWER_CODE,
    );
    // an upgrade, never corruption: what a swamp at schema 1 also says of a
    // schema 2 outbox
    assertEquals(
      (error as Error).message,
      `The v3 commit outbox at ${path} is at schema version ` +
        `${COMMIT_OUTBOX_SCHEMA_VERSION + 1}, newer than this swamp's ` +
        `${COMMIT_OUTBOX_SCHEMA_VERSION}: upgrade swamp.`,
    );
    await outbox.close();
  });
});

async function schemaOneOutbox(path: string): Promise<void> {
  const outbox = new SqliteCommitOutbox(path);
  await outbox.prepare({
    commit: modelCommit(1, [await savePut("a", 1)]),
    unitId: "u",
    base: { seq: 0, txnId: undefined },
  });
  await outbox.close();
  const db = new DatabaseSync(path);
  db.exec(
    "ALTER TABLE outbox_entries DROP COLUMN state_code; " +
      "ALTER TABLE outbox_entries DROP COLUMN state; " +
      "ALTER TABLE outbox_entries DROP COLUMN state_reason; " +
      "ALTER TABLE outbox_entries DROP COLUMN sent_maybe_at; " +
      "DROP TABLE outbox_versions; " +
      "DROP TABLE outbox_landed_offline; " +
      "ALTER TABLE outbox_entries DROP COLUMN lease_id; " +
      "ALTER TABLE outbox_entries DROP COLUMN lease_fence; " +
      "ALTER TABLE outbox_entries DROP COLUMN abandoned_at; " +
      "ALTER TABLE outbox_chain DROP COLUMN pending_fence; " +
      "ALTER TABLE outbox_entries DROP COLUMN writer_process; " +
      "ALTER TABLE outbox_entries DROP COLUMN left_at_fence; " +
      "PRAGMA user_version=1",
  );
  db.close();
}

async function schemaTwoOutbox(path: string): Promise<void> {
  const outbox = new SqliteCommitOutbox(path);
  const commit = modelCommit(1, [await savePut("a", 1)]);
  await outbox.prepare({
    commit,
    unitId: "u",
    base: { seq: 0, txnId: undefined },
  });
  await outbox.recordFence(4);
  await outbox.markLeft([outboxKeyOf(commit)], 4);
  await outbox.close();
  const db = new DatabaseSync(path);
  db.exec(
    "ALTER TABLE outbox_entries DROP COLUMN state_code; " +
      "ALTER TABLE outbox_entries DROP COLUMN state; " +
      "ALTER TABLE outbox_entries DROP COLUMN state_reason; " +
      "ALTER TABLE outbox_entries DROP COLUMN sent_maybe_at; " +
      "DROP TABLE outbox_versions; " +
      "DROP TABLE outbox_landed_offline; " +
      "ALTER TABLE outbox_entries DROP COLUMN lease_id; " +
      "ALTER TABLE outbox_entries DROP COLUMN lease_fence; " +
      "ALTER TABLE outbox_entries DROP COLUMN abandoned_at; " +
      "ALTER TABLE outbox_chain DROP COLUMN pending_fence; " +
      "PRAGMA user_version=2",
  );
  db.close();
}

function schemaOf(path: string): number {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version;
  } finally {
    db.close();
  }
}

Deno.test("SqliteCommitOutbox: a schema 1 outbox migrates to 2, its entries read as prepared by no identity (swamp-club#3564)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    await schemaOneOutbox(path);
    const outbox = new SqliteCommitOutbox(path);
    try {
      const { entries } = await outbox.entries();
      assertEquals(entries.length, 1);
      assertEquals(entries[0].writerProcess, undefined);
      assertEquals(entries[0].leftAtFence, undefined);
      assertEquals(schemaOf(path), COMMIT_OUTBOX_SCHEMA_VERSION);
      assertEquals(entries[0].abandonedAt, undefined);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: a read alone migrates a schema 1 outbox", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    await schemaOneOutbox(path);
    const outbox = new SqliteCommitOutbox(path);
    try {
      assertEquals(await outbox.hasEntries(), true);
      assertEquals(schemaOf(path), COMMIT_OUTBOX_SCHEMA_VERSION);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: a schema 2 outbox migrates to the current schema, keeping its left marks and chain, nothing abandoned (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    await schemaTwoOutbox(path);
    const outbox = new SqliteCommitOutbox(path);
    try {
      const { entries } = await outbox.entries();
      assertEquals(entries.length, 1);
      assertEquals(entries[0].leftAtFence, 4);
      assertEquals(entries[0].abandonedAt, undefined);
      assertEquals(await outbox.chain(), {
        lastFence: 4,
        chainStart: 4,
        floor: 0,
      });
      assertEquals(schemaOf(path), COMMIT_OUTBOX_SCHEMA_VERSION);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: abandon marks entries durably, and a prepare again clears the mark (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const modes: number[] = [];
    const outbox = new SqliteCommitOutbox(path, {
      clock: () => new Date(5_000),
      onWrite: (synchronous) => modes.push(synchronous),
    });
    try {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      const preparation = {
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      };
      await outbox.prepare(preparation);
      modes.length = 0;
      await outbox.abandon([outboxKeyOf(commit)]);
      assertEquals(modes, [2]);
      assertEquals((await outbox.entries()).entries[0].abandonedAt, 5_000);
      await outbox.prepare(preparation);
      assertEquals(
        (await outbox.entries()).entries[0].abandonedAt,
        undefined,
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: a noted fence whose record was lost continues the chain (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      await outbox.notePendingFence(1);
      await outbox.recordFence(1, { replicated: true });
      await outbox.notePendingFence(2);
      await outbox.notePendingFence(3);
      assertEquals(
        await outbox.recordFence(3, { replicated: true }),
        { lastFence: 3, chainStart: 1, floor: 0 },
      );
      await outbox.notePendingFence(2);
      assertEquals(
        await outbox.recordFence(5, { replicated: true }),
        { lastFence: 5, chainStart: 5, floor: 0 },
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: another copy's fence, then this copy's noted fence whose record was lost, still restarts the chain while replicating (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      await outbox.notePendingFence(1);
      await outbox.recordFence(1, { replicated: true });
      await outbox.notePendingFence(3);
      await outbox.notePendingFence(4);
      assertEquals(
        await outbox.recordFence(4, { replicated: true }),
        { lastFence: 4, chainStart: 4, floor: 0 },
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: a recorded fence clears its note, so a stale note never outlives recreated lease records (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      assertEquals(await outbox.chain(), undefined);
      await outbox.notePendingFence(10);
      assertEquals(await outbox.chain(), undefined, "a note is no chain");
      await outbox.recordFence(10, { replicated: true });
      for (let fence = 1; fence <= 9; fence++) {
        await outbox.notePendingFence(fence);
        await outbox.recordFence(fence, { replicated: true });
      }
      await outbox.notePendingFence(11);
      assertEquals(
        await outbox.recordFence(11, { replicated: true }),
        { lastFence: 11, chainStart: 11, floor: 0 },
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: the first fence of a copy, noted and its record lost, is still the chain's (swamp-club#3586)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      await outbox.notePendingFence(1);
      await outbox.notePendingFence(2);
      assertEquals(
        await outbox.recordFence(2, { replicated: true }),
        { lastFence: 2, chainStart: 1, floor: 0 },
      );
    } finally {
      await outbox.close();
    }
  });
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      await outbox.notePendingFence(5);
      await outbox.notePendingFence(6);
      assertEquals(
        await outbox.recordFence(6, { replicated: true }),
        { lastFence: 6, chainStart: 5, floor: 0 },
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: records the preparing process's identity, and a left mark until the entry is prepared again", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const process = { host: "h#pid:[1]", bootId: "b", startTime: "t" };
    const outbox = new SqliteCommitOutbox(path, {
      writerProcess: () => Promise.resolve(process),
    });
    try {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      const preparation = {
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      };
      await outbox.prepare(preparation);
      await outbox.markLeft([outboxKeyOf(commit)], 4);
      await outbox.markLeft([outboxKeyOf(commit)], 5);
      let [entry] = (await outbox.entries()).entries;
      assertEquals([entry.writerProcess, entry.leftAtFence], [process, 4]);
      await outbox.prepare(preparation);
      [entry] = (await outbox.entries()).entries;
      assertEquals(entry.leftAtFence, undefined);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.prepare: prepares made together share one fsynced transaction", async () => {
  await withTempDir(async (dir) => {
    const modes: number[] = [];
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"), {
      onWrite: (synchronous) => modes.push(synchronous),
    });
    const commits = await Promise.all(
      [1, 2, 3, 4].map(async (seq) =>
        modelCommit(seq, [await savePut("a", seq)])
      ),
    );
    await Promise.all(commits.map((commit) =>
      outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: commit.seq - 1, txnId: undefined },
      })
    ));
    assertEquals(modes, [2], "one FULL transaction for the burst");
    assertEquals(
      (await outbox.entries()).entries.map((entry) => entry.commit.seq),
      [1, 2, 3, 4],
    );
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox.prepare: a failing prepare in a group fails alone", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    const good = modelCommit(1, [await savePut("a", 1)]);
    const other = modelCommit(2, [await savePut("a", 2)]);
    const broken = Object.create(other, {
      txnId: { value: "txn-broken" },
      toJSON: {
        value: () => {
          throw new Error("cannot serialise");
        },
      },
    }) as typeof other;
    const settled = await Promise.allSettled(
      [good, broken, other].map((commit) =>
        outbox.prepare({
          commit,
          unitId: "u",
          base: { seq: 0, txnId: undefined },
        })
      ),
    );
    assertEquals(settled.map((s) => s.status), [
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    assertEquals(
      (await outbox.entries()).entries.map((entry) => entry.commit.txnId),
      ["txn-1", "txn-2"],
    );
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox.prepare: a write made while prepares wait sees them first", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    const commit = modelCommit(1, [await savePut("a", 1)]);
    const prepared = outbox.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    // Let the prepare reach the group before the discard is made.
    await Promise.resolve();
    const discarded = outbox.discard([outboxKeyOf(commit)]);
    await prepared;
    await discarded;
    assertEquals(await outbox.hasEntries(), false);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox.prepare: ungrouped prepares each write their own transaction", async () => {
  await withTempDir(async (dir) => {
    const modes: number[] = [];
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"), {
      onWrite: (synchronous) => modes.push(synchronous),
      groupPrepares: false,
    });
    const commits = await Promise.all(
      [1, 2, 3].map(async (seq) => modelCommit(seq, [await savePut("a", seq)])),
    );
    await Promise.all(commits.map((commit) =>
      outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: commit.seq - 1, txnId: undefined },
      })
    ));
    assertEquals(modes, [2, 2, 2]);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox.markState: an entry marked offline, rejected or quarantined lists its state and reason, and a prepare again keeps it (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      const queued = modelCommit(1, [await savePut("a", 1)]);
      const kept = modelCommit(2, [await savePut("b", 1)]);
      for (const commit of [queued, kept]) {
        await outbox.prepare({
          commit,
          unitId: "u",
          base: { seq: 0, txnId: undefined },
        });
      }
      await outbox.markState([outboxKeyOf(queued)], "offline");
      await outbox.markState(
        [outboxKeyOf(kept)],
        "quarantined",
        "a grant was revoked",
      );
      await outbox.prepare({
        commit: queued,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      const { entries } = await outbox.entries();
      assertEquals(
        entries.map((entry) => [entry.state, entry.stateReason]),
        [["offline", undefined], ["quarantined", "a grant was revoked"]],
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.prepare: an entry prepared to be queued offline is written offline, so a process that dies before the queue's mark leaves it offline (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const commit = modelCommit(1, [await savePut("a", 1)]);
    await outbox.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
      queuedOffline: true,
    });
    const reopened = new SqliteCommitOutbox(path);
    try {
      const { entries } = await reopened.entries();
      assertEquals(entries.map((entry) => entry.state), ["offline"]);
      assertEquals(await reopened.hasUnsettledEntries(), true);
    } finally {
      await reopened.close();
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.resetKeepingKept: keeps rejected and quarantined entries, drops the rest and starts the chain over; hasUnsettledEntries counts only pending and offline ones (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      assertEquals(await outbox.resetKeepingKept(), 0);
      const commits = await Promise.all(
        ["p", "o", "r", "q"].map(async (name, index) =>
          modelCommit(index + 1, [await savePut(name, 1)])
        ),
      );
      for (const commit of commits) {
        await outbox.prepare({
          commit,
          unitId: "u",
          base: { seq: 0, txnId: undefined },
        });
      }
      const [pending, offline, rejected, quarantined] = commits;
      await outbox.markState([outboxKeyOf(offline)], "offline");
      await outbox.markState([outboxKeyOf(rejected)], "rejected", "changed");
      await outbox.markState(
        [outboxKeyOf(quarantined)],
        "quarantined",
        "no grant",
      );
      await outbox.recordFence(3);
      assertEquals(await outbox.hasUnsettledEntries(), true);
      await outbox.markState([outboxKeyOf(pending)], "rejected", "x");
      assertEquals(await outbox.hasUnsettledEntries(), true);
      await outbox.settle([outboxKeyOf(offline)]);
      assertEquals(await outbox.hasUnsettledEntries(), false);
      assertEquals(await outbox.hasEntries(), true);

      await outbox.prepare({
        commit: modelCommit(5, [await savePut("again", 1)]),
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      assertEquals(await outbox.resetKeepingKept(), 3);
      const { entries } = await outbox.entries();
      assertEquals(
        entries.map((entry) => [entry.commit.txnId, entry.state]),
        [
          [pending.txnId, "rejected"],
          [rejected.txnId, "rejected"],
          [quarantined.txnId, "quarantined"],
        ],
      );
      assertEquals(await outbox.chain(), undefined);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.queuedDataHighWater: counts the versions kept entries and unconfirmed pending ones record, not abandoned pending ones", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      const queued = fixtureCommit({
        seq: 1,
        txnId: "t-queued",
        ops: await saveOps({ name: "out", version: 4 }),
      });
      const pending = fixtureCommit({
        seq: 1,
        txnId: "t-pending",
        ops: await saveOps({ name: "out", version: 9 }),
      });
      for (const commit of [queued, pending]) {
        await outbox.prepare({
          commit,
          unitId: "u",
          base: { seq: 0, txnId: undefined },
        });
      }
      await outbox.markState([outboxKeyOf(queued)], "offline");
      const partition = queued.partition.toString();
      assertEquals(await outbox.queuedDataHighWater("", partition, "out"), 9);
      assertEquals(await outbox.queuedDataHighWater("", partition, "x"), 0);
      await outbox.abandon([outboxKeyOf(pending)]);
      assertEquals(await outbox.queuedDataHighWater("", partition, "out"), 4);
      await outbox.settle([outboxKeyOf(queued)]);
      assertEquals(await outbox.queuedDataHighWater("", partition, "out"), 0);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.resendRejected: queues a rejected entry offline again, clearing its reason, and leaves any other entry alone", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      const rejected = fixtureCommit({
        seq: 1,
        txnId: "t-rejected",
        ops: await saveOps({ name: "out", version: 2 }),
      });
      const quarantined = fixtureCommit({
        seq: 1,
        txnId: "t-quarantined",
        ops: await saveOps({ name: "out", version: 3 }),
      });
      for (const commit of [rejected, quarantined]) {
        await outbox.prepare({
          commit,
          unitId: "u",
          base: { seq: 0, txnId: undefined },
        });
      }
      await outbox.markState(
        [outboxKeyOf(rejected)],
        "rejected",
        "Data out version 2 is already live",
        "version-live",
      );
      await outbox.markState([outboxKeyOf(quarantined)], "quarantined", "no");
      assertEquals(await outbox.resendRejected(outboxKeyOf(rejected)), true);
      assertEquals(await outbox.resendRejected(outboxKeyOf(rejected)), false);
      assertEquals(
        await outbox.resendRejected(outboxKeyOf(quarantined)),
        false,
      );
      const { entries } = await outbox.entries();
      assertEquals(
        entries.map((entry) => [
          entry.commit.txnId,
          entry.state,
          entry.stateReason,
          entry.stateCode,
        ]),
        [
          ["t-rejected", "offline", undefined, undefined],
          ["t-quarantined", "quarantined", "no", undefined],
        ],
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: a schema 5 outbox migrates to 6, its entries pending and their data versions indexed (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const commit = fixtureCommit({
      seq: 1,
      txnId: "t-old",
      ops: await saveOps({ name: "out", version: 7 }),
    });
    await outbox.prepare({
      commit,
      unitId: "u",
      base: { seq: 0, txnId: undefined },
    });
    await outbox.close();
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE outbox_entries DROP COLUMN state_code; " +
        "ALTER TABLE outbox_entries DROP COLUMN state; " +
        "ALTER TABLE outbox_entries DROP COLUMN state_reason; " +
        "ALTER TABLE outbox_entries DROP COLUMN sent_maybe_at; " +
        "DROP TABLE outbox_versions; " +
        "DROP TABLE outbox_landed_offline; " +
        "PRAGMA user_version=5",
    );
    db.close();
    assertEquals(COMMIT_OUTBOX_SCHEMA_VERSION, 7);
    const migrated = new SqliteCommitOutbox(path);
    try {
      const { entries } = await migrated.entries();
      assertEquals(entries.map((entry) => entry.state), [undefined]);
      assertEquals(schemaOf(path), 7);
      await migrated.markState([outboxKeyOf(commit)], "offline");
      assertEquals(
        await migrated.queuedDataHighWater(
          "",
          commit.partition.toString(),
          "out",
        ),
        7,
      );
    } finally {
      await migrated.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.markSentMaybe: records the first time a flush sent an entry without an answer, keeping it over a later one (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    try {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      await outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      await outbox.markState([outboxKeyOf(commit)], "offline");
      await outbox.markSentMaybe(outboxKeyOf(commit), 1_000);
      await outbox.markSentMaybe(outboxKeyOf(commit), 2_000);
      const [entry] = (await outbox.entries()).entries;
      assertEquals(entry.sentMaybeAt, 1_000);
      assertEquals(entry.state, "offline");
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: an unreadable entry's listing carries its stored state (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    try {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      await outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      await outbox.markState([outboxKeyOf(commit)], "quarantined", "no grant");
      const db = new DatabaseSync(path);
      db.exec("UPDATE outbox_entries SET body = '{\"v\":3}'");
      db.close();
      const listing = await outbox.entries();
      assertEquals(listing.unreadable.map((entry) => entry.state), [
        "quarantined",
      ]);
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: one schema 5 entry whose body does not parse leaves the migration to 6 standing, listed as unreadable (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const good = fixtureCommit({
      seq: 1,
      txnId: "t-good",
      ops: await saveOps({ name: "out", version: 7 }),
    });
    const bad = modelCommit(1, [await savePut("a", 1)]);
    for (const commit of [good, bad]) {
      await outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
    }
    await outbox.close();
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE outbox_entries DROP COLUMN state_code; " +
        "ALTER TABLE outbox_entries DROP COLUMN state; " +
        "ALTER TABLE outbox_entries DROP COLUMN state_reason; " +
        "ALTER TABLE outbox_entries DROP COLUMN sent_maybe_at; " +
        "DROP TABLE outbox_versions; " +
        "DROP TABLE outbox_landed_offline; " +
        "PRAGMA user_version=5",
    );
    db.prepare("UPDATE outbox_entries SET body = 'not json' WHERE txn_id = ?")
      .run(bad.txnId);
    db.close();
    const migrated = new SqliteCommitOutbox(path);
    try {
      const listing = await migrated.entries();
      assertEquals(schemaOf(path), 7);
      assertEquals(listing.entries.map((entry) => entry.commit.txnId), [
        good.txnId,
      ]);
      assertEquals(listing.unreadable.map((entry) => entry.key), [
        outboxKeyOf(bad),
      ]);
    } finally {
      await migrated.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.recordLandedOffline: keeps what a landed offline entry renumbered for its partition's queued entries, past the retention while one is queued (swamp-club#4195)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    try {
      const first = fixtureCommit({
        seq: 1,
        txnId: "t-first",
        ops: await saveOps({ name: "out", version: 3 }),
      });
      const queued = fixtureCommit({
        seq: 1,
        txnId: "t-queued",
        ops: await saveOps({ name: "out", version: 4 }),
      });
      await outbox.prepare({
        commit: queued,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      await outbox.markState([outboxKeyOf(queued)], "offline");
      const carry = {
        versions: [{ name: "out", from: 3, to: 5 }],
        digests: [["a".repeat(64), "b".repeat(64)] as const],
        createdAt: [{
          name: "out",
          version: 5,
          createdAt: "2026-10-30T09:00:00.000Z",
        }],
      };
      await outbox.recordLandedOffline(outboxKeyOf(first), 1_000, 10, carry);
      const partition = first.partition.toString();
      assertEquals(await outbox.landedOfflineCarry("", partition), carry);
      const later = { ...outboxKeyOf(first), txnId: "t-other" };
      await outbox.recordLandedOffline(later, 1_000_000, 10);
      assertEquals(await outbox.landedOfflineCarry("", partition), carry);
      await outbox.settle([outboxKeyOf(queued)]);
      await outbox.recordLandedOffline(later, 2_000_000, 10);
      assertEquals(
        (await outbox.landedOfflineCarry("", partition)).versions,
        [],
      );
      const db = new DatabaseSync(path);
      db.prepare("UPDATE outbox_landed_offline SET carry = '{\"versions\":1}'")
        .run();
      db.close();
      assertEquals(
        (await outbox.landedOfflineCarry("", partition)).versions,
        [],
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.markState: a rejected entry keeps the code it was refused with, and a mark without one clears it", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    try {
      const commit = modelCommit(1, [await savePut("a", 1)]);
      await outbox.prepare({
        commit,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      await outbox.markState(
        [outboxKeyOf(commit)],
        "rejected",
        "its initiator is not user:m1",
        "run_initiator_mismatch",
      );
      const listed = (await outbox.entries()).entries[0];
      assertEquals(listed.state, "rejected");
      assertEquals(listed.stateCode, "run_initiator_mismatch");
      await outbox.markState([outboxKeyOf(commit)], "rejected", "other");
      assertEquals(
        (await outbox.entries()).entries[0].stateCode,
        undefined,
      );
    } finally {
      await outbox.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: staged chunk names are seen by another connection until unstaged, and only since the bound asked", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    let now = 1_000;
    const writer = new SqliteCommitOutbox(path, {
      clock: () => new Date(now),
    });
    const sweeper = new SqliteCommitOutbox(path);
    try {
      await writer.stageChunks("unit-1", "", [HASH_A]);
      now = 2_000;
      await writer.stageChunks("unit-2", "", [HASH_B]);
      assertEquals(
        await sweeper.stagedChunks("", [HASH_A, HASH_B], 0),
        new Set([HASH_A, HASH_B]),
      );
      assertEquals(await sweeper.stagedChunks("other", [HASH_A], 0), new Set());
      assertEquals(
        await sweeper.stagedChunks("", [HASH_A, HASH_B], 1_500),
        new Set([HASH_B]),
      );
      // a staged name is not an outbox entry's reference
      assertEquals(await sweeper.referencedChunks("", [HASH_A]), new Set());

      await writer.unstageChunks("unit-1");
      assertEquals(
        await sweeper.stagedChunks("", [HASH_A, HASH_B], 0),
        new Set([HASH_B]),
      );
      await sweeper.pruneStagedChunks(2_001);
      assertEquals(
        await sweeper.stagedChunks("", [HASH_A, HASH_B], 0),
        new Set(),
      );
    } finally {
      await writer.close();
      await sweeper.close();
    }
  });
});

Deno.test("SqliteCommitOutbox: an outbox written before staged names opens without a schema change", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const first = new SqliteCommitOutbox(path);
    await first.stageChunks("unit", "", [HASH_A]);
    await first.close();
    const raw = new DatabaseSync(path);
    try {
      raw.exec("DROP TABLE outbox_staged");
      assertEquals(
        (raw.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version,
        COMMIT_OUTBOX_SCHEMA_VERSION,
      );
    } finally {
      raw.close();
    }
    const again = new SqliteCommitOutbox(path);
    try {
      assertEquals(await again.stagedChunks("", [HASH_A], 0), new Set());
      await again.stageChunks("unit", "", [HASH_A]);
      assertEquals(
        await again.stagedChunks("", [HASH_A], 0),
        new Set([HASH_A]),
      );
    } finally {
      await again.close();
    }
  });
});

Deno.test("SqliteCommitOutbox.renumberedAway: lists each version a landed offline entry moved to another number once, and nothing a landing kept at its number or recorded without a carry (swamp-club#5370)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    try {
      const landed = fixtureCommit({
        seq: 1,
        txnId: "a",
        ops: await saveOps({ name: "out", version: 3 }),
      });
      const carry = (
        versions: { name: string; from: number; to: number }[],
      ) => ({
        versions,
        digests: [],
        createdAt: [],
      });
      const key = (txnId: string) => ({ ...outboxKeyOf(landed), txnId });
      // the file exists once something was queued
      await outbox.prepare({
        commit: landed,
        unitId: "u",
        base: { seq: 0, txnId: undefined },
      });
      await outbox.recordLandedOffline(
        key("a"),
        1_000,
        10_000,
        carry([{ name: "out", from: 3, to: 5 }, {
          name: "out",
          from: 4,
          to: 4,
        }]),
      );
      await outbox.recordLandedOffline(
        key("b"),
        1_001,
        10_000,
        carry([{ name: "out", from: 3, to: 5 }, {
          name: "log",
          from: 2,
          to: 6,
        }]),
      );
      await outbox.recordLandedOffline(key("c"), 1_002, 10_000);
      const partition = landed.partition.toString();
      assertEquals(
        (await outbox.renumberedAway("")).map((one) =>
          `${one.partition === partition} ${one.name} ${one.from}`
        ).sort(),
        ["true log 2", "true out 3"],
      );
      assertEquals(await outbox.renumberedAway("elsewhere"), []);
    } finally {
      await outbox.close();
    }
  });
});

const CREATED = "46407732-d828-4573-a35b-d95c86faa7ef";

async function createOf(
  id: string,
  name = "shared",
  seq = 1,
): Promise<Commit> {
  const partition = partitionOf({ kind: "definition", id });
  return Commit.create({
    seq,
    partition,
    namespace: "",
    txnId: crypto.randomUUID(),
    writer: { host: "h", pid: 1, instance: "i" },
    fence: 1,
    at: "2026-01-01T00:00:00.000Z",
    ops: [
      await putOp({
        intent: {
          kind: "auto-definition.save",
          autoDefinition: { id },
        },
        key: RecordKey.create(`auto-definitions/command/shell/${name}.yaml`),
        inline: btoa(`id: ${id}\nname: ${name}\n`),
      }),
    ],
  });
}

async function prepared(outbox: SqliteCommitOutbox, commit: Commit) {
  await outbox.prepare({
    commit,
    unitId: "u",
    base: { seq: commit.seq - 1, txnId: undefined },
    queuedOffline: true,
  });
  return outboxKeyOf(commit);
}

const TAKEN = { reason: "another definition has the name", code: "name-taken" };

Deno.test("SqliteCommitOutbox.refusedCreates: a create refused for its name or discarded by an admin is refused, another final refusal stops it, and one that may still land is neither (swamp-club#6615)", async () => {
  const cases: [string | undefined, string, string | undefined][] = [
    ["name-taken", "taken", "refused"],
    ["key-owned-elsewhere", "taken", "refused"],
    [undefined, DISCARDED_AT_SERVE_REASON, "refused"],
    [undefined, "Not authorized to run it", "stopped"],
    ["unreadable-definition", "you may not read it", "stopped"],
    ["grant-missing", "no grant", undefined],
    ["seq-gap", "the head moved", undefined],
  ];
  for (const [code, reason, kind] of cases) {
    await withTempDir(async (dir) => {
      const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
      const key = await prepared(outbox, await createOf(CREATED));
      assertEquals(await outbox.refusedCreates(""), []);
      await outbox.markState([key], "rejected", reason, code);
      const expected = kind === undefined ? [] : [{
        namespace: "",
        id: CREATED,
        kind,
        type: "command/shell",
        name: "shared",
        reason,
      }];
      assertEquals(await outbox.refusedCreates(""), expected as never, code);
      assertEquals(await outbox.refusedCreates("other"), []);
      // the record outlives the entry
      await outbox.discard([key]);
      assertEquals(await outbox.refusedCreates(""), expected as never, code);
      await outbox.close();
    });
  }
});

Deno.test("SqliteCommitOutbox.discard: remembers a create only when told why it was refused, and only the create of a definition (swamp-club#6615)", async () => {
  await withTempDir(async (dir) => {
    const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
    await outbox.discard([await prepared(outbox, await createOf(CREATED))]);
    assertEquals(await outbox.refusedCreates(""), []);
    const change = await prepared(outbox, await createOf(CREATED, "shared", 2));
    const data = await prepared(
      outbox,
      modelCommit(1, [await savePut("a", 1)], { fence: 1 }),
    );
    await outbox.discard([change, data], TAKEN);
    assertEquals(await outbox.refusedCreates(""), []);
    await outbox.discard(
      [await prepared(outbox, await createOf(CREATED))],
      TAKEN,
    );
    assertEquals((await outbox.refusedCreates("")).map(({ id }) => id), [
      CREATED,
    ]);
    await outbox.close();
  });
});

Deno.test("SqliteCommitOutbox.refusedCreates: an entry an older swamp refused, damaged or not, counts without a record (swamp-club#6615)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const other = "5ba68ae4-0a0e-4263-843f-cf2ef42c21e6";
    const keys = [
      await prepared(outbox, await createOf(CREATED)),
      await prepared(outbox, await createOf(other)),
    ];
    await outbox.markState(keys, "rejected", TAKEN.reason, TAKEN.code);
    await outbox.close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE outbox_refused_creates");
    db.prepare("UPDATE outbox_entries SET body = '{' WHERE txn_id = ?")
      .run(keys[1].txnId);
    db.close();
    const reopened = new SqliteCommitOutbox(path);
    const facts = { namespace: "", kind: "refused", reason: TAKEN.reason };
    assertEquals(await reopened.refusedCreates(""), [
      { ...facts, id: CREATED, type: "command/shell", name: "shared" },
      { ...facts, id: other },
    ] as never);
    await reopened.close();
  });
});

Deno.test("SqliteCommitOutbox.forgetRefusedCreates: a definition the log has had is never refused again, whatever its kept entry says (swamp-club#6615)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "outbox.db");
    const outbox = new SqliteCommitOutbox(path);
    const key = await prepared(outbox, await createOf(CREATED));
    await outbox.markState([key], "rejected", TAKEN.reason, TAKEN.code);
    await outbox.forgetRefusedCreates("", [CREATED]);
    assertEquals(await outbox.refusedCreates(""), []);
    await outbox.markState([key], "rejected", TAKEN.reason, TAKEN.code);
    await outbox.close();
    const reopened = new SqliteCommitOutbox(path);
    assertEquals(await reopened.refusedCreates(""), []);
    await reopened.close();
  });
});

Deno.test("SqliteCommitOutbox.refusedCreates: a refusal outranks a stop of the same definition, in either order (swamp-club#6615)", async () => {
  for (const order of [["name-taken", undefined], [undefined, "name-taken"]]) {
    await withTempDir(async (dir) => {
      const outbox = new SqliteCommitOutbox(join(dir, "outbox.db"));
      for (const code of order) {
        const key = await prepared(outbox, await createOf(CREATED));
        await outbox.markState([key], "rejected", "why", code);
      }
      assertEquals(
        (await outbox.refusedCreates("")).map(({ kind }) => kind),
        ["refused"],
      );
      await outbox.close();
    });
  }
});
