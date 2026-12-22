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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { createDirectTypeResolver } from "../src/cli/direct_type_resolver.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import {
  detachExtensionSources,
  getExtensionMemberCollisions,
  modelKindAdapter,
  removeAttachedExtensionsForType,
} from "../src/domain/extensions/model_kind_adapter.ts";
import { ModelResolver } from "../src/domain/expressions/model_resolver.ts";
import { readLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { RunSensitiveValues } from "../src/domain/secrets/mod.ts";
import { CelEvaluator } from "../src/infrastructure/cel/cel_evaluator.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createModelGetDeps, modelGet } from "../src/libswamp/models/get.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createTypeDescribeDeps,
  typeDescribe,
} from "../src/libswamp/types/describe.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

// sources import nothing, so a copy stands in for the loader's bundle
const copyingBundler = async (_cmd: string, args: string[]) => {
  const out = args[args.indexOf("-o") + 1];
  await Deno.writeTextFile(out, await Deno.readTextFile(args[args.length - 1]));
  return { stdout: "", stderr: "", code: 0 };
};

function typeSource(type: string): string {
  return `const { z } = globalThis.__swamp_zod;
export const model = {
  type: "${type}",
  version: "2026.12.13.1",
  globalArguments: z.object({}),
  resources: {},
  methods: {
    submit: { description: "Submit", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
    approve: { description: "Approve", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
  },
};
`;
}

function attachSource(
  types: string | string[],
  select?: { name?: string; tags?: Record<string, string> },
  first = "draft",
  adopted?: string,
): string {
  return `export const extension = {
  type: ${JSON.stringify(types)},${
    select === undefined ? "" : `\n  select: ${JSON.stringify(select)},`
  }
  lifecycle: {
    states: ["${first}", "in_review", "approved"],
    initial: "${first}",
    final: ["approved"],${
    adopted === undefined ? "" : `\n    adopt: () => "${adopted}",`
  }
    transitions: {
      submit: { from: ["${first}"], to: "in_review" },
      approve: { from: ["in_review"], to: "approved" },
    },
  },
};
`;
}

interface Repo {
  dir: string;
  modelsDir: string;
  types: [ModelType, ModelType];
  catalog: ExtensionCatalogStore;
  lockfilePath: string;
}

async function openCommand(repo: Repo): Promise<void> {
  for (const type of repo.types) {
    modelRegistry.invalidateType(type);
    removeAttachedExtensionsForType(type.normalized);
  }
  const loader = new ExtensionLoader(
    stubDenoRuntime,
    modelKindAdapter,
    repo.dir,
    undefined,
    new ExtensionRepository({
      catalog: repo.catalog,
      lockfileRepository: await LockfileRepository.create(repo.lockfilePath),
      repoRoot: repo.dir,
    }),
  );
  await loader.buildIndex(repo.modelsDir, { indexOnly: true });
  modelRegistry.setTypeLoader((t, entry) => loader.loadSingleType(t, entry));
  modelRegistry.setExtensionAttacher((t) =>
    loader.attachPendingExtensionsForType(t)
  );
}

async function withRepoContext<T>(
  dir: string,
  fn: (repo: RepositoryContext) => Promise<T>,
): Promise<T> {
  const repo = createRepositoryContext({ repoDir: dir });
  try {
    return await fn(repo);
  } finally {
    repo.catalogStore.close();
  }
}

