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

import { assertEquals, assertRejects } from "@std/assert";
import { CompositeUnifiedDataRepository } from "./composite_data_repository.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { Data, RECORD_KIND_TAG } from "./data.ts";
import { DataKindConflictError } from "./data_kind.ts";
import { ModelType } from "../models/model_type.ts";
import type {
  RenameForward,
  UnifiedDataRepository,
  UnreadableModelRecord,
} from "./repositories.ts";
import { ResourceLoadGuard } from "./resource_load_guard.ts";
import { ResourceSizePolicy } from "./resource_size_policy.ts";
import {
  createResourceIterator,
  createResourcePathReader,
  createResourceReader,
} from "../models/data_writer.ts";

function createTestData(overrides: Partial<{
  name: string;
  lifetime: string;
  streaming: boolean;
  ownerRef: string;
}> = {}): Data {
  return Data.create({
    name: overrides.name ?? "test-data",
    contentType: "application/json",
    lifetime: overrides.lifetime ?? "ephemeral",
    garbageCollection: 5,
    streaming: overrides.streaming ?? false,
    tags: { type: "resource", specName: "test", modelName: "test-model" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: overrides.ownerRef ?? "test-ref",
    },
  });
}

const TEST_TYPE = ModelType.create("test/type");
const TEST_MODEL_ID = "test-model-id";
const TEST_CONTENT = new TextEncoder().encode('{"key": "value"}');

function createCompositeRepo(): {
  composite: CompositeUnifiedDataRepository;
  persistent: InMemoryUnifiedDataRepository;
  ephemeral: InMemoryUnifiedDataRepository;
} {
  const persistentCatalog = new CatalogStore(":memory:");
  const ephemeralCatalog = new CatalogStore(":memory:");
  const persistent = new InMemoryUnifiedDataRepository(persistentCatalog);
  const ephemeral = new InMemoryUnifiedDataRepository(ephemeralCatalog);
  const composite = new CompositeUnifiedDataRepository(persistent, ephemeral);
  return { composite, persistent, ephemeral };
}

Deno.test("CompositeUnifiedDataRepository: save routes ephemeral lifetime to ephemeral repo", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const data = createTestData({ lifetime: "ephemeral" });

  await composite.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const ephResult = await ephemeral.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  const persResult = await persistent.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(ephResult?.name, "test-data");
  assertEquals(persResult, null);
});

Deno.test("CompositeUnifiedDataRepository: save routes non-ephemeral lifetime to persistent repo", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const data = createTestData({ lifetime: "infinite" });

  await composite.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const persResult = await persistent.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  const ephResult = await ephemeral.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(persResult?.name, "test-data");
  assertEquals(ephResult, null);
});

Deno.test("CompositeUnifiedDataRepository: findByName returns ephemeral data when it exists", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const ephData = createTestData({ lifetime: "ephemeral", ownerRef: "eph" });
  const persData = createTestData({ lifetime: "infinite", ownerRef: "pers" });

  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, ephData, TEST_CONTENT);
  await persistent.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    persData,
    new TextEncoder().encode('{"key": "persistent"}'),
  );

  const found = await composite.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(found?.ownerDefinition.ownerRef, "eph");
});

Deno.test("CompositeUnifiedDataRepository: findByName falls back to persistent when ephemeral has no match", async () => {
  const { composite, persistent } = createCompositeRepo();
  const persData = createTestData({ lifetime: "infinite" });

  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persData, TEST_CONTENT);

  const found = await composite.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(found?.name, "test-data");
});

Deno.test("CompositeUnifiedDataRepository: findAllForModel merges results, ephemeral shadows persistent by name", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  const sharedEph = createTestData({
    name: "shared",
    lifetime: "ephemeral",
    ownerRef: "eph",
  });
  const sharedPers = createTestData({
    name: "shared",
    lifetime: "infinite",
    ownerRef: "pers",
  });
  const onlyPers = createTestData({
    name: "only-persistent",
    lifetime: "infinite",
  });
  const onlyEph = createTestData({
    name: "only-ephemeral",
    lifetime: "ephemeral",
  });

  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, sharedEph, TEST_CONTENT);
  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, onlyEph, TEST_CONTENT);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, sharedPers, TEST_CONTENT);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, onlyPers, TEST_CONTENT);

  const results = await composite.findAllForModel(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(results.length, 3);
  const names = results.map((d) => d.name).sort();
  assertEquals(names, ["only-ephemeral", "only-persistent", "shared"]);

  const shared = results.find((d) => d.name === "shared");
  assertEquals(shared?.ownerDefinition.ownerRef, "eph");
});

