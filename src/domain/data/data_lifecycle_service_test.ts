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
import { DefaultDataLifecycleService } from "./data_lifecycle_service.ts";
import { Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";

class MockDataRepository {
  findByName = () => Promise.resolve(null);
  findAllForModel = (): Promise<Data[]> => Promise.resolve([]);
  findAllGlobal: () => Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  > = () => Promise.resolve([]);
  listVersions = (): Promise<number[]> => Promise.resolve([]);
  removeLatestMarker = () => Promise.resolve();
  collectGarbageCalls: Array<{
    type: ModelType;
    modelId: string;
    dryRun: boolean;
  }> = [];
  collectGarbage = (
    type: ModelType,
    modelId: string,
    options?: { dryRun?: boolean },
  ) => {
    this.collectGarbageCalls.push({
      type,
      modelId,
      dryRun: options?.dryRun ?? false,
    });
    return Promise.resolve({ versionsRemoved: 0, bytesReclaimed: 0 });
  };
  deleteCalls: Array<{
    type: ModelType;
    modelId: string;
    dataName: string;
    version?: number;
  }> = [];
  delete = (
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ) => {
    this.deleteCalls.push({ type, modelId, dataName, version });
    return Promise.resolve();
  };
  getContentPath = (
    _type: ModelType,
    _modelId: string,
    _dataName: string,
    _version: number,
  ): string => "/tmp/fake-content-path";
}

class MockWorkflowRunRepository {
  findById = () => Promise.resolve(null);
}

Deno.test("calculateExpiration - returns null for infinite lifetime", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("infinite", createdAt);

  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - returns null for ephemeral lifetime", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("ephemeral", createdAt);

  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - returns null for workflow lifetime", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("workflow", createdAt);

  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - returns null for job lifetime", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("job", createdAt);

  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - calculates expiration for 1h duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("1h", createdAt);

  assertEquals(expiration, new Date("2025-01-01T01:00:00Z"));
});

Deno.test("calculateExpiration - calculates expiration for 5m duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("5m", createdAt);

  assertEquals(expiration, new Date("2025-01-01T00:05:00Z"));
});

Deno.test("calculateExpiration - calculates expiration for 10d duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("10d", createdAt);

  assertEquals(expiration, new Date("2025-01-11T00:00:00Z"));
});

Deno.test("calculateExpiration - calculates expiration for 2w duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("2w", createdAt);

  assertEquals(expiration, new Date("2025-01-15T00:00:00Z"));
});

Deno.test("calculateExpiration - calculates expiration for 1mo duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("1mo", createdAt);

  const expected = new Date(
    createdAt.getTime() + 30 * 24 * 60 * 60 * 1000,
  );
  assertEquals(expiration, expected);
});

Deno.test("calculateExpiration - calculates expiration for 1y duration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration("1y", createdAt);

  const expected = new Date(
    createdAt.getTime() + 365 * 24 * 60 * 60 * 1000,
  );
  assertEquals(expiration, expected);
});

function createMockData(overrides: {
  name: string;
  lifetime?: string;
  createdAt?: Date;
}): Data {
  return Data.create({
    name: overrides.name,
    contentType: "application/json",
    lifetime: overrides.lifetime ?? "1h",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
    createdAt: overrides.createdAt ?? new Date("2020-01-01T00:00:00Z"),
  });
}

Deno.test("calculateExpiration - Data.create with '0h' produces workflow lifetime (null expiration)", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "zero-hours", lifetime: "0h" });
  assertEquals(data.lifetime, "workflow");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - Data.create with '0d' produces workflow lifetime (null expiration)", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "zero-days", lifetime: "0d" });
  assertEquals(data.lifetime, "workflow");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - Data.create with '0mo' produces workflow lifetime (null expiration)", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "zero-months", lifetime: "0mo" });
  assertEquals(data.lifetime, "workflow");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - Data.create with '0y' produces workflow lifetime (null expiration)", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "zero-years", lifetime: "0y" });
  assertEquals(data.lifetime, "workflow");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - Data.create with '00w' produces workflow lifetime (null expiration)", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "zero-weeks", lifetime: "00w" });
  assertEquals(data.lifetime, "workflow");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, null);
});

