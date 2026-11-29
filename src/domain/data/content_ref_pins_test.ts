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
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import {
  ContentRefPins,
  deleteNameKeepingPinned,
  PinnedResultError,
} from "./content_ref_pins.ts";
import { Data } from "./data.ts";
import { DefaultDataLifecycleService } from "./data_lifecycle_service.ts";
import { DataDeleteService } from "./data_delete_service.ts";
import { ContentRefError, resolveLog } from "./log_content_ref.ts";
import { ModelType } from "../models/model_type.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import {
  refTo,
  resultJson,
  saveLog,
  SHELL,
  shellNames,
  writeRun,
} from "./content_ref_pins_test_helpers.ts";

async function withRepo(
  fn: (repo: FileSystemUnifiedDataRepository) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-pins-" });
  const catalogStore = new CatalogStore(join(dir, "_catalog.db"));
  try {
    await fn(new FileSystemUnifiedDataRepository(dir, undefined, catalogStore));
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
}

const versionsOf = (
  repo: FileSystemUnifiedDataRepository,
  modelId: string,
  name: string,
) => repo.listVersions(SHELL, modelId, name);

/** a cutoff after newest, polling the clock rather than sleeping */
function cutoffAfter(newest: Data): Date {
  const cutoff = newest.createdAt.getTime() + 1;
  // deno-lint-ignore no-empty
  while (Date.now() < cutoff) {
  }
  return new Date(cutoff);
}

const notExempt = () => false;

class ExpiringService extends DefaultDataLifecycleService {
  constructor(
    repo: FileSystemUnifiedDataRepository,
    private readonly expired: ReadonlySet<string>,
  ) {
    super(repo, {} as never);
  }

  override isExpired(data: Data): Promise<boolean> {
    return Promise.resolve(this.expired.has(data.name));
  }
}

function deleteService(
  repo: FileSystemUnifiedDataRepository,
  modelId: string,
): DataDeleteService {
  return new DataDeleteService(
    repo,
    {
      findByNameGlobal: (name: string) =>
        Promise.resolve({ definition: { id: modelId, name }, type: SHELL }),
      findById: () => Promise.resolve(null),
    } as never,
  );
}

Deno.test("ContentRefPins: a ref whose version hint is wrong pins the version holding its sha256", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    for (const stdout of ["one", "two", "three"]) {
      await repo.save(SHELL, modelId, names.result, resultJson(stdout));
    }
    const ref = await refTo(repo, modelId, 1, "one");
    await saveLog(repo, names, modelId, { ...ref, version: 3 });

    const pinned = await new ContentRefPins(repo).pinnedVersions(
      SHELL,
      modelId,
      "result",
      [1, 2, 3],
    );

    assertEquals([...pinned.keys()], [1]);
  });
});

Deno.test("ContentRefPins: a ref to another behavior's result pins nothing", async () => {
  await withRepo(async (repo) => {
    const owner = crypto.randomUUID();
    const other = crypto.randomUUID();
    const names = shellNames({ result: 1 });
    await repo.save(SHELL, other, names.result, resultJson("theirs"));
    await repo.save(SHELL, other, names.result, resultJson("theirs 2"));
    const foreign = await refTo(repo, other, 1, "theirs");
    await saveLog(repo, names, owner, foreign);

    const pins = new ContentRefPins(repo);
    assertEquals([...await pins.logNames(SHELL, owner)], []);
    assertEquals(
      (await pins.pinnedVersions(SHELL, other, "result", [1])).size,
      0,
    );
    const gc = await repo.collectGarbage(SHELL, other);
    assertEquals(gc.versionsRemoved, 1);
    assertEquals(await versionsOf(repo, other, "result"), [2]);
  });
});

Deno.test("deleteExpiredData: an expired result a live log shows is kept past its lifetime", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    for (const stdout of ["a", "b"]) {
      await writeRun(repo, names, modelId, stdout);
    }
    const service = new ExpiringService(repo, new Set(["result"]));

    const dry = await service.deleteExpiredData({ dryRun: true });
    const real = await service.deleteExpiredData();

    assertEquals(dry.versionsDeleted, 0);
    assertEquals(dry.versionsPinned, 2);
    assertEquals(real.versionsDeleted, 0);
    assertEquals(real.versionsPinned, 2);
    const kept = [1, 2].map((version) => ({
      modelType: SHELL.normalized,
      modelId,
      dataName: "result",
      version,
    }));
    assertEquals(dry.pinnedVersions, kept);
    assertEquals(real.pinnedVersions, kept);
    assertEquals(await versionsOf(repo, modelId, "result"), [1, 2]);
  });
});