/** files get both type names; definitions are [name, type index, tags] */
async function withSelectRepo(
  files: (a: string, b: string) => Record<string, string>,
  definitions: Array<[string, 0 | 1, Record<string, string>]>,
  fn: (repo: Repo) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_select_" }),
  );
  const modelsDir = join(dir, "extensions", "models");
  await initializeTestRepo(dir);
  await ensureDir(modelsDir);
  const lockfilePath = join(modelsDir, "upstream_extensions.json");
  await Deno.writeTextFile(lockfilePath, "{}");
  const id = crypto.randomUUID().slice(0, 8);
  const types: [ModelType, ModelType] = [
    ModelType.create(`@test/select-a-${id}`),
    ModelType.create(`@test/select-b-${id}`),
  ];
  await Deno.writeTextFile(
    join(modelsDir, "type_a.ts"),
    typeSource(types[0].normalized),
  );
  await Deno.writeTextFile(
    join(modelsDir, "type_b.ts"),
    typeSource(types[1].normalized),
  );
  for (
    const [name, source] of Object.entries(
      files(types[0].normalized, types[1].normalized),
    )
  ) {
    await Deno.writeTextFile(join(modelsDir, name), source);
  }
  const catalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  const repo: Repo = { dir, modelsDir, types, catalog, lockfilePath };
  try {
    await withMockedEnv(
      {},
      () =>
        withMockedCommand(copyingBundler, async () => {
          await openCommand(repo);
          await withRepoContext(dir, async (ctx) => {
            for (const [name, index, tags] of definitions) {
              await ctx.definitionRepo.save(
                types[index],
                Definition.create({
                  name,
                  type: types[index].normalized,
                  tags,
                }),
              );
            }
          });
          await fn(repo);
        }),
    );
  } finally {
    modelRegistry.setExtensionAttacher(null);
    modelRegistry.setExpectedLifecycleAttachers([]);
    for (const type of types) {
      modelRegistry.invalidateType(type);
      removeAttachedExtensionsForType(type.normalized);
    }
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** the code a run ends with, or undefined when it ran */
async function run(repo: Repo, name: string, method: string) {
  return await withRepoContext(repo.dir, async (ctx) => {
    const deps = await createModelMethodRunDeps(repo.dir, ctx, {});
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: name,
        methodName: method,
        inputs: {},
        lastEvaluated: false,
      }),
    );
    const error = events.find((e) => e.kind === "error");
    if (error?.kind !== "error") return undefined;
    const cause = error.error.cause as { code?: string } | undefined;
    return {
      code: cause?.code ?? error.error.code,
      message: error.error.message,
    };
  });
}

async function record(repo: Repo, name: string) {
  return await withRepoContext(repo.dir, async (ctx) => {
    const found = await ctx.definitionRepo.findByNameGlobal(name);
    const read = await readLifecycleRecord({
      repo: ctx.unifiedDataRepo,
      type: found!.type,
      modelId: found!.definition.id,
    });
    return read.kind === "read" ? read.value : undefined;
  });
}

async function retag(repo: Repo, name: string, tags: Record<string, string>) {
  await withRepoContext(repo.dir, async (ctx) => {
    const found = await ctx.definitionRepo.findByNameGlobal(name);
    await ctx.definitionRepo.save(
      found!.type,
      Definition.fromData({ ...found!.definition.toData(), tags }),
    );
  });
}

Deno.test("lifecycle select: one extension listing two types gates the definitions of both, the second type loading it lazily", async () => {
  await withSelectRepo(
    (a, b) => ({ "attach.ts": attachSource([a, b]) }),
    [["one", 0, {}], ["two", 1, {}]],
    async (repo) => {
      // a fresh command whose first load is the second listed type
      await openCommand(repo);
      for (const name of ["two", "one"]) {
        assertEquals((await run(repo, name, "approve"))?.code, "wrong_state");
        assertEquals(await run(repo, name, "submit"), undefined);
        assertEquals(
          (await record(repo, name))?.lifecycleOwner,
          "extensions/models/attach.ts",
        );
      }
    },
  );
});

Deno.test("lifecycle select: a select by name, by tag or by both gates only the chosen definitions; the rest run ungated", async () => {
  const cases: Array<
    [string, { name?: string; tags?: Record<string, string> }]
  > = [
    ["name", { name: "prod-*" }],
    ["tag", { tags: { env: "prod" } }],
    ["both", { name: "prod-*", tags: { env: "prod" } }],
  ];
  for (const [label, select] of cases) {
    await withSelectRepo(
      (a) => ({ "attach.ts": attachSource(a, select) }),
      [
        ["prod-a", 0, { env: "prod" }],
        ["prod-b", 0, { env: "dev" }],
        ["dev-a", 0, { env: "prod" }],
        ["dev-b", 0, { env: "dev" }],
      ],
      async (repo) => {
        const selected = {
          name: ["prod-a", "prod-b"],
          tag: ["prod-a", "dev-a"],
          both: ["prod-a"],
        }[label]!;
        for (const name of ["prod-a", "prod-b", "dev-a", "dev-b"]) {
          const outcome = await run(repo, name, "approve");
          assertEquals(
            outcome?.code,
            selected.includes(name) ? "wrong_state" : undefined,
            `${label}: ${name}`,
          );
        }
      },
    );
  }
});