Deno.test("calculateExpiration - non-zero durations still produce correct expiration", () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );

  const data = createMockData({ name: "valid-hours", lifetime: "2h" });
  assertEquals(data.lifetime, "2h");

  const createdAt = new Date("2025-01-01T00:00:00Z");
  const expiration = service.calculateExpiration(data.lifetime, createdAt);
  assertEquals(expiration, new Date("2025-01-01T02:00:00Z"));
});

Deno.test("findExpiredData - finds expired data for nested model types", async () => {
  const mockRepo = new MockDataRepository();
  const expiredData = createMockData({ name: "vpc-data" });
  const nestedType = ModelType.create("aws/ec2/vpc");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: expiredData, modelType: nestedType, modelId: "my-vpc" },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();

  assertEquals(expired.length, 1);
  assertEquals(expired[0].type, nestedType);
  assertEquals(expired[0].modelId, "my-vpc");
  assertEquals(expired[0].dataName, "vpc-data");
  assertEquals(expired[0].reason, "duration-expired");
});

Deno.test("findExpiredData - finds expired data for two-level nested type", async () => {
  const mockRepo = new MockDataRepository();
  const expiredData = createMockData({ name: "shell-output" });
  const nestedType = ModelType.create("command/shell");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: expiredData,
        modelType: nestedType,
        modelId: "my-shell",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();

  assertEquals(expired.length, 1);
  assertEquals(expired[0].type.toDirectoryPath(), "command/shell");
  assertEquals(expired[0].modelId, "my-shell");
});

