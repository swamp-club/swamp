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
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import { join } from "@std/path";
import {
  autoGc,
  type AutoGcLifecycleDeps,
  createDataGcDepsFrom,
  dataGc,
  type DataGcDeps,
  type DataGcEvent,
  dataGcPreview,
} from "./gc.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { GarbageCollectionResult } from "../../domain/data/repositories.ts";
import type { Data } from "../../domain/data/data.ts";
import type { ExpiredDataInfo } from "../../domain/data/data_lifecycle_service.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import {
  SHELL,
  shellNames,
  writeRun,
} from "../../domain/data/content_ref_pins_test_helpers.ts";

function makeDeps(overrides: Partial<DataGcDeps> = {}): DataGcDeps {
  return {
    findExpiredData: () => Promise.resolve([]),
    previewVersionGarbage: () => Promise.resolve([]),
    deleteExpiredData: () =>
      Promise.resolve({
        dataEntriesExpired: 0,
        versionsDeleted: 0,
        bytesReclaimed: 0,
        dryRun: false,
        expiredEntries: [],
      }),
    ...overrides,
  };
}

Deno.test("dataGcPreview: returns empty preview when no expired data", async () => {
  const deps = makeDeps();

  const preview = await dataGcPreview(createLibSwampContext(), deps);

  assertEquals(preview.items.length, 0);
  assertEquals(preview.versionGcItems.length, 0);
});

Deno.test("dataGcPreview: aggregates expired and version-gc items", async () => {
  const deps = makeDeps({
    findExpiredData: () =>
      Promise.resolve([
        {
          type: { toDirectoryPath: () => "aws/s3-bucket" },
          modelId: "m1",
          dataName: "data1",
          reason: "duration-expired",
        },
      ] as unknown as import("../../domain/data/data_lifecycle_service.ts").ExpiredDataInfo[]),
    previewVersionGarbage: () =>
      Promise.resolve([
        {
          type: { toDirectoryPath: () => "command/shell" },
          modelId: "m2",
          versionsWouldBeRemoved: 5,
          bytesWouldBeReclaimed: 1024,
        },
      ] as unknown as import("../../domain/data/data_lifecycle_service.ts").VersionGcPreviewInfo[]),
  });

  const preview = await dataGcPreview(createLibSwampContext(), deps);

  assertEquals(preview.items.length, 1);
  assertEquals(preview.items[0].type, "aws/s3-bucket");
  assertEquals(preview.versionGcItems.length, 1);
  assertEquals(preview.versionGcItems[0].type, "command/shell");
  assertEquals(preview.versionGcItems[0].versionsWouldBeRemoved, 5);
  assertEquals(preview.versionGcItems[0].bytesWouldBeReclaimed, 1024);
});

Deno.test("dataGcPreview: returns preview items for expired data", async () => {
  const deps = makeDeps({
    findExpiredData: () =>
      Promise.resolve([
        {
          type: { toDirectoryPath: () => "aws/s3-bucket" },
          modelId: "m1",
          dataName: "data1",
          reason: "expired",
        },
      ] as unknown as import("../../domain/data/data_lifecycle_service.ts").ExpiredDataInfo[]),
  });

  const preview = await dataGcPreview(createLibSwampContext(), deps);

  assertEquals(preview.items.length, 1);
  assertEquals(preview.items[0].type, "aws/s3-bucket");
  assertEquals(preview.items[0].dataName, "data1");
});

Deno.test("dataGc: yields completed with gc results", async () => {
  const deps = makeDeps({
    deleteExpiredData: () =>
      Promise.resolve({
        dataEntriesExpired: 3,
        versionsDeleted: 5,
        bytesReclaimed: 1024,
        dryRun: false,
        expiredEntries: [],
      }),
  });

  const events = await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: false }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "collecting");
  const completed = events[1] as Extract<
    DataGcEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.dataEntriesExpired, 3);
  assertEquals(completed.data.versionsDeleted, 5);
  assertEquals(completed.data.dryRun, false);
});

Deno.test("dataGc: calls compactCatalog and includes WAL stats in completed event", async () => {
  let compactCalled = false;
  const deps = makeDeps({
    compactCatalog: () => {
      compactCalled = true;
      return { walPagesTotal: 20, walPagesCheckpointed: 20 };
    },
  });

  const events = await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: false }),
  );

  assertEquals(compactCalled, true);
  const completed = events.find((e) => e.kind === "completed") as Extract<
    DataGcEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.walPagesTotal, 20);
  assertEquals(completed.data.walPagesCheckpointed, 20);
});