Deno.test("CompositeUnifiedDataRepository: iterateForModel yields what findAllForModel returns, ephemeral first", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  await ephemeral.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "shared", lifetime: "ephemeral", ownerRef: "eph" }),
    TEST_CONTENT,
  );
  await persistent.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "shared", lifetime: "infinite", ownerRef: "pers" }),
    TEST_CONTENT,
  );
  await persistent.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "only-persistent", lifetime: "infinite" }),
    TEST_CONTENT,
  );

  const iterated = await Array.fromAsync(
    composite.iterateForModel(TEST_TYPE, TEST_MODEL_ID),
  );
  const all = await composite.findAllForModel(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(
    iterated.map((d) => [d.name, d.ownerDefinition.ownerRef]),
    all.map((d) => [d.name, d.ownerDefinition.ownerRef]),
  );
  assertEquals(iterated[0].ownerDefinition.ownerRef, "eph");
});

Deno.test("CompositeUnifiedDataRepository: findAllGlobal merges results with deduplication", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  const ephData = createTestData({
    name: "global-data",
    lifetime: "ephemeral",
    ownerRef: "eph",
  });
  const persData = createTestData({
    name: "global-data",
    lifetime: "infinite",
    ownerRef: "pers",
  });
  const persOnly = createTestData({
    name: "pers-only",
    lifetime: "infinite",
  });

  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, ephData, TEST_CONTENT);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persData, TEST_CONTENT);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persOnly, TEST_CONTENT);

  const results = await composite.findAllGlobal();

  assertEquals(results.length, 2);
  const names = results.map((r) => r.data.name).sort();
  assertEquals(names, ["global-data", "pers-only"]);

  const globalData = results.find((r) => r.data.name === "global-data");
  assertEquals(globalData?.data.ownerDefinition.ownerRef, "eph");
});

Deno.test("CompositeUnifiedDataRepository: getContent returns ephemeral content when available", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  const ephContent = new TextEncoder().encode('{"from": "ephemeral"}');
  const persContent = new TextEncoder().encode('{"from": "persistent"}');

  const ephData = createTestData({ ownerRef: "eph" });
  const persData = createTestData({ ownerRef: "pers" });

  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, ephData, ephContent);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persData, persContent);

  const content = await composite.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(new TextDecoder().decode(content!), '{"from": "ephemeral"}');
});

Deno.test("CompositeUnifiedDataRepository: getContentSync returns ephemeral content with fallback", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  const ephContent = new TextEncoder().encode('{"from": "ephemeral"}');
  const persContent = new TextEncoder().encode('{"from": "persistent"}');

  const ephData = createTestData({ name: "both", ownerRef: "eph" });
  const persData = createTestData({ name: "both", ownerRef: "pers" });
  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, ephData, ephContent);
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persData, persContent);

  const content = composite.getContentSync(
    TEST_TYPE,
    TEST_MODEL_ID,
    "both",
  );
  assertEquals(new TextDecoder().decode(content!), '{"from": "ephemeral"}');

  const persOnly = createTestData({ name: "pers-only" });
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, persOnly, persContent);

  const fallbackContent = composite.getContentSync(
    TEST_TYPE,
    TEST_MODEL_ID,
    "pers-only",
  );
  assertEquals(
    new TextDecoder().decode(fallbackContent!),
    '{"from": "persistent"}',
  );
});

Deno.test("CompositeUnifiedDataRepository: delete deletes from ephemeral when data exists there", async () => {
  const { composite, ephemeral } = createCompositeRepo();

  const data = createTestData({ lifetime: "ephemeral" });
  await ephemeral.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await composite.delete(TEST_TYPE, TEST_MODEL_ID, "test-data");

  const found = await ephemeral.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(found, null);
});

Deno.test("CompositeUnifiedDataRepository: delete deletes from persistent when data only exists there", async () => {
  const { composite, persistent } = createCompositeRepo();

  const data = createTestData({ lifetime: "infinite" });
  await persistent.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await composite.delete(TEST_TYPE, TEST_MODEL_ID, "test-data");

  const found = await persistent.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(found, null);
});

