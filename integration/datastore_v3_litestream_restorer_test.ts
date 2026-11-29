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
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type { LineageHead } from "../src/domain/datastore_v3/published_lineage.ts";
import {
  modelCommit,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import {
  installByRename,
  restoreAndCheck,
  restoreV3Copy,
  V3RestoredDatabaseCorruptError,
  V3RestoreError,
} from "../src/infrastructure/datastore_v3/litestream/litestream_restorer.ts";
import {
  findSpan,
  type ReadableSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";

const ignore = Deno.build.os === "windows";

type Mode =
  | "exact"
  | "fallback"
  | "fail"
  | "slow"
  | "vanish-once"
  | "vanish-always"
  | "fallback-vanish-once";

/** the stderr Litestream prints once its own replans for a listed backup file that is gone are spent */
const VANISHED =
  "Error: restore plan retries exhausted for txid 0000000000000004: decode database: decode header: decode header for input 885: reopen ltx file at offset 0: file does not exist";

async function fakeBinary(dir: string, source: string, mode: Mode) {
  const script = join(dir, "litestream");
  await Deno.writeTextFile(
    script,
    `#!/bin/sh
out=""; txid=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -txid) txid="$2"; shift ;;
  esac
  shift
done
echo "$txid" >> "${join(dir, "calls")}"
n=$(wc -l < "${join(dir, "calls")}" | tr -d ' ')
case "${mode}" in
  fail) echo "Error: replica unreachable" >&2; exit 1 ;;
  vanish-once) if [ "$n" = 1 ]; then echo "${VANISHED}" >&2; exit 1; fi ;;
  vanish-always) echo "${VANISHED}" >&2; exit 1 ;;
  fallback-vanish-once)
    if [ -n "$txid" ]; then echo "Error: no matching backup files available" >&2; exit 1; fi
    if [ "$n" = 2 ]; then echo "${VANISHED}" >&2; exit 1; fi ;;
  slow) exec sleep 30 ;;
  fallback) if [ -n "$txid" ]; then echo "Error: no matching backup files available" >&2; exit 1; fi ;;
esac
cp "${source}" "$out"
`,
  );
  await Deno.chmod(script, 0o755);
  return script;
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function storeWith(path: string, count: number): Promise<void> {
  const store = SqliteCommitStore.open(path);
  try {
    for (let seq = 1; seq <= count; seq++) {
      await store.append(
        modelCommit(seq, [await savePut("a", seq), versionOp("a", seq)], {
          fence: 1,
        }),
      );
    }
  } finally {
    await store.close();
  }
}

function count(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM commits").get() as {
      n: number;
    }).n;
  } finally {
    db.close();
  }
}

function headAt(cursor: number, txnId = `txn-${cursor}`): LineageHead {
  return {
    fence: 3,
    txid: "0000000000000004",
    writerFence: 3,
    mark: cursor === 0 ? { cursor } : {
      cursor,
      commit: { namespace: "", partition: "", seq: cursor, txnId },
    },
    publishedAt: "2026-10-14T00:00:00.000Z",
  };
}

function partitionOf(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT partition FROM commits LIMIT 1").get() as {
      partition: string;
    }).partition;
  } finally {
    db.close();
  }
}

async function restore(
  dir: string,
  mode: Mode,
  head: (partition: string) => LineageHead,
  options: { readonly deadlineMs?: number } = {},
) {
  const source = join(dir, "source.db");
  const target = join(dir, "copy", "commits.db");
  await Deno.mkdir(join(dir, "copy"), { recursive: true });
  await Deno.mkdir(join(dir, "priv"), { recursive: true });
  const binary = await fakeBinary(dir, source, mode);
  const partition = partitionOf(source);
  const lineageHead = head(partition);
  return await restoreV3Copy({
    binary,
    replica: { type: "file", path: join(dir, "replica") },
    head: lineageHead,
    target,
    configDir: join(dir, "priv"),
    install: installByRename(target),
    deadlineMs: options.deadlineMs ?? 30_000,
  });
}

function withPartition(
  cursor: number,
  txnId?: string,
): (partition: string) => LineageHead {
  return (partition) => {
    const head = headAt(cursor, txnId);
    return head.mark.commit === undefined ? head : {
      ...head,
      mark: { ...head.mark, commit: { ...head.mark.commit, partition } },
    };
  };
}

async function leftovers(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(join(dir, "copy"))) {
    if (entry.name.includes(".restore-")) names.push(entry.name);
  }
  return names;
}

