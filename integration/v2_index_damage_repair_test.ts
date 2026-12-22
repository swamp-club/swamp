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
import { walk } from "@std/fs";
import { dirname, join, relative, SEPARATOR } from "@std/path";
import { createInMemoryRemote } from "../packages/testing/in_memory_remote.ts";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import type { DatastoreSyncService } from "../src/domain/datastore/datastore_sync_service.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../src/domain/datastore/v3_hosting.ts";
import {
  parseV2DataPath,
  planV2IndexDamageRepairs,
} from "../src/domain/datastore/v2_index_damage.ts";
import { UserError } from "../src/domain/errors.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { createUnifiedDataRepository } from "../src/infrastructure/persistence/repository_factory.ts";
import {
  readLocalMarker,
  repairV2DataName,
  salvageUnreadableV2Versions,
  scanV2BucketIndex,
  scanV2LocalData,
} from "../src/infrastructure/persistence/v2_index_damage_scan.ts";
import { v2StoreFixture } from "../src/infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import {
  type BucketCutOverDeps,
  defaultMigrationVerify,
  MISMATCHES_FILE,
  rehearseBucketMigration,
  rehearseMigration,
  runDirOf,
} from "../src/infrastructure/datastore_v3/migration/migration_runner.ts";
import { scanUnreadableVersions } from "../src/infrastructure/persistence/unreadable_data_versions.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import { repairUnreadableVersions } from "../src/libswamp/datastores/doctor_datastores.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { repairV2IndexDamage } from "../src/libswamp/datastores/repair_v2_index_damage.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const signal = () => AbortSignal.timeout(120_000);

function dataNamesOf(files: ReadonlyMap<string, Uint8Array>): string[] {
  const dirs = new Set<string>();
  for (const path of files.keys()) {
    const parsed = parseV2DataPath(path);
    if (parsed?.kind === "latest") dirs.add(dirname(path));
  }
  return [...dirs].sort();
}