Deno.test("CompositeUnifiedDataRepository: findAllGlobal reports rename markers from both repos", async () => {
  const { composite, persistent } = createCompositeRepo();
  await persistent.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "old", lifetime: "infinite" }),
    TEST_CONTENT,
  );
  await persistent.rename(TEST_TYPE, TEST_MODEL_ID, "old", "new");

  for (const sync of [false, true]) {
    const renames: RenameForward[] = [];
    if (sync) composite.findAllGlobalSync({ renames });
    else await composite.findAllGlobal({ renames });
    assertEquals(
      renames.map((r) => [r.dataName, r.renamedTo]),
      [["old", "new"]],
    );
  }
});

Deno.test("CompositeUnifiedDataRepository: findAllForType passes the unreadable collector to both repos", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  for (
    const [repo, modelId] of [[persistent, "p"], [ephemeral, "e"]] as const
  ) {
    repo.findAllForType = (type, options) => {
      options?.unreadable?.push({
        modelType: ModelType.create(String(type)),
        modelId,
        error: new Deno.errors.PermissionDenied(),
      });
      return Promise.resolve([]);
    };
  }

  const unreadable: UnreadableModelRecord[] = [];
  await composite.findAllForType(TEST_TYPE, { unreadable });
  assertEquals(unreadable.map((r) => r.modelId).sort(), ["e", "p"]);
});

async function compositeWithSameNameInBothStores() {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  await ephemeral.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData(),
    TEST_CONTENT,
  );
  for (let i = 0; i < 2; i++) {
    await persistent.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      createTestData({ lifetime: "infinite" }),
      TEST_CONTENT,
    );
  }
  const reached: string[] = [];
  for (
    const [name, repo] of [["ephemeral", ephemeral], [
      "persistent",
      persistent,
    ]] as const
  ) {
    const ensure = repo.ensureContentLocal.bind(repo);
    repo.ensureContentLocal = (...args) => {
      reached.push(name);
      return ensure(...args);
    };
    const accepted = repo.isContentAcceptedSync.bind(repo);
    repo.isContentAcceptedSync = (...args) => {
      reached.push(name);
      return accepted(...args);
    };
  }
  return { composite, reached };
}

Deno.test("CompositeUnifiedDataRepository.ensureContentLocal: reaches the store that holds the requested version", async () => {
  const { composite, reached } = await compositeWithSameNameInBothStores();
  await composite.ensureContentLocal(TEST_TYPE, TEST_MODEL_ID, "test-data");
  await composite.ensureContentLocal(TEST_TYPE, TEST_MODEL_ID, "test-data", 1);
  await composite.ensureContentLocal(TEST_TYPE, TEST_MODEL_ID, "test-data", 2);
  assertEquals(reached, ["ephemeral", "ephemeral", "persistent"]);
});

Deno.test("CompositeUnifiedDataRepository.isContentAcceptedSync: reaches the store that holds the requested version", async () => {
  const { composite, reached } = await compositeWithSameNameInBothStores();
  composite.isContentAcceptedSync(TEST_TYPE, TEST_MODEL_ID, "test-data", 1, 0);
  composite.isContentAcceptedSync(TEST_TYPE, TEST_MODEL_ID, "test-data", 2, 0);
  assertEquals(reached, ["ephemeral", "persistent"]);
});

class FailingSettleRepository extends InMemoryUnifiedDataRepository {
  override advanceLatestMarkers(): Promise<void> {
    return Promise.reject(new Error("advance failed"));
  }

  override rollbackVersions(): Promise<void> {
    return Promise.reject(new Error("rollback failed"));
  }
}

function createCompositeWithFailingPersistent(): {
  composite: CompositeUnifiedDataRepository;
  ephemeral: InMemoryUnifiedDataRepository;
} {
  const persistent = new FailingSettleRepository(new CatalogStore(":memory:"));
  const ephemeral = new InMemoryUnifiedDataRepository(
    new CatalogStore(":memory:"),
  );
  return {
    composite: new CompositeUnifiedDataRepository(persistent, ephemeral),
    ephemeral,
  };
}

