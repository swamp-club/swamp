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
import { DataAccessService } from "./data_access_service.ts";
import { Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";
import { Definition } from "../definitions/definition.ts";
import { computeDefinitionHash } from "../models/model_output.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import type { VaultService } from "../vaults/vault_service.ts";
import { join } from "@std/path";
import { DataQueryService } from "./data_query_service.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";

// Import models barrel to trigger self-registration
import "../models/models.ts";

const TEST_MODEL_ID = "550e8400-e29b-41d4-a716-446655440001";
const TEST_MODEL_TYPE = ModelType.create("test/source");
const TEST_MODEL_NAME = "anime-source";

async function createTestData(
  name: string,
  tags: Record<string, string> = { type: "resource" },
  ownerOverrides?: { workflowRunId?: string; workflowId?: string },
): Promise<Data> {
  const definitionHash = await computeDefinitionHash({
    type: "model-method",
    ref: "test:create",
  });
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags,
    ownerDefinition: {
      definitionHash,
      ownerType: "model-method",
      ownerRef: "test:create",
      ...ownerOverrides,
    },
  });
}

function createTestDefinition(
  id: string = TEST_MODEL_ID,
  name: string = TEST_MODEL_NAME,
): Definition {
  return Definition.create({
    id,
    name,
    version: 1,
    tags: {},
    globalArguments: {},
  });
}

function createMockDefinitionRepo(
  definitions: Array<{ definition: Definition; type: ModelType }> = [],
): DefinitionRepository {
  return {
    findByNameGlobal: (name: string) => {
      const found = definitions.find((d) => d.definition.name === name);
      return Promise.resolve(found ?? null);
    },
    findAll: (type: ModelType) => {
      return Promise.resolve(
        definitions
          .filter((d) => d.type.normalized === type.normalized)
          .map((d) => d.definition),
      );
    },
    findAllGlobal: () => Promise.resolve(definitions),
  } as unknown as DefinitionRepository;
}

function createMockDataRepo(
  modelData: Map<string, Data[]> = new Map(),
  contentMap: Map<string, Uint8Array> = new Map(),
  globalData: Array<
    { data: Data; modelType: ModelType; modelId: string }
  > = [],
): UnifiedDataRepository {
  return {
    findAllForModel: (_type: ModelType, modelId: string) => {
      return Promise.resolve(modelData.get(modelId) ?? []);
    },
    getContent: (
      _type: ModelType,
      modelId: string,
      dataName: string,
    ) => {
      // Key on (modelId, dataName) to catch bugs where wrong modelId is used
      return Promise.resolve(
        contentMap.get(`${modelId}:${dataName}`) ??
          contentMap.get(dataName) ??
          null,
      );
    },
    findAllGlobal: () => Promise.resolve(globalData),
  } as unknown as UnifiedDataRepository;
}

Deno.test("DataAccessService.readModelData: returns data records for existing model", async () => {
  const def = createTestDefinition();
  const data = await createTestData("episode-list", {
    type: "resource",
    specName: "episode",
  });
  const content = new TextEncoder().encode(
    JSON.stringify({ title: "Episode 1", number: 1 }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [data]]]),
    new Map([["episode-list", content]]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records.length, 1);
  assertEquals(records[0].name, "episode-list");
  assertEquals(records[0].attributes, { title: "Episode 1", number: 1 });
  assertEquals(records[0].tags["specName"], "episode");
});

Deno.test("DataAccessService.readModelData: filters by specName", async () => {
  const def = createTestDefinition();
  const episodeData = await createTestData("episode-list", {
    type: "resource",
    specName: "episode",
  });
  const metaData = await createTestData("meta-info", {
    type: "resource",
    specName: "metadata",
  });
  const episodeContent = new TextEncoder().encode(
    JSON.stringify({ title: "Episode 1" }),
  );
  const metaContent = new TextEncoder().encode(
    JSON.stringify({ source: "api" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [episodeData, metaData]]]),
    new Map([["episode-list", episodeContent], ["meta-info", metaContent]]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME, "episode");

  assertEquals(records.length, 1);
  assertEquals(records[0].name, "episode-list");
  assertEquals(records[0].attributes, { title: "Episode 1" });
});

