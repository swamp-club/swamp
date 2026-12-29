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
import { dirname, join, relative, SEPARATOR } from "@std/path";
import fc from "fast-check";
import { DatabaseSync } from "node:sqlite";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { putOp, tombstoneOp } from "../../domain/datastore_v3/op.ts";
import {
  base64,
  dataKey,
  MemoryStorage,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  savePut,
  versionOp,
} from "../../domain/datastore_v3/v3_test_helpers.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import { READ_MODEL_STATE_FILE, SqliteReadModel } from "./sqlite_read_model.ts";
import { v3CacheRoot } from "./v3_datastore.ts";

type Fate = "live" | "gc" | "gcRaw" | "none";

const fateArb = fc.constantFrom<Fate>("live", "gc", "gc", "gcRaw", "none");

const scenarioArb = fc.record({
  versions: fc.array(
    fc.record({
      fate: fateArb,
      // files back on disk after the commit removed them
      restoreMeta: fc.boolean(),
      restoreRaw: fc.boolean(),
      // a file no commit wrote, which the retire would take too
      stray: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
      // a subdirectory no commit wrote, which the retire would walk into
      nested: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
    }),
    { minLength: 1, maxLength: 12 },
  ),
  // a version directory no commit ever wrote
  unknownDir: fc.boolean(),
  budgets: fc.array(fc.integer({ min: -1, max: 50 }), {
    minLength: 1,
    maxLength: 6,
  }),
});

function metaKey(name: string, version: number): string {
  return `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/${version}/metadata.yaml`;
}

// a data.save puts the version's metadata as a file of its own
function metadataPut(name: string, version: number) {
  return putOp({
    intent: modelIntent({ kind: "data.save", name, version }),
    key: RecordKey.create(metaKey(name, version)),
    inline: base64(`name: ${name}\n`),
  });
}

function gcOf(name: string, version: number, raw: boolean) {
  const ops = [
    tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name, version }),
      key: dataKey(name, version),
    }),
  ];
  if (!raw) {
    ops.push(tombstoneOp({
      intent: modelIntent({ kind: "data.gc", name, version }),
      key: RecordKey.create(metaKey(name, version)),
    }));
  }
  return ops;
}

async function filesUnder(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) await walk(path);
      else if (!entry.name.startsWith(".")) {
        found.set(path, await Deno.readTextFile(path));
      }
    }
  };
  await walk(join(root, "data"));
  return found;
}

