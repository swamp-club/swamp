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
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { UserError } from "../errors.ts";
import { createQuerySort } from "./query_sort.ts";
import { CompositeDataQueryService } from "./composite_data_query_service.ts";
import { DataQueryService, type QueryView } from "./data_query_service.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";
import type { DataRecord } from "./data_record.ts";
import { createNamespace, type Namespace } from "./namespace.ts";

function createTestData(overrides: Partial<{
  name: string;
  lifetime: string;
  ownerRef: string;
}> = {}): Data {
  return Data.create({
    name: overrides.name ?? "test-data",
    contentType: "application/json",
    lifetime: overrides.lifetime ?? "ephemeral",
    garbageCollection: 5,
    streaming: false,
    tags: { type: "resource", specName: "test", modelName: "test-model" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: overrides.ownerRef ?? "test-ref",
    },
  });
}

const TEST_TYPE = ModelType.create("test/type");
const TEST_MODEL_ID = "test-model-id";

function createCompositeQueryService(namespace?: Namespace): {
  composite: CompositeDataQueryService;
  persistentRepo: InMemoryUnifiedDataRepository;
  ephemeralRepo: InMemoryUnifiedDataRepository;
} {
  const persistentCatalog = new CatalogStore(":memory:");
  const ephemeralCatalog = new CatalogStore(":memory:");
  const persistentRepo = new InMemoryUnifiedDataRepository(
    persistentCatalog,
    namespace,
  );
  const ephemeralRepo = new InMemoryUnifiedDataRepository(
    ephemeralCatalog,
    namespace,
  );
  const ephemeralQueryService = new DataQueryService(
    ephemeralCatalog,
    ephemeralRepo,
  );
  const composite = new CompositeDataQueryService(
    persistentCatalog,
    persistentRepo,
    ephemeralQueryService,
  );
  return { composite, persistentRepo, ephemeralRepo };
}

Deno.test("CompositeDataQueryService: query returns results from both stores merged", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();

  const ephData = createTestData({ name: "eph-data", ownerRef: "eph" });
  const persData = createTestData({ name: "pers-data", ownerRef: "pers" });

  await ephemeralRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    ephData,
    new TextEncoder().encode('{"source": "ephemeral"}'),
  );
  await persistentRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    persData,
    new TextEncoder().encode('{"source": "persistent"}'),
  );

  const results = (await composite.query("true")) as DataRecord[];

  assertEquals(results.length, 2);
  const names = results.map((r) => r.name).sort();
  assertEquals(names, ["eph-data", "pers-data"]);
});

Deno.test("CompositeDataQueryService: query deduplicates when same record exists in both stores", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();

  const ephData = createTestData({ name: "shared", ownerRef: "eph" });
  const persData = createTestData({ name: "shared", ownerRef: "pers" });

  await ephemeralRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    ephData,
    new TextEncoder().encode('{"source": "ephemeral"}'),
  );
  await persistentRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    persData,
    new TextEncoder().encode('{"source": "persistent"}'),
  );

  const results = (await composite.query("true")) as DataRecord[];

  assertEquals(results.length, 1);
  assertEquals(results[0].name, "shared");
  assertEquals(results[0].ownerRef, "eph");
});

Deno.test("CompositeDataQueryService: querySync returns merged and deduplicated results", () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();

  const ephData = createTestData({ name: "shared", ownerRef: "eph" });
  const persData = createTestData({ name: "shared", ownerRef: "pers" });
  const persOnly = createTestData({ name: "pers-only", ownerRef: "pers" });

  const setup = Promise.all([
    ephemeralRepo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      ephData,
      new TextEncoder().encode('{"source": "ephemeral"}'),
    ),
    persistentRepo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      persData,
      new TextEncoder().encode('{"source": "persistent"}'),
    ),
    persistentRepo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      persOnly,
      new TextEncoder().encode('{"source": "persistent-only"}'),
    ),
  ]);

  return setup.then(() => {
    const results = composite.querySync("true") as DataRecord[];

    assertEquals(results.length, 2);
    const names = results.map((r) => r.name).sort();
    assertEquals(names, ["pers-only", "shared"]);

    const shared = results.find((r) => r.name === "shared");
    assertEquals(shared?.ownerRef, "eph");
  });
});

