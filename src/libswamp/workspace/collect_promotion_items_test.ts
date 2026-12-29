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
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import { UserError } from "../../domain/errors.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import type { VaultProvider } from "../../domain/vaults/vault_provider.ts";
import {
  type VaultTypeInfo,
  vaultTypeRegistry,
} from "../../domain/vaults/vault_type_registry.ts";
import "../../domain/vaults/vault_types.ts";
import { readInstalledExtensionDigest } from "../../infrastructure/persistence/installed_extension_digest_reader.ts";
import { createRepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { createLibSwampContext } from "../context.ts";
import { collect } from "../testing.ts";
import { vaultCreate, type VaultCreateDeps } from "../vaults/create.ts";
import {
  collectPromotionItems,
  createPromotionCollectionDeps,
  type PromotionCollection,
  type PromotionCollectionDeps,
  type PromotionCollectionResult,
  typesOfRegistries,
  type WorkspaceRefusals,
} from "./collect_promotion_items.ts";

const ctx = createLibSwampContext();
const SECRET = "hunter2canary";
const REFERENCE = "${{ vault.get('prod', 'token') }}";
const ID_A = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";
const ID_B = "7d1b8c44-90a2-4f3e-8a7b-1c2d3e4f5a6b";
const ID_C = "a52c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

const sensitive = () => z.string().meta({ sensitive: true });

interface Workspace {
  readonly dir: string;
  readonly localLockfilePath: string;
  write(path: string, content: string | Record<string, unknown>): Promise<void>;
  behavior(
    type: string,
    name: string,
    data?: Record<string, unknown>,
    root?: string,
  ): Promise<void>;
  workflow(
    name: string,
    task?: Record<string, unknown>,
    options?: { id?: string; path?: string },
  ): Promise<void>;
  vault(name: string, type: string): Promise<void>;
  /** puts the files on disk and gives the checksum that matches them */
  install(
    name: string,
    version: string,
    dependencies?: string[],
  ): Promise<string | null>;
  lock(
    entries: Record<string, Record<string, unknown>>,
    path?: string,
  ): Promise<void>;
  collect(
    overrides?: Partial<PromotionCollectionDeps>,
  ): Promise<PromotionCollectionResult>;
}

async function withWorkspace(
  fn: (workspace: Workspace) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_collect_" });
  const write: Workspace["write"] = async (path, content) => {
    const target = join(dir, path);
    await Deno.mkdir(dirname(target), { recursive: true });
    await Deno.writeTextFile(
      target,
      typeof content === "string" ? content : stringifyYaml(content),
    );
  };
  const lockfilePath = join(dir, "extensions/models/upstream_extensions.json");
  const localLockfilePath = join(dir, ".swamp/config/upstream_extensions.json");
  try {
    await fn({
      dir,
      localLockfilePath,
      write,
      behavior: (type, name, data = {}, root = "models") =>
        write(`${root}/${type}/${crypto.randomUUID()}.yaml`, {
          id: crypto.randomUUID(),
          name,
          version: 1,
          type,
          tags: {},
          globalArguments: {},
          methods: {},
          ...data,
        }),
      workflow: (name, task, options = {}) =>
        write(options.path ?? `workflows/workflow-${name}.yaml`, {
          id: options.id ?? crypto.randomUUID(),
          name,
          version: 1,
          jobs: [{
            name: "main",
            steps: [{
              name: "run",
              task: task ?? {
                type: "model_method",
                modelIdOrName: "dns",
                methodName: "run",
              },
            }],
          }],
        }),
      vault: (name, type) => {
        const id = crypto.randomUUID();
        return write(`vaults/${type}/${id}.yaml`, {
          id,
          name,
          type,
          config: { address: SECRET },
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      },
      install: async (name, version, dependencies = []) => {
        const root = `.swamp/pulled-extensions/${name}`;
        await write(`${root}/models/a.ts`, "export const a = 1;\n");
        await write(`${root}/manifest.yaml`, { name, version, dependencies });
        return await readInstalledExtensionDigest(join(dir, root));
      },
      lock: async (entries, path = lockfilePath) => {
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(path, JSON.stringify(entries));
      },
      collect: async (overrides = {}) => {
        const repo = createRepositoryContext({
          repoDir: dir,
          enableIndexing: false,
          workflowsDir: join(dir, "pulled-workflows"),
        });
        try {
          return await collectPromotionItems(ctx, {
            ...createPromotionCollectionDeps({
              repoDir: dir,
              lockfilePath,
              localLockfilePath,
              codeDirs: {
                sourceDirs: [join(dir, "extensions/models")],
                workflowsDir: join(dir, "extensions/workflows"),
              },
              types: typesOfRegistries(modelRegistry, vaultTypeRegistry),
              definitions: repo.definitionRepo,
              vaults: repo.vaultConfigRepo,
              ownWorkflows: repo.yamlWorkflowRepo,
              allWorkflows: repo.workflowRepo,
              ctx,
            }),
            ...overrides,
          });
        } finally {
          repo.catalogStore.close();
        }
      },
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function collected(result: PromotionCollectionResult): PromotionCollection {
  assert(result.ok, JSON.stringify(result));
  return result.collection;
}

function refused(result: PromotionCollectionResult): WorkspaceRefusals {
  assert(!result.ok, "the workspace was not refused");
  return result.refusals;
}

function keys(result: PromotionCollectionResult): string[] {
  return collected(result).local.items.map((item) => item.key).sort();
}

async function withType(
  schemas: { method?: z.ZodTypeAny; globals?: z.ZodTypeAny },
  fn: (type: string) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `test/collect-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    ...(schemas.globals ? { globalArguments: schemas.globals } : {}),
    methods: {
      run: {
        description: "",
        kind: "read",
        arguments: schemas.method ?? z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    await fn(type.normalized);
  } finally {
    modelRegistry.invalidateType(type);
  }
}

async function withVaultType(
  info: Partial<VaultTypeInfo>,
  fn: (type: string) => Promise<void>,
): Promise<void> {
  const type = `@test/vault-${crypto.randomUUID().slice(0, 8)}`;
  vaultTypeRegistry.register({
    type,
    name: "Test",
    description: "",
    isBuiltIn: false,
    createProvider: () => ({}) as VaultProvider,
    ...info,
  });
  try {
    await fn(type);
  } finally {
    vaultTypeRegistry.invalidateType(type);
  }
}

Deno.test("collectPromotionItems: an empty workspace has nothing to send", async () => {
  await withWorkspace(async ({ collect }) => {
    assertEquals(keys(await collect()), []);
  });
});

Deno.test("collectPromotionItems: collects an item of each kind with its content", async () => {
  await withType({}, async (type) => {
    await withWorkspace(
      async ({ behavior, workflow, vault, install, lock, collect }) => {
        await behavior(type, "dns", { id: ID_A });
        await workflow("deploy");
        await vault("prod", "local_encryption");
        const filesChecksum = await install("@acme/edge", "2026.01.02.1", [
          "@acme/base@^2026.01.01.1",
          "@acme/other",
        ]);
        await lock({
          "@acme/edge": {
            version: "2026.01.02.1",
            channel: "beta",
            filesChecksum,
          },
        });
        const { local, channels, refusedPaths, unresolved, computed } =
          collected(await collect());
        assertEquals(local.items.map((item) => item.key), [
          "extension:@acme/edge",
          "vault:prod",
          "behavior:dns",
          "workflow:deploy",
        ]);
        assertEquals(local.items.slice(0, 2), [
          PromotionItem.extension("@acme/edge", "2026.01.02.1"),
          PromotionItem.vault("local_encryption", "prod"),
        ]);
        assertEquals(local.items[2].content.type, type);
        assertEquals([...local.held], []);
        assertEquals([...local.dependencies], [
          ["@acme/edge", ["@acme/base", "@acme/other"]],
        ]);
        assertEquals([...channels], [["@acme/edge", "beta"]]);
        assertEquals(
          [refusedPaths.size, unresolved.size, computed.size],
          [0, 0, 0],
        );
      },
    );
  });
});

const HELD_ARGUMENTS: readonly [string, z.ZodTypeAny, unknown, string][] = [
  ["a scalar", z.object({ token: sensitive() }), SECRET, ".token"],
  [
    "an array",
    z.object({ token: z.array(sensitive()) }),
    [REFERENCE, SECRET],
    ".token[1]",
  ],
  [
    "a record",
    z.object({ token: z.record(z.string(), sensitive()) }),
    { prod: SECRET },
    ".token.prod",
  ],
];

for (const [shape, schema, value, path] of HELD_ARGUMENTS) {
  for (const place of ["global", "method"] as const) {
    Deno.test(`collectPromotionItems: a literal in ${shape} of a sensitive ${place} argument holds the behavior and names the path`, async () => {
      await withType(
        place === "global" ? { globals: schema } : { method: schema },
        async (type) => {
          await withWorkspace(async ({ behavior, collect }) => {
            await behavior(type, "dns", {
              ...(place === "global"
                ? { globalArguments: { token: value } }
                : { methods: { run: { arguments: { token: value } } } }),
            });
            await behavior(type, "plain");
            const { local, refusedPaths } = collected(await collect());
            assertEquals([...local.held], [["behavior:dns", "vault_rule"]]);
            const base = place === "global"
              ? "globalArguments"
              : "methods.run.arguments";
            assertEquals([...refusedPaths], [
              ["behavior:dns", [`${base}${path}`]],
            ]);
            assertEquals(local.items.map(({ name }) => name).sort(), [
              "dns",
              "plain",
            ]);
            assert(!JSON.stringify([...refusedPaths]).includes(SECRET));
          });
        },
      );
    });
  }
}

Deno.test("collectPromotionItems: a name a create on the server refuses holds the item and names the rule, unless another hold does", async () => {
  await withType({}, async (type) => {
    await withWorkspace(async ({ behavior, workflow, vault, collect }) => {
      await behavior(type, "dns.v2", { id: ID_A });
      await behavior(
        `@test/gone-${crypto.randomUUID().slice(0, 8)}`,
        "Upper",
        { id: ID_B },
      );
      await workflow("deploy_now");
      await vault("Prod", "local_encryption");
      const { local, nameRules } = collected(await collect());
      assertEquals(Object.fromEntries(local.held), {
        "behavior:dns.v2": "name_refused",
        "behavior:Upper": "type_not_loaded",
        "workflow:deploy_now": "name_refused",
        "vault:Prod": "name_refused",
      });
      assertEquals([...nameRules.keys()].sort(), [
        "behavior:dns.v2",
        "vault:Prod",
        "workflow:deploy_now",
      ]);
      assertStringIncludes(
        nameRules.get("workflow:deploy_now")!,
        "lowercase alphanumeric with hyphens",
      );
    });
  });
});

Deno.test("collectPromotionItems: a vault reference in a sensitive argument is not held", async () => {
  const schema = z.object({ token: sensitive() });
  await withType({ method: schema, globals: schema }, async (type) => {
    await withWorkspace(async ({ behavior, collect }) => {
      await behavior(type, "dns", {
        globalArguments: { token: REFERENCE },
        methods: { run: { arguments: { token: REFERENCE } } },
      });
      assertEquals([...collected(await collect()).local.held], []);
    });
  });
});

Deno.test("collectPromotionItems: a behavior of a type that is not loaded, or fails to load, is held", async () => {
  await withWorkspace(async ({ behavior, collect }) => {
    const type = `@test/gone-${crypto.randomUUID().slice(0, 8)}`;
    await behavior(type, "dns");
    for (
      const behaviorSchemas of [
        typesOfRegistries(modelRegistry, vaultTypeRegistry).behaviorSchemas,
        () => Promise.reject(new Error(SECRET)),
      ]
    ) {
      const { local, refusedPaths, unloadedTypes } = collected(
        await collect({
          types: {
            behaviorSchemas,
            vaultType: () => Promise.resolve(undefined),
          },
        }),
      );
      assertEquals([...local.held], [["behavior:dns", "type_not_loaded"]]);
      assertEquals([...refusedPaths], []);
      assertEquals([...unloadedTypes], [["behavior:dns", type]]);
    }
  });
});

Deno.test("collectPromotionItems: the types given decide, and not those this process has registered", async () => {
  await withType({}, async (type) => {
    await withWorkspace(async ({ behavior, collect }) => {
      await behavior(type, "dns", { globalArguments: { token: SECRET } });
      const { local } = collected(
        await collect({
          types: {
            behaviorSchemas: () =>
              Promise.resolve({
                globalArguments: z.object({ token: sensitive() }),
                methods: {},
              }),
            vaultType: () => Promise.resolve(undefined),
          },
        }),
      );
      assertEquals([...local.held], [["behavior:dns", "vault_rule"]]);
    });
  });
});

Deno.test("collectPromotionItems: a schema that throws holds the behavior and keeps nothing of its error", async () => {
  const schemas = {
    get globalArguments(): never {
      throw new Error(SECRET);
    },
    methods: {},
  };
  await withWorkspace(async ({ behavior, collect }) => {
    await behavior("test/throws", "dns");
    const { local, refusedPaths } = collected(
      await collect({
        types: {
          behaviorSchemas: () => Promise.resolve(schemas),
          vaultType: () => Promise.resolve(undefined),
        },
      }),
    );
    assertEquals([...local.held], [["behavior:dns", "type_not_loaded"]]);
    assertEquals([...refusedPaths], []);
  });
});

Deno.test("collectPromotionItems: control-plane records and auto-definitions are not collected", async () => {
  await withType({}, async (type) => {
    await withWorkspace(async ({ behavior, collect }) => {
      await behavior("swamp/grant", "grant-a");
      await behavior("@swamp/grant", "grant-b");
      await behavior("@swamp/server-token", "token-a");
      await behavior(type, "auto", {}, ".swamp/auto-definitions");
      await behavior(type, "dns");
      assertEquals(keys(await collect()), ["behavior:dns"]);
    });
  });
});

Deno.test("collectPromotionItems: what does not parse is skipped", async () => {
  await withType({}, async (type) => {
    await withWorkspace(
      async ({ behavior, workflow, vault, write, collect }) => {
        await behavior(type, "dns");
        await workflow("deploy");
        await vault("prod", "local_encryption");
        await write(`models/${type}/broken.yaml`, "name: [\n");
        await write("workflows/workflow-broken.yaml", "name: [\n");
        await write("vaults/local_encryption/broken.yaml", "name: [\n");
        assertEquals(keys(await collect()), [
          "behavior:dns",
          "vault:prod",
          "workflow:deploy",
        ]);
      },
    );
  });
});

Deno.test("collectPromotionItems: an item that fails to read is named without its error", async () => {
  await withWorkspace(async ({ collect }) => {
    const error = await assertRejects(
      () =>
        collect({
          behaviors: () =>
            Promise.resolve([{
              definition: {
                name: "dns",
                toData: () => {
                  throw new Error(SECRET);
                },
              } as never,
              type: ModelType.create("test/broken"),
            }]),
        }),
      UserError,
      'The behavior "dns" could not be read.',
    );
    assertEquals(error.cause, undefined);
  });
});

Deno.test("collectPromotionItems: reserved vaults are left out and a renamed type is its new name", async () => {
  await withWorkspace(async ({ vault, collect }) => {
    await vault("_token-secrets", "local_encryption");
    await vault("prod", "aws");
    const { local } = collected(await collect());
    assertEquals(local.items, [PromotionItem.vault("@swamp/aws-sm", "prod")]);
    assertEquals([...local.held], [["vault:prod", "type_not_loaded"]]);
  });
});

Deno.test("collectPromotionItems: a vault of a type that fails to load is held for its type", async () => {
  await withWorkspace(async ({ vault, collect }) => {
    await vault("prod", "local_encryption");
    const { local } = collected(
      await collect({
        types: {
          behaviorSchemas: () => Promise.resolve(undefined),
          vaultType: () => Promise.reject(new Error("broken bundle")),
        },
      }),
    );
    assertEquals([...local.held], [["vault:prod", "type_not_loaded"]]);
  });
});

const VAULT_TYPES: readonly [string, Partial<VaultTypeInfo>, boolean][] = [
  ["no schema", {}, false],
  ["a required field", { configSchema: z.object({ a: z.string() }) }, true],
  [
    "an optional field",
    { configSchema: z.object({ a: z.string().optional() }) },
    false,
  ],
  [
    "a defaulted field",
    { configSchema: z.object({ a: z.string().default("x") }) },
    false,
  ],
  [
    "a schema and no provider",
    {
      configSchema: z.object({ a: z.string() }),
      createProvider: undefined,
    },
    false,
  ],
  [
    "a built-in type's schema",
    { configSchema: z.object({ a: z.string() }), isBuiltIn: true },
    false,
  ],
  [
    "a schema that throws",
    {
      configSchema: z.object({}).transform(() => {
        throw new Error("schema");
      }),
    },
    true,
  ],
];

/** whether a create from a type and a name alone succeeds */
async function createsWithoutConfig(type: string): Promise<boolean> {
  const deps: VaultCreateDeps = {
    isVaultTypeLoaded: () => Promise.resolve(true),
    findRegistryConfigFields: () => Promise.resolve(null),
    resolveExtensionVaultType: () => Promise.resolve(),
    getVaultTypeInfo: (name) => vaultTypeRegistry.get(name),
    findByName: () => Promise.resolve(false),
    findLeftoverSecrets: () => Promise.resolve(undefined),
    save: () => Promise.resolve(),
    listAvailableTypes: () => [],
  };
  try {
    const events = await collect(
      vaultCreate(ctx, deps, { vaultType: type, name: "prod", repoDir: "/" }),
    );
    return events.at(-1)?.kind === "completed";
  } catch {
    return false;
  }
}

for (const [label, info, needsConfig] of VAULT_TYPES) {
  Deno.test(`collectPromotionItems: ${label} ${needsConfig ? "needs" : "needs no"} config, as a vault create without any finds`, async () => {
    await withVaultType(info, async (type) => {
      assertEquals(await createsWithoutConfig(type), !needsConfig);
      await withWorkspace(async ({ vault, collect }) => {
        await vault("prod", type);
        const { local } = collected(await collect());
        assertEquals(local.held.has("vault:prod"), needsConfig);
        assertEquals(local.items.length, 1);
      });
    });
  });
}

Deno.test("collectPromotionItems: literal step ids become names", async () => {
  await withType({}, async (type) => {
    await withWorkspace(async ({ behavior, workflow, collect }) => {
      await behavior(type, "dns", { id: ID_A });
      await workflow("child", undefined, { id: ID_B });
      await workflow("by-behavior", {
        type: "model_method",
        modelIdOrName: ID_A,
        methodName: "run",
      });
      await workflow("by-workflow", {
        type: "workflow",
        workflowIdOrName: ID_B,
      });
      const { local } = collected(await collect());
      const text = JSON.stringify(
        local.items.filter(({ name }) => name.startsWith("by-"))
          .map(({ content }) => content.jobs),
      );
      assert(text.includes('"dns"') && text.includes('"child"'), text);
      assert(!text.includes(ID_A) && !text.includes(ID_B), text);
    });
  });
});

Deno.test("collectPromotionItems: an extension workflow is not an item, and an id of one becomes its name", async () => {
  await withWorkspace(async ({ workflow, collect }) => {
    await workflow("pulled", undefined, {
      id: ID_C,
      path: "pulled-workflows/pulled.yaml",
    });
    await workflow("deploy", { type: "workflow", workflowIdOrName: ID_C });
    const result = await collect();
    assertEquals(keys(result), ["workflow:deploy"]);
    const text = JSON.stringify(collected(result).local.items[0].content);
    assert(text.includes('"pulled"') && !text.includes(ID_C), text);
  });
});

Deno.test("collectPromotionItems: a workflow whose ids do not resolve is held without an item", async () => {
  await withType({}, async (type) => {
    await withWorkspace(async ({ behavior, workflow, collect }) => {
      await behavior(type, "auto", { id: ID_A }, ".swamp/auto-definitions");
      await behavior("swamp/grant", "grant", { id: ID_B });
      for (const [name, id] of [["auto", ID_A], ["grant", ID_B]]) {
        await workflow(name, {
          type: "model_method",
          modelIdOrName: id,
          methodName: "run",
        });
      }
      await workflow("fine");
      const result = await collect();
      const { local, unresolved } = collected(result);
      assertEquals(keys(result), ["workflow:fine"]);
      assertEquals([...local.held], [
        ["workflow:auto", "unresolved_step_id"],
        ["workflow:grant", "unresolved_step_id"],
      ]);
      assertEquals(unresolved.get("workflow:auto"), [{
        job: "main",
        step: "run",
        field: "modelIdOrName",
        value: ID_A,
        reason: "not_found",
      }]);
    });
  });
});

Deno.test("collectPromotionItems: an id computed by an expression is kept and reported", async () => {
  await withWorkspace(async ({ workflow, collect }) => {
    await workflow("deploy", {
      type: "model_method",
      modelIdOrName: "${{ inputs.target }}",
      methodName: "run",
    });
    const { local, computed } = collected(await collect());
    assertEquals(local.items.length, 1);
    assertEquals(
      computed.get("workflow:deploy")?.map(({ value }) => value),
      ["${{ inputs.target }}"],
    );
  });
});

Deno.test("collectPromotionItems: duplicated names refuse the workspace, each named once", async () => {
  await withType({}, async (type) => {
    await withWorkspace(
      async ({ behavior, workflow, vault, collect }) => {
        for (let i = 0; i < 3; i++) await behavior(type, "dns");
        await behavior("other/type", "dns");
        await workflow("deploy");
        await workflow("deploy", undefined, {
          path: "workflows/workflow-copy.yaml",
        });
        await vault("prod", "local_encryption");
        await vault("prod", "@acme/other");
        assertEquals(refused(await collect()).duplicated, [
          { kind: "vault", name: "prod" },
          { kind: "behavior", name: "dns" },
          { kind: "workflow", name: "deploy" },
        ]);
      },
    );
  });
});

Deno.test("collectPromotionItems: a name shared with a control-plane record or across kinds is not a duplicate", async () => {
  await withType({}, async (type) => {
    await withWorkspace(
      async ({ behavior, workflow, vault, collect }) => {
        await behavior(type, "prod");
        await behavior("swamp/grant", "prod");
        await workflow("prod");
        await vault("prod", "local_encryption");
        assertEquals(keys(await collect()).length, 3);
      },
    );
  });
});

Deno.test("collectPromotionItems: local code refuses the workspace, beside every other refusal", async () => {
  await withWorkspace(async ({ write, vault, lock, collect }) => {
    await write("extensions/models/dns.ts", "export {};\n");
    await write("extensions/workflows/a.yaml", "jobs: []\n");
    await write(".swamp-sources.yaml", "sources:\n  - path: ../ext\n");
    await vault("prod", "local_encryption");
    await vault("prod", "@acme/other");
    await lock({ "@acme/edge": { version: "2026.01.02.1" } });
    const { extensions, localCode, duplicated } = refused(await collect());
    assertEquals(localCode.files.length, 2);
    assertEquals(localCode.mounts, ["../ext"]);
    assertEquals(duplicated.length, 1);
    assertEquals(extensions.length, 1);
  });
});

Deno.test("collectPromotionItems: a refused workspace loads no type", async () => {
  await withWorkspace(async ({ write, behavior, vault, collect }) => {
    await write("extensions/models/dns.ts", "export {};\n");
    await behavior("test/any", "dns");
    await vault("prod", "local_encryption");
    const unused = () => {
      throw new Error("loaded a type");
    };
    refused(
      await collect({ types: { behaviorSchemas: unused, vaultType: unused } }),
    );
  });
});

Deno.test("collectPromotionItems: a missing checksum, an edit, a constraint, another version on disk and a name outside the root are refused and named", async () => {
  await withWorkspace(async ({ dir, install, lock, write, collect }) => {
    const version = "2026.01.02.1";
    const edited = await install("@acme/edited", version);
    await write(".swamp/pulled-extensions/@acme/edited/models/a.ts", "edit\n");
    await install("@acme/unchecked", version);
    const ranged = await install("@acme/ranged", version);
    const other = await install("@acme/other", "2026.01.01.1");
    const fine = await install("@acme/fine", version);
    await write("outside/models/a.ts", "export {};\n");
    await lock({
      "@acme/edited": { version, filesChecksum: edited },
      "@acme/unchecked": { version },
      "@acme/absent": { version, filesChecksum: fine },
      "@acme/ranged": { version: "^2026.01.01.1", filesChecksum: ranged },
      "@acme/blank": { version: " ", filesChecksum: fine },
      "@acme/other": { version, filesChecksum: other },
      "@acme/fine": { version, filesChecksum: fine },
      "../../outside": {
        version,
        filesChecksum: await readInstalledExtensionDigest(join(dir, "outside")),
      },
    });
    const reasons = new Map(
      refused(await collect()).extensions.map(({ name, reason }) => [
        name,
        reason,
      ]),
    );
    assertEquals(
      reasons,
      new Map([
        ["../../outside", "no-anchor"],
        ["@acme/absent", "no-anchor"],
        ["@acme/blank", "no-exact-version"],
        ["@acme/edited", "mismatch"],
        ["@acme/other", "other-version-on-disk"],
        ["@acme/ranged", "no-exact-version"],
        ["@acme/unchecked", "no-anchor"],
      ]),
    );
  });
});

Deno.test("collectPromotionItems: an auto-resolved extension is checked against the lockfile that holds it", async () => {
  await withWorkspace(
    async ({ install, lock, localLockfilePath, write, collect }) => {
      const version = "2026.01.02.1";
      const filesChecksum = await install("@acme/auto", version);
      await lock(
        { "@acme/auto": { version, filesChecksum } },
        localLockfilePath,
      );
      const { local, channels } = collected(await collect());
      assertEquals(local.items, [
        PromotionItem.extension("@acme/auto", version),
      ]);
      assertEquals([...channels], []);
      await write(".swamp/pulled-extensions/@acme/auto/models/a.ts", "edit\n");
      assertEquals(refused(await collect()).extensions, [
        { name: "@acme/auto", reason: "mismatch" },
      ]);
    },
  );
});

Deno.test("collectPromotionItems: a recorded channel that is no channel is dropped", async () => {
  await withWorkspace(async ({ install, lock, collect }) => {
    const version = "2026.01.02.1";
    const filesChecksum = await install("@acme/edge", version);
    await lock({
      "@acme/edge": { version, filesChecksum, channel: "\u001b[31mnightly" },
    });
    assertEquals([...collected(await collect()).channels], []);
  });
});
