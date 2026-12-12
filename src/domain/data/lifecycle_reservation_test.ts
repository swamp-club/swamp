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
import { z } from "zod";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { createResourceWriter } from "../models/data_writer.ts";
import { modelRegistry, type ResourceOutputSpec } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import { Data } from "./data.ts";
import { DataDeleteService } from "./data_delete_service.ts";
import { DataRenameService } from "./data_rename_service.ts";

const RESOURCES: Record<string, ResourceOutputSpec> = {
  item: {
    schema: z.object({}).passthrough(),
    lifetime: "infinite",
    garbageCollection: 10,
  },
};

interface Behavior {
  type: ModelType;
  id: string;
  name: string;
}

async function withBehaviors(
  fn: (ctx: {
    gated: Behavior;
    plain: Behavior;
    repo: InMemoryUnifiedDataRepository;
    remove: DataDeleteService;
    rename: DataRenameService;
  }) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const gated = {
    type: ModelType.create(`@test/gated-${suffix}`),
    id: crypto.randomUUID(),
    name: `gated-${suffix}`,
  };
  const plain = {
    type: ModelType.create(`@test/plain-${suffix}`),
    id: crypto.randomUUID(),
    name: `plain-${suffix}`,
  };
  const methods = {
    run: {
      description: "Run",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  };
  withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, () => {
    modelRegistry.register({
      type: gated.type,
      version: "2026.12.12.1",
      methods,
      lifecycle: {
        states: ["draft", "done"],
        initial: "draft",
        final: ["done"],
        transitions: { run: { from: ["draft"], to: "done" } },
      },
    });
    modelRegistry.register({
      type: plain.type,
      version: "2026.12.12.1",
      methods,
    });
  });
  const catalog = new CatalogStore(":memory:");
  const repo = new InMemoryUnifiedDataRepository(catalog);
  const definitions = {
    findByNameGlobal: (name: string) => {
      const found = [gated, plain].find((b) => b.name === name);
      return Promise.resolve(
        found
          ? { definition: { id: found.id, name: found.name }, type: found.type }
          : null,
      );
    },
    findById: () => Promise.resolve(null),
  };
  try {
    await fn({
      gated,
      plain,
      repo,
      remove: new DataDeleteService(repo, definitions as never),
      rename: new DataRenameService(repo, definitions as never),
    });
  } finally {
    modelRegistry.invalidateType(gated.type);
    modelRegistry.invalidateType(plain.type);
    catalog.close();
  }
}

function writer(repo: InMemoryUnifiedDataRepository, behavior: Behavior) {
  return createResourceWriter(repo, behavior.type, behavior.id, RESOURCES)
    .writeResource;
}

Deno.test("lifecycle reservation: a method cannot write _lifecycle or _lifecycle_intent on a lifecycle type", async () => {
  await withBehaviors(async ({ gated, repo }) => {
    for (const name of ["_lifecycle", "_lifecycle_intent"]) {
      const error = await assertRejects(() =>
        writer(repo, gated)("item", name, {})
      );
      assertStringIncludes(
        (error as Error).message,
        "reserved for the lifecycle",
      );
    }
    await writer(repo, gated)("item", "_lifecycle-copy", {});
  });
});

Deno.test("lifecycle reservation: a lifecycle-less behavior writes, deletes and renames _lifecycle as before", async () => {
  await withBehaviors(async ({ plain, repo, remove, rename }) => {
    await writer(repo, plain)("item", "_lifecycle", { a: 1 });
    await writer(repo, plain)("item", "_lifecycle_intent", { a: 1 });

    await rename.rename(plain.name, "_lifecycle", "kept");
    await remove.delete(plain.name, "_lifecycle_intent");

    assertEquals(
      (await repo.listVersions(plain.type, plain.id, "kept")).length,
      1,
    );
    assertEquals(
      await repo.listVersions(plain.type, plain.id, "_lifecycle_intent"),
      [],
    );
  });
});

Deno.test("lifecycle reservation: data delete refuses _lifecycle and data rename refuses both records of a lifecycle type", async () => {
  await withBehaviors(async ({ gated, remove, rename }) => {
    await assertRejects(
      () => remove.delete(gated.name, "_lifecycle"),
      Error,
      "cannot be changed this way",
    );
    await assertRejects(
      () => remove.previewDelete(gated.name, "_lifecycle"),
      Error,
      "cannot be changed this way",
    );
    for (const name of ["_lifecycle", "_lifecycle_intent"]) {
      await assertRejects(
        () => rename.rename(gated.name, name, "elsewhere"),
        Error,
        "cannot be changed this way",
      );
      await assertRejects(
        () => rename.rename(gated.name, "elsewhere", name),
        Error,
        "cannot be changed this way",
      );
    }
  });
});

Deno.test("lifecycle reservation: data delete refuses a lifecycle type's intent, which behavior lifecycle set repairs instead", async () => {
  await withBehaviors(async ({ gated, repo, remove }) => {
    await repo.save(
      gated.type,
      gated.id,
      Data.create({
        name: "_lifecycle_intent",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 1,
        tags: { type: "resource", specName: "_lifecycle_intent" },
        ownerDefinition: { ownerType: "model-method", ownerRef: gated.id },
      }),
      new TextEncoder().encode("{}"),
    );
    await assertRejects(
      () => remove.delete(gated.name, "_lifecycle_intent"),
      Error,
      "cannot be changed this way",
    );
    assertEquals(
      await repo.listVersions(gated.type, gated.id, "_lifecycle_intent"),
      [1],
    );
  });
});

Deno.test("lifecycle reservation: a batch delete leaves a lifecycle type's records out", async () => {
  await withBehaviors(async ({ gated, repo, remove }) => {
    await writer(repo, gated)("item", "report", {});
    // swamp's own write, which the method writers refuse
    await repo.save(
      gated.type,
      gated.id,
      Data.create({
        name: "_lifecycle",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", specName: "_lifecycle" },
        ownerDefinition: { ownerType: "model-method", ownerRef: gated.id },
      }),
      new TextEncoder().encode("{}"),
    );

    const preview = await remove.batchPreviewDelete(gated.name, {
      kind: "all",
    });
    assertEquals(preview.matchingItems.map((i) => i.dataName), ["report"]);
    await remove.batchDelete(gated.name, { kind: "all" }, { force: true });

    assertEquals(
      (await repo.listVersions(gated.type, gated.id, "_lifecycle")).length,
      1,
    );
    assertEquals(await repo.listVersions(gated.type, gated.id, "report"), []);
  });
});
