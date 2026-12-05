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
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "@std/yaml";
import fc from "fast-check";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { CommitRejectedError } from "../../../domain/datastore_v3/partition.ts";
import { ModelChanges } from "../../../domain/datastore_v3/repository_changes.ts";
import { SOLO_NAMESPACE } from "../../../domain/data/namespace.ts";
import type { ModelType } from "../../../domain/models/model_type.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import { swampPath } from "../../persistence/paths.ts";
import { createCommitLogUnitOfWork } from "../commit_log_unit_of_work.ts";
import { readModelStateDir, v3CatalogPath } from "../record_path_guard.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { SqliteReadModel } from "../sqlite_read_model.ts";
import { V3Catalog } from "../v3_catalog.ts";
import { v3CacheRoot } from "../v3_datastore.ts";
import { verifyMigration } from "./migration_verify.ts";
import { walkV2Datastore } from "./v2_filesystem_source.ts";
import { v2StoreFixture, type V2StoreStep } from "./v2_store_fixture.ts";
import { buildV3Target } from "./v3_target_builder.ts";
import { DroppedFloorsError, refuseDroppedFloors } from "./version_floors.ts";

const signal = () => AbortSignal.timeout(120_000);

interface Built {
  readonly datastoreRoot: string;
  readonly repoDir: string;
  readonly staging: string;
  readonly commitStore: SqliteCommitStore;
  readonly chunkStore: ChunkStore;
  readonly types: readonly ModelType[];
  readonly modelIds: readonly string[];
  readonly floorsCarried: number;
  verify(): ReturnType<typeof verifyMigration>;
}

const nameDir = (
  root: string,
  type: ModelType,
  modelId: string,
  name: string,
) => join(root, "data", ...type.normalized.split("/"), modelId, name);