Deno.test("lifecycle select: two lifecycles selecting one definition refuse it naming both, and leave definitions only one selects alone", async () => {
  await withSelectRepo(
    (a) => ({
      "attach_env.ts": attachSource(a, { tags: { env: "prod" } }),
      "attach_name.ts": attachSource(a, { name: "prod-*" }),
    }),
    [
      ["prod-a", 0, { env: "prod" }],
      ["prod-b", 0, { env: "dev" }],
      ["dev-a", 0, { env: "prod" }],
      ["dev-b", 0, { env: "dev" }],
    ],
    async (repo) => {
      const overlapped = await run(repo, "prod-a", "submit");
      assertEquals(overlapped?.code, "lifecycle_invalid");
      assertStringIncludes(overlapped!.message, "attach_env.ts");
      assertStringIncludes(overlapped!.message, "attach_name.ts");
      assertEquals((await run(repo, "prod-b", "approve"))?.code, "wrong_state");
      assertEquals((await run(repo, "dev-a", "approve"))?.code, "wrong_state");
      assertEquals(await run(repo, "dev-b", "approve"), undefined);
      assertEquals(
        getExtensionMemberCollisions().filter((c) =>
          c.type === repo.types[0].normalized && c.memberKind === "lifecycle"
        ),
        [],
      );
    },
  );
});

Deno.test("lifecycle select: retagging a definition into another lifecycle gives lifecycle_changed until lifecycle set", async () => {
  await withSelectRepo(
    (a) => ({
      "attach_prod.ts": attachSource(a, { tags: { env: "prod" } }),
      "attach_staging.ts": attachSource(a, { tags: { env: "staging" } }),
    }),
    [["thing", 0, { env: "prod" }]],
    async (repo) => {
      assertEquals(await run(repo, "thing", "submit"), undefined);
      await retag(repo, "thing", { env: "staging" });
      assertEquals(
        (await run(repo, "thing", "approve"))?.code,
        "lifecycle_changed",
      );
      const set = await withRepoContext(repo.dir, async (ctx) => {
        const found = await ctx.definitionRepo.findByNameGlobal("thing");
        return await collect(
          modelLifecycleSet(
            createLibSwampContext(),
            createModelLifecycleSetDeps(
              ctx.definitionRepo,
              ctx.unifiedDataRepo,
            ),
            {
              modelType: repo.types[0],
              modelId: found!.definition.id,
              state: "in_review",
            },
          ),
        );
      });
      assertEquals(set.filter((e) => e.kind === "error"), []);
      assertEquals(await run(repo, "thing", "approve"), undefined);
      assertEquals(
        (await record(repo, "thing"))?.lifecycleOwner,
        "extensions/models/attach_staging.ts",
      );
    },
  );
});

