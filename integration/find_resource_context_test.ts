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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";

import { buildMethodContext } from "../src/domain/models/method_context.ts";
import {
  InProcessExecutor,
  type MethodExecutor,
} from "../src/domain/models/in_process_executor.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { Data } from "../src/domain/data/data.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type {
  MethodContext,
  MethodDefinition,
  ModelDefinition,
} from "../src/domain/models/model.ts";
import type { FindResourceResult } from "../src/domain/data/resource_lookup.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { createExtensionCelEnvironment } from "../src/infrastructure/cel/cel_evaluator.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";

const TYPE = ModelType.create("test/find_resource_ctx");
const REF = "${{ vault.get('main', 'token') }}";

const method: MethodDefinition = {
  description: "run",
  arguments: z.object({}),
  execute: () => Promise.resolve({}),
};

const modelDef: ModelDefinition = {
  type: TYPE,
  version: "2026.01.01.1",
  globalArguments: z.object({}),
  resources: {
    run: {
      schema: z.object({ status: z.string() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    host: {
      schema: z.object({ addr: z.string() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    secret: {
      schema: z.object({ port: z.number(), ok: z.boolean() }),
      lifetime: "infinite",
      garbageCollection: 10,
      sensitiveOutput: true,
    },
  },
  methods: { run: method },
};

interface Repo {
  dataRepo: FileSystemUnifiedDataRepository;
  definitionRepo: YamlDefinitionRepository;
  dataQueryService: DataQueryService;
  repoDir: string;
}

async function withRepo(fn: (repo: Repo) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-findres-" });
  const catalogStore = new CatalogStore(
    join(repoDir, ".swamp", "data", "_catalog.db"),
  );
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    await ensureDir(join(repoDir, "models"));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalogStore,
    );
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const dataQueryService = new DataQueryService(catalogStore, dataRepo);
    await fn({ dataRepo, definitionRepo, dataQueryService, repoDir });
  } finally {
    catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

async function instance(repo: Repo, name: string): Promise<Definition> {
  const definition = Definition.create({ name, type: TYPE.normalized });
  await repo.definitionRepo.save(TYPE, definition);
  return definition;
}

async function runAs(
  repo: Repo,
  definition: Definition,
  body: (context: MethodContext) => Promise<void>,
): Promise<void> {
  const executor: MethodExecutor = {
    execute: async (_def, _m, context) => {
      await body(context);
      return {};
    },
  };
  const context = buildMethodContext(
    {
      dataRepository: repo.dataRepo,
      definitionRepository: repo.definitionRepo,
      dataQueryService: repo.dataQueryService,
      createCelEnvironment: createExtensionCelEnvironment,
    },
    {
      signal: new AbortController().signal,
      repoDir: repo.repoDir,
      modelType: TYPE,
      modelId: definition.id,
      globalArgs: {},
      definition: {
        id: definition.id,
        name: definition.name,
        version: definition.version,
        tags: definition.tags,
      },
      methodName: "run",
      logger: getLogger(["test", "findresource"]),
    },
  );
  const result = await new InProcessExecutor(
    executor,
    definition,
    method,
    modelDef,
    context,
    "run",
  ).execute({
    protocolVersion: 1,
    modelType: TYPE.normalized,
    modelId: definition.id,
    methodName: "run",
    globalArgs: {},
    methodArgs: {},
    definitionMeta: {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      tags: definition.tags,
    },
  });
  assertEquals(result.status, "success");
}

function write(spec: string, name: string, data: Record<string, unknown>) {
  return async (context: MethodContext) => {
    await context.writeResource!(spec, name, data);
  };
}

async function find(
  repo: Repo,
  as: Definition,
  spec: string,
  name: string,
): Promise<FindResourceResult> {
  let found: FindResourceResult | undefined;
  await runAs(repo, as, async (context) => {
    found = await context.findResource!({
      modelType: TYPE.normalized,
      spec,
      name,
    });
  });
  return found!;
}

async function seed(
  repo: Repo,
  owner: Definition,
  spec: string,
  name: string,
  tags: Record<string, string>,
  attributes: Record<string, unknown>,
): Promise<void> {
  await repo.dataRepo.save(
    TYPE,
    owner.id,
    Data.create({
      name,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: {
        type: "resource",
        specName: spec,
        modelName: owner.name,
        ...tags,
      },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${TYPE.normalized}:${owner.name}`,
      },
    }),
    new TextEncoder().encode(JSON.stringify(attributes)),
  );
}

Deno.test("findResource: two instances, one per spec, under one name return only the asked spec", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    const b = await instance(repo, "worker-b");
    await runAs(repo, a, write("run", "x", { status: "done" }));
    await runAs(repo, b, write("host", "x", { addr: "10.0.0.1" }));

    const result = await find(repo, a, "run", "x");
    assertEquals(result.invalid, []);
    assertEquals(result.records.length, 1);
    assertEquals(result.records[0].modelName, "worker-a");
    assertEquals(result.records[0].attributes, { status: "done" });
  });
});

Deno.test("findResource: two instances writing the same spec and name are both returned", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    const b = await instance(repo, "worker-b");
    await runAs(repo, a, write("run", "x", { status: "done" }));
    await runAs(repo, b, write("run", "x", { status: "running" }));

    const result = await find(repo, a, "run", "x");
    assertEquals(
      result.records.map((r) => r.modelName).sort(),
      ["worker-a", "worker-b"],
    );
  });
});

Deno.test("findResource: only the newest version of each match returns", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    await runAs(repo, a, write("run", "x", { status: "running" }));
    await runAs(repo, a, write("run", "x", { status: "done" }));

    const result = await find(repo, a, "run", "x");
    assertEquals(result.records.length, 1);
    assertEquals(result.records[0].version, 2);
    assertEquals(result.records[0].attributes, { status: "done" });
  });
});

Deno.test("findResource: a stored record that fails its own spec is reported beside the valid one, without throwing", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    const b = await instance(repo, "worker-b");
    // the writer only warns on a schema mismatch, so such data exists
    await runAs(repo, a, write("run", "x", { status: 7 }));
    await runAs(repo, b, write("run", "x", { status: "done" }));

    const result = await find(repo, b, "run", "x");
    assertEquals(result.records.map((r) => r.modelName), ["worker-b"]);
    assertEquals(result.invalid.map((r) => r.modelName), ["worker-a"]);
    assertEquals(result.invalid[0].issues.map((i) => i.path), [["status"]]);
  });
});

Deno.test("findResource: vaulted fields pass the check and come back unresolved", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    await seed(repo, a, "secret", "x", { "_swamp.sensitiveFields": "*" }, {
      port: REF,
      ok: REF,
    });

    const result = await find(repo, a, "secret", "x");
    assertEquals(result.invalid, []);
    assertEquals(result.records[0].attributes, { port: REF, ok: REF });
  });
});

Deno.test("findResource: a malformed sensitive-fields tag is reported, not thrown", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    await seed(repo, a, "run", "x", { "_swamp.sensitiveFields": "{bad" }, {
      status: "done",
    });

    const result = await find(repo, a, "run", "x");
    assertEquals(result.records, []);
    assertEquals(result.invalid.length, 1);
    assertEquals(result.invalid[0].issues, []);
  });
});

Deno.test("findResource: an instance whose resource was deleted is not returned", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    const b = await instance(repo, "worker-b");
    await runAs(repo, a, write("run", "x", { status: "done" }));
    await runAs(repo, b, write("run", "x", { status: "running" }));
    const [written] = (await repo.dataRepo.findAllForModel(TYPE, a.id))
      .filter((d) => d.name === "x");
    // the marker a delete method writes keeps the last known state
    await repo.dataRepo.save(
      TYPE,
      a.id,
      written.withDeletionMarker({ version: written.version + 1 }),
      new TextEncoder().encode(JSON.stringify({ status: "done" })),
    );

    const result = await find(repo, b, "run", "x");
    assertEquals(result.invalid, []);
    assertEquals(result.records.map((r) => r.modelName), ["worker-b"]);
  });
});

Deno.test("findResource: a lookup by a renamed name follows the rename, as queryData does", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    await runAs(repo, a, write("run", "x", { status: "done" }));
    await repo.dataRepo.rename(TYPE, a.id, "x", "y");

    for (const name of ["x", "y"]) {
      const result = await find(repo, a, "run", name);
      assertEquals(result.invalid, []);
      assertEquals(
        result.records.map((r) => [r.name, r.attributes]),
        [["y", { status: "done" }]],
      );
    }
  });
});

Deno.test("findResource: a file record sharing the spec and name is not a resource", async () => {
  await withRepo(async (repo) => {
    const a = await instance(repo, "worker-a");
    await seed(repo, a, "run", "x", { type: "file" }, {});

    assertEquals(await find(repo, a, "run", "x"), { records: [], invalid: [] });
  });
});