Deno.test("dataGc: skips compactCatalog on dry-run", async () => {
  let compactCalled = false;
  const deps = makeDeps({
    compactCatalog: () => {
      compactCalled = true;
      return { walPagesTotal: 20, walPagesCheckpointed: 20 };
    },
  });

  await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: true }),
  );

  assertEquals(compactCalled, false);
});

Deno.test("dataGc: WAL stats default to zero when compactCatalog is not provided", async () => {
  const deps = makeDeps();

  const events = await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: false }),
  );

  const completed = events.find((e) => e.kind === "completed") as Extract<
    DataGcEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.walPagesTotal, 0);
  assertEquals(completed.data.walPagesCheckpointed, 0);
});

Deno.test("dataGc: passes dryRun flag through", async () => {
  let receivedDryRun = false;
  const deps = makeDeps({
    deleteExpiredData: (opts) => {
      receivedDryRun = opts.dryRun;
      return Promise.resolve({
        dataEntriesExpired: 0,
        versionsDeleted: 0,
        bytesReclaimed: 0,
        dryRun: true,
        expiredEntries: [],
      });
    },
  });

  await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: true }),
  );

  assertEquals(receivedDryRun, true);
});

function retentionDeps(calls: Array<{ cutoff: Date; dryRun: boolean }>) {
  const order: string[] = [];
  const deps = makeDeps({
    deleteDataOlderThan: (cutoff, opts) => {
      order.push("retention");
      calls.push({ cutoff, dryRun: opts.dryRun });
      return Promise.resolve({
        entriesDeleted: 2,
        versionsDeleted: 7,
        bytesReclaimed: 300,
        more: false,
        failed: 0,
        dryRun: opts.dryRun,
      });
    },
    deleteExpiredData: (opts) => {
      order.push("expiry");
      return Promise.resolve({
        dataEntriesExpired: 0,
        versionsDeleted: 0,
        bytesReclaimed: 0,
        dryRun: opts.dryRun,
        expiredEntries: [],
      });
    },
  });
  return { deps, order };
}

Deno.test("dataGc: ages out data older than the retention before expiry when dataRetentionMs is set", async () => {
  const calls: Array<{ cutoff: Date; dryRun: boolean }> = [];
  const { deps, order } = retentionDeps(calls);
  const dayMs = 24 * 60 * 60 * 1000;
  const before = Date.now();

  const events = await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, {
      dryRun: false,
      dataRetentionMs: dayMs,
    }),
  );

  assertEquals(order, ["retention", "expiry"]);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].dryRun, false);
  const cutoffMs = calls[0].cutoff.getTime();
  assertEquals(
    cutoffMs >= before - dayMs && cutoffMs <= Date.now() - dayMs,
    true,
  );
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(
    completed?.kind === "completed" && completed.data.agedOutEntries,
    2,
  );
  assertEquals(
    completed?.kind === "completed" && completed.data.agedOutVersions,
    7,
  );
  assertEquals(
    completed?.kind === "completed" && completed.data.agedOutBytes,
    300,
  );
});

Deno.test("dataGc: runs no data retention when dataRetentionMs is unset", async () => {
  const calls: Array<{ cutoff: Date; dryRun: boolean }> = [];
  const { deps, order } = retentionDeps(calls);

  const events = await collect<DataGcEvent>(
    dataGc(createLibSwampContext(), deps, { dryRun: false }),
  );

  assertEquals(order, ["expiry"]);
  assertEquals(calls.length, 0);
  const completed = events.find((e) => e.kind === "completed");
  assertEquals(
    completed?.kind === "completed" && completed.data.agedOutVersions,
    0,
  );
});

Deno.test("dataGcPreview: counts what data retention would age out, as a dry run", async () => {
  const calls: Array<{ cutoff: Date; dryRun: boolean }> = [];
  const { deps } = retentionDeps(calls);

  const preview = await dataGcPreview(createLibSwampContext(), deps, {
    dataRetentionMs: 1000,
  });
  const without = await dataGcPreview(createLibSwampContext(), deps);

  assertEquals(calls.map((c) => c.dryRun), [true]);
  assertEquals(preview.agedOut, { entries: 2, versions: 7, bytes: 300 });
  assertEquals(without.agedOut, undefined);
});

function makeFakeDataRepo(
  result: GarbageCollectionResult = { versionsRemoved: 0, bytesReclaimed: 0 },
) {
  return {
    collectGarbage: (
      _type: ModelType,
      _modelId: string,
    ): Promise<GarbageCollectionResult> => Promise.resolve(result),
  };
}

