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
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { typeReservesLifecycleName } from "../src/domain/models/lifecycle.ts";
import { readLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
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
  createDataDeleteDeps,
  dataDelete,
} from "../src/libswamp/data/delete.ts";
import {
  createDataRenameDeps,
  dataRename,
} from "../src/libswamp/data/rename.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  sendRequest,
} from "./serve_request_harness.ts";

import "../src/domain/models/models.ts";

await initializeLogging({});

const denoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

function lifecycleExtension(type: string): string {
  return `import { z } from "npm:zod@4";
export const model = {
  type: "${type}",
  version: "2026.12.12.1",
  methods: {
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
    lose: {
      description: "Returns output that validation refuses after the body ran",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [{ name: "x" }, { name: "x" }] }),
    },
  },
  lifecycle: {
    states: ["draft", "planned", "done"],
    initial: "draft",
    final: ["done"],
    transitions: {
      plan: { from: ["draft"], to: "planned" },
      finish: { from: ["planned"], to: "done" },
      lose: { from: ["draft"], to: "planned" },
    },
  },
};
`;
}

interface ExtensionRepo {
  dir: string;
  type: ModelType;
  id: string;
  /** forgets the type and every loaded extension, as a fresh process starts */
  cold: () => void;
  fullLoads: () => number;
}

async function withExtensionRepo(
  fn: (h: ExtensionRepo) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-lifecycle-ext-type-" }),
  );
  const type = ModelType.create(
    `@test/ext-lifecycle-${crypto.randomUUID().slice(0, 8)}`,
  );
  const modelsDir = join(dir, "extensions", "models");
  const extensionCatalog = new ExtensionCatalogStore(
    join(dir, ".swamp", "_extension_catalog.db"),
  );
  try {
    await initializeTestRepo(dir);
    await Deno.mkdir(modelsDir, { recursive: true });
    const lockfilePath = join(modelsDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    await Deno.writeTextFile(
      join(modelsDir, "change.ts"),
      lifecycleExtension(type.normalized),
    );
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
    // saved before any loader is set: save falls back to a full load, which
    // would warm the registry the checks need cold
    const definition = Definition.create({ name: "change" });
    await new YamlDefinitionRepository(dir).save(type, definition);
    // the flag gates declaring a lifecycle, as for a CLI started with it set
    let fullLoads = 0;
    modelRegistry.setLoader(() =>
      withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, async () => {
        fullLoads++;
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
      id: definition.id,
      cold,
      fullLoads: () => fullLoads,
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

async function run(h: ExtensionRepo, method: string): Promise<boolean> {
  return await withRepo(h.dir, async (repo) => {
    const deps = await createModelMethodRunDeps(h.dir, repo, {});
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "change",
        methodName: method,
        inputs: {},
        lastEvaluated: false,
      }),
    );
    return !events.some((e) => e.kind === "error");
  });
}

async function stateOf(h: ExtensionRepo): Promise<string | undefined> {
  return await withRepo(h.dir, async (repo) => {
    const read = await readLifecycleRecord({
      repo: repo.unifiedDataRepo,
      type: h.type,
      modelId: h.id,
    });
    return read.kind === "read" ? read.value.state : undefined;
  });
}

async function versionsOf(h: ExtensionRepo, name: string): Promise<number> {
  return await withRepo(
    h.dir,
    async (repo) =>
      (await repo.unifiedDataRepo.listVersions(h.type, h.id, name)).length,
  );
}

/** a refusal arrives as an error event or a thrown error */
async function refused(events: () => Promise<{ kind: string }[]>) {
  try {
    return (await events()).some((e) => e.kind === "error");
  } catch {
    return true;
  }
}

Deno.test("lifecycle set repairs a lost transition on a repo extension type from a cold registry, and the next run proceeds", async () => {
  await withExtensionRepo(async (h) => {
    assertEquals(await run(h, "lose"), false);
    assertEquals(await run(h, "plan"), false, "the lost transition refuses");

    h.cold();
    const events = await withRepo(h.dir, (repo) =>
      collect(
        modelLifecycleSet(
          createLibSwampContext(),
          createModelLifecycleSetDeps(
            repo.definitionRepo,
            repo.unifiedDataRepo,
          ),
          { modelType: h.type, modelId: h.id, state: "planned" },
        ),
      ));
    assertEquals(events.filter((e) => e.kind === "error"), []);
    assertEquals(await stateOf(h), "planned");

    h.cold();
    assertEquals(await run(h, "finish"), true);
    assertEquals(await stateOf(h), "done");
  });
});

Deno.test("data delete and data rename refuse _lifecycle and _lifecycle_intent of a repo extension type from a cold registry", async () => {
  await withExtensionRepo(async (h) => {
    assertEquals(await run(h, "plan"), true);
    const before = {
      record: await versionsOf(h, "_lifecycle"),
      intent: await versionsOf(h, "_lifecycle_intent"),
    };
    assert(before.record > 0 && before.intent > 0);

    for (const name of ["_lifecycle", "_lifecycle_intent"]) {
      h.cold();
      assert(
        await refused(() =>
          collect(
            dataDelete(createLibSwampContext(), createDataDeleteDeps(h.dir), {
              modelIdOrName: "change",
              dataName: name,
            }),
          )
        ),
        `data delete ${name}`,
      );
      h.cold();
      assert(
        await refused(() =>
          collect(
            dataRename(createLibSwampContext(), createDataRenameDeps(h.dir), {
              modelIdOrName: "change",
              oldName: name,
              newName: `${name}-moved`,
            }),
          )
        ),
        `data rename ${name}`,
      );
    }

    assertEquals({
      record: await versionsOf(h, "_lifecycle"),
      intent: await versionsOf(h, "_lifecycle_intent"),
    }, before);
    assertEquals(await stateOf(h), "planned");
  });
});

Deno.test("serve model.lifecycle.set repairs a lost transition on a repo extension type from a cold registry", async () => {
  await withExtensionRepo(async (h) => {
    assertEquals(await run(h, "lose"), false);
    const opened = await requireInitializedRepoUnlocked({
      repoDir: h.dir,
      outputMode: "log",
    });
    const ctx = createServeCtx({
      repoDir: opened.repoDir,
      repoContext: opened.repoContext,
      datastoreConfig: opened.datastoreConfig,
      datastoreResolver: opened
        .datastoreResolver as ConnectionContext["datastoreResolver"],
      modelType: h.type,
    }, [grant({ actions: ["read", "run", "write"] })]);

    h.cold();
    const frames = await sendRequest(ctx, {
      type: "model.lifecycle.set",
      id: crypto.randomUUID(),
      payload: { modelIdOrName: "change", state: "planned" },
    });
    assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    assertEquals(await stateOf(h), "planned");

    h.cold();
    assertEquals(await run(h, "finish"), true);
  });
});

Deno.test("the lifecycle name check loads extensions only for a reserved name", async () => {
  await withExtensionRepo(async (h) => {
    const before = h.fullLoads();
    assertEquals(await typeReservesLifecycleName(h.type, "result"), false);
    assertEquals(h.fullLoads(), before);

    assertEquals(await typeReservesLifecycleName(h.type, "_lifecycle"), true);
    assertEquals(h.fullLoads(), before + 1);
  });
});