Deno.test("v2 index damage: rehearse refuses a bucket's lagging marker, lost metadata and a marker naming an unindexed version; the doctor repair fixes them and rehearse passes with the orphans reported (swamp-club#5827)", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-" });
  try {
    await using store = await v2StoreFixture(
      [0, 1, 2].flatMap((model) =>
        [100, 200, 300].map((bytes) => ({
          kind: "save" as const,
          model,
          name: model,
          bytes,
          keep: 10,
        }))
      ),
    );
    const remote = createInMemoryRemote({ controlPlane: true });
    const writerCache = join(root, "writer");
    const cacheRoot = join(root, "cache");
    const lockRoot = join(root, "locks");
    const repoDir = join(root, "repo");
    for (const dir of [writerCache, cacheRoot, lockRoot, repoDir]) {
      await Deno.mkdir(dir, { recursive: true });
    }
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(writerCache, rel)), { recursive: true });
      await Deno.copyFile(entry.path, join(writerCache, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty();
    await writer.pushChanged();

    const [lagging, lost, ahead] = dataNamesOf(remote.files());
    // a push that lost its race left the marker one behind the index
    await Deno.writeTextFile(join(writerCache, lagging, "latest"), "2");
    // a commit that never ran left the marker naming a version the index lacks
    await Deno.writeTextFile(join(writerCache, ahead, "latest"), "4");
    await writer.markDirty();
    await writer.pushChanged();
    for (const file of ["metadata.yaml", "raw"]) {
      remote.storeObject(
        `${ahead}/4/${file}`,
        remote.files().get(`${ahead}/3/${file}`)!,
      );
    }
    remote.storeObject(`${ahead}/9/raw`, encode("half-deleted"));
    remote.removeObject(`${lost}/2/metadata.yaml`);

    const reader = remote.connect(cacheRoot);
    await reader.pullChanged();
    // the repairing cache holds no copy either
    await Deno.remove(join(cacheRoot, lost, "2", "metadata.yaml"));
    const service = reader as unknown as DatastoreSyncService;
    const markerStore = remote.datastoreControlPlaneStore!();
    const deps: BucketCutOverDeps = {
      service,
      source: {
        kind: "bucket",
        identity: {
          datastoreType: "@swamp/s3-datastore",
          datastorePath: lockRoot,
          locator: { bucket: "bucket-x", region: "eu-west-1" },
        },
        read: "full-read",
        cacheRoot,
      },
      provider: {
        createLock: (_path: string, options?: Record<string, unknown>) =>
          new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
        datastoreWideLease: true,
        datastoreControlPlaneStore: () => markerStore,
      } as unknown as DatastoreProvider,
      datastorePath: lockRoot,
      markerStore,
      extension: {
        name: "@swamp/s3-datastore",
        version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
      },
      writtenBy: "test",
      verify: defaultMigrationVerify,
      scanProcesses: () => Promise.resolve([]),
    };
    const setupOf = (runId: string) => ({
      repoDir,
      v2Root: cacheRoot,
      layout: "bucket" as const,
      targetPath: join(root, `target-${runId}`),
      runId,
    });

    const refused = await assertRejects(
      () =>
        rehearseBucketMigration(setupOf("before"), deps, {
          signal: signal(),
          verify: defaultMigrationVerify,
        }),
      UserError,
    );
    assert(refused.message.includes("doctor datastores --repair"));
    const listed = JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(repoDir, "before"), MISMATCHES_FILE),
      ),
    ).mismatches as Array<{ path?: string; repair?: string }>;
    for (const name of [lagging, lost, ahead]) {
      assert(
        listed.some((m) => m.path?.startsWith(name) && m.repair !== undefined),
        `no repairable mismatch for ${name}`,
      );
    }

    const catalog = new CatalogStore(join(root, "_catalog.db"));
    try {
      const dataRepo = createUnifiedDataRepository(
        repoDir,
        catalog,
        join(cacheRoot, "data"),
        (absPath?: string) =>
          absPath === undefined ? reader.markDirty() : reader.markDirty({
            relPath: relative(cacheRoot, absPath).split(SEPARATOR).join("/"),
          }),
      );
      const scan = async () =>
        planV2IndexDamageRepairs(
          await scanV2BucketIndex(service, {
            readLocal: (relPath) => readLocalMarker(join(cacheRoot, relPath)),
            fetchRemote: async (relPath) => await reader.fetchContent!(relPath),
          }),
        );
      const events = [];
      for await (
        const event of repairV2IndexDamage(createLibSwampContext(), {
          scan,
          writeRefusal: () => Promise.resolve(undefined),
          underModelLocks: async (_models, fn) => {
            const result = await fn({
              scan,
              repair: repairV2DataName(dataRepo, { root: cacheRoot }),
            });
            await reader.pushChanged();
            return result;
          },
        }, { confirm: true })
      ) events.push(event);
      const completed = events.at(-1);
      assertEquals(completed?.kind, "completed");
      if (completed?.kind === "completed") {
        assertEquals(
          completed.result.repairs.map((r) => [
            r.removeVersions,
            r.latestFrom,
            r.becomesLatest,
          ]),
          [[[], 2, 3], [[2], 3, 3], [[], 4, 3]],
        );
      }
    } finally {
      catalog.close();
    }
    assertEquals(decode(remote.files().get(`${lagging}/latest`)!), "3");
    assertEquals(decode(remote.files().get(`${ahead}/latest`)!), "3");
    assertEquals(remote.files().has(`${lost}/2/metadata.yaml`), false);
    assertEquals(remote.files().has(`${lost}/2/raw`), false);

    const passed = await rehearseBucketMigration(setupOf("after"), deps, {
      signal: signal(),
      verify: defaultMigrationVerify,
    });
    assertEquals(passed.refusals, []);
    assertEquals(
      passed.damage.orphans?.groups.map((g) => [g.prefix, g.count]),
      [
        ["data", 3],
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v2 index damage: on a bucket, --salvage downloads a version's surviving raw, checks it against the index, copies it aside and removes the version from the bucket with its number held and latest kept (swamp-club#5885)", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-salvage-bucket-" });
  try {
    await using store = await v2StoreFixture(
      [100, 200].map((bytes) => ({
        kind: "save" as const,
        model: 0,
        name: 0,
        bytes,
        keep: 10,
      })),
    );
    const remote = createInMemoryRemote({ controlPlane: true });
    const writerCache = join(root, "writer");
    const cacheRoot = join(root, "cache");
    const repoDir = join(root, "repo");
    for (const dir of [writerCache, cacheRoot, repoDir]) {
      await Deno.mkdir(dir, { recursive: true });
    }
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(writerCache, rel)), { recursive: true });
      await Deno.copyFile(entry.path, join(writerCache, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty();
    await writer.pushChanged();
    const [name] = dataNamesOf(remote.files());
    const rawBytes = remote.files().get(`${name}/1/raw`)!;
    remote.removeObject(`${name}/1/metadata.yaml`);

    const reader = remote.connect(cacheRoot);
    await reader.pullChanged();
    // nothing of version 1 is local: its raw must come from the bucket
    await Deno.remove(join(cacheRoot, name, "1"), { recursive: true });
    const service = reader as unknown as DatastoreSyncService;
    const scan = async () =>
      planV2IndexDamageRepairs(
        await scanV2BucketIndex(service, {
          readLocal: (relPath) => readLocalMarker(join(cacheRoot, relPath)),
          fetchRemote: async (relPath) => await reader.fetchContent!(relPath),
        }),
        { salvage: true },
      );
    const planned = await scan();
    assertEquals(planned.repairs.length, 1);
    const indexedSha = planned.repairs[0].salvageVersions?.[0].rawSha256;
    assert(indexedSha !== undefined, "the index's sha256 reaches the plan");

    const salvageDir = join(repoDir, ".swamp", "salvaged-v2-data", "run-1");
    const hydrated: string[] = [];
    const catalog = new CatalogStore(join(root, "_catalog.db"));
    const events = [];
    try {
      const dataRepo = createUnifiedDataRepository(
        repoDir,
        catalog,
        join(cacheRoot, "data"),
        (absPath?: string) =>
          absPath === undefined ? reader.markDirty() : reader.markDirty({
            relPath: relative(cacheRoot, absPath).split(SEPARATOR).join("/"),
          }),
      );
      for await (
        const event of repairV2IndexDamage(createLibSwampContext(), {
          salvageDir,
          scan,
          writeRefusal: () => Promise.resolve(undefined),
          underModelLocks: async (_models, fn) => {
            const result = await fn({
              scan,
              repair: repairV2DataName(dataRepo, {
                root: cacheRoot,
                salvage: {
                  dir: salvageDir,
                  datastore: { type: "@swamp/s3-datastore" },
                },
                hydrate: async (path) => {
                  const rel = relative(cacheRoot, path).split(SEPARATOR)
                    .join("/");
                  hydrated.push(rel);
                  const bytes = await reader.fetchContent!(rel);
                  if (bytes === null || bytes === undefined) {
                    throw new Error(`${rel} is not in the bucket`);
                  }
                  await Deno.mkdir(dirname(path), { recursive: true });
                  await Deno.writeFile(path, bytes);
                },
              }),
            });
            await reader.pushChanged();
            return result;
          },
        }, { confirm: true })
      ) events.push(event);
    } finally {
      catalog.close();
    }
    const completed = events.at(-1);
    assert(completed?.kind === "completed", JSON.stringify(completed));
    assert(hydrated.includes(`${name}/1/raw`), hydrated.join(", "));
    const destination = completed.result.salvaged[0].destination;
    assertEquals(await Deno.readFile(join(destination, "raw")), rawBytes);
    const manifest = JSON.parse(
      await Deno.readTextFile(join(destination, "manifest.json")),
    );
    assertEquals(manifest.metadata, "unknown");
    assertEquals(manifest.datastore, { type: "@swamp/s3-datastore" });
    assertEquals(manifest.files, [{
      file: "raw",
      sha256: indexedSha,
      indexedSha256: indexedSha,
    }]);

    assertEquals(remote.files().has(`${name}/1/raw`), false);
    assertEquals(remote.files().has(`${name}/1/metadata.yaml`), false);
    assertEquals(decode(remote.files().get(`${name}/latest`)!).trim(), "2");
    assertEquals(
      decode(remote.files().get(`${name}..version-floor`)!).trim(),
      "1",
    );
    assertEquals((await scan()).repairs, []);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v2 index damage: a filesystem datastore's lagging marker refuses rehearse, and the repair moves it forward so rehearse passes (swamp-club#5827)", async () => {
  await using store = await v2StoreFixture(
    [100, 200, 300].map((bytes) => ({
      kind: "save" as const,
      model: 0,
      name: 0,
      bytes,
      keep: 10,
    })),
  );
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const [name] = dataNamesOf(
    new Map(
      (await Array.fromAsync(walk(join(store.datastoreRoot, "data"))))
        .filter((e) => e.isFile)
        .map((e) => [
          relative(store.datastoreRoot, e.path).split(SEPARATOR).join("/"),
          new Uint8Array(),
        ]),
    ),
  );
  await Deno.writeTextFile(join(store.datastoreRoot, name, "latest"), "2");
  const setupOf = (runId: string) => ({
    repoDir: store.repoDir,
    v2Root: store.datastoreRoot,
    layout: "checkout" as const,
    targetPath: join(store.repoDir, `v3-${runId}`),
    runId,
  });
  const localFilesystem = () => Promise.resolve("apfs");
  await assertRejects(
    () =>
      rehearseMigration(setupOf("before"), {
        filesystemTypeOf: localFilesystem,
        signal: signal(),
      }),
    UserError,
    "doctor datastores --repair",
  );
  const plan = planV2IndexDamageRepairs(
    await scanV2LocalData(store.datastoreRoot),
  );
  assertEquals(
    plan.repairs.map((r) => [r.latestFrom, r.becomesLatest]),
    [[2, 3]],
  );
  const catalog = new CatalogStore(join(store.repoDir, "_repair_catalog.db"));
  try {
    const repair = repairV2DataName(
      createUnifiedDataRepository(
        store.repoDir,
        catalog,
        join(store.datastoreRoot, "data"),
      ),
      { root: store.datastoreRoot },
    );
    assertEquals(await repair(plan.repairs[0]), 3);
  } finally {
    catalog.close();
  }
  await Deno.remove(join(store.repoDir, "_repair_catalog.db")).catch(() => {});
  const passed = await rehearseMigration(setupOf("after"), {
    filesystemTypeOf: localFilesystem,
    signal: signal(),
  });
  assert(passed.versions > 0);
});

Deno.test("v2 index damage: --salvage copies a version whose metadata is gone and raw survives aside with a manifest before removing it, keeps latest and its number, and rehearse passes (swamp-club#5885)", async () => {
  await using store = await v2StoreFixture(
    [100, 200].map((bytes) => ({
      kind: "save" as const,
      model: 0,
      name: 0,
      bytes,
      keep: 10,
    })),
  );
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const [name] = dataNamesOf(
    new Map(
      (await Array.fromAsync(walk(join(store.datastoreRoot, "data"))))
        .filter((e) => e.isFile)
        .map((e) => [
          relative(store.datastoreRoot, e.path).split(SEPARATOR).join("/"),
          new Uint8Array(),
        ]),
    ),
  );
  const nameDir = join(store.datastoreRoot, name);
  const rawBytes = await Deno.readFile(join(nameDir, "1", "raw"));
  await Deno.remove(join(nameDir, "1", "metadata.yaml"));
  const setupOf = (runId: string) => ({
    repoDir: store.repoDir,
    v2Root: store.datastoreRoot,
    layout: "checkout" as const,
    targetPath: join(store.repoDir, `v3-${runId}`),
    runId,
  });
  const localFilesystem = () => Promise.resolve("apfs");
  const refused = await assertRejects(
    () =>
      rehearseMigration(setupOf("before"), {
        filesystemTypeOf: localFilesystem,
        signal: signal(),
      }),
    UserError,
  );
  assert(refused.message.includes("--salvage"), refused.message);

  const salvageDir = join(store.datastoreRoot, "salvaged-v2-data", "run-1");
  const scan = async () =>
    planV2IndexDamageRepairs(await scanV2LocalData(store.datastoreRoot), {
      salvage: true,
    });
  const catalog = new CatalogStore(join(store.repoDir, "_repair_catalog.db"));
  const events = [];
  try {
    const dataRepo = createUnifiedDataRepository(
      store.repoDir,
      catalog,
      join(store.datastoreRoot, "data"),
    );
    for await (
      const event of repairV2IndexDamage(createLibSwampContext(), {
        salvageDir,
        scan,
        writeRefusal: () => Promise.resolve(undefined),
        underModelLocks: (_models, fn) =>
          fn({
            scan,
            repair: repairV2DataName(dataRepo, {
              root: store.datastoreRoot,
              salvage: { dir: salvageDir, datastore: { type: "filesystem" } },
            }),
          }),
      }, { confirm: true })
    ) events.push(event);
  } finally {
    catalog.close();
  }
  await Deno.remove(join(store.repoDir, "_repair_catalog.db")).catch(() => {});
  const completed = events.at(-1);
  assert(completed?.kind === "completed", JSON.stringify(completed));
  assertEquals(completed.result.versionsRemoved, 1);
  assertEquals(completed.result.salvaged.map((s) => s.version), [1]);
  const destination = completed.result.salvaged[0].destination;
  assertEquals(await Deno.readFile(join(destination, "raw")), rawBytes);
  const manifest = JSON.parse(
    await Deno.readTextFile(join(destination, "manifest.json")),
  );
  assertEquals(manifest.metadata, "unknown");
  assertEquals(manifest.version, 1);
  assertEquals(manifest.latestAtSalvage, 2);
  assertEquals(manifest.files.map((f: { file: string }) => f.file), ["raw"]);

  assertEquals(
    await Array.fromAsync(walk(join(nameDir, "1"))).catch(() => []),
    [],
  );
  assertEquals((await Deno.readTextFile(join(nameDir, "latest"))).trim(), "2");
  assertEquals(
    (await Deno.readTextFile(`${nameDir}..version-floor`)).trim(),
    "1",
  );

  const passed = await rehearseMigration(setupOf("after"), {
    filesystemTypeOf: localFilesystem,
    signal: signal(),
  });
  assertEquals(passed.refusals, []);
  assert(
    passed.excluded.some((e) =>
      e.path.startsWith("salvaged-v2-data") && e.reason === "always_local"
    ),
    JSON.stringify(passed.excluded.slice(0, 5)),
  );
});

Deno.test("v2 index damage: a newest version that lost its metadata is left by the damage stage, salvaged and rolled back by the next, and rehearse passes (swamp-club#6228)", async () => {
  await using store = await v2StoreFixture(
    [100, 200].map((bytes) => ({
      kind: "save" as const,
      model: 0,
      name: 0,
      bytes,
      keep: 10,
    })),
  );
  await new RepoMarkerRepository().write(RepoPath.create(store.repoDir), {
    swampVersion: "test",
    initializedAt: new Date(0).toISOString(),
  });
  const planned = async () =>
    planV2IndexDamageRepairs(await scanV2LocalData(store.datastoreRoot), {
      salvage: true,
    });
  const [view] = await scanV2LocalData(store.datastoreRoot);
  const nameDir = join(
    store.datastoreRoot,
    "data",
    ...view.modelType.split("/"),
    view.modelId,
    view.dataName,
  );
  const rawBytes = await Deno.readFile(join(nameDir, "2", "raw"));
  await Deno.remove(join(nameDir, "2", "metadata.yaml"));
  const left = await planned();
  assertEquals(left.repairs, []);
  assertEquals(left.unrepairable.map((k) => k.dataName), [view.dataName]);

  const salvageDir = join(store.datastoreRoot, "salvaged-v2-data", "run-1");
  const catalogPath = join(store.repoDir, "_repair_catalog.db");
  const catalog = new CatalogStore(catalogPath);
  const events = [];
  try {
    const dataRepo = createUnifiedDataRepository(
      store.repoDir,
      catalog,
      join(store.datastoreRoot, "data"),
    );
    const scan = () =>
      scanUnreadableVersions(dataRepo, catalog, SOLO_NAMESPACE);
    for await (
      const event of repairUnreadableVersions(createLibSwampContext(), {
        scan,
        underModelLocks: (_models, fn) =>
          fn({
            scan,
            rollBack: (record, versions) =>
              dataRepo.rollBackToReadable(
                ModelType.create(record.modelType),
                record.modelId,
                record.dataName,
                versions,
              ),
            salvage: salvageUnreadableV2Versions(dataRepo, {
              root: store.datastoreRoot,
              target: { dir: salvageDir, datastore: { type: "filesystem" } },
            }),
          }),
      }, { confirm: true, salvage: true })
    ) events.push(event);
  } finally {
    catalog.close();
  }
  await Deno.remove(catalogPath).catch(() => {});
  const completed = events.at(-1);
  assert(completed?.kind === "completed", JSON.stringify(completed));
  const [salvaged] = completed.result.salvaged ?? [];
  assertEquals(salvaged.version, 2);
  assertEquals(
    await Deno.readFile(join(salvaged.destination, "raw")),
    rawBytes,
  );
  assertEquals((await Deno.readTextFile(join(nameDir, "latest"))).trim(), "1");
  assertEquals(await planned(), { repairs: [], unrepairable: [] });

  const passed = await rehearseMigration({
    repoDir: store.repoDir,
    v2Root: store.datastoreRoot,
    layout: "checkout",
    targetPath: join(store.repoDir, "v3-after"),
    runId: "after",
  }, {
    filesystemTypeOf: () => Promise.resolve("apfs"),
    signal: signal(),
  });
  assertEquals(passed.refusals, []);
  assertEquals(passed.droppedFloors, []);
});

Deno.test("v2 index damage: a salvaged raw whose bytes are not the ones the index records is refused before anything is copied or removed (swamp-club#5885)", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-salvage-" });
  const catalog = new CatalogStore(join(root, "_catalog.db"));
  try {
    const base = "data/command/shell/m1/result";
    for (
      const [path, text] of Object.entries({
        [`${base}/1/raw`]: "tampered",
        [`${base}/2/metadata.yaml`]: "m",
        [`${base}/2/raw`]: "r",
        [`${base}/latest`]: "2",
      })
    ) {
      await Deno.mkdir(dirname(join(root, path)), { recursive: true });
      await Deno.writeTextFile(join(root, path), text);
    }
    const salvageDir = join(root, "salvaged");
    const repair = repairV2DataName(
      createUnifiedDataRepository(root, catalog, join(root, "data")),
      {
        root,
        salvage: {
          dir: salvageDir,
          datastore: { type: "@swamp/s3-datastore" },
        },
      },
    );
    await assertRejects(
      () =>
        repair({
          modelType: "command/shell",
          modelId: "m1",
          dataName: "result",
          removeVersions: [1],
          salvageVersions: [{ version: 1, rawSha256: "0".repeat(64) }],
          latestFrom: 2,
          becomesLatest: 2,
        }),
      UserError,
      "does not hold the bytes the index records",
    );
    assertEquals(
      await Deno.readTextFile(join(root, base, "1", "raw")),
      "tampered",
    );
    assertEquals(
      await Deno.stat(salvageDir).then(() => true, () => false),
      false,
    );
  } finally {
    catalog.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v2 index damage: a salvage destination that would climb out of its directory is refused before anything is copied", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-salvage-" });
  const catalog = new CatalogStore(join(root, "_catalog.db"));
  try {
    // data/a/../../1 is root/1, inside the datastore; a/../../1 under the
    // salvage directory is root/1 too, outside it
    await Deno.mkdir(join(root, "1"), { recursive: true });
    await Deno.writeTextFile(join(root, "1", "raw"), "original");
    const repair = repairV2DataName(
      createUnifiedDataRepository(root, catalog, join(root, "data")),
      {
        root,
        salvage: { dir: join(root, "salvaged"), datastore: { type: "x" } },
      },
    );
    await assertRejects(
      () =>
        repair({
          modelType: "a",
          modelId: "..",
          dataName: "..",
          removeVersions: [1],
          salvageVersions: [{ version: 1 }],
          becomesLatest: 2,
        }),
      Error,
      "salvaged",
    );
    assertEquals(await Deno.readTextFile(join(root, "1", "raw")), "original");
    assertEquals(
      await Deno.stat(join(root, "1", "manifest.json")).then(
        () => true,
        () => false,
      ),
      false,
    );
  } finally {
    catalog.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v2 index damage: a target version that cannot be downloaded fails the repair before anything is deleted", async () => {
  await using store = await v2StoreFixture(
    [100, 200, 300].map((bytes) => ({
      kind: "save" as const,
      model: 0,
      name: 0,
      bytes,
      keep: 10,
    })),
  );
  const files = new Map(
    (await Array.fromAsync(walk(join(store.datastoreRoot, "data"))))
      .filter((e) => e.isFile)
      .map((e) => [
        relative(store.datastoreRoot, e.path).split(SEPARATOR).join("/"),
        new Uint8Array(),
      ]),
  );
  const [name] = dataNamesOf(files);
  await Deno.remove(join(store.datastoreRoot, name, "2"), { recursive: true });
  const catalog = new CatalogStore(join(store.repoDir, "_repair_catalog.db"));
  try {
    const parsed = parseV2DataPath(`${name}/latest`)!;
    const repair = repairV2DataName(
      createUnifiedDataRepository(
        store.repoDir,
        catalog,
        join(store.datastoreRoot, "data"),
      ),
      {
        root: store.datastoreRoot,
        hydrate: () => Promise.reject(new Error("offline")),
      },
    );
    await assertRejects(
      () =>
        repair({
          modelType: parsed.modelType,
          modelId: parsed.modelId,
          dataName: parsed.dataName,
          removeVersions: [3],
          latestFrom: 3,
          becomesLatest: 2,
        }),
      Error,
      "offline",
    );
    assertEquals(
      (await Deno.stat(join(store.datastoreRoot, name, "3", "raw"))).isFile,
      true,
    );
  } finally {
    catalog.close();
  }
});

