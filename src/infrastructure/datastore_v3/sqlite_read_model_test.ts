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

import { PendingWrites } from "../../domain/datastore_v3/pending_writes.ts";
import fc from "fast-check";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import { dirname, join } from "@std/path";
import { exists } from "@std/fs";
import { DatabaseSync } from "node:sqlite";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import { READ_AHEAD_CONCURRENCY } from "../../domain/datastore_v3/chunk_read_ahead.ts";
import type { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import {
  dataVersionOp,
  type Op,
  type PutOp,
  putOp,
  tombstoneOp,
} from "../../domain/datastore_v3/op.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import { createIntent, modelRef } from "../../domain/datastore_v3/intent.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { ServeNotLeaderError } from "../../domain/datastore_v3/serve_leader.ts";
import { mergeDirInto } from "../persistence/directory_merge.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  base64,
  blobPut,
  dataKey,
  deleteVersion,
  MemoryStorage,
  metadata,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  modelPartition,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { DataMetadataSchema } from "../../domain/data/data_metadata.ts";
import { SOLO_NAMESPACE } from "../../domain/data/namespace.ts";
import { ReadModelApplyError } from "../../domain/datastore_v3/read_model.ts";
import { findSpan, withCapturedSpans } from "../tracing/span_test_helpers.ts";
import { CatalogStore } from "../persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../persistence/unified_data_repository.ts";
import { Data } from "../../domain/data/data.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { CachedServeStorage } from "./serve_datastore_storage.ts";
import { catalogNamesOfCommit } from "../../domain/datastore_v3/name_history_replay.ts";
import { ReadModelState } from "./read_model_state.ts";
import { DurableWriteBatch } from "./atomic_stream_write.ts";
import {
  SqliteCommitStore,
  type SqliteCommitStoreOptions,
} from "./sqlite_commit_store.ts";
import {
  AT_RISK_LIST_EVERY_MS,
  CATALOG_V3_FILE,
  OwedContentOfflineError,
  type PartitionRepairScope,
  READ_MODEL_LOCK_FILE,
  READ_MODEL_STATE_FILE,
  SqliteReadModel,
  type SqliteReadModelOptions,
  TAIL_NET_MIN_COMMITS,
  TARGETED_FILES_FLOOR,
  TARGETED_NAMES_FLOOR,
} from "./sqlite_read_model.ts";
import type { SpellingFolding } from "./spelling_folding.ts";
import { catalogRow, requireFullV3Recovery, V3Catalog } from "./v3_catalog.ts";
import {
  DEEP_SCOPE_SUFFIX,
  TouchedScopeJournal,
  WHOLE_CHECKOUT_SCOPE,
} from "./touched_scope_journal.ts";
import {
  chunkReadRetryPolicy,
  datastoreKeyFilter,
  v3CacheRoot,
} from "./v3_datastore.ts";

interface Env {
  readonly repoDir: string;
  readonly store: SqliteCommitStore;
  readonly chunkStore: ChunkStore;
  open(overrides?: Partial<SqliteReadModelOptions>): SqliteReadModel;
  append(seq: number, namespace: string, ops: readonly Op[]): Promise<void>;
  contentPath(namespace: string, name: string, version: number): string;
  catalogRows(): unknown[][];
}

async function withEnv(
  fn: (env: Env) => Promise<void>,
  storeOptions: SqliteCommitStoreOptions = {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-unit-" });
  const repoDir = join(dir, "repo");
  const store = SqliteCommitStore.open(join(dir, "commits.db"), storeOptions);
  const chunkStore = new ChunkStore(new MemoryStorage());
  const stateDir = readModelStateDir(repoDir);
  const env: Env = {
    repoDir,
    store,
    chunkStore,
    open: (overrides = {}) =>
      SqliteReadModel.open({
        commitStore: store,
        chunkStore,
        cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
        stateDir,
        ...overrides,
      }),
    append: async (seq, namespace, ops) => {
      await store.append(modelCommit(seq, ops, { namespace }));
    },
    contentPath: (namespace, name, version) =>
      join(
        v3CacheRoot(repoDir, namespace),
        ...dataKey(name, version).toString().split("/"),
      ),
    catalogRows: () => {
      const db = new DatabaseSync(join(stateDir, CATALOG_V3_FILE), {
        readOnly: true,
      });
      try {
        return (db.prepare(
          "SELECT namespace, data_name, version, id, size FROM catalog ORDER BY namespace, data_name, version",
        ).all() as Record<string, unknown>[]).map((row) => Object.values(row));
      } finally {
        db.close();
      }
    },
  };
  try {
    await fn(env);
  } finally {
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

// never aborts: a deadline here fails a test that only ran slowly under load
function signal(): AbortSignal {
  return new AbortController().signal;
}

async function readOrAbsent(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

async function writeLocal(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function liveKeys(
  readModel: SqliteReadModel,
  namespace: string,
): Promise<string[]> {
  return (await readModel.liveRecords(namespace, modelPartition())).map((r) =>
    r.key.toString()
  );
}

const ALPHA_CONFIG_ONLY = {
  namespace: "alpha",
  admits: datastoreKeyFilter(["config"], undefined),
};

Deno.test("SqliteReadModel: a reserved namespace's commits are indexed but never materialised or catalogued, and a solo recovery removes nothing (swamp-club#3691)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "data", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      // `.swamp/data/data/...`: the namespace's cache root aliases the solo
      // namespace's data directory.
      assertEquals(
        await readOrAbsent(env.contentPath("data", "a", 1)),
        undefined,
      );
      assertEquals(env.catalogRows(), []);
      assert(
        (await liveKeys(readModel, "data")).includes(
          dataKey("a", 1).toString(),
        ),
        "the record stays indexed, so chunks and history stay whole",
      );
      assertEquals(
        await readModel.recover("", {
          since: 0,
          admits: () => true,
          signal: signal(),
        }),
        [],
      );
    } finally {
      await readModel.close();
    }
  });
});

for (const namespace of ["", "alpha"]) {
  Deno.test(`SqliteReadModel: a key of namespace "${namespace}" the checkout's directories leave out is never written, removed or catalogued, even after a reboot (swamp-club#3691)`, async () => {
    await withEnv(async (env) => {
      const local = env.contentPath(namespace, "a", 1);
      await writeLocal(local, "local");
      await env.append(1, namespace, [
        await savePut("a", 1),
        versionOp("a", 1),
      ]);
      await env.append(1, "beta", [await savePut("b", 1), versionOp("b", 1)]);
      const options = {
        checkout: ALPHA_CONFIG_ONLY,
        bootIdentity: () => Promise.resolve("boot-1"),
      };
      let readModel = env.open(options);
      try {
        await readModel.catchUp(signal());
        assertEquals(await readOrAbsent(local), "local");
        assert(
          (await liveKeys(readModel, namespace)).includes(
            dataKey("a", 1).toString(),
          ),
          "the record stays indexed",
        );
        assertEquals(
          await readOrAbsent(env.contentPath("beta", "b", 1)),
          "b@1",
        );
        assertEquals(
          env.catalogRows().map((row) => row.slice(0, 3)),
          [["beta", "b", 1]],
        );

        await env.append(2, namespace, [deleteVersion("a", 1)]);
        await readModel.catchUp(signal());
        assertEquals(await readOrAbsent(local), "local", "a delete leaves it");
      } finally {
        await readModel.close();
      }

      readModel = env.open({
        ...options,
        bootIdentity: () => Promise.resolve("boot-2"),
      });
      try {
        assertEquals(
          (await readModel.catchUp(signal())).applied,
          0,
          "a reboot applies nothing again",
        );
        assertEquals(await readOrAbsent(local), "local");
      } finally {
        await readModel.close();
      }
    });
  });
}

Deno.test("SqliteReadModel: the reboot check skips a listed key the checkout's directories now leave out, rather than resetting (swamp-club#3691)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const local = env.contentPath("", "a", 1);
    let readModel = env.open({ bootIdentity: () => Promise.resolve("boot-1") });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(local), "a@1");
    await writeLocal(local, "local");

    readModel = env.open({
      checkout: { namespace: "", admits: datastoreKeyFilter(["config"], []) },
      bootIdentity: () => Promise.resolve("boot-2"),
    });
    try {
      assertEquals(
        (await readModel.catchUp(signal())).applied,
        0,
        "the state is not reset",
      );
      assertEquals(await readOrAbsent(local), "local");
    } finally {
      await readModel.close();
    }
  });
});

async function listUnsyncedUnderBoot1(
  env: Env,
  count: number,
): Promise<string[]> {
  const paths: string[] = [];
  for (let i = 1; i <= count; i++) {
    await env.append(i, "", [await savePut(`r${i}`, 1), versionOp(`r${i}`, 1)]);
    paths.push(env.contentPath("", `r${i}`, 1));
  }
  const readModel = env.open({ bootIdentity: () => Promise.resolve("boot-1") });
  try {
    assertEquals((await readModel.catchUp(signal())).applied, count);
  } finally {
    await readModel.close();
  }
  return paths;
}

Deno.test("SqliteReadModel: where the boot cannot be named, the files an earlier boot listed are checked and synced, not replayed (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const paths = await listUnsyncedUnderBoot1(env, 40);
    await Deno.writeTextFile(paths[6], "torn");
    const synced: string[] = [];
    const unnamed = () =>
      env.open({
        bootIdentity: () => Promise.resolve(undefined),
        syncFile: (path) => {
          synced.push(path);
          return Promise.resolve();
        },
      });
    let readModel = unnamed();
    try {
      assertEquals(
        (await readModel.catchUp(signal())).applied,
        0,
        "no commit is applied again",
      );
    } finally {
      await readModel.close();
    }
    assertEquals(
      await readOrAbsent(paths[6]),
      "r7@1",
      "a torn file is rewritten",
    );
    assertEquals(
      synced.toSorted(),
      paths.filter((_, i) => i !== 6).toSorted(),
      "every file that matched is synced",
    );

    synced.length = 0;
    readModel = unnamed();
    try {
      assertEquals((await readModel.catchUp(signal())).applied, 0);
    } finally {
      await readModel.close();
    }
    assertEquals(synced, [], "the list was cleared");
  });
});

