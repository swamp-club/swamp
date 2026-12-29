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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { InMemoryUnifiedDataRepository } from "./in_memory_data_repository.ts";
import { CatalogStore } from "./catalog_store.ts";
import { Data, RECORD_KIND_TAG, RESTATES_TAG } from "../../domain/data/data.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { DataKindConflictError } from "../../domain/data/data_kind.ts";
import type { RenameForward } from "../../domain/data/repositories.ts";
import {
  EphemeralBudgetExceededError,
  OwnershipValidationError,
} from "../../domain/data/repositories.ts";

function createTestData(overrides: Partial<{
  name: string;
  lifetime: string;
  streaming: boolean;
  garbageCollection: number;
  ownerRef: string;
}> = {}): Data {
  return Data.create({
    name: overrides.name ?? "test-data",
    contentType: "application/json",
    lifetime: overrides.lifetime ?? "ephemeral",
    garbageCollection: overrides.garbageCollection ?? 5,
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

function createRepo(maxBytes?: number): {
  repo: InMemoryUnifiedDataRepository;
  catalog: CatalogStore;
} {
  const catalog = new CatalogStore(":memory:");
  const repo = new InMemoryUnifiedDataRepository(
    catalog,
    undefined,
    maxBytes,
  );
  return { repo, catalog };
}

Deno.test("save: stores data and returns version", async () => {
  const { repo } = createRepo();
  const data = createTestData();

  const result = await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  assertEquals(result.version, 1);
});

Deno.test("save: increments version on subsequent saves", async () => {
  const { repo } = createRepo();
  const data = createTestData();

  const r1 = await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  const r2 = await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  assertEquals(r1.version, 1);
  assertEquals(r2.version, 2);
});

Deno.test("save: rejects reserved data names", async () => {
  const { repo } = createRepo();
  const data = createTestData({ name: "latest" });

  await assertRejects(
    () => repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT),
    Error,
    "reserved for internal use",
  );
});

Deno.test("save: validates ownership", async () => {
  const { repo } = createRepo();
  const data1 = createTestData({ ownerRef: "owner-1" });
  const data2 = createTestData({ ownerRef: "owner-2" });

  await repo.save(TEST_TYPE, TEST_MODEL_ID, data1, TEST_CONTENT);

  await assertRejects(
    () => repo.save(TEST_TYPE, TEST_MODEL_ID, data2, TEST_CONTENT),
    OwnershipValidationError,
  );
});

Deno.test("findByName: retrieves saved data", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const found = await repo.findByName(TEST_TYPE, TEST_MODEL_ID, "test-data");

  assertEquals(found?.name, "test-data");
  assertEquals(found?.version, 1);
});

Deno.test("findByName: returns null for missing data", async () => {
  const { repo } = createRepo();

  const found = await repo.findByName(TEST_TYPE, TEST_MODEL_ID, "missing");

  assertEquals(found, null);
});

Deno.test("findByName: retrieves specific version", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    new TextEncoder().encode("v2"),
  );

  const found = await repo.findByName(TEST_TYPE, TEST_MODEL_ID, "test-data", 1);

  assertEquals(found?.version, 1);
});

Deno.test("getContent: retrieves saved content", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const content = await repo.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );

  assertEquals(content, TEST_CONTENT);
});

Deno.test("getContent: returns null for missing data", async () => {
  const { repo } = createRepo();

  const content = await repo.getContent(TEST_TYPE, TEST_MODEL_ID, "missing");

  assertEquals(content, null);
});

Deno.test("listVersions: returns sorted versions", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const versions = await repo.listVersions(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );

  assertEquals(versions, [1, 2, 3]);
});

Deno.test("delete: removes all versions", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await repo.delete(TEST_TYPE, TEST_MODEL_ID, "test-data");

  const found = await repo.findByName(TEST_TYPE, TEST_MODEL_ID, "test-data");
  assertEquals(found, null);
  const versions = await repo.listVersions(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(versions, []);
});

Deno.test("delete: removes specific version", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await repo.delete(TEST_TYPE, TEST_MODEL_ID, "test-data", 1);

  const versions = await repo.listVersions(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(versions, [2]);
});

Deno.test("append: appends to streaming data", async () => {
  const { repo } = createRepo();
  const data = createTestData({ streaming: true });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const appendContent = new TextEncoder().encode("\nmore data");
  await repo.append(TEST_TYPE, TEST_MODEL_ID, "test-data", appendContent);

  const content = await repo.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(content?.length, TEST_CONTENT.length + appendContent.length);
});

