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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { BatchDeleteFilter } from "./data_delete_service.ts";
import { DataDeleteService } from "./data_delete_service.ts";
import { messageFor } from "../behavior_wording.ts";
import { ModelType } from "../models/model_type.ts";
import { Definition } from "../definitions/definition.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
// Registers the built-in model types the by-id lookup walks.
import "../models/models.ts";

const MODEL_TYPE = ModelType.create("test/example");

class FakeDataRepository {
  versionsByName: Map<string, number[]> = new Map();
  deleteCalls: Array<{
    type: ModelType;
    modelId: string;
    dataName: string;
    version?: number;
  }> = [];
  deleteError: string | null = null;
  strays: string[] = [];

  isStrayVersion = (
    _type: ModelType,
    _modelId: string,
    dataName: string,
    version: number,
  ): Promise<boolean> =>
    Promise.resolve(this.strays.includes(`${dataName}@${version}`));

  listVersions = (
    _type: ModelType,
    _modelId: string,
    dataName: string,
  ): Promise<number[]> => {
    return Promise.resolve(this.versionsByName.get(dataName) ?? []);
  };

  findByName = (): Promise<null> => Promise.resolve(null);

  findAllForModel = (
    _type: ModelType,
    _modelId: string,
  ): Promise<Array<{ name: string }>> => {
    return Promise.resolve(
      [...this.versionsByName.keys()].map((name) => ({ name })),
    );
  };

  delete = (
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<void> => {
    if (this.deleteError && dataName === this.deleteError) {
      return Promise.reject(new Error(`Delete failed for ${dataName}`));
    }
    this.deleteCalls.push({ type, modelId, dataName, version });
    return Promise.resolve();
  };
}

class FakeDefinitionRepository {
  findByNameGlobal = (name: string) => {
    if (name === "missing-model") return Promise.resolve(null);
    return Promise.resolve({
      definition: { id: "def-1", name },
      type: MODEL_TYPE,
    });
  };
  findById = () => Promise.resolve(null);
}

function makeService(): {
  service: DataDeleteService;
  dataRepo: FakeDataRepository;
  definitionRepo: FakeDefinitionRepository;
} {
  const dataRepo = new FakeDataRepository();
  const definitionRepo = new FakeDefinitionRepository();
  const service = new DataDeleteService(
    dataRepo as never,
    definitionRepo as never,
  );
  return { service, dataRepo, definitionRepo };
}

Deno.test("DataDeleteService.delete: deletes all versions when version is undefined", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [1, 2, 3]);

  const result = await service.delete("my-model", "my-data");

  assertEquals(result.modelId, "def-1");
  assertEquals(result.modelName, "my-model");
  assertEquals(result.modelType, "test/example");
  assertEquals(result.dataName, "my-data");
  assertEquals(result.version, undefined);
  assertEquals(result.versionsDeleted, 3);
  assertEquals(dataRepo.deleteCalls.length, 1);
  assertEquals(dataRepo.deleteCalls[0].dataName, "my-data");
  assertEquals(dataRepo.deleteCalls[0].version, undefined);
});

Deno.test("DataDeleteService.delete: deletes specific version when provided", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [1, 2, 3]);

  const result = await service.delete("my-model", "my-data", 2);

  assertEquals(result.version, 2);
  assertEquals(result.versionsDeleted, 1);
  assertEquals(dataRepo.deleteCalls[0].version, 2);
});

Deno.test("DataDeleteService.delete: takes a stray version, with or without versions of its own, and no other missing one (swamp-club#6514)", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [1]);
  dataRepo.strays = ["my-data@4", "empty@4"];

  for (const name of ["my-data", "empty"]) {
    const result = await service.delete("my-model", name, 4);
    assertEquals(result.versionsDeleted, 1);
  }
  assertEquals(
    dataRepo.deleteCalls.map((call) => [call.dataName, call.version]),
    [["my-data", 4], ["empty", 4]],
  );

  const missing = 'Version 3 does not exist for "my-data"';
  await assertRejects(
    () => service.delete("my-model", "my-data", 3),
    Error,
    `${missing} (available versions: 1)`,
  );
  await assertRejects(
    () => service.delete("my-model", "empty"),
    Error,
    'No data named "empty" exists',
  );

  // what the confirmation prompt is built from takes and refuses the same
  for (const name of ["my-data", "empty"]) {
    const preview = await service.previewDelete("my-model", name, {
      version: 4,
    });
    assertEquals(preview.dataName, name);
  }
  await assertRejects(
    () => service.previewDelete("my-model", "my-data", { version: 3 }),
    Error,
    missing,
  );
  assertEquals(dataRepo.deleteCalls.length, 2);
});

