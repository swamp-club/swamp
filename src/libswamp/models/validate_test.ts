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
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createModelValidateDeps,
  isModelValidateAllData,
  modelValidate,
  type ModelValidateData,
  type ModelValidateDeps,
  type ModelValidateEvent,
} from "./validate.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { catalogDbPath } from "../../infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { join } from "@std/path";
import { z } from "zod";
import {
  defineModel,
  type ModelDefinition,
} from "../../domain/models/model.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // best-effort: EBUSY can fire when V8 has not GC'd native sqlite handles
      // yet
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
  "createModelValidateDeps: reuses an injected store and opens no new catalog db",
  async () => {
    await withTempDir(async (dir) => {
      const injected = new FileSystemUnifiedDataRepository(
        dir,
        undefined,
        new CatalogStore(":memory:"),
      );
      createModelValidateDeps(
        dir,
        undefined,
        undefined,
        injected,
        new CatalogStore(":memory:"),
      );
      assertEquals(await catalogDbExists(dir), false);
    });
  },
);

Deno.test(
  "createModelValidateDeps: opens a file-based catalog db when no store is injected",
  async () => {
    await withTempDir(async (dir) => {
      createModelValidateDeps(dir);
      assertEquals(await catalogDbExists(dir), true);
    });
  },
);

Deno.test(
  "createModelValidateDeps: isAutoDefinition compares IDs, not only names",
  async () => {
    await withTempDir(async (dir) => {
      const type = ModelType.create("aws/ec2");
      const authored = Definition.create({ name: "shared", version: 1 });
      const auto = Definition.create({ name: "shared", version: 1 });
      const autoOnly = Definition.create({ name: "auto-only", version: 1 });
      await new YamlDefinitionRepository(dir).save(type, authored);
      const autoRepo = new YamlDefinitionRepository(
        dir,
        undefined,
        join(dir, ".swamp", "auto-definitions"),
        false,
      );
      await autoRepo.save(type, auto);
      await autoRepo.save(type, autoOnly);

      const store = new CatalogStore(":memory:");
      try {
        const deps = createModelValidateDeps(
          dir,
          undefined,
          undefined,
          new FileSystemUnifiedDataRepository(dir, undefined, store),
          store,
        );
        assertEquals(await deps.isAutoDefinition(authored, type), false);
        // Reached by UUID while models/ holds another "shared".
        assertEquals(await deps.isAutoDefinition(auto, type), true);
        assertEquals(await deps.isAutoDefinition(autoOnly, type), true);
      } finally {
        store.close();
      }
    });
  },
);

