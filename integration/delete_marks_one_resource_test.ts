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

import { assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type {
  MethodDefinition,
  ModelDefinition,
} from "../src/domain/models/model.ts";
import { DefaultMethodExecutionService } from "../src/domain/models/method_execution_service.ts";
import { buildMethodContext } from "../src/domain/models/method_context.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { createExtensionCelEnvironment } from "../src/infrastructure/cel/cel_evaluator.ts";

const TYPE = ModelType.create("test/delete-one");
const State = z.object({ status: z.string() });
const spec = (description: string) => ({
  description,
  schema: State,
  lifetime: "infinite" as const,
  garbageCollection: 10,
});

const marking = (
  kind: "delete" | "action",
  ...records: [spec: string, name: string][]
): MethodDefinition => ({
  description: `marks ${records.map(([, name]) => name).join(" and ")}`,
  kind,
  arguments: z.object({}),
  execute: async (_args, context) => {
    for (const [spec, name] of records) {
      await context.writeResource!(spec, name, { status: "deleted" }, {
        lifecycle: "deleted",
      });
    }
    return {};
  },
});

const model: ModelDefinition = {
  type: TYPE,
  version: "2026.01.01.1",
  resources: { state: spec("a thing"), detail: spec("belongs to a thing") },
  methods: {
    list: {
      description: "stores three things and a detail",
      arguments: z.object({}),
      execute: async (_args, context) => {
        for (const id of ["a", "b", "c"]) {
          await context.writeResource!("state", id, {
            status: "running",
            ip: `10.0.0.${id}`,
          });
        }
        await context.writeResource!("detail", "d", { status: "running" });
        return {};
      },
    },
    create: {
      description: "stores thing a under the definition's own name",
      arguments: z.object({}),
      execute: async (_args, context) => {
        await context.writeResource!("state", "web", { status: "running" });
        return {};
      },
    },
    get: {
      description: "reads b",
      arguments: z.object({}),
      execute: async (_args, context) => {
        await context.writeResource!("state", "b", { status: "running" });
        return {};
      },
    },
    delete_a: marking("delete", ["state", "a"]),
    delete_a_twice_stored: marking("delete", ["state", "a"], ["state", "web"]),
    delete_a_with_detail: marking("delete", ["state", "a"], ["detail", "d"]),
    delete_never_stored: marking("delete", ["state", "z"]),
    sync_a_gone: marking("action", ["state", "a"]),
    delete_then_fail: {
      description: "deletes a, then fails",
      kind: "delete",
      arguments: z.object({}),
      execute: async (_args, context) => {
        await context.writeResource!("state", "a", { status: "deleted" }, {
          lifecycle: "deleted",
        });
        throw new Error("lost the connection");
      },
    },
    delete_unmarked: {
      description: "writes a's final record and does not mark it",
      kind: "delete",
      arguments: z.object({}),
      execute: async (_args, context) => {
        await context.writeResource!("state", "a", { status: "deleted" });
        return {};
      },
    },
    delete_silently: {
      description: "deletes and writes nothing",
      kind: "delete",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  },
};

async function withRepo(
  fn: (
    run: (method: string) => Promise<void>,
    live: () => Promise<string[]>,
    content: (name: string) => Promise<Record<string, unknown>>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-delete-one-test-" });
  await ensureDir(join(dir, ".swamp", "data"));
  const catalog = new CatalogStore(join(dir, ".swamp", "data", "_catalog.db"));
  try {
    catalog.markPopulated();
    const dataRepository = new FileSystemUnifiedDataRepository(
      dir,
      undefined,
      catalog,
    );
    const definitionRepository = new YamlDefinitionRepository(
      dir,
      undefined,
      undefined,
      false,
    );
    const definition = Definition.create({
      name: "things",
      typeVersion: model.version,
      methods: Object.fromEntries(
        Object.keys(model.methods).map((m) => [m, { arguments: {} }]),
      ),
    });
    await definitionRepository.save(TYPE, definition);
    const dataQueryService = new DataQueryService(catalog, dataRepository);
    await fn(
      async (methodName) => {
        await new DefaultMethodExecutionService().executeWorkflow(
          definition,
          model,
          methodName,
          buildMethodContext(
            {
              dataRepository,
              definitionRepository,
              dataQueryService,
              createCelEnvironment: createExtensionCelEnvironment,
            },
            {
              signal: new AbortController().signal,
              repoDir: dir,
              modelType: TYPE,
              modelId: definition.id,
              globalArgs: {},
              definition: {
                id: definition.id,
                name: definition.name,
                version: definition.version,
                tags: definition.tags,
              },
              methodName,
              logger: getLogger(["test", "delete-one"]),
            },
          ),
        );
      },
      async () =>
        (await dataRepository.findAllForModel(TYPE, definition.id))
          .filter((data) => data.tags["type"] === "resource" && !data.isDeleted)
          .map((data) => data.name).sort(),
      async (name) =>
        JSON.parse(new TextDecoder().decode(
          (await dataRepository.getContent(TYPE, definition.id, name))!,
        )),
    );
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      // EBUSY can fire on windows before V8 frees native sqlite handles; the
      // temp dir is ephemeral
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("delete: only the resources the method marked are deleted", async () => {
  for (
    const [method, left] of [
      ["delete_a", ["b", "c", "d", "web"]],
      ["delete_a_twice_stored", ["b", "c", "d"]],
      ["delete_a_with_detail", ["b", "c", "web"]],
      ["delete_never_stored", ["a", "b", "c", "d", "web"]],
      ["sync_a_gone", ["b", "c", "d", "web"]],
    ] as const
  ) {
    await withRepo(async (run, live) => {
      await run("create");
      await run("list");
      await run(method);
      assertEquals(await live(), [...left], method);
      await run(method);
      assertEquals(await live(), [...left], `${method}, again`);
      await run("get");
      assertEquals(await live(), [...left], `get after ${method}`);
    });
  }
});

Deno.test("delete: a marked record keeps its last known state, and says when and by what it was deleted", async () => {
  await withRepo(async (run, _live, content) => {
    await run("list");
    await run("delete_a");
    const { deletedAt, ...rest } = await content("a");
    assertEquals(rest, {
      ip: "10.0.0.a",
      status: "deleted",
      deletedByMethod: "delete_a",
    });
    assertEquals(typeof deletedAt, "string");
  });
});

Deno.test("delete: a marked resource is refused to reads once none is left, and can come back", async () => {
  await withRepo(async (run, live) => {
    await run("create");
    await run("delete_a_twice_stored");
    await assertRejects(() => run("get"), Error, "was deleted at 2");
    await run("list");
    assertEquals(await live(), ["a", "b", "c", "d"]);
  });
});

Deno.test("delete: a method that fails after marking leaves the others live", async () => {
  await withRepo(async (run, live) => {
    await run("list");
    await assertRejects(() => run("delete_then_fail"), Error, "lost the");
    assertEquals(await live(), ["b", "c", "d"]);
  });
});

Deno.test("delete: every resource is marked when the method marks none", async () => {
  for (const method of ["delete_unmarked", "delete_silently"]) {
    await withRepo(async (run, live) => {
      await run("create");
      await run("list");
      await run(method);
      assertEquals(await live(), [], method);
      await run("list");
      await run("delete_a");
      assertEquals(await live(), ["b", "c", "d"], `delete_a after ${method}`);
    });
  }
});