Deno.test("SqliteReadModel: where the boot cannot be named and a listed file cannot be synced, every commit is applied again (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    await listUnsyncedUnderBoot1(env, 5);
    let refused = false;
    const readModel = env.open({
      bootIdentity: () => Promise.resolve(undefined),
      syncFile: () => {
        if (refused) return Promise.resolve();
        refused = true;
        return Promise.reject(new Error("sync refused"));
      },
    });
    try {
      assertEquals((await readModel.catchUp(signal())).applied, 5);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: a catch-up that waits for another command's read-model lock says so, then catches up (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const stateDir = readModelStateDir(env.repoDir);
    await Deno.mkdir(stateDir, { recursive: true });
    const held = await Deno.open(join(stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
    });
    await held.lock(true);
    const messages: string[] = [];
    await configure({
      sinks: {
        capture: (record: LogRecord) =>
          messages.push(record.message.map(String).join("")),
      },
      loggers: [
        {
          category: ["swamp", "datastore", "read-model"],
          lowestLevel: "info",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    const readModel = env.open();
    let released = false;
    try {
      const catchingUp = readModel.catchUp(signal());
      await waitFor(
        () => messages.some((m) => m.includes("Waiting for another swamp")),
        "the wait to be reported",
      );
      held.close();
      released = true;
      assertEquals((await catchingUp).applied, 1);
    } finally {
      if (!released) held.close();
      await readModel.close();
      await reset();
    }
  });
});

Deno.test("SqliteReadModel: a catch-up waiting for another command's read-model lock stops when its signal aborts (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const stateDir = readModelStateDir(env.repoDir);
    await Deno.mkdir(stateDir, { recursive: true });
    const held = await Deno.open(join(stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
    });
    await held.lock(true);
    const readModel = env.open();
    try {
      const stop = new AbortController();
      const waiting = readModel.catchUp(stop.signal);
      stop.abort(new DOMException("stopped", "AbortError"));
      await assertRejects(() => waiting, DOMException);
    } finally {
      held.close();
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: a base overtaken by a compaction just after it loaded is loaded again, keeps the files that already match, and says so (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    for (let i = 1; i <= 5; i++) {
      await env.append(i, "", [
        await savePut(`r${i}`, 1),
        versionOp(`r${i}`, 1),
      ]);
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    let compactedAgain = false;
    const store = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return async (cursor: number, limit: number) => {
            if (!compactedAgain && cursor > 0) {
              compactedAgain = true;
              await target.append(
                modelCommit(6, [await savePut("r6", 1), versionOp("r6", 1)]),
              );
              await target.compactHistory(Number.MAX_SAFE_INTEGER);
            }
            return await target.changesSince(cursor, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const applied = new Map<string, number>();
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    const catalog = new Proxy(inner, {
      get(target, property) {
        if (property === "apply") {
          return (
            namespace: string,
            partition: unknown,
            actions: readonly { name?: string }[],
          ) => {
            for (const name of new Set(actions.map((a) => a.name))) {
              if (name !== undefined) {
                applied.set(name, (applied.get(name) ?? 0) + 1);
              }
            }
            return (target.apply as (...args: unknown[]) => void)(
              namespace,
              partition,
              actions,
            );
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const readModel = env.open({
      commitStore: store,
      catalog,
      netReplay: false,
    });
    const messages: string[] = [];
    await configure({
      sinks: {
        capture: (record: LogRecord) =>
          messages.push(record.message.map(String).join("")),
      },
      loggers: [
        {
          category: ["swamp", "datastore", "read-model"],
          lowestLevel: "info",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    try {
      await readModel.catchUp(signal());
      assert(compactedAgain, "the compaction overtook the load");
      assert((applied.get("r6") ?? 0) >= 1, "the new base's name is applied");
      assertEquals(await readOrAbsent(env.contentPath("", "r6", 1)), "r6@1");
      assert(
        messages.some((m) => m.includes("compacted past the base")),
        messages.join("\n"),
      );
    } finally {
      await readModel.close();
      await reset();
    }
  });
});

const RECOVERY_COMMITS = 40;

/**
 * a checkout caught up through a compacted base and a tail, dated before the
 * marker by the injected clock, so only what the test touches looks changed
 */
async function interruptedCheckout(env: Env): Promise<{
  readonly since: number;
  readonly clock: () => Date;
  readonly counts: { compactedReads: number; firstCursor: number[] };
  readonly store: SqliteCommitStore;
}> {
  for (let i = 1; i <= RECOVERY_COMMITS; i++) {
    await env.append(i, "", [await savePut(`r${i}`, 1), versionOp(`r${i}`, 1)]);
    if (i === RECOVERY_COMMITS / 2) {
      await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    }
  }
  const first = env.open({ pageSize: 5 });
  try {
    await first.catchUp(signal());
  } finally {
    await first.close();
  }
  const since = Date.now() + 60_000;
  const counts = { compactedReads: 0, firstCursor: [] as number[] };
  let open = false;
  const store = new Proxy(env.store, {
    get(target, property) {
      if (property === "readCompactedBase") {
        return (...args: unknown[]) => {
          counts.compactedReads++;
          return (target.readCompactedBase as (...a: unknown[]) => unknown)(
            ...args,
          );
        };
      }
      if (property === "changesSince") {
        return (cursor: number, limit: number) => {
          if (!open) {
            open = true;
            counts.firstCursor.push(cursor);
          }
          return target.changesSince(cursor, limit);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    since,
    clock: () => new Date(since + 60_000),
    counts,
    store,
  };
}

async function touchAfter(path: string, since: number): Promise<void> {
  const at = new Date(since + 1_000);
  await Deno.utime(path, at, at);
}

Deno.test("SqliteReadModel.recover: a full rebuild stopped part way resumes from its cursor, and ends as an uninterrupted one does (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const stop = new AbortController();
    let pages = 0;
    const stopping = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return (cursor: number, limit: number) => {
            if (++pages === 3) stop.abort();
            return target.changesSince(cursor, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let readModel = env.open({ commitStore: stopping, clock, pageSize: 5 });
    try {
      await assertRejects(() =>
        readModel.recover("", {
          since,
          admits: () => true,
          signal: stop.signal,
          entry: "interrupted_writer",
        })
      );
    } finally {
      await readModel.close();
    }

    const cleared: number[] = [];
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    const catalog = new Proxy(inner, {
      get(target, property) {
        if (property === "clear") {
          return (admits: (key: string) => boolean) => {
            cleared.push(1);
            return target.clear(admits);
          };
        }
        if (property === "clearInSlices") {
          return (
            admits: (key: string) => boolean,
            between: () => Promise<void>,
            sliceMs: number,
          ) => {
            cleared.push(1);
            return target.clearInSlices(admits, between, sliceMs);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    readModel = env.open({ catalog, clock, pageSize: 5 });
    try {
      await readModel.recover("", {
        since,
        admits: () => true,
        signal: signal(),
        entry: "interrupted_writer",
      });
    } finally {
      await readModel.close();
    }
    assertEquals(cleared, [], "the resumed rebuild did not clear again");
    assertEquals(env.catalogRows().length, RECOVERY_COMMITS);
    for (const i of [1, 20, RECOVERY_COMMITS]) {
      assertEquals(
        await readOrAbsent(env.contentPath("", `r${i}`, 1)),
        `r${i}@1`,
      );
    }
  });
});

Deno.test("SqliteReadModel.recover: a recovery whose signal is already aborted changes nothing (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const rows = env.catalogRows();
    const stop = new AbortController();
    stop.abort();
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      await assertRejects(() =>
        readModel.recover("", {
          since,
          admits: () => true,
          signal: stop.signal,
        })
      );
      assertEquals(env.catalogRows(), rows);
      assertEquals((await readModel.catchUp(signal())).applied, 0);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: its span names what asked for it, the path it took and whether the boot was named (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const cases = [
      {
        boot: "boot-1",
        entry: "interrupted_writer",
        path: "full",
      },
      {
        boot: undefined,
        entry: "view_change",
        path: "full",
      },
    ] as const;
    for (const c of cases) {
      const readModel = env.open({
        clock,
        pageSize: 5,
        bootIdentity: () => Promise.resolve(c.boot),
      });
      try {
        await withCapturedSpans(async (spans) => {
          await readModel.recover("", {
            since,
            admits: () => true,
            signal: signal(),
            entry: c.entry,
          });
          const span = findSpan(spans, "swamp.datastore.v3.readmodel.recover");
          assertEquals(
            span.attributes["swamp.datastore.v3.readmodel.recover.entry"],
            c.entry,
          );
          assertEquals(
            span.attributes["swamp.datastore.v3.readmodel.recover.path"],
            c.path,
          );
          assertEquals(
            span.attributes["swamp.datastore.v3.readmodel.boot_named"],
            c.boot !== undefined,
          );
          for (const open of ["lock_wait_ms", "open_checks_ms"]) {
            const ms =
              span.attributes[`swamp.datastore.v3.readmodel.recover.${open}`];
            assert(typeof ms === "number" && ms >= 0, `${open}: ${ms}`);
          }
        });
      } finally {
        await readModel.close();
      }
    }
  });
});

function renameRows(env: Env): unknown[][] {
  const db = new DatabaseSync(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    { readOnly: true },
  );
  try {
    return (db.prepare(
      "SELECT namespace, type_normalized, model_id, data_name, renamed_to FROM catalog_renames ORDER BY 1, 2, 3, 4",
    ).all() as Record<string, unknown>[]).map((row) => Object.values(row));
  } finally {
    db.close();
  }
}

/** targeted rows after recovery against what a full rebuild leaves */
async function targetedMatchesFullRebuild(
  env: Env,
  since: number,
  clock: () => Date,
): Promise<{ targeted: unknown[][]; full: unknown[][]; path: unknown }> {
  const readModel = env.open({ clock, pageSize: 5 });
  try {
    let path: unknown;
    await withCapturedSpans(async (spans) => {
      // the follow-up's option; extra keys pass through a variable
      const targeted = {
        since,
        admits: () => true,
        signal: signal(),
        targeted: true,
      };
      await readModel.recover("", targeted);
      path = findSpan(spans, "swamp.datastore.v3.readmodel.recover")
        .attributes["swamp.datastore.v3.readmodel.recover.path"];
    });
    const targeted = [...env.catalogRows(), ...renameRows(env)];
    await readModel.recover("", {
      since,
      admits: () => true,
      signal: signal(),
    });
    return {
      targeted,
      full: [...env.catalogRows(), ...renameRows(env)],
      path,
    };
  } finally {
    await readModel.close();
  }
}

Deno.test("SqliteReadModel.recover: a stopped rebuild is resumed only by an interrupted writer's recovery; a view change or a restore after it clears again (swamp-club#4512)", async () => {
  for (const next of ["view_change", "rebuilt"] as const) {
    await withEnv(async (env) => {
      const { since, clock } = await interruptedCheckout(env);
      const stop = new AbortController();
      let pages = 0;
      const stopping = new Proxy(env.store, {
        get(target, property) {
          if (property === "changesSince") {
            return (cursor: number, limit: number) => {
              if (++pages === 3) stop.abort();
              return target.changesSince(cursor, limit);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let readModel = env.open({ commitStore: stopping, clock, pageSize: 5 });
      try {
        await assertRejects(() =>
          readModel.recover("", {
            since,
            admits: () => true,
            signal: stop.signal,
            entry: "interrupted_writer",
          })
        );
      } finally {
        await readModel.close();
      }
      const cleared: number[] = [];
      const inner = V3Catalog.open(
        join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
      );
      const catalog = new Proxy(inner, {
        get(target, property) {
          if (property === "clear") {
            return (admits: (key: string) => boolean) => {
              cleared.push(1);
              return target.clear(admits);
            };
          }
          if (property === "clearInSlices") {
            return (
              admits: (key: string) => boolean,
              between: () => Promise<void>,
              sliceMs: number,
            ) => {
              cleared.push(1);
              return target.clearInSlices(admits, between, sliceMs);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      readModel = env.open({ catalog, clock, pageSize: 5 });
      try {
        await withCapturedSpans(async (spans) => {
          await readModel.recover("", {
            since: 0,
            admits: () => true,
            signal: signal(),
            entry: next,
          });
          assertEquals(
            findSpan(spans, "swamp.datastore.v3.readmodel.recover")
              .attributes["swamp.datastore.v3.readmodel.recover.path"],
            "full",
            next,
          );
        });
      } finally {
        await readModel.close();
      }
      assertEquals(cleared, [1], `${next} cleared again`);
      assertEquals(env.catalogRows().length, RECOVERY_COMMITS);
    });
  }
});

Deno.test("SqliteReadModel.recover: a stopped view-change rebuild is never resumed by an interrupted writer's recovery (swamp-club#4512)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const stop = new AbortController();
    let pages = 0;
    const stopping = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return (cursor: number, limit: number) => {
            if (++pages === 3) stop.abort();
            return target.changesSince(cursor, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let readModel = env.open({ commitStore: stopping, clock, pageSize: 5 });
    try {
      await assertRejects(() =>
        readModel.recover("", {
          since: 0,
          admits: () => true,
          signal: stop.signal,
          entry: "view_change",
        })
      );
    } finally {
      await readModel.close();
    }
    readModel = env.open({ clock, pageSize: 5 });
    try {
      await withCapturedSpans(async (spans) => {
        await readModel.recover("", {
          since,
          admits: () => true,
          signal: signal(),
          entry: "interrupted_writer",
        });
        assertEquals(
          findSpan(spans, "swamp.datastore.v3.readmodel.recover")
            .attributes["swamp.datastore.v3.readmodel.recover.path"],
          "full",
        );
      });
    } finally {
      await readModel.close();
    }
    assertEquals(env.catalogRows().length, RECOVERY_COMMITS);
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery leaves a name a committed expiry removed, and rows a dead writer left uncommitted, as a full rebuild does (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await env.append(RECOVERY_COMMITS + 1, "", [
      tombstoneOp({
        intent: modelIntent({ kind: "data.gc", name: "r5" }),
        key: RecordKey.create(
          `data/${MODEL_TYPE.normalized}/${MODEL_ID}/r5/latest`,
        ),
      }),
    ]);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const uncommitted = env.contentPath("", "r5", 2);
    await writeLocal(uncommitted, "uncommitted");
    await touchAfter(uncommitted, since);
    // rows the repository writes before it stages, never committed
    const writer = new CatalogStore(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    try {
      writer.upsertNewVersion(
        catalogRow(
          "",
          MODEL_TYPE.normalized,
          MODEL_ID,
          DataMetadataSchema.parse(metadata("r7", 2)),
        ),
      );
      writer.recordRename({
        namespace: "",
        type_normalized: MODEL_TYPE.normalized,
        model_id: MODEL_ID,
        data_name: "r30",
        renamed_to: "elsewhere",
      });
      writer.remove("", MODEL_TYPE.normalized, MODEL_ID, "r3");
    } finally {
      writer.close();
    }
    const { targeted, full, path } = await targetedMatchesFullRebuild(
      env,
      since,
      clock,
    );
    assertEquals(path, "targeted");
    assertEquals(targeted, full);
    const versions = targeted
      .filter((row) => typeof row[2] === "number")
      .map((row) => `${row[1]}@${row[2]}`);
    for (const kept of ["r3@1", "r7@1", "r30@1"]) {
      assert(versions.includes(kept), kept);
    }
    for (const gone of ["r5@1", "r5@2", "r7@2"]) {
      assert(!versions.includes(gone), gone);
    }
    assertEquals(targeted.filter((row) => row[3] === "r30"), []);
  });
});

/** a targeted recovery's path, fallback and counts, from its span */
async function recoverWithSpan(
  readModel: SqliteReadModel,
  options: Parameters<SqliteReadModel["recover"]>[1],
): Promise<{
  removed: string[];
  attributes: Record<string, unknown>;
  spanNames: string[];
}> {
  let removed: string[] = [];
  let attributes: Record<string, unknown> = {};
  let spanNames: string[] = [];
  await withCapturedSpans(async (spans) => {
    removed = await readModel.recover("", options);
    const span = findSpan(spans, "swamp.datastore.v3.readmodel.recover");
    attributes = Object.fromEntries(
      Object.entries(span.attributes).map(([key, value]) => [
        key.replace("swamp.datastore.v3.readmodel.recover.", ""),
        value,
      ]),
    );
    spanNames = spans.map((s) => s.name);
  });
  return { removed, attributes, spanNames };
}

function targetedOptions(since: number) {
  return {
    since,
    admits: () => true,
    signal: signal(),
    entry: "interrupted_writer" as const,
    targeted: true,
    journaled: true,
  };
}

function proxied<T extends object>(
  target: T,
  overrides: Partial<Record<keyof T, unknown>>,
): T {
  return new Proxy(target, {
    get(inner, property) {
      if (property in overrides) {
        return overrides[property as keyof T];
      }
      const value = Reflect.get(inner, property, inner);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

function recordWholeCheckout(env: Env): void {
  const journal = new TouchedScopeJournal(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  try {
    journal.record(crypto.randomUUID(), "", WHOLE_CHECKOUT_SCOPE);
  } finally {
    journal.close();
  }
}

function writeUncommittedRow(
  env: Env,
  name: string,
  version: number,
): Promise<void> {
  const writer = new CatalogStore(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  try {
    writer.upsertNewVersion(
      catalogRow(
        "",
        MODEL_TYPE.normalized,
        MODEL_ID,
        DataMetadataSchema.parse(metadata(name, version)),
      ),
    );
  } finally {
    writer.close();
  }
  return Promise.resolve();
}

Deno.test("SqliteReadModel.recover: a targeted recovery records what it touched, and repairs an owned file torn or removed, from the commit or the compacted base (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    // r1 was compacted, r30 was not
    const compacted = env.contentPath("", "r1", 1);
    const stored = env.contentPath("", "r30", 1);
    await Deno.writeTextFile(compacted, "torn");
    await touchAfter(compacted, since);
    await Deno.remove(stored);
    await writeUncommittedRow(env, "r12", 2);
    recordWholeCheckout(env);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes, spanNames } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["fallback"], undefined);
      assertEquals(attributes["dirty_names"], 1);
      assertEquals(attributes["touched_names"], 3);
      assertEquals(attributes["touched_partitions"], 1);
      assertEquals(attributes["files_restored"], 2);
      assertEquals(attributes["files_removed"], 0);
      assert(typeof attributes["scan_ms"] === "number");
      for (
        const child of ["scan", "restore", "reproject"].map((name) =>
          `swamp.datastore.v3.readmodel.recover.${name}`
        )
      ) {
        assert(spanNames.includes(child), child);
      }
      assert(!spanNames.includes("swamp.datastore.v3.readmodel.load_base"));
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(compacted), "r1@1");
    assertEquals(await readOrAbsent(stored), "r30@1");
    assertEquals(env.catalogRows().length, RECOVERY_COMMITS);
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery run again after it repaired everything finds nothing dirty (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      await readModel.recover("", targetedOptions(since));
      const again = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(again.attributes["path"], "targeted");
      assertEquals(again.attributes["dirty_names"], 0);
      assertEquals(again.attributes["touched_names"], 0);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery stopped between partitions leaves the finished ones repaired and their names clean, and running it again repairs the rest (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const other = "3f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4c";
    const otherPartition = partitionOf({
      kind: "model",
      type: MODEL_TYPE,
      id: other,
    });
    await env.store.append(
      modelCommit(1, await opsOfModel(other, "o1", 1), {
        partition: otherPartition,
        txnId: "other-1",
      }),
    );
    let readModel = env.open({ clock, pageSize: 5 });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    await writeUncommittedRow(env, "r12", 2);
    const writer = new CatalogStore(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    try {
      writer.remove("", MODEL_TYPE.normalized, other, "o1");
    } finally {
      writer.close();
    }
    const stop = new AbortController();
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    // stopped once the first partition's names are re-projected
    const catalog = proxied(inner, {
      commitBatch: () => {
        inner.commitBatch();
        stop.abort();
      },
      commitBatchInSlices: async (
        between: () => Promise<void>,
        sliceMs: number,
      ) => {
        await inner.commitBatchInSlices(between, sliceMs);
        stop.abort();
      },
    });
    readModel = env.open({ catalog, clock, pageSize: 5 });
    try {
      await assertRejects(() =>
        readModel.recover("", {
          ...targetedOptions(since),
          signal: stop.signal,
        })
      );
    } finally {
      await readModel.close();
    }
    const dirty = new CatalogStore(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    try {
      assertEquals(dirty.dirtyNames().length, 1, "one partition finished");
    } finally {
      dirty.close();
    }
    readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["touched_names"], 1);
    } finally {
      await readModel.close();
    }
    const rows = env.catalogRows().map((row) => `${row[1]}@${row[2]}`);
    assert(rows.includes("o1@1"));
    assert(!rows.includes("r12@2"));
  });
});

Deno.test("SqliteReadModel.recover: an outbox entry that landed keeps its rows and files, and a refused one's rows are removed by the next targeted recovery (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    // two entries queued offline: their rows are written before staging
    await writeUncommittedRow(env, "r7", 2);
    await writeUncommittedRow(env, "r9", 2);
    const pin = (name: string, txnId: string) => ({
      namespace: "",
      type: MODEL_TYPE.normalized,
      modelId: MODEL_ID,
      name,
      partition: modelPartition().toString(),
      txnId,
    });
    let readModel = env.open({ clock, pageSize: 5 });
    try {
      // the command ends cleanly with both entries in the outbox
      await readModel.releaseDirtyNames(
        [pin("r7", "landing"), pin("r9", "refused")],
        () => Promise.resolve(false),
      );
      // the first lands later; the second is refused and leaves the outbox
      await env.store.append(
        modelCommit(RECOVERY_COMMITS + 1, [
          await savePut("r7", 2),
          versionOp("r7", 2),
        ], { txnId: "landing" }),
      );
      await readModel.catchUp(signal());
      await readModel.releaseDirtyNames(
        [],
        async (held) =>
          await env.store.landedSeq("", modelPartition(), held.txnId) !==
            undefined,
      );
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["touched_names"], 1);
    } finally {
      await readModel.close();
    }
    const rows = env.catalogRows().map((row) => `${row[1]}@${row[2]}`);
    assert(rows.includes("r7@2"), "the landed entry's row stays");
    assert(!rows.includes("r9@2"), "the refused entry's row is removed");
    assertEquals(await readOrAbsent(env.contentPath("", "r7", 2)), "r7@2");
    readModel = env.open({ clock, pageSize: 5 });
    try {
      const before = env.catalogRows();
      await readModel.recover("", {
        since,
        admits: () => true,
        signal: signal(),
      });
      assertEquals(env.catalogRows(), before, "as a full rebuild leaves it");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: applying commits leaves no name dirty, while a repository write in the same process still marks its name (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    await interruptedCheckout(env);
    const path = join(readModelStateDir(env.repoDir), CATALOG_V3_FILE);
    const dirty = () => {
      const store = new CatalogStore(path);
      try {
        return store.dirtyNames().map((name) => name.data_name);
      } finally {
        store.close();
      }
    };
    assertEquals(dirty(), [], "the catch-up and its base load marked nothing");
    const catalog = new CatalogStore(path);
    const readModel = env.open({ pageSize: 5 });
    try {
      await env.append(RECOVERY_COMMITS + 1, "", [
        await savePut("r3", 2),
        versionOp("r3", 2),
      ]);
      await readModel.catchUp(signal());
      assertEquals(dirty(), []);
      const repo = new FileSystemUnifiedDataRepository(
        env.repoDir,
        undefined,
        catalog,
      );
      await repo.save(
        MODEL_TYPE,
        MODEL_ID,
        Data.create({
          name: "written",
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
        }),
        new TextEncoder().encode("{}"),
      );
      assertEquals(dirty(), ["written"]);
      await env.append(RECOVERY_COMMITS + 2, "", [
        await savePut("written", 1),
        versionOp("written", 1),
      ]);
      await readModel.catchUp(signal());
      assertEquals(dirty(), ["written"], "committed work clears no name");
    } finally {
      await readModel.close();
      catalog.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery touching more than a quarter of the data names runs in full, and one under the cap stays targeted (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const ops: Op[] = [];
    for (let i = 0; i < 800; i++) {
      ops.push(await savePut(`n${i}`, 1), versionOp(`n${i}`, 1));
    }
    await env.append(1, "", ops);
    let readModel = env.open({ clock: () => new Date(1_000) });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const since = Date.now() + 60_000;
    for (let i = 0; i < TARGETED_NAMES_FLOOR + 200; i++) {
      await writeUncommittedRow(env, `n${i}`, 2);
    }
    readModel = env.open();
    try {
      const capped = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(capped.attributes["path"], "full");
      assertEquals(capped.attributes["fallback"], "scope_too_large");
    } finally {
      await readModel.close();
    }
    for (let i = 0; i < 50; i++) await writeUncommittedRow(env, `n${i}`, 2);
    readModel = env.open();
    try {
      const under = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(under.attributes["path"], "targeted");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery of a name holding most of the log stays targeted, holds only that name's commits, and runs in full past the ceiling (swamp-club#4677)", async () => {
  for (
    const [ceiling, path] of [
      [undefined, "targeted"],
      [100, "full"],
    ] as const
  ) {
    await withEnv(async (env) => {
      const commits = 1_500;
      for (let seq = 1; seq <= commits; seq++) {
        const name = seq % 10 === 0 ? "cold" : "a";
        await env.append(seq, "", [
          await savePut(name, seq),
          versionOp(name, seq),
        ]);
      }
      const readModel = env.open({ clock: () => new Date(1_000) });
      try {
        await readModel.catchUp(signal());
      } finally {
        await readModel.close();
      }
      const since = Date.now() + 60_000;
      await writeUncommittedRow(env, "a", commits + 1);
      const reopened = env.open(
        ceiling === undefined ? {} : { targetedCommitsCeiling: ceiling },
      );
      try {
        const result = await recoverWithSpan(
          reopened,
          targetedOptions(since),
        );
        assertEquals(result.attributes["path"], path, `ceiling ${ceiling}`);
        if (path === "full") {
          assertEquals(result.attributes["fallback"], "scope_too_large");
        } else {
          assertEquals(result.attributes["history_commits"], 1_350);
        }
      } finally {
        await reopened.close();
      }
    });
  }
});

Deno.test("SqliteReadModel.recover: a targeted recovery whose files changed, appeared or went missing past the cap runs in full, and one under it stays targeted (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const ops: Op[] = [];
    for (let i = 0; i < 800; i++) {
      ops.push(await savePut(`k${i}`, 1), versionOp(`k${i}`, 1));
    }
    await env.append(1, "", ops);
    let readModel = env.open({ clock: () => new Date(1_000) });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const since = Date.now() + 60_000;
    const tear = async (count: number) => {
      for (let i = 0; i < count; i++) {
        const path = env.contentPath("", `k${i}`, 1);
        await Deno.writeTextFile(path, "torn");
        await touchAfter(path, since);
      }
      recordWholeCheckout(env);
    };
    await tear(TARGETED_FILES_FLOOR + 100);
    readModel = env.open();
    try {
      const capped = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(capped.attributes["path"], "full");
      assertEquals(capped.attributes["fallback"], "scope_too_large");
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(env.contentPath("", "k0", 1)), "k0@1");
    await tear(100);
    readModel = env.open();
    try {
      const under = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(under.attributes["path"], "targeted");
      assertEquals(under.attributes["files_restored"], 100);
    } finally {
      await readModel.close();
    }
  });
});

async function opsOfModel(
  id: string,
  name: string,
  version: number,
): Promise<Op[]> {
  const prefix = `data/${MODEL_TYPE.normalized}/${id}/${name}/${version}`;
  return [
    await putOp({
      intent: createIntent({
        kind: "data.save",
        name,
        version,
        model: modelRef(MODEL_TYPE, id),
      }),
      key: RecordKey.create(`${prefix}/raw`),
      inline: base64(`${name}@${version}`),
    }),
    dataVersionOp({
      key: RecordKey.create(`${prefix}/metadata.yaml`),
      metadata: metadata(name, version),
    }),
  ];
}

const FALLBACKS: readonly {
  readonly reason: string;
  readonly arrange: (
    env: Env,
    since: number,
  ) => Promise<
    {
      readonly since?: number;
      readonly options?: Partial<SqliteReadModelOptions>;
      readonly recover?: Partial<
        Parameters<SqliteReadModel["recover"]>[1]
      >;
    } | void
  >;
}[] = [
  {
    reason: "not_requested",
    arrange: () => Promise.resolve({ recover: { targeted: false } }),
  },
  {
    reason: "entry",
    arrange: () => Promise.resolve({ recover: { entry: "view_change" } }),
  },
  {
    reason: "dirty_tracking_missing",
    arrange: (env) =>
      Promise.resolve({
        options: {
          catalog: proxied(
            V3Catalog.open(
              join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
            ),
            { dirtyTracking: () => undefined },
          ),
        },
      }),
  },
  {
    // a trigger a migration dropped comes back with a new start
    reason: "dirty_tracking_recent",
    arrange: (env) => {
      const db = new DatabaseSync(
        join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
      );
      try {
        db.exec("DROP TRIGGER catalog_dirty_insert");
      } finally {
        db.close();
      }
      return Promise.resolve();
    },
  },
  {
    // from the recorded start, so a slow setup cannot age it past the margin
    reason: "dirty_tracking_recent",
    arrange: (env) => {
      const catalog = new CatalogStore(
        join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
      );
      try {
        const since = catalog.dirtyTrackingSince();
        assert(since !== undefined, "dirty tracking was never installed");
        return Promise.resolve({ since });
      } finally {
        catalog.close();
      }
    },
  },
  {
    reason: "full_recovery_required",
    arrange: async (env) => {
      const moved = join(env.repoDir, "moved");
      await writeLocal(join(moved, "data", "x"), "x");
      const elsewhere = join(env.repoDir, "elsewhere");
      await Deno.mkdir(elsewhere, { recursive: true });
      await mergeDirInto(moved, elsewhere);
      requireFullV3Recovery(env.repoDir);
    },
  },
  {
    reason: "state_reset",
    arrange: (env) => {
      const readModel = env.open();
      try {
        readModel.markReplayPending();
      } finally {
        readModel.close();
      }
      return Promise.resolve();
    },
  },
  {
    reason: "behind_compaction",
    arrange: async (env) => {
      await env.append(RECOVERY_COMMITS + 1, "", [
        await savePut("late", 1),
        versionOp("late", 1),
      ]);
      await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    },
  },
  {
    reason: "unknown_name",
    arrange: (env) => {
      const db = new DatabaseSync(
        join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
      );
      try {
        db.prepare(
          "INSERT INTO catalog_dirty (namespace, type_normalized, model_id, data_name) VALUES ('', 'Not A Type', ?, 'x')",
        ).run(MODEL_ID);
      } finally {
        db.close();
      }
      return Promise.resolve();
    },
  },
  {
    reason: "seq_not_reached",
    arrange: async (env) => {
      await writeUncommittedRow(env, "r30", 2);
      return {
        options: {
          commitStore: proxied(env.store, {
            readPartition: async (
              ...args: Parameters<SqliteCommitStore["readPartition"]>
            ) =>
              (await env.store.readPartition(...args)).filter((change) =>
                change.commit.seq !== RECOVERY_COMMITS
              ),
            readPartitionOfNames: async (
              ...args: Parameters<SqliteCommitStore["readPartitionOfNames"]>
            ) => {
              const page = await env.store.readPartitionOfNames(...args);
              return {
                changes: page.changes.filter((change) =>
                  change.commit.seq !== RECOVERY_COMMITS
                ),
                seqs: page.seqs.filter((seq) => seq !== RECOVERY_COMMITS),
              };
            },
          }),
        },
      };
    },
  },
  {
    reason: "versions_mismatch",
    arrange: async (env) => {
      await writeUncommittedRow(env, "r1", 2);
      return {
        options: {
          commitStore: proxied(env.store, {
            readPartitionBase: async (
              ...args: Parameters<SqliteCommitStore["readPartitionBase"]>
            ) => ({
              ...(await env.store.readPartitionBase(...args)),
              names: new Map(),
            }),
          }),
        },
      };
    },
  },
  {
    reason: "base_compacted",
    arrange: async (env) => {
      await writeUncommittedRow(env, "r30", 2);
      return {
        options: {
          commitStore: proxied(env.store, {
            readPartition: () =>
              Promise.reject(new CommitsCompactedError(20, "compacted")),
            readPartitionOfNames: () =>
              Promise.reject(new CommitsCompactedError(20, "compacted")),
          }),
        },
      };
    },
  },
  {
    reason: "restore_failed",
    arrange: async (env, since) => {
      const torn = env.contentPath("", "r1", 1);
      await Deno.writeTextFile(torn, "torn");
      await touchAfter(torn, since);
      recordWholeCheckout(env);
      return {
        options: {
          commitStore: proxied(env.store, {
            readBaseRecord: () => Promise.resolve(undefined),
          }),
        },
      };
    },
  },
  {
    reason: "error",
    arrange: async (env) => {
      await writeUncommittedRow(env, "r30", 2);
      return {
        options: {
          commitStore: proxied(env.store, {
            readPartitionBase: () => Promise.reject(new Error("disk on fire")),
          }),
        },
      };
    },
  },
];

for (const [index, { reason, arrange }] of FALLBACKS.entries()) {
  Deno.test(`SqliteReadModel.recover: a recovery asked to be targeted runs in full and says why: ${reason} (${index}, swamp-club#4581)`, async () => {
    await withEnv(async (env) => {
      const { since, clock } = await interruptedCheckout(env);
      await writeUncommittedRow(env, "r12", 2);
      const arranged = await arrange(env, since) ?? {};
      const readModel = env.open({ clock, pageSize: 5, ...arranged.options });
      try {
        const { attributes } = await recoverWithSpan(readModel, {
          ...targetedOptions(arranged.since ?? since),
          ...arranged.recover,
        });
        assertEquals(attributes["path"], "full");
        assertEquals(attributes["fallback"], reason);
      } finally {
        await readModel.close();
      }
      const rows = env.catalogRows().map((row) => `${row[1]}@${row[2]}`);
      assert(!rows.includes("r12@2"), "the full rebuild dropped the row");
      assert(rows.includes("r12@1"));
    });
  });
}

for (const [index, { reason, arrange }] of FALLBACKS.entries()) {
  Deno.test(`SqliteReadModel.recover: with writes queued offline, a recovery that must run in full still does: ${reason} (${index}, swamp-club#5316)`, async () => {
    await withEnv(async (env) => {
      const { since, clock } = await interruptedCheckout(env);
      await writeUncommittedRow(env, "r12", 2);
      const arranged = await arrange(env, since) ?? {};
      const readModel = env.open({ clock, pageSize: 5, ...arranged.options });
      try {
        const { attributes } = await recoverWithSpan(readModel, {
          ...targetedOptions(arranged.since ?? since),
          markedInstances: [],
          pending: PendingWrites.of([{
            commit: modelCommit(90, [await savePut("queued", 1)], {
              txnId: "queued-1",
            }),
            unitId: "queued-unit",
            base: { seq: 0, txnId: undefined },
            sequence: 1,
            createdAt: 0,
            state: "offline",
          }]),
          ...arranged.recover,
        });
        assertEquals(attributes["path"], "full");
        assertEquals(attributes["fallback"], reason);
      } finally {
        await readModel.close();
      }
    });
  });
}

Deno.test("SqliteReadModel.recover: a full rebuild forgets every dirty name and the owed full recovery, so the next one is targeted (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    requireFullV3Recovery(env.repoDir);
    await writeUncommittedRow(env, "r12", 2);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const first = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(first.attributes["fallback"], "full_recovery_required");
      const next = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(next.attributes["path"], "targeted");
      assertEquals(next.attributes["dirty_names"], 0);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a refusal from serve during a targeted recovery is rethrown, never turned into a full rebuild (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    let cleared = 0;
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    const catalog = proxied(inner, {
      clear: (admits: (key: string) => boolean) => {
        cleared++;
        return inner.clear(admits);
      },
    });
    const readModel = env.open({
      clock,
      pageSize: 5,
      catalog,
      commitStore: proxied(env.store, {
        readPartitionBase: () =>
          Promise.reject(new ServeNotLeaderError(undefined, true)),
      }),
    });
    try {
      await assertRejects(
        () => readModel.recover("", targetedOptions(since)),
        ServeNotLeaderError,
      );
    } finally {
      await readModel.close();
    }
    assertEquals(cleared, 0);
  });
});

Deno.test("SqliteReadModel.recover: an interrupted writer after a long history over many models recovers one dirty name without the compacted base, the catalog clear or any other partition (swamp-club#4581)", async () => {
  await withEnv(async (env) => {
    const ids = Array.from(
      { length: 30 },
      (_, i) => `6f1c2a3b-4d5e-4f60-8a7b-${String(i).padStart(12, "0")}`,
    );
    const seqs = new Map<string, number>();
    for (let n = 0; n < 1_000; n++) {
      const id = ids[n % ids.length];
      const seq = (seqs.get(id) ?? 0) + 1;
      seqs.set(id, seq);
      await env.store.append(
        modelCommit(seq, await opsOfModel(id, `n${n % 7}`, seq), {
          partition: partitionOf({ kind: "model", type: MODEL_TYPE, id }),
          txnId: `w-${n}`,
        }),
      );
      if (n === 600) await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    }
    let readModel = env.open({ pageSize: 100 });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const since = Date.now() + 60_000;
    const expected = env.catalogRows();
    const writer = new CatalogStore(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    try {
      writer.remove("", MODEL_TYPE.normalized, ids[3], "n3");
    } finally {
      writer.close();
    }
    assert(env.catalogRows().length < expected.length);
    const partitionsRead = new Set<string>();
    let baseReads = 0;
    const store = proxied(env.store, {
      readCompactedBase: (
        ...args: Parameters<SqliteCommitStore["readCompactedBase"]>
      ) => {
        baseReads++;
        return env.store.readCompactedBase(...args);
      },
      readPartition: (
        ...args: Parameters<SqliteCommitStore["readPartition"]>
      ) => {
        partitionsRead.add(args[1].toString());
        return env.store.readPartition(...args);
      },
      readPartitionOfNames: (
        ...args: Parameters<SqliteCommitStore["readPartitionOfNames"]>
      ) => {
        partitionsRead.add(args[1].toString());
        return env.store.readPartitionOfNames(...args);
      },
    });
    let cleared = 0;
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    const catalog = proxied(inner, {
      clear: (admits: (key: string) => boolean) => {
        cleared++;
        return inner.clear(admits);
      },
    });
    readModel = env.open({
      commitStore: store,
      catalog,
      clock: () => new Date(since + 60_000),
      pageSize: 100,
    });
    try {
      const { attributes, spanNames } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["touched_names"], 1);
      assertEquals(attributes["touched_partitions"], 1);
      assert(!spanNames.includes("swamp.datastore.v3.readmodel.load_base"));
    } finally {
      await readModel.close();
    }
    assertEquals(baseReads, 0);
    assertEquals(partitionsRead.size, 1);
    assertEquals(cleared, 0);
    assertEquals(env.catalogRows(), expected);
  });
});

Deno.test("SqliteReadModel: a compacted base's keys the checkout's directories leave out are never written or catalogued (swamp-club#3691)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    await env.append(2, "", [await savePut("a", 2), versionOp("a", 2)]);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const local = env.contentPath("", "a", 2);
    await writeLocal(local, "local");
    const readModel = env.open({ checkout: ALPHA_CONFIG_ONLY });
    try {
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(local), "local");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
      assertEquals(env.catalogRows(), []);
      assert(
        (await liveKeys(readModel, "")).includes(dataKey("a", 2).toString()),
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: another checkout's upsert and delete of a name never reach a local-only catalog row (swamp-club#3691)", async () => {
  await withEnv(async (env) => {
    const stateDir = readModelStateDir(env.repoDir);
    await Deno.mkdir(stateDir, { recursive: true });
    const local = { ...(metadata("a", 1) as Record<string, unknown>) };
    local.id = crypto.randomUUID();
    const seeded = new CatalogStore(join(stateDir, CATALOG_V3_FILE));
    try {
      seeded.upsertNewVersion(
        catalogRow(
          "",
          MODEL_TYPE.normalized,
          MODEL_ID,
          DataMetadataSchema.parse(local),
        ),
      );
    } finally {
      seeded.close();
    }
    const before = env.catalogRows();
    assertEquals(before.length, 1);

    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    await env.append(2, "", [deleteVersion("a", 1)]);
    const readModel = env.open({
      checkout: { namespace: "", admits: datastoreKeyFilter(["config"], []) },
    });
    try {
      await readModel.catchUp(signal());
      assertEquals(env.catalogRows(), before);
    } finally {
      await readModel.close();
    }
  });
});

/**
 * Lists directories as HFS+ does: every name decomposed (NFD), and a path
 * spelled either way found, so the sweep walks into what it lists on every
 * filesystem.
 */
async function* decomposedReadDir(dir: string): AsyncIterable<Deno.DirEntry> {
  for await (const entry of Deno.readDir(dir.normalize("NFC"))) {
    yield { ...entry, name: entry.name.normalize("NFD") };
  }
}

Deno.test("SqliteReadModel.recover: a committed file whose name the filesystem lists decomposed is kept (swamp-club#3736)", async () => {
  await withEnv(async (env) => {
    const name = "café";
    await env.append(1, "", [await savePut(name, 1), versionOp(name, 1)]);
    const readModel = env.open({ readDir: decomposedReadDir });
    try {
      await readModel.catchUp(signal());
      const removed = await readModel.recover("", {
        since: 0,
        admits: datastoreKeyFilter(undefined, undefined),
        signal: signal(),
      });
      assertEquals(removed, []);
      assertEquals(
        await readOrAbsent(env.contentPath("", name, 1)),
        `${name}@1`,
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: puts back a file whose commit the checkout calls its own work, which a catch-up leaves alone (swamp-club#4257)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const asked: number[] = [];
    const readModel = env.open({
      holdsOwnWork: (commit) => {
        asked.push(commit.seq);
        return true;
      },
    });
    try {
      const path = env.contentPath("", "a", 1);
      await writeLocal(path, "dropped");
      await readModel.catchUp(signal());
      assertEquals(asked, [1]);
      assertEquals(await readOrAbsent(path), "dropped");

      await readModel.recover("", {
        since: 0,
        admits: datastoreKeyFilter(undefined, undefined),
        signal: signal(),
      });
      assertEquals(await readOrAbsent(path), "a@1");
      assertEquals(asked, [1]);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: an unowned file listed decomposed is kept when its composed key is filtered out, and removed when not (swamp-club#3736)", async () => {
  await withEnv(async (env) => {
    const kept = env.contentPath("", "café", 1);
    const swept = env.contentPath("", "plain", 1);
    await writeLocal(kept, "local");
    await writeLocal(swept, "dropped");
    const readModel = env.open({ readDir: decomposedReadDir });
    try {
      await readModel.catchUp(signal());
      const removed = await readModel.recover("", {
        since: 0,
        admits: (key) => !key.includes("café"),
        signal: signal(),
      });
      assertEquals(removed, [dataKey("plain", 1).toString()]);
      assertEquals(await readOrAbsent(kept), "local");
      assertEquals(await readOrAbsent(swept), undefined);
    } finally {
      await readModel.close();
    }
  });
});

for (const admitsAll of [false, true]) {
  Deno.test(`SqliteReadModel.recover: a key the checkout's directories keep local is neither written by the replay nor removed by the sweep, ${admitsAll ? "whatever filter the caller passes" : "with the checkout's own filter"} (swamp-club#3736)`, async () => {
    await withEnv(async (env) => {
      const committed = env.contentPath("", "a", 1);
      const uncommitted = env.contentPath("", "b", 1);
      await writeLocal(committed, "local");
      await writeLocal(uncommitted, "local");
      await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
      const checkout = {
        namespace: "",
        admits: datastoreKeyFilter(["config"], []),
      };
      const readModel = env.open({ checkout });
      try {
        await readModel.catchUp(signal());
        const removed = await readModel.recover("", {
          since: 0,
          // A caller admitting everything is still overruled by the
          // checkout's own filter, the check every replay makes.
          admits: admitsAll ? () => true : checkout.admits,
          signal: signal(),
        });
        assertEquals(removed, []);
        assertEquals(await readOrAbsent(committed), "local");
        assertEquals(await readOrAbsent(uncommitted), "local");
      } finally {
        await readModel.close();
      }
    });
  });
}

Deno.test("SqliteReadModel: a compacted base no longer showing a key the checkout now keeps local leaves its local file (swamp-club#3736)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const local = env.contentPath("", "a", 1);
    let readModel = env.open();
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(local), "a@1");
    await writeLocal(local, "local");
    await env.append(2, "", [deleteVersion("a", 1)]);
    await env.append(3, "", [await savePut("b", 1), versionOp("b", 1)]);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    readModel = env.open({
      checkout: { namespace: "", admits: datastoreKeyFilter(["config"], []) },
    });
    try {
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(local), "local");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: the reboot check leaves a removal it listed for a key the checkout now keeps local (swamp-club#3736)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    await env.append(2, "", [deleteVersion("a", 1)]);
    const local = env.contentPath("", "a", 1);
    let readModel = env.open({ bootIdentity: () => Promise.resolve("boot-1") });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(local), undefined);
    await writeLocal(local, "local");
    readModel = env.open({
      checkout: { namespace: "", admits: datastoreKeyFilter(["config"], []) },
      bootIdentity: () => Promise.resolve("boot-2"),
    });
    try {
      assertEquals((await readModel.catchUp(signal())).applied, 0);
      assertEquals(await readOrAbsent(local), "local");
    } finally {
      await readModel.close();
    }
  });
});

for (const net of [true, false]) {
  Deno.test(
    `SqliteReadModel.catchUp: its span counts the commits, files and chunks it applied, in a ${
      net ? "net" : "full"
    } replay (swamp-club#3803)`,
    async () => {
      await withEnv(async (env) => {
        const blob = await env.chunkStore.write(
          SOLO_NAMESPACE,
          new Uint8Array(20_000).fill(3),
          signal(),
        );
        await env.append(1, "", [
          await blobPut("a", 1, blob),
          versionOp("a", 1),
        ]);
        await env.append(2, "", [await savePut("b", 1), versionOp("b", 1)]);
        await env.append(3, "", [deleteVersion("a", 1)]);
        if (!net) {
          await writeLocal(
            join(v3CacheRoot(env.repoDir, ""), "data", "local"),
            "x",
          );
        }
        const readModel = env.open();
        try {
          await withCapturedSpans(async (spans) => {
            await readModel.catchUp(signal());
            const span = findSpan(
              spans,
              "swamp.datastore.v3.readmodel.catchup",
            );
            const plan = findSpan(
              spans,
              "swamp.datastore.v3.readmodel.net_plan",
            );
            assertEquals(span.attributes["swamp.datastore.v3.commits"], 3);
            assertEquals(span.attributes["swamp.datastore.v3.pages"], 1);
            assertEquals(
              plan.attributes["swamp.datastore.v3.writes_replaceable"],
              1,
            );
            if (net) {
              assertEquals(
                span.attributes["swamp.datastore.v3.files_written"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.chunks_fetched"],
                0,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.writes_skipped"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.chunked_writes_skipped"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.removals_skipped"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.superseded_bytes"],
                0,
              );
            } else {
              assertEquals(
                plan.attributes["swamp.datastore.v3.writes_kept_for_directory"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.files_written"],
                2,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.chunks_fetched"],
                1,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.chunk_bytes"],
                20_000,
              );
              assertEquals(
                span.attributes["swamp.datastore.v3.superseded_bytes"],
                20_000,
              );
            }
          });
        } finally {
          await readModel.close();
        }
      });
    },
  );
}

class GatedStorage extends MemoryStorage {
  readonly gate = Promise.withResolvers<void>();
  holding = false;
  reading = false;

  override async get(namespace: string, sha256: string, signal: AbortSignal) {
    if (this.holding) {
      this.reading = true;
      await this.gate.promise;
    }
    return await super.get(namespace, sha256, signal);
  }
}

async function withLstatsSeen<T>(
  fn: (seen: ReadonlySet<string>) => Promise<T>,
): Promise<T> {
  const deno = Deno as { lstat: typeof Deno.lstat };
  const original = deno.lstat;
  const seen = new Set<string>();
  deno.lstat = (path) => {
    seen.add(String(path));
    return original(path);
  };
  try {
    return await fn(seen);
  } finally {
    deno.lstat = original;
  }
}

Deno.test("SqliteReadModel.catchUp: a page resolves the next file's target while the file before it still reads its content", async () => {
  await withEnv(async (env) => {
    const storage = new GatedStorage();
    const chunkStore = new ChunkStore(storage);
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open({
      chunkStore,
      netReplay: false,
      writeBatch: () => new DurableWriteBatch({ sync: false }),
    });
    try {
      // inline content only: no chunk is read
      await readModel.catchUp(signal());
      const blob = await chunkStore.write(
        SOLO_NAMESPACE,
        new TextEncoder().encode("k as a blob"),
        signal(),
      );
      await env.append(2, "", [await blobPut("k", 1, blob), versionOp("k", 1)]);
      await env.append(3, "", [await savePut("m", 1), versionOp("m", 1)]);
      storage.holding = true;
      const m = env.contentPath("", "m", 1);
      // the first segment of m's path that is not there yet: .../m
      const mDir = dirname(dirname(m));
      await withLstatsSeen(async (seen) => {
        const caughtUp = readModel.catchUp(signal());
        try {
          await waitFor(() => storage.reading, "k reading its content");
          await waitFor(
            () => seen.has(mDir),
            "m's target resolved while k's content is still read",
          );
        } finally {
          storage.gate.resolve();
          await caughtUp;
        }
      });
      assertEquals(await readOrAbsent(m), "m@1");
      assertEquals(
        await readOrAbsent(env.contentPath("", "k", 1)),
        "k as a blob",
      );
    } finally {
      storage.gate.resolve();
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a put over a file an earlier put of the page is still writing, and a key under it, wait for that write before their targets resolve", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const making = env.contentPath("", "n", 1);
    const batch = new HeldWriteBatch(making);
    let drained = false;
    const readModel = env.open({
      netReplay: false,
      writeBatch: () => batch,
      onPoolDrain: () => {
        drained = true;
      },
    });
    try {
      await readModel.catchUp(signal());
      batch.started.length = 0;
      drained = false;
      const intent = modelIntent({ kind: "data.save", name: "n", version: 1 });
      await env.append(2, "", [await savePut("n", 1, "first")]);
      await env.append(3, "", [await savePut("n", 1, "second")]);
      // a file and a directory claiming one path: skipped once n is a file
      await env.append(4, "", [
        await putOp({
          intent,
          key: RecordKey.create(`${dataKey("n", 1).toString()}/under`),
          inline: base64("under"),
        }),
      ]);
      const caughtUp = readModel.catchUp(signal());
      try {
        await waitFor(() => drained, "the page waiting for n's first write");
        assertEquals(batch.started, [making]);
      } finally {
        batch.gate.resolve();
        await caughtUp;
      }
      assertEquals(batch.started, [making, making]);
      assertEquals(await readOrAbsent(making), "second");
    } finally {
      batch.gate.resolve();
      await readModel.close();
    }
  });
});

async function countingRealPaths(fn: () => Promise<unknown>): Promise<number> {
  const deno = Deno as { realPath: typeof Deno.realPath };
  const original = deno.realPath;
  let count = 0;
  deno.realPath = (path) => {
    count++;
    return original(path);
  };
  try {
    await fn();
  } finally {
    deno.realPath = original;
  }
  return count;
}

for (const base of [false, true]) {
  Deno.test(
    `SqliteReadModel.catchUp: ${
      base ? "a base load" : "a page"
    } of new versions real-paths each existing directory once and no new one (swamp-club#5122)`,
    async () => {
      await withEnv(async (env) => {
        const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
        let seq = 0;
        for (const name of names) {
          await env.append(++seq, "", [
            await savePut(name, 1),
            versionOp(name, 1),
          ]);
        }
        const options = {
          netReplay: false,
          writeBatch: () => new DurableWriteBatch({ sync: false }),
        };
        if (!base) {
          const first = env.open(options);
          try {
            await first.catchUp(signal());
          } finally {
            await first.close();
          }
        }
        for (const name of names) {
          await env.append(++seq, "", [
            await savePut(name, 2),
            versionOp(name, 2),
          ]);
        }
        if (base) await env.store.compactHistory(seq);
        const readModel = env.open(options);
        try {
          const calls = await countingRealPaths(() =>
            readModel.catchUp(signal())
          );
          // the cache root, the state directory and, on a page, each name's
          // directory already there: none per file or per new directory
          assertEquals(calls, 2 + (base ? 0 : names.length));
        } finally {
          await readModel.close();
        }
        for (const name of names) {
          assertEquals(
            await readOrAbsent(env.contentPath("", name, 2)),
            `${name}@2`,
          );
        }
      });
    },
  );
}

Deno.test("SqliteReadModel.catchUp: a base load writes its inline and small chunked files through the write pool (swamp-club#5103)", async () => {
  await withEnv(async (env) => {
    const blob = await env.chunkStore.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(7),
      signal(),
    );
    await env.append(1, "", [await blobPut("a", 1, blob), versionOp("a", 1)]);
    await env.append(2, "", [await savePut("b", 1), versionOp("b", 1)]);
    await env.store.compactHistory(2);
    const readModel = env.open({
      bootIdentity: () => Promise.resolve("boot-1"),
    });
    try {
      await withCapturedSpans(async (spans) => {
        await readModel.catchUp(signal());
        const load = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
        const pooled = Number(
          load.attributes["swamp.datastore.v3.writes_pooled"],
        );
        const writes = Number(
          load.attributes["swamp.datastore.v3.base_writes"],
        );
        assertEquals(writes > 0, true);
        assertEquals(pooled, writes, "every base write went through the pool");
      });
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), "b@1");
  });
});

for (const net of [true, false]) {
  Deno.test(
    `SqliteReadModel.catchUp: a fresh checkout ${
      net ? "leaves off disk" : "writes"
    } each base file the tail after a compacted base removes (swamp-club#3916)`,
    async () => {
      await withEnv(async (env) => {
        const blob = await env.chunkStore.write(
          SOLO_NAMESPACE,
          new Uint8Array(20_000).fill(5),
          signal(),
        );
        await env.append(1, "", [
          await blobPut("a", 1, blob),
          versionOp("a", 1),
        ]);
        await env.append(2, "", [await savePut("b", 1), versionOp("b", 1)]);
        await env.store.compactHistory(2);
        await env.append(3, "", [deleteVersion("a", 1)]);
        await env.append(4, "", [await savePut("c", 1), versionOp("c", 1)]);
        // a two-commit tail is below the base net threshold, which this test is not about
        const readModel = env.open({ netReplay: net, baseNetMinCommits: 0 });
        try {
          await withCapturedSpans(async (spans) => {
            await readModel.catchUp(signal());
            const load = findSpan(
              spans,
              "swamp.datastore.v3.readmodel.catchup",
            );
            assertEquals(load.attributes["swamp.datastore.v3.base_writes"], 2);
            if (net) {
              assertEquals(
                load.attributes["swamp.datastore.v3.base_writes_skipped"],
                1,
              );
              assertEquals(
                load.attributes[
                  "swamp.datastore.v3.base_chunked_writes_skipped"
                ],
                1,
              );
              assertEquals(
                load.attributes["swamp.datastore.v3.chunks_fetched"],
                0,
              );
              assertEquals(
                load.attributes["swamp.datastore.v3.removals_skipped"],
                1,
              );
            } else {
              assertEquals(
                load.attributes["swamp.datastore.v3.base_writes_skipped"],
                undefined,
              );
              assertEquals(
                load.attributes["swamp.datastore.v3.chunks_fetched"],
                1,
              );
            }
          });
          assertEquals(
            await readOrAbsent(env.contentPath("", "a", 1)),
            undefined,
          );
          assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), "b@1");
          assertEquals(await readOrAbsent(env.contentPath("", "c", 1)), "c@1");
        } finally {
          await readModel.close();
        }
      });
    },
  );
}

Deno.test({
  name:
    "SqliteReadModel.recover: the replay keeps a file that already holds its committed inline bytes, and rewrites one that does not (swamp-club#3893)",
  // Windows reports no link counts, and file symlinks need a privilege.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withEnv(async (env) => {
      const names = ["a", "b", "c", "d"];
      await env.append(
        1,
        "",
        [
          ...await Promise.all(names.map((name) => savePut(name, 1))),
          ...names.map((name) => versionOp(name, 1)),
        ] as Op[],
      );
      const readModel = env.open();
      try {
        await readModel.catchUp(signal());
        await Deno.writeTextFile(env.contentPath("", "b", 1), "uncommitted");
        const c = env.contentPath("", "c", 1);
        const elsewhere = `${c}.elsewhere`;
        await Deno.writeTextFile(elsewhere, "c@1");
        await Deno.remove(c);
        await Deno.symlink(elsewhere, c, { type: "file" });
        const d = env.contentPath("", "d", 1);
        const linked = `${d}.linked`;
        await Deno.link(d, linked);
        await withCapturedSpans(async (spans) => {
          await readModel.recover("", {
            since: 0,
            admits: datastoreKeyFilter(undefined, undefined),
            signal: signal(),
          });
          const span = findSpan(spans, "swamp.datastore.v3.readmodel.recover");
          assertEquals(span.attributes["swamp.datastore.v3.writes_kept"], 1);
          assertEquals(span.attributes["swamp.datastore.v3.files_written"], 3);
        });
        for (const name of names) {
          assertEquals(
            await readOrAbsent(env.contentPath("", name, 1)),
            `${name}@1`,
          );
        }
        assertEquals((await Deno.lstat(c)).isSymlink, false);
        assertEquals((await Deno.lstat(d)).nlink, 1);
      } finally {
        await readModel.close();
      }
    });
  },
});

async function foldsSpellings(dir: string): Promise<boolean> {
  await Deno.mkdir(dir, { recursive: true });
  const name = "oracle-é";
  await Deno.writeTextFile(join(dir, name), "");
  try {
    for (const spelling of [name.toUpperCase(), name.normalize("NFD")]) {
      try {
        await Deno.lstat(join(dir, spelling));
        return true;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    return false;
  } finally {
    await Deno.remove(join(dir, name));
  }
}

// case-sensitive APFS still folds normalization, so this checks case alone
function foldsCase(dir: string): Promise<boolean> {
  return reachesAs(dir, "oracle-case", "ORACLE-CASE");
}

/**
 * Whether the filesystem holding `dir` reaches a file under the decomposed
 * spelling of its name. NTFS folds case but not normalization, so this is
 * the oracle for keys that differ only in normalization.
 */
async function foldsNormalization(dir: string): Promise<boolean> {
  await Deno.mkdir(dir, { recursive: true });
  const name = "oracle-é";
  await Deno.writeTextFile(join(dir, name), "");
  try {
    await Deno.lstat(join(dir, name.normalize("NFD")));
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return false;
  } finally {
    await Deno.remove(join(dir, name));
  }
}

async function catchUpAttributes(
  readModel: SqliteReadModel,
): Promise<Record<string, unknown>> {
  let attributes: Record<string, unknown> = {};
  await withCapturedSpans(async (spans) => {
    await readModel.catchUp(signal());
    attributes = findSpan(spans, "swamp.datastore.v3.readmodel.catchup")
      .attributes;
  });
  return attributes;
}

const ALIASED = "swamp.datastore.v3.aliased_skipped";

function dataTombstone(name: string, version: number): Op {
  return tombstoneOp({
    intent: modelIntent({ kind: "data.delete", name, version }),
    key: dataKey(name, version),
  });
}

const FORCED_MODES: readonly (SpellingFolding | undefined)[] = [
  undefined,
  "canonical",
  "list",
];

for (const spellingFolding of FORCED_MODES) {
  const mode = spellingFolding ?? "probed";

  Deno.test(`SqliteReadModel: a tombstone of a key nothing owns leaves a file another spelling of the key reaches (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("vpc", 1), versionOp("vpc", 1)]);
      await env.append(2, "", [dataTombstone("VPC", 1)]);
      const readModel = env.open({ spellingFolding });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 1)),
          "vpc@1",
        );
        const folds = await foldsSpellings(v3CacheRoot(env.repoDir, ""));
        assertEquals(attributes[ALIASED], folds ? 1 : undefined);
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a put of a key nothing owns does not overwrite a file another spelling of the key reaches (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("vpc", 1), versionOp("vpc", 1)]);
      await env.append(2, "", [await savePut("VPC", 1, "forged")]);
      const readModel = env.open({ spellingFolding });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 1)),
          "vpc@1",
        );
        const folds = await foldsSpellings(v3CacheRoot(env.repoDir, ""));
        assertEquals(attributes[ALIASED], folds ? 1 : undefined);
        if (!folds) {
          assertEquals(
            await readOrAbsent(env.contentPath("", "VPC", 1)),
            "forged",
          );
        }
        const live = await liveKeys(readModel, "");
        assert(live.includes(dataKey("VPC", 1).toString()));
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a put of a decomposed spelling of a key nothing owns does not overwrite the composed spelling's file (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      const composed = "café";
      const decomposed = composed.normalize("NFD");
      await env.append(1, "", [
        await savePut(composed, 1),
        versionOp(composed, 1),
      ]);
      await env.append(2, "", [await savePut(decomposed, 1, "forged")]);
      const readModel = env.open({ spellingFolding });
      try {
        await readModel.catchUp(signal());
        assertEquals(
          await readOrAbsent(env.contentPath("", composed, 1)),
          `${composed}@1`,
        );
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a key that owns its file is written through another spelling of its directory (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("VPC", 1), versionOp("VPC", 1)]);
      await env.append(2, "", [await savePut("vpc", 2), versionOp("vpc", 2)]);
      await env.append(3, "", [await savePut("vpc", 2, "second")]);
      // In full, so vpc@2's first file is on disk when the second put lands.
      const readModel = env.open({ spellingFolding, netReplay: false });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 2)),
          "second",
        );
        assertEquals(
          await readOrAbsent(env.contentPath("", "VPC", 1)),
          "VPC@1",
        );
        assertEquals(attributes[ALIASED], undefined);
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a recovery replay gives back ownership of a key written through another spelling of its directory (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("VPC", 1), versionOp("VPC", 1)]);
      await env.append(2, "", [await savePut("vpc", 2), versionOp("vpc", 2)]);
      const first = env.open({ spellingFolding });
      try {
        await first.catchUp(signal());
      } finally {
        await first.close();
      }
      const replay = env.open({
        spellingFolding,
        stateDir: join(dirname(env.repoDir), "recovered-state"),
        netReplay: false,
      });
      try {
        const attributes = await catchUpAttributes(replay);
        assertEquals(attributes[ALIASED], undefined);
        await env.append(3, "", [dataTombstone("vpc", 2)]);
        await replay.catchUp(signal());
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 2)),
          undefined,
        );
        assertEquals(
          await readOrAbsent(env.contentPath("", "VPC", 1)),
          "VPC@1",
        );
      } finally {
        await replay.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a put of another spelling in the same commit does not overwrite the key's file (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [
        await savePut("vpc", 1),
        versionOp("vpc", 1),
        await savePut("VPC", 1, "forged"),
      ]);
      const readModel = env.open({ spellingFolding });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 1)),
          "vpc@1",
        );
        const folds = await foldsSpellings(v3CacheRoot(env.repoDir, ""));
        assertEquals(attributes[ALIASED], folds ? 1 : undefined);
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a key whose own tombstone removed its file neither overwrites nor removes another spelling's file (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("VPC", 1), versionOp("VPC", 1)]);
      await env.append(2, "", [dataTombstone("VPC", 1)]);
      await env.append(3, "", [await savePut("vpc", 1), versionOp("vpc", 1)]);
      await env.append(4, "", [await savePut("VPC", 1, "forged")]);
      const readModel = env.open({ spellingFolding, netReplay: false });
      try {
        await readModel.catchUp(signal());
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 1)),
          "vpc@1",
        );
        await env.append(5, "", [dataTombstone("VPC", 1)]);
        await readModel.catchUp(signal());
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 1)),
          "vpc@1",
        );
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a key spelt as the disk spells a file another spelling owns neither overwrites nor removes it (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("VPC", 1), versionOp("VPC", 1)]);
      await env.append(2, "", [await savePut("vpc", 2), versionOp("vpc", 2)]);
      await env.append(3, "", [await savePut("VPC", 2, "forged")]);
      await env.append(4, "", [dataTombstone("VPC", 2)]);
      const readModel = env.open({ spellingFolding, netReplay: false });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", "vpc", 2)),
          "vpc@2",
        );
        const folds = await foldsSpellings(v3CacheRoot(env.repoDir, ""));
        assertEquals(attributes[ALIASED], folds ? 2 : undefined);
      } finally {
        await readModel.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a recovery replay over the files on disk keeps what an incremental catch-up kept (${mode}, swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("vpc", 1), versionOp("vpc", 1)]);
      await env.append(2, "", [await savePut("VPC", 1, "forged")]);
      await env.append(3, "", [dataTombstone("VPC", 1)]);
      const first = env.open({ spellingFolding });
      try {
        await first.catchUp(signal());
      } finally {
        await first.close();
      }
      const after = await readOrAbsent(env.contentPath("", "vpc", 1));
      assertEquals(after, "vpc@1");
      const replay = env.open({
        spellingFolding,
        stateDir: join(dirname(env.repoDir), "recovered-state"),
        netReplay: false,
      });
      try {
        await replay.catchUp(signal());
        assertEquals(await readOrAbsent(env.contentPath("", "vpc", 1)), after);
      } finally {
        await replay.close();
      }
    });
  });

  Deno.test(`SqliteReadModel: a net replay of spellings that alias leaves what a full replay leaves (${mode}, swamp-club#3939)`, async () => {
    const outcomes: unknown[] = [];
    for (const netReplay of [true, false]) {
      await withEnv(async (env) => {
        await env.append(1, "", [
          await savePut("vpc", 1, "a"),
          versionOp("vpc", 1),
        ]);
        await env.append(2, "", [await savePut("VPC", 1, "forged")]);
        await env.append(3, "", [await savePut("vpc", 1, "b")]);
        const readModel = env.open({ spellingFolding, netReplay });
        try {
          const attributes = await catchUpAttributes(readModel);
          outcomes.push([
            await readOrAbsent(env.contentPath("", "vpc", 1)),
            await readOrAbsent(env.contentPath("", "VPC", 1)),
            attributes[ALIASED],
          ]);
        } finally {
          await readModel.close();
        }
      });
    }
    assertEquals(outcomes[0], outcomes[1]);
  });
}

if (Deno.build.os !== "windows") {
  Deno.test("SqliteReadModel: a key reached through a symlinked directory is not taken for another spelling (swamp-club#3939)", async () => {
    const outcomes: unknown[] = [];
    for (const spellingFolding of ["off", "canonical", "list"] as const) {
      await withEnv(async (env) => {
        await env.append(1, "", [await savePut("vpc", 1, "old")]);
        const link = dirname(dirname(env.contentPath("", "vpc", 1)));
        const real = join(dirname(link), "real");
        await writeLocal(join(real, "1", "raw"), "old");
        await Deno.symlink(real, link, { type: "dir" });
        await env.append(2, "", [await savePut("vpc", 1, "new")]);
        const readModel = env.open({ spellingFolding, netReplay: false });
        try {
          const attributes = await catchUpAttributes(readModel);
          outcomes.push([
            await readOrAbsent(join(real, "1", "raw")),
            attributes[ALIASED],
          ]);
        } finally {
          await readModel.close();
        }
      });
    }
    assertEquals(outcomes[1], outcomes[0]);
    assertEquals(outcomes[2], outcomes[0]);
  });
}

Deno.test("SqliteReadModel: a full replay over files spelt as their keys lists no directory unless the mode is list, and each at most once a page (swamp-club#3939)", async () => {
  const ITEMS = 50;
  for (const spellingFolding of ["off", "canonical", "list"] as const) {
    await withEnv(async (env) => {
      const ops: Op[] = [];
      for (let i = 0; i < ITEMS; i++) {
        ops.push(await savePut(`item-${i}`, 1), versionOp(`item-${i}`, 1));
      }
      await env.append(1, "", ops);
      const first = env.open({ spellingFolding: "off" });
      try {
        await first.catchUp(signal());
      } finally {
        await first.close();
      }
      const listed: string[] = [];
      const replay = env.open({
        spellingFolding,
        stateDir: join(dirname(env.repoDir), "recovered-state"),
        netReplay: false,
        readDir: (dir) => {
          listed.push(dir);
          return Deno.readDir(dir);
        },
      });
      try {
        await replay.catchUp(signal());
      } finally {
        await replay.close();
      }
      if (spellingFolding === "list") {
        const root = v3CacheRoot(env.repoDir, "");
        const dirs = new Set<string>();
        for (let i = 0; i < ITEMS; i++) {
          const segments = dataKey(`item-${i}`, 1).toString().split("/");
          for (let depth = 0; depth < segments.length; depth++) {
            dirs.add(join(root, ...segments.slice(0, depth)));
          }
        }
        assertEquals(listed.toSorted(), [...dirs].toSorted());
      } else {
        assertEquals(listed, []);
      }
    });
  }
});

Deno.test("SqliteReadModel: a recovery replay where names are listed decomposed gives back a composed key its own file (swamp-club#3939)", async () => {
  await withEnv(async (env) => {
    const name = "caf\u00e9";
    await env.append(1, "", [await savePut(name, 1), versionOp(name, 1)]);
    const first = env.open();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    // As on HFS+, which lists every name decomposed and whose realPath
    // the probe cannot trust.
    const replay = env.open({
      spellingFolding: "list",
      readDir: decomposedReadDir,
      stateDir: join(dirname(env.repoDir), "recovered-state"),
      netReplay: false,
    });
    try {
      const attributes = await catchUpAttributes(replay);
      assertEquals(attributes[ALIASED], undefined);
      await env.append(2, "", [dataTombstone(name, 1)]);
      await replay.catchUp(signal());
      assertEquals(await readOrAbsent(env.contentPath("", name, 1)), undefined);
    } finally {
      await replay.close();
    }
  });
});

async function readModelWarnings(fn: () => Promise<void>): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["swamp", "datastore", "read-model"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
  }
  return records.map((record) => record.message.map(String).join(""));
}

for (const tombstone of [false, true]) {
  const change = tombstone ? "tombstone" : "put";
  Deno.test(`SqliteReadModel: in list mode a ${change} of a key no listed name matches is skipped, warned about and counted (swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      const stray = env.contentPath("", "stray", 1);
      await writeLocal(stray, "on disk");
      await env.append(1, "", [await savePut("other", 1)]);
      await env.append(2, "", [
        tombstone ? dataTombstone("stray", 1) : await savePut("stray", 1),
      ]);
      const readModel = env.open({
        spellingFolding: "list",
        netReplay: false,
        readDir: async function* (dir) {
          for await (const entry of Deno.readDir(dir)) {
            if (entry.name !== "stray") yield entry;
          }
        },
      });
      try {
        let attributes: Record<string, unknown> = {};
        const warnings = await readModelWarnings(async () => {
          attributes = await catchUpAttributes(readModel);
        });
        assertEquals(attributes[ALIASED], 1);
        assert(
          warnings.some((message) =>
            message.includes(dataKey("stray", 1).toString()) &&
            message.includes("reaches another key's file")
          ),
          `no aliased-spelling warning in ${JSON.stringify(warnings)}`,
        );
        assertEquals(await readOrAbsent(stray), "on disk");
        assertEquals(
          await readOrAbsent(env.contentPath("", "other", 1)),
          "other@1",
        );
      } finally {
        await readModel.close();
      }
    });
  });
}

Deno.test("SqliteReadModel: in list mode a directory a write adds in a page is seen by a later change of another spelling in the same page (swamp-club#3939)", async () => {
  await withEnv(async (env) => {
    await writeLocal(env.contentPath("", "abc", 1), "on disk");
    await env.append(1, "", [await savePut("abc", 1)]);
    await env.append(2, "", [await savePut("vpc", 2), versionOp("vpc", 2)]);
    await env.append(3, "", [await savePut("VPC", 2, "forged")]);
    const listed: string[] = [];
    const readModel = env.open({
      spellingFolding: "list",
      netReplay: false,
      readDir: (dir) => {
        listed.push(dir);
        return Deno.readDir(dir);
      },
    });
    try {
      const attributes = await catchUpAttributes(readModel);
      assertEquals(attributes["swamp.datastore.v3.pages"], 1);
      assert(listed.length > 0, "abc@1's put listed the directories");
      assertEquals(await readOrAbsent(env.contentPath("", "vpc", 2)), "vpc@2");
      const folds = await foldsSpellings(v3CacheRoot(env.repoDir, ""));
      assertEquals(attributes[ALIASED], folds ? 1 : undefined);
    } finally {
      await readModel.close();
    }
  });
});

for (const tombstone of [false, true]) {
  const change = tombstone ? "tombstone" : "put";
  Deno.test(`SqliteReadModel: where names are listed decomposed, a ${change} of a decomposed key leaves its composed twin's file (swamp-club#3939)`, async () => {
    await withEnv(async (env) => {
      const composed = "caf\u00e9";
      const decomposed = composed.normalize("NFD");
      await env.append(1, "", [
        await savePut(composed, 1),
        versionOp(composed, 1),
      ]);
      await env.append(2, "", [
        tombstone
          ? dataTombstone(decomposed, 1)
          : await savePut(decomposed, 1, "forged"),
      ]);
      // As on HFS+, which lists every name decomposed and whose realPath
      // the probe cannot trust.
      const readModel = env.open({
        spellingFolding: "list",
        readDir: decomposedReadDir,
        netReplay: false,
      });
      try {
        const attributes = await catchUpAttributes(readModel);
        assertEquals(
          await readOrAbsent(env.contentPath("", composed, 1)),
          `${composed}@1`,
        );
        const folds = await foldsNormalization(v3CacheRoot(env.repoDir, ""));
        assertEquals(attributes[ALIASED], folds ? 1 : undefined);
      } finally {
        await readModel.close();
      }
    });
  });
}

const FOLLOWER_SEQS = [2, 5, 9];

async function appendGapped(env: Env): Promise<string[]> {
  for (const seq of FOLLOWER_SEQS) {
    await env.append(seq, "", [await savePut("a", seq), versionOp("a", seq)]);
  }
  return FOLLOWER_SEQS.map((seq) => dataKey("a", seq).toString());
}

Deno.test("SqliteReadModel follower: catchUp applies gapped commits (swamp-club#3985)", async () => {
  await withEnv(async (env) => {
    const keys = await appendGapped(env);
    const readModel = env.open({ follower: true });
    try {
      await readModel.catchUp(signal());
      const live = await liveKeys(readModel, "");
      for (const key of keys) assert(live.includes(key), key);
      for (const seq of FOLLOWER_SEQS) {
        assertEquals(
          await readOrAbsent(env.contentPath("", "a", seq)),
          `a@${seq}`,
        );
      }
      await env.append(14, "", [await savePut("a", 14), versionOp("a", 14)]);
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(env.contentPath("", "a", 14)), "a@14");
    } finally {
      await readModel.close();
    }
  }, { follower: true });
});

Deno.test("SqliteReadModel follower: catchUpPartition reads past the gaps", async () => {
  await withEnv(async (env) => {
    const keys = await appendGapped(env);
    const readModel = env.open({ follower: true });
    try {
      const result = await readModel.catchUpPartition(
        "",
        modelPartition(),
        signal(),
      );
      assertEquals(result.applied, FOLLOWER_SEQS.length);
      await env.append(11, "", [await savePut("a", 11), versionOp("a", 11)]);
      assertEquals(
        (await readModel.catchUpPartition("", modelPartition(), signal()))
          .applied,
        1,
      );
      await readModel.catchUp(signal());
      const live = await liveKeys(readModel, "");
      for (const key of [...keys, dataKey("a", 11).toString()]) {
        assert(live.includes(key), key);
      }
    } finally {
      await readModel.close();
    }
  }, { follower: true });
});

Deno.test("SqliteReadModel.catchUp: a page that fails after a pooled removal keeps the commits before it with the directories they emptied cleaned", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      const versionDir = dirname(env.contentPath("", "a", 1));
      assertEquals(await exists(versionDir), true);
      await env.append(2, "", [
        deleteVersion("a", 1),
        tombstoneOp({
          intent: modelIntent({ kind: "data.delete", name: "a", version: 1 }),
          key: RecordKey.create(
            `data/${MODEL_TYPE.normalized}/${MODEL_ID}/a/1/metadata.yaml`,
          ),
        }),
      ]);
      // a gap a solo read model refuses, after commit 2 in the same page
      await env.append(4, "", [await savePut("b", 4), versionOp("b", 4)]);
      await assertRejects(
        () => readModel.catchUp(signal()),
        ReadModelApplyError,
      );
      assertEquals(await exists(versionDir), false);
      assertEquals(await exists(dirname(versionDir)), false);
    } finally {
      await readModel.close();
    }
  }, { follower: true });
});

Deno.test("SqliteReadModel.catchUp: a tail that removes many versions probes each removed path a bounded number of times", async () => {
  const names = 40;
  await withEnv(async (env) => {
    const saves: Op[] = [];
    for (let i = 0; i < names; i++) {
      saves.push(await savePut(`n${i}`, 1), versionOp(`n${i}`, 1));
    }
    await env.append(1, "", saves);
    const readModel = env.open({ spellingFolding: "off" });
    try {
      await readModel.catchUp(signal());
      const removals: Op[] = [];
      for (let i = 0; i < names; i++) {
        removals.push(
          deleteVersion(`n${i}`, 1),
          tombstoneOp({
            intent: modelIntent({
              kind: "data.delete",
              name: `n${i}`,
              version: 1,
            }),
            key: RecordKey.create(
              `data/${MODEL_TYPE.normalized}/${MODEL_ID}/n${i}/1/metadata.yaml`,
            ),
          }),
        );
      }
      await env.append(2, "", removals);
      let lstats = 0;
      await withCapturedSpans(async (spans) => {
        await readModel.catchUp(signal());
        lstats = Number(
          findSpan(spans, "swamp.datastore.v3.readmodel.catchup")
            .attributes["swamp.datastore.v3.path_lstats"],
        );
      });
      // a removal forgets only its own facts, so lstats grow with removals
      assert(lstats <= 4 * names * 2, `${lstats} lstats`);
      assertEquals(await exists(dirname(env.contentPath("", "n0", 1))), false);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a full rebuild's removals each forget a bounded part of the path cache, however much the rebuild wrote", async () => {
  // the cache a rebuild fills is large, so a removal must not scan all of it
  const names = 300;
  await withEnv(async (env) => {
    const saves: Op[] = [];
    for (let i = 0; i < names; i++) {
      saves.push(
        await savePut(`n${i}`, 1),
        versionOp(`n${i}`, 1),
        await savePut(`n${i}`, 2),
        versionOp(`n${i}`, 2),
      );
    }
    await env.append(1, "", saves);
    const removals: Op[] = [];
    for (let i = 0; i < names; i++) {
      removals.push(
        deleteVersion(`n${i}`, 1),
        tombstoneOp({
          intent: modelIntent({
            kind: "data.delete",
            name: `n${i}`,
            version: 1,
          }),
          key: RecordKey.create(
            `data/${MODEL_TYPE.normalized}/${MODEL_ID}/n${i}/1/metadata.yaml`,
          ),
        }),
      );
    }
    await env.append(2, "", removals);
    const readModel = env.open({ spellingFolding: "off" });
    try {
      await readModel.catchUp(signal());
      let scanned = 0;
      let forgotten = 0;
      await withCapturedSpans(async (spans) => {
        await readModel.recover("", {
          since: 0,
          admits: () => true,
          signal: signal(),
          entry: "interrupted_writer",
        });
        const attributes =
          findSpan(spans, "swamp.datastore.v3.readmodel.recover").attributes;
        scanned = Number(
          attributes["swamp.datastore.v3.path_forget_scanned"] ?? 0,
        );
        forgotten = Number(
          attributes["swamp.datastore.v3.path_dirs_forgotten"] ?? 0,
        );
      });
      assert(
        scanned <= 64 * Math.max(1, forgotten),
        `${scanned} cache entries scanned to forget ${forgotten} directories`,
      );
      assertEquals(await exists(dirname(env.contentPath("", "n0", 1))), false);
      assertEquals(await exists(env.contentPath("", "n0", 2)), true);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: a solo read model still refuses a gap", async () => {
  await withEnv(async (env) => {
    await appendGapped(env);
    const readModel = env.open();
    try {
      const error = await assertRejects(
        () => readModel.catchUp(signal()),
        ReadModelApplyError,
      );
      assertStringIncludes(error.message, "next commit must be seq 1");
    } finally {
      await readModel.close();
    }
  }, { follower: true });
});

Deno.test("SqliteReadModel: recordsChanged is told the keys each applied page wrote or removed, and its failure never fails the catch-up (swamp-club#3985)", async () => {
  await withEnv(async (env) => {
    const told: [string, string[]][] = [];
    let fail = false;
    const readModel = env.open({
      recordsChanged: (namespace, keys) => {
        told.push([namespace, [...keys]]);
        return fail
          ? Promise.reject(new Error("index unwritable"))
          : Promise.resolve();
      },
    });
    try {
      const key = dataKey("a", 1).toString();
      await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
      await readModel.catchUp(signal());
      assertEquals(told, [["", [key]]]);

      await readModel.catchUp(signal());
      assertEquals(told.length, 1);

      fail = true;
      await env.append(2, "", [deleteVersion("a", 1)]);
      await readModel.catchUp(signal());
      assertEquals(told.at(-1), ["", [key]]);
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test({
  name:
    "SqliteReadModel: in list mode a directory that cannot be listed does not stop the catch-up; the key is checked by its own spelling (swamp-club#4277)",
  // chmod 300 has no meaning on Windows
  ignore: Deno.build.os === "windows",
  async fn() {
    await withEnv(async (env) => {
      const path = env.contentPath("", "locked", 1);
      await writeLocal(path, "on disk");
      const locked = dirname(dirname(path));
      await env.append(1, "", [await savePut("locked", 1)]);
      await env.append(2, "", [await savePut("other", 1)]);
      const readModel = env.open({ spellingFolding: "list", netReplay: false });
      // deletable and enterable, but not listable
      await Deno.chmod(locked, 0o300);
      try {
        const warnings = await readModelWarnings(async () => {
          await readModel.catchUp(signal());
        });
        assertEquals(await readOrAbsent(path), "locked@1");
        assertEquals(
          await readOrAbsent(env.contentPath("", "other", 1)),
          "other@1",
        );
        assert(
          warnings.some((message) =>
            message.includes(locked) && message.includes("cannot be listed")
          ),
          `no unlistable-directory warning in ${JSON.stringify(warnings)}`,
        );
      } finally {
        await Deno.chmod(locked, 0o755);
        await readModel.close();
      }
    });
  },
});

Deno.test("SqliteReadModel: in list mode a directory removed before it is listed does not stop the catch-up (swamp-club#4277)", async () => {
  await withEnv(async (env) => {
    const path = env.contentPath("", "gone", 1);
    await writeLocal(path, "on disk");
    await env.append(1, "", [await savePut("gone", 1)]);
    await env.append(2, "", [await savePut("other", 1)]);
    const vanished = dirname(path);
    const readModel = env.open({
      spellingFolding: "list",
      netReplay: false,
      // gone between the key guard's walk and its listing
      readDir: (dir) => {
        if (dir === vanished) {
          return {
            [Symbol.asyncIterator]: () => ({
              next: () =>
                Promise.reject(new Deno.errors.NotFound(`readdir '${dir}'`)),
            }),
          };
        }
        return Deno.readDir(dir);
      },
    });
    try {
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(path), "gone@1");
      assertEquals(
        await readOrAbsent(env.contentPath("", "other", 1)),
        "other@1",
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: in list mode on a root that keeps case-variant keys apart, a replay restores each key's own file and reports no alias (swamp-club#4277)", async () => {
  await withEnv(async (env) => {
    const root = v3CacheRoot(env.repoDir, "");
    // only a filesystem that keeps both spellings apart holds both files
    if (await foldsCase(root)) return;
    await env.append(1, "", [await savePut("vpc", 1), versionOp("vpc", 1)]);
    await env.append(2, "", [await savePut("VPC", 1), versionOp("VPC", 1)]);
    const first = env.open({ spellingFolding: "list", netReplay: false });
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    // stands in for a writer killed mid-command
    await Deno.writeTextFile(env.contentPath("", "VPC", 1), "dirty");
    await Deno.remove(
      join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
    );
    const again = env.open({ spellingFolding: "list", netReplay: false });
    try {
      const attributes = await catchUpAttributes(again);
      assertEquals(attributes[ALIASED], undefined);
      assertEquals(await readOrAbsent(env.contentPath("", "VPC", 1)), "VPC@1");
      assertEquals(await readOrAbsent(env.contentPath("", "vpc", 1)), "vpc@1");
    } finally {
      await again.close();
    }
  });
});

for (const [owner, alias] of [["vpcσ", "vpcς"], ["ſvpc", "svpc"]]) {
  for (const spellingFolding of FORCED_MODES) {
    const mode = spellingFolding ?? "probed";
    Deno.test(`SqliteReadModel: a put of ${alias}, which a case-insensitive filesystem folds with ${owner} though lower-casing does not, does not overwrite ${owner}'s file (${mode}, swamp-club#4277)`, async () => {
      await withEnv(async (env) => {
        await env.append(1, "", [
          await savePut(owner, 1),
          versionOp(owner, 1),
        ]);
        await env.append(2, "", [await savePut(alias, 1, "forged")]);
        const readModel = env.open({ spellingFolding, netReplay: false });
        try {
          const attributes = await catchUpAttributes(readModel);
          const folds = await reachesAs(
            v3CacheRoot(env.repoDir, ""),
            owner,
            alias,
          );
          assertEquals(
            await readOrAbsent(env.contentPath("", owner, 1)),
            `${owner}@1`,
          );
          assertEquals(attributes[ALIASED], folds ? 1 : undefined);
        } finally {
          await readModel.close();
        }
      });
    });
  }
}

async function reachesAs(
  dir: string,
  name: string,
  as: string,
): Promise<boolean> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, name), "");
  try {
    await Deno.lstat(join(dir, as));
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    return false;
  } finally {
    await Deno.remove(join(dir, name));
  }
}

class PrefetchRecorder extends MemoryStorage {
  readonly prefetched: string[][] = [];
  prefetch(
    _namespace: string,
    hashes: readonly string[],
    _signal: AbortSignal,
  ): Promise<void> {
    this.prefetched.push([...hashes]);
    return Promise.resolve();
  }
}

function hashesOf(ref: BlobRef): string[] {
  return (ref.parts ?? [{ sha256: ref.sha256 }]).map((part) => part.sha256);
}

Deno.test("SqliteReadModel.catchUp: a replay fetches the chunks it writes together, never one a later write of the key replaces (swamp-club#4457)", async () => {
  await withEnv(async (env) => {
    const storage = new PrefetchRecorder();
    const chunks = new ChunkStore(storage);
    const blob = (fill: number) =>
      chunks.write(SOLO_NAMESPACE, new Uint8Array(20_000).fill(fill), signal());
    const first = await blob(1);
    const rewritten = await blob(2);
    const b = await blob(3);
    const c = await blob(4);
    await env.append(1, "", [await blobPut("a", 1, first), versionOp("a", 1)]);
    await env.append(2, "", [await blobPut("a", 1, rewritten)]);
    await env.append(3, "", [
      await blobPut("b", 1, b),
      versionOp("b", 1),
      await blobPut("c", 1, c),
      versionOp("c", 1),
    ]);
    const readModel = env.open({ chunkStore: chunks });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(storage.prefetched.length, 1, "one batch for the page");
    assertEquals(
      storage.prefetched.flat().sort(),
      [...hashesOf(rewritten), ...hashesOf(b), ...hashesOf(c)].sort(),
    );
    assertEquals(
      await readOrAbsent(env.contentPath("", "a", 1)) !== undefined,
      true,
    );
  });
});

Deno.test("SqliteReadModel.catchUp: a page of new commits fetches no chunk for a key the checkout does not project (swamp-club#4457)", async () => {
  await withEnv(async (env) => {
    const storage = new PrefetchRecorder();
    const chunks = new ChunkStore(storage);
    const blob = (fill: number) =>
      chunks.write(SOLO_NAMESPACE, new Uint8Array(20_000).fill(fill), signal());
    const shown = await blob(1);
    const alsoShown = await blob(2);
    const hidden = await blob(3);
    await env.append(1, "", [await savePut("seed", 1), versionOp("seed", 1)]);
    const readModel = env.open({
      chunkStore: chunks,
      checkout: { namespace: "", admits: (key) => !key.includes("hidden") },
    });
    try {
      await readModel.catchUp(signal());
      await env.append(2, "", [
        await blobPut("shown", 1, shown),
        versionOp("shown", 1),
        await blobPut("also-shown", 1, alsoShown),
        versionOp("also-shown", 1),
        await blobPut("hidden", 1, hidden),
        versionOp("hidden", 1),
      ]);
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(
      storage.prefetched.flat().sort(),
      [...hashesOf(shown), ...hashesOf(alsoShown)].sort(),
    );
  });
});

Deno.test("SqliteReadModel.close: a catch-up still under way when the command ends holds close no longer than its bound, and the stores close once it settles (swamp-club#4574)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open();
    const stateDir = readModelStateDir(env.repoDir);
    await Deno.mkdir(stateDir, { recursive: true });
    // another command holds the read model, so the catch-up queues behind it
    const held = await Deno.open(join(stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
    });
    await held.lock(true);
    const stop = new AbortController();
    const catchingUp = readModel.catchUp(stop.signal).catch((error) => error);
    try {
      await readModel.close(10);
    } finally {
      stop.abort();
      held.close();
    }
    await catchingUp;
  });
});

function recordScopes(env: Env, scopes: readonly string[]): void {
  const journal = new TouchedScopeJournal(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  try {
    const unit = crypto.randomUUID();
    for (const scope of scopes) journal.record(unit, "", scope);
  } finally {
    journal.close();
  }
}

function nameScope(name: string): string {
  return dirname(dirname(dataKey(name, 1).toString()));
}

function touchedScopesLeft(env: Env): number {
  const store = new CatalogStore(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  try {
    return store.touchedScopes().length;
  } finally {
    store.close();
  }
}

Deno.test("SqliteReadModel.recover: with the writer's scopes recorded, a targeted recovery walks only them, removes the version it left uncommitted, repairs its latest version and forgets the scopes (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const uncommitted = env.contentPath("", "r12", 2);
    await Deno.mkdir(dirname(uncommitted), { recursive: true });
    await Deno.writeTextFile(uncommitted, "uncommitted");
    await touchAfter(uncommitted, since);
    const latest = env.contentPath("", "r12", 1);
    await Deno.writeTextFile(latest, "torn");
    await touchAfter(latest, since);
    // no writer recorded r30: only a full rebuild would see it
    const elsewhere = env.contentPath("", "r30", 1);
    await Deno.writeTextFile(elsewhere, "outside");
    await touchAfter(elsewhere, since);
    await writeUncommittedRow(env, "r12", 2);
    recordScopes(env, [nameScope("r12")]);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["bounded"], true);
      assert((attributes["files_listed"] as number) <= 2);
      assertEquals(attributes["files_restored"], 1);
      assertEquals(attributes["files_removed"], 1);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(uncommitted), undefined);
    assertEquals(await readOrAbsent(latest), "r12@1");
    assertEquals(await readOrAbsent(elsewhere), "outside");
    assertEquals(env.catalogRows().length, RECOVERY_COMMITS);
    assertEquals(touchedScopesLeft(env), 0);
  });
});

Deno.test("SqliteReadModel.recover: scopes recorded by tracking that started after the writer are not trusted, so the recovery walks the whole checkout (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const elsewhere = env.contentPath("", "r30", 1);
    await Deno.writeTextFile(elsewhere, "torn");
    await touchAfter(elsewhere, since);
    recordScopes(env, [nameScope("r12")]);
    const db = new DatabaseSync(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    try {
      db.prepare(
        "UPDATE catalog_meta SET value = ? WHERE key = 'touched_tracking_since'",
      ).run(String(since));
    } finally {
      db.close();
    }
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["bounded"], false);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(elsewhere), "r30@1");
  });
});

Deno.test("SqliteReadModel.recover: a bounded targeted recovery lists the same files however large the checkout is (swamp-club#4677)", async () => {
  const listed: unknown[] = [];
  for (const names of [20, 400]) {
    await withEnv(async (env) => {
      for (let i = 1; i <= names; i++) {
        await env.append(i, "", [
          await savePut(`n${i}`, 1),
          versionOp(`n${i}`, 1),
        ]);
      }
      const first = env.open({ pageSize: 100 });
      try {
        await first.catchUp(signal());
      } finally {
        await first.close();
      }
      const since = Date.now() + 60_000;
      await writeUncommittedRow(env, "n7", 2);
      recordScopes(env, [nameScope("n7")]);
      const readModel = env.open({ clock: () => new Date(since + 60_000) });
      try {
        const { attributes } = await recoverWithSpan(
          readModel,
          targetedOptions(since),
        );
        assertEquals(attributes["bounded"], true);
        listed.push(attributes["files_listed"]);
      } finally {
        await readModel.close();
      }
    });
  }
  assertEquals(listed[0], listed[1]);
});

Deno.test("SqliteReadModel.recover: dirty names already past the share run in full before any walk (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const names = 150;
    for (let i = 1; i <= names; i++) {
      await env.append(i, "", [
        await savePut(`n${i}`, 1),
        versionOp(`n${i}`, 1),
      ]);
    }
    const first = env.open({ pageSize: 100 });
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    const since = Date.now() + 60_000;
    for (let i = 1; i <= names; i++) await writeUncommittedRow(env, `n${i}`, 2);
    const readModel = env.open({ clock: () => new Date(since + 60_000) });
    try {
      const { attributes, spanNames } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "full");
      assertEquals(attributes["fallback"], "scope_too_large");
      assert(
        !spanNames.includes("swamp.datastore.v3.readmodel.recover.scan"),
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a name whose directory a writer removed under a record of the name alone gets every committed version back (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await env.append(RECOVERY_COMMITS + 1, "", [
      await savePut("r12", 2),
      versionOp("r12", 2),
    ]);
    const caughtUp = env.open({ pageSize: 5 });
    try {
      await caughtUp.catchUp(signal());
    } finally {
      await caughtUp.close();
    }
    const nameDir = dirname(dirname(env.contentPath("", "r12", 1)));
    await Deno.remove(nameDir, { recursive: true });
    recordScopes(env, [nameScope("r12")]);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["bounded"], true);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(env.contentPath("", "r12", 1)), "r12@1");
    assertEquals(await readOrAbsent(env.contentPath("", "r12", 2)), "r12@2");
  });
});

Deno.test("SqliteReadModel.recover: a writer that recorded nothing, as an older swamp's, gets the whole checkout walked though tracking predates it (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const elsewhere = env.contentPath("", "r30", 1);
    await Deno.writeTextFile(elsewhere, "torn");
    await touchAfter(elsewhere, since);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(readModel, {
        ...targetedOptions(since),
        journaled: false,
      });
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["bounded"], false);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(elsewhere), "r30@1");
  });
});

Deno.test("SqliteReadModel.recover: a removal of a whole name cut short in an older version is repaired from a deep scope, which a name scope would not reach (swamp-club#4677)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await env.append(RECOVERY_COMMITS + 1, "", [
      await savePut("r12", 2),
      versionOp("r12", 2),
    ]);
    const caughtUp = env.open({ pageSize: 5 });
    try {
      await caughtUp.catchUp(signal());
    } finally {
      await caughtUp.close();
    }
    const older = env.contentPath("", "r12", 1);
    await Deno.remove(older);
    recordScopes(env, [`${nameScope("r12")}${DEEP_SCOPE_SUFFIX}`]);
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["bounded"], true);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(older), "r12@1");
  });
});

function rewriteStoredVersions(
  env: { repoDir: string },
  rewrite: (metadata: Record<string, unknown>) => Record<string, unknown>,
): void {
  const db = new DatabaseSync(
    join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
  );
  try {
    const rows = db.prepare(
      "SELECT namespace, partition, name, version, metadata FROM data_versions",
    ).all() as {
      namespace: string;
      partition: string;
      name: string;
      version: number;
      metadata: string;
    }[];
    const update = db.prepare(
      "UPDATE data_versions SET metadata = ? WHERE namespace = ? AND partition = ? AND name = ? AND version = ?",
    );
    for (const row of rows) {
      update.run(
        JSON.stringify(rewrite(JSON.parse(row.metadata))),
        row.namespace,
        row.partition,
        row.name,
        row.version,
      );
    }
  } finally {
    db.close();
  }
}

Deno.test("SqliteReadModel.recover: stored versions written in another key order still match the replay, so the recovery stays targeted (swamp-club#4702)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    rewriteStoredVersions(
      env,
      (metadata) => Object.fromEntries(Object.entries(metadata).reverse()),
    );
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: stored versions in an older swamp's shape, with a field today's schema drops, still match the replay, so the recovery stays targeted (swamp-club#4702)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    rewriteStoredVersions(env, (metadata) => ({
      retiredField: "kept by an older swamp",
      ...Object.fromEntries(Object.entries(metadata).reverse()),
    }));
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["fallback"], undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a stored version whose metadata differs from the replay's falls back to a full rebuild (swamp-club#4702)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    rewriteStoredVersions(env, (metadata) => ({
      ...metadata,
      contentType: "text/x-drifted",
    }));
    const readModel = env.open({ clock, pageSize: 5 });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "full");
      assertEquals(attributes["fallback"], "versions_mismatch");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a tail over files on disk skips a key's replaced writes, never those of a key whose path holds a file the read model does not own", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      const stray = env.contentPath("", "b", 1);
      await Deno.mkdir(join(stray, ".."), { recursive: true });
      await Deno.writeTextFile(stray, "not the read model's");
      await env.append(2, "", [
        await savePut("a", 1, "a again", undefined, "data.append"),
        versionOp("a", 1),
        await savePut("b", 1, "b first"),
        versionOp("b", 1),
      ]);
      // a tail long enough to be netted
      for (let seq = 3; seq < 2 + TAIL_NET_MIN_COMMITS; seq++) {
        await env.append(seq, "", [
          await savePut(`c${seq}`, 1),
          versionOp(`c${seq}`, 1),
        ]);
      }
      await env.append(2 + TAIL_NET_MIN_COMMITS, "", [
        await savePut("a", 1, "a last", undefined, "data.append"),
        versionOp("a", 1),
        await savePut("b", 1, "b last", undefined, "data.append"),
        versionOp("b", 1),
      ]);
      await withCapturedSpans(async (spans) => {
        await readModel.catchUp(signal());
        const span = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
        assertEquals(span.attributes["swamp.datastore.v3.writes_skipped"], 1);
      });
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), "a last");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a netted tail reads each of its commits from the store once", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      const tail = TAIL_NET_MIN_COMMITS + 4;
      for (let seq = 2; seq < 2 + tail; seq++) {
        await env.append(seq, "", [
          await savePut("a", 1, `a@${seq}`, undefined, "data.append"),
          versionOp("a", 1),
        ]);
      }
      let read = 0;
      const original = env.store.changesSince;
      env.store.changesSince = async (cursor, limit) => {
        const page = await original.call(env.store, cursor, limit);
        read += page.length;
        return page;
      };
      try {
        await withCapturedSpans(async (spans) => {
          await readModel.catchUp(signal());
          const span = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
          assertEquals(
            span.attributes["swamp.datastore.v3.writes_skipped"],
            tail - 1,
          );
        });
      } finally {
        env.store.changesSince = original;
      }
      assertEquals(read, tail);
      assertEquals(
        await readOrAbsent(env.contentPath("", "a", 1)),
        `a@${1 + tail}`,
      );
    } finally {
      await readModel.close();
    }
  });
});