Deno.test("findExpiredData - skips non-expired data", async () => {
  const mockRepo = new MockDataRepository();
  const freshData = createMockData({
    name: "fresh",
    lifetime: "infinite",
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: freshData,
        modelType: ModelType.create("test"),
        modelId: "m1",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();
  assertEquals(expired.length, 0);
});

Deno.test("findExpiredData - returns empty array when no data exists", async () => {
  const mockRepo = new MockDataRepository();
  mockRepo.findAllGlobal = () => Promise.resolve([]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();
  assertEquals(expired.length, 0);
});

Deno.test("findExpiredData - skips deletion markers (lifecycle: deleted)", async () => {
  const mockRepo = new MockDataRepository();
  const deletedData = Data.create({
    name: "deleted-resource",
    contentType: "application/json",
    lifetime: "1h",
    garbageCollection: 5,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
    createdAt: new Date("2020-01-01T00:00:00Z"),
    lifecycle: "deleted",
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: deletedData,
        modelType: ModelType.create("test/model"),
        modelId: "my-resource",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();
  assertEquals(expired.length, 0);
});

Deno.test("findExpiredData - includes expired active data alongside deleted markers", async () => {
  const mockRepo = new MockDataRepository();
  const expiredActive = createMockData({
    name: "active-expired",
    lifetime: "1h",
  });
  const deletedData = Data.create({
    name: "deleted-resource",
    contentType: "application/json",
    lifetime: "1h",
    garbageCollection: 5,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
    createdAt: new Date("2020-01-01T00:00:00Z"),
    lifecycle: "deleted",
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: expiredActive,
        modelType: ModelType.create("test/model"),
        modelId: "m1",
      },
      {
        data: deletedData,
        modelType: ModelType.create("test/model"),
        modelId: "m2",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const expired = await service.findExpiredData();
  assertEquals(expired.length, 1);
  assertEquals(expired[0].dataName, "active-expired");
});

Deno.test("deleteExpiredData - hard-deletes expired data via delete()", async () => {
  const mockRepo = new MockDataRepository();
  const expiredData = createMockData({ name: "old-data" });
  const modelType = ModelType.create("test/model");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: expiredData, modelType, modelId: "m1" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1, 2, 3]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const result = await service.deleteExpiredData();

  assertEquals(mockRepo.deleteCalls.length, 1);
  assertEquals(mockRepo.deleteCalls[0].modelId, "m1");
  assertEquals(mockRepo.deleteCalls[0].dataName, "old-data");
  assertEquals(mockRepo.deleteCalls[0].version, undefined);

  assertEquals(result.dataEntriesExpired, 1);
  assertEquals(result.expiredEntries[0].dataName, "old-data");
  assertEquals(result.expiredEntries[0].versionCount, 3);
  assertEquals(result.versionsDeleted, 3);
});

Deno.test("deleteExpiredData - dry run does not call delete()", async () => {
  const mockRepo = new MockDataRepository();
  const expiredData = createMockData({ name: "old-data" });
  const modelType = ModelType.create("test/model");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: expiredData, modelType, modelId: "m1" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1, 2]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const result = await service.deleteExpiredData({ dryRun: true });

  assertEquals(mockRepo.deleteCalls.length, 0);
  assertEquals(result.dryRun, true);
  assertEquals(result.dataEntriesExpired, 1);
  assertEquals(result.versionsDeleted, 2);
  assertEquals(result.bytesReclaimed, 0);
});

Deno.test("deleteExpiredData - dry run passes dryRun=true to collectGarbage", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: createMockData({ name: "d1", lifetime: "infinite" }),
        modelType,
        modelId: "m1",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  await service.deleteExpiredData({ dryRun: true });

  assertEquals(mockRepo.collectGarbageCalls.length, 1);
  assertEquals(mockRepo.collectGarbageCalls[0].modelId, "m1");
  assertEquals(mockRepo.collectGarbageCalls[0].dryRun, true);
});

Deno.test("deleteExpiredData - real run passes dryRun=false to collectGarbage", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: createMockData({ name: "d1", lifetime: "infinite" }),
        modelType,
        modelId: "m1",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  await service.deleteExpiredData();

  assertEquals(mockRepo.collectGarbageCalls.length, 1);
  assertEquals(mockRepo.collectGarbageCalls[0].dryRun, false);
});

Deno.test("previewVersionGarbage - returns one entry per unique model with pending prunes", async () => {
  const mockRepo = new MockDataRepository();
  const type1 = ModelType.create("test/model-a");
  const type2 = ModelType.create("test/model-b");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: createMockData({ name: "d1", lifetime: "infinite" }),
        modelType: type1,
        modelId: "m1",
      },
      {
        data: createMockData({ name: "d2", lifetime: "infinite" }),
        modelType: type1,
        modelId: "m1",
      },
      {
        data: createMockData({ name: "d3", lifetime: "infinite" }),
        modelType: type2,
        modelId: "m2",
      },
    ]);
  mockRepo.collectGarbage = ((
    type: ModelType,
    modelId: string,
    options?: { dryRun?: boolean },
  ) => {
    mockRepo.collectGarbageCalls.push({
      type,
      modelId,
      dryRun: options?.dryRun ?? false,
    });
    if (modelId === "m1") {
      return Promise.resolve({ versionsRemoved: 5, bytesReclaimed: 1024 });
    }
    return Promise.resolve({ versionsRemoved: 0, bytesReclaimed: 0 });
  }) as MockDataRepository["collectGarbage"];

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const previews = await service.previewVersionGarbage();

  assertEquals(mockRepo.collectGarbageCalls.length, 2);
  for (const call of mockRepo.collectGarbageCalls) {
    assertEquals(call.dryRun, true);
  }
  assertEquals(previews.length, 1);
  assertEquals(previews[0].modelId, "m1");
  assertEquals(previews[0].versionsWouldBeRemoved, 5);
  assertEquals(previews[0].bytesWouldBeReclaimed, 1024);
});

Deno.test("previewVersionGarbage - returns empty when no prunes pending", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      {
        data: createMockData({ name: "d1", lifetime: "infinite" }),
        modelType,
        modelId: "m1",
      },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const previews = await service.previewVersionGarbage();

  assertEquals(previews.length, 0);
});

function isModelLiveFor(liveIds: string[]) {
  return (_type: ModelType, modelId: string) =>
    Promise.resolve(liveIds.includes(modelId));
}

Deno.test("findOrphanedData - returns only models with no live definition", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const orphanData = createMockData({ name: "d1", lifetime: "infinite" });
  const liveData = createMockData({ name: "d2", lifetime: "infinite" });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: orphanData, modelType, modelId: "orphan" },
      { data: liveData, modelType, modelId: "live" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1, 2]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor(["live"]));

  assertEquals(orphans.length, 1);
  assertEquals(orphans[0].modelId, "orphan");
  assertEquals(orphans[0].dataNames, ["d1"]);
  assertEquals(orphans[0].versionCount, 2);
});

