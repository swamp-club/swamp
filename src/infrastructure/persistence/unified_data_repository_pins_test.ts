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
import { FileSystemUnifiedDataRepository } from "./unified_data_repository.ts";
import { CatalogStore } from "./catalog_store.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import { Data } from "../../domain/data/data.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  SHELL,
  shellNames,
  writeRun,
} from "../../domain/data/content_ref_pins_test_helpers.ts";

interface RepoOptions {
  markDirty?: MarkDirtyHook;
  writeGc?: boolean;
}

async function withRepo(
  fn: (repo: FileSystemUnifiedDataRepository) => Promise<void>,
  options: RepoOptions = {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-pins-" });
  const catalogStore = new CatalogStore(join(dir, "_catalog.db"));
  try {
    await fn(
      new FileSystemUnifiedDataRepository(
        dir,
        undefined,
        catalogStore,
        options.markDirty,
        undefined,
        undefined,
        options.writeGc ?? false,
      ),
    );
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

async function writeRuns(
  repo: FileSystemUnifiedDataRepository,
  modelId: string,
  limits: { result: number; log: number },
  count = 3,
): Promise<void> {
  const names = shellNames(limits);
  for (let i = 1; i <= count; i++) {
    await writeRun(repo, names, modelId, `output ${i}\n`.repeat(i));
  }
}

const versionsOf = (
  repo: FileSystemUnifiedDataRepository,
  modelId: string,
  name: string,
) => repo.listVersions(SHELL, modelId, name);

Deno.test("collectGarbage: a result a surviving log shows outlives its version limit", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 10 });

    const result = await repo.collectGarbage(SHELL, modelId);

    assertEquals(result.versionsRemoved, 0);
    assertEquals(result.versionsPinned, 2);
    assertEquals(result.pinnedVersions, [
      { dataName: "result", version: 1 },
      { dataName: "result", version: 2 },
    ]);
    assertEquals(await versionsOf(repo, modelId, "result"), [1, 2, 3]);
  });
});

Deno.test("collectGarbage: a log removed in the pass releases its result in the same pass", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 1 });

    const result = await repo.collectGarbage(SHELL, modelId);

    assertEquals(result.versionsRemoved, 4);
    assertEquals(result.versionsPinned, 0);
    assertEquals(await versionsOf(repo, modelId, "log"), [3]);
    assertEquals(await versionsOf(repo, modelId, "result"), [3]);
  });
});

Deno.test("collectGarbage: a log whose removal fails keeps its result", async () => {
  let failFor: string | undefined;
  const markDirty: MarkDirtyHook = (path) =>
    path !== undefined && path === failFor
      ? Promise.reject(new Error("refused"))
      : Promise.resolve();
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 1 });
    failFor = repo.getPath(SHELL, modelId, "log", 1);

    const result = await repo.collectGarbage(SHELL, modelId);

    assertEquals(await versionsOf(repo, modelId, "log"), [1, 3]);
    assertEquals(await versionsOf(repo, modelId, "result"), [1, 3]);
    assertEquals(result.versionsPinned, 1);
  }, { markDirty });
});

Deno.test("collectGarbage: a dry run counts a pinned result as kept and a released one as removed", async () => {
  await withRepo(async (repo) => {
    const pinnedModel = crypto.randomUUID();
    await writeRuns(repo, pinnedModel, { result: 1, log: 10 });
    const releasedModel = crypto.randomUUID();
    await writeRuns(repo, releasedModel, { result: 1, log: 1 });

    const pinned = await repo.collectGarbage(SHELL, pinnedModel, {
      dryRun: true,
    });
    const released = await repo.collectGarbage(SHELL, releasedModel, {
      dryRun: true,
    });

    assertEquals(pinned.versionsRemoved, 0);
    assertEquals(pinned.versionsPinned, 2);
    assertEquals(released.versionsRemoved, 4);
    assertEquals(released.versionsPinned, 0);
    assertEquals(await versionsOf(repo, releasedModel, "result"), [1, 2, 3]);
    assertEquals(await versionsOf(repo, releasedModel, "log"), [1, 2, 3]);
  });
});

Deno.test("save: write-time pruning keeps a result a surviving log shows", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 10 });

    assertEquals(await versionsOf(repo, modelId, "result"), [1, 2, 3]);
  }, { writeGc: true });
});

Deno.test("save: write-time pruning removes a result once its log is gone", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 1 });

    // each result write prunes the one before, whose log the log write before
    // it pruned
    assertEquals(await versionsOf(repo, modelId, "log"), [3]);
    assertEquals(await versionsOf(repo, modelId, "result"), [2, 3]);
  }, { writeGc: true });
});

Deno.test("collectDeclaredGarbageBatch: a pinned result counts as kept, not failed", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 10 });

    const batch = await repo.collectDeclaredGarbageBatch({
      limit: 100,
      now: Date.now(),
    });

    assertEquals(batch.failed, 0);
    assertEquals(batch.versionsRemoved, 0);
    assertEquals(batch.versionsPinned, 2);
    assertEquals(batch.cursor, undefined);
    assertEquals(await versionsOf(repo, modelId, "result"), [1, 2, 3]);
  });
});

Deno.test("collectDeclaredGarbageBatch: the log goes before its result, releasing it in the same batch", async () => {
  await withRepo(async (repo) => {
    const modelId = crypto.randomUUID();
    await writeRuns(repo, modelId, { result: 1, log: 1 });

    const batch = await repo.collectDeclaredGarbageBatch({
      limit: 100,
      now: Date.now(),
    });

    assertEquals(batch.failed, 0);
    assertEquals(batch.versionsRemoved, 4);
    assertEquals(await versionsOf(repo, modelId, "log"), [3]);
    assertEquals(await versionsOf(repo, modelId, "result"), [3]);
  });
});

/** counts the name listings a pin check starts its reads with */
class CountingRepository extends FileSystemUnifiedDataRepository {
  nameListings = 0;

  override listDataNames(type: ModelType, modelId: string) {
    this.nameListings++;
    return super.listDataNames(type, modelId);
  }
}

Deno.test("pins: a model of a type that writes no content refs prunes with no reads for pins, and a shell model still pins", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-pins-" });
  const catalogStore = new CatalogStore(join(dir, "_catalog.db"));
  try {
    const repo = new CountingRepository(
      dir,
      undefined,
      catalogStore,
      undefined,
      undefined,
      undefined,
      true,
    );
    const other = ModelType.create("test/plain");
    const modelId = crypto.randomUUID();
    const data = Data.create({
      name: "state",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 1,
      tags: { type: "resource" },
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    });
    for (let i = 0; i < 3; i++) {
      await repo.save(
        other,
        modelId,
        data,
        new TextEncoder().encode(`{"i":${i}}`),
      );
    }
    await repo.collectGarbage(other, modelId);
    assertEquals(await repo.listVersions(other, modelId, "state"), [3]);
    assertEquals(repo.nameListings, 0);

    const shellModel = crypto.randomUUID();
    await writeRuns(repo, shellModel, { result: 1, log: 10 });
    assert(repo.nameListings > 0);
    assertEquals(await versionsOf(repo, shellModel, "result"), [1, 2, 3]);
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