const latestKey = (name: string) =>
  `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/latest`;

const latestPath = (env: Env, name: string) =>
  join(v3CacheRoot(env.repoDir, ""), ...latestKey(name).split("/"));

async function appendMarker(
  env: Env,
  seq: number,
  name: string,
  version: number,
): Promise<string> {
  const txnId = `txn-${seq}`;
  await env.store.append(modelCommit(seq, [
    await putOp({
      intent: modelIntent({ kind: "data.save", name, version }),
      key: RecordKey.create(latestKey(name)),
      inline: base64(String(version)),
    }),
  ], { txnId }));
  return txnId;
}

/** notes what a marker says at every barrier, where a page's files stand */
class MarkerWatch extends DurableWriteBatch {
  constructor(readonly path: string, readonly seen: (string | undefined)[]) {
    super({ sync: false });
  }
  override async barrier(): Promise<void> {
    await super.barrier();
    this.seen.push(await readOrAbsent(this.path));
  }
}

/** a first catch-up over one commit, as serve makes when it starts */
async function withBootedModel(
  fn: (env: Env, readModel: SqliteReadModel, model: {
    readonly wrote: Set<string>;
    readonly unit: { open: boolean };
    readonly seen: (string | undefined)[];
  }) => Promise<void>,
  overrides: Partial<SqliteReadModelOptions> = {},
): Promise<void> {
  await withEnv(async (env) => {
    const wrote = new Set<string>();
    const unit = { open: false };
    const seen: (string | undefined)[] = [];
    await appendMarker(env, 1, "old", 1);
    const readModel = env.open({
      ownFiles: {
        wrote: (commit) => wrote.has(commit.txnId),
        settled: () => !unit.open && wrote.size === 0,
      },
      ownWorkApplied: (commit) => {
        wrote.delete(commit.txnId);
      },
      pageSize: 4,
      writeBatch: () => new MarkerWatch(latestPath(env, "new"), seen),
      ...overrides,
    });
    try {
      await readModel.catchUp(signal());
      seen.length = 0;
      await fn(env, readModel, { wrote, unit, seen });
    } finally {
      await readModel.close();
    }
  });
}