Deno.test("CompositeDataQueryService: query with select concatenates without deduplication", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();

  // Same name in both stores. When using `select`, the results are opaque
  // projected values (not DataRecords), so deduplication by composite key
  // is not possible — both projected values are returned as-is.
  const ephData = createTestData({ name: "shared", ownerRef: "eph" });
  const persData = createTestData({ name: "shared", ownerRef: "pers" });

  await ephemeralRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    ephData,
    new TextEncoder().encode('{"source": "ephemeral"}'),
  );
  await persistentRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    persData,
    new TextEncoder().encode('{"source": "persistent"}'),
  );

  const results = await composite.query("true", { select: "name" });

  assertEquals(results.length, 2);
  assertEquals(results[0], "shared");
  assertEquals(results[1], "shared");
});

async function saveTo(
  repo: InMemoryUnifiedDataRepository,
  source: string,
): Promise<void> {
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "shared", ownerRef: source }),
    new TextEncoder().encode(JSON.stringify({ source })),
  );
}

Deno.test("CompositeDataQueryService: getLatestRecord finds ephemeral-only data", async () => {
  const { composite, ephemeralRepo } = createCompositeQueryService();
  await saveTo(ephemeralRepo, "eph");

  const record = await composite.getLatestRecord("test-model", "shared");

  assertExists(record);
  assertEquals(record.attributes.source, "eph");
});

Deno.test("CompositeDataQueryService: getLatestRecord falls back to persistent data", async () => {
  const { composite, persistentRepo } = createCompositeQueryService();
  await saveTo(persistentRepo, "pers");

  const record = await composite.getLatestRecord("test-model", "shared");

  assertExists(record);
  assertEquals(record.attributes.source, "pers");
});

Deno.test("CompositeDataQueryService: getLatestRecord prefers ephemeral over persistent", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();
  await saveTo(persistentRepo, "pers");
  await saveTo(ephemeralRepo, "eph");

  const record = await composite.getLatestRecord("test-model", "shared");

  assertExists(record);
  assertEquals(record.attributes.source, "eph");
});

Deno.test("CompositeDataQueryService: getLatestRecord returns null when neither store has the data", async () => {
  const { composite } = createCompositeQueryService();

  assertEquals(await composite.getLatestRecord("test-model", "missing"), null);
});

Deno.test("CompositeDataQueryService: getLatestRecord finds ephemeral data in a named namespace", async () => {
  const namespace = createNamespace("team-a");
  const { composite, ephemeralRepo } = createCompositeQueryService(namespace);
  await saveTo(ephemeralRepo, "eph");

  const record = await composite.getLatestRecord(
    "test-model",
    "shared",
    namespace,
  );

  assertExists(record);
  assertEquals(record.attributes.source, "eph");
});

Deno.test("CompositeDataQueryService: latestDataNamesForSpec lists ephemeral names first without duplicates", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();
  const save = (repo: InMemoryUnifiedDataRepository, name: string) =>
    repo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      createTestData({ name }),
      new TextEncoder().encode("{}"),
    );
  await save(persistentRepo, "old-run");
  await save(persistentRepo, "shared");
  await save(ephemeralRepo, "shared");
  await save(ephemeralRepo, "new-run");

  const names = composite.latestDataNamesForSpec("test-model", "test");

  assertEquals(names.slice(0, 2).sort(), ["new-run", "shared"]);
  assertEquals(names.slice(2), ["old-run"]);
});

