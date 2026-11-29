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
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import {
  MODEL_TYPE,
  modelCommit,
  modelPartition,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import { commitsDbGatePath } from "./commits_db_gate.ts";
import {
  COMMIT_STORE_SCHEMA_NEWER_CODE,
  COMMIT_STORE_SCHEMA_VERSION,
  CommitStoreReplacedError,
  FeedDivergedError,
  type InstallFileStep,
  SqliteCommitStore,
  type SqliteCommitStoreOptions,
  stopAutoCheckpointAt,
  storeConnectionsAt,
} from "./sqlite_commit_store.ts";

const onWindows = Deno.build.os === "windows";

async function withDir(
  fn: (dir: string) => void | Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-install-file-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function save(name: string, seq: number, txnId: string): Promise<Commit> {
  return modelCommit(seq, [await savePut(name, seq), versionOp(name, seq)], {
    fence: 1,
    txnId,
  });
}

function lease(seq: number, id: string): Commit {
  return modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
    partition: partitionOf({ kind: "model", type: MODEL_TYPE, id }),
    fence: 1,
    txnId: `lease-${seq}`,
  });
}

async function openWith(
  path: string,
  commits: readonly Commit[],
  options: SqliteCommitStoreOptions = {},
): Promise<SqliteCommitStore> {
  const store = SqliteCommitStore.open(path, options);
  for (const commit of commits) await store.append(commit);
  return store;
}

/** as a restore leaves it: written, closed, then read by a read-only compare */
async function restoredFile(
  path: string,
  commits: readonly Commit[],
): Promise<void> {
  await (await openWith(path, commits)).close();
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.prepare("SELECT COUNT(*) FROM commits").get();
  } finally {
    reader.close();
  }
}

async function newContent(): Promise<Commit[]> {
  return [await save("a", 1, "new-1"), await save("a", 2, "new-2")];
}

function txnIds(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT txn_id FROM commits ORDER BY cursor").all() as {
      txn_id: string;
    }[]).map((row) => row.txn_id);
  } finally {
    db.close();
  }
}

function integrity(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("PRAGMA integrity_check").get() as {
      integrity_check: string;
    }).integrity_check;
  } finally {
    db.close();
  }
}

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

function inode(path: string): number | null {
  return Deno.statSync(path).ino;
}

Deno.test("DatabaseSync: the last connection's close removes the WAL and shared memory, even with statements still prepared", async () => {
  await withDir((dir) => {
    const path = join(dir, "c.db");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.exec("CREATE TABLE t (x INTEGER)");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    for (let i = 0; i < 100; i++) insert.run(i);
    db.prepare("SELECT COUNT(*) FROM t").get();
    assert(exists(`${path}-wal`));
    db.close();
    assertEquals([exists(`${path}-wal`), exists(`${path}-shm`)], [
      false,
      false,
    ]);
  });
});

Deno.test("DatabaseSync: a read-only connection leaves the WAL and shared memory behind", async () => {
  await withDir((dir) => {
    const path = join(dir, "c.db");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x INTEGER)");
    db.close();
    const reader = new DatabaseSync(path, { readOnly: true });
    reader.prepare("SELECT COUNT(*) FROM t").get();
    reader.close();
    assertEquals([exists(`${path}-wal`), exists(`${path}-shm`)], [true, true]);
  });
});

Deno.test("DatabaseSync: a file opened read-write and checkpointed with TRUNCATE is left with no WAL", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "c.db");
    await restoredFile(path, await newContent());
    assert(exists(`${path}-wal`));
    const db = new DatabaseSync(path);
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    db.close();
    assertEquals([exists(`${path}-wal`), exists(`${path}-shm`)], [
      false,
      false,
    ]);
  });
});

