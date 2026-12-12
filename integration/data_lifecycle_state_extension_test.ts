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
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { writeLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { ModelResolver } from "../src/domain/expressions/model_resolver.ts";
import { RunSensitiveValues } from "../src/domain/secrets/mod.ts";
import { CelEvaluator } from "../src/infrastructure/cel/cel_evaluator.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";

import "../src/domain/models/models.ts";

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
  },
  lifecycle: {
    states: ["draft", "planned", "done"],
    initial: "draft",
    final: ["done"],
    transitions: {
      plan: { from: ["draft"], to: "planned" },
      finish: { from: ["planned"], to: "done" },
    },
  },
};
`;
}

Deno.test("data.lifecycleState: a lifecycle declared in a repo extension file resolves in both contexts from a registry that has not loaded it yet", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_state_ext_" }),
  );
  const type = `@test/ext-lifecycle-${crypto.randomUUID().slice(0, 8)}`;
  const modelsDir = join(repoDir, "extensions", "models");
  await ensureDir(join(repoDir, ".swamp", "data"));
  await ensureDir(join(repoDir, "models"));
  await ensureDir(modelsDir);
  const lockfilePath = join(modelsDir, "upstream_extensions.json");
  await Deno.writeTextFile(lockfilePath, "{}");
  await Deno.writeTextFile(
    join(modelsDir, "change.ts"),
    lifecycleExtension(type),
  );
  const extensionCatalog = new ExtensionCatalogStore(
    join(repoDir, ".swamp", "_extension_catalog.db"),
  );
  const dataCatalog = new CatalogStore(join(repoDir, ".swamp", "_catalog.db"));
  try {
    const loader = new ExtensionLoader(
      denoRuntime,
      modelKindAdapter,
      repoDir,
      undefined,
      new ExtensionRepository({
        catalog: extensionCatalog,
        lockfileRepository: await LockfileRepository.create(lockfilePath),
        repoRoot: repoDir,
      }),
    );
    // saved before any loader is set: save itself falls back to a full load,
    // which would warm the registry the test needs cold
    const modelType = ModelType.create(type);
    const defRepo = new YamlDefinitionRepository(repoDir);
    const change = Definition.create({ name: "change" });
    await defRepo.save(modelType, change);
    modelRegistry.resetLoadedFlag();
    // the flag gates declaring a lifecycle, so the load runs under it, as a
    // CLI started with SWAMP_EXPERIMENTAL_LIFECYCLES=1 does
    modelRegistry.setLoader(() =>
      withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, async () => {
        await loader.load(modelsDir, { skipAlreadyRegistered: true });
      })
    );
    // a fresh registry: neither registered nor in the lazy index
    assertEquals(modelRegistry.get(modelType), undefined);
    assertEquals(modelRegistry.isLazy(modelType), false);

    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      dataCatalog,
    );
    const resolver = new ModelResolver(defRepo, { repoDir, dataRepo });
    const evaluator = new CelEvaluator();
    const state = (ctx: Record<string, unknown>) =>
      evaluator.evaluateAsync("data.lifecycleState('change')", ctx);

    assertEquals(
      await state(resolver.buildLightContext(new RunSensitiveValues())),
      "draft",
    );
    await writeLifecycleRecord(
      { repo: dataRepo, type: modelType, modelId: change.id },
      {
        state: "planned",
        previousState: "draft",
        method: "plan",
        lifecycleOwner: modelType.normalized,
        transitionedAt: "2026-12-12T00:00:00.000Z",
      },
    );
    assertEquals(
      await state(await resolver.buildContext(new RunSensitiveValues())),
      "planned",
    );
    assertEquals(
      await state(resolver.buildLightContext(new RunSensitiveValues())),
      "planned",
    );
  } finally {
    modelRegistry.invalidateType(type);
    modelRegistry.clearLoadersForTesting();
    extensionCatalog.close();
    dataCatalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