Deno.test("CompositeDataQueryService: query and querySync forward the view to both services, which view their own rows for the predicate and the projection", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();
  await ephemeralRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "eph-data", ownerRef: "eph" }),
    new TextEncoder().encode('{"source": "ephemeral"}'),
  );
  await persistentRepo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "pers-data", ownerRef: "pers" }),
    new TextEncoder().encode('{"source": "persistent"}'),
  );
  const seen = { environments: 0, viewed: [] as string[] };
  const view: QueryView = {
    environment(base) {
      seen.environments++;
      return base.clone();
    },
    record(record) {
      seen.viewed.push(record.name);
      return { ...record, attributes: { ...record.attributes, viewed: true } };
    },
    predicate: (_expression, program, ctx) => program(ctx),
    projection: (_expression, program, ctx) => ({ projected: program(ctx) }),
  };
  const matched = await composite.query("attributes.viewed == true", {
    view,
  }) as DataRecord[];
  assertEquals(matched.map((r) => r.name).sort(), ["eph-data", "pers-data"]);
  assertEquals(matched.every((r) => r.attributes.viewed === undefined), true);
  assertEquals(seen.environments, 2);
  assertEquals(seen.viewed.sort(), ["eph-data", "pers-data"]);

  assertEquals(
    composite.querySync('name != ""', { view, select: "attributes.source" }),
    [{ projected: "ephemeral" }, { projected: "persistent" }],
  );
  assertEquals(seen.environments, 4);
});

Deno.test("CompositeDataQueryService: refuses a sorted or cursor-paged query (swamp-club#4177)", async () => {
  const { composite } = createCompositeQueryService();
  const sort = createQuerySort("createdAt", "desc");
  await assertRejects(
    () => composite.query("true", { sort }),
    UserError,
    "not supported during a workflow run",
  );
  await assertRejects(
    () => composite.queryPage("true", { sort }),
    UserError,
    "not supported during a workflow run",
  );
  assertThrows(
    () => composite.querySync("true", { sort }),
    UserError,
    "not supported during a workflow run",
  );
});

async function saveSpec(
  repo: InMemoryUnifiedDataRepository,
  modelName: string,
  specName: string,
): Promise<void> {
  await repo.save(
    TEST_TYPE,
    `${modelName}-id`,
    Data.create({
      name: "run-1",
      contentType: "application/json",
      lifetime: "ephemeral",
      garbageCollection: 5,
      streaming: false,
      tags: { type: "resource", specName, modelName },
      ownerDefinition: { ownerType: "model-method", ownerRef: modelName },
    }),
    new TextEncoder().encode("{}"),
  );
}

Deno.test("CompositeDataQueryService: queryPage reports a spec collision split across the two stores", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();
  await saveSpec(ephemeralRepo, "workers-a", "run");
  await saveSpec(persistentRepo, "workers-b", "host");

  const page = await composite.queryPage('name == "run-1"');

  assertEquals(page.results.length, 2);
  assertEquals(page.specCollisions, [{
    name: "run-1",
    specs: [
      { specName: "host", modelNames: ["workers-b"] },
      { specName: "run", modelNames: ["workers-a"] },
    ],
  }]);
  const listing = await composite.queryPage(`modelType == "test/type"`);
  assertEquals(listing.specCollisions, undefined);
});

Deno.test("CompositeDataQueryService: a select queryPage keeps each store's own collisions", async () => {
  const { composite, persistentRepo, ephemeralRepo } =
    createCompositeQueryService();
  await saveSpec(ephemeralRepo, "workers-a", "run");
  await saveSpec(persistentRepo, "workers-b", "host");
  await saveSpec(persistentRepo, "workers-c", "log");

  const page = await composite.queryPage('name == "run-1"', {
    select: "specName",
  });

  assertEquals(page.results.length, 3);
  assertEquals(page.specCollisions, [{
    name: "run-1",
    specs: [
      { specName: "host", modelNames: ["workers-b"] },
      { specName: "log", modelNames: ["workers-c"] },
    ],
  }]);
});