Deno.test("DataDeleteService.delete: throws when model not found", async () => {
  const { service } = makeService();

  await assertRejects(
    () => service.delete("missing-model", "my-data"),
    Error,
    "Behavior not found: missing-model",
  );
});

Deno.test("DataDeleteService.delete: throws when artifact has no versions", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("other-data", [1]);

  await assertRejects(
    () => service.delete("my-model", "my-data"),
    Error,
    'No data named "my-data" exists for behavior my-model',
  );
});

Deno.test("DataDeleteService.delete: a missing data name reads in both spellings", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("other-data", [1]);

  const error = await assertRejects(
    () => service.delete("my-model", "my-data"),
    Error,
  );
  assertEquals(
    messageFor(error, "behavior"),
    'No data named "my-data" exists for behavior my-model',
  );
  assertEquals(
    messageFor(error, "model"),
    'No data named "my-data" exists for model my-model',
  );
});

Deno.test("DataDeleteService.delete: throws when version does not exist, listing available versions", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [3, 1, 2]);

  const error = await assertRejects(
    () => service.delete("my-model", "my-data", 99),
    Error,
  );
  assertStringIncludes(
    error.message,
    'Version 99 does not exist for "my-data"',
  );
  assertStringIncludes(error.message, "available versions: 1, 2, 3");
});

Deno.test("DataDeleteService.delete: does not call repository.delete when pre-check fails", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [1, 2]);

  await assertRejects(
    () => service.delete("my-model", "my-data", 99),
    Error,
  );

  assertEquals(dataRepo.deleteCalls.length, 0);
});

Deno.test("DataDeleteService.previewDelete: returns versions count without deleting", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("my-data", [1, 2, 3]);

  const preview = await service.previewDelete("my-model", "my-data");

  assertEquals(preview.versionsCount, 3);
  assertEquals(preview.modelId, "def-1");
  assertEquals(preview.modelName, "my-model");
  assertEquals(preview.modelType, "test/example");
  assertEquals(preview.dataName, "my-data");
  assertEquals(dataRepo.deleteCalls.length, 0);
});

Deno.test("DataDeleteService.previewDelete: throws when model not found", async () => {
  const { service } = makeService();

  await assertRejects(
    () => service.previewDelete("missing-model", "my-data"),
    Error,
    "Behavior not found: missing-model",
  );
});

Deno.test("DataDeleteService.previewDelete: throws when artifact has no versions", async () => {
  const { service } = makeService();

  await assertRejects(
    () => service.previewDelete("my-model", "my-data"),
    Error,
    'No data named "my-data" exists for behavior my-model',
  );
});

Deno.test("DataDeleteService.batchDelete: deletes all items matching prefix", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("run-001", [1]);
  dataRepo.versionsByName.set("run-002", [1, 2]);
  dataRepo.versionsByName.set("keep-me", [1]);

  const filter: BatchDeleteFilter = { kind: "prefix", value: "run-" };
  const result = await service.batchDelete("my-model", filter);

  assertEquals(result.totalDeleted, 2);
  assertEquals(result.totalVersionsDeleted, 3);
  assertEquals(result.failed.length, 0);
  assertEquals(result.deleted.length, 2);
  assertEquals(
    dataRepo.deleteCalls.map((c) => c.dataName).sort(),
    ["run-001", "run-002"],
  );
});

Deno.test("DataDeleteService.batchDelete: deletes all items with 'all' filter", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("a", [1]);
  dataRepo.versionsByName.set("b", [1, 2]);
  dataRepo.versionsByName.set("c", [1]);

  const filter: BatchDeleteFilter = { kind: "all" };
  const result = await service.batchDelete("my-model", filter);

  assertEquals(result.totalDeleted, 3);
  assertEquals(result.totalVersionsDeleted, 4);
});

Deno.test("DataDeleteService.batchDelete: throws when no items match prefix", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("keep-me", [1]);

  const filter: BatchDeleteFilter = { kind: "prefix", value: "run-" };
  await assertRejects(
    () => service.batchDelete("my-model", filter),
    Error,
    'No data matching prefix "run-" found for behavior my-model',
  );
});

Deno.test("DataDeleteService.batchDelete: throws when model not found", async () => {
  const { service } = makeService();

  const filter: BatchDeleteFilter = { kind: "all" };
  await assertRejects(
    () => service.batchDelete("missing-model", filter),
    Error,
    "Behavior not found: missing-model",
  );
});