Deno.test({
  name:
    "restoreV3Copy: restores the head's TXID and drops commits past the mark",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 5);
      const result = await restore(dir, "exact", withPartition(3));
      assertEquals(result, { exactTxid: true, truncated: 2 });
      assertEquals(count(join(dir, "copy", "commits.db")), 3);
      assertEquals(
        (await Deno.readTextFile(join(dir, "calls"))).trim(),
        "0000000000000004",
      );
      assertEquals(await leftovers(dir), []);
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: a TXID compaction merged away falls back to the latest state, truncated to the mark",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 6);
      const result = await restore(dir, "fallback", withPartition(4));
      assertEquals(result, { exactTxid: false, truncated: 2 });
      assertEquals(count(join(dir, "copy", "commits.db")), 4);
      assertEquals(
        (await Deno.readTextFile(join(dir, "calls"))).split("\n").slice(0, -1),
        ["0000000000000004", ""],
      );
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: each litestream restore is its own span, so a fallback to a second full restore shows (swamp-club#3803)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 6);
      await withCapturedSpans(async (spans) => {
        await restore(dir, "fallback", withPartition(4));
        const attempts = spans.filter((span) =>
          span.name === "swamp.datastore.v3.restore.attempt"
        );
        assertEquals(
          attempts.map((span) => [
            span.attributes["swamp.datastore.v3.restore_txid"],
            span.attributes["swamp.datastore.v3.restore_outcome"],
          ]),
          [["0000000000000004", "unavailable"], ["latest", "ok"]],
        );
        for (
          const name of [
            "swamp.datastore.v3.restore.integrity_check",
            "swamp.datastore.v3.restore.truncate",
            "swamp.datastore.v3.restore.install",
          ]
        ) {
          findSpan(spans, name);
        }
        const size = (await Deno.stat(join(dir, "source.db"))).size;
        assertEquals(
          attempts.map((span) =>
            span.attributes["swamp.datastore.v3.restore_bytes"]
          ),
          [undefined, size],
        );
        assertEquals(
          findSpan(spans, "swamp.datastore.v3.restore.integrity_check")
            .attributes["swamp.datastore.v3.db_bytes"],
          size,
        );
        assertEquals(
          findSpan(spans, "swamp.datastore.v3.restore.install")
            .attributes["swamp.datastore.v3.install_method"],
          "rename",
        );
      });
    });
  },
});

async function calls(dir: string): Promise<string[]> {
  return (await Deno.readTextFile(join(dir, "calls"))).split("\n").slice(0, -1);
}

Deno.test({
  name:
    "restoreV3Copy: a backup file removed after the restore listed it is restored again once at the same TXID (swamp-club#4981)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 5);
      const result = await restore(dir, "vanish-once", withPartition(3));
      assertEquals(result, { exactTxid: true, truncated: 2 });
      assertEquals(count(join(dir, "copy", "commits.db")), 3);
      assertEquals(await calls(dir), ["0000000000000004", "0000000000000004"]);
      assertEquals(await leftovers(dir), []);
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: a latest-state restore that meets a removed backup file is retried once at the latest state (swamp-club#4981)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 6);
      const result = await restore(
        dir,
        "fallback-vanish-once",
        withPartition(4),
      );
      assertEquals(result, { exactTxid: false, truncated: 2 });
      assertEquals(await calls(dir), ["0000000000000004", "", ""]);
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: a backup file still missing on the second try fails with Litestream's reason, and another failure is not tried again (swamp-club#4981)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 3);
      const error = await assertRejects(
        () => restore(dir, "vanish-always", withPartition(2)),
        V3RestoreError,
      );
      assertStringIncludes(error.message, "file does not exist");
      assertEquals(await calls(dir), ["0000000000000004", "0000000000000004"]);
      assertEquals(await leftovers(dir), []);
    });
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 3);
      await assertRejects(
        () => restore(dir, "fail", withPartition(2)),
        V3RestoreError,
      );
      assertEquals(await calls(dir), ["0000000000000004"]);
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: a restore that does not hold the acknowledged commit is refused",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 3);
      await storeWith(join(dir, "copy-before.db"), 1);
      const error = await assertRejects(
        () => restore(dir, "exact", withPartition(2, "another-txn")),
        V3RestoreError,
      );
      assertStringIncludes(error.message, "another history");
      assertEquals(await leftovers(dir), []);
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: commits past the mark that were compacted are refused with the recovery",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      const source = join(dir, "source.db");
      await storeWith(source, 5);
      const store = SqliteCommitStore.open(source);
      try {
        await store.compactHistory(4);
      } finally {
        await store.close();
      }
      const error = await assertRejects(
        () => restore(dir, "exact", withPartition(2)),
        V3RestoreError,
      );
      assertStringIncludes(error.message, "compacted");
      assertStringIncludes(error.message, "_control/lineage/");
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: an install that fails after the caller aborted reports the install, not the abort",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 3);
      const target = join(dir, "copy", "commits.db");
      await Deno.mkdir(join(dir, "copy"));
      await Deno.mkdir(join(dir, "priv"));
      const binary = await fakeBinary(dir, join(dir, "source.db"), "exact");
      const head = withPartition(2)(partitionOf(join(dir, "source.db")));
      const stop = new AbortController();
      const failed = await assertRejects(
        () =>
          restoreV3Copy({
            binary,
            replica: { type: "file", path: join(dir, "replica") },
            head,
            target,
            configDir: join(dir, "priv"),
            install: () => {
              stop.abort(new Error("serve is stopping"));
              return Promise.reject(new Error("disk full"));
            },
            deadlineMs: 30_000,
            signal: stop.signal,
          }),
        V3RestoreError,
      );
      assertStringIncludes(failed.message, "disk full");
    });
  },
});