Deno.test("findOrphanedData - aggregates multiple data names under one model", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const d1 = createMockData({ name: "result", lifetime: "infinite" });
  const d2 = createMockData({ name: "log", lifetime: "infinite" });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: d1, modelType, modelId: "orphan" },
      { data: d2, modelType, modelId: "orphan" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor([]));

  assertEquals(orphans.length, 1);
  assertEquals(orphans[0].dataNames.sort(), ["log", "result"]);
  assertEquals(orphans[0].versionCount, 2);
});

Deno.test("findOrphanedData - skips deletion markers", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const deletedData = Data.create({
    name: "gone",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
    lifecycle: "deleted",
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: deletedData, modelType, modelId: "orphan" },
    ]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor([]));

  assertEquals(orphans.length, 0);
});

Deno.test("findOrphanedData - surfaces modelName from data tags", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const named = Data.create({
    name: "d1",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test", modelName: "my-model" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([{ data: named, modelType, modelId: "orphan" }]);
  mockRepo.listVersions = () => Promise.resolve([1]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor([]));

  assertEquals(orphans[0].modelName, "my-model");
});

Deno.test("findOrphanedData - surfaces modelName when an untagged report entry is first", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const report = Data.create({
    name: "report-swamp-method-summary",
    contentType: "text/markdown",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "report" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
  const result = Data.create({
    name: "result",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test", modelName: "shell-echo" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: report, modelType, modelId: "orphan" },
      { data: result, modelType, modelId: "orphan" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor([]));

  assertEquals(orphans.length, 1);
  assertEquals(orphans[0].modelName, "shell-echo");
});

Deno.test("findOrphanedData - skips empty-string modelName tags in favor of a later non-empty tag", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const untagged = Data.create({
    name: "report-swamp-method-summary",
    contentType: "text/markdown",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "report", modelName: "" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });
  const named = Data.create({
    name: "result",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "test", modelName: "shell-echo" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
  });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: untagged, modelType, modelId: "orphan" },
      { data: named, modelType, modelId: "orphan" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const orphans = await service.findOrphanedData(isModelLiveFor([]));

  assertEquals(orphans.length, 1);
  assertEquals(orphans[0].modelName, "shell-echo");
});

Deno.test("deleteOrphanedData - hard-deletes orphaned data, leaves live untouched", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const orphanData = createMockData({ name: "d1", lifetime: "infinite" });
  const liveData = createMockData({ name: "d2", lifetime: "infinite" });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([
      { data: orphanData, modelType, modelId: "orphan" },
      { data: liveData, modelType, modelId: "live" },
    ]);
  mockRepo.listVersions = () => Promise.resolve([1, 2, 3]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const result = await service.deleteOrphanedData({
    isModelLive: isModelLiveFor(["live"]),
  });

  assertEquals(mockRepo.deleteCalls.length, 1);
  assertEquals(mockRepo.deleteCalls[0].modelId, "orphan");
  assertEquals(mockRepo.deleteCalls[0].dataName, "d1");
  assertEquals(mockRepo.deleteCalls[0].version, undefined);

  assertEquals(result.modelsReclaimed, 1);
  assertEquals(result.dataEntriesReclaimed, 1);
  assertEquals(result.versionsDeleted, 3);
  assertEquals(result.reclaimedModels[0].modelId, "orphan");
});

Deno.test("deleteOrphanedData - dry run does not call delete()", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const orphanData = createMockData({ name: "d1", lifetime: "infinite" });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([{ data: orphanData, modelType, modelId: "orphan" }]);
  mockRepo.listVersions = () => Promise.resolve([1, 2]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const result = await service.deleteOrphanedData({
    isModelLive: isModelLiveFor([]),
    dryRun: true,
  });

  assertEquals(mockRepo.deleteCalls.length, 0);
  assertEquals(result.dryRun, true);
  assertEquals(result.modelsReclaimed, 1);
  assertEquals(result.versionsDeleted, 2);
});

Deno.test("deleteOrphanedData - no orphans when all models live", async () => {
  const mockRepo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const liveData = createMockData({ name: "d1", lifetime: "infinite" });

  mockRepo.findAllGlobal = () =>
    Promise.resolve([{ data: liveData, modelType, modelId: "live" }]);
  mockRepo.listVersions = () => Promise.resolve([1]);

  const service = new DefaultDataLifecycleService(
    mockRepo as never,
    new MockWorkflowRunRepository() as never,
  );

  const result = await service.deleteOrphanedData({
    isModelLive: isModelLiveFor(["live"]),
  });

  assertEquals(mockRepo.deleteCalls.length, 0);
  assertEquals(result.modelsReclaimed, 0);
  assertEquals(result.reclaimedModels.length, 0);
});

function createWorkflowData(overrides: {
  name: string;
  lifetime: string;
  workflowId?: string;
  workflowRunId?: string;
}): Data {
  return Data.create({
    name: overrides.name,
    contentType: "application/json",
    lifetime: overrides.lifetime,
    garbageCollection: 5,
    tags: { type: "test" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: "test-ref",
      ...(overrides.workflowId ? { workflowId: overrides.workflowId } : {}),
      ...(overrides.workflowRunId
        ? { workflowRunId: overrides.workflowRunId }
        : {}),
    },
    createdAt: new Date("2020-01-01T00:00:00Z"),
  });
}

Deno.test("isExpired: workflow lifetime — expired when workflow run is deleted", async () => {
  const mockRunRepo = new MockWorkflowRunRepository();
  mockRunRepo.findById = () => Promise.resolve(null);

  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    mockRunRepo as never,
  );

  const data = createWorkflowData({
    name: "wf-data",
    lifetime: "workflow",
    workflowId: "5e646ae3-17a6-4ada-9a5b-6355a657b088",
    workflowRunId: "7e820a5f-518e-4d35-8f9e-60b55bbb15df",
  });

  assertEquals(await service.isExpired(data), true);
});

Deno.test("isExpired: workflow lifetime — not expired when workflow run exists", async () => {
  const mockRunRepo = new MockWorkflowRunRepository();
  mockRunRepo.findById = () => Promise.resolve({} as never);

  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    mockRunRepo as never,
  );

  const data = createWorkflowData({
    name: "wf-data",
    lifetime: "workflow",
    workflowId: "5e646ae3-17a6-4ada-9a5b-6355a657b088",
    workflowRunId: "7e820a5f-518e-4d35-8f9e-60b55bbb15df",
  });

  assertEquals(await service.isExpired(data), false);
});

Deno.test("isExpired: job lifetime — expired when workflow run is deleted", async () => {
  const mockRunRepo = new MockWorkflowRunRepository();
  mockRunRepo.findById = () => Promise.resolve(null);

  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    mockRunRepo as never,
  );

  const data = createWorkflowData({
    name: "job-data",
    lifetime: "job",
    workflowId: "5e646ae3-17a6-4ada-9a5b-6355a657b088",
    workflowRunId: "7e820a5f-518e-4d35-8f9e-60b55bbb15df",
  });

  assertEquals(await service.isExpired(data), true);
});