Deno.test("CompositeUnifiedDataRepository.saveDeferred: a persistent write is latest only once advanced (swamp-club#3255)", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const data = createTestData({ lifetime: "infinite" });

  const receipt = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    TEST_CONTENT,
  );
  assertEquals(
    await composite.findByName(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    null,
  );

  await composite.advanceLatestMarkers([receipt]);

  const promoted = await persistent.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(promoted?.version, receipt.version);
  assertEquals(
    await ephemeral.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [],
  );
});

Deno.test("CompositeUnifiedDataRepository.rollbackVersions: removes an ephemeral deferred write from the ephemeral repo (swamp-club#3255)", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const data = createTestData({ lifetime: "ephemeral" });

  const receipt = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    TEST_CONTENT,
  );
  assertEquals(
    await ephemeral.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [receipt.version],
  );

  await composite.rollbackVersions([receipt]);

  assertEquals(
    await ephemeral.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [],
  );
  assertEquals(
    await persistent.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [],
  );
});

Deno.test("CompositeUnifiedDataRepository.advanceLatestMarkers: settles a mixed batch in each owning repo (swamp-club#3255)", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();

  const durable = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "durable", lifetime: "infinite" }),
    TEST_CONTENT,
  );
  const scratch = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    TEST_CONTENT,
  );

  await composite.advanceLatestMarkers([durable, scratch]);

  assertEquals(
    persistent.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "durable"),
    durable.version,
  );
  assertEquals(
    persistent.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    null,
  );
  assertEquals(
    ephemeral.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    scratch.version,
  );
  assertEquals(
    ephemeral.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "durable"),
    null,
  );
});

Deno.test("CompositeUnifiedDataRepository.advanceLatestMarkers: routes a streamed deferred write finalized through the composite (swamp-club#3255)", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const data = createTestData({ lifetime: "ephemeral", streaming: true });

  const allocated = await composite.allocateVersion(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    { deferred: true },
  );
  await Deno.writeFile(allocated.contentPath, TEST_CONTENT);
  const { receipt } = await composite.finalizeVersionDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    allocated.version,
    allocated.priorVersions,
  );
  await composite.advanceLatestMarkers([receipt]);

  assertEquals(
    ephemeral.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    allocated.version,
  );
  assertEquals(
    persistent.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    null,
  );
});

Deno.test("CompositeUnifiedDataRepository.rollbackVersions: releases a pending allocation in the repo that made it (swamp-club#3255)", async () => {
  const { composite } = createCompositeRepo();
  const data = createTestData({ lifetime: "ephemeral", streaming: true });

  const allocated = await composite.allocateVersion(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    { deferred: true },
  );
  await Deno.writeFile(allocated.contentPath, TEST_CONTENT);

  await composite.rollbackVersions([{
    type: TEST_TYPE,
    modelId: TEST_MODEL_ID,
    dataName: data.name,
    version: allocated.version,
  }]);

  await assertRejects(
    () => Deno.stat(allocated.contentPath),
    Deno.errors.NotFound,
  );
});

Deno.test("CompositeUnifiedDataRepository: settling no receipts does nothing (swamp-club#3255)", async () => {
  const { composite } = createCompositeWithFailingPersistent();

  await composite.advanceLatestMarkers([]);
  await composite.rollbackVersions([]);
});

Deno.test("CompositeUnifiedDataRepository.rollbackVersions: a failing repo does not strand the other's writes (swamp-club#3255)", async () => {
  const { composite, ephemeral } = createCompositeWithFailingPersistent();

  const durable = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "durable", lifetime: "infinite" }),
    TEST_CONTENT,
  );
  const scratch = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    TEST_CONTENT,
  );

  await assertRejects(
    () => composite.rollbackVersions([durable, scratch]),
    Error,
    "rollback failed",
  );

  assertEquals(
    await ephemeral.listVersions(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    [],
  );
});

Deno.test("CompositeUnifiedDataRepository.rollbackVersions: reaches the owning repo after a failed advance (swamp-club#3255)", async () => {
  const { composite, ephemeral } = createCompositeWithFailingPersistent();

  const durable = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "durable", lifetime: "infinite" }),
    TEST_CONTENT,
  );
  const scratch = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    TEST_CONTENT,
  );

  await assertRejects(
    () => composite.advanceLatestMarkers([durable, scratch]),
    Error,
    "advance failed",
  );
  // The persistent promotion failed first, so nothing ephemeral was promoted.
  assertEquals(
    ephemeral.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    null,
  );

  await assertRejects(() => composite.rollbackVersions([durable, scratch]));

  assertEquals(
    await ephemeral.listVersions(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    [],
  );
});

