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
import { dirname, join, relative } from "@std/path";
import { walk } from "@std/fs";
import fc from "fast-check";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import { type Op, putOp, tombstoneOp } from "../../domain/datastore_v3/op.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  base64,
  deleteVersion,
  MemoryStorage,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { DurableWriteBatch } from "./atomic_stream_write.ts";
import { findSpan, withCapturedSpans } from "../tracing/span_test_helpers.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import {
  POOLED_WRITES,
  SqliteReadModel,
  TAIL_NET_MIN_COMMITS,
} from "./sqlite_read_model.ts";
import { v3CacheRoot } from "./v3_datastore.ts";

type Change =
  | {
    readonly put: true;
    readonly name: string;
    readonly version: number;
    readonly text: string;
  }
  | { readonly put: false; readonly name: string; readonly version: number };

const change: fc.Arbitrary<Change> = fc.oneof(
  fc.record({
    put: fc.constant(true as const),
    name: fc.constantFrom("a", "b", "c", "A"),
    version: fc.constantFrom(1, 2),
    text: fc.constantFrom("x", "y", "z"),
  }),
  fc.record({
    put: fc.constant(false as const),
    name: fc.constantFrom("a", "b", "c", "A"),
    version: fc.constantFrom(1, 2),
  }),
);
const commits = (min: number, max: number) =>
  fc.array(fc.array(change, { minLength: 1, maxLength: 3 }), {
    minLength: min,
    maxLength: max,
  });

/** the changes as a partition accepts them: a live version is re-put by an append, a deleted one is never reused */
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
          await savePut(
            c.name,
            c.version,
            `${id}:${c.text}`,
            undefined,
            kind,
          ),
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

/** every projected record under the checkout's cache, with its content */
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