for (const tail of [3, TAIL_NET_MIN_COMMITS + 4]) {
  Deno.test(`SqliteReadModel.catchUp: a marker this process wrote stays at its newest version while ${tail} of its commits are applied (swamp-club#6365)`, async () => {
    await withBootedModel(async (env, readModel, { wrote, seen }) => {
      for (let i = 1; i <= tail; i++) {
        wrote.add(await appendMarker(env, 1 + i, "new", i));
      }
      // a run saves a version before its unit commits it
      const newest = String(tail + 1);
      await writeLocal(latestPath(env, "new"), newest);
      await readModel.catchUp(signal());
      assertEquals(seen.length, Math.ceil(tail / 4));
      assertEquals(seen, seen.map(() => newest));
      assertEquals(readModel.cursor(), env.store.highWaterMark().cursor);
    });
  });
}

Deno.test("SqliteReadModel.catchUp: a marker this process wrote and lost is put back at its last version (swamp-club#6365)", async () => {
  await withBootedModel(async (env, readModel, { wrote }) => {
    for (let i = 1; i <= 3; i++) {
      wrote.add(await appendMarker(env, 1 + i, "new", i));
    }
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "3");
  });
});

Deno.test("SqliteReadModel.catchUp: another writer's commit is written, and this process's later one over it (swamp-club#6365)", async () => {
  await withBootedModel(async (env, readModel, { wrote }) => {
    wrote.add(await appendMarker(env, 2, "new", 1));
    await appendMarker(env, 3, "new", 2);
    await writeLocal(latestPath(env, "new"), "1");
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "2");

    await appendMarker(env, 4, "new", 3);
    wrote.add(await appendMarker(env, 5, "new", 4));
    await writeLocal(latestPath(env, "new"), "4");
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "4");
  });
});