function kindData(
  kind: "file" | "resource",
  lifetime: "ephemeral" | "infinite",
): Data {
  return Data.create({
    name: "x",
    contentType: "application/json",
    lifetime,
    garbageCollection: 5,
    tags: {
      type: kind,
      specName: kind === "file" ? "blob" : "meta",
      [RECORD_KIND_TAG]: kind,
    },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
}

Deno.test("CompositeUnifiedDataRepository: a persistent write of another kind than the name's ephemeral versions is refused (swamp-club#4302)", async () => {
  const { composite, persistent } = createCompositeRepo();
  await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    kindData("file", "ephemeral"),
    TEST_CONTENT,
  );
  await assertRejects(
    () =>
      composite.save(
        TEST_TYPE,
        TEST_MODEL_ID,
        kindData("resource", "infinite"),
        TEST_CONTENT,
      ),
    DataKindConflictError,
  );
  await assertRejects(
    () =>
      composite.allocateVersion(
        TEST_TYPE,
        TEST_MODEL_ID,
        kindData("resource", "infinite"),
      ),
    DataKindConflictError,
  );
  assertEquals(
    await persistent.findByName(TEST_TYPE, TEST_MODEL_ID, "x"),
    null,
  );
});

Deno.test("CompositeUnifiedDataRepository: an ephemeral write of another kind than the name's persistent versions is refused (swamp-club#4302)", async () => {
  const { composite, ephemeral } = createCompositeRepo();
  await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    kindData("resource", "infinite"),
    TEST_CONTENT,
  );
  await assertRejects(
    () =>
      composite.saveDeferred(
        TEST_TYPE,
        TEST_MODEL_ID,
        kindData("file", "ephemeral"),
        TEST_CONTENT,
      ),
    DataKindConflictError,
  );
  assertEquals(await ephemeral.findByName(TEST_TYPE, TEST_MODEL_ID, "x"), null);
});

Deno.test("CompositeUnifiedDataRepository: a lifetime change that keeps the kind is allowed (swamp-club#4302)", async () => {
  const { composite } = createCompositeRepo();
  await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    kindData("resource", "infinite"),
    TEST_CONTENT,
  );
  const { version } = await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    kindData("resource", "ephemeral"),
    TEST_CONTENT,
  );
  assertEquals(version, 1);
});

Deno.test("CompositeUnifiedDataRepository: carries the persistent repository's load guard and size policy", async () => {
  const persistentCatalog = new CatalogStore(":memory:");
  const ephemeralCatalog = new CatalogStore(":memory:");
  try {
    const guard = new ResourceLoadGuard();
    const policy = ResourceSizePolicy.create({ warnBytes: 10 });
    const persistent = Object.assign(
      new InMemoryUnifiedDataRepository(persistentCatalog),
      {
        loadGuard: guard,
        resolveResourceSizePolicy: () => Promise.resolve(policy),
      },
    );
    const composite = new CompositeUnifiedDataRepository(
      persistent,
      new InMemoryUnifiedDataRepository(ephemeralCatalog),
    );
    assertEquals(composite.loadGuard, guard);
    assertEquals(await composite.resolveResourceSizePolicy(), policy);

    const bare = new CompositeUnifiedDataRepository(
      new InMemoryUnifiedDataRepository(persistentCatalog),
      new InMemoryUnifiedDataRepository(ephemeralCatalog),
    );
    assertEquals(bare.loadGuard, undefined);
    assertEquals(
      await bare.resolveResourceSizePolicy(),
      ResourceSizePolicy.DEFAULT,
    );
  } finally {
    persistentCatalog.close();
    ephemeralCatalog.close();
  }
});

