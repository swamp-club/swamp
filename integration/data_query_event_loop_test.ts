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
import { ensureDirSync } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import { waitFor } from "@swamp-club/swamp-testing";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { Data } from "../src/domain/data/data.ts";
import { ModelType } from "../src/domain/models/model_type.ts";

await initializeLogging({});

const NAMES = 60;

function writeVersion(dir: string, name: string, version: number): void {
  const nameDir = join(dir, ".swamp", "data", "test-model", "model-001", name);
  const versionDir = join(nameDir, String(version));
  ensureDirSync(versionDir);
  Deno.writeTextFileSync(join(versionDir, "raw"), "{}");
  Deno.writeTextFileSync(
    join(versionDir, "metadata.yaml"),
    stringifyYaml({
      name,
      id: crypto.randomUUID(),
      version,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "result", modelName: "ingest" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  Deno.writeTextFileSync(join(nameDir, "latest"), String(version));
}

function withRepo(walDrainBytes?: number): {
  dir: string;
  catalog: CatalogStore;
  dataRepo: FileSystemUnifiedDataRepository;
  service: DataQueryService;
} & Disposable {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-event-loop-" });
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"), {
    walDrainBytes,
  });
  const dataRepo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const service = new DataQueryService(catalog, dataRepo, { matchSliceMs: 0 });
  return {
    dir,
    catalog,
    dataRepo,
    service,
    [Symbol.dispose]() {
      catalog.close();
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

Deno.test("data query: a broad stale read beside a rebuild walk returns one version of every name, and a narrow read finishes first", async () => {
  using repo = withRepo();
  for (let n = 0; n < NAMES; n++) writeVersion(repo.dir, `d-${n}`, 1);
  assertEquals((await repo.service.query("true")).length, NAMES);

  // a pull lands a new version of every other name; the rebuild that indexes
  // it flips latest flags chunk by chunk while the broad read walks
  for (let n = 0; n < NAMES; n += 2) writeVersion(repo.dir, `d-${n}`, 2);
  repo.catalog.invalidate();
  const walk = repo.dataRepo.findAllGlobal.bind(repo.dataRepo);
  const gate = Promise.withResolvers<void>();
  repo.dataRepo.findAllGlobal = async (options) => {
    await gate.promise;
    return await walk(options);
  };

  const order: string[] = [];
  const select = 'name + "@" + string(version)';
  const broad = repo.service.query('name != ""', {
    select,
    allowStaleCatalog: true,
  }).then((results) => {
    order.push("broad");
    return results as string[];
  });
  // a history-mode name equality pushes down to SQL: one row to match
  const narrow = repo.service.query('name == "d-1" && version >= 1', {
    select,
    allowStaleCatalog: true,
  }).then((results) => {
    order.push("narrow");
    return results as string[];
  });
  gate.resolve();

  const [broadResults, narrowResults] = await Promise.all([broad, narrow]);
  assertEquals(order, ["narrow", "broad"]);
  assertEquals(narrowResults, ["d-1@1"]);
  const names = broadResults.map((entry) => entry.split("@")[0]);
  assertEquals(names.length, NAMES, broadResults.join(", "));
  assertEquals(new Set(names).size, NAMES, "no name read twice");

  await waitFor(() => repo.catalog.isPopulated(), "the rebuild completes");
  const rebuilt = await repo.service.query('name != ""', { select });
  assert((rebuilt as string[]).includes("d-0@2"));
  assertEquals(repo.catalog.snapshotConnections.open, 0);
});

const DRAIN = 64 * 1024;

Deno.test("data query: writes landing while a broad query holds its snapshot drain the WAL before the next broad query opens one", async () => {
  using repo = withRepo(DRAIN);
  for (let n = 0; n < NAMES; n++) writeVersion(repo.dir, `d-${n}`, 1);
  assertEquals((await repo.service.query("true")).length, NAMES);
  repo.catalog.checkpoint();
  const wal = join(repo.dir, ".swamp", "data", "_catalog.db-wal");
  const walSize = () => {
    try {
      return Deno.statSync(wal).size;
    } catch {
      return 0;
    }
  };

  const select = "name";
  let walWhenFirstDone = -1;
  const first = repo.service.query('name != ""', { select }).then(
    (results) => {
      walWhenFirstDone = walSize();
      return results as string[];
    },
  );
  // the writes a serve request makes while the broad query yields
  const second = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const type = ModelType.create("test/drain-writes");
    const body = new TextEncoder().encode(
      JSON.stringify({ pad: "x".repeat(4000) }),
    );
    let written = 0;
    while (written < 10 || walSize() <= DRAIN) {
      await repo.dataRepo.save(
        type,
        "writer",
        Data.create({
          name: `w-${written++}`,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource", modelName: "writer" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
        }),
        body,
      );
    }
    return {
      written,
      results: await repo.service.query('name != ""', { select }) as string[],
    };
  })();

  const [firstResults, { written, results }] = await Promise.all([
    first,
    second,
  ]);
  assertEquals(walWhenFirstDone, 0, "the first query's release truncated it");
  assertEquals(firstResults.length, NAMES);
  assertEquals(results.length, NAMES + written);
  assertEquals(repo.catalog.snapshotConnections.open, 0);
});