Deno.test("lifecycle select: behavior get, type describe and data.lifecycleState reflect the lifecycle that selects each definition", async () => {
  await withSelectRepo(
    (a) => ({
      "attach_prod.ts": attachSource(a, { tags: { env: "prod" } }, "draft"),
      "attach_staging.ts": attachSource(
        a,
        { tags: { env: "staging" } },
        "proposed",
      ),
    }),
    [
      ["prod-a", 0, { env: "prod" }],
      ["staging-a", 0, { env: "staging" }],
      ["plain", 0, {}],
    ],
    async (repo) => {
      const got = await withRepoContext(repo.dir, async (ctx) => {
        const deps = await createModelGetDeps(ctx.definitionRepo, {
          dataRepo: ctx.unifiedDataRepo,
        });
        const states: Record<string, unknown> = {};
        for (const name of ["prod-a", "staging-a", "plain"]) {
          const events = await collect(
            modelGet(createLibSwampContext(), deps, name),
          );
          const done = events.find((e) => e.kind === "completed");
          states[name] = done?.kind === "completed"
            ? done.data.lifecycle?.state
            : "error";
        }
        return states;
      });
      assertEquals(got, {
        "prod-a": "draft",
        "staging-a": "proposed",
        plain: undefined,
      });

      const described = await collect(
        typeDescribe(
          createLibSwampContext(),
          createTypeDescribeDeps(),
          repo.types[0],
        ),
      );
      const done = described.find((e) => e.kind === "completed");
      assert(done?.kind === "completed");
      assertEquals(done.data.lifecycle, undefined);
      const graphs = done.data.attachedLifecycles ?? [];
      assertEquals(
        graphs.map((g) => "error" in g ? "error" : [g.owner, g.select]),
        [
          ["extensions/models/attach_prod.ts", { tags: { env: "prod" } }],
          ["extensions/models/attach_staging.ts", {
            tags: { env: "staging" },
          }],
        ],
      );

      const states = await withRepoContext(repo.dir, async (ctx) => {
        const resolver = new ModelResolver(ctx.definitionRepo, {
          repoDir: repo.dir,
          dataRepo: ctx.unifiedDataRepo,
        });
        const context = resolver.buildLightContext(new RunSensitiveValues());
        const evaluator = new CelEvaluator();
        const out: unknown[] = [];
        for (const name of ["prod-a", "staging-a", "plain"]) {
          out.push(
            await evaluator.evaluateAsync(
              `data.lifecycleState('${name}')`,
              context,
            ),
          );
        }
        return out;
      });
      assertEquals(states, ["draft", "proposed", null]);
    },
  );
});

Deno.test("lifecycle select: a run of a definition no lifecycle selects reads no lifecycle record", async () => {
  await withSelectRepo(
    (a) => ({ "attach.ts": attachSource(a, { tags: { env: "prod" } }) }),
    [["dev-a", 0, { env: "dev" }]],
    async (repo) => {
      const reads: string[] = [];
      await withRepoContext(repo.dir, async (ctx) => {
        const data = ctx.unifiedDataRepo;
        const getContent = data.getContent.bind(data);
        data.getContent = (type, modelId, name, version) => {
          reads.push(name);
          return getContent(type, modelId, name, version);
        };
        const deps = await createModelMethodRunDeps(repo.dir, ctx, {});
        for (const method of ["submit", "approve"]) {
          const events = await collect(
            modelMethodRun(createLibSwampContext(), deps, {
              modelIdOrName: "dev-a",
              methodName: method,
              inputs: {},
              lastEvaluated: false,
            }),
          );
          assertEquals(events.filter((e) => e.kind === "error"), []);
        }
      });
      assertEquals(reads.filter((name) => name.startsWith("_lifecycle")), []);
    },
  );
});

Deno.test("lifecycle select: an extension listing several types with methods is refused at load, leaving its types ungated", async () => {
  await withSelectRepo(
    (a, b) => ({
      "attach.ts": attachSource([a, b]).replace(
        "lifecycle: {",
        `methods: [{ extra: { description: "x", arguments: globalThis.__swamp_zod.z.object({}), execute: async () => ({ dataHandles: [] }) } }],\n  lifecycle: {`,
      ),
    }),
    [["one", 0, {}]],
    async (repo) => {
      // the catalog still expects it, so its targets refuse rather than run
      const outcome = await run(repo, "one", "approve");
      assertEquals(outcome?.code, "lifecycle_invalid");
      assertStringIncludes(outcome!.message, "failed to load");
    },
  );
});

Deno.test("lifecycle select: detaching an extension that lists several types ungates every one of them", async () => {
  await withSelectRepo(
    (a, b) => ({ "attach.ts": attachSource([a, b]) }),
    [["one", 0, {}], ["two", 1, {}]],
    async (repo) => {
      for (const name of ["one", "two"]) {
        assertEquals((await run(repo, name, "approve"))?.code, "wrong_state");
      }
      // as serve reload does: the catalog row names only the first type
      const removed = (path: string) => path.endsWith("attach.ts");
      await Deno.remove(join(repo.modelsDir, "attach.ts"));
      repo.catalog.removeBySourcePath(
        repo.catalog.findByKind("extension")[0].source_path,
      );
      modelRegistry.setExpectedLifecycleAttachers([]);
      detachExtensionSources(repo.types[0].normalized, removed);
      for (const name of ["one", "two"]) {
        assertEquals(await run(repo, name, "approve"), undefined, name);
      }
    },
  );
});