Deno.test("DataDeleteService.batchDelete: continues on partial failure", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("run-001", [1]);
  dataRepo.versionsByName.set("run-002", [1]);
  dataRepo.versionsByName.set("run-003", [1]);
  dataRepo.deleteError = "run-002";

  const filter: BatchDeleteFilter = { kind: "prefix", value: "run-" };
  const result = await service.batchDelete("my-model", filter);

  assertEquals(result.totalDeleted, 2);
  assertEquals(result.failed.length, 1);
  assertEquals(result.failed[0].dataName, "run-002");
  assertStringIncludes(result.failed[0].error, "Delete failed for run-002");
});

Deno.test("DataDeleteService.batchPreviewDelete: returns matching items without deleting", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("run-001", [1, 2]);
  dataRepo.versionsByName.set("run-002", [1]);
  dataRepo.versionsByName.set("keep-me", [1]);

  const filter: BatchDeleteFilter = { kind: "prefix", value: "run-" };
  const preview = await service.batchPreviewDelete("my-model", filter);

  assertEquals(preview.totalItems, 2);
  assertEquals(preview.totalVersions, 3);
  assertEquals(preview.matchingItems.length, 2);
  assertEquals(dataRepo.deleteCalls.length, 0);
});

Deno.test("DataDeleteService.batchPreviewDelete: throws when no items match", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("keep-me", [1]);

  const filter: BatchDeleteFilter = { kind: "prefix", value: "run-" };
  await assertRejects(
    () => service.batchPreviewDelete("my-model", filter),
    Error,
    'No data matching prefix "run-" found for behavior my-model',
  );
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/**
 * Saves a target definition and a decoy definition NAMED with the target's
 * id, so a name-first lookup of the target's id resolves the decoy.
 */
async function saveTargetAndDecoy(repo: YamlDefinitionRepository) {
  const type = ModelType.create("command/shell");
  const target = Definition.create({ name: "target-model" });
  const decoy = Definition.create({ name: target.id });
  await repo.save(type, target);
  await repo.save(type, decoy);
  return { target, decoy };
}

function makeServiceWithRepo(dir: string) {
  const dataRepo = new FakeDataRepository();
  dataRepo.versionsByName.set("my-data", [1, 2]);
  const definitionRepo = new YamlDefinitionRepository(dir);
  const service = new DataDeleteService(dataRepo as never, definitionRepo);
  return { service, dataRepo, definitionRepo };
}

Deno.test("DataDeleteService.delete: byId acts on the definition whose id matches, not one named with it", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    const { target } = await saveTargetAndDecoy(definitionRepo);

    const result = await service.delete(target.id, "my-data", undefined, {
      byId: true,
    });

    assertEquals(result.modelId, target.id);
    assertEquals(result.modelName, "target-model");
    assertEquals(dataRepo.deleteCalls.map((c) => c.modelId), [target.id]);
  });
});

Deno.test("DataDeleteService.delete: without byId the name match wins", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    const { target, decoy } = await saveTargetAndDecoy(definitionRepo);

    const result = await service.delete(target.id, "my-data");

    assertEquals(result.modelId, decoy.id);
    assertEquals(dataRepo.deleteCalls.map((c) => c.modelId), [decoy.id]);
  });
});

Deno.test("DataDeleteService.previewDelete: byId previews the definition whose id matches", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    const { target } = await saveTargetAndDecoy(definitionRepo);

    const preview = await service.previewDelete(target.id, "my-data", {
      byId: true,
    });

    assertEquals(preview.modelId, target.id);
    assertEquals(preview.modelName, "target-model");
    assertEquals(preview.versionsCount, 2);
    assertEquals(dataRepo.deleteCalls.length, 0);
  });
});

Deno.test("DataDeleteService.delete: byId with a name rejects as model not found", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    await saveTargetAndDecoy(definitionRepo);

    await assertRejects(
      () =>
        service.delete("target-model", "my-data", undefined, { byId: true }),
      Error,
      "Behavior not found: target-model",
    );
    assertEquals(dataRepo.deleteCalls.length, 0);
  });
});

async function saveSameNamedPair(repo: YamlDefinitionRepository) {
  const shell = Definition.create({ name: "edge-1" });
  const other = Definition.create({ name: "edge-1" });
  await repo.save(ModelType.create("command/shell"), shell);
  await repo.save(ModelType.create("test/other-type"), other);
  return { shell, other };
}

