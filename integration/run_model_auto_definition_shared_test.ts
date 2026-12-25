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
import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createWorkerModelRunDeps } from "../src/libswamp/worker/run_deps.ts";

await initializeLogging({});

type Ctx = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

async function initRepo(repoDir: string, datastorePath: string) {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    marker.trimEnd() + "\n" + [
      "datastore:",
      "  type: filesystem",
      `  path: ${JSON.stringify(datastorePath)}`,
      "  format: 3",
    ].join("\n") + "\n",
  );
}

function open(repoDir: string): Promise<Ctx> {
  return requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

interface Fixture {
  repoA: string;
  repoB: string;
  parentType: ModelType;
  childType: ModelType;
  childName: string;
}

async function withClones(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const parentType = ModelType.create(`test/run-model-parent-${suffix}`);
  const childType = ModelType.create(`test/run-model-child-${suffix}`);
  const childName = `item-${suffix}`;
  modelRegistry.register({
    type: childType,
    version: "2026.01.01.1",
    methods: {
      ping: {
        description: "does nothing",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });
  modelRegistry.register({
    type: parentType,
    version: "2026.01.01.1",
    methods: {
      spawn: {
        description: "creates the child on first use",
        arguments: z.object({}),
        execute: async (_args, context) => {
          const result = await context.runModel!({
            modelType: childType.normalized,
            name: childName,
            method: "ping",
          });
          if (!result.ok) throw new Error(result.error.message);
          return {};
        },
      },
    },
  });
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-run-model-shared-" }),
  );
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoA = join(dir, "a");
    const repoB = join(dir, "b");
    await initRepo(repoA, datastorePath);
    await initRepo(repoB, datastorePath);
    await fn({ repoA, repoB, parentType, childType, childName });
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync();
    modelRegistry.invalidateType(parentType);
    modelRegistry.invalidateType(childType);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

// each clone authors its own parent; only the child is created on first use
async function spawnFrom(ctx: Ctx, repoDir: string, f: Fixture) {
  const parentName = `parent-${crypto.randomUUID().slice(0, 8)}`;
  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: undefined },
    () =>
      ctx.repoContext.definitionRepo.save(
        f.parentType,
        Definition.create({ name: parentName, globalArguments: {} }),
      ),
  );
  const deps = await createWorkerModelRunDeps(repoDir, ctx.repoContext);
  const errors: string[] = [];
  await runInRootUnitOfWork(ctx.repoContext, { flush: undefined }, async () => {
    for await (
      const event of modelMethodRun(
        libSwampContextForRepo(ctx.repoContext),
        deps,
        {
          modelIdOrName: parentName,
          methodName: "spawn",
          inputs: {},
          lastEvaluated: false,
          skipAllReports: true,
        },
      )
    ) {
      if (event.kind === "error") errors.push(JSON.stringify(event));
    }
  });
  assertEquals(errors, []);
}

async function childIds(ctx: Ctx, f: Fixture): Promise<string[]> {
  return (await ctx.repoContext.definitionRepo.findAllIncludingAutoGlobal())
    .filter((entry) => entry.definition.name === f.childName)
    .map((entry) => entry.definition.id);
}

Deno.test("runModel: a behavior created by type on one clone is the one another clone sharing the v3 datastore finds and uses, not a second behavior of the same name", async () => {
  await withClones(async (f) => {
    const a = await open(f.repoA);
    await spawnFrom(a, f.repoA, f);
    const created = await childIds(a, f);
    assertEquals(created.length, 1, "clone A created the child once");
    await closeV3Datastores();

    const b = await open(f.repoB);
    assertEquals(await childIds(b, f), created, "clone B finds A's child");
    await spawnFrom(b, f.repoB, f);
    assertEquals(
      await childIds(b, f),
      created,
      "clone B reuses A's child instead of creating its own",
    );
    await closeV3Datastores();

    for (const repo of [f.repoA, f.repoB]) {
      const childFile = join(
        repo,
        "models",
        f.childType.toDirectoryPath(),
        `${f.childName}.yaml`,
      );
      assert(!(await exists(childFile)), `${childFile} was written`);
    }
  });
});
