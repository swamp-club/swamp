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
import type { DataOwnerTarget } from "./delete.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createDataRenameDeps,
  dataRename,
  type DataRenameDeps,
  type DataRenameEvent,
} from "./rename.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { catalogDbPath } from "../../infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native sqlite handles
      // yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function catalogDbExists(repoDir: string): Promise<boolean> {
  try {
    await Deno.lstat(catalogDbPath(repoDir));
    return true;
  } catch {
    return false;
  }
}

Deno.test(
  "createDataRenameDeps: reuses an injected data repo and opens no new catalog db",
  async () => {
    await withTempDir(async (dir) => {
      const injected = new FileSystemUnifiedDataRepository(
        dir,
        undefined,
        new CatalogStore(":memory:"),
      );
      createDataRenameDeps(dir, undefined, injected);
      assertEquals(await catalogDbExists(dir), false);
    });
  },
);

Deno.test(
  "createDataRenameDeps: opens a file-based catalog db when no repo is injected",
  async () => {
    await withTempDir(async (dir) => {
      createDataRenameDeps(dir);
      assertEquals(await catalogDbExists(dir), true);
    });
  },
);

Deno.test(
  "createDataRenameDeps: uses injectedDefinitionRepo",
  async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
    try {
      const injected = new YamlDefinitionRepository(dir);
      const deps = createDataRenameDeps(dir, undefined, undefined, injected);
      assertEquals(typeof deps.rename, "function");
    } finally {
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    }
  },
);

const OWNER_ID = "00000000-0000-4000-8000-000000000001";

function makeDeps(overrides: Partial<DataRenameDeps> = {}): DataRenameDeps {
  const found = () =>
    Promise.resolve({
      definition: Definition.create({ id: OWNER_ID, name: "my-model" }),
      type: ModelType.create("aws/s3-bucket"),
    });
  return {
    owners: {
      lookupDefinition: found,
      lookupDefinitionById: found,
      lookupDefinitionOfType: found,
    },
    rename: () =>
      Promise.resolve({
        oldName: "old-data",
        newName: "new-data",
        modelId: "def-1",
        modelName: "my-model",
        modelType: "aws/s3-bucket",
        copiedVersion: 2,
        newVersion: 3,
      }),
    ...overrides,
  };
}

Deno.test("dataRename: yields completed on successful rename", async () => {
  const deps = makeDeps();

  const events = await collect<DataRenameEvent>(
    dataRename(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      oldName: "old-data",
      newName: "new-data",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "renaming" });
  const completed = events[1] as Extract<
    DataRenameEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.oldName, "old-data");
  assertEquals(completed.data.newName, "new-data");
  assertEquals(completed.data.modelId, "def-1");
  assertEquals(completed.data.modelName, "my-model");
  assertEquals(completed.data.modelType, "aws/s3-bucket");
  assertEquals(completed.data.copiedVersion, 2);
  assertEquals(completed.data.newVersion, 3);
});

Deno.test("dataRename: yields error when names are identical", async () => {
  const deps = makeDeps();

  const events = await collect<DataRenameEvent>(
    dataRename(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      oldName: "same-name",
      newName: "same-name",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "renaming" });
  const last = events[1] as Extract<DataRenameEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("dataRename: yields error when rename service fails", async () => {
  const deps = makeDeps({
    rename: () => {
      throw new Error("Data not found");
    },
  });

  const events = await collect<DataRenameEvent>(
    dataRename(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      oldName: "old-data",
      newName: "new-data",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "renaming" });
  const last = events[1] as Extract<DataRenameEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("dataRename: renames on the owner it resolved, by id, name and type", async () => {
  const targets: DataOwnerTarget[] = [];
  const base = makeDeps();
  const deps = makeDeps({
    rename: (target, oldName, newName) => {
      targets.push(target);
      return base.rename(target, oldName, newName);
    },
  });

  const events = await collect<DataRenameEvent>(
    dataRename(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      oldName: "old-data",
      newName: "new-data",
    }),
  );

  assertEquals(events[1].kind, "completed");
  assertEquals(
    targets.map((t) => ({ ...t, modelType: t.modelType?.normalized })),
    [{
      ref: OWNER_ID,
      byId: true,
      expectedName: "my-model",
      modelType: "aws/s3-bucket",
    }],
  );
});

Deno.test("dataRename: an untyped name several types share is refused before any rename", async () => {
  let renamed = false;
  const base = makeDeps();
  const deps = makeDeps({
    owners: {
      ...base.owners,
      findSameNamedOwners: () =>
        Promise.resolve([{
          modelType: "test/other",
          modelId: "00000000-0000-4000-8000-000000000002",
          modelName: "my-model",
        }]),
    },
    rename: () => {
      renamed = true;
      return Promise.reject(new Error("never renamed"));
    },
  });

  const events = await collect<DataRenameEvent>(
    dataRename(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
      oldName: "old-data",
      newName: "new-data",
    }),
  );

  const last = events.at(-1);
  assertEquals(
    last?.kind === "error" ? last.error.code : null,
    "validation_failed",
  );
  assertEquals(renamed, false);
});