Deno.test("DataAccessService.readModelData: returns empty array for non-existent model", async () => {
  const defRepo = createMockDefinitionRepo([]);
  const dataRepo = createMockDataRepo();

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData("nonexistent-model");

  assertEquals(records, []);
});

Deno.test("DataAccessService.readModelData: returns empty array when model has no data", async () => {
  const def = createTestDefinition();
  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(new Map([[TEST_MODEL_ID, []]]));

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records, []);
});

Deno.test("DataAccessService.readModelData: skips renamed data entries", async () => {
  const def = createTestDefinition();
  const originalData = await createTestData("old-name", {
    type: "resource",
    specName: "episode",
  });
  const renamedData = originalData.withRenameMarker({
    version: 2,
    renamedTo: "new-name",
  });
  const activeData = await createTestData("new-name", {
    type: "resource",
    specName: "episode",
  });
  const content = new TextEncoder().encode(JSON.stringify({ active: true }));

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [renamedData, activeData]]]),
    new Map([["new-name", content]]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records.length, 1);
  assertEquals(records[0].name, "new-name");
});

Deno.test("DataAccessService.readModelData: resolves vault references when vault service available", async () => {
  const def = createTestDefinition();
  const data = await createTestData("secrets-data", {
    type: "resource",
    specName: "config",
    "_swamp.sensitiveFields": JSON.stringify(["apiKey"]),
  });
  const content = new TextEncoder().encode(
    JSON.stringify({ apiKey: "${{ vault.get('default', 'api-key') }}" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [data]]]),
    new Map([["secrets-data", content]]),
  );

  const mockVault = {
    get: (_vaultName: string, _key: string) =>
      Promise.resolve("secret-value-123"),
  } as unknown as VaultService;

  const service = new DataAccessService(defRepo, dataRepo, mockVault);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records.length, 1);
  assertEquals(records[0].attributes["apiKey"], "secret-value-123");
});

Deno.test("DataAccessService.readModelData: handles non-JSON content gracefully", async () => {
  const def = createTestDefinition();
  const data = await createTestData("binary-data", {
    type: "file",
    specName: "log",
  });
  const definitionHash = await computeDefinitionHash({
    type: "model-method",
    ref: "test:create",
  });
  const fileData = Data.create({
    name: "log-file",
    contentType: "text/plain",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "file", specName: "log" },
    ownerDefinition: {
      definitionHash,
      ownerType: "model-method",
      ownerRef: "test:create",
    },
  });

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [fileData, data]]]),
    new Map([["log-file", new TextEncoder().encode("plain text log")]]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME, "log");

  const logRecord = records.find((r) => r.name === "log-file");
  assertEquals(logRecord?.attributes, {});
});