Deno.test("autoGc: returns result when versions are removed", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 10, bytesReclaimed: 4096 });
  const result = await autoGc(repo, ModelType.create("test/type"), "model-1");

  assertEquals(result, {
    versionsRemoved: 10,
    bytesReclaimed: 4096,
    dataEntriesExpired: 0,
  });
});

Deno.test("autoGc: returns result with zero versions when nothing to clean", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  const result = await autoGc(repo, ModelType.create("test/type"), "model-1");

  assertEquals(result, {
    versionsRemoved: 0,
    bytesReclaimed: 0,
    dataEntriesExpired: 0,
  });
});

Deno.test("autoGc: catches errors and returns null", async () => {
  const repo = {
    collectGarbage: (): Promise<GarbageCollectionResult> =>
      Promise.reject(new Error("disk full")),
  };
  const result = await autoGc(repo, ModelType.create("test/type"), "model-1");

  assertEquals(result, null);
});

Deno.test("autoGc: deletes expired data when lifecycle deps provided", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  const deletedNames: string[] = [];
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([1]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve([
          { name: "expired-cache", isDeleted: false, lifetime: "15m" },
          { name: "live-data", isDeleted: false, lifetime: "infinite" },
        ] as unknown as Data[]),
      delete: (_type, _modelId, name) => {
        deletedNames.push(name);
        return Promise.resolve();
      },
    },
    lifecycleService: {
      expiryOf: (type, modelId, data) =>
        Promise.resolve(
          data.lifetime === "infinite"
            ? null
            : expiredWhole(type, modelId, data),
        ),
    },
  };

  const result = await autoGc(
    repo,
    ModelType.create("test/type"),
    "model-1",
    lifecycleDeps,
  );

  assertEquals(result?.dataEntriesExpired, 1);
  assertEquals(deletedNames, ["expired-cache"]);
});

Deno.test("autoGc: deletes nothing for a name expiryOf finds unexpired", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  const deletedNames: string[] = [];
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([1]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve([
          { name: "deleted-entry", isDeleted: true, lifetime: "15m" },
        ] as unknown as Data[]),
      delete: (_type, _modelId, name) => {
        deletedNames.push(name);
        return Promise.resolve();
      },
    },
    lifecycleService: {
      expiryOf: () => Promise.resolve(null),
    },
  };

  const result = await autoGc(
    repo,
    ModelType.create("test/type"),
    "model-1",
    lifecycleDeps,
  );

  assertEquals(result?.dataEntriesExpired, 0);
  assertEquals(deletedNames, []);
});

Deno.test("autoGc: catches per-entry errors without failing the whole run", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 2, bytesReclaimed: 512 });
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([1]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve([
          { name: "trouble", isDeleted: false },
        ] as unknown as Data[]),
      delete: () => Promise.resolve(),
    },
    lifecycleService: {
      expiryOf: () => Promise.reject(new Error("network timeout")),
    },
  };

  const result = await autoGc(
    repo,
    ModelType.create("test/type"),
    "model-1",
    lifecycleDeps,
  );

  assertEquals(result?.versionsRemoved, 2);
  assertEquals(result?.dataEntriesExpired, 0);
});

function expiredWhole(
  type: ModelType,
  modelId: string,
  data: Data,
): ExpiredDataInfo {
  return {
    type,
    modelId,
    dataName: data.name,
    data,
    reason: "duration-expired",
  };
}

Deno.test("autoGc: deletes only the expired specs' versions and raises the floor first", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  const calls: string[] = [];
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([1, 2, 3]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve([{ name: "x", isDeleted: false }] as unknown as Data[]),
      delete: (_type, _modelId, name, version) => {
        calls.push(`delete ${name} ${version}`);
        return Promise.resolve();
      },
      raiseVersionFloor: (_type, _modelId, name, version) => {
        calls.push(`floor ${name} ${version}`);
        return Promise.resolve();
      },
    },
    lifecycleService: {
      expiryOf: (type, modelId, data) =>
        Promise.resolve({
          ...expiredWhole(type, modelId, data),
          versions: [1, 3],
          specNames: ["server"],
        }),
    },
  };

  const result = await autoGc(
    repo,
    ModelType.create("test/type"),
    "model-1",
    lifecycleDeps,
  );

  assertEquals(result?.dataEntriesExpired, 1);
  assertEquals(calls, ["floor x 3", "delete x 1", "delete x 3"]);
});