for (const how of ["a compacted base", "a reset"] as const) {
  Deno.test(`SqliteReadModel.catchUp: this process's commits after ${how} are written, since older files may stand (swamp-club#6365)`, async () => {
    await withBootedModel(async (env, readModel, { wrote }) => {
      for (let i = 1; i <= 6; i++) {
        wrote.add(await appendMarker(env, 1 + i, "new", i));
      }
      await writeLocal(latestPath(env, "new"), "6");
      if (how === "a compacted base") {
        await env.store.compactHistory(4);
      } else {
        await writeLocal(latestPath(env, "new"), "dropped");
        readModel.markReplayPending();
      }
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(latestPath(env, "new")), "6");
    });
  });
}

Deno.test("SqliteReadModel.catchUp: this process's commits are written after a recovery stopped part way, which put an older version back (swamp-club#6365)", async () => {
  const stopped = new AbortController();
  let recovering = false;
  class StoppingBatch extends DurableWriteBatch {
    override async barrier(): Promise<void> {
      await super.barrier();
      if (recovering) stopped.abort(new Error("stopped"));
    }
  }
  await withBootedModel(async (env, readModel, { wrote }) => {
    for (let i = 1; i <= 6; i++) {
      wrote.add(await appendMarker(env, 1 + i, "new", i));
    }
    await writeLocal(latestPath(env, "new"), "6");
    recovering = true;
    await assertRejects(
      () =>
        readModel.recover("", {
          // past the margin a targeted recovery needs since tracking began
          ...targetedOptions(Date.now() + 60 * 60 * 1000),
          signal: stopped.signal,
        }),
      Error,
      "stopped",
    );
    recovering = false;
    assertEquals(await readOrAbsent(latestPath(env, "new")), "4");
    assertEquals(readModel.isComplete(), true);
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "6");
  }, { writeBatch: () => new StoppingBatch({ sync: false }) });
});

Deno.test("SqliteReadModel.catchUp: a commit sent after a catch-up put another writer's value over its file is written (swamp-club#6365)", async () => {
  await withBootedModel(async (env, readModel, { wrote, unit }) => {
    unit.open = true;
    await writeLocal(latestPath(env, "new"), "1");
    await appendMarker(env, 2, "new", 2);
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "2");

    wrote.add(await appendMarker(env, 3, "new", 1));
    unit.open = false;
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "1");
  });
});

Deno.test("SqliteReadModel.catchUp: a commit sent after a replay put an older value over its file is written (swamp-club#6365)", async () => {
  await withBootedModel(async (env, readModel, { wrote, unit }) => {
    await appendMarker(env, 2, "new", 1);
    unit.open = true;
    await writeLocal(latestPath(env, "new"), "2");
    readModel.markReplayPending();
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "1");

    wrote.add(await appendMarker(env, 3, "new", 2));
    unit.open = false;
    await readModel.catchUp(signal());
    assertEquals(await readOrAbsent(latestPath(env, "new")), "2");
  });
});

Deno.test("SqliteReadModel.catchUpPartition: a marker this process wrote stays at its newest version (swamp-club#6365)", async () => {
  await withBootedModel(async (env, readModel, { wrote, seen }) => {
    for (let i = 1; i <= 6; i++) {
      wrote.add(await appendMarker(env, 1 + i, "new", i));
    }
    await writeLocal(latestPath(env, "new"), "6");
    await readModel.catchUpPartition("", modelPartition(), signal());
    assertEquals(seen, ["6", "6"]);
  });
});

/** a storage whose prefetch waits until the test lets it finish, or fails */
class GatedPrefetchStorage extends MemoryStorage {
  readonly gate = Promise.withResolvers<void>();
  failWith: Error | undefined;
  prefetch(): Promise<void> {
    return this.failWith !== undefined
      ? Promise.reject(this.failWith)
      : this.gate.promise;
  }
}

async function chunkedPage(env: Env, storage: GatedPrefetchStorage) {
  const chunks = new ChunkStore(storage);
  await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
  const blobs = [];
  for (const fill of [3, 4]) {
    blobs.push(
      await chunks.write(
        SOLO_NAMESPACE,
        new Uint8Array(20_000).fill(fill),
        signal(),
      ),
    );
  }
  await env.append(2, "", [
    await blobPut("b", 1, blobs[0]),
    versionOp("b", 1),
    await blobPut("c", 1, blobs[1]),
    versionOp("c", 1),
  ]);
  return chunks;
}

Deno.test("SqliteReadModel.catchUp: a page's inline writes go on while its chunks are fetched", async () => {
  await withEnv(async (env) => {
    const storage = new GatedPrefetchStorage();
    const chunkStore = await chunkedPage(env, storage);
    const readModel = env.open({ chunkStore, netReplay: false });
    try {
      const caughtUp = readModel.catchUp(signal());
      await waitFor(
        async () => await readOrAbsent(env.contentPath("", "a", 1)) === "a@1",
        "the inline write before the chunks arrive",
      );
      assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), undefined);
      storage.gate.resolve();
      await caughtUp;
      assertEquals(
        (await Deno.readFile(env.contentPath("", "b", 1))).length,
        20_000,
      );
    } finally {
      storage.gate.resolve();
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a page's failed chunk fetch still fails the catch-up", async () => {
  await withEnv(async (env) => {
    const storage = new GatedPrefetchStorage();
    const chunkStore = await chunkedPage(env, storage);
    const readModel = env.open({ chunkStore, netReplay: false });
    try {
      storage.failWith = new Error("serve went away");
      await assertRejects(
        () => readModel.catchUp(signal()),
        Error,
        "serve went away",
      );
      assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test({
  name:
    "SqliteReadModel.catchUp: a page whose pooled write fails rolls back whole, and is applied again",
  // directory permissions do not refuse a write on Windows
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
      const readModel = env.open({ netReplay: false });
      try {
        await readModel.catchUp(signal());
        const cursor = readModel.cursor();
        await env.append(2, "", [
          await savePut("a", 1, "a again", undefined, "data.append"),
          versionOp("a", 1),
        ]);
        await env.append(3, "", [await savePut("b", 1), versionOp("b", 1)]);
        const behavior = dirname(dirname(dirname(env.contentPath("", "a", 1))));
        await Deno.chmod(behavior, 0o500);
        try {
          await assertRejects(() => readModel.catchUp(signal()));
          assertEquals(readModel.cursor(), cursor);
        } finally {
          await Deno.chmod(behavior, 0o755);
        }
        await readModel.catchUp(signal());
        assertEquals(
          await readOrAbsent(env.contentPath("", "a", 1)),
          "a again",
        );
        assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), "b@1");
      } finally {
        await readModel.close();
      }
    });
  },
});

/** a batch that does not sync, holding the write to `held` until released */
class HeldWriteBatch extends DurableWriteBatch {
  readonly started: string[] = [];
  readonly gate = Promise.withResolvers<void>();

  constructor(readonly held: string) {
    super({ sync: false });
  }

  override async write(
    path: string,
    content: Uint8Array | ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options?: Parameters<DurableWriteBatch["write"]>[3],
  ): Promise<void> {
    this.started.push(path);
    if (path === this.held) await this.gate.promise;
    return await super.write(path, content, signal, options);
  }
}

Deno.test("SqliteReadModel.catchUp: a write under a directory a pooled write is still making waits for it", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const making = env.contentPath("", "n", 1);
    const under = env.contentPath("", "n", 2);
    const batch = new HeldWriteBatch(making);
    let drained = false;
    const readModel = env.open({
      netReplay: false,
      writeBatch: () => batch,
      onPoolDrain: () => {
        drained = true;
      },
    });
    try {
      await readModel.catchUp(signal());
      batch.started.length = 0;
      drained = false;
      await env.append(2, "", [
        await savePut("n", 1),
        versionOp("n", 1),
        await savePut("n", 2),
        versionOp("n", 2),
      ]);
      const caughtUp = readModel.catchUp(signal());
      await waitFor(() => drained, "the page waiting for its pooled writes");
      assertEquals(batch.started, [making]);
      batch.gate.resolve();
      await caughtUp;
      assertEquals(batch.started, [making, under]);
      assertEquals(await readOrAbsent(under), "n@2");
    } finally {
      batch.gate.resolve();
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a write that meets a pooled write waits for that one, not for the pool's others", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const held = env.contentPath("", "o", 1);
    const under = env.contentPath("", "n", 2);
    const batch = new HeldWriteBatch(held);
    const readModel = env.open({ netReplay: false, writeBatch: () => batch });
    try {
      await readModel.catchUp(signal());
      await env.append(2, "", [
        await savePut("n", 1),
        versionOp("n", 1),
        await savePut("o", 1),
        versionOp("o", 1),
        await savePut("n", 2),
        versionOp("n", 2),
      ]);
      const caughtUp = readModel.catchUp(signal());
      await waitFor(
        async () => await readOrAbsent(under) === "n@2",
        "the write under n landing while o's is held",
      );
      assertEquals(await readOrAbsent(held), undefined);
      batch.gate.resolve();
      await caughtUp;
      assertEquals(await readOrAbsent(held), "o@1");
    } finally {
      batch.gate.resolve();
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a full pool takes the next write as soon as any of its writes lands", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const held = env.contentPath("", "o", 1);
    const last = env.contentPath("", "q", 1);
    const batch = new HeldWriteBatch(held);
    const readModel = env.open({
      netReplay: false,
      pooledWrites: 2,
      writeBatch: () => batch,
    });
    try {
      await readModel.catchUp(signal());
      await env.append(2, "", [
        await savePut("o", 1),
        versionOp("o", 1),
        await savePut("p", 1),
        versionOp("p", 1),
        await savePut("q", 1),
        versionOp("q", 1),
      ]);
      const caughtUp = readModel.catchUp(signal());
      await waitFor(
        async () => await readOrAbsent(last) === "q@1",
        "q written while o holds one of the two slots",
      );
      batch.gate.resolve();
      await caughtUp;
      assertEquals(await readOrAbsent(held), "o@1");
    } finally {
      batch.gate.resolve();
      await readModel.close();
    }
  });
});

class NotingWriteBatch extends DurableWriteBatch {
  readonly noted = new Map<string, boolean>();

  constructor() {
    super({ sync: false });
  }

  override async write(
    path: string,
    content: Uint8Array | ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options?: Parameters<DurableWriteBatch["write"]>[3],
  ): Promise<void> {
    this.noted.set(path, options?.written !== undefined);
    return await super.write(path, content, signal, options);
  }
}

Deno.test("SqliteReadModel.catchUp: only a chunked file's write is asked for what it wrote, as only it is recorded", async () => {
  await withEnv(async (env) => {
    const blob = await env.chunkStore.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(3),
      signal(),
    );
    await env.append(1, "", [
      await savePut("a", 1),
      versionOp("a", 1),
      await blobPut("b", 1, blob),
      versionOp("b", 1),
    ]);
    const batch = new NotingWriteBatch();
    const readModel = env.open({ writeBatch: () => batch });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(batch.noted.get(env.contentPath("", "a", 1)), false);
    assertEquals(batch.noted.get(env.contentPath("", "b", 1)), true);
  });
});

/**
 * a catalog that marks each reproject batch, from its clearNames to its
 * rollbackBatch, so a test orders events without reading a clock
 */
