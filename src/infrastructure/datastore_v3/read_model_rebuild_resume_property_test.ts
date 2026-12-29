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
import { dirname, join, relative } from "@std/path";
import { walk } from "@std/fs";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import type { Op } from "../../domain/datastore_v3/op.ts";
import {
  dataKey,
  deleteVersion,
  MemoryStorage,
  modelCommit,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { DurableWriteBatch } from "./atomic_stream_write.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import { CATALOG_V3_FILE, SqliteReadModel } from "./sqlite_read_model.ts";
import { V3Catalog } from "./v3_catalog.ts";
import { v3CacheRoot } from "./v3_datastore.ts";

type Change =
  | {
    readonly put: true;
    readonly name: string;
    readonly version: number;
    readonly text: string;
  }
  | { readonly put: false; readonly name: string; readonly version: number };

const NAMES = ["a", "b", "c", "d", "e", "f", "g", "h"];

const change: fc.Arbitrary<Change> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      put: fc.constant(true as const),
      name: fc.constantFrom(...NAMES),
      version: fc.constantFrom(1, 2, 3),
      text: fc.constantFrom("x", "y"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      put: fc.constant(false as const),
      name: fc.constantFrom(...NAMES),
      version: fc.constantFrom(1, 2, 3),
    }),
  },
);

/** the changes as a partition accepts them: a deleted version is never reused */
class Versions {
  readonly #live = new Set<string>();
  readonly #deleted = new Set<string>();