Deno.test("append: rejects non-streaming data", async () => {
  const { repo } = createRepo();
  const data = createTestData({ streaming: false });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await assertRejects(
    () =>
      repo.append(
        TEST_TYPE,
        TEST_MODEL_ID,
        "test-data",
        new TextEncoder().encode("more"),
      ),
    Error,
    "not configured for streaming",
  );
});

Deno.test("allocateVersion: creates temp file and finalizeVersion reads it into memory", async () => {
  const { repo } = createRepo();
  const data = createTestData();

  const alloc = await repo.allocateVersion(TEST_TYPE, TEST_MODEL_ID, data);
  assertEquals(typeof alloc.version, "number");
  assertEquals(typeof alloc.contentPath, "string");

  await Deno.writeFile(alloc.contentPath, TEST_CONTENT);

  const result = await repo.finalizeVersion(
    TEST_TYPE,
    TEST_MODEL_ID,
    data,
    alloc.version,
  );

  assertEquals(result.size, TEST_CONTENT.length);
  assertEquals(typeof result.checksum, "string");

  const content = await repo.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(content, TEST_CONTENT);

  await assertRejects(
    () => Deno.stat(alloc.contentPath),
    Deno.errors.NotFound,
  );
});

Deno.test("findAllForModel: returns latest versions", async () => {
  const { repo } = createRepo();
  const data1 = createTestData({ name: "data-1" });
  const data2 = createTestData({ name: "data-2" });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data1, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data2, TEST_CONTENT);

  const results = await repo.findAllForModel(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(results.length, 2);
  const names = results.map((d) => d.name).sort();
  assertEquals(names, ["data-1", "data-2"]);
});

Deno.test("iterateForModel: yields what findAllForModel returns", async () => {
  const { repo } = createRepo();
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "data-1" }),
    TEST_CONTENT,
  );
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "data-2" }),
    TEST_CONTENT,
  );

  const iterated = await Array.fromAsync(
    repo.iterateForModel(TEST_TYPE, TEST_MODEL_ID),
  );
  const all = await repo.findAllForModel(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(iterated.map((d) => d.name), all.map((d) => d.name));
});

Deno.test("findAllGlobal: returns all data across models", async () => {
  const { repo } = createRepo();
  const data1 = createTestData({ name: "data-1" });
  const data2 = createTestData({ name: "data-2" });
  await repo.save(TEST_TYPE, "model-a", data1, TEST_CONTENT);
  await repo.save(TEST_TYPE, "model-b", data2, TEST_CONTENT);

  const results = await repo.findAllGlobal();

  assertEquals(results.length, 2);
});

Deno.test("rename: creates new entry and tombstones old", async () => {
  const { repo } = createRepo();
  const data = createTestData({ name: "old-name" });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const result = await repo.rename(
    TEST_TYPE,
    TEST_MODEL_ID,
    "old-name",
    "new-name",
  );

  assertEquals(result.oldName, "old-name");
  assertEquals(result.newName, "new-name");

  const newData = await repo.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "new-name",
  );
  assertEquals(newData?.name, "new-name");

  const content = await repo.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "new-name",
  );
  assertEquals(content, TEST_CONTENT);
});

Deno.test("rename: a name already renamed is refused naming its current name, and nothing changes (swamp-club#6508)", async () => {
  const { repo } = createRepo();
  const rename = async (from: string, to: string) =>
    await repo.rename(TEST_TYPE, TEST_MODEL_ID, from, to);
  const versionsOf = async (name: string) =>
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, name);
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "old" }),
    TEST_CONTENT,
  );
  await rename("old", "mid");
  await rename("mid", "now");
  const before = [await versionsOf("old"), await versionsOf("mid")];
  for (const name of ["old", "mid"]) {
    await assertRejects(
      () => rename(name, "other"),
      Error,
      `Data "${name}" is already renamed to "now". Rename "now" instead`,
    );
  }
  assertEquals(await versionsOf("other"), []);
  assertEquals([await versionsOf("old"), await versionsOf("mid")], before);

  await rename("now", "other");
  assertEquals(
    await repo.getContent(TEST_TYPE, TEST_MODEL_ID, "other"),
    TEST_CONTENT,
  );
});