Deno.test({
  name:
    "restoreV3Copy: a damaged or newer database is refused, a copy left as it was",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await Deno.writeTextFile(join(dir, "source.db"), "not a database");
      const target = join(dir, "copy", "commits.db");
      await Deno.mkdir(join(dir, "copy"));
      await storeWith(target, 2);
      // partitionOf needs a database: the head is built without one.
      const binary = await fakeBinary(dir, join(dir, "source.db"), "exact");
      await Deno.mkdir(join(dir, "priv"));
      await assertRejects(
        () =>
          restoreV3Copy({
            binary,
            replica: { type: "file", path: join(dir, "replica") },
            head: headAt(0),
            target,
            configDir: join(dir, "priv"),
            install: installByRename(target),
            deadlineMs: 30_000,
          }),
        // SQLite fails the integrity check itself with SQLITE_NOTADB: a damaged
        // restore, which marks the lineage broken
        V3RestoredDatabaseCorruptError,
      );
      assertEquals(count(target), 2);
      assertEquals(await leftovers(dir), []);

      await Deno.remove(join(dir, "source.db"));
      await storeWith(join(dir, "source.db"), 1);
      const db = new DatabaseSync(join(dir, "source.db"));
      db.exec("PRAGMA user_version = 999");
      db.close();
      const newer = await assertRejects(
        () =>
          restoreV3Copy({
            binary,
            replica: { type: "file", path: join(dir, "replica") },
            head: headAt(0),
            target,
            configDir: join(dir, "priv"),
            install: installByRename(target),
            deadlineMs: 30_000,
          }),
        V3RestoreError,
      );
      assertStringIncludes(newer.message, "newer");
      // A newer schema is an upgrade to make, not a broken lineage.
      assertEquals(newer instanceof V3RestoredDatabaseCorruptError, false);
      assertEquals(count(target), 2);
    });
  },
});

Deno.test({
  name: "restoreV3Copy: a failed or overdue restore cleans up and says why",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 1);
      const failed = await assertRejects(
        () => restore(dir, "fail", withPartition(1)),
        V3RestoreError,
      );
      assertStringIncludes(failed.message, "replica unreachable");
      const overdue = await assertRejects(
        () => restore(dir, "slow", withPartition(1), { deadlineMs: 300 }),
        V3RestoreError,
      );
      assertStringIncludes(overdue.message, "did not finish");
      assertEquals(await leftovers(dir), []);
    });
  },
});

function nanos([seconds, nanoseconds]: ReadableSpan["startTime"]): bigint {
  return BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds);
}

Deno.test({
  name:
    "restoreV3Copy: the restored file is read sequentially before its integrity check (swamp-club#5196)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      await storeWith(join(dir, "source.db"), 5);
      await withCapturedSpans(async (spans) => {
        await restore(dir, "exact", withPartition(3));
        const prewarm = findSpan(spans, "swamp.datastore.v3.restore.prewarm");
        const check = findSpan(
          spans,
          "swamp.datastore.v3.restore.integrity_check",
        );
        assertEquals(
          prewarm.attributes["swamp.datastore.v3.restore.prewarm.bytes_read"],
          (await Deno.stat(join(dir, "source.db"))).size,
        );
        assert(
          nanos(prewarm.endTime) <= nanos(check.startTime),
          "the prewarm ends before the integrity check starts",
        );
      });
    });
  },
});

Deno.test({
  name:
    "restoreAndCheck: without the prewarm option nothing is read ahead, and too little free memory reads nothing (swamp-club#5196)",
  ignore,
  async fn() {
    await withDir(async (dir) => {
      const source = join(dir, "source.db");
      await storeWith(source, 2);
      const binary = await fakeBinary(dir, source, "exact");
      const checkOf = async (
        prewarm?: { readonly availableMemory: () => number },
      ) => {
        const temp = join(dir, `restored-${crypto.randomUUID()}.db`);
        await restoreAndCheck({
          binary,
          config: join(dir, "unused.yml"),
          source,
          temp,
          txid: "0000000000000004",
          lineageFence: 3,
          replicaType: "file",
          signal: new AbortController().signal,
          ...(prewarm !== undefined ? { prewarm } : {}),
        });
      };
      await withCapturedSpans(async (spans) => {
        await checkOf();
        findSpan(spans, "swamp.datastore.v3.restore.integrity_check");
        assertEquals(
          spans.filter((span) => span.name.endsWith(".prewarm")).length,
          0,
        );
      });
      await withCapturedSpans(async (spans) => {
        await checkOf({ availableMemory: () => 0 });
        assertEquals(
          findSpan(spans, "swamp.datastore.v3.restore.prewarm")
            .attributes["swamp.datastore.v3.restore.prewarm.bytes_read"],
          0,
        );
      });
    });
  },
});
