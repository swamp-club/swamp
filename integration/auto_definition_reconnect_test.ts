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

// a v2 datastore that syncs a cache: a checkout whose cache lacks a name's
// binding must find the datastore's, refuse to orphan recorded data, and a
// reconnect must survive every later sync

import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  findDefinitionByIdOrName,
  findDefinitionByIdOrNameRecovering,
} from "../src/domain/models/model_lookup.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import {
  configureTestDatastore,
  registerTestDatastoreType,
} from "../src/infrastructure/testing/test_datastore_type.ts";
import {
  acquireModelLocks,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { runCommandInRootUnit } from "../src/cli/command_root_unit.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { createModelGetDeps } from "../src/libswamp/models/get.ts";
import { resolveOrCreateDefinition } from "../src/libswamp/models/direct_execution.ts";
import { orphanedOwnersFinder } from "../src/libswamp/models/orphaned_owners.ts";
import {
  createModelReconnectDeps,
  modelReconnect,
} from "../src/libswamp/models/reconnect.ts";
import { modelRegistry } from "../src/domain/models/model.ts";

await initializeLogging({});

const TYPE = ModelType.create("command/shell");

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-reconnect-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function initRepo(repoDir: string, typeName: string): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  await configureTestDatastore(repoDir, typeName);
}

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

async function open<T>(
  repoDir: string,
  fn: (ctx: Opened) => Promise<T>,
): Promise<T> {
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    return await fn(ctx);
  } finally {
    await flushDatastoreSync();
    ctx.repoContext.catalogStore.close();
  }
}

/** writes under the behavior's lock, whose release pushes what changed */
async function underLock(
  ctx: Opened,
  modelId: string,
  fn: () => Promise<void>,
): Promise<void> {
  const lock = await acquireModelLocks(
    ctx.datastoreConfig,
    [{ modelType: TYPE.normalized, modelId }],
    ctx.repoDir,
    ctx.syncService,
    ctx.repoContext.catalogStore,
  );
  if (lock.synced) ctx.repoContext.catalogStore.invalidate();
  await runCommandInRootUnit(
    ctx.repoContext,
    { push: () => lock.push(), release: lock.release },
    fn,
  );
}

function result(name: string): Data {
  return Data.create({
    name: "result",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 100,
    tags: { type: "resource", modelName: name },
    ownerDefinition: { ownerType: "manual", ownerRef: "test-user" },
  });
}

/** a run: the binding and one data version, published under the lock */
async function runOnce(
  ctx: Opened,
  definition: Definition,
  bindingRepo: YamlDefinitionRepository = ctx.repoContext.autoDefinitionRepo,
): Promise<void> {
  await underLock(ctx, definition.id, async () => {
    await bindingRepo.save(TYPE, definition);
    await ctx.repoContext.unifiedDataRepo.save(
      TYPE,
      definition.id,
      result(definition.name),
      new TextEncoder().encode('{"ok":true}'),
    );
  });
}

async function pull(ctx: Opened): Promise<void> {
  await ctx.syncService?.pullChanged();
  ctx.repoContext.catalogStore.invalidate();
}

async function reconnect(ctx: Opened, name: string, id?: string) {
  const deps = await createModelReconnectDeps({
    definitionRepo: ctx.repoContext.definitionRepo,
    autoDefinitionRepo: ctx.repoContext.autoDefinitionRepo,
    dataRepo: ctx.repoContext.unifiedDataRepo,
    catalogStore: ctx.repoContext.catalogStore,
  });
  let events: Awaited<ReturnType<typeof collect>> = [];
  const target = id ??
    (await ctx.repoContext.dataQueryService.findRecordedOwners(name))
      .find((o) => o.modelName === name)?.modelId;
  assert(target);
  await underLock(ctx, target, async () => {
    events = await collect(
      modelReconnect(createLibSwampContext(), deps, {
        name,
        ...(id ? { id } : {}),
        write: true,
      }),
    );
  });
  return events;
}

function bound(ctx: Opened, name: string) {
  return findDefinitionByIdOrName(ctx.repoContext.definitionRepo, name);
}

Deno.test("auto-definition reconnect: a checkout whose cache lacks a binding finds the datastore's by name and by id", async () => {
  const remote = createInMemoryRemote();
  const { typeName, dispose } = registerTestDatastoreType(remote);
  try {
    await withTempDir(async (dir) => {
      const a = join(dir, "a");
      const b = join(dir, "b");
      await initRepo(a, typeName);
      await initRepo(b, typeName);
      const real = Definition.create({ name: "item-1", type: TYPE.normalized });
      await open(a, (ctx) => runOnce(ctx, real));

      await open(b, async (ctx) => {
        assert(ctx.repoContext.recoverAutoDefinition);
        assertEquals(await bound(ctx, "item-1"), null);
        const found = await findDefinitionByIdOrNameRecovering(
          ctx.repoContext.definitionRepo,
          "item-1",
          ctx.repoContext.recoverAutoDefinition,
          TYPE,
        );
        assertEquals(found?.definition.id, real.id);
      });

      const c = join(dir, "c");
      await initRepo(c, typeName);
      await open(c, async (ctx) => {
        const deps = await createModelGetDeps(ctx.repoContext.definitionRepo, {
          recover: ctx.repoContext.recoverAutoDefinition,
        });
        const byId = await deps.lookupDefinitionById!(real.id);
        assertEquals(byId?.definition.name, "item-1");
      });
    });
  } finally {
    dispose();
  }
});

