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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import fc from "fast-check";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import type { ObservedBaseEntry } from "../../domain/datastore_v3/observed_base.ts";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import {
  deleteVersion,
  modelCommit,
  modelPartition,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  buildBaseFilesOwnerIndexOffThread,
  ensureV3BaseFilesOwnerIndex,
  FAILED_BUILD_BACKOFF_MS,
  failedBuildMarkerPath,
} from "./base_files_owner_index.ts";
import {
  ObservedBaseStaging,
  type PartitionBaseInstall,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";
import { CommitsDbGate } from "./commits_db_gate.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-owner-index-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/** serve's store and copies holding a model's saves and a lease-only partition */
async function seeded(
  dir: string,
  copies: number,
): Promise<{ serve: SqliteCommitStore; copies: SqliteCommitStore[] }> {
  const serve = SqliteCommitStore.open(join(dir, "serve.db"));
  const opened = Array.from(
    { length: copies },
    (_, i) =>
      SqliteCommitStore.open(join(dir, `copy-${i}.db`), { follower: true }),
  );
  const all = async (commit: Commit) => {
    await serve.append(commit);
    for (const copy of opened) await copy.append(commit);
  };
  for (let v = 1; v <= 6; v++) {
    await all(
      modelCommit(v, [await savePut(`a${v}`, v), versionOp(`a${v}`, v)], {
        fence: 1,
        txnId: `save-${v}`,
      }),
    );
  }
  const lease = partitionOf({
    kind: "config",
    definitionKind: "model",
    name: "z",
  });
  await all(
    modelCommit(1, [leaseOp({ holder: "serve", fence: 1 })], {
      partition: lease,
      fence: 1,
      txnId: "lease-1",
    }),
  );
  await serve.compactHistory(serve.highWaterMark().cursor);
  return { serve, copies: opened };
}

async function wholeInstallOf(
  serve: SqliteCommitStore,
  partition: string,
): Promise<PartitionBaseInstall> {
  const read = await serve.readBaseOfPartition("", partition, undefined, 1e5);
  if (typeof read === "string") throw new Error(`base read ${read}`);
  return {
    namespace: "",
    partition,
    seq: read.seq,
    entries: read.entries as ObservedBaseEntry[],
    removed: read.removed,
    mode: "whole",
    readModelCursor: Number.MAX_SAFE_INTEGER,
  };
}

/** every statement the store runs during `fn`, by its SQL */
async function statementsDuring(fn: () => Promise<void>): Promise<string[]> {
  const seen = new Set<string>();
  const methods = ["run", "get", "all", "iterate"] as const;
  const proto = StatementSync.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originals = methods.map((name) => proto[name]);
  methods.forEach((name, i) => {
    proto[name] = function (this: StatementSync, ...args: unknown[]) {
      seen.add(this.sourceSQL);
      return originals[i].apply(this, args);
    };
  });
  try {
    await fn();
  } finally {
    methods.forEach((name, i) => {
      proto[name] = originals[i];
    });
  }
  return [...seen];
}

function planOf(path: string, sql: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const slots = new Set(sql.match(/\?\d+/g) ?? []).size +
      (sql.match(/\?(?!\d)/g)?.length ?? 0);
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
      ...Array(slots).fill(null),
    ) as { detail: string }[]).map((row) => row.detail).join(" | ");
  } finally {
    db.close();
  }
}

const byOwner = (sql: string) =>
  /base_files/.test(sql) && /owner = \?/.test(sql);