/** catches a copy up over `head`, then over `tail`, and reports what is on disk */
async function project(
  head: readonly (readonly Change[])[],
  tail: readonly (readonly Change[])[],
  options: { readonly netReplay: boolean; readonly pooledWrites: number },
): Promise<{ files: Record<string, string>; skipped: number; pooled: number }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-tail-net-" });
  const repoDir = join(dir, "repo");
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const readModel = SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(new MemoryStorage()),
    cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
    stateDir: readModelStateDir(repoDir),
    ...options,
  });
  try {
    let seq = 0;
    const versions = new Versions();
    // every commit lands, so a generated tail is as long as generated
    const append = async (changes: readonly Change[]) => {
      const ops = await versions.opsOf(changes);
      if (ops.length === 0) {
        ops.push(
          await savePut(`filler${seq + 1}`, 1),
          versionOp(`filler${seq + 1}`, 1),
        );
      }
      await store.append(modelCommit(++seq, ops));
    };
    for (const changes of head) await append(changes);
    await readModel.catchUp(new AbortController().signal);
    for (const changes of tail) await append(changes);
    let skipped = 0;
    let pooled = 0;
    await withCapturedSpans(async (spans) => {
      await readModel.catchUp(new AbortController().signal);
      const span = findSpan(spans, "swamp.datastore.v3.readmodel.catchup");
      skipped = Number(
        span.attributes["swamp.datastore.v3.writes_skipped"] ?? 0,
      );
      pooled = Number(span.attributes["swamp.datastore.v3.writes_pooled"] ?? 0);
    });
    return {
      files: await filesUnder(
        v3CacheRoot(repoDir, ""),
        readModelStateDir(repoDir),
      ),
      skipped,
      pooled,
    };
  } finally {
    await readModel.close();
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("SqliteReadModel.catchUp: a netted tail over files already on disk leaves exactly the files a full replay does", async () => {
  let netted = 0;
  let pooled = 0;
  await fc.assert(
    fc.asyncProperty(
      commits(1, 4),
      commits(TAIL_NET_MIN_COMMITS, TAIL_NET_MIN_COMMITS + 8),
      async (head, tail) => {
        const full = await project(head, tail, {
          netReplay: false,
          pooledWrites: 1,
        });
        const net = await project(head, tail, {
          netReplay: true,
          pooledWrites: POOLED_WRITES,
        });
        assertEquals(net.files, full.files);
        assertEquals(full.skipped, 0);
        assertEquals(full.pooled, 0);
        netted += net.skipped;
        pooled += net.pooled;
      },
    ),
    { numRuns: 40 },
  );
  // the property is vacuous unless some runs skipped and pooled writes
  assertEquals(netted > 0, true);
  // Windows names no boot, so every batch syncs and none pools
  if (Deno.build.os !== "windows") assertEquals(pooled > 0, true);
});

/** a file-level change: keys nest, so one key's file can be another's directory */
interface KeyChange {
  readonly path: string;
  readonly text: string | undefined;
}

const KEY_PREFIX = `data/${MODEL_TYPE.normalized}/${MODEL_ID}`;
/** nested keys meet as file and directory; flat ones only share directories */
const keyCommits = (depths: { min: number; max: number }) =>
  fc.array(
    fc.uniqueArray(
      fc.record({
        path: fc.array(fc.constantFrom("a", "b"), {
          minLength: depths.min,
          maxLength: depths.max,
        }).map((segments) => segments.join("/")),
        text: fc.option(fc.constantFrom("x", "y"), { nil: undefined }),
      }),
      { minLength: 1, maxLength: 5, selector: (c) => c.path },
    ),
    { minLength: 1, maxLength: 10 },
  );

async function keyOps(changes: readonly KeyChange[]): Promise<Op[]> {
  const ops: Op[] = [];
  for (const c of changes) {
    const key = RecordKey.create(`${KEY_PREFIX}/${c.path}`);
    ops.push(
      c.text === undefined
        ? tombstoneOp({
          intent: modelIntent({ kind: "data.delete", name: "n", version: 1 }),
          key,
        })
        : await putOp({
          intent: modelIntent({ kind: "data.save", name: "n", version: 1 }),
          key,
          inline: base64(`${c.path}:${c.text}`),
        }),
    );
  }
  return ops;
}

/** every file with its content and every directory, the read model's own state left out */
async function treeUnder(
  root: string,
  stateDir: string,
): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  try {
    for await (const entry of walk(root, { includeDirs: true })) {
      // the state directory, and the directories above it, are not records
      if (!relative(stateDir, entry.path).startsWith("..")) continue;
      if (!relative(entry.path, stateDir).startsWith("..")) continue;
      const at = relative(root, entry.path);
      tree[at] = entry.isDirectory
        ? "<dir>"
        : await Deno.readTextFile(entry.path);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return tree;
}

/** a native path ends with a forward-slash key, whatever the separator */
function endsWithKey(path: string, key: string): boolean {
  return path.replaceAll("\\", "/").endsWith(key);
}

/** a batch that refuses to let go of one path once, failing the removal that asks */
class FailingReleaseBatch extends DurableWriteBatch {
  armed: string | undefined;
  failed = 0;

  constructor() {
    super({ sync: false });
  }

  override async release(path: string): Promise<void> {
    if (this.armed !== undefined && endsWithKey(path, this.armed)) {
      this.armed = undefined;
      this.failed++;
      throw new Error(`refused to release ${path}`);
    }
    return await super.release(path);
  }
}

/**
 * appends `head`, catches up, then appends `tail` a piece at a time and
 * catches up after each; a failed catch-up is run again
 */
async function projectKeys(
  head: readonly (readonly KeyChange[])[],
  tail: readonly (readonly KeyChange[])[],
  options: {
    readonly cuts: readonly number[];
    readonly pooledWrites: number;
    readonly pageSize: number;
    readonly failRemovalOf?: string;
  },
): Promise<{ tree: Record<string, string>; pooled: number; failed: number }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-tail-apply-" });
  const repoDir = join(dir, "repo");
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const batch = new FailingReleaseBatch();
  const readModel = SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(new MemoryStorage()),
    cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
    stateDir: readModelStateDir(repoDir),
    netReplay: false,
    pooledWrites: options.pooledWrites,
    pageSize: options.pageSize,
    writeBatch: () => batch,
    // the keys are lower case alone, so no spelling meets another
    spellingFolding: "off",
  });
  let pooled = 0;
  const catchUp = async () => {
    await withCapturedSpans(async (spans) => {
      try {
        await readModel.catchUp(new AbortController().signal);
      } catch {
        await readModel.catchUp(new AbortController().signal);
      }
      for (const span of spans) {
        if (span.name !== "swamp.datastore.v3.readmodel.catchup") continue;
        pooled += Number(
          span.attributes["swamp.datastore.v3.removals_pooled"] ?? 0,
        );
      }
    });
  };
  try {
    let seq = 0;
    for (const changes of head) {
      await store.append(modelCommit(++seq, await keyOps(changes)));
    }
    await catchUp();
    batch.armed = options.failRemovalOf;
    let from = 0;
    for (const cut of [...options.cuts, tail.length]) {
      const to = Math.min(Math.max(cut, from), tail.length);
      for (const changes of tail.slice(from, to)) {
        await store.append(modelCommit(++seq, await keyOps(changes)));
      }
      from = to;
      await catchUp();
    }
    return {
      tree: await treeUnder(
        v3CacheRoot(repoDir, ""),
        readModelStateDir(repoDir),
      ),
      pooled,
      failed: batch.failed,
    };
  } finally {
    await readModel.close();
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("SqliteReadModel.catchUp: a tail caught up in pieces with pooled removals leaves the files and directories one serial catch-up does", async () => {
  let pooled = 0;
  await fc.assert(
    fc.asyncProperty(
      keyCommits({ min: 1, max: 3 }),
      keyCommits({ min: 1, max: 3 }),
      fc.array(fc.nat({ max: 10 }), { maxLength: 3 }),
      fc.integer({ min: 1, max: 3 }),
      async (head, tail, cuts, pageSize) => {
        const serial = await projectKeys(head, tail, {
          cuts: [],
          pooledWrites: 1,
          pageSize: 500,
        });
        const pieces = await projectKeys(head, tail, {
          cuts: [...cuts].sort((a, b) => a - b),
          pooledWrites: POOLED_WRITES,
          pageSize,
        });
        assertEquals(pieces.tree, serial.tree);
        assertEquals(serial.pooled, 0);
        pooled += pieces.pooled;
      },
    ),
    { numRuns: 150 },
  );
  // vacuous unless removals were pooled
  assertEquals(pooled > 0, true);
});

// Flat keys: a page that rolls back replays its commits over removals that
// already landed, and with keys that meet as file and directory a put refused
// the first time can land the second, pooled or not.
Deno.test("SqliteReadModel.catchUp: a page whose pooled removal fails rolls back, and its catch-up run again ends as one serial catch-up does", async () => {
  let failed = 0;
  await fc.assert(
    fc.asyncProperty(
      keyCommits({ min: 2, max: 2 }),
      keyCommits({ min: 2, max: 2 }),
      fc.array(fc.nat({ max: 10 }), { maxLength: 3 }),
      fc.integer({ min: 1, max: 3 }),
      fc.constantFrom("a/a", "a/b", "b/a"),
      async (head, tail, cuts, pageSize, failRemovalOf) => {
        const serial = await projectKeys(head, tail, {
          cuts: [],
          pooledWrites: 1,
          pageSize: 500,
        });
        const pieces = await projectKeys(head, tail, {
          cuts: [...cuts].sort((a, b) => a - b),
          pooledWrites: POOLED_WRITES,
          pageSize,
          failRemovalOf,
        });
        assertEquals(pieces.tree, serial.tree);
        failed += pieces.failed;
      },
    ),
    { numRuns: 150 },
  );
  // vacuous unless some pooled removal failed
  assertEquals(failed > 0, true);
});

Deno.test("endsWithKey: a Windows path ends with the forward-slash key (swamp-club#5453)", () => {
  assertEquals(endsWithKey("C:\\repo\\.swamp\\a\\a", "a/a"), true);
  assertEquals(endsWithKey("/repo/.swamp/a/a", "a/a"), true);
  assertEquals(endsWithKey("C:\\repo\\.swamp\\b\\a", "a/a"), false);
});

/** one marker-like key set again and again; a tombstone removes it */
interface OwnedChange {
  readonly own: boolean;
  readonly name: string;
  readonly text: string | undefined;
  /** an own change is committed only before the name's next one */
  readonly deferred: boolean;
  readonly thenCatchUp: boolean;
}

const ownedChanges = fc.array(
  fc.record({
    own: fc.boolean(),
    name: fc.constantFrom("a", "b", "c"),
    text: fc.option(fc.constantFrom("x", "y", "z"), { nil: undefined }),
    deferred: fc.boolean(),
    thenCatchUp: fc.boolean(),
  }),
  { minLength: 1, maxLength: 24 },
);

/**
 * writes own changes to the checkout before they are committed, as this
 * process's repositories do, and stops one catch-up at a page
 */
async function projectOwned(
  changes: readonly OwnedChange[],
  options: { readonly trust: boolean; readonly stopAt: number },
): Promise<{ files: Record<string, string>; kept: number }> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-own-files-" });
  const repoDir = join(dir, "repo");
  const root = v3CacheRoot(repoDir, "");
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const wrote = new Set<string>();
  const uncommitted = new Map<string, readonly Op[]>();
  let barriers = 0;
  class StoppingBatch extends DurableWriteBatch {
    override async barrier(): Promise<void> {
      if (++barriers === options.stopAt + 1) throw new Error("stopped");
      await super.barrier();
    }
  }
  const readModel = SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(new MemoryStorage()),
    cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
    stateDir: readModelStateDir(repoDir),
    pageSize: 3,
    writeBatch: () => new StoppingBatch({ sync: false }),
    ...(options.trust
      ? {
        ownFiles: {
          wrote: (commit) => wrote.has(commit.txnId),
          settled: () => uncommitted.size === 0 && wrote.size === 0,
        },
        ownWorkApplied: (commit) => {
          wrote.delete(commit.txnId);
        },
      }
      : {}),
  });
  let kept = 0;
  const catchUp = async () => {
    await withCapturedSpans(async (spans) => {
      try {
        await readModel.catchUp(new AbortController().signal);
      } catch {
        await readModel.catchUp(new AbortController().signal);
      }
      for (const span of spans) {
        kept += Number(
          span.attributes["swamp.datastore.v3.own_work_kept"] ?? 0,
        );
      }
    });
  };
  try {
    let seq = 0;
    const append = async (ops: readonly Op[], own: boolean) => {
      const commit = modelCommit(++seq, ops);
      if (own) wrote.add(commit.txnId);
      await store.append(commit);
    };
    const flush = async (name: string) => {
      const ops = uncommitted.get(name);
      if (ops === undefined) return;
      await append(ops, true);
      uncommitted.delete(name);
    };
    await append([await savePut("boot", 1)], false);
    await catchUp();
    for (const [i, change] of changes.entries()) {
      const path = `${change.name}/latest`;
      const text = change.text === undefined ? undefined : `${i}${change.text}`;
      const ops = await keyOps([{ path, text }]);
      if (change.own) {
        await flush(change.name);
        const file = join(root, ...`${KEY_PREFIX}/${path}`.split("/"));
        if (text === undefined) {
          await Deno.remove(file).catch(() => {});
        } else {
          await Deno.mkdir(dirname(file), { recursive: true });
          await Deno.writeTextFile(file, `${path}:${text}`);
        }
        uncommitted.set(change.name, ops);
        if (!change.deferred) await flush(change.name);
      } else {
        await append(ops, false);
      }
      if (change.thenCatchUp) await catchUp();
    }
    for (const name of [...uncommitted.keys()]) await flush(name);
    await catchUp();
    return { files: await filesUnder(root, readModelStateDir(repoDir)), kept };
  } finally {
    await readModel.close();
    await store.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("SqliteReadModel.catchUp: leaving this process's own files alone ends with the files a replay of every commit writes, with another writer's commits, commits in flight and a stop part way between (swamp-club#6365)", async () => {
  let kept = 0;
  await fc.assert(
    fc.asyncProperty(
      ownedChanges,
      fc.integer({ min: 1, max: 8 }),
      async (changes, stopAt) => {
        const full = await projectOwned(changes, { trust: false, stopAt: 999 });
        const own = await projectOwned(changes, { trust: true, stopAt });
        assertEquals(own.files, full.files);
        assertEquals(full.kept, 0);
        kept += own.kept;
      },
    ),
    { numRuns: 60 },
  );
  // vacuous unless own files were left alone
  assertEquals(kept > 0, true);
});