Deno.test(
  "createModelValidateDeps: validateModel refuses a literal sensitive global argument (swamp-club#3555)",
  async () => {
    await withTempDir(async (dir) => {
      const type = ModelType.create("test/sensitive-validate");
      const modelDef: ModelDefinition = defineModel({
        type,
        version: "2026.01.01.1",
        globalArguments: z.object({
          token: z.string().meta({ sensitive: true }).optional(),
        }),
        methods: {
          run: {
            description: "Run",
            arguments: z.object({}),
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        },
      });
      const definition = Definition.create({
        name: "hand-edited",
        globalArguments: { token: "GLOBAL-CANARY" },
      });
      const store = new CatalogStore(":memory:");
      try {
        const deps = createModelValidateDeps(
          dir,
          undefined,
          undefined,
          new FileSystemUnifiedDataRepository(dir, undefined, store),
          store,
        );
        const { results } = await deps.validateModel(
          definition,
          modelDef,
          type,
        );
        const globalResult = results.find((r) => r.name === "Global arguments");
        assertEquals(globalResult?.passed, false);
        assertStringIncludes(globalResult?.error ?? "", "'token'");
      } finally {
        store.close();
      }
    });
  },
);

Deno.test(
  "createModelValidateDeps: --method validates as a run of that method, without it every method (swamp-club#3726)",
  async () => {
    await withTempDir(async (dir) => {
      const type = ModelType.create("test/method-validate");
      const method = {
        description: "Run",
        arguments: z.object({ run: z.string() }),
        execute: () => Promise.resolve({ dataHandles: [] }),
      };
      const modelDef: ModelDefinition = defineModel({
        type,
        version: "2026.01.01.1",
        methods: { execute: method, third: method },
      });
      const definition = Definition.create({
        name: "c",
        methods: {
          execute: { arguments: { run: "echo ok" } },
          third: {
            arguments: {
              run: "echo ${{ dyn(vault).get('default', 'token') }}",
            },
          },
        },
      });
      const store = new CatalogStore(":memory:");
      try {
        const expressionPaths = async (method?: string) => {
          const deps = createModelValidateDeps(
            dir,
            { method },
            undefined,
            new FileSystemUnifiedDataRepository(dir, undefined, store),
            store,
          );
          const { results } = await deps.validateModel(
            definition,
            modelDef,
            type,
          );
          return results.find((r) => r.name === "Expression paths");
        };
        assertEquals((await expressionPaths("execute"))?.passed, true);
        for (const unscoped of [undefined, "bogus"]) {
          const result = await expressionPaths(unscoped);
          assertEquals(result?.passed, false, String(unscoped));
          assertStringIncludes(
            result?.error ?? "",
            'at "methods.third.arguments.run"',
          );
        }
      } finally {
        store.close();
      }
    });
  },
);

Deno.test("createModelValidateDeps: a data.query() that fails on any data fails Expression paths, one built at run time does not", async () => {
  await withTempDir(async (dir) => {
    const type = ModelType.create("test/query-validate");
    const modelDef: ModelDefinition = defineModel({
      type,
      version: "2026.01.01.1",
      methods: {
        execute: {
          description: "Run",
          arguments: z.object({ run: z.string() }),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
    const store = new CatalogStore(":memory:");
    try {
      const deps = createModelValidateDeps(
        dir,
        undefined,
        undefined,
        new FileSystemUnifiedDataRepository(dir, undefined, store),
        store,
      );
      const expressionPaths = async (run: string) => {
        const { results } = await deps.validateModel(
          Definition.create({
            name: "c",
            methods: { execute: { arguments: { run } } },
          }),
          modelDef,
          type,
        );
        return results.find((r) => r.name === "Expression paths");
      };
      const refused = await expressionPaths(
        "${{ data.query('name == 5').size() }}",
      );
      assertEquals(refused?.passed, false);
      assertStringIncludes(
        refused?.error ?? "",
        'at "methods.execute.arguments.run" fails whatever data it reads: ' +
          "Invalid query predicate: no such overload: string == int",
      );
      const built = await expressionPaths(
        "${{ data.query('name == ' + self.name).size() }}",
      );
      assertEquals(built?.passed, true, built?.error);
    } finally {
      store.close();
    }
  });
});

function makeDeps(
  overrides?: Partial<ModelValidateDeps>,
): ModelValidateDeps {
  const definition = Definition.create({
    id: "00000000-0000-4000-8000-000000000001",
    name: "my-model",
    version: 1,
  });
  const modelType = ModelType.create("aws/ec2");
  return {
    lookupDefinition: () => Promise.resolve({ definition, type: modelType }),
    findAllDefinitions: () =>
      Promise.resolve([{ definition, type: modelType }]),
    isAutoDefinition: () => Promise.resolve(false),
    resolveModelType: () => Promise.resolve({}),
    validateModel: () =>
      Promise.resolve({
        results: [
          { name: "schema", passed: true },
          { name: "refs", passed: true },
        ],
        warnings: [],
      }),
    ...overrides,
  };
}

Deno.test("modelValidate single model yields completed with passed=true", async () => {
  const deps = makeDeps();
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as ModelValidateData;
  assertEquals(data.passed, true);
  assertEquals(data.validations.length, 2);
});

Deno.test("modelValidate single model yields completed with passed=false", async () => {
  const deps = makeDeps({
    validateModel: () =>
      Promise.resolve({
        results: [
          { name: "schema", passed: false, error: "invalid field" },
        ],
        warnings: [],
      }),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
    }),
  );

  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as ModelValidateData;
  assertEquals(data.passed, false);
});

Deno.test("modelValidate all models yields aggregate results", async () => {
  const deps = makeDeps();
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {}),
  );

  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  assertEquals(isModelValidateAllData(completed.data), true);
});

Deno.test("modelValidate yields error when model not found", async () => {
  const deps = makeDeps({
    lookupDefinition: () => Promise.resolve(null),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "missing",
    }),
  );

  assertEquals(events[1].kind, "error");
});

Deno.test("modelValidate all yields error when no models exist", async () => {
  const deps = makeDeps({
    findAllDefinitions: () => Promise.resolve([]),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {}),
  );

  assertEquals(events[1].kind, "error");
});

Deno.test("modelValidate single model resolves all model types for cross-type references", async () => {
  const targetType = ModelType.create("@keeb/mms/dedup");
  const otherType = ModelType.create("@keeb/mms/organizer");
  const targetDef = Definition.create({
    id: "00000000-0000-4000-8000-000000000001",
    name: "dedup",
    version: 1,
  });
  const otherDef = Definition.create({
    id: "00000000-0000-4000-8000-000000000002",
    name: "organizer",
    version: 1,
  });

  const resolvedTypes: string[] = [];
  const deps = makeDeps({
    lookupDefinition: () =>
      Promise.resolve({ definition: targetDef, type: targetType }),
    findAllDefinitions: () =>
      Promise.resolve([
        { definition: targetDef, type: targetType },
        { definition: otherDef, type: otherType },
      ]),
    resolveModelType: (type) => {
      resolvedTypes.push(type.normalized);
      return Promise.resolve({});
    },
  });

  await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "dedup",
    }),
  );

  assertEquals(resolvedTypes.includes(targetType.normalized), true);
  assertEquals(resolvedTypes.includes(otherType.normalized), true);
});