Deno.test("SqliteCommitStore: every query of a partition's file rows by owner, on serve and on a copy, uses the owner index (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const { serve, copies: [copy, swapping] } = await seeded(dir, 2);
    try {
      await serve.ensureBaseFilesOwnerIndex();
      await copy.ensureBaseFilesOwnerIndex();
      await swapping.ensureBaseFilesOwnerIndex();
      const partitions = (await serve.readBaseIndex("")).map((e) =>
        e.partition
      );
      const served = await statementsDuring(async () => {
        for (const partition of partitions) {
          await serve.readBaseOfPartition("", partition, undefined, 1e5);
          await serve.readBaseOfPartition("", partition, 0, 1e5);
          await serve.readBaseOfPartitionPage("", partition, undefined, 1);
          const first = await serve.readBaseOfPartitionPage(
            "",
            partition,
            undefined,
            1,
          );
          if (first.next !== undefined) {
            await serve.readBaseOfPartitionPage("", partition, first.next, 1);
          }
        }
      });
      const installed = await statementsDuring(async () => {
        for (const partition of partitions) {
          await copy.installPartitionBase(
            await wholeInstallOf(serve, partition),
          );
        }
      });
      const swapped = await statementsDuring(async () => {
        const partition = partitions[0];
        let after: string | undefined;
        do {
          const page = await serve.readBaseOfPartitionPage(
            "",
            partition,
            after,
            3,
          );
          await swapping.stagePartitionPage({
            namespace: "",
            partition,
            seq: page.seq,
            entries: page.entries as ObservedBaseEntry[],
            next: page.next,
          });
          after = page.next;
        } while (after !== undefined);
        const outcome = await swapping.installStagedPartition(
          Number.MAX_SAFE_INTEGER,
        );
        assertEquals(outcome.kind, "installed");
      });
      const checks: [string, string[]][] = [
        [join(dir, "serve.db"), served.filter(byOwner)],
        [join(dir, "copy-0.db"), installed.filter(byOwner)],
        [join(dir, "copy-1.db"), swapped.filter(byOwner)],
      ];
      assert(checks.every(([, sql]) => sql.length > 0), JSON.stringify(checks));
      for (const [path, statements] of checks) {
        for (const sql of statements) {
          const plan = planOf(path, sql);
          assert(
            plan.includes("USING INDEX base_files_by_owner"),
            `${sql}\n=> ${plan}`,
          );
        }
      }
      const point = [...installed, ...swapped].filter((sql) =>
        sql.includes("SELECT MIN(c.cursor)")
      );
      assert(point.length > 0);
      for (const sql of point) {
        const plan = planOf(join(dir, "copy-0.db"), sql);
        assert(plan.includes("rowid>?"), `${sql}\n=> ${plan}`);
      }
    } finally {
      await serve.close();
      await copy.close();
      await swapping.close();
    }
  });
});

Deno.test("SqliteCommitStore: forgetting deleted files' rows seeks their index by owner and seq, on serve and on a copy (swamp-club#6427)", async () => {
  await withDir(async (dir) => {
    const { serve, copies: [copy] } = await seeded(dir, 1);
    try {
      await serve.ensureBaseFilesRemovedIndex();
      await copy.ensureBaseFilesRemovedIndex();
      const partition = modelPartition().toString();
      await copy.installPartitionBase(await wholeInstallOf(serve, partition));
      const gone = modelCommit(
        7,
        [deleteVersion("a1", 1)],
        { fence: 1, txnId: "delete-1" },
      );
      await serve.append(gone);
      await copy.append(gone);
      await serve.compactHistory(serve.highWaterMark().cursor);
      const read = await serve.readBaseOfPartition("", partition, 6, 1e5);
      if (typeof read === "string") throw new Error(`base read ${read}`);
      const installed = await statementsDuring(async () => {
        const outcome = await copy.installPartitionBase({
          namespace: "",
          partition,
          seq: read.seq,
          entries: read.entries as ObservedBaseEntry[],
          removed: read.removed,
          mode: "difference",
          horizon: read.horizon,
          readModelCursor: Number.MAX_SAFE_INTEGER,
        });
        assertEquals(outcome.kind, "installed");
      });
      await serve.append(
        modelCommit(8, [await savePut("a8", 8), versionOp("a8", 8)], {
          fence: 1,
          txnId: "save-8",
        }),
      );
      const folded = await statementsDuring(async () => {
        await serve.compactHistory(serve.highWaterMark().cursor, {
          pruneRemovedBefore: new Date(8_000_000_000_000),
        });
      });
      const expiring = (sql: string) =>
        sql.includes("AS f INDEXED BY base_files_removed");
      assertEquals(folded.filter(expiring).length, 1);
      assertEquals(
        folded.filter((sql) => sql.includes("(owner, namespace) > (?, ?)")).map(
          (sql) => planOf(join(dir, "serve.db"), sql),
        ),
        ["SEARCH base_files USING COVERING INDEX base_files_removed ((owner,namespace)>(?,?))"],
      );
      assertEquals(installed.filter(expiring).length, 2);
      for (
        const [path, statements] of [
          [join(dir, "serve.db"), folded],
          [join(dir, "copy-0.db"), installed],
        ] as const
      ) {
        for (const sql of statements.filter(expiring)) {
          const plan = planOf(path, sql);
          assert(
            /SEARCH f USING (COVERING )?INDEX base_files_removed \(owner=\? AND namespace=\? AND <expr>[<=]/
              .test(plan),
            `${sql}\n=> ${plan}`,
          );
        }
      }
    } finally {
      await serve.close();
      await copy.close();
    }
  });
});

function copyState(path: string): unknown {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const all = (sql: string) => db.prepare(sql).all();
    return {
      records: all(
        "SELECT partition, record_key, sha256 FROM base_records ORDER BY partition, record_key",
      ),
      files: all(
        "SELECT record_key, owner, present FROM base_files ORDER BY record_key",
      ),
      seqs: all(
        "SELECT partition, seq FROM compacted_partitions ORDER BY partition",
      ),
      commits: all("SELECT partition, seq FROM commits ORDER BY cursor"),
      point: all("SELECT point FROM compaction"),
    };
  } finally {
    db.close();
  }
}