Deno.test("rename: a renamed name whose new name was deleted is refused (swamp-club#6508)", async () => {
  const { repo } = createRepo();
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "old" }),
    TEST_CONTENT,
  );
  await repo.rename(TEST_TYPE, TEST_MODEL_ID, "old", "new");
  await repo.delete(TEST_TYPE, TEST_MODEL_ID, "new");
  await assertRejects(
    async () => await repo.rename(TEST_TYPE, TEST_MODEL_ID, "old", "other"),
    Error,
    'Data "old" is already deleted or renamed',
  );
});

Deno.test("findAllGlobal: reports the rename markers it walks past", async () => {
  const { repo } = createRepo();
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ name: "old-name" }),
    TEST_CONTENT,
  );
  await repo.rename(TEST_TYPE, TEST_MODEL_ID, "old-name", "new-name");

  const renames: RenameForward[] = [];
  const results = await repo.findAllGlobal({ renames });

  assertEquals(results.map((r) => r.data.name), ["new-name"]);
  assertEquals(
    renames.map((r) => [r.modelId, r.dataName, r.renamedTo]),
    [[TEST_MODEL_ID, "old-name", "new-name"]],
  );
});

Deno.test("getPath: returns synthetic ephemeral path", () => {
  const { repo } = createRepo();

  const path = repo.getPath(TEST_TYPE, TEST_MODEL_ID, "data-1", 1);

  assertEquals(path, "ephemeral://test/type/test-model-id/data-1/1");
});

Deno.test("getContentPath: returns synthetic ephemeral path", () => {
  const { repo } = createRepo();

  const path = repo.getContentPath(TEST_TYPE, TEST_MODEL_ID, "data-1", 1);

  assertEquals(path, "ephemeral://test/type/test-model-id/data-1/1/raw");
});

Deno.test("dispose: clears all data and prevents further operations", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  repo.dispose();

  assertThrows(
    () => repo.findByNameSync(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    Error,
    "disposed",
  );
});