Deno.test({
  name:
    "SqliteCommitStore.installFileFrom: renames the restored file into place under the one open connection (swamp-club#5196)",
  ignore: onWindows,
  async fn() {
    await withDir(async (dir) => {
      const target = join(dir, "commits.db");
      const temp = join(dir, "restored.db");
      const store = await openWith(target, [await save("a", 1, "old-1")]);
      try {
        await restoredFile(temp, await newContent());
        const restoredInode = inode(temp);
        const moved: boolean[] = [];
        store.onHeadMoved((replaced) => moved.push(replaced));
        assertEquals(await store.installFileFrom(temp), "rename");
        assertEquals(inode(target), restoredInode);
        assertEquals(exists(temp), false);
        assertEquals(moved, [true]);
        assertEquals(storeConnectionsAt(target).length, 1);
        assertEquals(
          (await store.changesSince(0, 10)).map((c) => c.commit.txnId),
          ["new-1", "new-2"],
        );
        await store.append(await save("a", 3, "after-3"));
        assertEquals(
          (await store.changesSince(0, 10)).map((c) => c.commit.txnId),
          ["new-1", "new-2", "after-3"],
        );
        assert(exists(commitsDbGatePath(target)));
      } finally {
        await store.close();
      }
      assertEquals(txnIds(target), ["new-1", "new-2", "after-3"]);
      assertEquals(integrity(target), "ok");
    });
  },
});

