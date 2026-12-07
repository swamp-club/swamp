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
import { findOrphanedOwners } from "./orphaned_owners.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import "../../domain/models/models.ts";

const TYPE = ModelType.create("command/shell");
const LOST = "46407732-d828-4573-a35b-d95c86faa7ef";

async function withRepo(
  fn: (
    repo: YamlDefinitionRepository,
    autoRepo: YamlDefinitionRepository,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-orphan-test-" });
  try {
    const autoDir = join(dir, "auto-definitions");
    await fn(
      new YamlDefinitionRepository(
        dir,
        undefined,
        join(dir, "models"),
        autoDir,
      ),
      new YamlDefinitionRepository(dir, undefined, autoDir, false),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function recorded(owners: RecordedDataOwner[]) {
  return () => Promise.resolve(owners);
}

Deno.test("findOrphanedOwners: data under a name whose id no definition holds is orphaned", async () => {
  await withRepo(async (repo) => {
    const orphaned = await findOrphanedOwners(
      repo,
      recorded([{
        modelType: TYPE.normalized,
        modelId: LOST,
        modelName: "item-1",
      }]),
      "item-1",
      TYPE.normalized,
    );
    assertEquals(orphaned.map((o) => o.modelId), [LOST]);
  });
});

Deno.test("findOrphanedOwners: a renamed behavior keeps its id and is no orphan", async () => {
  await withRepo(async (repo, autoRepo) => {
    const renamed = Definition.create({
      name: "item-2",
      type: TYPE.normalized,
    });
    await autoRepo.save(TYPE, renamed);
    const orphaned = await findOrphanedOwners(
      repo,
      recorded([{
        modelType: TYPE.normalized,
        modelId: renamed.id,
        modelName: "item-1",
      }]),
      "item-1",
    );
    assertEquals(orphaned, []);
  });
});

Deno.test("findOrphanedOwners: another type's data or an unrelated row is left out", async () => {
  await withRepo(async (repo) => {
    const orphaned = await findOrphanedOwners(
      repo,
      recorded([
        { modelType: "other/type", modelId: LOST, modelName: "item-1" },
        {
          modelType: TYPE.normalized,
          modelId: "5ba68ae4-0a0e-4263-843f-cf2ef42c21e6",
          modelName: "item-7",
        },
      ]),
      "item-1",
      TYPE.normalized,
    );
    assertEquals(orphaned, []);
  });
});