Deno.test("isExpired: workflow lifetime — not expired when workflowId missing", async () => {
  const mockRunRepo = new MockWorkflowRunRepository();

  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    mockRunRepo as never,
  );

  const data = createWorkflowData({
    name: "legacy-data",
    lifetime: "workflow",
    workflowRunId: "7e820a5f-518e-4d35-8f9e-60b55bbb15df",
  });

  assertEquals(await service.isExpired(data), false);
});

Deno.test("deleteVersionsBeyondDeclaredLimits: threads the cursor through the scan and reports more until it is spent", async () => {
  const cursors: Array<string | undefined> = [];
  const pages = ["p1", undefined];
  const repo = Object.assign(new MockDataRepository(), {
    collectDeclaredGarbageBatch: (options: { cursor?: string }) => {
      cursors.push(options.cursor);
      return Promise.resolve({
        versionsRemoved: 4,
        bytesReclaimed: 40,
        touched: ["k"],
        failed: 0,
        cursor: pages.shift(),
      });
    },
  });
  const service = new DefaultDataLifecycleService(
    repo as never,
    new MockWorkflowRunRepository() as never,
  );
  const scan: { cursor?: string } = {};
  const first = await service.deleteVersionsBeyondDeclaredLimits({
    limit: 4,
    scan,
    now: 0,
  });
  const second = await service.deleteVersionsBeyondDeclaredLimits({
    limit: 4,
    scan,
    now: 0,
  });
  assertEquals(cursors, [undefined, "p1"]);
  assertEquals([first.more, second.more], [true, false]);
  assertEquals(first.versionsDeleted, 4);
  assertEquals(scan.cursor, undefined);
});