Deno.test("v2 index damage: on a namespaced bucket, a full-read rehearse sends doctor only the damage its repair plans, and a lost object this cache holds to a restore (swamp-club#5867)", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-v2-damage-" });
  const ns = "team";
  try {
    await using store = await v2StoreFixture(
      [0, 1, 2, 3].flatMap((model) =>
        [100, 200, 300].map((bytes) => ({
          kind: "save" as const,
          model,
          name: model,
          bytes,
          keep: 10,
        }))
      ),
    );
    const remote = createInMemoryRemote({ controlPlane: true });
    const writerCache = join(root, "writer");
    const cacheRoot = join(root, "cache");
    const lockRoot = join(root, "locks");
    const repoDir = join(root, "repo");
    for (const dir of [writerCache, cacheRoot, lockRoot, repoDir]) {
      await Deno.mkdir(dir, { recursive: true });
    }
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      await Deno.mkdir(dirname(join(writerCache, ns, rel)), {
        recursive: true,
      });
      await Deno.copyFile(entry.path, join(writerCache, ns, rel));
    }
    const writer = remote.connect(writerCache);
    await writer.markDirty({ namespace: ns });
    await writer.pushChanged({ namespace: ns });
    const reader = remote.connect(cacheRoot);
    await reader.pullChanged({ namespace: ns });

    const names = dataNamesOf(
      new Map(
        [...remote.files()].filter(([key]) => key.startsWith(`${ns}/`))
          .map(([key, bytes]) => [key.slice(ns.length + 1), bytes]),
      ),
    );
    const [heldLatest, heldBelow, lostEverywhere, markerLost] = names;
    remote.removeObject(`${ns}/${heldLatest}/3/metadata.yaml`);
    // doctor leaves this whole name for the restore, version 1 included
    remote.removeObject(`${ns}/${heldLatest}/1/metadata.yaml`);
    await Deno.remove(join(cacheRoot, ns, heldLatest, "1", "metadata.yaml"));
    remote.removeObject(`${ns}/${heldBelow}/2/raw`);
    remote.removeObject(`${ns}/${lostEverywhere}/2/metadata.yaml`);
    // the marker and the version it names are lost, both cached: doctor reads the marker from the cache
    remote.removeObject(`${ns}/${markerLost}/latest`);
    remote.removeObject(`${ns}/${markerLost}/3/raw`);
    remote.removeObject(`${ns}/${markerLost}/1/metadata.yaml`);
    await Deno.remove(join(cacheRoot, ns, markerLost, "1", "metadata.yaml"));
    await Deno.remove(
      join(cacheRoot, ns, lostEverywhere, "2", "metadata.yaml"),
    );

    const service = reader as unknown as DatastoreSyncService;
    const markerStore = remote.datastoreControlPlaneStore!();
    const deps: BucketCutOverDeps = {
      service,
      source: {
        kind: "bucket",
        identity: {
          datastoreType: "@swamp/s3-datastore",
          namespace: ns,
          datastorePath: lockRoot,
          locator: { bucket: "bucket-x", region: "eu-west-1" },
        },
        read: "full-read",
        cacheRoot,
      },
      provider: {
        createLock: (_path: string, options?: Record<string, unknown>) =>
          new FileLock(lockRoot, { ...options, sameHostPidCheck: false }),
        datastoreWideLease: true,
        datastoreControlPlaneStore: () => markerStore,
      } as unknown as DatastoreProvider,
      datastorePath: lockRoot,
      markerStore,
      extension: {
        name: "@swamp/s3-datastore",
        version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
      },
      writtenBy: "test",
      verify: defaultMigrationVerify,
      scanProcesses: () => Promise.resolve([]),
    };
    await assertRejects(
      () =>
        rehearseBucketMigration(
          {
            repoDir,
            v2Root: cacheRoot,
            layout: "bucket",
            targetPath: join(root, "target"),
            runId: "run-1",
          },
          deps,
          { signal: signal(), verify: defaultMigrationVerify },
        ),
      UserError,
    );
    const listed = (JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(repoDir, "run-1"), MISMATCHES_FILE),
      ),
    ).mismatches as Array<{ path?: string; repair?: string }>)
      .filter((m) => m.repair !== undefined);

    // reads this namespace's cache as the CLI does
    const plan = planV2IndexDamageRepairs(
      await scanV2BucketIndex(service, {
        namespace: ns,
        readLocal: (relPath) =>
          readLocalMarker(join(cacheRoot, ns, ...relPath.split("/"))),
        fetchRemote: async (relPath) =>
          await reader.fetchContent!(relPath, { namespace: ns }),
      }),
    );
    const nameOf = (path: string) =>
      names.find((name) => path.startsWith(`${name}/`));
    const versionOf = (path: string) => {
      const parsed = parseV2DataPath(path);
      return parsed?.kind === "version" ? parsed.version : undefined;
    };
    const repaired = new Map(
      plan.repairs.map((
        r,
      ) => [`data/${r.modelType}/${r.modelId}/${r.dataName}`, r]),
    );
    const kept = new Set(
      (plan.cachedOnly ?? []).map((v) =>
        `data/${v.modelType}/${v.modelId}/${v.dataName}/${v.version}`
      ),
    );
    assert(listed.length > 0);
    for (const m of listed) {
      const name = nameOf(m.path!);
      assert(name !== undefined, JSON.stringify(m));
      const version = versionOf(m.path!);
      if (m.repair === "v2_index_damage") {
        const repair = repaired.get(name);
        assert(
          repair !== undefined,
          `doctor plans nothing for ${JSON.stringify(m)}`,
        );
        if (version !== undefined) {
          assert(repair.removeVersions.includes(version), JSON.stringify(m));
        }
      } else {
        assertEquals(m.repair, "restore_from_cache");
        // doctor keeps the version, or leaves its whole name for the restore
        assert(
          version !== undefined && kept.has(`${name}/${version}`) ||
            [...kept].some((v) => v.startsWith(`${name}/`)) &&
              !repaired.has(name),
          `doctor does not wait on ${JSON.stringify(m)}`,
        );
      }
    }
    assertEquals(
      new Set(listed.map((m) => `${nameOf(m.path!)}:${m.repair}`)),
      new Set([
        `${heldLatest}:restore_from_cache`,
        `${heldBelow}:restore_from_cache`,
        `${lostEverywhere}:v2_index_damage`,
        `${markerLost}:restore_from_cache`,
      ]),
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});