Deno.test("modelValidate single model propagates warnings", async () => {
  const deps = makeDeps({
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "schema", passed: true }],
        warnings: [
          {
            name: "Environment variables detected",
            message: "Data stored under this model will vary",
            envVars: [
              { path: "globalArguments.baseUrl", envVar: "BASE_URL" },
            ],
          },
        ],
      }),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
    }),
  );

  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as ModelValidateData;
  assertEquals(data.passed, true);
  assertEquals(data.warnings.length, 1);
  assertEquals(data.warnings[0].name, "Environment variables detected");
  assertEquals(data.warnings[0].envVars?.length, 1);
  assertEquals(data.warnings[0].envVars?.[0].envVar, "BASE_URL");
});

Deno.test("modelValidate single model propagates the secret references of an unchecked-references warning and still passes", async () => {
  const reference = {
    location: "globalArguments.apiKey:1:1",
    vaultName: "demo",
    key: "some-item",
    reason: "1Password CLI (op) is not installed or not in PATH.",
  };
  const deps = makeDeps({
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "Check: api-key-configured", passed: true }],
        warnings: [{
          name: "Secret references not checked",
          message: "The vault could not be reached to check these references.",
          secretReferences: [reference],
        }],
      }),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: "my-model",
    }),
  );

  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as ModelValidateData;
  assertEquals(data.passed, true);
  assertEquals(data.warnings[0].secretReferences, [reference]);
});

async function validateSingleData(
  overrides: Partial<ModelValidateDeps>,
): Promise<ModelValidateData> {
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), makeDeps(overrides), {
      modelIdOrName: "my-model",
    }),
  );
  const completed = events.at(-1) as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  return completed.data as ModelValidateData;
}

Deno.test("modelValidate single auto-definition with a failed check adds the Auto-definition note", async () => {
  const data = await validateSingleData({
    isAutoDefinition: () => Promise.resolve(true),
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "Expression paths", passed: false, error: "x" }],
        warnings: [],
      }),
  });
  assertEquals(data.passed, false);
  assertEquals(data.warnings.map((w) => w.name), ["Auto-definition"]);
  assertStringIncludes(data.warnings[0].message, "evaluation produced");
});

Deno.test("modelValidate single auto-definition with a warning adds the Auto-definition note", async () => {
  const data = await validateSingleData({
    isAutoDefinition: () => Promise.resolve(true),
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "Expression paths", passed: true }],
        warnings: [{ name: "Template syntax passed through", message: "m" }],
      }),
  });
  assertEquals(data.warnings.map((w) => w.name), [
    "Template syntax passed through",
    "Auto-definition",
  ]);
});

Deno.test("modelValidate clean auto-definition gets no Auto-definition note", async () => {
  const data = await validateSingleData({
    isAutoDefinition: () => Promise.resolve(true),
  });
  assertEquals(data.passed, true);
  assertEquals(data.warnings, []);
});

Deno.test("modelValidate single models/ definition gets no Auto-definition note", async () => {
  const data = await validateSingleData({
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "Expression paths", passed: false, error: "x" }],
        warnings: [],
      }),
  });
  assertEquals(data.warnings, []);
});