Deno.test("deleteVersionsBeyondDeclaredLimits: a repository that cannot page deletes nothing", async () => {
  const service = new DefaultDataLifecycleService(
    new MockDataRepository() as never,
    new MockWorkflowRunRepository() as never,
  );
  assertEquals(
    await service.deleteVersionsBeyondDeclaredLimits({
      limit: 10,
      scan: {},
      now: 0,
    }),
    {
      versionsDeleted: 0,
      bytesReclaimed: 0,
      touched: [],
      failed: 0,
      more: false,
    },
  );
});

function specVersion(
  version: number,
  specName: string,
  lifetime: string,
): Data {
  return Data.create({
    name: "x",
    version,
    contentType: "application/json",
    lifetime: lifetime as never,
    garbageCollection: 5,
    tags: { type: "resource", specName },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test-ref" },
    createdAt: new Date("2020-01-01T00:00:00Z"),
  });
}

function twoSpecRepo(pending = false) {
  const repo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const versions = new Map([
    [1, specVersion(1, "metrics", "infinite")],
    [2, specVersion(2, "server", "1h")],
  ]);
  const floors: number[] = [];
  repo.findAllGlobal = () =>
    Promise.resolve([{ data: versions.get(2)!, modelType, modelId: "m1" }]);
  repo.listVersions = () => Promise.resolve([1, 2]);
  Object.assign(repo, {
    findByName: (_t: ModelType, _m: string, _n: string, version: number) =>
      Promise.resolve(versions.get(version) ?? null),
    raiseVersionFloor: (_t: ModelType, _m: string, _n: string, v: number) => {
      floors.push(v);
      return Promise.resolve();
    },
    hasPendingVersions: () => Promise.resolve(pending),
  });
  const service = new DefaultDataLifecycleService(
    repo as never,
    new MockWorkflowRunRepository() as never,
  );
  return { repo, service, floors, modelType };
}

Deno.test("expiryOf - an expired spec over a live spec expires only its own versions", async () => {
  const { service, modelType } = twoSpecRepo();
  const latest = specVersion(2, "server", "1h");
  const found = await service.expiryOf(modelType, "m1", latest);
  assertEquals(found?.versions, [2]);
  assertEquals(found?.specNames, ["server"]);
  assertEquals(found?.reason, "duration-expired");
});

Deno.test("expiryOf - a name with an in-flight deferred write gets no partial expiry", async () => {
  const { service, modelType } = twoSpecRepo(true);
  const found = await service.expiryOf(
    modelType,
    "m1",
    specVersion(2, "server", "1h"),
  );
  assertEquals(found, null);
});

Deno.test("expiryOf - a live latest returns null without reading older versions", async () => {
  const { repo, service, modelType } = twoSpecRepo();
  let listed = false;
  repo.listVersions = () => {
    listed = true;
    return Promise.resolve([1, 2]);
  };
  const found = await service.expiryOf(
    modelType,
    "m1",
    specVersion(2, "metrics", "infinite"),
  );
  assertEquals(found, null);
  assertEquals(listed, false);
});

Deno.test("deleteExpiredData - deletes only the expired spec's versions, raising the floor first", async () => {
  const { repo, service, floors } = twoSpecRepo();

  const result = await service.deleteExpiredData();

  assertEquals(floors, [2]);
  assertEquals(repo.deleteCalls.map((call) => call.version), [2]);
  assertEquals(result.dataEntriesExpired, 1);
  assertEquals(result.versionsDeleted, 1);
  assertEquals(result.expiredEntries[0].versionCount, 1);
  assertEquals(result.expiredEntries[0].specNames, ["server"]);
});