Deno.test("deleteExpiredData: a result expiring with its log goes in the same pass", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    for (const stdout of ["a", "b"]) {
      await writeRun(repo, names, modelId, stdout);
    }
    const service = new ExpiringService(repo, new Set(["result", "log"]));

    const result = await service.deleteExpiredData();

    assertEquals(result.versionsDeleted, 4);
    assertEquals(result.versionsPinned, 0);
    assertEquals(await versionsOf(repo, modelId, "result"), []);
    assertEquals(await versionsOf(repo, modelId, "log"), []);
  });
});

Deno.test("deleteDataOlderThan: an aged result a newer log shows is kept, whole name or trimmed", async () => {
  await withRepo(async (repo) => {
    const whole = crypto.randomUUID();
    const trimmed = crypto.randomUUID();
    const wholeNames = shellNames();
    const trimNames = shellNames();
    for (const stdout of ["a", "b"]) {
      await repo.save(SHELL, whole, wholeNames.result, resultJson(stdout));
      await repo.save(SHELL, trimmed, trimNames.result, resultJson(stdout));
    }
    const cutoff = cutoffAfter(
      (await repo.findByName(SHELL, trimmed, "result", 2))!,
    );
    await repo.save(SHELL, trimmed, trimNames.result, resultJson("c"));
    for (
      const [modelId, names, outputs] of [
        [whole, wholeNames, ["a", "b"]],
        [trimmed, trimNames, ["a", "b", "c"]],
      ] as const
    ) {
      for (const [index, stdout] of outputs.entries()) {
        await saveLog(
          repo,
          names,
          modelId,
          await refTo(repo, modelId, index + 1, stdout),
        );
      }
    }

    const result = await new DefaultDataLifecycleService(repo, {} as never)
      .deleteDataOlderThan(cutoff, { dryRun: false, isExempt: notExempt });

    assertEquals(result.versionsDeleted, 0);
    assertEquals(result.entriesDeleted, 0);
    assertEquals(result.versionsPinned, 4);
    assertEquals(
      result.pinnedVersions?.map((p) => [p.modelId, p.dataName, p.version])
        .sort(),
      [
        [trimmed, "result", 1],
        [trimmed, "result", 2],
        [whole, "result", 1],
        [whole, "result", 2],
      ].sort(),
    );
    assertEquals(await versionsOf(repo, whole, "result"), [1, 2]);
    assertEquals(await versionsOf(repo, trimmed, "result"), [1, 2, 3]);
  });
});

Deno.test("deleteDataOlderThan: a result aged out with its log goes in the same pass", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    await writeRun(repo, names, modelId, "a");
    await writeRun(repo, names, modelId, "b");
    const cutoff = cutoffAfter(
      (await repo.findByName(SHELL, modelId, "log", 2))!,
    );

    const result = await new DefaultDataLifecycleService(repo, {} as never)
      .deleteDataOlderThan(cutoff, { dryRun: false, isExempt: notExempt });

    assertEquals(result.versionsDeleted, 4);
    assertEquals(result.versionsPinned, 0);
    assertEquals(await versionsOf(repo, modelId, "result"), []);
    assertEquals(await versionsOf(repo, modelId, "log"), []);
  });
});

Deno.test("deleteOrphanedData: an orphaned behavior's logs go first, releasing its results", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    await writeRun(repo, names, modelId, "a");
    await writeRun(repo, names, modelId, "b");

    const result = await new DefaultDataLifecycleService(repo, {} as never)
      .deleteOrphanedData({ isModelLive: () => Promise.resolve(false) });

    assertEquals(result.versionsDeleted, 4);
    assertEquals(await versionsOf(repo, modelId, "result"), []);
    assertEquals(await versionsOf(repo, modelId, "log"), []);
  });
});