Deno.test("lifecycle select: an extension listing several types that fails to load leaves every listed type refused", async () => {
  await withSelectRepo(
    (a, b) => ({
      "attach.ts": `throw new Error("broken at import");\n` +
        attachSource([a, b]),
    }),
    [["one", 0, {}], ["two", 1, {}]],
    async (repo) => {
      await openCommand(repo);
      for (const name of ["two", "one"]) {
        const refused = await run(repo, name, "approve");
        assertEquals(refused?.code, "lifecycle_invalid", name);
        assertStringIncludes(refused!.message, "failed to load");
      }
    },
  );
});

Deno.test("lifecycle select: a lifecycle for every definition and a selected one overlap only on the selected definitions, and are not a whole-type collision", async () => {
  await withSelectRepo(
    (a) => ({
      // the selected one loads first, so the later one meets it already recorded
      "a_prod.ts": attachSource(a, { tags: { env: "prod" } }),
      "b_all.ts": attachSource(a),
    }),
    [["prod-a", 0, { env: "prod" }], ["dev-a", 0, { env: "dev" }]],
    async (repo) => {
      const overlapped = await run(repo, "prod-a", "submit");
      assertEquals(overlapped?.code, "lifecycle_invalid");
      assertStringIncludes(overlapped!.message, "b_all.ts");
      assertStringIncludes(overlapped!.message, "a_prod.ts");
      assertEquals((await run(repo, "dev-a", "approve"))?.code, "wrong_state");
      assertEquals(
        getExtensionMemberCollisions().filter((c) =>
          c.type === repo.types[0].normalized && c.memberKind === "lifecycle"
        ),
        [],
      );
    },
  );
});

Deno.test("lifecycle select: each definition adopts its starting state through the adopt of the lifecycle that selects it", async () => {
  await withSelectRepo(
    (a) => ({
      "attach_prod.ts": attachSource(
        a,
        { tags: { env: "prod" } },
        "draft",
        "in_review",
      ),
      "attach_staging.ts": attachSource(
        a,
        { tags: { env: "staging" } },
        "proposed",
        "approved",
      ),
    }),
    [["prod-a", 0, { env: "prod" }], ["staging-a", 0, { env: "staging" }]],
    async (repo) => {
      const views = await withRepoContext(repo.dir, async (ctx) => {
        const deps = await createModelGetDeps(ctx.definitionRepo, {
          dataRepo: ctx.unifiedDataRepo,
        });
        const out: Record<string, unknown> = {};
        for (const name of ["prod-a", "staging-a"]) {
          const events = await collect(
            modelGet(createLibSwampContext(), deps, name),
          );
          const done = events.find((e) => e.kind === "completed");
          const view = done?.kind === "completed"
            ? done.data.lifecycle
            : undefined;
          out[name] = [view?.state, view?.adopted];
        }
        return out;
      });
      assertEquals(views, {
        "prod-a": ["in_review", true],
        "staging-a": ["approved", true],
      });
      assertEquals(await run(repo, "prod-a", "approve"), undefined);
      assertEquals(
        [
          (await record(repo, "prod-a"))?.previousState,
          (await record(repo, "prod-a"))?.lifecycleOwner,
        ],
        ["in_review", "extensions/models/attach_prod.ts"],
      );
      assertEquals(
        (await run(repo, "staging-a", "approve"))?.code,
        "wrong_state",
      );
    },
  );
});