async function withBuilt(
  steps: readonly V2StoreStep[],
  before: (
    root: string,
    types: readonly ModelType[],
    ids: readonly string[],
  ) => Promise<void>,
  fn: (built: Built) => Promise<void>,
) {
  await using store = await v2StoreFixture(steps);
  await before(store.datastoreRoot, store.types, store.modelIds);
  const walk = await walkV2Datastore(store.datastoreRoot, {
    catalogPath: swampPath(store.repoDir, "data", "_catalog.db"),
    signal: signal(),
  });
  const staging = await Deno.makeTempDir({ prefix: "swamp-floor-test-" });
  await Deno.remove(staging);
  try {
    const result = await buildV3Target({
      v2Root: store.datastoreRoot,
      manifest: walk.manifest,
      stagingDir: staging,
      signal: signal(),
    });
    const commitStore = SqliteCommitStore.open(result.commitsDbPath);
    const chunkStore = new ChunkStore(new FileSystemStorage(staging));
    try {
      await fn({
        datastoreRoot: store.datastoreRoot,
        repoDir: store.repoDir,
        staging,
        commitStore,
        chunkStore,
        types: store.types,
        modelIds: store.modelIds,
        floorsCarried: result.floorsCarried,
        verify: () =>
          verifyMigration({
            v2: {
              repoDir: store.repoDir,
              datastoreRoot: store.datastoreRoot,
              namespace: "",
            },
            manifest: walk.manifest,
            v3: { commitStore, chunkStore, namespace: "" },
            signal: signal(),
          }),
      });
    } finally {
      await commitStore.close();
    }
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
}

const TWO_SAVES: V2StoreStep[] = [
  { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
  { kind: "save", model: 0, name: 0, bytes: 20, keep: 10 },
];

/** a floor file as v2 writes it */
const writeFloor = (dir: string, floor: number) =>
  Deno.writeTextFile(`${dir}..version-floor`, `${floor}\n`);

/** a new version of the name committed on the built v3 */
async function saveOn(built: Built, name: string, version: number) {
  const type = built.types[0];
  const modelId = built.modelIds[0];
  const changes = new ModelChanges(type, modelId);
  const metadataBytes = await Deno.readFile(
    join(
      nameDir(built.datastoreRoot, type, modelId, name),
      "1",
      "metadata.yaml",
    ),
  );
  const metadata = {
    ...(parseYaml(new TextDecoder().decode(metadataBytes)) as Record<
      string,
      unknown
    >),
    version,
  };
  const unit = createCommitLogUnitOfWork(() => Promise.resolve(), {
    sink: built.commitStore,
    chunkStore: built.chunkStore,
    namespace: SOLO_NAMESPACE,
    writer: { host: hostname(), pid: Deno.pid, instance: "floor-test" },
    signal: signal(),
    clock: () => new Date(),
  });
  await unit.stageOps(
    changes.writeVersion({ kind: "data.save" }, {
      name,
      version,
      metadata,
      metadataBytes,
      raw: new TextEncoder().encode(`v${version}`),
    }),
  );
  await unit.commit();
}

Deno.test("buildV3Target: a v2 version floor is carried as v3's high-water mark, so the next save is above it and the floor itself is refused (swamp-club#5378)", async () => {
  await withBuilt(TWO_SAVES, async (root, types, ids) => {
    await writeFloor(nameDir(root, types[0], ids[0], "vpc"), 7);
  }, async (built) => {
    assertEquals(built.floorsCarried, 1);
    const partition = new ModelChanges(built.types[0], built.modelIds[0])
      .partition;
    assertEquals(
      await built.commitStore.dataHighWater(SOLO_NAMESPACE, partition, "vpc"),
      7,
    );
    const state = await built.commitStore.partitionState(
      SOLO_NAMESPACE,
      partition,
    );
    assertEquals(state.versions("vpc"), [1, 2]);
    assertEquals(state.latest("vpc"), 2);
    const verdict = await built.verify();
    assert(verdict.ok, JSON.stringify(verdict.mismatches.slice(0, 3)));
    assertEquals(verdict.checked["v2.floors"], 1);

    await assertRejects(() => saveOn(built, "vpc", 7), CommitRejectedError);
    await saveOn(built, "vpc", 8);
    assertEquals(
      (await built.commitStore.partitionState(SOLO_NAMESPACE, partition))
        .versions("vpc"),
      [1, 2, 8],
    );
  });
});

Deno.test("buildV3Target: a carried floor leaves no catalog row, file or live version in a checkout the read model builds (swamp-club#5378)", async () => {
  await withBuilt(TWO_SAVES, async (root, types, ids) => {
    await writeFloor(nameDir(root, types[0], ids[0], "vpc"), 7);
  }, async (built) => {
    const scratch = await Deno.makeTempDir({ prefix: "swamp-floor-rm-" });
    try {
      await Deno.mkdir(readModelStateDir(scratch), { recursive: true });
      const readModel = SqliteReadModel.open({
        commitStore: built.commitStore,
        chunkStore: built.chunkStore,
        cacheRoot: (ns) => v3CacheRoot(scratch, ns),
        stateDir: readModelStateDir(scratch),
        catalog: new V3Catalog(new CatalogStore(v3CatalogPath(scratch))),
        checkout: { namespace: "", admits: () => true },
      });
      try {
        await readModel.catchUp(signal());
      } finally {
        await readModel.close();
      }
      const db = new DatabaseSync(v3CatalogPath(scratch), { readOnly: true });
      try {
        const versions = (db.prepare(
          "SELECT version FROM catalog WHERE data_name = ? ORDER BY version",
        ).all("vpc") as { version: number }[]).map((row) => row.version);
        assertEquals(versions, [1, 2]);
      } finally {
        db.close();
      }
      const dir = nameDir(
        v3CacheRoot(scratch, ""),
        built.types[0],
        built.modelIds[0],
        "vpc",
      );
      const listed: string[] = [];
      for await (const entry of Deno.readDir(dir)) listed.push(entry.name);
      assertEquals(listed.sort(), ["1", "2", "latest"]);
    } finally {
      await Deno.remove(scratch, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("buildV3Target: a version v2 left behind (incomplete) still holds its number back on v3 (swamp-club#5378)", async () => {
  await withBuilt(
    [...TWO_SAVES, { kind: "save", model: 0, name: 0, bytes: 30, keep: 10 }],
    async (root, types, ids) => {
      await Deno.remove(
        join(nameDir(root, types[0], ids[0], "vpc"), "3", "raw"),
      );
    },
    async (built) => {
      const partition = new ModelChanges(built.types[0], built.modelIds[0])
        .partition;
      assertEquals(
        await built.commitStore.dataHighWater(SOLO_NAMESPACE, partition, "vpc"),
        3,
      );
    },
  );
});

Deno.test("refuseDroppedFloors: only a store with no data at all leaves a floor uncarried, and that refuses unless accepted (swamp-club#5378)", async () => {
  await using store = await v2StoreFixture([]);
  const lonely = nameDir(
    store.datastoreRoot,
    store.types[1],
    store.modelIds[1],
    "gone",
  );
  await Deno.mkdir(join(lonely, ".."), { recursive: true });
  await writeFloor(lonely, 4);
  const walk = await walkV2Datastore(store.datastoreRoot, {
    catalogPath: swampPath(store.repoDir, "data", "_catalog.db"),
    signal: signal(),
  });
  const refusal = await assertRejects(
    () => refuseDroppedFloors(store.datastoreRoot, walk.manifest, false),
    DroppedFloorsError,
  );
  assertEquals(refusal.details.length, 1);
  assert(refusal.details[0].includes("/gone:"), refusal.details[0]);
  await refuseDroppedFloors(store.datastoreRoot, walk.manifest, true);
});

Deno.test("buildV3Target: a floor in a model with no data left borrows another model's metadata for its placeholder, and nothing of it surfaces (swamp-club#5378)", async () => {
  await withBuilt(TWO_SAVES, async (root, types, ids) => {
    const lonely = nameDir(root, types[1], ids[1], "gone");
    await Deno.mkdir(join(lonely, ".."), { recursive: true });
    await writeFloor(lonely, 4);
  }, async (built) => {
    const partition = new ModelChanges(built.types[1], built.modelIds[1])
      .partition;
    assertEquals(
      await built.commitStore.dataHighWater(SOLO_NAMESPACE, partition, "gone"),
      4,
    );
    assertEquals(built.floorsCarried, 1);
    const verdict = await built.verify();
    assertEquals(verdict.mismatches, []);
    const scratch = await Deno.makeTempDir({ prefix: "swamp-floor-borrow-" });
    try {
      await Deno.mkdir(readModelStateDir(scratch), { recursive: true });
      const readModel = SqliteReadModel.open({
        commitStore: built.commitStore,
        chunkStore: built.chunkStore,
        cacheRoot: (ns) => v3CacheRoot(scratch, ns),
        stateDir: readModelStateDir(scratch),
        catalog: new V3Catalog(new CatalogStore(v3CatalogPath(scratch))),
        checkout: { namespace: "", admits: () => true },
      });
      try {
        await readModel.catchUp(signal());
      } finally {
        await readModel.close();
      }
      const db = new DatabaseSync(v3CatalogPath(scratch), { readOnly: true });
      try {
        const rows = db.prepare(
          "SELECT count(*) AS n FROM catalog WHERE data_name = ? OR model_id = ?",
        ).get("gone", built.modelIds[1]) as { n: number };
        assertEquals(rows.n, 0);
      } finally {
        db.close();
      }
      const borrowedFrom = nameDir(
        v3CacheRoot(scratch, ""),
        built.types[1],
        built.modelIds[1],
        "gone",
      );
      assertEquals(
        await Deno.stat(borrowedFrom).then(() => true, () => false),
        false,
      );
    } finally {
      await Deno.remove(scratch, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("buildV3Target: no version at or below v2's next-version floor is ever given out again on v3 (swamp-club#5378)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.oneof(
          fc.record({
            kind: fc.constant("save" as const),
            model: fc.integer({ min: 0, max: 1 }),
            name: fc.integer({ min: 0, max: 1 }),
            bytes: fc.integer({ min: 1, max: 40 }),
            keep: fc.constant(10),
          }),
          fc.record({
            kind: fc.constant("delete_version" as const),
            model: fc.integer({ min: 0, max: 1 }),
            name: fc.integer({ min: 0, max: 1 }),
            back: fc.integer({ min: 0, max: 2 }),
          }),
        ),
        { minLength: 1, maxLength: 8 },
      ),
      fc.array(fc.integer({ min: 0, max: 12 }), { minLength: 4, maxLength: 4 }),
      async (steps, floors) => {
        const names = ["vpc", "subnet"];
        const expected = new Map<string, number>();
        await withBuilt(steps, async (root, types, ids) => {
          for (let i = 0; i < 4; i++) {
            const model = i >> 1;
            const dir = nameDir(root, types[model], ids[model], names[i & 1]);
            // v2's own next-version base: its version directories and floor
            let highest = 0;
            try {
              for await (const entry of Deno.readDir(dir)) {
                const n = Number(entry.name);
                if (Number.isSafeInteger(n)) highest = Math.max(highest, n);
              }
            } catch (error) {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
              if (floors[i] === 0) continue;
              await Deno.mkdir(join(dir, ".."), { recursive: true });
            }
            if (floors[i] > 0) await writeFloor(dir, floors[i]);
            expected.set(
              `${model}\0${names[i & 1]}`,
              Math.max(highest, floors[i]),
            );
          }
        }, async (built) => {
          const verdict = await built.verify();
          assertEquals(
            verdict.mismatches.filter((m) => m.check === "version_floor"),
            [],
          );
          const flagged = new Set(
            verdict.notes.filter((m) => m.check === "version_floor").map(
              (m) => `${m.partition}\0${m.key}`,
            ),
          );
          for (const [id, floor] of expected) {
            const [model, name] = id.split("\0");
            const partition = new ModelChanges(
              built.types[Number(model)],
              built.modelIds[Number(model)],
            ).partition;
            const highWater = await built.commitStore.dataHighWater(
              SOLO_NAMESPACE,
              partition,
              name,
            );
            if (highWater >= floor) continue;
            // only a model with no data to make a placeholder from drops one,
            // and the verifier notes every name it drops
            const state = await built.commitStore.partitionState(
              SOLO_NAMESPACE,
              partition,
            );
            assertEquals(
              state.dataNames().length,
              0,
              `${id}: ${highWater} < ${floor} with metadata to carry it`,
            );
            assert(
              flagged.has(`${partition.toString()}\0${name}`),
              `${id}: dropped floor ${floor} not refused`,
            );
          }
        });
      },
    ),
    { numRuns: 25 },
  );
});