Deno.test("sync methods: match async counterparts", async () => {
  const { repo } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  const syncData = repo.findByNameSync(TEST_TYPE, TEST_MODEL_ID, "test-data");
  const asyncData = await repo.findByName(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(syncData?.id, asyncData?.id);

  const syncContent = repo.getContentSync(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  const asyncContent = await repo.getContent(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(syncContent, asyncContent);

  const syncLatest = repo.getLatestVersionSync(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(syncLatest, 1);
});

Deno.test("catalog integration: indexes data for search", async () => {
  const { repo, catalog } = createRepo();
  const data = createTestData();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  let rowCount = 0;
  for (const _row of catalog.iterate()) {
    rowCount++;
  }

  assertEquals(rowCount, 1);
});

Deno.test("collectGarbage: removes excess versions when write-time pruning is off", async () => {
  const { repo } = createRepo();
  const data = createTestData({ garbageCollection: 2 });

  for (let i = 0; i < 5; i++) {
    await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  }

  const result = await repo.collectGarbage(TEST_TYPE, TEST_MODEL_ID);
  assertEquals(result.versionsRemoved, 3);

  const versions = await repo.listVersions(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(versions, [4, 5]);
});

Deno.test("collectGarbage: dryRun reports excess without deleting", async () => {
  const { repo } = createRepo();
  const data = createTestData({ garbageCollection: 2 });

  for (let i = 0; i < 5; i++) {
    await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  }

  const result = await repo.collectGarbage(TEST_TYPE, TEST_MODEL_ID, {
    dryRun: true,
  });

  assertEquals(result.versionsRemoved, 3);

  const versions = await repo.listVersions(
    TEST_TYPE,
    TEST_MODEL_ID,
    "test-data",
  );
  assertEquals(versions, [1, 2, 3, 4, 5]);
});

Deno.test("save: rejects when content exceeds budget", async () => {
  const { repo } = createRepo(32);
  const data = createTestData();
  const bigContent = new Uint8Array(64);

  await assertRejects(
    () => repo.save(TEST_TYPE, TEST_MODEL_ID, data, bigContent),
    EphemeralBudgetExceededError,
  );
});

Deno.test("save: rejects when cumulative writes exceed budget", async () => {
  const { repo } = createRepo(TEST_CONTENT.length + 10);
  const data = createTestData();

  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await assertRejects(
    () =>
      repo.save(
        TEST_TYPE,
        TEST_MODEL_ID,
        data,
        TEST_CONTENT,
      ),
    EphemeralBudgetExceededError,
  );
});

Deno.test("save: allows write after delete frees budget", async () => {
  const { repo } = createRepo(TEST_CONTENT.length + 10);
  const data = createTestData();

  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.delete(TEST_TYPE, TEST_MODEL_ID, "test-data");

  const result = await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  assertEquals(result.version, 1);
});

Deno.test("append: rejects when appended content exceeds budget", async () => {
  const { repo } = createRepo(TEST_CONTENT.length + 4);
  const data = createTestData({ streaming: true });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await assertRejects(
    () =>
      repo.append(
        TEST_TYPE,
        TEST_MODEL_ID,
        "test-data",
        new Uint8Array(10),
      ),
    EphemeralBudgetExceededError,
  );
});

Deno.test("finalizeVersion: rejects when finalized content exceeds budget", async () => {
  const { repo } = createRepo(8);
  const data = createTestData();

  const alloc = await repo.allocateVersion(TEST_TYPE, TEST_MODEL_ID, data);
  const bigContent = new Uint8Array(16);
  await Deno.writeFile(alloc.contentPath, bigContent);

  await assertRejects(
    () => repo.finalizeVersion(TEST_TYPE, TEST_MODEL_ID, data, alloc.version),
    EphemeralBudgetExceededError,
  );
});

Deno.test("collectGarbage: frees budget for reclaimed bytes", async () => {
  const gcKeep = 1;
  const { repo } = createRepo(TEST_CONTENT.length * 3);
  const data = createTestData({ garbageCollection: gcKeep });

  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);

  await repo.collectGarbage(TEST_TYPE, TEST_MODEL_ID);

  const result = await repo.save(TEST_TYPE, TEST_MODEL_ID, data, TEST_CONTENT);
  assertEquals(result.version, 3);
});

async function promoteDeferred(
  repo: InMemoryUnifiedDataRepository,
  count: number,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    const receipt = await repo.saveDeferred(
      TEST_TYPE,
      TEST_MODEL_ID,
      createTestData({ garbageCollection: 2 }),
      TEST_CONTENT,
    );
    await repo.advanceLatestMarkers([receipt]);
  }
}

Deno.test("advanceLatestMarkers: prunes promoted deferred writes to the cap with enableWriteGc (swamp-club#3251)", async () => {
  const repo = new InMemoryUnifiedDataRepository(
    new CatalogStore(":memory:"),
    undefined,
    undefined,
    true,
  );
  await promoteDeferred(repo, 5);

  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [4, 5],
  );
});

Deno.test("advanceLatestMarkers: keeps every promoted deferred write without enableWriteGc (swamp-club#3251)", async () => {
  const { repo } = createRepo();
  await promoteDeferred(repo, 5);

  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [1, 2, 3, 4, 5],
  );
});

Deno.test("advanceLatestMarkers: catalogs a deferred write once it is promoted (swamp-club#3255)", async () => {
  const { repo, catalog } = createRepo();

  const receipt = await repo.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData(),
    TEST_CONTENT,
  );
  assertEquals(catalog.count(), 0);

  await repo.advanceLatestMarkers([receipt]);

  assertEquals(catalog.count(), 1);
});

Deno.test("rollbackVersions: a rolled-back deferred write never reaches the catalog (swamp-club#3255)", async () => {
  const { repo, catalog } = createRepo();

  const receipt = await repo.saveDeferred(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData(),
    TEST_CONTENT,
  );
  await repo.rollbackVersions([receipt]);

  assertEquals(catalog.count(), 0);
  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [],
  );
});