Deno.test("lifecycle select: a failed attacher whose method schema holds a nested type list still refuses its own type, not the nested names", async () => {
  await withSelectRepo(
    (a) => ({
      "attach.ts": `throw new Error("broken at import");\n` +
        attachSource(a).replace(
          "lifecycle: {",
          `methods: [{ go: { description: "x", schema: { type: ["string", "null"] }, arguments: globalThis.__swamp_zod.z.object({}), execute: async () => ({ dataHandles: [] }) } }],\n  lifecycle: {`,
        ),
    }),
    [["one", 0, {}]],
    async (repo) => {
      await openCommand(repo);
      const refused = await run(repo, "one", "approve");
      assertEquals(refused?.code, "lifecycle_invalid");
      assertStringIncludes(refused!.message, "failed to load");
    },
  );
});

Deno.test("lifecycle select: a list attacher removed and restored in a long-lived process gates its second type again", async () => {
  await withSelectRepo(
    (a, b) => ({ "attach.ts": attachSource([a, b]) }),
    [["one", 0, {}], ["two", 1, {}]],
    async (repo) => {
      for (const name of ["one", "two"]) {
        assertEquals((await run(repo, name, "approve"))?.code, "wrong_state");
      }
      const attachPath = join(repo.modelsDir, "attach.ts");
      const attach = await Deno.readTextFile(attachPath);
      const row = repo.catalog.findByKind("extension")[0];
      // as serve reload does: the row names only the first listed type
      const removed = (path: string) => path.endsWith("attach.ts");
      await Deno.remove(attachPath);
      repo.catalog.removeBySourcePath(row.source_path);
      modelRegistry.setExpectedLifecycleAttachers([]);
      detachExtensionSources(repo.types[0].normalized, removed);

      // the same file comes back unchanged, with its row
      await Deno.writeTextFile(attachPath, attach);
      repo.catalog.upsert(row);
      const loader = new ExtensionLoader(
        stubDenoRuntime,
        modelKindAdapter,
        repo.dir,
        undefined,
        new ExtensionRepository({
          catalog: repo.catalog,
          lockfileRepository: await LockfileRepository.create(
            repo.lockfilePath,
          ),
          repoRoot: repo.dir,
        }),
      );
      loader.refreshLifecycleAttachers();
      // only the second type attaches, so a stale mark on it would skip the file
      await loader.attachPendingExtensionsForType(repo.types[1].normalized);
      assertEquals((await run(repo, "two", "approve"))?.code, "wrong_state");
    },
  );
});

Deno.test("lifecycle select: a list with a malformed later type attaches to none of its types", async () => {
  await withSelectRepo(
    (a) => ({ "attach.ts": attachSource([a, " "]) }),
    [["one", 0, {}]],
    async (repo) => {
      const refused = await run(repo, "one", "approve");
      assertEquals(refused?.code, "lifecycle_invalid");
      assertStringIncludes(refused!.message, "failed to load");
    },
  );
});

Deno.test("lifecycle select: a methods-only add-on with a nested type list before its own type still attaches its method", async () => {
  await withSelectRepo(
    (a) => ({
      "extra.ts": `const { z } = globalThis.__swamp_zod;
export const extension = {
  methods: [{
    extra: {
      description: 'takes type: ["string", "null"]',
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  }],
  type: "${a}",
};
`,
    }),
    [["one", 0, {}]],
    async (repo) => {
      await openCommand(repo);
      const def = await modelRegistry.getOrLoad(repo.types[0]);
      assert(def && Object.hasOwn(def.methods, "extra"), "the method attached");
      assertEquals(await run(repo, "one", "extra"), undefined);
    },
  );
});

Deno.test("lifecycle select: lifecycle set on a definition no attached lifecycle selects says so, naming each select, instead of saying the type has no lifecycle", async () => {
  await withSelectRepo(
    (a) => ({ "attach.ts": attachSource(a, { name: "prod-*" }) }),
    [["dev-a", 0, {}]],
    async (repo) => {
      const events = await withRepoContext(repo.dir, async (ctx) => {
        const found = await ctx.definitionRepo.findByNameGlobal("dev-a");
        return await collect(
          modelLifecycleSet(
            createLibSwampContext(),
            createModelLifecycleSetDeps(
              ctx.definitionRepo,
              ctx.unifiedDataRepo,
            ),
            {
              modelType: repo.types[0],
              modelId: found!.definition.id,
              state: "in_review",
            },
          ),
        );
      });
      const error = events.find((e) => e.kind === "error");
      assert(error?.kind === "error", JSON.stringify(events));
      assertEquals(error.error.code, "lifecycle_not_selected");
      assertStringIncludes(
        error.error.message,
        "extensions/models/attach.ts: name prod-*",
      );
      assertStringIncludes(error.error.message, "Change its name or tags");
      assertEquals(await record(repo, "dev-a"), undefined);
    },
  );
});