Deno.test("tombstonedVersionDirs and retireQueuedVersion: a sweep removes exactly the version directories whose every file a commit removed, and leaves every other file as it was", async () => {
  let removedTotal = 0;
  await fc.assert(
    fc.asyncProperty(scenarioArb, async (scenario) => {
      const dir = await Deno.makeTempDir({ prefix: "swamp-tombstoned-" });
      const repoDir = join(dir, "repo");
      const store = SqliteCommitStore.open(join(dir, "commits.db"));
      const root = v3CacheRoot(repoDir, "");
      const stateDir = readModelStateDir(repoDir);
      const open = () =>
        SqliteReadModel.open({
          commitStore: store,
          chunkStore: new ChunkStore(new MemoryStorage()),
          cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
          stateDir,
          pageSize: 7,
        });
      try {
        let seq = 0;
        const names = scenario.versions.map((_, i) => `n${i % 3}`);
        const versionOf = (i: number) => Math.floor(i / 3) + 1;
        for (const [i, spec] of scenario.versions.entries()) {
          if (spec.fate === "none") continue;
          await store.append(modelCommit(++seq, [
            await savePut(names[i], versionOf(i)),
            await metadataPut(names[i], versionOf(i)),
            versionOp(names[i], versionOf(i)),
          ]));
        }
        // a member applies the puts before serve's retention removes them
        const early = await open();
        try {
          await early.catchUp(new AbortController().signal);
        } finally {
          await early.close();
        }
        for (const [i, spec] of scenario.versions.entries()) {
          if (spec.fate !== "gc" && spec.fate !== "gcRaw") continue;
          await store.append(
            modelCommit(
              ++seq,
              gcOf(names[i], versionOf(i), spec.fate === "gcRaw"),
            ),
          );
        }
        const caught = await open();
        try {
          await caught.catchUp(new AbortController().signal);
        } finally {
          await caught.close();
        }
        for (const [i, spec] of scenario.versions.entries()) {
          const raw = join(
            root,
            ...dataKey(names[i], versionOf(i)).toString().split("/"),
          );
          const meta = join(dirname(raw), "metadata.yaml");
          if (spec.fate === "gc" || spec.fate === "gcRaw") {
            await Deno.mkdir(dirname(raw), { recursive: true });
            if (spec.restoreMeta) await Deno.writeTextFile(meta, "left\n");
            if (spec.restoreRaw) await Deno.writeTextFile(raw, "left");
          }
          if (spec.stray && spec.fate !== "none") {
            await Deno.mkdir(dirname(raw), { recursive: true });
            await Deno.writeTextFile(join(dirname(raw), "stray.txt"), "mine");
          }
          if (spec.nested && spec.fate !== "none") {
            await Deno.mkdir(join(dirname(raw), "notes"), { recursive: true });
            await Deno.writeTextFile(
              join(dirname(raw), "notes", "x.txt"),
              "mine",
            );
          }
        }
        if (scenario.unknownDir) {
          const unknown = join(
            root,
            "data",
            ...MODEL_TYPE.normalized.split("/"),
            MODEL_ID,
            "n9",
            "4",
          );
          await Deno.mkdir(unknown, { recursive: true });
          await Deno.writeTextFile(join(unknown, "metadata.yaml"), "local\n");
        }

        // expected: every file of a directory goes when each has a row saying
        // removed and no live version holds that number
        const before = await filesUnder(root);
        const db = new DatabaseSync(join(stateDir, READ_MODEL_STATE_FILE), {
          readOnly: true,
        });
        const byDir = new Map<string, string[]>();
        for (const path of before.keys()) {
          const files = byDir.get(dirname(path)) ?? [];
          files.push(path);
          byDir.set(dirname(path), files);
        }
        const keyOf = (path: string) =>
          relative(root, path).split(SEPARATOR).join("/");
        const removed = new Set<string>();
        for (const [versionDir, files] of byDir) {
          const segments = keyOf(versionDir).split("/");
          const name = segments[segments.length - 2];
          const version = Number(segments[segments.length - 1]);
          const nested = [...before.keys()].some((path) =>
            dirname(dirname(path)) === versionDir
          );
          if (nested) continue;
          const rows = files.map((path) =>
            db.prepare(
              "SELECT present FROM materialised_keys WHERE namespace = '' AND record_key = ?",
            )
              .get(keyOf(path)) as
                | { present: number }
                | undefined
          );
          const live = db.prepare(
            "SELECT 1 FROM data_versions WHERE namespace = '' AND name = ? AND version = ?",
          ).get(name, version) !== undefined;
          if (
            !live && rows.every((row) => row !== undefined && row.present === 0)
          ) {
            for (const path of files) removed.add(path);
          }
        }
        db.close();

        const sweeper = await open();
        try {
          let finished = false;
          for (let round = 0; !finished; round++) {
            const budget = scenario.budgets[round % scenario.budgets.length];
            const found = await sweeper.tombstonedVersionDirs("", {
              signal: new AbortController().signal,
              until: Date.now() + budget,
            });
            for (const candidate of found.dirs) {
              await sweeper.retireQueuedVersion(
                "",
                candidate.partition,
                candidate,
                {
                  admits: () => true,
                  signal: new AbortController().signal,
                },
              );
            }
            finished = found.finished;
          }
        } finally {
          await sweeper.close();
        }

        const after = await filesUnder(root);
        const expected = new Map(
          [...before].filter(([path]) => !removed.has(path)),
        );
        assertEquals(after, expected);
        removedTotal += removed.size;
      } finally {
        await store.close();
        await Deno.remove(dir, { recursive: true });
      }
    }),
    { numRuns: 60 },
  );
  assert(removedTotal > 0, "the runs removed something");
});