function reprojectWatched(env: Env): {
  catalog: V3Catalog;
  reprojecting: () => boolean;
  batchesEnded: () => number;
} {
  const inner = V3Catalog.open(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  let open = false;
  let ended = 0;
  const catalog: V3Catalog = new Proxy(inner, {
    get(target, property) {
      if (property === "dirtyTracking") return () => catalog;
      if (property === "clearNames") {
        return (...args: Parameters<V3Catalog["clearNames"]>) => {
          open = true;
          return target.clearNames(...args);
        };
      }
      if (property === "rollbackBatch") {
        return () => {
          if (open) ended++;
          open = false;
          return target.rollbackBatch();
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { catalog, reprojecting: () => open, batchesEnded: () => ended };
}

Deno.test("SqliteReadModel.recover: a targeted recovery gives the event loop turns while it reprojects, and a read issued then waits for the reproject to end", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    recordWholeCheckout(env);
    const watched = reprojectWatched(env);
    const readModel = env.open({
      catalog: watched.catalog,
      clock,
      pageSize: 5,
      recoverySliceMs: 0,
    });
    const reads: Promise<{ endedBefore: number; endedAfter: number }>[] = [];
    const timer = setInterval(() => {
      if (!watched.reprojecting()) return;
      const endedBefore = watched.batchesEnded();
      reads.push(
        readModel.chunksInUse("").then(() => ({
          endedBefore,
          endedAfter: watched.batchesEnded(),
        })),
      );
    }, 0);
    try {
      await readModel.recover("", targetedOptions(since));
      clearInterval(timer);
      assert(reads.length > 0, "a timer ran while the reproject ran");
      for (const read of await Promise.all(reads)) {
        assert(
          read.endedAfter > read.endedBefore,
          "a read issued mid-reproject resolved before its batch ended",
        );
      }
    } finally {
      clearInterval(timer);
      await Promise.allSettled(reads);
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a catch-up a timer starts while a recovery reprojects queues behind the recovery", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    await writeUncommittedRow(env, "r12", 2);
    recordWholeCheckout(env);
    const watched = reprojectWatched(env);
    const readModel = env.open({
      catalog: watched.catalog,
      clock,
      pageSize: 5,
      recoverySliceMs: 0,
    });
    let recovered = false;
    const catchUps: Promise<boolean>[] = [];
    const timer = setInterval(() => {
      if (!watched.reprojecting()) return;
      catchUps.push(readModel.catchUp(signal()).then(() => recovered));
    }, 0);
    try {
      const recovering = readModel.recover("", targetedOptions(since));
      // attached first, so it runs before anything queued behind the recovery
      const done = recovering.finally(() => {
        recovered = true;
      });
      await done;
      clearInterval(timer);
      assert(catchUps.length > 0, "a catch-up was started mid-reproject");
      for (const afterRecovery of await Promise.all(catchUps)) {
        assert(afterRecovery, "a catch-up ran inside the recovery");
      }
    } finally {
      clearInterval(timer);
      await Promise.allSettled(catchUps);
      await readModel.close();
    }
  });
});

const LAZY_CONFIG_KEY = "config/models/cfg.yaml";

/**
 * a compacted base holding a config file, inline data of each name and one
 * chunked version; the model partition's last seq
 */
async function lazyBase(
  env: Env,
  names: readonly string[] = ["a", "b"],
): Promise<number> {
  let seq = 0;
  for (const name of names) {
    await env.append(++seq, "", [await savePut(name, 1), versionOp(name, 1)]);
  }
  const blob = await env.chunkStore.write(
    SOLO_NAMESPACE,
    new Uint8Array(20_000).fill(7),
    signal(),
  );
  await env.append(++seq, "", [
    await blobPut("big", 1, blob),
    versionOp("big", 1),
  ]);
  await env.store.append(modelCommit(
    1,
    [
      await putOp({
        intent: createIntent({
          kind: "definition.create",
          definition: { kind: "model", name: "cfg" },
        }),
        key: RecordKey.create(LAZY_CONFIG_KEY),
        inline: base64("cfg: 1\n"),
      }),
    ],
    {
      partition: partitionOf({
        kind: "config",
        definitionKind: "model",
        name: "cfg",
      }),
      txnId: "txn-cfg-1",
    },
  ));
  await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
  return seq;
}

function configPath(env: Env): string {
  return join(v3CacheRoot(env.repoDir, ""), ...LAZY_CONFIG_KEY.split("/"));
}

function stateDb(env: Env): DatabaseSync {
  return new DatabaseSync(
    join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
  );
}

Deno.test("SqliteReadModel.catchUp: a lazy base load writes config files and owes only a model's data content files, its catalog and state complete (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(configPath(env)), "cfg: 1\n");
      for (const name of ["a", "b", "big"]) {
        assertEquals(
          await readOrAbsent(env.contentPath("", name, 1)),
          undefined,
        );
      }
      // the content files alone: metadata and every other file is written
      assertEquals(readModel.owedCount(), 3);
      assert(readModel.isComplete());
      const live = await liveKeys(readModel, "");
      for (const name of ["a", "b", "big"]) {
        assert(live.includes(dataKey(name, 1).toString()), name);
      }
      assertEquals(
        env.catalogRows().map((row) => row[1]),
        ["a", "b", "big"],
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: without lazyModelFiles a base load writes every file and owes none (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      assertEquals(readModel.owedCount(), 0);
      assertEquals(await readOrAbsent(configPath(env)), "cfg: 1\n");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), "a@1");
      assertEquals(
        (await Deno.readFile(env.contentPath("", "big", 1))).length,
        20_000,
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.hydrateOwedPath: writes an owed file's bytes and forgets it; a file not owed is left to its reader (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      const a = env.contentPath("", "a", 1);
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "hydrated");
      assertEquals(await readOrAbsent(a), "a@1");
      assertEquals(readModel.owedCount(), owed - 1);
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "not_owed");
      const big = env.contentPath("", "big", 1);
      assertEquals(await readModel.hydrateOwedPath(big, signal()), "hydrated");
      assertEquals(
        await Deno.readFile(big),
        new Uint8Array(20_000).fill(7),
      );
      assertEquals(
        await readModel.hydrateOwedPath(configPath(env), signal()),
        "not_owed",
      );
      assertEquals(
        await readModel.hydrateOwedPath(
          join(env.repoDir, "elsewhere.txt"),
          signal(),
        ),
        "not_owed",
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: a commit replacing or removing an owed file forgets it as it applies, and hydrating never writes the bytes it replaced (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    const seq = await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      await env.append(seq + 1, "", [
        await savePut("a", 1, "a@1 replaced", undefined, "data.append"),
        versionOp("a", 1),
      ]);
      await env.append(seq + 2, "", [deleteVersion("b", 1)]);
      await readModel.catchUp(signal());
      const a = env.contentPath("", "a", 1);
      const b = env.contentPath("", "b", 1);
      // a's file was absent, so its new put is owed in place of the old one
      assertEquals(await readOrAbsent(a), undefined);
      assertEquals(await readOrAbsent(b), undefined);
      assertEquals(readModel.owedCount(), owed - 1);
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "hydrated");
      assertEquals(await readModel.hydrateOwedPath(b, signal()), "not_owed");
      assertEquals(await readOrAbsent(a), "a@1 replaced");
      assertEquals(await readOrAbsent(b), undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.hydrateOwedPartition: writes every owed file of the partition and none of another's (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      assert(owed > 0);
      assertEquals(
        await readModel.hydrateOwedPartition(
          "",
          "config/model/none",
          signal(),
        ),
        0,
      );
      assertEquals(
        await readModel.hydrateOwedPartition(
          "",
          modelPartition().toString(),
          signal(),
        ),
        owed,
      );
      assertEquals(readModel.owedCount(), 0);
      assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), "b@1");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.drainOwed: a pass whose budget is spent before it writes still writes its first group, so every pass progresses (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    const names = Array.from({ length: 40 }, (_, i) => `n${i}`);
    await lazyBase(env, names);
    let now = 0;
    const readModel = env.open({
      lazyModelFiles: true,
      clock: () => new Date(now++),
    });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      const pass = await readModel.drainOwed(3, signal());
      assert(pass.hydrated > 0, `${pass.hydrated} written`);
      assertEquals(pass.left, owed - pass.hydrated);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.drainOwed: stops once its budget is spent, and drains the rest when called again (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    const names = Array.from({ length: 40 }, (_, i) => `n${i}`);
    await lazyBase(env, names);
    // every reading of the clock is a millisecond later, the lock section's
    // own readings among them
    let now = 0;
    const readModel = env.open({
      lazyModelFiles: true,
      clock: () => new Date(now++),
    });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      assertEquals(await readModel.drainOwed(0, signal()), {
        hydrated: 0,
        left: owed,
      });
      assert(owed > 8, `${owed}`);
      const first = await readModel.drainOwed(3, signal());
      assert(first.hydrated > 0 && first.hydrated < owed, `${first.hydrated}`);
      assertEquals(first.left, owed - first.hydrated);
      const rest = await readModel.drainOwed(1_000_000, signal());
      assertEquals(rest, { hydrated: owed - first.hydrated, left: 0 });
      for (const name of names) {
        assertEquals(
          await readOrAbsent(env.contentPath("", name, 1)),
          `${name}@1`,
        );
      }
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.hydrateOwedPath: a hydration cut off after its write and before forgetting the row writes again, as it was or torn (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const a = env.contentPath("", "a", 1);
    const key = dataKey("a", 1).toString();
    let row: Record<string, unknown> | undefined;
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      const db = stateDb(env);
      try {
        row = db.prepare(
          "SELECT namespace, record_key, owner, mark, content, access FROM owed_files WHERE record_key = ?",
        ).get(key) as Record<string, unknown>;
      } finally {
        db.close();
      }
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "hydrated");
    } finally {
      await readModel.close();
    }
    const owedAgain = () => {
      const db = stateDb(env);
      try {
        db.prepare(
          "INSERT INTO owed_files (namespace, record_key, owner, mark, content, access) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          row!.namespace as string,
          row!.record_key as string,
          row!.owner as string,
          row!.mark as number,
          row!.content as string,
          row!.access as string | null,
        );
      } finally {
        db.close();
      }
    };
    for (const left of ["a@1", "torn"]) {
      owedAgain();
      await Deno.writeTextFile(a, left);
      const again = env.open({ lazyModelFiles: true });
      try {
        const owed = again.owedCount();
        assertEquals(await again.hydrateOwedPath(a, signal()), "hydrated");
        assertEquals(await readOrAbsent(a), "a@1");
        assertEquals(again.owedCount(), owed - 1);
      } finally {
        await again.close();
      }
    }
  });
});

Deno.test("SqliteReadModel.hydrateOwedPath: an owed file whose chunk cannot be read becomes an unreadable record, not a silent miss (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({
      lazyModelFiles: true,
      chunkStore: new ChunkStore(new MemoryStorage()),
    });
    try {
      await readModel.catchUp(signal());
      const big = env.contentPath("", "big", 1);
      const key = dataKey("big", 1).toString();
      // owed, so the load never read its chunk
      assertEquals(await readModel.unreadableRecord("", key), undefined);
      assertEquals(await readModel.hydrateOwedPath(big, signal()), "not_owed");
      assertEquals(await readOrAbsent(big), undefined);
      assert(await readModel.unreadableRecord("", key) !== undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: offline, owed files stay owed: no hydrate runs, and a chunk the cache lacks is never recorded unreadable (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    let offline = false;
    const answers: boolean[] = [];
    const readModel = env.open({
      lazyModelFiles: true,
      chunkStore: new ChunkStore(new MemoryStorage()),
      offline: () => answers.shift() ?? offline,
    });
    try {
      await readModel.catchUp(signal());
      const big = env.contentPath("", "big", 1);
      const key = dataKey("big", 1).toString();
      const owed = readModel.owedCount();
      assert(owed > 0);

      offline = true;
      await assertRejects(
        () => readModel.hydrateOwedPath(big, signal()),
        OwedContentOfflineError,
      );
      await assertRejects(
        () => readModel.drainOwed(60_000, signal()),
        OwedContentOfflineError,
      );
      await assertRejects(
        () => readModel.hydrateOwedPartition("", "model:x", signal()),
        OwedContentOfflineError,
      );
      assertEquals(readModel.owedCount(), owed);
      assertEquals(await readModel.unreadableRecord("", key), undefined);

      // online when the hydrate starts, offline by the time its chunk is read
      answers.push(false);
      await assertRejects(
        () => readModel.hydrateOwedPath(big, signal()),
        OwedContentOfflineError,
      );
      assertEquals(readModel.owedCount(), owed);
      assertEquals(await readModel.unreadableRecord("", key), undefined);
      assertEquals(await readOrAbsent(big), undefined);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.hydrateOwedPath: after a reset the state is caught up first, so the owed file is still written (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      readModel.markReplayPending();
      const a = env.contentPath("", "a", 1);
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "hydrated");
      assertEquals(await readOrAbsent(a), "a@1");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel: a lazy load lists no owed file as unsynced, and the check in a later boot leaves owed files absent (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const first = env.open({
      lazyModelFiles: true,
      bootIdentity: () => Promise.resolve("boot-1"),
    });
    let owed: number;
    try {
      await first.catchUp(signal());
      owed = first.owedCount();
    } finally {
      await first.close();
    }
    const db = stateDb(env);
    try {
      const listed = (db.prepare(
        "SELECT COUNT(*) AS n FROM unsynced_keys AS u JOIN owed_files AS o ON o.namespace = u.namespace AND o.record_key = u.record_key",
      ).get() as { n: number }).n;
      assertEquals(listed, 0);
    } finally {
      db.close();
    }
    const later = env.open({
      lazyModelFiles: true,
      bootIdentity: () => Promise.resolve("boot-2"),
    });
    try {
      await later.catchUp(signal());
      assertEquals(later.owedCount(), owed);
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
      assertEquals(await readOrAbsent(configPath(env)), "cfg: 1\n");
    } finally {
      await later.close();
    }
  });
});

Deno.test("SqliteReadModel.recover: a targeted recovery takes owed files as absent by design: none counts as missing, a dirty name's is not written, and one found torn is put back and forgotten (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    const names = Array.from(
      { length: TARGETED_FILES_FLOOR + 50 },
      (_, i) => `n${i}`,
    );
    await env.append(
      1,
      "",
      await Promise.all(names.map((name) => savePut(name, 1))),
    );
    await env.append(2, "", [await savePut("a", 1), versionOp("a", 1)]);
    await env.append(3, "", [await savePut("b", 1), versionOp("b", 1)]);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const first = env.open({ lazyModelFiles: true });
    let owed: number;
    try {
      await first.catchUp(signal());
      owed = first.owedCount();
    } finally {
      await first.close();
    }
    assert(owed > TARGETED_FILES_FLOOR);
    const since = Date.now() + 60_000;
    const torn = env.contentPath("", "b", 1);
    await writeLocal(torn, "torn");
    await touchAfter(torn, since);
    await writeUncommittedRow(env, "a", 2);
    recordWholeCheckout(env);
    const readModel = env.open({
      lazyModelFiles: true,
      clock: () => new Date(since + 60_000),
    });
    try {
      const { attributes } = await recoverWithSpan(
        readModel,
        targetedOptions(since),
      );
      assertEquals(attributes["path"], "targeted");
      assertEquals(attributes["fallback"], undefined);
      assertEquals(attributes["files_restored"], 1);
      assertEquals(readModel.owedCount(), owed - 1);
    } finally {
      await readModel.close();
    }
    assertEquals(await readOrAbsent(torn), "b@1");
    assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
    assertEquals(await readOrAbsent(env.contentPath("", "n0", 1)), undefined);
  });
});

Deno.test("SqliteReadModel.hydrateOwedPath: an owed path holding a file another live writer journaled is left to that writer (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    await lazyBase(env);
    const readModel = env.open({
      lazyModelFiles: true,
      liveWriters: () => Promise.resolve(new Map([["other", "cli-2"]])),
    });
    try {
      await readModel.catchUp(signal());
      const journal = new TouchedScopeJournal(
        join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
        "other",
      );
      try {
        journal.record(
          crypto.randomUUID(),
          "",
          `data/${MODEL_TYPE.normalized}/${MODEL_ID}/a`,
        );
      } finally {
        journal.close();
      }
      const a = env.contentPath("", "a", 1);
      await writeLocal(a, "the other writer's");
      assertEquals(await readModel.hydrateOwedPath(a, signal()), "not_owed");
      assertEquals(await readOrAbsent(a), "the other writer's");
      const b = env.contentPath("", "b", 1);
      assertEquals(await readModel.hydrateOwedPath(b, signal()), "hydrated");
      assertEquals(await readOrAbsent(b), "b@1");
    } finally {
      await readModel.close();
    }
  });
});