Deno.test("DataAccessService.readModelData: returns one latest record when workflow steps wrote the same name (swamp-club#2520)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-data-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const dataQueryService = new DataQueryService(catalog, dataRepo);
    for (const [stepName, state] of [["s1", "Ingesting"], ["s2", "Ingested"]]) {
      const data = Data.create({
        name: "item-b",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 5,
        tags: {
          type: "resource",
          specName: "item",
          modelName: TEST_MODEL_NAME,
        },
        ownerDefinition: {
          definitionHash: await computeDefinitionHash({
            type: "model-method",
            ref: "test:write",
          }),
          ownerType: "model-method",
          ownerRef: "test:write",
          stepName,
        },
      });
      await dataRepo.save(
        TEST_MODEL_TYPE,
        TEST_MODEL_ID,
        data,
        new TextEncoder().encode(JSON.stringify({ state })),
      );
    }

    const defRepo = createMockDefinitionRepo([
      { definition: createTestDefinition(), type: TEST_MODEL_TYPE },
    ]);
    const service = new DataAccessService(
      defRepo,
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const results = await service.readModelData(TEST_MODEL_NAME, "item");
    assertEquals(results.map((r) => [r.version, r.isLatest]), [[2, true]]);
    assertEquals(results[0].attributes, { state: "Ingested" });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("DataAccessService.resolveModel: returns model info for existing model", async () => {
  const def = createTestDefinition();
  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo();

  const service = new DataAccessService(defRepo, dataRepo);
  const result = await service.resolveModel(TEST_MODEL_NAME);

  assertEquals(result?.modelId, TEST_MODEL_ID);
  assertEquals(result?.modelName, TEST_MODEL_NAME);
  assertEquals(result?.modelType.normalized, TEST_MODEL_TYPE.normalized);
});

Deno.test("DataAccessService.resolveModel: returns null for non-existent model", async () => {
  const defRepo = createMockDefinitionRepo([]);
  const dataRepo = createMockDataRepo();

  const service = new DataAccessService(defRepo, dataRepo);
  const result = await service.resolveModel("nonexistent");

  assertEquals(result, null);
});

Deno.test("DataAccessService.readModelData: recovers orphan data via modelName tag", async () => {
  const currentId = "550e8400-e29b-41d4-a716-446655440011";
  const oldId = "550e8400-e29b-41d4-a716-446655440022";
  const def = createTestDefinition(currentId, TEST_MODEL_NAME);

  const orphanData = await createTestData("orphan-episode", {
    type: "resource",
    specName: "episode",
    modelName: TEST_MODEL_NAME,
  });
  const orphanContent = new TextEncoder().encode(
    JSON.stringify({ title: "Orphan Episode" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[currentId, []]]),
    // Content keyed on oldId — verifies DataAccessService uses the orphan's
    // modelId (not the current definition's ID) for content lookup
    new Map([[`${oldId}:orphan-episode`, orphanContent]]),
    [{ data: orphanData, modelType: TEST_MODEL_TYPE, modelId: oldId }],
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records.length, 1);
  assertEquals(records[0].name, "orphan-episode");
  assertEquals(records[0].attributes, { title: "Orphan Episode" });
});

const WORKFLOW_RUN_A = "a00a0a00-a00a-4a0a-a00a-a00a0a00a00a";
const WORKFLOW_RUN_B = "b00b0b00-b00b-4b0b-b00b-b00b0b00b00b";

Deno.test("DataAccessService.readModelData: scopes to workflowRunId when provided", async () => {
  const def = createTestDefinition();
  const runAData = await createTestData(
    "episode-run-a",
    { type: "resource", specName: "episode" },
    { workflowRunId: WORKFLOW_RUN_A },
  );
  const runBData = await createTestData(
    "episode-run-b",
    { type: "resource", specName: "episode" },
    { workflowRunId: WORKFLOW_RUN_B },
  );
  const contentA = new TextEncoder().encode(
    JSON.stringify({ title: "Run A Episode" }),
  );
  const contentB = new TextEncoder().encode(
    JSON.stringify({ title: "Run B Episode" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [runAData, runBData]]]),
    new Map([["episode-run-a", contentA], ["episode-run-b", contentB]]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(
    TEST_MODEL_NAME,
  );

  assertEquals(records.length, 2);
});

Deno.test("DataAccessService.readModelData: returns all data when workflowRunId is absent", async () => {
  const def = createTestDefinition();
  const runAData = await createTestData(
    "episode-run-a",
    { type: "resource", specName: "episode" },
    { workflowRunId: WORKFLOW_RUN_A },
  );
  const unscopedData = await createTestData(
    "episode-standalone",
    { type: "resource", specName: "episode" },
  );
  const contentA = new TextEncoder().encode(
    JSON.stringify({ title: "Run A" }),
  );
  const contentStandalone = new TextEncoder().encode(
    JSON.stringify({ title: "Standalone" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[TEST_MODEL_ID, [runAData, unscopedData]]]),
    new Map([
      ["episode-run-a", contentA],
      ["episode-standalone", contentStandalone],
    ]),
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(TEST_MODEL_NAME);

  assertEquals(records.length, 2);
});

Deno.test("DataAccessService.readModelData: filters orphan data by workflowRunId", async () => {
  const currentId = "550e8400-e29b-41d4-a716-446655440033";
  const oldId = "550e8400-e29b-41d4-a716-446655440044";
  const def = createTestDefinition(currentId, TEST_MODEL_NAME);

  const orphanRunA = await createTestData(
    "orphan-run-a",
    { type: "resource", specName: "episode", modelName: TEST_MODEL_NAME },
    { workflowRunId: WORKFLOW_RUN_A },
  );
  const orphanRunB = await createTestData(
    "orphan-run-b",
    { type: "resource", specName: "episode", modelName: TEST_MODEL_NAME },
    { workflowRunId: WORKFLOW_RUN_B },
  );
  const contentA = new TextEncoder().encode(
    JSON.stringify({ title: "Orphan A" }),
  );
  const contentB = new TextEncoder().encode(
    JSON.stringify({ title: "Orphan B" }),
  );

  const defRepo = createMockDefinitionRepo([
    { definition: def, type: TEST_MODEL_TYPE },
  ]);
  const dataRepo = createMockDataRepo(
    new Map([[currentId, []]]),
    new Map([
      [`${oldId}:orphan-run-a`, contentA],
      [`${oldId}:orphan-run-b`, contentB],
    ]),
    [
      { data: orphanRunA, modelType: TEST_MODEL_TYPE, modelId: oldId },
      { data: orphanRunB, modelType: TEST_MODEL_TYPE, modelId: oldId },
    ],
  );

  const service = new DataAccessService(defRepo, dataRepo);
  const records = await service.readModelData(
    TEST_MODEL_NAME,
  );

  assertEquals(records.length, 2);
});

const RENAME_OLD_NAME = "old-name";
const RENAME_NEW_NAME = "new-name";

async function withCatalogDataRepo(
  fn: (
    dataRepo: FileSystemUnifiedDataRepository,
    dataQueryService: DataQueryService,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-data-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const dataRepo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    await fn(dataRepo, new DataQueryService(catalog, dataRepo));
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function saveTagged(
  dataRepo: UnifiedDataRepository,
  modelId: string,
  name: string,
  specName: string,
  modelName: string,
  modelType: ModelType = TEST_MODEL_TYPE,
): Promise<void> {
  const data = await createTestData(name, {
    type: "resource",
    specName,
    modelName,
  });
  await dataRepo.save(
    modelType,
    modelId,
    data,
    new TextEncoder().encode(JSON.stringify({ name })),
  );
}

function countingDefinitionRepo(
  definitions: Array<{ definition: Definition; type: ModelType }>,
): { repo: DefinitionRepository; lookups: () => number } {
  let lookups = 0;
  const inner = createMockDefinitionRepo(definitions);
  return {
    repo: {
      ...inner,
      findByNameGlobal: (name: string) => {
        lookups++;
        return inner.findByNameGlobal(name);
      },
    } as DefinitionRepository,
    lookups: () => lookups,
  };
}

function renamedDefinitionRepo(): DefinitionRepository {
  return createMockDefinitionRepo([
    {
      definition: createTestDefinition(TEST_MODEL_ID, RENAME_NEW_NAME),
      type: TEST_MODEL_TYPE,
    },
  ]);
}

Deno.test("DataAccessService.readModelData: returns data written before the model instance was renamed (swamp-club#3011)", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_OLD_NAME,
    );
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-two",
      "foo",
      RENAME_NEW_NAME,
    );
    const service = new DataAccessService(
      renamedDefinitionRepo(),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME, "foo");
    assertEquals(records.map((r) => r.name).sort(), ["foo-one", "foo-two"]);
  });
});

Deno.test("DataAccessService.readModelData: a spec reads its newest version after another spec wrote the same data name", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(dataRepo, TEST_MODEL_ID, "x", "metrics", TEST_MODEL_NAME);
    await saveTagged(dataRepo, TEST_MODEL_ID, "x", "server", TEST_MODEL_NAME);
    const service = new DataAccessService(
      createMockDefinitionRepo([
        { definition: createTestDefinition(), type: TEST_MODEL_TYPE },
      ]),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const read = async (specName: string) =>
      (await service.readModelData(TEST_MODEL_NAME, specName)).map((r) => [
        r.name,
        r.version,
        r.specName,
      ]);
    assertEquals(await read("metrics"), [["x", 1, "metrics"]]);
    assertEquals(await read("server"), [["x", 2, "server"]]);
  });
});