Deno.test("DataDeleteService: a type confines delete, preview and batch delete to the owner of that type", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    const { other } = await saveSameNamedPair(definitionRepo);
    const modelType = ModelType.create("test/other-type");

    const preview = await service.previewDelete("edge-1", "my-data", {
      modelType,
    });
    const deleted = await service.delete("edge-1", "my-data", undefined, {
      modelType,
    });
    const batchPreview = await service.batchPreviewDelete(
      "edge-1",
      { kind: "all" },
      { modelType },
    );

    assertEquals(preview.modelId, other.id);
    assertEquals(deleted.modelId, other.id);
    assertEquals(batchPreview.modelId, other.id);
    assertEquals(dataRepo.deleteCalls.map((c) => c.modelId), [other.id]);
  });
});

Deno.test("DataDeleteService: a typed delete by id with the expected name acts only on that type's owner", async () => {
  await withTempDir(async (dir) => {
    const { service, dataRepo, definitionRepo } = makeServiceWithRepo(dir);
    const { shell, other } = await saveSameNamedPair(definitionRepo);

    await assertRejects(
      () =>
        service.delete(shell.id, "my-data", undefined, {
          byId: true,
          expectedName: "edge-1",
          modelType: ModelType.create("test/other-type"),
        }),
      Error,
      "not found",
    );
    const result = await service.delete(other.id, "my-data", undefined, {
      byId: true,
      expectedName: "edge-1",
      modelType: ModelType.create("test/other-type"),
    });

    assertEquals(result.modelId, other.id);
    assertEquals(dataRepo.deleteCalls.map((c) => c.modelId), [other.id]);
  });
});

function makeIntegrationService() {
  const dataRepo = new FakeDataRepository();
  dataRepo.versionsByName.set("integration-main", [1, 2]);
  const definitionRepo = new FakeDefinitionRepository();
  definitionRepo.findByNameGlobal = (name: string) =>
    Promise.resolve({
      definition: { id: "def-1", name },
      type: ModelType.create("swamp/integration"),
    });
  const service = new DataDeleteService(
    dataRepo as never,
    definitionRepo as never,
  );
  return { service, dataRepo };
}

Deno.test("DataDeleteService: refuses every delete and preview of an integration's record", async () => {
  const { service, dataRepo } = makeIntegrationService();
  const operations = [
    () => service.delete("rec", "integration-main"),
    () => service.delete("rec", "integration-main", 1),
    () => service.previewDelete("rec", "integration-main"),
    () => service.batchDelete("rec", { kind: "all" }),
    () => service.batchDelete("rec", { kind: "prefix", value: "integration" }),
    () => service.batchPreviewDelete("rec", { kind: "all" }),
  ];
  for (const operation of operations) {
    await assertRejects(operation, Error, "must stay reserved");
  }
  assertEquals(dataRepo.deleteCalls, []);
});

Deno.test("DataDeleteService: a failed read can't let a delete of an integration's record through", async () => {
  const { service, dataRepo } = makeIntegrationService();
  const unreadable = () => Promise.reject(new Error("storage unavailable"));
  dataRepo.listVersions = unreadable;
  dataRepo.findAllForModel = unreadable;

  await assertRejects(
    () => service.delete("rec", "integration-main"),
    Error,
    "must stay reserved",
  );
  await assertRejects(
    () => service.batchDelete("rec", { kind: "all" }),
    Error,
    "must stay reserved",
  );
  assertEquals(dataRepo.deleteCalls, []);
});

Deno.test("DataDeleteService: an ordinary behavior's data named like the record is still deleted", async () => {
  const { service, dataRepo } = makeService();
  dataRepo.versionsByName.set("integration-main", [1]);

  await service.delete("my-model", "integration-main");

  assertEquals(dataRepo.deleteCalls.map((c) => c.dataName), [
    "integration-main",
  ]);
});

Deno.test("DataDeleteService: refuses every delete and preview of the policy release", async () => {
  const dataRepo = new FakeDataRepository();
  dataRepo.versionsByName.set("release-main", [1, 2]);
  const definitionRepo = new FakeDefinitionRepository();
  definitionRepo.findByNameGlobal = (name: string) =>
    Promise.resolve({
      definition: { id: "def-1", name },
      type: ModelType.create("swamp/policy-release"),
    });
  const service = new DataDeleteService(
    dataRepo as never,
    definitionRepo as never,
  );
  for (
    const operation of [
      () => service.delete("rec", "release-main"),
      () => service.delete("rec", "release-main", 1),
      () => service.previewDelete("rec", "release-main"),
      () => service.batchDelete("rec", { kind: "all" }),
      () => service.batchPreviewDelete("rec", { kind: "all" }),
    ]
  ) {
    await assertRejects(operation, Error, "only a leading serve writes it");
  }
  assertEquals(dataRepo.deleteCalls, []);
});
