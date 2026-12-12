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
import { Definition } from "../src/domain/definitions/definition.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { ModelResolver } from "../src/domain/expressions/model_resolver.ts";
import type { LifecycleView } from "../src/domain/models/lifecycle.ts";
import { readLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { RunSensitiveValues } from "../src/domain/secrets/mod.ts";
import { CelEvaluator } from "../src/infrastructure/cel/cel_evaluator.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { createModelGetDeps, modelGet } from "../src/libswamp/models/get.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { initializeTestRepo } from "./test_helpers.ts";

import "../src/domain/models/models.ts";

await initializeLogging({});

const denoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

const METHODS = `
    track: {
      description: "Records the phase this extension tracked before lifecycles",
      arguments: z.object({ phase: z.string() }),
      execute: async (args, context) => ({
        dataHandles: [
          await context.writeResource("state", "state-main", { phase: args.phase }),
        ],
      }),
    },
    plan: {
      description: "Plan",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
    finish: {
      description: "Finish",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
    peek: {
      description: "Read only",
      kind: "read",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },`;

// before: the extension tracked its own phase in a state resource
function extensionBefore(type: string): string {
  return `import { z } from "npm:zod@4";
export const model = {
  type: "${type}",
  version: "2026.12.12.1",
  resources: {
    state: {
      description: "The phase this extension tracked itself",
      schema: z.object({ phase: z.string() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {${METHODS}
  },
};
`;
}

const LIFECYCLE_SOURCE = `{
    states: ["draft", "planned", "done"],
    initial: "draft",
    final: ["done"],
    transitions: {
      track: { from: ["draft"] },
      plan: { from: ["draft"], to: "planned" },
      finish: { from: ["planned"], to: "done" },
    },
    adopt: async (context) => {
      const state = await context.readResource("state-main");
      if (state === null) return undefined;
      if (state.phase === "explode") throw new Error("phase is corrupt");
      if (state.phase === "write") {
        await context.writeResource("state", "state-main", { phase: "done" });
      }
      return state.phase;
    },
  }`;

// after, own: the same type declares a lifecycle whose adopt reads that resource
function extensionAfter(type: string): string {
  return extensionBefore(type).replace(
    "\n  methods: {",
    `\n  lifecycle: ${LIFECYCLE_SOURCE},\n  methods: {`,
  );
}

// after, attached: another extension attaches that lifecycle to the type
function attachingExtension(type: string): string {
  return `export const extension = {
  type: "${type}",
  lifecycle: ${LIFECYCLE_SOURCE},
};
`;
}

type Mode = "own" | "attached";
const MODES: Mode[] = ["own", "attached"];

interface AdoptRepo {
  dir: string;
  type: ModelType;
  ids: Record<string, string>;
  /** rewrites the extension with its lifecycle and forgets every loaded type */
  declareLifecycle: () => Promise<void>;
}

const BEHAVIORS = ["inflight", "fresh", "broken", "exploding", "writer"];

async function withAdoptRepo(
  mode: Mode,
  fn: (h: AdoptRepo) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-lifecycle-adopt-" }),
  );
  const type = ModelType.create(
    `@test/adopt-${crypto.randomUUID().slice(0, 8)}`,
  );
  const modelsDir = join(dir, "extensions", "models");
  const extensionFile = join(modelsDir, "legacy.ts");
  const extensionCatalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  try {
    await initializeTestRepo(dir);
    await Deno.mkdir(modelsDir, { recursive: true });
    const lockfilePath = join(modelsDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    await Deno.writeTextFile(extensionFile, extensionBefore(type.normalized));
    const loader = new ExtensionLoader(
      denoRuntime,
      modelKindAdapter,
      dir,
      undefined,
      new ExtensionRepository({
        catalog: extensionCatalog,
        lockfileRepository: await LockfileRepository.create(lockfilePath),
        repoRoot: dir,
      }),
    );
    // saved before any loader is set: save falls back to a full load
    const defRepo = new YamlDefinitionRepository(dir);
    const ids: Record<string, string> = {};
    for (const name of BEHAVIORS) {
      const definition = Definition.create({ name });
      await defRepo.save(type, definition);
      ids[name] = definition.id;
    }
    // the flag gates declaring a lifecycle, as for a CLI started with it set
    modelRegistry.setLoader(() =>
      withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, async () => {
        await loader.load(modelsDir, { skipAlreadyRegistered: true });
      })
    );
    const cold = () => {
      modelRegistry.invalidateType(type);
      modelRegistry.resetLoadedFlag();
    };
    cold();
    await fn({
      dir,
      type,
      ids,
      declareLifecycle: async () => {
        if (mode === "own") {
          await Deno.writeTextFile(
            extensionFile,
            extensionAfter(type.normalized),
          );
        } else {
          await Deno.writeTextFile(
            join(modelsDir, "attach.ts"),
            attachingExtension(type.normalized),
          );
        }
        cold();
      },
    });
  } finally {
    modelRegistry.invalidateType(type);
    modelRegistry.clearLoadersForTesting();
    extensionCatalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function withRepo<T>(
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

/** the run's error code, or undefined when it succeeded */
async function run(
  h: AdoptRepo,
  name: string,
  method: string,
  inputs: Record<string, unknown> = {},
): Promise<string | undefined> {
  return await withRepo(h.dir, async (repo) => {
    const deps = await createModelMethodRunDeps(h.dir, repo, {});
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: name,
        methodName: method,
        inputs,
        lastEvaluated: false,
      }),
    );
    const error = events.find((e) => e.kind === "error");
    if (!error) return undefined;
    return (error as { error?: { code?: string } }).error?.code ?? "error";
  });
}