Deno.test("SqliteCommitStore: reads, pages and installs answer the same with the owner index as without it (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const { serve, copies: [plain, indexed] } = await seeded(dir, 2);
    try {
      const partitions = (await serve.readBaseIndex("")).map((e) =>
        e.partition
      );
      const reads = async () => {
        const out = [];
        for (const partition of partitions) {
          out.push(
            await serve.readBaseOfPartition("", partition, undefined, 1e5),
            await serve.readBaseOfPartition("", partition, 2, 1e5),
            await serve.readBaseOfPartition("", partition, undefined, 1),
            await serve.readBaseOfPartitionPage("", partition, undefined, 2),
          );
        }
        return out;
      };
      const before = await reads();
      assertEquals(await serve.ensureBaseFilesOwnerIndex(), true);
      assertEquals(await reads(), before);
      await indexed.ensureBaseFilesOwnerIndex();
      for (const partition of partitions) {
        const install = await wholeInstallOf(serve, partition);
        assertEquals(
          await indexed.installPartitionBase(install),
          await plain.installPartitionBase(install),
        );
      }
      assertEquals(
        copyState(join(dir, "copy-1.db")),
        copyState(join(dir, "copy-0.db")),
      );
    } finally {
      await serve.close();
      await plain.close();
      await indexed.close();
    }
  });
});

Deno.test("SqliteCommitStore.ensureBaseFilesOwnerIndex: builds once, on the store's connection or in a Worker, and reports whether it built (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const { serve, copies: [copy] } = await seeded(dir, 1);
    try {
      assertEquals(serve.hasBaseFilesOwnerIndex(), false);
      assertEquals(await serve.ensureBaseFilesOwnerIndex(), true);
      assertEquals(await serve.ensureBaseFilesOwnerIndex(), false);
      assertEquals(copy.hasBaseFilesOwnerIndex(), false);
      assertEquals(
        await copy.ensureBaseFilesOwnerIndex(buildBaseFilesOwnerIndexOffThread),
        true,
      );
      assertEquals(copy.hasBaseFilesOwnerIndex(), true);
      assertEquals(
        await copy.ensureBaseFilesOwnerIndex(buildBaseFilesOwnerIndexOffThread),
        false,
      );
    } finally {
      await serve.close();
      await copy.close();
    }
  });
});