Deno.test("deleteExpiredData - a dry run of a partial expiry matches the real pass and changes nothing", async () => {
  const dry = twoSpecRepo();
  const preview = await dry.service.findExpiredData();
  const dryResult = await dry.service.deleteExpiredData({ dryRun: true });
  assertEquals(dry.repo.deleteCalls, []);
  assertEquals(dry.floors, []);

  const real = twoSpecRepo();
  const realResult = await real.service.deleteExpiredData();

  assertEquals(preview.map((item) => item.versions), [[2]]);
  assertEquals(dryResult.versionsDeleted, realResult.versionsDeleted);
  assertEquals(dryResult.expiredEntries, realResult.expiredEntries);
});

function liveLatestRepo(
  options: { olderLifetime?: string; pending?: boolean } = {},
) {
  const repo = new MockDataRepository();
  const modelType = ModelType.create("test/model");
  const versions = new Map([
    [1, specVersion(1, "server", options.olderLifetime ?? "1h")],
    [2, specVersion(2, "metrics", "infinite")],
  ]);
  const floors: number[] = [];
  const reads: number[] = [];
  repo.findAllGlobal = () =>
    Promise.resolve([{ data: versions.get(2)!, modelType, modelId: "m1" }]);
  repo.listVersions = () => Promise.resolve([1, 2]);
  Object.assign(repo, {
    findByName: (_t: ModelType, _m: string, _n: string, version: number) => {
      reads.push(version);
      return Promise.resolve(versions.get(version) ?? null);
    },
    raiseVersionFloor: (_t: ModelType, _m: string, _n: string, v: number) => {
      floors.push(v);
      return Promise.resolve();
    },
    hasPendingVersions: () => Promise.resolve(options.pending ?? false),
    olderSpecLatestVersions: () =>
      Promise.resolve([{ dataName: "x", version: 1 }]),
  });
  const service = new DefaultDataLifecycleService(
    repo as never,
    new MockWorkflowRunRepository() as never,
  );
  return { repo, service, floors, reads, modelType, latest: versions.get(2)! };
}

Deno.test("expiryOf - an expired older spec nominated under a live latest expires only its own versions", async () => {
  const { service, modelType, latest } = liveLatestRepo();
  const found = await service.expiryOf(modelType, "m1", latest, [1]);
  assertEquals(found?.versions, [1]);
  assertEquals(found?.specNames, ["server"]);
  assertEquals(found?.reason, "duration-expired");
});

Deno.test("expiryOf - a nominee still live on disk keeps the name", async () => {
  const { service, modelType, latest } = liveLatestRepo({
    olderLifetime: "infinite",
  });
  assertEquals(await service.expiryOf(modelType, "m1", latest, [1]), null);
});

Deno.test("expiryOf - a live latest with no nominee reads nothing", async () => {
  const { service, modelType, latest, reads } = liveLatestRepo();
  assertEquals(await service.expiryOf(modelType, "m1", latest), null);
  assertEquals(reads, []);
});

Deno.test("expiryOf - an expired nominee under a live latest waits for an in-flight deferred write", async () => {
  const { service, modelType, latest } = liveLatestRepo({ pending: true });
  assertEquals(await service.expiryOf(modelType, "m1", latest, [1]), null);
});

Deno.test("deleteExpiredData - an expired older spec under a live latest goes, the latest stays", async () => {
  const { repo, service } = liveLatestRepo();

  const preview = await service.findExpiredData();
  const result = await service.deleteExpiredData();

  assertEquals(preview.map((item) => item.versions), [[1]]);
  assertEquals(repo.deleteCalls.map((call) => call.version), [1]);
  assertEquals(result.dataEntriesExpired, 1);
  assertEquals(result.expiredEntries[0].specNames, ["server"]);
});

Deno.test("deleteExpiredData - a failed nomination read still expires an expired latest", async () => {
  const { repo, service } = twoSpecRepo();
  Object.assign(repo, {
    olderSpecLatestVersions: () => Promise.reject(new Error("catalog down")),
  });

  const result = await service.deleteExpiredData();

  assertEquals(repo.deleteCalls.map((call) => call.version), [2]);
  assertEquals(result.expiredEntries[0].specNames, ["server"]);
});