async function lifecycleOf(h: AdoptRepo, name: string): Promise<LifecycleView> {
  return await withRepo(h.dir, async (repo) => {
    const events = await collect(
      modelGet(
        createLibSwampContext(),
        await createModelGetDeps(repo.definitionRepo, {
          dataRepo: repo.unifiedDataRepo,
        }),
        name,
      ),
    );
    const done = events.find((e) => e.kind === "completed");
    assert(done?.kind === "completed", JSON.stringify(events));
    const view = done.data.lifecycle;
    assert(view, `no lifecycle block for ${name}`);
    return view;
  });
}

async function celState(h: AdoptRepo, name: string) {
  return await withRepo(h.dir, async (repo) => {
    const resolver = new ModelResolver(repo.definitionRepo, {
      repoDir: h.dir,
      dataRepo: repo.unifiedDataRepo,
    });
    const evaluator = new CelEvaluator();
    const expression = `data.lifecycleState('${name}')`;
    return {
      light: await evaluator.evaluateAsync(
        expression,
        resolver.buildLightContext(new RunSensitiveValues()),
      ),
      full: await evaluator.evaluateAsync(
        expression,
        await resolver.buildContext(new RunSensitiveValues()),
      ),
    };
  });
}

async function recordOf(h: AdoptRepo, name: string) {
  return await withRepo(h.dir, async (repo) => {
    const read = await readLifecycleRecord({
      repo: repo.unifiedDataRepo,
      type: h.type,
      modelId: h.ids[name],
    });
    return read.kind === "read" ? read.value : undefined;
  });
}

async function stateVersions(h: AdoptRepo, name: string): Promise<number> {
  return await withRepo(
    h.dir,
    async (repo) =>
      (await repo.unifiedDataRepo.listVersions(
        h.type,
        h.ids[name],
        "state-main",
      ))
        .length,
  );
}

/** behaviors created and tracked before the type declared a lifecycle */
async function seed(h: AdoptRepo) {
  for (
    const [name, phase] of [
      ["inflight", "planned"],
      ["broken", "archived"],
      ["exploding", "explode"],
      ["writer", "write"],
    ]
  ) {
    assertEquals(await run(h, name, "track", { phase }), undefined, name);
  }
  await h.declareLifecycle();
}

for (const mode of MODES) {
  Deno.test(`adopt (${mode}): a behavior that existed before its type's lifecycle reads, gates and records from its adopted state`, async () => {
    await withAdoptRepo(mode, async (h) => {
      await seed(h);

      const view = await lifecycleOf(h, "inflight");
      assertEquals([view.state, view.adopted, view.since], [
        "planned",
        true,
        null,
      ]);
      assertEquals(await celState(h, "inflight"), {
        light: "planned",
        full: "planned",
      });
      assertEquals(await run(h, "inflight", "plan"), "wrong_state");
      assertEquals(await recordOf(h, "inflight"), undefined);

      assertEquals(await run(h, "inflight", "finish"), undefined);
      const record = await recordOf(h, "inflight");
      assertEquals([record?.previousState, record?.state, record?.method], [
        "planned",
        "done",
        "finish",
      ]);
      const after = await lifecycleOf(h, "inflight");
      assertEquals([after.state, after.adopted], ["done", undefined]);
    });
  });

  Deno.test(`adopt (${mode}): a behavior with no tracked state is in initial, not marked adopted`, async () => {
    await withAdoptRepo(mode, async (h) => {
      await seed(h);
      const view = await lifecycleOf(h, "fresh");
      assertEquals([view.state, view.adopted], ["draft", undefined]);
      assertEquals(await run(h, "fresh", "plan"), undefined);
      assertEquals((await recordOf(h, "fresh"))?.previousState, "draft");
    });
  });

  Deno.test(`adopt (${mode}): an undeclared state or a throw refuses mutating runs and shows an error, while a read method still runs`, async () => {
    await withAdoptRepo(mode, async (h) => {
      await seed(h);
      for (const name of ["broken", "exploding"]) {
        assertEquals(await run(h, name, "plan"), "lifecycle_invalid", name);
        assertEquals(await run(h, name, "peek"), undefined, name);
        const view = await lifecycleOf(h, name);
        assertEquals(view.state, null, name);
        assert(view.error?.includes("adopt"), view.error);
        assertEquals(await recordOf(h, name), undefined, name);
      }
    });
  });

  Deno.test(`adopt (${mode}): an adopt that tries to write is refused, and nothing is written`, async () => {
    await withAdoptRepo(mode, async (h) => {
      await seed(h);
      const before = await stateVersions(h, "writer");
      assertEquals(await run(h, "writer", "plan"), "lifecycle_invalid");
      assertEquals((await lifecycleOf(h, "writer")).state, null);
      assertEquals(await stateVersions(h, "writer"), before);
      assertEquals(await recordOf(h, "writer"), undefined);
    });
  });

  Deno.test(`adopt (${mode}): lifecycle set still repairs a behavior whose adopt fails, recording previousState null`, async () => {
    await withAdoptRepo(mode, async (h) => {
      await seed(h);
      const events = await withRepo(h.dir, (repo) =>
        collect(
          modelLifecycleSet(
            createLibSwampContext(),
            createModelLifecycleSetDeps(
              repo.definitionRepo,
              repo.unifiedDataRepo,
            ),
            { modelType: h.type, modelId: h.ids["broken"], state: "planned" },
          ),
        ));
      assertEquals(events.filter((e) => e.kind === "error"), []);
      const record = await recordOf(h, "broken");
      assertEquals([record?.previousState, record?.state], [null, "planned"]);
      assertEquals(await run(h, "broken", "finish"), undefined);
    });
  });
}