  async opsOf(changes: readonly Change[]): Promise<Op[]> {
    const ops: Op[] = [];
    const touched = new Set<string>();
    for (const c of changes) {
      const id = `${c.name}/${c.version}`;
      if (touched.has(id) || this.#deleted.has(id)) continue;
      touched.add(id);
      if (c.put) {
        const kind = this.#live.has(id) ? "data.append" : "data.save";
        ops.push(
          await savePut(c.name, c.version, `${id}:${c.text}`, undefined, kind),
        );
        ops.push(versionOp(c.name, c.version));
        this.#live.add(id);
      } else if (this.#live.has(id)) {
        ops.push(deleteVersion(c.name, c.version));
        this.#live.delete(id);
        this.#deleted.add(id);
      }
    }
    return ops;
  }
}

/** every file under the checkout's cache but its own state, with its content */
async function filesUnder(
  root: string,
  stateDir: string,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  try {
    for await (const entry of walk(root, { includeDirs: false })) {
      if (!relative(stateDir, entry.path).startsWith("..")) continue;
      files[relative(root, entry.path)] = await Deno.readTextFile(entry.path);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return files;
}

function catalogRows(stateDir: string): unknown[][] {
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
}

/** calls every method of target through, counting each one first */
function counted<T extends object>(target: T, count: () => void): T {
  return new Proxy(target, {
    get(inner, property) {
      const value = Reflect.get(inner, property, inner);
      if (typeof value !== "function" || property === "close") {
        return typeof value === "function" ? value.bind(inner) : value;
      }
      return (...args: unknown[]) => {
        count();
        return (value as (...a: unknown[]) => unknown).apply(inner, args);
      };
    },
  });
}

/** what a killed process leaves: the tree as it stood, no cleanup after */
function snapshotSync(from: string, to: string): void {
  Deno.mkdirSync(to, { recursive: true });
  for (const entry of Deno.readDirSync(from)) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory) snapshotSync(source, target);
    // the WAL index is rebuilt from the log by the next open
    else if (entry.isFile && !entry.name.endsWith("-shm")) {
      Deno.copyFileSync(source, target);
      // the sweep judges a file by its mtime, which a kill leaves alone
      const { atime, mtime } = Deno.statSync(source);
      if (atime !== null && mtime !== null) {
        Deno.utimeSync(target, atime, mtime);
      }
    }
  }
}

interface Scenario {
  readonly head: readonly (readonly Change[])[];
  readonly tail: readonly (readonly Change[])[];
  readonly stale: readonly string[];
  /** operations each command gets beyond its plan's reads */
  readonly kills: readonly number[];
}

const BOOT = "boot-1";
const STEPS = {
  stageEntries: 4,
  catalogNames: 2,
  sweepCheckpointMs: 0,
  doneFlushMs: 0,
};
const MAX_ATTEMPTS = 120;

/**
 * two checkouts of one log, each left by a killed writer: one rebuilt in one
 * go, the other by commands each killed after its own number of operations
 */
async function rebuildBoth(scenario: Scenario): Promise<{
  readonly attempts: number;
  readonly done: boolean;
  readonly whole: unknown;
  readonly resumed: unknown;
}> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-rebuild-resume-" });
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const chunkStore = new ChunkStore(new MemoryStorage());
  try {
    const versions = new Versions();
    let seq = 0;
    for (const changes of scenario.head) {
      const ops = await versions.opsOf(changes);
      if (ops.length > 0) await store.append(modelCommit(++seq, ops));
    }
    await store.compactHistory(Number.MAX_SAFE_INTEGER);
    for (const changes of scenario.tail) {
      const ops = await versions.opsOf(changes);
      if (ops.length > 0) await store.append(modelCommit(++seq, ops));
    }
    const since = Date.now() + 60_000;
    const clock = () => new Date(since + 60_000);
    const checkout = async (name: string) => {
      const repoDir = join(dir, name);
      const stateDir = readModelStateDir(repoDir);
      const open = (
        extra: Partial<Parameters<typeof SqliteReadModel.open>[0]> = {},
      ) =>
        SqliteReadModel.open({
          commitStore: store,
          chunkStore,
          cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
          stateDir,
          // a page applies as one batch, so it must fit under the smallest kill
          pageSize: 1,
          clock,
          bootIdentity: () => Promise.resolve(BOOT),
          rebuildSteps: STEPS,
          ...extra,
        });
      const first = open();
      try {
        await first.catchUp(new AbortController().signal);
      } finally {
        await first.close();
      }
      // what a killed writer left: files no commit owns, written after since
      for (const name of scenario.stale) {
        const path = join(
          v3CacheRoot(repoDir, ""),
          ...dataKey(name, 9).toString().split("/"),
        );
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(path, "torn");
        const at = new Date(since + 1_000);
        await Deno.utime(path, at, at);
      }
      return { repoDir, stateDir, open };
    };
    const recoverOptions = (signal: AbortSignal) => ({
      since,
      admits: () => true,
      signal,
      entry: "interrupted_writer" as const,
    });
    const outputs = async (
      c: Awaited<ReturnType<typeof checkout>>,
    ) => {
      const readModel = c.open();
      try {
        return {
          files: await filesUnder(v3CacheRoot(c.repoDir, ""), c.stateDir),
          catalog: catalogRows(c.stateDir),
          shown: readModel.shownOutputs(),
        };
      } finally {
        await readModel.close();
      }
    };

    const whole = await checkout("whole");
    const once = whole.open();
    try {
      await once.recover("", recoverOptions(new AbortController().signal));
    } finally {
      await once.close();
    }

    const resumed = await checkout("resumed");
    // each command first plans by reading the tail left, one commit a page here,
    // after one read that may find the feed compacted and before one that ends it
    const planReads = scenario.tail.length + 2;
    let attempts = 0;
    let done = false;
    while (!done && attempts < MAX_ATTEMPTS) {
      const killAt = planReads +
        scenario.kills[attempts % scenario.kills.length];
      attempts++;
      const stop = new AbortController();
      let ops = 0;
      const killed = join(dir, `killed-${attempts}`);
      const count = () => {
        if (++ops !== killAt) return;
        snapshotSync(resumed.repoDir, killed);
        stop.abort(new Error("killed by the cap"));
      };
      const readModel = resumed.open({
        commitStore: counted(store, count),
        catalog: counted(
          V3Catalog.open(join(resumed.stateDir, CATALOG_V3_FILE)),
          count,
        ),
        rename: (from, to) => {
          count();
          return Deno.rename(from, to);
        },
        readDir: (path) => {
          count();
          return Deno.readDir(path);
        },
        // every file a rebuild writes is a point a kill can land on
        writeBatch: () => {
          const batch = new DurableWriteBatch({ sync: false });
          const write = batch.write.bind(batch);
          batch.write = (...args) => {
            count();
            return write(...args);
          };
          return batch;
        },
      });
      try {
        await readModel.recover("", recoverOptions(stop.signal));
        done = true;
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally {
        await readModel.close();
      }
      if (stop.signal.aborted) {
        // killed is killed, even after the last step returned
        done = false;
        await Deno.remove(resumed.repoDir, { recursive: true });
        await Deno.rename(killed, resumed.repoDir);
      }
    }
    return {
      attempts,
      done,
      whole: await outputs(whole),
      resumed: done ? await outputs(resumed) : undefined,
    };
  } finally {
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const commits = (min: number, max: number) =>
  fc.array(fc.array(change, { minLength: 1, maxLength: 3 }), {
    minLength: min,
    maxLength: max,
  });

const put = (name: string, version: number, text = "x"): Change => ({
  put: true,
  name,
  version,
  text,
});
const del = (name: string, version: number): Change => ({
  put: false,
  name,
  version,
});

// three dense tail commits that outrun the smallest kill if applied as one page
const DENSE_TAIL_AT_SMALLEST_KILL: Scenario = {
  head: [
    ...Array.from({ length: 5 }, () => [put("a", 1)]),
    [del("a", 1)],
    [put("a", 1)],
    [put("a", 1)],
    [del("a", 1)],
    ...Array.from({ length: 3 }, () => [put("a", 1)]),
  ],
  tail: [
    [put("a", 3), put("a", 1)],
    [put("a", 3, "y"), put("f", 1)],
    [del("f", 1), put("a", 3)],
  ],
  stale: [],
  kills: [12],
};

// a tail whose plan alone uses up the smallest kill if its reads are not allowed for
const LONG_TAIL_AT_SMALLEST_KILL: Scenario = {
  head: Array.from({ length: 12 }, () => [put("a", 1)]),
  tail: [[put("a", 3)], [put("a", 2)], [put("a", 3)], [del("a", 2)]],
  stale: [],
  kills: [12],
};

Deno.test("SqliteReadModel.recover: a full rebuild killed again and again at a short cap, with no cleanup run, finishes across the commands and leaves what one uninterrupted rebuild leaves (swamp-club#5234)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        head: commits(12, 24),
        tail: commits(0, 6),
        stale: fc.uniqueArray(fc.constantFrom("s1", "s2", "s3", "s4", "s5"), {
          maxLength: 5,
        }),
        // each command is cut off well before a whole rebuild ends
        kills: fc.array(fc.integer({ min: 12, max: 30 }), {
          minLength: 1,
          maxLength: 8,
        }),
      }),
      async (scenario) => {
        const result = await rebuildBoth(scenario);
        assert(
          result.done,
          `still rebuilding after ${result.attempts} capped commands`,
        );
        assertEquals(result.resumed, result.whole);
      },
    ),
    {
      numRuns: 25,
      examples: [[DENSE_TAIL_AT_SMALLEST_KILL], [LONG_TAIL_AT_SMALLEST_KILL]],
    },
  );
});