Deno.test("DataAccessService.readModelData: returns each item once when the name tag and identity both match", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_NEW_NAME,
    );
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "bar-one",
      "bar",
      RENAME_NEW_NAME,
    );
    const service = new DataAccessService(
      renamedDefinitionRepo(),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME);
    assertEquals(records.map((r) => r.name).sort(), ["bar-one", "foo-one"]);
  });
});

Deno.test("DataAccessService.readModelData: identity read still filters by specName", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_OLD_NAME,
    );
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "bar-one",
      "bar",
      RENAME_OLD_NAME,
    );
    const service = new DataAccessService(
      renamedDefinitionRepo(),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME, "foo");
    assertEquals(records.map((r) => r.name), ["foo-one"]);
  });
});

Deno.test("DataAccessService.readModelData: keeps orphan data under an earlier id found by the name tag", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    const oldId = "550e8400-e29b-41d4-a716-446655440099";
    await saveTagged(dataRepo, oldId, "foo-orphan", "foo", RENAME_NEW_NAME);
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-two",
      "foo",
      RENAME_NEW_NAME,
    );
    const service = new DataAccessService(
      renamedDefinitionRepo(),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME, "foo");
    assertEquals(records.map((r) => r.name).sort(), ["foo-orphan", "foo-two"]);
  });
});

