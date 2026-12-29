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


import { join } from "@std/path";
import { ChunkStore } from "../src/domain/datastore_v3/chunk_store.ts";
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import { type Op, tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  dataKey,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import {
  SqliteReadModel,
  type SqliteReadModelOptions,
} from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { FileSystemStorage } from "../src/infrastructure/persistence/fs_datastore_storage.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";

const ITEMS = 1_000;
const SMALL_COMMITS = 500;
const RECOVERY_ITEMS = [1_000, 10_000];

async function itemOps(i: number): Promise<Op[]> {
  return [
    await savePut(`item-${i}`, 1, `payload ${i} `.repeat(10)),
    versionOp(`item-${i}`, 1),
  ];
}

const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-bench-" });

async function storeOf(name: string, commits: Commit[]): Promise<string> {
  const path = join(dir, `${name}.db`);
  const store = SqliteCommitStore.open(path);
  for (const commit of commits) await store.append(commit);
  await store.close();
  return path;
}

const oneCommit = await storeOf("one-commit", [
  modelCommit(
    1,
    (await Promise.all(
      Array.from({ length: ITEMS }, (_, i) => itemOps(i)),
    )).flat(),
    { fence: 1 },
  ),
]);
const smallCommits = await storeOf(
  "small-commits",
  await Promise.all(
    Array.from(
      { length: SMALL_COMMITS },
      async (_, i) => modelCommit(i + 1, await itemOps(i), { fence: 1 }),
    ),
  ),
);

async function catchUp(b: Deno.BenchContext, storePath: string): Promise<void> {
  const repoDir = join(dir, `repo-${crypto.randomUUID()}`);
  const store = SqliteCommitStore.open(storePath);
  const readModel = SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(
      new FileSystemStorage(join(dir, "datastore")),
    ),
    cacheRoot: (namespace) =>
      namespace === "" ? swampPath(repoDir) : swampPath(repoDir, namespace),
    stateDir: readModelStateDir(repoDir),
  });
  try {
    b.start();
    await readModel.catchUp(AbortSignal.timeout(300_000));
    b.end();
  } finally {
    await readModel.close();
    await store.close();
    await Deno.remove(repoDir, { recursive: true });
  }
}

Deno.bench(
  `catch up a fresh checkout: ${ITEMS} items in one commit`,
  { n: 3, warmup: 0 },
  async (b) => await catchUp(b, oneCommit),
);

Deno.bench(
  `catch up a fresh checkout: ${SMALL_COMMITS} single-item commits`,
  { n: 3, warmup: 0 },
  async (b) => await catchUp(b, smallCommits),
);

function openReadModel(
  store: SqliteCommitStore,
  repoDir: string,
  stateDir: string,
  overrides: Partial<SqliteReadModelOptions> = {},
): SqliteReadModel {
  return SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(
      new FileSystemStorage(join(dir, "datastore")),
    ),
    cacheRoot: (namespace) =>
      namespace === "" ? swampPath(repoDir) : swampPath(repoDir, namespace),
    stateDir,
    ...overrides,
  });
}

async function populated(storePath: string): Promise<string> {
  const repoDir = join(dir, `repo-${crypto.randomUUID()}`);
  const store = SqliteCommitStore.open(storePath);
  const readModel = openReadModel(store, repoDir, readModelStateDir(repoDir));
  try {
    await readModel.catchUp(AbortSignal.timeout(300_000));
  } finally {
    await readModel.close();
    await store.close();
  }
  return repoDir;
}

async function recover(
  b: Deno.BenchContext,
  storePath: string,
  repoDir: string,
  overrides: Partial<SqliteReadModelOptions> = {},
): Promise<void> {
  const stateDir = join(dir, `state-${crypto.randomUUID()}`);
  const store = SqliteCommitStore.open(storePath);
  const readModel = openReadModel(store, repoDir, stateDir, {
    netReplay: false,
    ...overrides,
  });
  try {
    b.start();
    await readModel.catchUp(AbortSignal.timeout(300_000));
    b.end();
  } finally {
    await readModel.close();
    await store.close();
    await Deno.remove(stateDir, { recursive: true });
  }
}

for (const items of RECOVERY_ITEMS) {
  // 1,000 items a commit: a commit carries at most 10,000 ops.
  const storePath = await storeOf(
    `recovery-${items}`,
    await Promise.all(
      Array.from(
        { length: items / ITEMS },
        async (_, c) =>
          modelCommit(
            c + 1,
            (await Promise.all(
              Array.from({ length: ITEMS }, (_, i) => itemOps(c * ITEMS + i)),
            )).flat(),
            { fence: 1 },
          ),
      ),
    ),
  );
  const repoDir = await populated(storePath);
  Deno.bench(
    `recovery replay over a populated checkout: ${items} items`,
    { n: 5, warmup: 1 },
    async (b) => await recover(b, storePath, repoDir),
  );
  Deno.bench(
    `recovery replay over a populated checkout: ${items} items, every key listed`,
    { n: 5, warmup: 1 },
    async (b) =>
      await recover(b, storePath, repoDir, { spellingFolding: "list" }),
  );
}

// A GC of one version of each name, its content and metadata files both
// tombstoned, each name keeping a newer version.
const GC_NAMES = 5_000;
const GC_PER_COMMIT = 2_500;
const gcSaves: Commit[] = [];
const gcTail: Commit[] = [];
for (let from = 0; from < GC_NAMES; from += GC_PER_COMMIT) {
  const names = Array.from(
    { length: GC_PER_COMMIT },
    (_, i) => `gc-${from + i}`,
  );
  const saves: Op[] = [];
  for (const name of names) {
    saves.push(
      await savePut(name, 1),
      versionOp(name, 1),
      await savePut(name, 2),
      versionOp(name, 2),
    );
  }
  gcSaves.push(modelCommit(gcSaves.length + 1, saves, { fence: 1 }));
}
for (let from = 0; from < GC_NAMES; from += GC_PER_COMMIT) {
  const removals: Op[] = [];
  for (let i = from; i < from + GC_PER_COMMIT; i++) {
    const name = `gc-${i}`;
    const intent = modelIntent({ kind: "data.gc", name, version: 1 });
    removals.push(
      tombstoneOp({ intent, key: dataKey(name, 1) }),
      tombstoneOp({
        intent,
        key: RecordKey.create(
          `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/1/metadata.yaml`,
        ),
      }),
    );
  }
  gcTail.push(
    modelCommit(gcSaves.length + gcTail.length + 1, removals, { fence: 1 }),
  );
}
const gcSaved = await storeOf("gc-saved", gcSaves);
const gcCollected = await storeOf("gc-collected", [...gcSaves, ...gcTail]);

Deno.bench(
  `catch up a tail that garbage-collects ${GC_NAMES} versions (${
    GC_NAMES * 2
  } files)`,
  { n: 3, warmup: 0 },
  async (b) => {
    const repoDir = await populated(gcSaved);
    const store = SqliteCommitStore.open(gcCollected);
    const readModel = openReadModel(store, repoDir, readModelStateDir(repoDir));
    try {
      b.start();
      await readModel.catchUp(AbortSignal.timeout(600_000));
      b.end();
    } finally {
      await readModel.close();
      await store.close();
      await Deno.remove(repoDir, { recursive: true });
    }
  },
);

globalThis.addEventListener("unload", () => {
  Deno.removeSync(dir, { recursive: true });
});