function specData(
  specName: string,
  lifetime: "ephemeral" | "infinite",
  name = "x",
): Data {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime,
    garbageCollection: 5,
    tags: { type: "resource", specName, modelName: "test-model" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
}

Deno.test("CompositeUnifiedDataRepository.findSpecLatestForModelSync: a name the ephemeral store holds reads only its versions, so each reads its own content", async () => {
  const { composite } = createCompositeRepo();
  const write = (
    spec: string,
    lifetime: "ephemeral" | "infinite",
    name: string,
  ) =>
    composite.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      specData(spec, lifetime, name),
      new TextEncoder().encode(`${spec}-${lifetime}`),
    );
  await write("metrics", "infinite", "x");
  await write("server", "ephemeral", "x");
  await write("metrics", "infinite", "y");
  await write("server", "infinite", "y");

  const read = composite.findSpecLatestForModelSync(TEST_TYPE, TEST_MODEL_ID)
    .map((d) => [
      d.name,
      d.tags["specName"],
      d.version,
      new TextDecoder().decode(
        composite.getContentSync(TEST_TYPE, TEST_MODEL_ID, d.name, d.version)!,
      ),
    ])
    .sort((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`));
  assertEquals(read, [
    ["x", "server", 1, "server-ephemeral"],
    ["y", "metrics", 1, "metrics-infinite"],
    ["y", "server", 2, "server-infinite"],
  ]);
});

Deno.test("CompositeUnifiedDataRepository: a write of another spec reports the spec it replaces once, against the latest a read by name sees across both stores", async () => {
  const { composite, ephemeral } = createCompositeRepo();
  const first = await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    specData("metrics", "infinite"),
    TEST_CONTENT,
  );
  assertEquals(first.replacedSpec, undefined);

  const toEphemeral = await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    specData("server", "ephemeral"),
    TEST_CONTENT,
  );
  assertEquals(toEphemeral.replacedSpec, { specName: "metrics", version: 1 });

  // the persistent store's own latest is metrics; the name's is ephemeral server
  const receipt = await composite.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    specData("metrics", "infinite"),
    TEST_CONTENT,
  );
  assertEquals(receipt.replacedSpec, { specName: "server", version: 1 });

  try {
    const allocated = await composite.allocateVersion(
      TEST_TYPE,
      TEST_MODEL_ID,
      specData("server", "ephemeral"),
    );
    assertEquals(allocated.replacedSpec, undefined);
  } finally {
    // the allocation's temp file is removed only by dispose
    ephemeral.dispose();
  }
});

Deno.test("CompositeUnifiedDataRepository.findSpecLatestForModelSync: a persistent deletion marker does not stand beside the ephemeral store's version of the name", async () => {
  const { composite, persistent } = createCompositeRepo();
  await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    specData("metrics", "infinite"),
    TEST_CONTENT,
  );
  const metrics = (await persistent.findByName(TEST_TYPE, TEST_MODEL_ID, "x"))!;
  await persistent.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    metrics.withDeletionMarker({ version: 2 }),
    TEST_CONTENT,
  );
  await composite.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    specData("server", "ephemeral"),
    TEST_CONTENT,
  );

  assertEquals(
    composite.findSpecLatestForModelSync(TEST_TYPE, TEST_MODEL_ID).map((d) => [
      d.tags["specName"],
      d.lifetime,
    ]),
    [["server", "ephemeral"]],
  );
});

Deno.test("CompositeUnifiedDataRepository: saveNow reaches the persistent store's saveNow, and falls back to save where a store has none", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const durable: string[] = [];
  const persistentWithSaveNow = Object.assign(persistent, {
    saveNow: (
      type: ModelType,
      modelId: string,
      data: Data,
      content: Uint8Array,
    ) => {
      durable.push(data.name);
      return persistent.save(type, modelId, data, content);
    },
  });
  assertEquals(persistentWithSaveNow.saveNow !== undefined, true);

  await composite.saveNow(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "intent", lifetime: "infinite" }),
    TEST_CONTENT,
  );
  assertEquals(durable, ["intent"]);
  assertEquals(
    persistent.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "intent"),
    1,
  );

  await composite.saveNow(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    TEST_CONTENT,
  );
  assertEquals(durable, ["intent"]);
  assertEquals(
    ephemeral.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, "scratch"),
    1,
  );
});

Deno.test("CompositeUnifiedDataRepository.raiseVersionFloor: reaches the persistent store, never for a name the ephemeral store holds", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const raised: string[] = [];
  Object.assign(persistent, {
    raiseVersionFloor: (
      _type: ModelType,
      _modelId: string,
      name: string,
      version: number,
    ) => {
      raised.push(`${name}@${version}`);
      return Promise.resolve();
    },
  });
  const type = ModelType.create("test/composite");
  await ephemeral.save(
    type,
    "m1",
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    new TextEncoder().encode("{}"),
  );

  await composite.raiseVersionFloor(type, "m1", "kept", 4);
  await composite.raiseVersionFloor(type, "m1", "scratch", 2);

  assertEquals(raised, ["kept@4"]);
});

Deno.test("CompositeUnifiedDataRepository.olderSpecLatestVersions: the persistent store's nominations, never for a name the ephemeral store holds", async () => {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  Object.assign(persistent, {
    olderSpecLatestVersions: () =>
      Promise.resolve([
        { dataName: "kept", version: 1 },
        { dataName: "scratch", version: 1 },
      ]),
  });
  const type = ModelType.create("test/composite");
  await ephemeral.save(
    type,
    "m1",
    createTestData({ name: "scratch", lifetime: "ephemeral" }),
    new TextEncoder().encode("{}"),
  );

  assertEquals(await composite.olderSpecLatestVersions(type, "m1"), [
    { dataName: "kept", version: 1 },
  ]);
});

Deno.test("isStrayVersion: asks the persistent store, but never for a name the ephemeral one holds", async () => {
  const { composite, ephemeral, persistent } = createCompositeRepo();
  assertEquals(
    await composite.isStrayVersion(TEST_TYPE, "model-1", "held", 4),
    false,
  );
  const store: UnifiedDataRepository = persistent;
  store.isStrayVersion = (_type, _modelId, _name, version) =>
    Promise.resolve(version === 4);
  const modelId = "model-1";
  const isStray = (name: string, version: number) =>
    composite.isStrayVersion(TEST_TYPE, modelId, name, version);

  assertEquals(await isStray("held", 4), true);
  assertEquals(await isStray("held", 3), false);
  await ephemeral.save(
    TEST_TYPE,
    modelId,
    createTestData({ name: "held" }),
    new Uint8Array([1]),
  );
  assertEquals(await isStray("held", 4), false);
});

async function compositeWithVersionsInBothStores() {
  const { composite, persistent, ephemeral } = createCompositeRepo();
  const json = (from: string) =>
    new TextEncoder().encode(JSON.stringify({ from, list: [from] }));
  await ephemeral.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData(),
    json("ephemeral-1"),
  );
  for (const version of [1, 2]) {
    await persistent.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      createTestData({ lifetime: "infinite" }),
      json(`persistent-${version}`),
    );
  }
  return composite;
}

async function streamedText(
  stream: AsyncIterable<Uint8Array>,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return new TextDecoder().decode(
    new Uint8Array(chunks.flatMap((c) => [...c])),
  );
}

Deno.test("CompositeUnifiedDataRepository.stream: reaches the store that holds the requested version", async () => {
  const composite = await compositeWithVersionsInBothStores();
  const read = (version?: number) =>
    streamedText(
      composite.stream(TEST_TYPE, TEST_MODEL_ID, "test-data", version),
    );
  assertEquals(JSON.parse(await read()).from, "ephemeral-1");
  assertEquals(JSON.parse(await read(1)).from, "ephemeral-1");
  assertEquals(JSON.parse(await read(2)).from, "persistent-2");
});

Deno.test("CompositeUnifiedDataRepository: a pinned projected read and iteration find a version only the persistent store holds", async () => {
  const composite = await compositeWithVersionsInBothStores();
  const read = createResourceReader(composite, TEST_TYPE, TEST_MODEL_ID);
  assertEquals(await read("test-data", 2), {
    from: "persistent-2",
    list: ["persistent-2"],
  });
  const readPaths = createResourcePathReader(
    composite,
    TEST_TYPE,
    TEST_MODEL_ID,
  );
  assertEquals(await readPaths("test-data", ["from"], { version: 2 }), {
    from: "persistent-2",
  });
  const iterate = createResourceIterator(composite, TEST_TYPE, TEST_MODEL_ID);
  const items: unknown[] = [];
  for await (const item of iterate("test-data", "list", { version: 2 })) {
    items.push(item);
  }
  assertEquals(items, ["persistent-2"]);
});