Deno.test("rollbackVersions: releases a version that was allocated and never finalized (swamp-club#3255)", async () => {
  const { repo } = createRepo();
  const data = createTestData({ streaming: true });

  const allocated = await repo.allocateVersion(TEST_TYPE, TEST_MODEL_ID, data);
  await Deno.writeFile(allocated.contentPath, TEST_CONTENT);

  await repo.rollbackVersions([{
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

Deno.test("advanceLatestMarkers: a version allocated and never finalized gets no latest marker (swamp-club#3255)", async () => {
  const { repo, catalog } = createRepo();
  const data = createTestData({ streaming: true });

  const allocated = await repo.allocateVersion(TEST_TYPE, TEST_MODEL_ID, data);
  await Deno.writeFile(allocated.contentPath, TEST_CONTENT);

  await repo.advanceLatestMarkers([{
    type: TEST_TYPE,
    modelId: TEST_MODEL_ID,
    dataName: data.name,
    version: allocated.version,
  }]);

  assertEquals(
    repo.getLatestVersionSync(TEST_TYPE, TEST_MODEL_ID, data.name),
    null,
  );
  assertEquals(catalog.count(), 0);
  await assertRejects(
    () => Deno.stat(allocated.contentPath),
    Deno.errors.NotFound,
  );
});

Deno.test("findByTaggedName: returns a name whose latest version is a deletion marker, not a rename marker (swamp-club#3698)", async () => {
  const { repo } = createRepo();
  for (const name of ["deleted", "old-name"]) {
    await repo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      createTestData({ name }),
      TEST_CONTENT,
    );
  }
  const latest = await repo.findByName(TEST_TYPE, TEST_MODEL_ID, "deleted");
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    latest!.withDeletionMarker({ version: latest!.version + 1 }),
    TEST_CONTENT,
  );
  await repo.rename(TEST_TYPE, TEST_MODEL_ID, "old-name", "new-name");

  const deleted = await repo.findByTaggedName("test-model", "deleted");
  assertEquals(
    deleted.map(({ data, modelId }) => [data.version, data.isDeleted, modelId]),
    [[2, true, TEST_MODEL_ID]],
  );
  assertEquals(await repo.findByTaggedName("test-model", "old-name"), []);
});

async function saveObservationsAndRestatement(
  repo: InMemoryUnifiedDataRepository,
  garbageCollection: number,
): Promise<void> {
  const observation = createTestData({ garbageCollection });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, observation, TEST_CONTENT);
  await repo.save(TEST_TYPE, TEST_MODEL_ID, observation, TEST_CONTENT);
  const restatement = Data.create({
    name: "test-data",
    contentType: "application/json",
    lifetime: "ephemeral",
    garbageCollection,
    streaming: false,
    tags: { type: "resource", [RESTATES_TAG]: "1" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
  await repo.save(TEST_TYPE, TEST_MODEL_ID, restatement, TEST_CONTENT);
}

Deno.test("collectGarbage: a restatement does not count toward keep-last-N (swamp-club#4195)", async () => {
  const { repo } = createRepo();
  await saveObservationsAndRestatement(repo, 1);

  await repo.collectGarbage(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [2, 3],
  );
});

Deno.test("save: write-time pruning does not count a restatement toward the cap (swamp-club#4195)", async () => {
  const repo = new InMemoryUnifiedDataRepository(
    new CatalogStore(":memory:"),
    undefined,
    undefined,
    true,
  );
  await saveObservationsAndRestatement(repo, 2);
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    createTestData({ garbageCollection: 2 }),
    TEST_CONTENT,
  );

  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "test-data"),
    [2, 3, 4],
  );
});

function kindData(kind: "file" | "resource", name = "x"): Data {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "ephemeral",
    garbageCollection: 5,
    tags: {
      type: kind,
      specName: kind === "file" ? "blob" : "meta",
      [RECORD_KIND_TAG]: kind,
    },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
}

Deno.test("save, saveDeferred and allocateVersion: a version of another kind than the latest is refused (swamp-club#4302)", async () => {
  const { repo } = createRepo();
  await repo.save(TEST_TYPE, TEST_MODEL_ID, kindData("file"), TEST_CONTENT);
  await assertRejects(
    () =>
      repo.save(TEST_TYPE, TEST_MODEL_ID, kindData("resource"), TEST_CONTENT),
    DataKindConflictError,
  );
  await assertRejects(
    () =>
      repo.saveDeferred(
        TEST_TYPE,
        TEST_MODEL_ID,
        kindData("resource"),
        TEST_CONTENT,
      ),
    DataKindConflictError,
  );
  await assertRejects(
    () => repo.allocateVersion(TEST_TYPE, TEST_MODEL_ID, kindData("resource")),
    DataKindConflictError,
  );
  assertEquals(repo.listVersionsSync(TEST_TYPE, TEST_MODEL_ID, "x"), [1]);
});

Deno.test("save: after a delete marker a name may be written as another kind (swamp-club#4302)", async () => {
  const { repo } = createRepo();
  const file = kindData("file");
  await repo.save(TEST_TYPE, TEST_MODEL_ID, file, TEST_CONTENT);
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    file.withDeletionMarker({ version: 2 }),
    TEST_CONTENT,
  );
  const { version } = await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    kindData("resource"),
    TEST_CONTENT,
  );
  assertEquals(version, 3);
});