function metadataPut(name: string, version: number): Promise<PutOp> {
  return putOp({
    intent: modelIntent({ kind: "data.save", name, version }),
    key: RecordKey.create(
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/${version}/metadata.yaml`,
    ),
    inline: base64(`name: ${name}\n`),
  });
}

Deno.test("SqliteReadModel.catchUp: under lazyModelFiles a tail page owes a new content file and writes its metadata; hydrated, it holds the put's bytes, and a put over a file on disk is written at once (swamp-club#5108)", async () => {
  await withEnv(async (env) => {
    const seq = await lazyBase(env);
    const readModel = env.open({ lazyModelFiles: true });
    try {
      await readModel.catchUp(signal());
      const owed = readModel.owedCount();
      const blob = await env.chunkStore.write(
        SOLO_NAMESPACE,
        new Uint8Array(30_000).fill(9),
        signal(),
      );
      await env.append(seq + 1, "", [
        await savePut("c", 1),
        await metadataPut("c", 1),
        versionOp("c", 1),
      ]);
      await env.append(seq + 2, "", [
        await blobPut("d", 1, blob),
        versionOp("d", 1),
      ]);
      await readModel.catchUp(signal());
      const c = env.contentPath("", "c", 1);
      const d = env.contentPath("", "d", 1);
      assertEquals(await readOrAbsent(c), undefined);
      assertEquals(await readOrAbsent(d), undefined);
      assertEquals(
        await readOrAbsent(join(dirname(c), "metadata.yaml")),
        "name: c\n",
      );
      assertEquals(readModel.owedCount(), owed + 2);
      assertEquals(await readModel.hydrateOwedPath(c, signal()), "hydrated");
      assertEquals(await readOrAbsent(c), "c@1");
      assertEquals(await readModel.hydrateOwedPath(d, signal()), "hydrated");
      assertEquals(await Deno.readFile(d), new Uint8Array(30_000).fill(9));

      await env.append(seq + 3, "", [
        await savePut("c", 1, "c@1 again", undefined, "data.append"),
        versionOp("c", 1),
      ]);
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(c), "c@1 again");
      assertEquals(await readModel.hydrateOwedPath(c, signal()), "not_owed");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: its span times the section's lock wait and checks, the at-risk retry and each part of applying a page (swamp-club#5118)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("b", 1), versionOp("b", 1)]);
    const readModel = env.open();
    try {
      await withCapturedSpans(async (spans) => {
        await readModel.catchUp(signal());
        const span = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
        for (
          const name of [
            "readmodel.lock_wait_ms",
            "readmodel.open_checks_ms",
            "at_risk_ms",
            "apply_ms",
            "others_journaled_ms",
            "changes_ms",
            "pool_ms",
            "state_commit_ms",
            "release_ms",
            "tell_ms",
            "unreadable_ms",
          ]
        ) {
          assertEquals(
            typeof span.attributes[`swamp.datastore.v3.${name}`],
            "number",
            name,
          );
        }
      });
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a catch-up that finds the read model complete and applies nothing writes no completion (swamp-club#5118)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("b", 1), versionOp("b", 1)]);
    const readModel = env.open();
    try {
      await withCapturedSpans(async (spans) => {
        await readModel.catchUp(signal());
        await readModel.catchUp(signal());
        const catchUps = spans.filter((span) =>
          span.name === "swamp.datastore.v3.readmodel.catchup"
        );
        assertEquals(catchUps.length, 2);
        assertEquals(
          typeof catchUps[0].attributes["swamp.datastore.v3.complete_ms"],
          "number",
        );
        assertEquals(
          catchUps[1].attributes["swamp.datastore.v3.complete_ms"],
          undefined,
        );
      });
      assertEquals(readModel.isComplete(), true);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: other processes' at-risk copies are listed at most once per interval (swamp-club#5118)", async () => {
  await withEnv(async (env) => {
    let now = Date.parse("2026-11-26T12:00:00Z");
    const readModel = env.open({ clock: () => new Date(now) });
    try {
      await withCapturedSpans(async (spans) => {
        const listed = () =>
          spans.filter((span) =>
            span.name === "swamp.datastore.v3.readmodel.catchup"
          ).map((span) => span.attributes["swamp.datastore.v3.at_risk_listed"]);
        await readModel.catchUp(signal());
        now += AT_RISK_LIST_EVERY_MS - 1;
        await readModel.catchUp(signal());
        now += 1;
        await readModel.catchUp(signal());
        assertEquals(listed(), [1, undefined, 1]);
      });
    } finally {
      await readModel.close();
    }
  });
});

/** a base of these names, two versions each, compacted */
async function namedBase(env: Env, names: readonly string[]): Promise<void> {
  let seq = 0;
  for (const version of [1, 2]) {
    for (const name of names) {
      await env.append(++seq, "", [
        await savePut(name, version),
        versionOp(name, version),
      ]);
    }
  }
  await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
}

function catalogFlags(env: Env): string[] {
  const db = new DatabaseSync(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    { readOnly: true },
  );
  try {
    return (db.prepare(
      "SELECT data_name, version, is_latest, is_step_latest FROM catalog ORDER BY data_name, version",
    ).all() as {
      data_name: string;
      version: number;
      is_latest: number;
      is_step_latest: number;
    }[]).map((r) =>
      `${r.data_name}@${r.version}:${r.is_latest}${r.is_step_latest}`
    );
  } finally {
    db.close();
  }
}

Deno.test("SqliteReadModel.catchUp: a base load writes its names' catalog rows in one batch, not a transaction a name, flagged as a replay flags them (swamp-club#5122)", async () => {
  await withEnv(async (env) => {
    const names = ["a", "b", "c", "d"];
    await namedBase(env, names);
    const inner = V3Catalog.open(
      join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
    );
    const counts = { batches: 0, unbatched: 0 };
    let open = false;
    const ending = new Set([
      "commitBatch",
      "commitBatchInSlices",
      "rollbackBatch",
    ]);
    const catalog = new Proxy(inner, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (property === "beginBatch") {
            counts.batches++;
            open = true;
          } else if (ending.has(String(property))) {
            open = false;
          } else if (property === "apply" && !open) {
            counts.unbatched++;
          }
          return value.apply(target, args);
        };
      },
    });
    const readModel = env.open({ catalog });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(counts, { batches: 1, unbatched: 0 });
    assertEquals(
      catalogFlags(env),
      names.flatMap((name) => [`${name}@1:00`, `${name}@2:11`]),
    );
  });
});

Deno.test("SqliteReadModel.catchUp: a base load stages many base pages in one transaction (swamp-club#5122)", async () => {
  await withEnv(async (env) => {
    const names = ["a", "b", "c", "d", "e"];
    await namedBase(env, names);
    const stageBase = ReadModelState.prototype.stageBase;
    const staged: number[] = [];
    ReadModelState.prototype.stageBase = function (
      this: ReadModelState,
      ...args: Parameters<typeof stageBase>
    ) {
      staged.push(args[0].length);
      return stageBase.apply(this, args);
    };
    try {
      const readModel = env.open({ pageSize: 2 });
      try {
        await readModel.catchUp(signal());
      } finally {
        await readModel.close();
      }
    } finally {
      ReadModelState.prototype.stageBase = stageBase;
    }
    assertEquals(staged.length, 1);
    assert(staged[0] > 2, `staged ${staged[0]} entries`);
    assertEquals(
      catalogFlags(env),
      names.flatMap((name) => [`${name}@1:00`, `${name}@2:11`]),
    );
    for (const name of names) {
      assertEquals(
        await readOrAbsent(env.contentPath("", name, 2)),
        `${name}@2`,
      );
    }
  });
});

function otherModelId(i: number): string {
  return `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
}

function modelPartitionOf(id: string) {
  return partitionOf({ kind: "model", type: MODEL_TYPE, id });
}

function modelKeyOf(
  id: string,
  name: string,
  version: number,
  file = "raw",
): RecordKey {
  return RecordKey.create(
    `data/${MODEL_TYPE.normalized}/${id}/${name}/${version}/${file}`,
  );
}

function putOf(
  id: string,
  name: string,
  version: number,
  text = `${name}@${version}`,
  key = modelKeyOf(id, name, version),
): Promise<PutOp> {
  return putOp({
    intent: createIntent({
      kind: "data.save",
      name,
      version,
      model: modelRef(MODEL_TYPE, id),
    }),
    key,
    inline: base64(text),
  });
}

function versionOf(id: string, name: string, version: number): Op {
  return dataVersionOp({
    key: modelKeyOf(id, name, version, "metadata.yaml"),
    metadata: metadata(name, version),
  });
}

function deleteOf(id: string, name: string, version: number): Op {
  return tombstoneOp({
    intent: createIntent({
      kind: "data.delete",
      name,
      version,
      model: modelRef(MODEL_TYPE, id),
    }),
    key: modelKeyOf(id, name, version),
  });
}

async function appendTo(
  store: SqliteCommitStore,
  id: string,
  seq: number,
  ops: readonly Op[],
  txnId = `txn-${id}-${seq}`,
): Promise<void> {
  await store.append(
    modelCommit(seq, ops, { partition: modelPartitionOf(id), txnId }),
  );
}

async function repairScopeOf(
  store: SqliteCommitStore,
  partition: ReturnType<typeof modelPartitionOf>,
  fromSeq: number,
): Promise<PartitionRepairScope> {
  const changes = await store.readPartition("", partition, fromSeq, 10_000);
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const { commit } of changes) {
    for (const op of commit.ops) {
      if (op.kind === "put" || op.kind === "tombstone") {
        keys.add(op.key.toString());
      }
    }
    for (const name of catalogNamesOfCommit(commit)) names.add(name);
  }
  return {
    keys: [...keys].sort(),
    names: [...names].sort(),
    minCursor: Math.min(...changes.map((change) => change.cursor)),
  };
}

async function dropAndRepair(
  store: SqliteCommitStore,
  readModel: SqliteReadModel,
  partition: ReturnType<typeof modelPartitionOf>,
  fromSeq: number,
  scope?: PartitionRepairScope,
): Promise<{ path: unknown; fallback: unknown; commits: unknown }> {
  const repairScope = scope ?? await repairScopeOf(store, partition, fromSeq);
  await store.dropObservedFrom("", partition, fromSeq);
  let found: { path: unknown; fallback: unknown; commits: unknown } = {
    path: undefined,
    fallback: undefined,
    commits: undefined,
  };
  await withCapturedSpans(async (spans) => {
    await readModel.repairPartition("", partition, fromSeq - 1, repairScope, {
      since: 0,
      admits: () => true,
      signal: signal(),
    });
    const span = findSpan(
      spans,
      "swamp.datastore.v3.readmodel.repair_partition",
    );
    found = {
      path: span.attributes[
        "swamp.datastore.v3.readmodel.repair_partition.path"
      ],
      fallback: span.attributes[
        "swamp.datastore.v3.readmodel.repair_partition.fallback"
      ],
      commits: span.attributes["swamp.datastore.v3.commits"],
    };
  });
  return found;
}

const COMPARED_STATE_TABLES = [
  "partition_progress",
  "live_records",
  "data_versions",
  "materialised_keys",
  "owed_files",
  "unreadable_records",
];

async function projectionOf(repoDir: string): Promise<unknown> {
  const stateDir = readModelStateDir(repoDir);
  const state = new DatabaseSync(join(stateDir, READ_MODEL_STATE_FILE), {
    readOnly: true,
  });
  const tables: Record<string, unknown> = {};
  try {
    for (const table of COMPARED_STATE_TABLES) {
      tables[table] = state.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`)
        .all();
    }
  } finally {
    state.close();
  }
  const catalog = new DatabaseSync(join(stateDir, CATALOG_V3_FILE), {
    readOnly: true,
  });
  try {
    tables.catalog = catalog.prepare(
      "SELECT namespace, type_normalized, model_id, data_name, version, id, size FROM catalog ORDER BY 1, 2, 3, 4, 5",
    ).all();
  } finally {
    catalog.close();
  }
  const files: Record<string, string> = {};
  const root = v3CacheRoot(repoDir, "");
  const walkDir = async (dir: string, prefix: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (rel === "data" || rel.startsWith("data/")) {
        if (entry.isDirectory) await walkDir(join(dir, entry.name), rel);
        else files[rel] = await Deno.readTextFile(join(dir, entry.name));
      } else if (prefix === "" && entry.isDirectory && entry.name === "data") {
        await walkDir(join(dir, entry.name), rel);
      }
    }
  };
  await walkDir(root, "");
  return {
    tables,
    files: Object.fromEntries(
      Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  };
}

async function freshProjection(env: Env): Promise<unknown> {
  const repoDir = join(dirname(env.repoDir), `fresh-${crypto.randomUUID()}`);
  const fresh = SqliteReadModel.open({
    commitStore: env.store,
    chunkStore: env.chunkStore,
    cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
    stateDir: readModelStateDir(repoDir),
    follower: true,
  });
  try {
    await fresh.catchUp(signal());
  } finally {
    await fresh.close();
  }
  return await projectionOf(repoDir);
}

const FOLLOWER = { follower: true };

Deno.test("SqliteReadModel.repairPartition: rolls back only the diverged partition, reading no other partition's commits and never clearing the catalog (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const p = MODEL_ID;
    const partition = modelPartitionOf(p);
    for (let i = 1; i <= 20; i++) {
      const id = otherModelId(i);
      await appendTo(env.store, id, 1, [
        await putOf(id, "u", 1),
        versionOf(id, "u", 1),
      ]);
    }
    await appendTo(env.store, p, 1, [
      await putOf(p, "a", 1),
      versionOf(p, "a", 1),
    ]);
    await appendTo(env.store, p, 2, [
      await putOf(p, "b", 1),
      versionOf(p, "b", 1),
    ]);
    // the diverged tail: a version bump, a tombstone and a new name
    await appendTo(env.store, p, 3, [
      await putOf(p, "a", 2),
      versionOf(p, "a", 2),
    ]);
    await appendTo(env.store, p, 4, [deleteOf(p, "b", 1)]);
    await appendTo(env.store, p, 5, [
      await putOf(p, "c", 1),
      versionOf(p, "c", 1),
    ]);
    const stateDir = readModelStateDir(env.repoDir);
    const clears: string[] = [];
    const inner = V3Catalog.open(join(stateDir, CATALOG_V3_FILE));
    const catalog = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "clear" || property === "clearInSlices") {
          clears.push(property);
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const reads: string[] = [];
    const feedRead: string[] = [];
    const store = env.store;
    const counting = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "readPartition") {
          return (...args: Parameters<SqliteCommitStore["readPartition"]>) => {
            reads.push(args[1].toString());
            return target.readPartition(...args);
          };
        }
        if (property === "changesSince") {
          return async (
            ...args: Parameters<SqliteCommitStore["changesSince"]>
          ) => {
            const page = await target.changesSince(...args);
            for (const { commit } of page) {
              feedRead.push(commit.partition.toString());
            }
            return page;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const readModel = env.open({ ...FOLLOWER, catalog, commitStore: counting });
    try {
      await readModel.catchUp(signal());
      assertEquals(await readOrAbsent(env.contentPath("", "c", 1)), "c@1");
      assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), undefined);
      reads.length = 0;
      feedRead.length = 0;
      clears.length = 0;

      const repaired = await dropAndRepair(env.store, readModel, partition, 3);

      assertEquals(repaired.path, "targeted");
      assertEquals(repaired.commits, 0, "no commit was applied");
      // a kept inline put is read back by its position
      assertEquals(
        [...new Set([...reads, ...feedRead])],
        [partition.toString()],
        "only the repaired partition's commits were read",
      );
      assertEquals(clears, [], "the catalog was never cleared");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), "a@1");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 2)), undefined);
      assertEquals(await readOrAbsent(env.contentPath("", "b", 1)), "b@1");
      assertEquals(await readOrAbsent(env.contentPath("", "c", 1)), undefined);
      assertEquals(
        await projectionOf(env.repoDir),
        await freshProjection(env),
      );

      // serve's lineage replaces the dropped tail
      await appendTo(env.store, p, 3, [
        await putOf(p, "c", 1, "c from serve"),
        versionOf(p, "c", 1),
      ], "serve-3");
      await readModel.catchUp(signal());
      assertEquals(
        await readOrAbsent(env.contentPath("", "c", 1)),
        "c from serve",
      );
      assertEquals(
        await projectionOf(env.repoDir),
        await freshProjection(env),
      );
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.repairPartition: a key put then tombstoned in the kept history keeps its first put's mark, and a dropped put-then-tombstone leaves no row (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const p = MODEL_ID;
    const partition = modelPartitionOf(p);
    await appendTo(env.store, p, 1, [
      await putOf(p, "y", 1),
      versionOf(p, "y", 1),
    ]);
    await appendTo(env.store, p, 2, [deleteOf(p, "y", 1)]);
    await appendTo(env.store, p, 3, [
      await putOf(p, "y", 1, "y again"),
      versionOf(p, "y", 1),
    ]);
    await appendTo(env.store, p, 4, [
      await putOf(p, "x", 1),
      versionOf(p, "x", 1),
    ]);
    await appendTo(env.store, p, 5, [deleteOf(p, "x", 1)]);
    const readModel = env.open(FOLLOWER);
    try {
      await readModel.catchUp(signal());
      const repaired = await dropAndRepair(env.store, readModel, partition, 3);
      assertEquals(repaired.path, "targeted");
      assertEquals(
        await projectionOf(env.repoDir),
        await freshProjection(env),
      );
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.repairPartition: a partition whose kept history starts in the compacted base rolls back to the base's rows as a replay loads them (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const p = MODEL_ID;
    const partition = modelPartitionOf(p);
    await appendTo(env.store, p, 1, [
      await putOf(p, "a", 1),
      versionOf(p, "a", 1),
    ]);
    await appendTo(env.store, p, 2, [
      await putOf(p, "z", 1),
      versionOf(p, "z", 1),
    ]);
    await appendTo(env.store, p, 3, [deleteOf(p, "z", 1)]);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    await appendTo(env.store, p, 4, [
      await putOf(p, "b", 1),
      versionOf(p, "b", 1),
    ]);
    // dropped: rewrites a base-held key, revives a base tombstone, adds one
    await appendTo(env.store, p, 5, [
      await putOf(p, "a", 1, "a rewritten"),
      versionOf(p, "a", 1),
    ]);
    await appendTo(env.store, p, 6, [
      await putOf(p, "z", 1, "z revived"),
      versionOf(p, "z", 1),
      await putOf(p, "n", 1),
      versionOf(p, "n", 1),
    ]);
    const readModel = env.open(FOLLOWER);
    try {
      await readModel.catchUp(signal());
      assertEquals(
        await readOrAbsent(env.contentPath("", "a", 1)),
        "a rewritten",
      );
      const repaired = await dropAndRepair(env.store, readModel, partition, 5);
      assertEquals(repaired.path, "targeted");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), "a@1");
      assertEquals(await readOrAbsent(env.contentPath("", "z", 1)), undefined);
      assertEquals(
        await projectionOf(env.repoDir),
        await freshProjection(env),
      );
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.repairPartition: each case it cannot show sound rebuilds the whole read model, recording why (swamp-club#5127)", async () => {
  const cases: {
    readonly name: string;
    readonly fallback: string;
    readonly arrange?: (env: Env) => void | Promise<void>;
    readonly scope?: (
      scope: PartitionRepairScope,
    ) => PartitionRepairScope;
    readonly keep?: number;
  }[] = [
    {
      name: "a key of another aggregate",
      fallback: "key_outside_partition",
      scope: (scope) => ({
        ...scope,
        keys: [...scope.keys, modelKeyOf(otherModelId(1), "u", 1).toString()],
      }),
    },
    {
      name: "a key another partition holds live",
      fallback: "shared_key",
      arrange: async (env) => {
        const id = otherModelId(2);
        await appendTo(env.store, id, 1, [
          await putOf(id, "c", 1, "theirs", modelKeyOf(MODEL_ID, "c", 1)),
        ]);
      },
    },
    {
      name: "a dropped put the scope leaves out",
      fallback: "scope_incomplete",
      scope: (scope) => ({
        ...scope,
        keys: scope.keys.filter((key) => !key.includes("/c/")),
      }),
    },
    {
      name: "a full rebuild left unfinished",
      fallback: "rebuild_in_progress",
      arrange: (env) => {
        const state = ReadModelState.open(
          join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
        );
        try {
          state.markRebuildStarted(false, 0);
        } finally {
          state.close();
        }
      },
    },
    {
      name: "a base load part way",
      fallback: "base_load_staged",
      arrange: (env) => {
        const state = ReadModelState.open(
          join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
        );
        try {
          state.touchKeys([{ namespace: "", record_key: "data/x" }]);
        } finally {
          state.close();
        }
      },
    },
    {
      name: "a copy whose head moved past the kept one",
      fallback: "head_moved",
      keep: 1,
    },
  ];
  for (const c of cases) {
    await withEnv(async (env) => {
      const p = MODEL_ID;
      const partition = modelPartitionOf(p);
      await appendTo(env.store, p, 1, [
        await putOf(p, "a", 1),
        versionOf(p, "a", 1),
      ]);
      await appendTo(env.store, p, 2, [
        await putOf(p, "a", 2),
        versionOf(p, "a", 2),
      ]);
      await appendTo(env.store, p, 3, [
        await putOf(p, "c", 1),
        versionOf(p, "c", 1),
      ]);
      const readModel = env.open(FOLLOWER);
      try {
        await readModel.catchUp(signal());
        await c.arrange?.(env);
        if (c.fallback === "shared_key") await readModel.catchUp(signal());
        const scope = await repairScopeOf(env.store, partition, 3);
        await env.store.dropObservedFrom("", partition, 3);
        await withCapturedSpans(async (spans) => {
          await readModel.repairPartition(
            "",
            partition,
            c.keep ?? 2,
            c.scope?.(scope) ?? scope,
            { since: 0, admits: () => true, signal: signal() },
          );
          const span = findSpan(
            spans,
            "swamp.datastore.v3.readmodel.repair_partition",
          );
          assertEquals(
            span.attributes[
              "swamp.datastore.v3.readmodel.repair_partition.path"
            ],
            "full",
            c.name,
          );
          assertEquals(
            span.attributes[
              "swamp.datastore.v3.readmodel.repair_partition.fallback"
            ],
            c.fallback,
            c.name,
          );
        });
        assertEquals(
          await readOrAbsent(env.contentPath("", "c", 1)),
          c.fallback === "shared_key" ? "theirs" : undefined,
          c.name,
        );
      } finally {
        await readModel.close();
      }
    }, FOLLOWER);
  }
});

Deno.test("SqliteReadModel.repairPartition: a config partition is rebuilt whole, as its keys may be shared (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const readModel = env.open(FOLLOWER);
    try {
      await readModel.catchUp(signal());
      await withCapturedSpans(async (spans) => {
        await readModel.repairPartition(
          "",
          partitionOf({
            kind: "config",
            definitionKind: "model",
            name: "web",
          }),
          0,
          { keys: ["config/models/web.yaml"], names: [], minCursor: 1 },
          { since: 0, admits: () => true, signal: signal() },
        );
        const span = findSpan(
          spans,
          "swamp.datastore.v3.readmodel.repair_partition",
        );
        assertEquals(
          span.attributes[
            "swamp.datastore.v3.readmodel.repair_partition.fallback"
          ],
          "partition_kind",
        );
      });
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.repairPartition: where the filesystem folds spellings, a key spelled like another the state knows rebuilds whole (swamp-club#5127)", async () => {
  for (const folding of ["canonical", "off"] as const) {
    await withEnv(async (env) => {
      const p = MODEL_ID;
      const partition = modelPartitionOf(p);
      await appendTo(env.store, p, 1, [
        await putOf(p, "A", 1),
        versionOf(p, "A", 1),
      ]);
      await appendTo(env.store, p, 2, [
        await putOf(p, "a", 1),
        versionOf(p, "a", 1),
      ]);
      const readModel = env.open({ ...FOLLOWER, spellingFolding: folding });
      try {
        await readModel.catchUp(signal());
        const repaired = await dropAndRepair(
          env.store,
          readModel,
          partition,
          2,
        );
        if (folding === "canonical") {
          assertEquals(repaired, {
            path: "full",
            fallback: "folded_alias",
            commits: repaired.commits,
          });
        } else {
          assertEquals(repaired.path, "targeted");
        }
      } finally {
        await readModel.close();
      }
    }, FOLLOWER);
  }
});

Deno.test("SqliteReadModel.repairPartition: a kept file that cannot be put back rebuilds the whole read model in the same call (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const p = MODEL_ID;
    const partition = modelPartitionOf(p);
    // a kept put whose chunk no store holds: the read model applied it as
    // unreadable, and a dropped put replaced it
    const missing = await env.chunkStore.write(
      SOLO_NAMESPACE,
      new TextEncoder().encode("lost content"),
      signal(),
    );
    await appendTo(env.store, p, 1, [
      await blobPut("a", 1, missing),
      versionOf(p, "a", 1),
    ]);
    await appendTo(env.store, p, 2, [
      await putOf(p, "a", 1, "a replaced"),
      versionOf(p, "a", 1),
    ]);
    const storage = new MemoryStorage();
    const readModel = env.open({
      ...FOLLOWER,
      chunkStore: new ChunkStore(storage),
    });
    try {
      await readModel.catchUp(signal());
      assertEquals(
        await readOrAbsent(env.contentPath("", "a", 1)),
        "a replaced",
      );
      const repaired = await dropAndRepair(env.store, readModel, partition, 2);
      assertEquals(repaired.path, "full");
      assertEquals(repaired.fallback, "restore_failed");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
      const state = new DatabaseSync(
        join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
        { readOnly: true },
      );
      try {
        assertEquals(
          state.prepare(
            "SELECT 1 FROM meta WHERE key = 'partition_repair'",
          ).get(),
          undefined,
          "the full rebuild cleared the rollback's marker",
        );
      } finally {
        state.close();
      }
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.repairPartition: a repair cut short after the rollback is never read half done: the next section replays every commit, and the repair run again rebuilds whole (swamp-club#5127)", async () => {
  await withEnv(async (env) => {
    const p = MODEL_ID;
    const partition = modelPartitionOf(p);
    await appendTo(env.store, p, 1, [
      await putOf(p, "a", 1),
      versionOf(p, "a", 1),
    ]);
    await appendTo(env.store, p, 2, [
      await putOf(p, "a", 2),
      versionOf(p, "a", 2),
    ]);
    const stateDir = readModelStateDir(env.repoDir);
    const controller = new AbortController();
    let cut = true;
    const inner = V3Catalog.open(join(stateDir, CATALOG_V3_FILE));
    const catalog = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "apply") {
          return (...args: Parameters<V3Catalog["apply"]>) => {
            // the process dies once the state rolled back
            if (cut && args[2].length > 0 && !controller.signal.aborted) {
              const state = new DatabaseSync(
                join(stateDir, READ_MODEL_STATE_FILE),
                { readOnly: true },
              );
              const marked = state.prepare(
                "SELECT 1 FROM meta WHERE key = 'partition_repair'",
              ).get() !== undefined;
              state.close();
              if (marked) {
                controller.abort(new Error("power cut"));
                throw new Error("power cut");
              }
            }
            return target.apply(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const readModel = env.open({ ...FOLLOWER, catalog });
    try {
      await readModel.catchUp(signal());
      const scope = await repairScopeOf(env.store, partition, 2);
      await env.store.dropObservedFrom("", partition, 2);
      await assertRejects(
        () =>
          readModel.repairPartition("", partition, 1, scope, {
            since: 0,
            admits: () => true,
            signal: controller.signal,
          }),
        Error,
        "power cut",
      );
      cut = false;
      await withCapturedSpans(async (spans) => {
        await readModel.repairPartition("", partition, 1, scope, {
          since: 0,
          admits: () => true,
          signal: signal(),
        });
        const span = findSpan(
          spans,
          "swamp.datastore.v3.readmodel.repair_partition",
        );
        assertEquals(
          span.attributes["swamp.datastore.v3.readmodel.repair_partition.path"],
          "full",
        );
        assertEquals(
          span.attributes[
            "swamp.datastore.v3.readmodel.repair_partition.fallback"
          ],
          "state_reset",
        );
      });
      await readModel.catchUp(signal());
      assertEquals(
        await projectionOf(env.repoDir),
        await freshProjection(env),
      );
    } finally {
      await readModel.close();
    }
  }, FOLLOWER);
});

Deno.test("SqliteReadModel.removeNoLongerShown: after a restore drops a commit, the replay's sweep removes its catalog version and file, and keeps a file someone else rewrote (swamp-club#5145)", async () => {
  await withEnv(async (env) => {
    await env.append(1, "", [await savePut("a", 1), versionOp("a", 1)]);
    const mark = env.store.highWaterMark();
    await env.append(2, "", [
      await savePut("a", 2),
      versionOp("a", 2),
      await savePut("b", 1),
      versionOp("b", 1),
    ]);
    const readModel = env.open();
    try {
      await readModel.catchUp(signal());
      assertEquals(
        env.catalogRows().map((row) => row.slice(0, 3)),
        [["", "a", 1], ["", "a", 2], ["", "b", 1]],
      );
      // another writer's content at the path of a dropped commit's file
      await writeLocal(env.contentPath("", "b", 1), "another writer's");
      await env.store.truncateAfter(mark);
      const shown = readModel.shownOutputs();
      readModel.markReplayPending();
      await readModel.catchUp(signal());
      await readModel.removeNoLongerShown(shown, signal());
      assertEquals(
        env.catalogRows().map((row) => row.slice(0, 3)),
        [["", "a", 1]],
      );
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), "a@1");
      assertEquals(await readOrAbsent(env.contentPath("", "a", 2)), undefined);
      assertEquals(
        await readOrAbsent(env.contentPath("", "b", 1)),
        "another writer's",
      );
    } finally {
      await readModel.close();
    }
  });
});

// as the GCS extension throws a listObjects failure from a chunk get
function gcsFailure(status: number): Error {
  const error = Object.assign(
    new Error(`GCS listObjects failed HTTP ${status} backendError`),
    { httpStatusCode: status, code: "backendError" },
  );
  error.name = "GcsOperationError";
  return error;
}

for (
  const [status, applies] of [[503, true], [404, false]] as const
) {
  Deno.test(
    `SqliteReadModel.catchUp: with serve's chunk read retry, one HTTP ${status} reading a chunk ${
      applies
        ? "is retried and the commit applied"
        : "is not retried and fails the apply"
    }`,
    async () => {
      await withEnv(async (env) => {
        const storage = new MemoryStorage();
        const sleeps: number[] = [];
        const chunkStore = new ChunkStore(storage, {
          readRetry: chunkReadRetryPolicy({
            sleep: (ms) => {
              sleeps.push(ms);
              return Promise.resolve();
            },
          }),
        });
        const content = new Uint8Array(20_000).fill(7);
        const blob = await chunkStore.write(SOLO_NAMESPACE, content, signal());
        await env.append(1, "", [
          await blobPut("a", 1, blob),
          versionOp("a", 1),
        ]);
        let gets = 0;
        let failures = 1;
        const get = storage.get.bind(storage);
        storage.get = (namespace, sha256, abort) => {
          gets++;
          if (failures-- > 0) return Promise.reject(gcsFailure(status));
          return get(namespace, sha256, abort);
        };
        const readModel = env.open({ chunkStore });
        try {
          if (applies) {
            await readModel.catchUp(signal());
            assertEquals(
              await Deno.readFile(env.contentPath("", "a", 1)),
              content,
            );
            assertEquals(gets, 2);
            assertEquals(sleeps.length, 1);
          } else {
            await assertRejects(
              () => readModel.catchUp(signal()),
              ReadModelApplyError,
              `HTTP ${status}`,
            );
            assertEquals(gets, 1);
            assertEquals(sleeps, []);
          }
        } finally {
          await readModel.close();
        }
      });
    },
  );
}

/** serve with a batch read: absent hashes come back missing, single reads counted */
class BatchServe extends MemoryStorage {
  readonly singles = new Map<string, number>();
  getMany(namespace: string, hashes: readonly string[]) {
    const chunks = new Map<string, Uint8Array>();
    const missing: string[] = [];
    for (const hash of hashes) {
      const bytes = this.chunks.get(`${namespace}/${hash}`);
      if (bytes === undefined) missing.push(hash);
      else chunks.set(hash, bytes);
    }
    return Promise.resolve({ chunks, missing, undecided: [], deferred: [] });
  }
  override get(namespace: string, sha256: string, signal: AbortSignal) {
    this.singles.set(sha256, (this.singles.get(sha256) ?? 0) + 1);
    return super.get(namespace, sha256, signal);
  }
}

Deno.test("SqliteReadModel.catchUp: a chunk the page's batch read reported missing is never read again singly, and a later page reads it once it is there (swamp-club#5219)", async () => {
  await withEnv(async (env) => {
    const serve = new BatchServe();
    const author = new ChunkStore(serve);
    const gone = await author.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(7),
      signal(),
    );
    const kept = await author.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(8),
      signal(),
    );
    const goneKeys = [...serve.chunks.keys()].filter((key) =>
      hashesOf(gone).some((hash) => key.endsWith(`/${hash}`))
    );
    const held = new Map(goneKeys.map((key) => [key, serve.chunks.get(key)!]));
    for (const key of goneKeys) serve.chunks.delete(key);
    await env.append(1, "", [
      await blobPut("a", 1, gone),
      versionOp("a", 1),
      await blobPut("b", 1, kept),
      versionOp("b", 1),
    ]);
    const cache = new CachedServeStorage(join(env.repoDir, "cache"), serve);
    const readModel = env.open({ chunkStore: new ChunkStore(cache) });
    try {
      await readModel.catchUp(signal());
      for (const hash of hashesOf(gone)) {
        assertEquals(serve.singles.get(hash) ?? 0, 0, "no single read");
      }
      assertEquals(await readOrAbsent(env.contentPath("", "a", 1)), undefined);
      assert(await readOrAbsent(env.contentPath("", "b", 1)) !== undefined);

      for (const [key, bytes] of held) serve.chunks.set(key, bytes);
      await env.append(2, "", [
        await blobPut("d", 1, gone),
        versionOp("d", 1),
      ]);
      await readModel.catchUp(signal());
      assert(
        await readOrAbsent(env.contentPath("", "d", 1)) !== undefined,
        "a later page reads the chunk that appeared",
      );
    } finally {
      await readModel.close();
    }
  });
});

/** a deep history on a few names, then many shallow ones, caught up */
async function deepAndShallowCheckout(
  env: Env,
  deep: { readonly names: number; readonly versions: number },
  shallow: number,
): Promise<void> {
  let seq = 1;
  for (let d = 0; d < deep.names; d++) {
    const ops: Op[] = [];
    for (let v = 1; v <= deep.versions; v++) {
      ops.push(await savePut(`deep${d}`, v), versionOp(`deep${d}`, v));
    }
    await env.append(seq++, "", ops);
  }
  const ops: Op[] = [];
  for (let i = 0; i < shallow; i++) {
    ops.push(await savePut(`s${i}`, 1), versionOp(`s${i}`, 1));
  }
  if (ops.length > 0) await env.append(seq, "", ops);
  const readModel = env.open({ clock: () => new Date(1_000) });
  try {
    await readModel.catchUp(signal());
  } finally {
    await readModel.close();
  }
}

Deno.test("SqliteReadModel.recover: names left by several killed writers stay targeted while they own few of the files a deep history holds, and their uncommitted versions are removed (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    await deepAndShallowCheckout(env, { names: 10, versions: 100 }, 200);
    const committed = env.catalogRows().length;
    const since = Date.now() + 60_000;
    // four killed writers, forty distinct names each
    for (let i = 0; i < 160; i++) await writeUncommittedRow(env, `s${i}`, 2);
    const readModel = env.open();
    try {
      const result = await recoverWithSpan(readModel, targetedOptions(since));
      assertEquals(result.attributes["path"], "targeted");
      assertEquals(result.attributes["fallback"], undefined);
    } finally {
      await readModel.close();
    }
    assertEquals(env.catalogRows().length, committed);
  });
});

/** what a reader sees: every data file with its content, and the catalog */
async function readModelView(env: Env): Promise<string[]> {
  const view: string[] = [];
  const root = join(v3CacheRoot(env.repoDir, ""), "data");
  const walk = async (dir: string, rel: string) => {
    let entries: Deno.DirEntry[] = [];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const key = `${rel}/${entry.name}`;
      if (entry.isDirectory) await walk(path, key);
      else view.push(`${key}=${await Deno.readTextFile(path)}`);
    }
  };
  await walk(root, "data");
  for (const row of env.catalogRows()) view.push(`catalog:${row.join("|")}`);
  return view.sort();
}

/** the models killed writers wrote into, each its own partition */
const KILLED_WRITER_MODELS = [
  "6b1e7c52-0f3a-4c8d-9e21-3a4b5c6d7e01",
  "6b1e7c52-0f3a-4c8d-9e21-3a4b5c6d7e02",
  "6b1e7c52-0f3a-4c8d-9e21-3a4b5c6d7e03",
];

function rawPathOf(env: Env, modelId: string, name: string): string {
  return join(
    v3CacheRoot(env.repoDir, ""),
    "data",
    ...MODEL_TYPE.normalized.split("/"),
    modelId,
    name,
    "1",
    "raw",
  );
}

function writeUncommittedRowOf(
  env: Env,
  modelId: string,
  name: string,
): void {
  const writer = new CatalogStore(
    join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
  );
  try {
    writer.upsertNewVersion(
      catalogRow(
        "",
        MODEL_TYPE.normalized,
        modelId,
        DataMetadataSchema.parse(metadata(name, 2)),
      ),
    );
  } finally {
    writer.close();
  }
}

Deno.test("SqliteReadModel.recover: property: a targeted recovery of killed writers' leftovers across partitions, killed between partitions and run again, ends exactly as a full rebuild does (swamp-club#5234)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        // the touched names own under a quarter of the files, so recovery stays targeted
        deepVersions: fc.integer({ min: 900, max: 1_200 }),
        perModel: fc.integer({ min: 45, max: 60 }),
        uncommittedPerModel: fc.integer({ min: 36, max: 44 }),
        torn: fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 2 }),
            fc.integer({ min: 0, max: 44 }),
          ),
          { maxLength: 6 },
        ),
        removed: fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 2 }),
            fc.integer({ min: 0, max: 44 }),
          ),
          { maxLength: 6 },
        ),
        killAt: fc.integer({ min: 0, max: KILLED_WRITER_MODELS.length - 1 }),
      }),
      async (scenario) => {
        await withEnv(async (env) => {
          await deepAndShallowCheckout(
            env,
            { names: 1, versions: scenario.deepVersions },
            0,
          );
          for (const [m, modelId] of KILLED_WRITER_MODELS.entries()) {
            const ops: Op[] = [];
            for (let i = 0; i < scenario.perModel; i++) {
              ops.push(...await opsOfModel(modelId, `m${m}s${i}`, 1));
            }
            await env.store.append(
              modelCommit(1, ops, {
                partition: partitionOf({
                  kind: "model",
                  type: MODEL_TYPE,
                  id: modelId,
                }),
                txnId: `seed-${m}`,
              }),
            );
          }
          let readModel = env.open({ clock: () => new Date(1_000) });
          try {
            await readModel.catchUp(signal());
          } finally {
            await readModel.close();
          }
          const since = Date.now() + 60_000;
          for (const [m, modelId] of KILLED_WRITER_MODELS.entries()) {
            for (let i = 0; i < scenario.uncommittedPerModel; i++) {
              writeUncommittedRowOf(env, modelId, `m${m}s${i}`);
            }
          }
          for (const [m, i] of scenario.torn) {
            const path = rawPathOf(env, KILLED_WRITER_MODELS[m], `m${m}s${i}`);
            await Deno.writeTextFile(path, "torn");
            await touchAfter(path, since);
          }
          for (const [m, i] of scenario.removed) {
            await Deno.remove(
              rawPathOf(env, KILLED_WRITER_MODELS[m], `m${m}s${i}`),
            ).catch(() => {});
          }
          recordWholeCheckout(env);
          if (scenario.killAt > 0) {
            const stop = new AbortController();
            const inner = V3Catalog.open(
              join(readModelStateDir(env.repoDir), CATALOG_V3_FILE),
            );
            let batches = 0;
            // stopped once killAt partitions' names are re-projected
            const killing = proxied(inner, {
              commitBatch: () => {
                inner.commitBatch();
                if (++batches === scenario.killAt) stop.abort();
              },
              commitBatchInSlices: async (
                between: () => Promise<void>,
                sliceMs: number,
              ) => {
                await inner.commitBatchInSlices(between, sliceMs);
                if (++batches === scenario.killAt) stop.abort();
              },
            });
            const killed = env.open({ catalog: killing });
            try {
              await assertRejects(() =>
                killed.recover("", {
                  ...targetedOptions(since),
                  signal: stop.signal,
                })
              );
            } finally {
              await killed.close();
            }
          }
          readModel = env.open();
          try {
            const finished = await recoverWithSpan(
              readModel,
              targetedOptions(since),
            );
            assertEquals(finished.attributes["path"], "targeted");
          } finally {
            await readModel.close();
          }
          const targeted = await readModelView(env);
          const full = env.open();
          try {
            await full.recover("", {
              ...targetedOptions(since),
              targeted: false,
            });
          } finally {
            await full.close();
          }
          assertEquals(targeted, await readModelView(env));
        });
      },
    ),
    { numRuns: 10 },
  );
});

Deno.test("SqliteReadModel.rebuildInProgress: a full rebuild stopped part way reports itself until a recovery finishes it (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const stop = new AbortController();
    let pages = 0;
    const stopping = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return (cursor: number, limit: number) => {
            if (++pages === 3) stop.abort();
            return target.changesSince(cursor, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let readModel = env.open({ clock, pageSize: 5 });
    try {
      assertEquals(readModel.rebuildInProgress(), false);
    } finally {
      await readModel.close();
    }
    readModel = env.open({ commitStore: stopping, clock, pageSize: 5 });
    try {
      await assertRejects(() =>
        readModel.recover("", {
          since,
          admits: () => true,
          signal: stop.signal,
          entry: "interrupted_writer",
        })
      );
    } finally {
      await readModel.close();
    }
    readModel = env.open({ clock, pageSize: 5 });
    try {
      assertEquals(readModel.rebuildInProgress(), true);
      await readModel.recover("", {
        since,
        admits: () => true,
        signal: signal(),
        entry: "interrupted_writer",
      });
      assertEquals(readModel.rebuildInProgress(), false);
    } finally {
      await readModel.close();
    }
  });
});

async function readModelInfo(fn: () => Promise<void>): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["swamp", "datastore", "read-model"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
  }
  return records.map((record) =>
    `${record.level}: ${record.message.map(String).join("")}`
  );
}

Deno.test("SqliteReadModel.recover: a full rebuild records why it began and warns once, a stopped one keeps the reason, and its resumption says so and reports its phases (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const stop = new AbortController();
    let pages = 0;
    const stopping = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return (cursor: number, limit: number) => {
            if (++pages === 3) stop.abort();
            return target.changesSince(cursor, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const stopped = await readModelInfo(async () => {
      const readModel = env.open({ commitStore: stopping, clock, pageSize: 5 });
      try {
        await assertRejects(() =>
          readModel.recover("", {
            since,
            admits: () => true,
            signal: stop.signal,
            entry: "interrupted_writer",
          })
        );
      } finally {
        await readModel.close();
      }
    });
    const warned = stopped.filter((line) =>
      line.startsWith("warning: Rebuilding the local read model because")
    );
    assertEquals(warned.length, 1, stopped.join("\n"));
    assertStringIncludes(warned[0], "not_requested");

    const state = ReadModelState.open(
      join(readModelStateDir(env.repoDir), READ_MODEL_STATE_FILE),
    );
    try {
      assertEquals(state.rebuildInProgress()?.reason, {
        reason: "not_requested",
      });
    } finally {
      state.close();
    }

    const resumed = await readModelInfo(async () => {
      const readModel = env.open({ clock, pageSize: 5 });
      try {
        await readModel.recover("", {
          since,
          admits: () => true,
          signal: signal(),
          entry: "interrupted_writer",
        });
      } finally {
        await readModel.close();
      }
    });
    assert(
      resumed.some((line) =>
        line.startsWith("info: Resuming the local read model rebuild") &&
        line.includes("not_requested")
      ),
      resumed.join("\n"),
    );
    assert(
      !resumed.some((line) => line.startsWith("warning: Rebuilding")),
      "a resumption does not warn again",
    );
    assert(
      resumed.some((line) =>
        line.includes("Rebuilding the local read model: sweeping files")
      ),
      resumed.join("\n"),
    );
  });
});

Deno.test("SqliteReadModel.recover: a rebuild for a view change says the view changed, never the fallback code (swamp-club#6155)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const lines = await readModelInfo(async () => {
      const readModel = env.open({ clock, pageSize: 5 });
      try {
        await readModel.recover("", {
          since,
          admits: () => true,
          signal: signal(),
          entry: "view_change",
          targeted: true,
        });
      } finally {
        await readModel.close();
      }
    });
    const warned = lines.filter((line) =>
      line.startsWith("warning: Rebuilding the local read model because")
    );
    assertEquals(warned, [
      "warning: Rebuilding the local read model because this checkout now reads the datastore through another view; a command cut short resumes it",
    ]);
    assert(!lines.some((line) => line.includes("entry")), lines.join("\n"));
  });
});

Deno.test("SqliteReadModel.recover: a full rebuild's sweep cut off again and again resumes after the last directory it finished, composed and decomposed names alike, and removes every file no commit owns (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const { since, clock } = await interruptedCheckout(env);
    const stale = ["nfd-é", "nfc-é", "plain-a", "plain-z"].map((
      name,
    ) => env.contentPath("", name, 9));
    for (const path of stale) {
      await writeLocal(path, "torn");
      await touchAfter(path, since);
    }
    let attempts = 0;
    let done = false;
    const lines: string[] = [];
    while (!done && attempts < 60) {
      attempts++;
      const stop = new AbortController();
      let listed = 0;
      // the sweep's walk lists directories; any other walk counts as well
      const readDir = (path: string) => {
        if (++listed === 9) stop.abort(new Error("cut off"));
        return Deno.readDir(path);
      };
      lines.push(
        ...await readModelInfo(async () => {
          const readModel = env.open({
            clock,
            pageSize: 5,
            readDir,
            rebuildSteps: { sweepCheckpointMs: 0 },
          });
          try {
            await readModel.recover("", {
              since,
              admits: () => true,
              signal: stop.signal,
              entry: "interrupted_writer",
            });
            done = true;
          } catch (error) {
            if (!stop.signal.aborted) throw error;
          } finally {
            await readModel.close();
          }
        }),
      );
    }
    assert(done, `still sweeping after ${attempts} commands`);
    assert(attempts > 1, "the cap cut the sweep off");
    assert(
      lines.some((line) =>
        line.startsWith("info: Resuming the read model rebuild's sweep after")
      ),
      lines.join("\n"),
    );
    for (const path of stale) {
      assertEquals(await readOrAbsent(path), undefined, path);
    }
    for (const i of [1, 20, RECOVERY_COMMITS]) {
      assertEquals(
        await readOrAbsent(env.contentPath("", `r${i}`, 1)),
        `r${i}@1`,
      );
    }
  });
});

Deno.test("SqliteReadModel.recover: a base load's done marks are in the state before the load ends, so a command killed without cleanup keeps the files it wrote (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    // every record in the compacted base, so the kill lands in its load
    for (let i = 1; i <= RECOVERY_COMMITS; i++) {
      await env.append(i, "", [
        await savePut(`r${i}`, 1),
        versionOp(`r${i}`, 1),
      ]);
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const since = Date.now() + 60_000;
    const clock = () => new Date(since + 60_000);
    const stateDir = readModelStateDir(env.repoDir);
    const killed = await Deno.makeTempDir({ prefix: "swamp-killed-state-" });
    try {
      const stop = new AbortController();
      let writes = 0;
      const readModel = env.open({
        clock,
        pageSize: 5,
        bootIdentity: () => Promise.resolve("boot-1"),
        rebuildSteps: { doneFlushMs: 0 },
        writeBatch: () => {
          const batch = new DurableWriteBatch({ sync: false });
          const write = batch.write.bind(batch);
          batch.write = (...args) => {
            if (++writes === 5) {
              // what a killed process leaves: the state as it stands now
              for (
                const name of [
                  READ_MODEL_STATE_FILE,
                  `${READ_MODEL_STATE_FILE}-wal`,
                ]
              ) {
                Deno.copyFileSync(join(stateDir, name), join(killed, name));
              }
              stop.abort(new Error("killed"));
            }
            return write(...args);
          };
          return batch;
        },
      });
      try {
        await assertRejects(() =>
          readModel.recover("", {
            since,
            admits: () => true,
            signal: stop.signal,
            entry: "interrupted_writer",
          })
        );
      } finally {
        await readModel.close();
      }
      assert(writes >= 5, `the rebuild wrote ${writes} files`);
      const db = new DatabaseSync(join(killed, READ_MODEL_STATE_FILE));
      try {
        const done =
          (db.prepare("SELECT COUNT(*) AS n FROM load_done").get() as {
            n: number;
          }).n;
        assert(
          done >= 4,
          `${done} of the 4 files written before the kill marked`,
        );
      } finally {
        db.close();
      }
    } finally {
      await Deno.remove(killed, { recursive: true });
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a base load fetches and writes its files a window at a time, so a command cut off keeps what it wrote (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const events: string[] = [];
    const storage = new PrefetchRecorder();
    const prefetch = storage.prefetch.bind(storage);
    storage.prefetch = (namespace, hashes, signal) => {
      events.push(`fetch ${hashes.length}`);
      return prefetch(namespace, hashes, signal);
    };
    const chunks = new ChunkStore(storage);
    let seq = 0;
    for (let i = 0; i < 6; i++) {
      const blob = await chunks.write(
        SOLO_NAMESPACE,
        new Uint8Array(20_000).fill(i + 1),
        signal(),
      );
      await env.append(++seq, "", [
        await blobPut(`w${i}`, 1, blob),
        versionOp(`w${i}`, 1),
      ]);
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const readModel = env.open({
      chunkStore: chunks,
      bootIdentity: () => Promise.resolve("boot-1"),
      rebuildSteps: { writeWindow: 4 },
      writeBatch: () => {
        const batch = new DurableWriteBatch({ sync: false });
        const write = batch.write.bind(batch);
        batch.write = (...args) => {
          events.push("write");
          return write(...args);
        };
        return batch;
      },
    });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const fetches = events.flatMap((event, index) =>
      event.startsWith("fetch") ? [index] : []
    );
    assert(fetches.length >= 2, events.join(", "));
    assert(
      events.slice(fetches[0], fetches[1]).includes("write"),
      `a window is written before the next is fetched: ${events.join(", ")}`,
    );
    for (const index of fetches) {
      assert(Number(events[index].split(" ")[1]) <= 4 * 2, events[index]);
    }
    for (let i = 0; i < 6; i++) {
      assert(await readOrAbsent(env.contentPath("", `w${i}`, 1)) !== undefined);
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a lazy base load killed without cleanup resumes past the files it already owed, owing only the rest, and lists no owed file as unsynced (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const names = 30;
    for (let i = 0; i < names; i++) {
      const name = `n${String(i).padStart(2, "0")}`;
      await env.append(i + 1, "", [
        await savePut(name, 1),
        versionOp(name, 1),
        // written, not owed, and listed before the owed content beside it
        await putOp({
          intent: modelIntent({ kind: "data.save", name, version: 1 }),
          key: RecordKey.create(
            `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/1/note.txt`,
          ),
          inline: base64("note"),
        }),
      ]);
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const stateDir = readModelStateDir(env.repoDir);
    const killed = await Deno.makeTempDir({ prefix: "swamp-killed-lazy-" });
    const files = [READ_MODEL_STATE_FILE, `${READ_MODEL_STATE_FILE}-wal`];
    const options = {
      lazyModelFiles: true,
      // unpooled, so every file goes through the batch the kill counts
      pooledWrites: 1,
      bootIdentity: () => Promise.resolve("boot-1"),
      rebuildSteps: { doneFlushMs: 0 },
    };
    try {
      const stop = new AbortController();
      let writes = 0;
      const first = env.open({
        ...options,
        writeBatch: () => {
          const batch = new DurableWriteBatch({ sync: false });
          const write = batch.write.bind(batch);
          batch.write = (...args) => {
            if (++writes === 10) {
              // what a killed process leaves: the state as it stands now
              for (const name of files) {
                Deno.copyFileSync(join(stateDir, name), join(killed, name));
              }
              stop.abort(new Error("killed"));
            }
            return write(...args);
          };
          return batch;
        },
      });
      try {
        // a stopped catch-up may end quietly; the kill is what counts
        await first.catchUp(stop.signal).catch(() => {});
      } finally {
        await first.close();
      }
      assert(stop.signal.aborted, `the load wrote only ${writes} files`);
      await Deno.remove(join(stateDir, `${READ_MODEL_STATE_FILE}-shm`))
        .catch(() => {});
      for (const name of files) {
        Deno.copyFileSync(join(killed, name), join(stateDir, name));
      }
      const before = stateDb(env);
      let owedBefore: number;
      try {
        owedBefore = (before.prepare("SELECT COUNT(*) AS n FROM owed_files")
          .get() as { n: number }).n;
      } finally {
        before.close();
      }
      assert(owedBefore > 0, "the killed load had owed files");

      const resumed = env.open(options);
      try {
        await withCapturedSpans(async (spans) => {
          await resumed.catchUp(signal());
          const load = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
          assertEquals(
            Number(load.attributes["swamp.datastore.v3.base_writes_owed"]) +
              owedBefore,
            names,
            "the resumed load owed only what the killed one had not",
          );
        });
        assertEquals(resumed.owedCount(), names);
        assert(resumed.isComplete());
      } finally {
        await resumed.close();
      }
      const after = stateDb(env);
      try {
        assertEquals(
          (after.prepare(
            "SELECT COUNT(*) AS n FROM unsynced_keys AS u JOIN owed_files AS o " +
              "ON o.namespace = u.namespace AND o.record_key = u.record_key",
          ).get() as { n: number }).n,
          0,
        );
      } finally {
        after.close();
      }
      assertEquals(
        env.catalogRows().map((row) => row[1]),
        Array.from(
          { length: names },
          (_, i) => `n${String(i).padStart(2, "0")}`,
        ),
      );
    } finally {
      await Deno.remove(killed, { recursive: true });
    }
  });
});

Deno.test("SqliteReadModel.catchUp: a base load killed without cleanup keeps each unreadable file's record and resumes past it, asking for no missing chunk again (swamp-club#5234)", async () => {
  await withEnv(async (env) => {
    const storage = new MemoryStorage();
    const chunks = new ChunkStore(storage);
    const names = 20;
    const missing = new Set<string>();
    for (let i = 0; i < names; i++) {
      const name = `u${String(i).padStart(2, "0")}`;
      const blob = await chunks.write(
        SOLO_NAMESPACE,
        new Uint8Array(20_000).fill(i + 1),
        signal(),
      );
      // every other file's body is gone from storage, so it cannot be read
      if (i % 2 === 1) {
        for (const hash of hashesOf(blob)) {
          missing.add(hash);
          for (const key of [...storage.chunks.keys()]) {
            if (key.endsWith(`/${hash}`)) storage.chunks.delete(key);
          }
        }
      }
      await env.append(i + 1, "", [
        await blobPut(name, 1, blob),
        versionOp(name, 1),
      ]);
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const asked: string[] = [];
    const get = storage.get.bind(storage);
    storage.get = (namespace, sha256, signal) => {
      if (missing.has(sha256)) asked.push(sha256);
      return get(namespace, sha256, signal);
    };
    const stateDir = readModelStateDir(env.repoDir);
    const killed = await Deno.makeTempDir({ prefix: "swamp-killed-unread-" });
    const files = [READ_MODEL_STATE_FILE, `${READ_MODEL_STATE_FILE}-wal`];
    const options = {
      chunkStore: chunks,
      pooledWrites: 1,
      bootIdentity: () => Promise.resolve("boot-1"),
      rebuildSteps: { doneFlushMs: 0 },
    };
    try {
      const stop = new AbortController();
      let writes = 0;
      const first = env.open({
        ...options,
        writeBatch: () => {
          const batch = new DurableWriteBatch({ sync: false });
          const write = batch.write.bind(batch);
          batch.write = (...args) => {
            if (++writes === 6) {
              // what a killed process leaves: the state as it stands now
              for (const name of files) {
                Deno.copyFileSync(join(stateDir, name), join(killed, name));
              }
              stop.abort(new Error("killed"));
            }
            return write(...args);
          };
          return batch;
        },
      });
      try {
        // a stopped catch-up may end quietly; the kill is what counts
        await first.catchUp(stop.signal).catch(() => {});
      } finally {
        await first.close();
      }
      assert(stop.signal.aborted, `the load wrote only ${writes} files`);
      await Deno.remove(join(stateDir, `${READ_MODEL_STATE_FILE}-shm`))
        .catch(() => {});
      for (const name of files) {
        Deno.copyFileSync(join(killed, name), join(stateDir, name));
      }
      const before = stateDb(env);
      let kept: string[];
      try {
        kept =
          (before.prepare("SELECT chunk FROM unreadable_records").all() as {
            chunk: string | null;
          }[]).flatMap((row) => row.chunk === null ? [] : [row.chunk]);
      } finally {
        before.close();
      }
      assert(kept.length > 0, "the killed load kept unreadable records");

      asked.length = 0;
      const resumed = env.open(options);
      try {
        await resumed.catchUp(signal());
        assert(resumed.isComplete());
      } finally {
        await resumed.close();
      }
      assertEquals(
        asked.filter((hash) => kept.includes(hash)),
        [],
        "the resumed load asked again for a body it knew was missing",
      );
      const after = stateDb(env);
      try {
        assertEquals(
          (after.prepare("SELECT COUNT(*) AS n FROM unreadable_records")
            .get() as {
              n: number;
            }).n,
          names / 2,
        );
      } finally {
        after.close();
      }
      for (let i = 0; i < names; i += 2) {
        const name = `u${String(i).padStart(2, "0")}`;
        assert(await readOrAbsent(env.contentPath("", name, 1)) !== undefined);
      }
    } finally {
      await Deno.remove(killed, { recursive: true });
    }
  });
});

/** a storage that cannot prefetch, whose gets take a moment and are counted */
class SlowCountingStorage extends MemoryStorage {
  readonly gets = new Map<string, number>();
  inFlight = 0;
  peak = 0;

  override async get(namespace: string, sha256: string, signal: AbortSignal) {
    this.gets.set(sha256, (this.gets.get(sha256) ?? 0) + 1);
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      // a stand-in for a bucket round trip, so gets overlap when they can
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await super.get(namespace, sha256, signal);
    } finally {
      this.inFlight--;
    }
  }

  totalGets(): number {
    return [...this.gets.values()].reduce((a, b) => a + b, 0);
  }

  lose(sha256: string): void {
    for (const key of [...this.chunks.keys()]) {
      if (key.endsWith(`/${sha256}`)) this.chunks.delete(key);
    }
  }
}

async function slowBlobs(
  env: Env,
  storage: SlowCountingStorage,
  count: number,
): Promise<{ chunks: ChunkStore; blobs: BlobRef[] }> {
  const chunks = new ChunkStore(storage);
  const blobs: BlobRef[] = [];
  for (let i = 0; i < count; i++) {
    blobs.push(
      await chunks.write(
        SOLO_NAMESPACE,
        new Uint8Array(20_000).fill(i % 251),
        signal(),
      ),
    );
  }
  for (const [i, blob] of blobs.entries()) {
    await env.append(i + 1, "", [
      await blobPut(`item-${i}`, 1, blob),
      versionOp(`item-${i}`, 1),
    ]);
  }
  storage.gets.clear();
  storage.peak = 0;
  return { chunks, blobs };
}

Deno.test("SqliteReadModel.catchUp: on a storage without a prefetch of its own, a page's chunks are fetched several at a time, never past the read-ahead's bound (swamp-club#5221)", async () => {
  await withEnv(async (env) => {
    const storage = new SlowCountingStorage();
    const { chunks, blobs } = await slowBlobs(env, storage, 40);
    const readModel = env.open({ chunkStore: chunks });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assert(storage.peak > 1, `peak ${storage.peak}`);
    assert(storage.peak <= READ_AHEAD_CONCURRENCY, `peak ${storage.peak}`);
    assertEquals(storage.totalGets(), blobs.length);
    for (let i = 0; i < blobs.length; i++) {
      assertEquals(
        (await Deno.readFile(env.contentPath("", `item-${i}`, 1))).length,
        20_000,
      );
    }
  });
});

Deno.test("SqliteReadModel.recover: a rebuild over an intact checkout on a storage without a prefetch of its own fetches no chunk (swamp-club#5221)", async () => {
  await withEnv(async (env) => {
    const storage = new SlowCountingStorage();
    const { chunks } = await slowBlobs(env, storage, 10);
    const readModel = env.open({ chunkStore: chunks });
    try {
      await readModel.catchUp(signal());
      storage.gets.clear();
      await readModel.recover("", {
        since: 0,
        admits: () => true,
        signal: signal(),
        entry: "rebuilt",
      });
    } finally {
      await readModel.close();
    }
    assertEquals(storage.totalGets(), 0);
  });
});

Deno.test("SqliteReadModel.catchUp: a chunk found missing is got once per run, every put naming it is still recorded unreadable, and the next run reads it again (swamp-club#5221)", async () => {
  await withEnv(async (env) => {
    const storage = new SlowCountingStorage();
    const chunks = new ChunkStore(storage);
    const lost = await chunks.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(7),
      signal(),
    );
    const kept = await chunks.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(8),
      signal(),
    );
    storage.lose(lost.sha256);
    await env.append(1, "", [await blobPut("a", 1, lost), versionOp("a", 1)]);
    await env.append(2, "", [await blobPut("b", 1, lost), versionOp("b", 1)]);
    await env.append(3, "", [
      await blobPut("c", 1, lost),
      versionOp("c", 1),
      await blobPut("d", 1, kept),
      versionOp("d", 1),
    ]);
    storage.gets.clear();
    const readModel = env.open({ chunkStore: chunks, pageSize: 1 });
    try {
      await readModel.catchUp(signal());
      assertEquals(storage.gets.get(lost.sha256), 1);
      for (const name of ["a", "b", "c"]) {
        const record = await readModel.unreadableRecord(
          "",
          dataKey(name, 1).toString(),
        );
        assertEquals(record?.reason, "missing", name);
        assertEquals(record?.chunk, lost.sha256, name);
      }
      assertEquals(
        await readModel.unreadableRecord("", dataKey("d", 1).toString()),
        undefined,
      );
      assertEquals(
        (await Deno.readFile(env.contentPath("", "d", 1))).length,
        20_000,
      );

      await env.append(4, "", [await blobPut("e", 1, lost), versionOp("e", 1)]);
      await readModel.catchUp(signal());
      assertEquals(storage.gets.get(lost.sha256), 2);
      assertEquals(
        (await readModel.unreadableRecord("", dataKey("e", 1).toString()))
          ?.reason,
        "missing",
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.catchUp: the unreadable retry reads a chunk again that this run found missing, so one stored since is found (swamp-club#5221)", async () => {
  await withEnv(async (env) => {
    const storage = new SlowCountingStorage();
    const chunks = new ChunkStore(storage);
    const late = await chunks.write(
      SOLO_NAMESPACE,
      new Uint8Array(20_000).fill(5),
      signal(),
    );
    const stored = new Map(
      [...storage.chunks].filter(([key]) => key.endsWith(`/${late.sha256}`)),
    );
    storage.lose(late.sha256);
    let now = new Date("2026-11-30T00:00:00Z");
    const readModel = env.open({ chunkStore: chunks, clock: () => now });
    try {
      await env.append(1, "", [await blobPut("a", 1, late), versionOp("a", 1)]);
      await readModel.catchUp(signal());
      const key = dataKey("a", 1).toString();
      assert(await readModel.unreadableRecord("", key) !== undefined);

      now = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      // the next read of the chunk finds it missing, and it is stored at once
      const get = storage.get.bind(storage);
      let missedOnce = false;
      storage.get = async (namespace, sha256, getSignal) => {
        if (sha256 === late.sha256 && !missedOnce) {
          missedOnce = true;
          for (const [k, v] of stored) storage.chunks.set(k, v);
          return null;
        }
        return await get(namespace, sha256, getSignal);
      };
      await env.append(2, "", [await blobPut("b", 1, late), versionOp("b", 1)]);
      await readModel.catchUp(signal());
      assert(missedOnce);
      assertEquals(await readModel.unreadableRecord("", key), undefined);
      assertEquals(
        (await Deno.readFile(env.contentPath("", "a", 1))).length,
        20_000,
      );
    } finally {
      await readModel.close();
    }
  });
});

const UNSTORABLE_ON_WINDOWS = ["host:8080", "NUL"];

/** Windows may refuse even to look up such a path, which is still no file */
async function unstorableFileOrAbsent(
  path: string,
): Promise<string | undefined> {
  try {
    return await readOrAbsent(path);
  } catch (error) {
    if (Deno.build.os === "windows") return undefined;
    throw error;
  }
}

Deno.test("SqliteReadModel: a Windows checkout skips keys Windows cannot store, keeps them indexed, and catches up past them (swamp-club#5450)", async () => {
  await withEnv(async (env) => {
    let seq = 1;
    for (const name of [...UNSTORABLE_ON_WINDOWS, "ok"]) {
      await env.append(seq++, "beta", [
        await savePut(name, 1),
        versionOp(name, 1),
      ]);
    }
    const readModel = env.open({ os: "windows" });
    try {
      await readModel.catchUp(signal());
      for (const name of UNSTORABLE_ON_WINDOWS) {
        assertEquals(
          await unstorableFileOrAbsent(env.contentPath("beta", name, 1)),
          undefined,
          name,
        );
        assert(
          (await liveKeys(readModel, "beta")).includes(
            dataKey(name, 1).toString(),
          ),
          `${name} stays indexed`,
        );
      }
      assertEquals(
        await readOrAbsent(env.contentPath("beta", "ok", 1)),
        "ok@1",
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test({
  name:
    "SqliteReadModel: off Windows those keys are stored as before (swamp-club#5450)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withEnv(async (env) => {
      let seq = 1;
      for (const name of UNSTORABLE_ON_WINDOWS) {
        await env.append(seq++, "beta", [
          await savePut(name, 1),
          versionOp(name, 1),
        ]);
      }
      const readModel = env.open({ os: "linux" });
      try {
        await readModel.catchUp(signal());
        for (const name of UNSTORABLE_ON_WINDOWS) {
          assertEquals(
            await readOrAbsent(env.contentPath("beta", name, 1)),
            `${name}@1`,
          );
        }
      } finally {
        await readModel.close();
      }
    });
  },
});

Deno.test({
  name:
    "SqliteReadModel: the reboot check skips a listed key this Windows host cannot store, rather than applying every commit again (swamp-club#5450)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withEnv(async (env) => {
      await env.append(1, "", [
        await savePut("host:8080", 1),
        versionOp("host:8080", 1),
      ]);
      let readModel = env.open({
        os: "linux",
        bootIdentity: () => Promise.resolve("boot-1"),
      });
      try {
        await readModel.catchUp(signal());
      } finally {
        await readModel.close();
      }
      readModel = env.open({
        os: "windows",
        bootIdentity: () => Promise.resolve("boot-2"),
      });
      try {
        assertEquals(
          (await readModel.catchUp(signal())).applied,
          0,
          "the state is not reset",
        );
      } finally {
        await readModel.close();
      }
    });
  },
});