Deno.test("SqliteCommitStore.installFileFrom: beside another store on the file, copies the rows instead (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    const other = SqliteCommitStore.open(target);
    try {
      await restoredFile(temp, await newContent());
      const before = inode(target);
      assertEquals(await store.installFileFrom(temp), "rows");
      assertEquals(inode(target), before);
      assertEquals(
        (await other.changesSince(0, 10)).map((c) => c.commit.txnId),
        ["new-1", "new-2"],
      );
    } finally {
      await other.close();
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installFileFrom: while another thread holds the file's gate, copies the rows instead (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    const code = `
      self.onmessage = (event) => {
        const file = Deno.openSync(event.data, { read: true, write: true, create: true });
        file.lockSync(false);
        self.onmessage = () => {
          file.close();
          self.postMessage("released");
        };
        self.postMessage("held");
      };
    `;
    const url = URL.createObjectURL(
      new Blob([code], { type: "application/javascript" }),
    );
    const worker = new Worker(url, { type: "module" });
    const replies: string[] = [];
    const next = () =>
      new Promise<string>((resolve) => {
        worker.onmessage = (event) => {
          replies.push(event.data);
          resolve(event.data);
        };
      });
    try {
      const held = next();
      worker.postMessage(commitsDbGatePath(target));
      assertEquals(await held, "held");
      await restoredFile(temp, await newContent());
      const before = inode(target);
      assertEquals(await store.installFileFrom(temp), "rows");
      assertEquals(inode(target), before);
      assertEquals(
        (await store.changesSince(0, 10)).map((c) => c.commit.txnId),
        ["new-1", "new-2"],
      );
      const released = next();
      worker.postMessage("release");
      assertEquals(await released, "released");
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installFileFrom: a connection outside the gate keeps the WAL, so the old file is reopened and the rows copied (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    const outside = new DatabaseSync(target, { readOnly: true });
    try {
      outside.prepare("SELECT COUNT(*) FROM commits").get();
      await restoredFile(temp, await newContent());
      const before = inode(target);
      assertEquals(await store.installFileFrom(temp), "rows");
      assertEquals(inode(target), before);
      assertEquals(
        (outside.prepare("SELECT txn_id FROM commits ORDER BY cursor")
          .all() as { txn_id: string }[]).map((row) => row.txn_id),
        ["new-1", "new-2"],
      );
      await store.append(await save("a", 3, "after-3"));
      assertEquals(storeConnectionsAt(target).length, 1);
    } finally {
      outside.close();
      await store.close();
    }
    assertEquals(txnIds(target), ["new-1", "new-2", "after-3"]);
  });
});

Deno.test("SqliteCommitStore.installFileFrom: a restored file from a newer schema is refused and changes nothing (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    try {
      await restoredFile(temp, await newContent());
      const db = new DatabaseSync(temp);
      db.exec(`PRAGMA user_version=${COMMIT_STORE_SCHEMA_VERSION + 1}`);
      db.close();
      const error = await assertRejects(() => store.installFileFrom(temp));
      assertEquals(
        (error as { code?: string }).code,
        COMMIT_STORE_SCHEMA_NEWER_CODE,
      );
      assertEquals(store.closed, false);
      assertEquals(
        (await store.changesSince(0, 10)).map((c) => c.commit.txnId),
        ["old-1"],
      );
    } finally {
      await store.close();
    }
  });
});

Deno.test({
  name:
    "SqliteCommitStore.installFileFrom: a failed rename reopens the old file and copies the rows (swamp-club#5196)",
  ignore: onWindows,
  async fn() {
    await withDir(async (dir) => {
      const target = join(dir, "commits.db");
      const temp = join(dir, "restored.db");
      const store = await openWith(target, [await save("a", 1, "old-1")], {
        installFault: (step) => {
          if (step === "rename") throw new Error("rename refused");
        },
      });
      try {
        await restoredFile(temp, await newContent());
        const before = inode(target);
        assertEquals(await store.installFileFrom(temp), "rows");
        assertEquals(inode(target), before);
        await store.append(await save("a", 3, "after-3"));
      } finally {
        await store.close();
      }
      assertEquals(txnIds(target), ["new-1", "new-2", "after-3"]);
    });
  },
});

Deno.test({
  name:
    "SqliteCommitStore.installFileFrom: the reopened connection keeps a replicated store's auto-checkpoint off (swamp-club#5196)",
  ignore: onWindows,
  async fn() {
    const autoCheckpoint = (path: string) =>
      (storeConnectionsAt(path)[0].prepare("PRAGMA wal_autocheckpoint")
        .get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
    await withDir(async (dir) => {
      for (const how of ["option", "sidecar"] as const) {
        const target = join(dir, `${how}.db`);
        const temp = join(dir, `${how}-restored.db`);
        const store = await openWith(
          target,
          [await save("a", 1, "old-1")],
          how === "option" ? { replicated: true } : {},
        );
        try {
          if (how === "sidecar") stopAutoCheckpointAt(target);
          await restoredFile(temp, await newContent());
          assertEquals(await store.installFileFrom(temp), "rename");
          assertEquals(autoCheckpoint(target), 0, how);
        } finally {
          await store.close();
        }
      }
    });
  },
});

Deno.test("SqliteCommitStore.installFileFrom: the authority cursor is the installed file's last cursor (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    await (await openWith(target, [await save("a", 1, "old-1")])).close();
    const store = SqliteCommitStore.open(target);
    try {
      assertEquals(store.authorityCursor(), 1);
      await restoredFile(temp, [
        ...await newContent(),
        await save("a", 3, "new-3"),
      ]);
      await store.installFileFrom(temp);
      assertEquals(store.lastCursor(), 3);
      assertEquals(store.authorityCursor(), 3);
    } finally {
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installFileFrom: runs in queue order, after the appends queued before it and before those queued after (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    try {
      await restoredFile(temp, await newContent());
      const before = await save("a", 2, "old-2");
      const after = await save("a", 3, "after-3");
      const queued = [
        store.append(before),
        store.installFileFrom(temp),
        store.append(after),
      ];
      const [first, , last] = await Promise.all(queued);
      assertEquals(
        [
          (first as { kind: string }).kind,
          (last as { kind: string }).kind,
        ],
        ["appended", "appended"],
      );
      assertEquals(
        (await store.changesSince(0, 10)).map((c) => c.commit.txnId),
        ["new-1", "new-2", "after-3"],
      );
    } finally {
      await store.close();
    }
  });
});

Deno.test("SqliteCommitStore.installFileFrom: a base index cached or being built for the old file is never answered for the new one (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    for (const how of ["rename", "rows"] as const) {
      const target = join(dir, `${how}.db`);
      const temp = join(dir, `${how}-restored.db`);
      const store = await openWith(target, [
        await save("a", 1, "old-1"),
        lease(1, "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b"),
      ]);
      const other = how === "rows" ? SqliteCommitStore.open(target) : undefined;
      try {
        await store.compactHistory(2);
        await store.readBaseIndex("");
        const restored = await openWith(temp, [
          modelCommit(1, [
            await savePut("a", 1),
            versionOp("a", 1),
            await savePut("b", 1),
            versionOp("b", 1),
          ], { fence: 1, txnId: "new-1" }),
          lease(1, "2f3e4d5c-6b7a-4989-8b7c-6d5e4f3a2b1c"),
        ]);
        await restored.compactHistory(2);
        await restored.close();
        const building = store.readBaseIndex("", { partitions: 1, files: 1 });
        const method = await store.installFileFrom(temp);
        assertEquals(method, onWindows ? "rows" : how);
        await building;
        const fresh = SqliteCommitStore.open(target);
        try {
          const expected = await fresh.readBaseIndex("");
          assertEquals(await store.readBaseIndex(""), expected, how);
        } finally {
          await fresh.close();
        }
      } finally {
        await other?.close();
        await store.close();
      }
    }
  });
});

async function commitsOf(prefix: string, count: number): Promise<Commit[]> {
  const commits: Commit[] = [];
  for (let seq = 1; seq <= count; seq++) {
    commits.push(await save("a", seq, `${prefix}-${seq}`));
  }
  return commits;
}

const PAGED_READERS = {
  changes: async (store: SqliteCommitStore) =>
    (await store.changesSince(0, 500)).map((change) => change.commit),
  names: async (store: SqliteCommitStore) =>
    (await store.readPartitionOfNames(
      "",
      modelPartition(),
      1,
      500,
      new Set(["a"]),
    )).changes.map((change) => change.commit),
};

/** the old file stays open beside the store for "rows", so the install copies */
async function withPagedReadInstall(
  fn: (
    store: SqliteCommitStore,
    temp: string,
    label: string,
    read: (store: SqliteCommitStore) => Promise<Commit[]>,
  ) => Promise<void>,
): Promise<void> {
  const old = await commitsOf("old", 120);
  await withDir(async (dir) => {
    for (const how of ["rename", "rows"] as const) {
      for (const [reader, read] of Object.entries(PAGED_READERS)) {
        const target = join(dir, `${how}-${reader}.db`);
        const store = await openWith(target, old);
        const other = how === "rows"
          ? SqliteCommitStore.open(target)
          : undefined;
        try {
          await fn(
            store,
            join(dir, `${how}-${reader}-restored.db`),
            `${how} ${reader}`,
            read,
          );
        } finally {
          await other?.close();
          await store.close();
        }
      }
    }
  });
}

Deno.test("SqliteCommitStore.changesSince and readPartitionOfNames: a read that straddles an install restarts on the new file and answers its commits alone (swamp-club#5196)", async () => {
  const fresh = await commitsOf("new", 130);
  await withPagedReadInstall(async (store, temp, label, read) => {
    await restoredFile(temp, fresh);
    const reading = read(store);
    const installed = store.installFileFrom(temp);
    const commits = await reading;
    await installed;
    assertEquals(
      commits.map((commit) => commit.txnId),
      fresh.map((commit) => commit.txnId),
      label,
    );
  });
});

Deno.test("SqliteCommitStore.changesSince and readPartitionOfNames: a read that straddles an install of a file compacted past where it started is refused as compacted (swamp-club#5196)", async () => {
  const fresh = await commitsOf("new", 130);
  await withPagedReadInstall(async (store, temp, label, read) => {
    const restored = await openWith(temp, fresh);
    await restored.compactHistory(60);
    await restored.close();
    const reading = read(store);
    const installed = store.installFileFrom(temp);
    await assertRejects(() => reading, CommitsCompactedError, undefined, label);
    await installed;
  });
});

Deno.test("SqliteCommitStore.changesSince and readPartitionOfNames: a read whose file is replaced on every attempt gives up after three, retryably (swamp-club#5196)", async () => {
  const old = await commitsOf("old", 120);
  await withDir(async (dir) => {
    for (const [reader, read] of Object.entries(PAGED_READERS)) {
      const target = join(dir, `${reader}.db`);
      const temp = join(dir, `${reader}-restored.db`);
      await restoredFile(temp, await commitsOf("new", 120));
      let installs = 0;
      const store: SqliteCommitStore = await openWith(target, old, {
        betweenReadPages: async () => {
          installs++;
          await store.installFileFrom(temp);
        },
      });
      // a second connection keeps the temp in place: each install copies it
      const other = SqliteCommitStore.open(target);
      try {
        const error = await assertRejects(
          () => read(store),
          CommitStoreReplacedError,
        );
        assertEquals(error.retryable, true, reader);
        assertEquals(installs, 3, reader);
      } finally {
        await other.close();
        await store.close();
      }
    }
  });
});

const STEPS: readonly InstallFileStep[] = [
  "prepare",
  "close",
  "rename",
  "sync",
  "reopen",
];

Deno.test({
  name:
    "SqliteCommitStore.installFileFrom: a fault at any step leaves the old file or the new one whole, and a store that closed on it closes again quietly (swamp-club#5196)",
  ignore: onWindows,
  async fn() {
    await withDir(async (dir) => {
      for (const step of STEPS) {
        const target = join(dir, `${step}.db`);
        const temp = join(dir, `${step}-restored.db`);
        const store = await openWith(target, [await save("a", 1, "old-1")], {
          installFault: (at) => {
            if (at === step) throw new Error(`fault at ${at}`);
          },
        });
        await restoredFile(temp, await newContent());
        let outcome: string;
        try {
          outcome = await store.installFileFrom(temp);
        } catch (error) {
          outcome = (error as Error).message;
        }
        const closedByFault = store.closed;
        await store.close();
        assertEquals(storeConnectionsAt(target).length, 0, step);
        assertEquals(integrity(target), "ok", step);
        const content = txnIds(target);
        const expected = {
          prepare: ["fault at prepare", false, ["old-1"]],
          close: ["fault at close", true, ["old-1"]],
          rename: ["rows", false, ["new-1", "new-2"]],
          sync: ["fault at sync", true, ["new-1", "new-2"]],
          reopen: ["fault at reopen", true, ["new-1", "new-2"]],
        }[step];
        assertEquals([outcome, closedByFault, content], expected, step);
        const reopened = SqliteCommitStore.open(target);
        try {
          await reopened.append(await save("a", content.length + 1, "next"));
        } finally {
          await reopened.close();
        }
      }
    });
  },
});

Deno.test("SqliteCommitStore.installFileFrom: a frame fed under the old fence after an install under a new lease is refused (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    for (const how of ["rename", "rows"] as const) {
      const leader = await openWith(join(dir, `${how}-leader.db`), [
        await save("a", 1, "lead-1"),
        await save("a", 2, "lead-2"),
      ]);
      const target = join(dir, `${how}.db`);
      const temp = join(dir, `${how}-restored.db`);
      const follower = SqliteCommitStore.open(target);
      const other = how === "rows" ? SqliteCommitStore.open(target) : undefined;
      try {
        const [first, second] = await leader.changesSince(0, 10);
        await follower.appendFromLeader(first);
        const restored = SqliteCommitStore.open(temp);
        await restored.appendFromLeader(first);
        await restored.close();
        assertEquals(
          await follower.installFileFrom(temp, { writerFence: 2 }),
          onWindows ? "rows" : how,
        );
        assertEquals(follower.writerFence(), 2);
        await assertRejects(
          () => follower.appendFromLeader(second),
          FeedDivergedError,
          "fence",
        );
        assertEquals(follower.highWaterMark().cursor, first.cursor);
      } finally {
        await other?.close();
        await follower.close();
        await leader.close();
      }
    }
  });
});

Deno.test("SqliteCommitStore.replaceContentFrom: writes the new writer fence in the copy's transaction, never lowering a higher one (swamp-club#5196)", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "commits.db");
    const temp = join(dir, "restored.db");
    const store = await openWith(target, [await save("a", 1, "old-1")]);
    try {
      const restored = await openWith(temp, await newContent());
      await restored.raiseWriterFence(5);
      await restored.close();
      await store.replaceContentFrom(temp, { writerFence: 3 });
      assertEquals(store.writerFence(), 5);
      await store.replaceContentFrom(temp, { writerFence: 7 });
      assertEquals(store.writerFence(), 7);
    } finally {
      await store.close();
    }
  });
});