Deno.test("lifecycle select: behavior get names the owner of the lifecycle that applies, with its select when it has one", async () => {
  await withSelectRepo(
    (a, b) => ({
      "attach_all.ts": attachSource(b),
      "attach_prod.ts": attachSource(a, { tags: { env: "prod" } }),
    }),
    [["prod-a", 0, { env: "prod" }], ["dev-a", 0, {}], ["any-b", 1, {}]],
    async (repo) => {
      const views = await withRepoContext(repo.dir, async (ctx) => {
        const deps = await createModelGetDeps(ctx.definitionRepo, {
          dataRepo: ctx.unifiedDataRepo,
        });
        const out: Record<string, unknown> = {};
        for (const name of ["prod-a", "dev-a", "any-b"]) {
          const events = await collect(
            modelGet(createLibSwampContext(), deps, name),
          );
          const done = events.find((e) => e.kind === "completed");
          const view = done?.kind === "completed"
            ? done.data.lifecycle
            : undefined;
          out[name] = view === undefined
            ? undefined
            : { owner: view.owner, select: view.select };
        }
        return out;
      });
      assertEquals(views, {
        "prod-a": {
          owner: "extensions/models/attach_prod.ts",
          select: { tags: { env: "prod" } },
        },
        "dev-a": undefined,
        "any-b": {
          owner: "extensions/models/attach_all.ts",
          select: undefined,
        },
      });
    },
  );
});

Deno.test("lifecycle select: a behavior created with the selected tag is gated from its first method, and one created without it is not", async () => {
  const tags = { factory: "my-team" };
  await withSelectRepo(
    (a) => ({ "attach.ts": attachSource(a, { tags }) }),
    [],
    async (repo) => {
      const create = (name: string, definitionTags?: Record<string, string>) =>
        withRepoContext(repo.dir, async (ctx) => {
          const deps = await createModelMethodRunDeps(repo.dir, ctx, {
            directExecution: true,
          });
          const events = await collect(
            modelMethodRun(createLibSwampContext(), deps, {
              modelIdOrName: name,
              definitionName: name,
              typeArg: repo.types[0].normalized,
              definitionTags,
              methodName: "approve",
              inputs: {},
              lastEvaluated: false,
            }),
          );
          const error = events.find((e) => e.kind === "error");
          return error?.kind === "error"
            ? (error.error.cause as { code?: string } | undefined)?.code ??
              error.error.code
            : undefined;
        });

      assertEquals(await create("tagged", tags), "wrong_state");
      assertEquals(await create("untagged"), undefined);
      assertEquals(await run(repo, "tagged", "submit"), undefined);
      assertEquals((await record(repo, "tagged"))?.state, "in_review");

      const workflowStep = await withRepoContext(repo.dir, async (ctx) => {
        const workflow = Workflow.fromData(
          {
            id: crypto.randomUUID(),
            name: "intake",
            version: 1,
            jobs: [{
              name: "main",
              steps: [{
                name: "create-item",
                task: {
                  type: "behavior",
                  behaviorType: repo.types[0].normalized,
                  behaviorName: "from-step",
                  methodName: "approve",
                  definitionTags: tags,
                },
              }],
            }],
          } as unknown as Parameters<typeof Workflow.fromData>[0],
        );
        await ctx.workflowRepo.save(workflow);
        const service = new WorkflowExecutionService(
          ctx.workflowRepo,
          ctx.workflowRunRepo,
          repo.dir,
          undefined,
          undefined,
          ctx.catalogStore,
          createDirectTypeResolver(repo.dir, ctx),
        );
        return JSON.stringify(await collect(service.run("intake", {})));
      });
      assertStringIncludes(workflowStep, "wrong_state");
    },
  );
});
