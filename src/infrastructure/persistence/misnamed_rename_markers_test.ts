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
import { join } from "@std/path";
import { Data, SOLO_NAMESPACE } from "../../domain/data/mod.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { CatalogStore } from "./catalog_store.ts";
import {
  misnamedRenameMarkersIn,
  unindexedVersions,
} from "./misnamed_rename_markers.ts";
import { renameSecondTime } from "./second_rename_test_helpers.ts";
import { FileSystemUnifiedDataRepository } from "./unified_data_repository.ts";

const TYPE = ModelType.create("@test/spec");

async function withRepo(
  fn: (f: {
    repo: FileSystemUnifiedDataRepository;
    modelId: string;
    save: (name: string) => Promise<unknown>;
    scan: () => ReturnType<typeof misnamedRenameMarkersIn>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-misnamed-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  const repo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
  const modelId = crypto.randomUUID();
  let saves = 0;
  try {
    await fn({
      repo,
      modelId,
      save: (name) =>
        repo.save(
          TYPE,
          modelId,
          Data.create({
            name,
            contentType: "text/plain",
            lifetime: "infinite",
            garbageCollection: 100,
            tags: { type: "resource", modelName: "spec" },
            ownerDefinition: { ownerType: "manual", ownerRef: "test" },
          }),
          new TextEncoder().encode(`save ${++saves}`),
        ),
      scan: async () =>
        await misnamedRenameMarkersIn(
          repo,
          await unindexedVersions(repo, catalog, SOLO_NAMESPACE),
        ),
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("misnamedRenameMarkersIn: finds the marker a second rename left, latest or not, until its version is deleted (swamp-club#6514)", async () => {
  await withRepo(async ({ repo, modelId, save, scan }) => {
    await save("old");
    await save("old");
    await repo.rename(TYPE, modelId, "old", "now");
    await renameSecondTime(repo, TYPE, modelId, "old", "copy");
    const expected = [{
      modelType: TYPE.normalized,
      modelId,
      modelName: "spec",
      storedUnder: "old",
      version: 4,
      metadataName: "now",
      renamedTo: "copy",
    }];
    assertEquals(await scan(), expected);
    await save("old");
    assertEquals(await scan(), expected);

    await repo.delete(TYPE, modelId, "old", 5);
    await repo.delete(TYPE, modelId, "old", 4);
    assertEquals(await scan(), []);
    assertEquals((await repo.findByName(TYPE, modelId, "old"))?.name, "now");
    assertEquals(
      new TextDecoder().decode(
        (await repo.getContent(TYPE, modelId, "now"))!,
      ),
      "save 2",
    );
  });
});

Deno.test("misnamedRenameMarkersIn: ordinary renames, chains, a deleted target and a name saved again are no damage", async () => {
  await withRepo(async ({ repo, modelId, save, scan }) => {
    for (const name of ["a", "x", "gone", "again"]) await save(name);
    await repo.rename(TYPE, modelId, "a", "b");
    await repo.rename(TYPE, modelId, "b", "c");
    await repo.rename(TYPE, modelId, "gone", "deleted");
    await repo.delete(TYPE, modelId, "deleted");
    await repo.rename(TYPE, modelId, "again", "once");
    await save("again");
    await repo.rename(TYPE, modelId, "again", "twice");
    assertEquals(await scan(), []);
  });
});