Deno.test("DataAccessService.readModelData: a name with no definition still returns its name-tagged data", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      "deleted-model",
    );
    const service = new DataAccessService(
      createMockDefinitionRepo([]),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData("deleted-model", "foo");
    assertEquals(records.map((r) => r.name), ["foo-one"]);
  });
});

Deno.test("DataAccessService.readModelData: excludes another model's data of the same type", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    const otherId = "550e8400-e29b-41d4-a716-446655440077";
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-mine",
      "foo",
      RENAME_OLD_NAME,
    );
    await saveTagged(dataRepo, otherId, "foo-other", "foo", "other-model");
    const service = new DataAccessService(
      createMockDefinitionRepo([
        {
          definition: createTestDefinition(TEST_MODEL_ID, RENAME_NEW_NAME),
          type: TEST_MODEL_TYPE,
        },
        {
          definition: createTestDefinition(otherId, "other-model"),
          type: TEST_MODEL_TYPE,
        },
      ]),
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME, "foo");
    assertEquals(records.map((r) => r.name), ["foo-mine"]);
  });
});

Deno.test("DataAccessService.readModelData: reading the caller's own name uses its identity without a definition lookup", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_OLD_NAME,
    );
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-two",
      "foo",
      RENAME_NEW_NAME,
    );
    const { repo, lookups } = countingDefinitionRepo([]);
    const service = new DataAccessService(
      repo,
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(RENAME_NEW_NAME, "foo", {
      modelType: TEST_MODEL_TYPE,
      modelId: TEST_MODEL_ID,
      modelName: RENAME_NEW_NAME,
    });
    assertEquals(records.map((r) => r.name).sort(), ["foo-one", "foo-two"]);
    assertEquals(lookups(), 0);
  });
});

Deno.test("DataAccessService.readModelData: a namespace-qualified name reads by name tag only", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_OLD_NAME,
    );
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-two",
      "foo",
      RENAME_NEW_NAME,
    );
    const { repo, lookups } = countingDefinitionRepo([
      {
        definition: createTestDefinition(TEST_MODEL_ID, RENAME_NEW_NAME),
        type: TEST_MODEL_TYPE,
      },
    ]);
    const service = new DataAccessService(
      repo,
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    const records = await service.readModelData(`*:${RENAME_NEW_NAME}`, "foo");
    assertEquals(records.map((r) => r.name), ["foo-two"]);
    assertEquals(lookups(), 0);
  });
});

Deno.test("DataAccessService.readModelData: looks a name up once per service, including a miss", async () => {
  await withCatalogDataRepo(async (dataRepo, dataQueryService) => {
    await saveTagged(
      dataRepo,
      TEST_MODEL_ID,
      "foo-one",
      "foo",
      RENAME_OLD_NAME,
    );
    const { repo, lookups } = countingDefinitionRepo([
      {
        definition: createTestDefinition(TEST_MODEL_ID, RENAME_NEW_NAME),
        type: TEST_MODEL_TYPE,
      },
    ]);
    const service = new DataAccessService(
      repo,
      dataRepo,
      undefined,
      undefined,
      dataQueryService,
    );

    for (let i = 0; i < 3; i++) {
      const found = await service.readModelData(RENAME_NEW_NAME, "foo");
      assertEquals(found.map((r) => r.name), ["foo-one"]);
      assertEquals(await service.readModelData("no-such-model", "foo"), []);
    }
    assertEquals(lookups(), 2);
  });
});