Deno.test("modelValidate all models never adds the Auto-definition note", async () => {
  const deps = makeDeps({
    isAutoDefinition: () => Promise.resolve(true),
    validateModel: () =>
      Promise.resolve({
        results: [{ name: "Expression paths", passed: false, error: "x" }],
        warnings: [],
      }),
  });
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {}),
  );
  const completed = events.at(-1) as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  const data = completed.data;
  if (!isModelValidateAllData(data)) {
    throw new Error("expected all-models data");
  }
  assertEquals(data.models[0].warnings, []);
});

Deno.test("modelValidate passes the entries of a failed Expression paths check through (swamp-club#2493)", async () => {
  const expressionErrors = [{
    expression: "{{self.name}}",
    error: 'Expression uses {{...}} instead of ${{...}} at "globalArguments.x"',
    suggestion: 'Add "$" prefix: ${{...}}.',
    remedy: "shared remedy",
  }];
  const data = await validateSingleData({
    validateModel: () =>
      Promise.resolve({
        results: [{
          name: "Expression paths",
          passed: false,
          error: "x",
          expressionErrors,
        }],
        warnings: [],
      }),
  });
  assertEquals(data.validations[0].expressionErrors, expressionErrors);
});

Deno.test("modelValidate: byId resolves through lookupDefinitionById, never the name-first lookup", async () => {
  const id = crypto.randomUUID();
  const calls: string[] = [];
  const deps = makeDeps({
    lookupDefinition: (idOrName) => {
      calls.push(`name:${idOrName}`);
      return Promise.reject(new Error("name-first lookup must not be used"));
    },
    lookupDefinitionById: (lookupId) => {
      calls.push(`id:${lookupId}`);
      return Promise.resolve({
        definition: Definition.create({
          id: lookupId,
          name: "by-id-model",
          version: 1,
        }),
        type: ModelType.create("aws/ec2"),
      });
    },
  });

  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      modelIdOrName: id,
      byId: true,
    }),
  );

  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  const data = completed.data as ModelValidateData;
  assertEquals(data.modelId, id);
  assertEquals(data.modelName, "by-id-model");
  assertEquals(calls, [`id:${id}`]);
});

Deno.test("modelValidate: byId without lookupDefinitionById fails instead of falling back to name lookup", async () => {
  let nameLookups = 0;
  const fallback = makeDeps();
  const deps = makeDeps({
    lookupDefinition: (idOrName) => {
      nameLookups++;
      return fallback.lookupDefinition(idOrName);
    },
  });

  await assertRejects(
    () =>
      collect<ModelValidateEvent>(
        modelValidate(createLibSwampContext(), deps, {
          modelIdOrName: crypto.randomUUID(),
          byId: true,
        }),
      ),
    Error,
    "none is wired",
  );
  assertEquals(nameLookups, 0);
});

Deno.test("modelValidate all with include validates and reports only accepted models, resolving every type", async () => {
  const a = Definition.create({ name: "keep", version: 1 });
  const b = Definition.create({ name: "skip", version: 1 });
  const typeA = ModelType.create("aws/ec2");
  const typeB = ModelType.create("aws/s3");
  const resolved: string[] = [];
  const validated: string[] = [];
  const deps = makeDeps({
    findAllDefinitions: () =>
      Promise.resolve([
        { definition: a, type: typeA },
        { definition: b, type: typeB },
      ]),
    resolveModelType: (type) => {
      resolved.push(type.normalized);
      return Promise.resolve({});
    },
    validateModel: (definition) => {
      validated.push(definition.name);
      return Promise.resolve({ results: [], warnings: [] });
    },
  });

  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), deps, {
      include: ({ definition }) => definition.name === "keep",
    }),
  );

  const completed = events[1] as Extract<
    ModelValidateEvent,
    { kind: "completed" }
  >;
  assertEquals(isModelValidateAllData(completed.data), true);
  if (!isModelValidateAllData(completed.data)) return;
  assertEquals(completed.data.models.map((m) => m.modelName), ["keep"]);
  assertEquals(validated, ["keep"]);
  assertEquals(resolved, ["aws/ec2", "aws/s3"]);
});

Deno.test("modelValidate all with include that accepts nothing reports no models", async () => {
  const events = await collect<ModelValidateEvent>(
    modelValidate(createLibSwampContext(), makeDeps(), {
      include: () => false,
    }),
  );

  assertEquals(events[1].kind, "error");
});