Deno.test("autoGc: passes each name its older spec versions, read once for the model", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  let reads = 0;
  const passed: Array<[string, readonly number[] | undefined]> = [];
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve(
          [{ name: "x", isDeleted: false }, {
            name: "y",
            isDeleted: false,
          }] as unknown as Data[],
        ),
      delete: () => Promise.resolve(),
      olderSpecLatestVersions: () => {
        reads++;
        return Promise.resolve([{ dataName: "x", version: 1 }]);
      },
    },
    lifecycleService: {
      expiryOf: (_type, _modelId, data, olderSpecLatest) => {
        passed.push([data.name, olderSpecLatest]);
        return Promise.resolve(null);
      },
    },
  };

  await autoGc(repo, ModelType.create("test/type"), "model-1", lifecycleDeps);

  assertEquals(reads, 1);
  assertEquals(passed, [["x", [1]], ["y", undefined]]);
});

Deno.test("autoGc: a failed older-spec read still checks every name", async () => {
  const repo = makeFakeDataRepo({ versionsRemoved: 0, bytesReclaimed: 0 });
  const checked: string[] = [];
  const lifecycleDeps: AutoGcLifecycleDeps = {
    dataRepo: {
      listVersions: () => Promise.resolve([]),
      findByName: () => Promise.resolve(null),
      findAllForModel: () =>
        Promise.resolve([{ name: "x", isDeleted: false }] as unknown as Data[]),
      delete: () => Promise.resolve(),
      olderSpecLatestVersions: () => Promise.reject(new Error("catalog down")),
    },
    lifecycleService: {
      expiryOf: (_type, _modelId, data) => {
        checked.push(data.name);
        return Promise.resolve(null);
      },
    },
  };

  const result = await autoGc(
    repo,
    ModelType.create("test/type"),
    "model-1",
    lifecycleDeps,
  );

  assertEquals(checked, ["x"]);
  assertEquals(result?.dataEntriesExpired, 0);
});

function completedOf(events: DataGcEvent[]) {
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return completed.data;
}

Deno.test("dataGc: returns the result versions a surviving log keeps, dry run and real", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-gc-pins-" });
  const catalogStore = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const repo = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalogStore,
    );
    const modelId = crypto.randomUUID();
    const names = shellNames({ result: 1, log: 10 });
    for (const stdout of ["one", "two", "three"]) {
      await writeRun(repo, names, modelId, stdout);
    }
    const deps = createDataGcDepsFrom(
      catalogStore,
      repo,
      new YamlWorkflowRunRepository(dir),
    );
    const kept = [1, 2].map((version) => ({
      modelType: SHELL.normalized,
      modelId,
      dataName: "result",
      version,
    }));

    for (const dryRun of [true, false]) {
      const data = completedOf(
        await collect<DataGcEvent>(
          dataGc(createLibSwampContext(), deps, {
            dryRun,
            dataRetentionMs: 24 * 60 * 60 * 1000,
          }),
        ),
      );
      assertEquals(data.dryRun, dryRun);
      assertEquals(data.versionsDeleted, 0);
      assertEquals(data.versionsPinned, 2);
      assertEquals(data.pinnedVersions, kept);
    }
    assertEquals(await repo.listVersions(SHELL, modelId, "result"), [1, 2, 3]);
  } finally {
    catalogStore.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("dataGc: a version both retention and expiry kept is reported once", async () => {
  const pin = (dataName: string, version: number) => ({
    modelType: "command/shell",
    modelId: "m1",
    dataName,
    version,
  });
  const deps = makeDeps({
    deleteDataOlderThan: (_cutoff, opts) =>
      Promise.resolve({
        entriesDeleted: 0,
        versionsDeleted: 0,
        bytesReclaimed: 0,
        versionsPinned: 1,
        pinnedVersions: [pin("result", 1)],
        more: false,
        failed: 0,
        dryRun: opts.dryRun,
      }),
    deleteExpiredData: (opts) =>
      Promise.resolve({
        dataEntriesExpired: 0,
        versionsDeleted: 0,
        bytesReclaimed: 0,
        versionsPinned: 2,
        pinnedVersions: [pin("result", 1), pin("result", 2)],
        dryRun: opts.dryRun,
        expiredEntries: [],
      }),
  });

  const data = completedOf(
    await collect<DataGcEvent>(
      dataGc(createLibSwampContext(), deps, {
        dryRun: false,
        dataRetentionMs: 1000,
      }),
    ),
  );

  assertEquals(data.versionsPinned, 2);
  assertEquals(data.pinnedVersions, [pin("result", 1), pin("result", 2)]);
});

Deno.test("dataGc: reports no kept versions when nothing is pinned", async () => {
  const data = completedOf(
    await collect<DataGcEvent>(
      dataGc(createLibSwampContext(), makeDeps(), { dryRun: true }),
    ),
  );

  assertEquals(data.versionsPinned, 0);
  assertEquals(data.pinnedVersions, []);
});
