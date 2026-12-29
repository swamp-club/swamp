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
import { join } from "@std/path";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import type { DataRecord } from "../src/domain/data/data_record.ts";
import { Data } from "../src/domain/data/data.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { refreshCatalogAfterLockPull } from "../src/serve/deps.ts";

/**
 * serve's catalog over a repository, and a second repository over the same
 * files with its own catalog, whose writes reach the disk as a lock pull's do
 */
function setup(): Disposable & {
  catalog: CatalogStore;
  query: DataQueryService;
  serveRepo: FileSystemUnifiedDataRepository;
  save: (repo: FileSystemUnifiedDataRepository, name: string) => Promise<void>;
  puller: FileSystemUnifiedDataRepository;
  type: ModelType;
  modelId: string;
  work: { globalWalks: number; versionReads: number };
} {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-scoped-refresh-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  const serveRepo = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    catalog,
  );
  const pullerCatalog = new CatalogStore(join(dir, "puller.db"));
  const puller = new FileSystemUnifiedDataRepository(
    dir,
    undefined,
    pullerCatalog,
  );
  const type = ModelType.create("test/scoped");
  const modelId = crypto.randomUUID();
  const work = { globalWalks: 0, versionReads: 0 };
  const walk = serveRepo.findAllGlobal.bind(serveRepo);
  const read = serveRepo.findByName.bind(serveRepo);
  serveRepo.findAllGlobal = (...args) => {
    work.globalWalks++;
    return walk(...args);
  };
  serveRepo.findByName = (...args) => {
    work.versionReads++;
    return read(...args);
  };
  return {
    catalog,
    query: new DataQueryService(catalog, serveRepo),
    serveRepo,
    puller,
    type,
    modelId,
    work,
    save: (repo, name) =>
      repo.save(
        type,
        modelId,
        Data.create({
          name,
          contentType: "text/plain",
          lifetime: "infinite",
          garbageCollection: 50,
          tags: { type: "resource", modelName: "scoped" },
          ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
        }),
        new TextEncoder().encode(name),
      ).then(() => {}),
    [Symbol.dispose]() {
      catalog.close();
      pullerCatalog.close();
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

const versionOf = async (query: DataQueryService, name: string) =>
  ((await query.query(
    `modelName == "scoped" && name == ${JSON.stringify(name)}`,
  )) as DataRecord[]).map((r) => r.version);

Deno.test("catalog after a scoped lock pull: the next worker query reads the pulled version without a rebuild", async () => {
  using t = setup();
  for (let n = 0; n < 20; n++) {
    for (let v = 0; v < 3; v++) await t.save(t.serveRepo, `record-${n}`);
  }
  assertEquals(await versionOf(t.query, "record-0"), [3]);
  const before = { ...t.work };

  await t.save(t.puller, "record-0");
  await refreshCatalogAfterLockPull(
    { syncedModels: [{ modelType: t.type.normalized, modelId: t.modelId }] },
    t.query,
    t.catalog,
  );

  assertEquals(await versionOf(t.query, "record-0"), [4]);
  assertEquals(t.work.globalWalks - before.globalWalks, 0);
});

Deno.test("catalog after an unscoped lock pull: the next query rebuilds it whole", async () => {
  using t = setup();
  await t.save(t.serveRepo, "record-0");
  assertEquals(await versionOf(t.query, "record-0"), [1]);
  const walks = t.work.globalWalks;

  await t.save(t.puller, "record-0");
  await refreshCatalogAfterLockPull(
    { syncedModels: undefined },
    t.query,
    t.catalog,
  );

  assertEquals(await versionOf(t.query, "record-0"), [2]);
  assertEquals(t.work.globalWalks - walks, 1);
});

Deno.test("catalog after a scoped lock pull: a rebuild that walked the disk before the pull does not mark the catalog fresh", async () => {
  using t = setup();
  await t.save(t.serveRepo, "record-0");
  t.catalog.invalidate();

  // hold the rebuild after its walk, so the pull lands between the walk and
  // the rebuild marking the catalog populated
  let walked!: () => void;
  const walkDone = new Promise<void>((resolve) => walked = resolve);
  let release!: () => void;
  const released = new Promise<void>((resolve) => release = resolve);
  const walk = t.serveRepo.findAllGlobal;
  t.serveRepo.findAllGlobal = async (...args) => {
    const found = await walk(...args);
    walked();
    await released;
    return found;
  };
  const rebuilding = versionOf(t.query, "record-0");
  await walkDone;

  await t.save(t.puller, "record-0");
  await refreshCatalogAfterLockPull(
    { syncedModels: [{ modelType: t.type.normalized, modelId: t.modelId }] },
    t.query,
    t.catalog,
  );
  release();
  assertEquals(await rebuilding, [1]);
  t.serveRepo.findAllGlobal = walk;

  assertEquals(await versionOf(t.query, "record-0"), [2]);
});