Deno.test(
  "createModelValidateDeps: reports Secret usage with the definition file and location by default",
  async () => {
    await withTempDir(async (dir) => {
      const type = ModelType.create("test/typed-validate");
      const modelDef: ModelDefinition = defineModel({
        type,
        version: "2026.10.21.1",
        globalArguments: z.object({ token: z.string() }),
        methods: {
          create: {
            description: "Create",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
      });
      const definition = Definition.create({
        name: "typed-validate",
        globalArguments: { token: "${{ vault.get('v', 'k') == 'x' }}" },
      });
      await new YamlDefinitionRepository(dir).save(type, definition);
      const store = new CatalogStore(":memory:");
      try {
        const typed = createModelValidateDeps(
          dir,
          {},
          undefined,
          new FileSystemUnifiedDataRepository(dir, undefined, store),
          store,
        );
        const { results } = await typed.validateModel(
          definition,
          modelDef,
          type,
        );
        const usage = results.find((r) => r.name === "Secret usage");
        assertEquals(usage?.passed, false);
        assertStringIncludes(
          usage?.error ?? "",
          "secret_operation_unsupported",
        );
        assertStringIncludes(usage?.error ?? "", "Secret == string");
        assertStringIncludes(
          usage?.error ?? "",
          `${join(dir, "models")}`,
        );
        assertStringIncludes(usage?.error ?? "", "globalArguments.token:1:1");
        for (
          const [value, passed] of [
            ['prefix:${{ {"token": vault.get("default", "token")} }}', false],
            ['${{ [vault.get("default", "token")] }} suffix', false],
            ['${{ {"token": vault.get("default", "token")} }}', true],
            ['prefix:${{ vault.get("default", "token") }}', true],
          ] as const
        ) {
          const interpolated = Definition.create({
            name: "interpolated",
            globalArguments: { token: value },
            methods: { create: { arguments: { env: { TOKEN: value } } } },
          });
          const outcome = await typed.validateModel(
            interpolated,
            modelDef,
            type,
          );
          const usage = outcome.results.find((r) => r.name === "Secret usage");
          assertEquals(usage?.passed, passed, value);
          if (!passed) {
            assertStringIncludes(
              usage?.error ?? "",
              "secret_operation_unsupported",
            );
            assertStringIncludes(usage?.error ?? "", "globalArguments.token:");
            assertStringIncludes(
              usage?.error ?? "",
              "methods.create.arguments.env.TOKEN:",
            );
          }
        }
      } finally {
        store.close();
      }
    });
  },
);

Deno.test(
  "createModelValidateDeps: validateModel fails an absent required global argument in models/ but not in an auto-definition",
  async () => {
    await withTempDir(async (dir) => {
      const type = ModelType.create(
        `test/required-globals-${crypto.randomUUID()}`,
      );
      const modelDef: ModelDefinition = defineModel({
        type,
        version: "2026.12.05.1",
        globalArguments: z.object({ host: z.string(), user: z.string() }),
        methods: {
          listVms: {
            description: "List every VM",
            arguments: z.object({}),
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        },
      });
      const authored = Definition.create({
        name: "pve",
        globalArguments: { user: "root@pam" },
      });
      const auto = Definition.create({
        name: "pve-direct",
        globalArguments: { user: "root@pam" },
      });
      await new YamlDefinitionRepository(dir).save(type, authored);
      await new YamlDefinitionRepository(
        dir,
        undefined,
        join(dir, ".swamp", "auto-definitions"),
        false,
      ).save(type, auto);

      const store = new CatalogStore(":memory:");
      try {
        const deps = createModelValidateDeps(
          dir,
          undefined,
          undefined,
          new FileSystemUnifiedDataRepository(dir, undefined, store),
          store,
        );
        const authoredResult = (await deps.validateModel(
          authored,
          modelDef,
          type,
        )).results.find((r) => r.name === "Global arguments");
        assertEquals(authoredResult?.passed, false);
        assertStringIncludes(
          authoredResult?.error ?? "",
          'expected string, received undefined at "host"',
        );

        const autoResult = (await deps.validateModel(auto, modelDef, type))
          .results.find((r) => r.name === "Global arguments");
        assertEquals(autoResult?.passed, true);
      } finally {
        store.close();
      }
    });
  },
);