function specData(specName: string): Data {
  return Data.create({
    name: "x",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "resource", specName, modelName: "test-model" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
}

Deno.test("InMemoryUnifiedDataRepository.findSpecLatestForModelSync: each spec of a name reads its newest version, until a deletion marker", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const type = ModelType.create("test/type");
  const content = new TextEncoder().encode("{}");
  const specVersions = () =>
    repo.findSpecLatestForModelSync(type, "m").map((d) => [
      d.version,
      d.tags["specName"],
    ]).sort((a, b) => Number(a[0]) - Number(b[0]));

  await repo.save(type, "m", specData("metrics"), content);
  await repo.save(type, "m", specData("metrics"), content);
  await repo.save(type, "m", specData("server"), content);
  assertEquals(specVersions(), [[2, "metrics"], [3, "server"]]);

  const server = (await repo.findByName(type, "m", "x"))!;
  await repo.save(
    type,
    "m",
    server.withDeletionMarker({ version: 4 }),
    content,
  );
  await repo.save(type, "m", specData("server"), content);
  assertEquals(specVersions(), [[5, "server"]]);
});

Deno.test("InMemoryUnifiedDataRepository.findSpecLatestForModelSync: a deferred version below a later latest is not read", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const type = ModelType.create("test/type");
  const content = new TextEncoder().encode("{}");
  const specVersions = () =>
    repo.findSpecLatestForModelSync(type, "m").map((d) => [
      d.version,
      d.tags["specName"],
    ]).sort((a, b) => Number(a[0]) - Number(b[0]));

  await repo.save(type, "m", specData("metrics"), content);
  const receipt = await repo.saveDeferred(
    type,
    "m",
    specData("server"),
    content,
  );
  await repo.save(type, "m", specData("metrics"), content);
  assertEquals(specVersions(), [[3, "metrics"]]);

  await repo.rollbackVersions([receipt]);
  assertEquals(specVersions(), [[3, "metrics"]]);
});

Deno.test("InMemoryUnifiedDataRepository.findSpecLatestForModelSync: a version that reuses the number of a deferred version its name's delete removed reads as an older spec", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const type = ModelType.create("test/type");
  const content = new TextEncoder().encode("{}");

  await repo.saveDeferred(type, "m", specData("metrics"), content);
  await repo.delete(type, "m", "x");
  const { version } = await repo.save(type, "m", specData("metrics"), content);
  assertEquals(version, 1);
  await repo.save(type, "m", specData("server"), content);

  assertEquals(
    repo.findSpecLatestForModelSync(type, "m").map((d) => [
      d.version,
      d.tags["specName"],
    ]).sort((a, b) => Number(a[0]) - Number(b[0])),
    [[1, "metrics"], [2, "server"]],
  );
});

function cappedSpecData(specName: string, garbageCollection: number): Data {
  return Data.create({
    name: "x",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection,
    tags: { type: "resource", specName },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
}

Deno.test("collectGarbage: keeps another spec's newest version that the N newest of the name push out", async () => {
  const { repo } = createRepo();
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    cappedSpecData("metrics", 3),
    TEST_CONTENT,
  );
  for (let i = 0; i < 4; i++) {
    await repo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      cappedSpecData("server", 3),
      TEST_CONTENT,
    );
  }

  const result = await repo.collectGarbage(TEST_TYPE, TEST_MODEL_ID);

  assertEquals(result.versionsRemoved, 1);
  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "x"),
    [1, 3, 4, 5],
  );
});

Deno.test("save: write-time pruning keeps another spec's newest version until that spec writes again", async () => {
  const repo = new InMemoryUnifiedDataRepository(
    new CatalogStore(":memory:"),
    undefined,
    undefined,
    true,
  );
  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    cappedSpecData("metrics", 3),
    TEST_CONTENT,
  );
  for (let i = 0; i < 4; i++) {
    await repo.save(
      TEST_TYPE,
      TEST_MODEL_ID,
      cappedSpecData("server", 3),
      TEST_CONTENT,
    );
  }
  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "x"),
    [1, 3, 4, 5],
  );

  await repo.save(
    TEST_TYPE,
    TEST_MODEL_ID,
    cappedSpecData("metrics", 3),
    TEST_CONTENT,
  );

  assertEquals(
    await repo.listVersions(TEST_TYPE, TEST_MODEL_ID, "x"),
    [4, 5, 6],
  );
});

Deno.test("InMemoryUnifiedDataRepository.olderSpecLatestVersions: each other spec's newest version below its name's latest", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const type = ModelType.create("test/type");
  const content = new TextEncoder().encode("{}");

  await repo.save(type, "m", specData("server"), content);
  await repo.save(type, "m", specData("server"), content);
  await repo.save(type, "m", specData("metrics"), content);

  assertEquals(await repo.olderSpecLatestVersions(type, "m"), [
    { dataName: "x", version: 2 },
  ]);
});