Deno.test("auto-definition reconnect: a pushed shadow is repaired, and every later sync keeps the real id", async () => {
  const remote = createInMemoryRemote();
  const { typeName, dispose } = registerTestDatastoreType(remote);
  try {
    await withTempDir(async (dir) => {
      const a = join(dir, "a");
      const b = join(dir, "b");
      await initRepo(a, typeName);
      await initRepo(b, typeName);
      const real = Definition.create({ name: "item-1", type: TYPE.normalized });
      await open(a, (ctx) => runOnce(ctx, real));
      // what an earlier swamp did on a cache that lacked the binding
      const shadow = Definition.create({
        name: "item-1",
        type: TYPE.normalized,
      });
      await open(b, (ctx) => runOnce(ctx, shadow));

      await open(a, async (ctx) => {
        await pull(ctx);
        assertEquals((await bound(ctx, "item-1"))?.definition.id, shadow.id);
        const events = await reconnect(ctx, "item-1", real.id);
        assertEquals(events.at(-1)?.kind, "completed");
        assertEquals((await bound(ctx, "item-1"))?.definition.id, real.id);
      });

      for (let sync = 0; sync < 2; sync++) {
        await open(b, async (ctx) => {
          await pull(ctx);
          assertEquals((await bound(ctx, "item-1"))?.definition.id, real.id);
          await ctx.syncService?.pushChanged();
        });
        await open(a, async (ctx) => {
          await pull(ctx);
          assertEquals((await bound(ctx, "item-1"))?.definition.id, real.id);
        });
      }
    });
  } finally {
    dispose();
  }
});

Deno.test("auto-definition reconnect: a binding never pushed (a pruned worktree's) is refused as orphaned, then reconnected for every checkout", async () => {
  const remote = createInMemoryRemote();
  const { typeName, dispose } = registerTestDatastoreType(remote);
  try {
    await withTempDir(async (dir) => {
      const worktree = join(dir, "worktree");
      const b = join(dir, "b");
      await initRepo(worktree, typeName);
      await initRepo(b, typeName);
      const real = Definition.create({ name: "item-1", type: TYPE.normalized });
      await open(worktree, (ctx) =>
        runOnce(
          ctx,
          real,
          // checkout-local, as when auto-definitions stay out of the datastore
          new YamlDefinitionRepository(
            worktree,
            undefined,
            join(worktree, ".swamp", "local-auto-definitions"),
            false,
          ),
        ));
      await Deno.remove(worktree, { recursive: true });

      await open(b, async (ctx) => {
        const recovered = await findDefinitionByIdOrNameRecovering(
          ctx.repoContext.definitionRepo,
          "item-1",
          ctx.repoContext.recoverAutoDefinition,
          TYPE,
        );
        assertEquals(recovered, null);
        await pull(ctx);
        await modelRegistry.ensureLoaded();
        const modelDef = modelRegistry.get(TYPE);
        assert(modelDef);
        const refused = await resolveOrCreateDefinition(
          {
            lookupDefinition: (name) => bound(ctx, name),
            getModelDef: () => modelDef,
            saveDefinition: () => {
              throw new Error("an orphaned name must not be created");
            },
            getDefinitionPath: (_type, id) => id,
            findOrphanedOwners: orphanedOwnersFinder(
              ctx.repoContext.definitionRepo,
              ctx.repoContext.catalogStore,
              ctx.repoContext.unifiedDataRepo,
            ),
          },
          TYPE.normalized,
          "item-1",
          "execute",
          {},
          TYPE,
          modelDef,
        );
        assertEquals(refused.ok, false);
        if (!refused.ok) {
          assertEquals(refused.error.code, "behavior_orphaned");
        }

        const events = await reconnect(ctx, "item-1");
        const done = events.at(-1);
        assert(done?.kind === "completed");
        assertEquals((await bound(ctx, "item-1"))?.definition.id, real.id);
      });

      const c = join(dir, "c");
      await initRepo(c, typeName);
      await open(c, async (ctx) => {
        const found = await findDefinitionByIdOrNameRecovering(
          ctx.repoContext.definitionRepo,
          "item-1",
          ctx.repoContext.recoverAutoDefinition,
          TYPE,
        );
        assertEquals(found?.definition.id, real.id);
      });
    });
  } finally {
    dispose();
  }
});