Deno.test("ensureV3BaseFilesOwnerIndex: a build that fails is left for an hour, never failing its caller nor retried by every command (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const { serve } = await seeded(dir, 0);
    try {
      assertEquals(
        await ensureV3BaseFilesOwnerIndex(serve, join(dir, "serve.db"), {
          build: () => Promise.reject(new Error("disk full")),
        }),
        false,
      );
      assertEquals(serve.hasBaseFilesOwnerIndex(), false);
      await serve.append(
        modelCommit(7, [await savePut("a7", 7), versionOp("a7", 7)], {
          fence: 1,
          txnId: "save-7",
        }),
      );
      const marker = failedBuildMarkerPath(join(dir, "serve.db"));
      assert(await Deno.stat(marker).then(() => true, () => false));
      // within the backoff nothing is tried; past it the build runs and forgets the failure
      assertEquals(
        await ensureV3BaseFilesOwnerIndex(serve, join(dir, "serve.db")),
        false,
      );
      assertEquals(serve.hasBaseFilesOwnerIndex(), false);
      assertEquals(
        await ensureV3BaseFilesOwnerIndex(serve, join(dir, "serve.db"), {
          now: () => Date.now() + FAILED_BUILD_BACKOFF_MS + 1,
        }),
        true,
      );
      assertEquals(
        await Deno.stat(marker).then(() => true, () => false),
        false,
      );
    } finally {
      await serve.close();
    }
  });
});

function pointOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT point FROM compaction WHERE id = 1").get() as {
      point: number;
    }).point;
  } finally {
    db.close();
  }
}

/** the lowest unfolded commit by the unbounded search, null when every commit is folded */
function lowestUnfoldedOf(path: string): number | null {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(
      "SELECT MIN(c.cursor) AS cursor FROM commits AS c WHERE NOT EXISTS (SELECT 1 FROM compacted_partitions AS p " +
        "WHERE p.namespace = c.namespace AND p.partition = c.partition AND p.seq >= c.seq)",
    ).get() as { cursor: number | null }).cursor;
  } finally {
    db.close();
  }
}

Deno.test("SqliteCommitStore: an install moves the compaction point to just below the lowest unfolded commit an unbounded search finds, from a point of 0 and with every commit folded (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 2 }), {
          minLength: 1,
          maxLength: 14,
        }),
        fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 6 }),
        fc.boolean(),
        async (saves, order, foldAll) => {
          run++;
          const serve = SqliteCommitStore.open(join(dir, `s${run}.db`));
          const copyPath = join(dir, `c${run}.db`);
          const copy = SqliteCommitStore.open(copyPath, { follower: true });
          try {
            const partitions = [0, 1, 2].map((i) =>
              partitionOf({
                kind: "config",
                definitionKind: "model",
                name: `p${i}`,
              })
            );
            const seqs = [0, 0, 0];
            for (const p of saves) {
              seqs[p]++;
              const commit = modelCommit(
                seqs[p],
                [leaseOp({ holder: "serve", fence: seqs[p] })],
                {
                  partition: partitions[p],
                  fence: seqs[p],
                  txnId: `p${p}-${seqs[p]}`,
                },
              );
              await serve.append(commit);
              await copy.append(commit);
            }
            const head = serve.highWaterMark().cursor;
            await serve.compactHistory(
              foldAll ? head : Math.max(1, Math.floor(head / 2)),
            );
            const compacted = new Set(
              (await serve.readBaseIndex("")).map((e) => e.partition),
            );
            for (const p of [...order, 0, 1, 2]) {
              const partition = partitions[p].toString();
              if (!compacted.has(partition)) continue;
              const before = pointOf(copyPath);
              await copy.installPartitionBase(
                await wholeInstallOf(serve, partition),
              );
              const point = pointOf(copyPath);
              const lowest = lowestUnfoldedOf(copyPath);
              assert(point >= before, `point ${point} fell below ${before}`);
              // as far as the unbounded search allows, and never past an unfolded commit
              if (lowest !== null) assertEquals(point, lowest - 1);
            }
          } finally {
            await serve.close();
            await copy.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

Deno.test("buildBaseFilesOwnerIndexOffThread: on a replicated store the build leaves its pages in the WAL, never checkpointing them itself (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "replicated.db");
    const store = SqliteCommitStore.open(path, { replicated: true });
    try {
      const db = new DatabaseSync(path);
      try {
        db.exec("PRAGMA wal_autocheckpoint=0");
        const insert = db.prepare(
          "INSERT INTO base_files (namespace, record_key, owner, mark, present) VALUES ('', ?, ?, 0, 1)",
        );
        db.exec("BEGIN");
        for (let i = 0; i < 60_000; i++) {
          insert.run(
            `data/${String(i).padStart(8, "0")}/raw`,
            `owner-${i % 500}`,
          );
        }
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      const before = (await Deno.stat(path)).size;
      assertEquals(
        await store.ensureBaseFilesOwnerIndex(
          buildBaseFilesOwnerIndexOffThread,
        ),
        true,
      );
      assertEquals((await Deno.stat(path)).size, before);
    } finally {
      await store.close();
    }
  });
});