Deno.test("DataDeleteService.delete: refuses a result a log shows, naming the log", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    await writeRun(repo, names, modelId, "a");
    await writeRun(repo, names, modelId, "b");
    const service = deleteService(repo, modelId);

    const byVersion = await assertRejects(
      () => service.delete("my-shell", "result", 2),
      PinnedResultError,
    );
    assertStringIncludes(byVersion.message, '"log" version 2');
    assertStringIncludes(byVersion.message, "--force");
    const byName = await assertRejects(
      () => service.delete("my-shell", "result"),
      PinnedResultError,
    );
    assertStringIncludes(byName.message, '"log" version 1');
    assertEquals(await versionsOf(repo, modelId, "result"), [1, 2]);
  });
});

Deno.test("DataDeleteService.delete: with force the result goes and its log reads as no longer stored", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const names = shellNames();
    await writeRun(repo, names, modelId, "a");

    await deleteService(repo, modelId).delete("my-shell", "result", 1, {
      force: true,
    });

    assertEquals(await versionsOf(repo, modelId, "result"), []);
    const log = (await repo.findByName(SHELL, modelId, "log", 1))!;
    const stored = (await repo.getStoredContent(SHELL, modelId, "log", 1))!;
    const error = await assertRejects(
      () => resolveLog({ type: SHELL, modelId, tags: log.tags, stored }, repo),
      ContentRefError,
    );
    assertEquals(error.reason, "missing");
    assertStringIncludes(error.message, "no longer stored");
  });
});

Deno.test("DataDeleteService.batchDelete: deleting logs and results together removes both; a pinned result alone fails", async () => {
  await withRepo(async (repo) => {
    const both = crypto.randomUUID();
    const alone = crypto.randomUUID();
    await writeRun(repo, shellNames(), both, "a");
    await writeRun(repo, shellNames(), alone, "a");

    const all = await deleteService(repo, both).batchDelete("my-shell", {
      kind: "all",
    });
    const results = await deleteService(repo, alone).batchDelete("my-shell", {
      kind: "prefix",
      value: "res",
    });

    assertEquals(all.failed, []);
    assertEquals(await versionsOf(repo, both, "result"), []);
    assertEquals(results.failed.length, 1);
    assertStringIncludes(results.failed[0].error, '"log" version 1');
    assertEquals(await versionsOf(repo, alone, "result"), [1]);
    assert(results.deleted.length === 0);
  });
});

Deno.test("PinnedResultError: is a user error", () => {
  const error = new PinnedResultError("result", 2, {
    name: "log",
    version: 2,
    ref: {} as never,
  });
  assertInstanceOf(error, Error);
  assertEquals(error.name, "PinnedResultError");
});

Deno.test("ContentRefPins: a model of another type is answered with no read at all", async () => {
  let reads = 0;
  const counted = () => {
    reads++;
    return Promise.reject(new Error("no read expected"));
  };
  const pins = new ContentRefPins({
    findByName: counted,
    listVersions: counted,
    findAllForModel: counted,
    listDataNames: counted,
  });
  const other = ModelType.create("test/plain");

  assertEquals(
    (await pins.pinnedVersions(other, "m-1", "state", [1, 2])).size,
    0,
  );
  assertEquals([...await pins.logNames(other, "m-1")], []);
  await pins.release(other, "m-1", "state", 1);
  assertEquals(reads, 0);
});

Deno.test("deleteNameKeepingPinned: given a subset of versions, a version written after it was read survives", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    const state = Data.create({
      name: "state",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", specName: "state" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    });
    const write = (i: number) =>
      repo.save(SHELL, modelId, state, new TextEncoder().encode(`{"i":${i}}`));
    await write(1);
    await write(2);
    const versions = await repo.listVersions(SHELL, modelId, "state");
    await write(3);

    const removal = await deleteNameKeepingPinned(
      repo,
      new ContentRefPins(repo),
      SHELL,
      modelId,
      "state",
      { dryRun: false, versions },
    );

    assertEquals(removal, { deleted: [1, 2], pinned: [] });
    assertEquals(await repo.listVersions(SHELL, modelId, "state"), [3]);
  });
});