async function withRemovedVersions(
  count: number,
  fn: (
    readModel: SqliteReadModel,
    dirOf: (v: number) => string,
    put: (name: string, version: number) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-tombstoned-" });
  const repoDir = join(dir, "repo");
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  const root = v3CacheRoot(repoDir, "");
  const open = () =>
    SqliteReadModel.open({
      commitStore: store,
      chunkStore: new ChunkStore(new MemoryStorage()),
      cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
      stateDir: readModelStateDir(repoDir),
    });
  const dirOf = (v: number) =>
    dirname(join(root, ...dataKey("n", v).toString().split("/")));
  try {
    let seq = 0;
    for (let v = 1; v <= count; v++) {
      await store.append(
        modelCommit(++seq, [
          await savePut("n", v),
          await metadataPut("n", v),
          versionOp("n", v),
        ]),
      );
    }
    const readModel = await open();
    try {
      await readModel.catchUp(new AbortController().signal);
      for (let v = 1; v <= count; v++) {
        await store.append(modelCommit(++seq, gcOf("n", v, false)));
      }
      await readModel.catchUp(new AbortController().signal);
      for (let v = 1; v <= count; v++) {
        await Deno.mkdir(dirOf(v), { recursive: true });
        await Deno.writeTextFile(join(dirOf(v), "metadata.yaml"), "left\n");
      }
      const put = async (name: string, version: number) => {
        await store.append(modelCommit(++seq, [
          await savePut(name, version),
          await metadataPut(name, version),
          versionOp(name, version),
        ]));
        await readModel.catchUp(new AbortController().signal);
      };
      await fn(readModel, dirOf, put);
    } finally {
      await readModel.close();
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("tombstonedVersionDirs: a walk past its time keeps its place, and one that finished starts again from the top", async () => {
  await withRemovedVersions(3, async (readModel) => {
    const signal = new AbortController().signal;
    const seen: number[] = [];
    for (let round = 0; round < 10; round++) {
      const found = await readModel.tombstonedVersionDirs("", {
        signal,
        until: Date.now() - 1,
      });
      seen.push(...found.dirs.map((d) => d.version));
      if (found.finished) break;
    }
    assertEquals(seen.sort(), [1, 2, 3], "each found once across the cuts");
    const again = await readModel.tombstonedVersionDirs("", {
      signal,
      until: Date.now() + 60_000,
    });
    assertEquals(again.finished, true);
    assertEquals(again.dirs.map((d) => d.version).sort(), [1, 2, 3]);
  });
});

Deno.test("tombstonedVersionsSwept: the flag is kept per namespace", async () => {
  await withRemovedVersions(1, (readModel) => {
    readModel.markTombstonedVersionsSwept("a");
    assertEquals(readModel.tombstonedVersionsSwept("a"), true);
    assertEquals(readModel.tombstonedVersionsSwept("b"), false);
    assertEquals(readModel.tombstonedVersionsSwept(""), false);
    return Promise.resolve();
  });
});

Deno.test("tombstonedVersionDirs: a version directory holding a subdirectory is never a candidate", async () => {
  await withRemovedVersions(2, async (readModel, dirOf) => {
    await Deno.mkdir(join(dirOf(1), "notes"), { recursive: true });
    await Deno.writeTextFile(join(dirOf(1), "notes", "x.txt"), "mine");
    const found = await readModel.tombstonedVersionDirs("", {
      signal: new AbortController().signal,
      until: Date.now() + 60_000,
    });
    assertEquals(found.dirs.map((d) => d.version), [2]);
  });
});

Deno.test("tombstonedVersionDirs: a version directory a present key of another spelling folds onto is never a candidate", async () => {
  await withRemovedVersions(2, async (readModel, _dirOf, put) => {
    // N's version 1 is live; on a folding filesystem it is n/1's very file
    await put("N", 1);
    const found = await readModel.tombstonedVersionDirs("", {
      signal: new AbortController().signal,
      until: Date.now() + 60_000,
    });
    assertEquals(found.dirs.map((d) => d.version), [2]);
  });
});