Deno.test({
  name:
    "SqliteCommitStore.installObservedBase: a fresh copy's load renames in a file that has the owner index (swamp-club#5460)",
  // Windows installs by rows and never renames, and its locks cannot upgrade
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir) => {
      const copy = SqliteCommitStore.open(join(dir, "copy.db"), {
        follower: true,
      });
      try {
        const staging = ObservedBaseStaging.create(join(dir, "staging.db"), "");
        const put = await savePut("a", 1);
        const partition = modelPartition().toString();
        staging.add([
          { kind: "partition", namespace: "", partition, seq: 3, names: [] },
          {
            kind: "record",
            namespace: "",
            partition,
            key: put.key.toString(),
            record: { sha256: put.sha256, content: { inline: btoa("a@1") } },
          },
        ]);
        assertEquals(await copy.installObservedBase(staging, 1), "rename");
        assertEquals(copy.hasBaseFilesOwnerIndex(), true);
      } finally {
        await copy.close();
      }
    });
  },
});

Deno.test({
  name:
    "SqliteCommitStore.installFileFrom: a restored file without the owner index leaves it for the next build, which finds it missing (swamp-club#5460)",
  // Windows installs by rows and never renames, and its locks cannot upgrade
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir) => {
      const { serve } = await seeded(dir, 0);
      const restored = join(dir, "restored.db");
      try {
        await serve.ensureBaseFilesOwnerIndex();
        // a replica taken before any build: the same store, without the index
        const plain = SqliteCommitStore.open(join(dir, "plain.db"));
        await plain.close();
        await Deno.copyFile(join(dir, "plain.db"), restored);
        await serve.installFileFrom(restored);
        assertEquals(serve.hasBaseFilesOwnerIndex(), false);
        assertEquals(await serve.ensureBaseFilesOwnerIndex(), true);
      } finally {
        await serve.close();
      }
    });
  },
});

Deno.test({
  name:
    "buildBaseFilesOwnerIndexOffThread: holds the commits.db gate shared until the build ends, so no install swaps the file under it (swamp-club#5460)",
  // Windows installs by rows and never renames, and its locks cannot upgrade
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir) => {
      const path = join(dir, "gated.db");
      await SqliteCommitStore.open(path).close();
      const building = buildBaseFilesOwnerIndexOffThread(path);
      const other = CommitsDbGate.holdShared(path, false)!;
      try {
        assertEquals(other.tryExclusive(), false);
        await building;
        assertEquals(other.tryExclusive(), true);
      } finally {
        other.release();
      }
    });
  },
});

Deno.test("ensureV3BaseFilesOwnerIndex: a store closed under the build leaves no failure marker (swamp-club#5460)", async () => {
  await withDir(async (dir) => {
    const commitsDb = join(dir, "commits.db");
    const built = await ensureV3BaseFilesOwnerIndex({
      ensureBaseFilesOwnerIndex: () =>
        Promise.reject(new Error("Commit store is closed")),
      ensureBaseFilesRemovedIndex: () =>
        Promise.reject(new Error("Commit store is closed")),
      closed: true,
    }, commitsDb);
    assertEquals(built, false);
    assertEquals(
      await Deno.stat(failedBuildMarkerPath(commitsDb)).then(
        () => true,
        () => false,
      ),
      false,
    );
  });
});
