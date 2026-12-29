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
  assertEquals,
  assertInstanceOf,
  assertMatch,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { getRegisteredLockKeys } from "../infrastructure/persistence/datastore_sync_coordinator.ts";
import { WorkflowExecutionService } from "../domain/workflows/execution_service.ts";
import {
  createStepLockHook,
  createWorkflowRunDeps,
  executeWorkflowWithLocks,
  refreshCatalogAfterLockPull,
} from "./deps.ts";
import { walk } from "@std/fs";
import { join } from "@std/path";
import { resolveDatastoreForRepo } from "../cli/repo_context.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import { isCustomDatastoreConfig } from "../domain/datastore/datastore_config.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { RepoService } from "../domain/repo/repo_service.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type { RunTrackerRepository } from "../domain/models/run_tracker_repository.ts";
import type { DefinitionNameIndex } from "../infrastructure/persistence/definition_id_index.ts";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import type { WorkflowTelemetrySink } from "../libswamp/workflows/run.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { createLegacyUnitOfWork } from "../infrastructure/persistence/legacy_unit_of_work.ts";
import { useUnitOfWorkFactoryForTesting } from "../infrastructure/persistence/repo_unit_of_work.ts";
import { createSyncGate } from "./sync_gate.ts";
import { waitFor } from "@swamp-club/swamp-testing";

import "../domain/models/models.ts";

await initializeLogging({});

/**
 * `createWorkflowRunDeps` only reads a handful of fields off the context to
 * assemble the deps object, so a partial stub is enough to observe how the
 * telemetry sink is threaded through.
 */
function stubRepoContext(): RepositoryContext {
  return {
    workflowRepo: {},
    workflowRunRepo: {},
    catalogStore: {},
    unifiedDataRepo: { namespace: "test" },
    definitionRepo: { attachedNameIndex: () => undefined },
    autoDefinitionsDir: "/tmp/auto-definitions",
    markDirty: () => {},
    eventBus: {},
  } as unknown as RepositoryContext;
}

const datastoreConfig = { type: "filesystem" } as unknown as DatastoreConfig;

Deno.test("createWorkflowRunDeps: sets telemetrySink when one is supplied", async () => {
  const sink: WorkflowTelemetrySink = {
    parentInvocationId: "parent-1",
    recordChildInvocation: () => Promise.resolve(),
  };

  const deps = await createWorkflowRunDeps(
    "/tmp/repo",
    stubRepoContext(),
    datastoreConfig,
    undefined,
    undefined,
    { telemetrySink: sink },
  );

  assertEquals(deps.telemetrySink, sink);
});

Deno.test("createWorkflowRunDeps: a superseded run's row is closed in serve's run tracker", async () => {
  const runTracker = {} as RunTrackerRepository;
  const deps = await createWorkflowRunDeps(
    "/tmp/repo",
    stubRepoContext(),
    datastoreConfig,
    undefined,
    runTracker,
  );

  assertStrictEquals(deps.supersede?.runTracker, runTracker);
});

Deno.test("createWorkflowRunDeps: leaves telemetrySink undefined by default", async () => {
  // Callers that are not a serve-executed run must stay a no-op — libswamp
  // only constructs its telemetry bridge when the sink is present.
  const deps = await createWorkflowRunDeps(
    "/tmp/repo",
    stubRepoContext(),
    datastoreConfig,
  );

  assertEquals(deps.telemetrySink, undefined);
});

Deno.test("createWorkflowRunDeps: createExecutionService produces a WorkflowExecutionService", async () => {
  const deps = await createWorkflowRunDeps(
    "/tmp/repo",
    stubRepoContext(),
    datastoreConfig,
  );

  const service = deps.createExecutionService(
    {} as never,
    {} as never,
    "/tmp/repo",
    {} as never,
  );

  assertInstanceOf(service, WorkflowExecutionService);
});

Deno.test("createWorkflowRunDeps: the execution service reads serve's definition name index", async () => {
  const nameIndex: DefinitionNameIndex = {
    findByName: () => Promise.resolve(null),
  };
  const context = stubRepoContext();
  context.definitionRepo = {
    attachedNameIndex: () => nameIndex,
  } as unknown as RepositoryContext["definitionRepo"];
  const handed: DefinitionNameIndex[] = [];
  const original = WorkflowExecutionService.prototype.useDefinitionNameIndex;
  WorkflowExecutionService.prototype.useDefinitionNameIndex = function (
    index,
  ) {
    handed.push(index);
    return original.call(this, index);
  };
  try {
    const deps = await createWorkflowRunDeps(
      "/tmp/repo",
      context,
      datastoreConfig,
    );
    deps.createExecutionService(
      {} as never,
      {} as never,
      "/tmp/repo",
      {} as never,
    );
  } finally {
    WorkflowExecutionService.prototype.useDefinitionNameIndex = original;
  }

  assertEquals(handed, [nameIndex]);
});

function stubSyncService(): DatastoreSyncService & { pushCalledCount: number } {
  const svc = {
    pushCalledCount: 0,
    pullChanged: () => Promise.resolve(),
    pushChanged: () => {
      svc.pushCalledCount++;
      return Promise.resolve();
    },
    markDirty: () => Promise.resolve(),
  };
  return svc;
}

function stubRepoContextWithRepos(): RepositoryContext {
  return {
    workflowRepo: {
      findByName: () => Promise.resolve(null),
      findById: () => Promise.resolve(null),
      findAll: () => Promise.resolve([]),
    },
    workflowRunRepo: {},
    catalogStore: { invalidate: () => {} },
    unifiedDataRepo: { namespace: "test" },
    definitionRepo: { attachedNameIndex: () => undefined },
    autoDefinitionsDir: "/tmp/auto-definitions",
    markDirty: () => {},
    eventBus: {},
  } as unknown as RepositoryContext;
}

Deno.test("executeWorkflowWithLocks: calls pushChanged after run completes", async () => {
  const syncService = stubSyncService();
  const ctx = stubRepoContextWithRepos();

  await executeWorkflowWithLocks(
    "/tmp/repo",
    ctx,
    datastoreConfig,
    { workflowIdOrName: "nonexistent" },
    new AbortController().signal,
    () => {},
    syncService,
    undefined,
    { syncGate: undefined },
  );

  assertEquals(syncService.pushCalledCount, 1);
});

Deno.test("executeWorkflowWithLocks: calls pushChanged even when onEvent throws", async () => {
  const syncService = stubSyncService();
  const ctx = stubRepoContextWithRepos();

  let threw = false;
  try {
    await executeWorkflowWithLocks(
      "/tmp/repo",
      ctx,
      datastoreConfig,
      { workflowIdOrName: "nonexistent" },
      new AbortController().signal,
      () => {
        throw new Error("deliberate onEvent failure");
      },
      syncService,
      undefined,
      { syncGate: undefined },
    );
  } catch {
    threw = true;
  }

  assertEquals(threw, true);
  assertEquals(syncService.pushCalledCount, 1);
});

Deno.test("executeWorkflowWithLocks: skips pushChanged when no syncService", async () => {
  const ctx = stubRepoContextWithRepos();

  await executeWorkflowWithLocks(
    "/tmp/repo",
    ctx,
    datastoreConfig,
    { workflowIdOrName: "nonexistent" },
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    { syncGate: undefined },
  );
});

Deno.test("executeWorkflowWithLocks: runs in one root unit whose flush is the post-run push, if any", async () => {
  for (const syncService of [stubSyncService(), undefined]) {
    const ctx = stubRepoContextWithRepos();
    const roots: { hookMatches: boolean; flushes: boolean }[] = [];
    const dispose = useUnitOfWorkFactoryForTesting((markDirty, options) => {
      if (options.role === "root") {
        roots.push({
          hookMatches: markDirty === ctx.markDirty,
          flushes: options.flush !== undefined,
        });
      }
      return createLegacyUnitOfWork(markDirty, {
        flush: options.flush,
        parent: options.parent,
        afterCommit: "forward",
      });
    });
    try {
      await executeWorkflowWithLocks(
        "/tmp/repo",
        ctx,
        datastoreConfig,
        { workflowIdOrName: "nonexistent" },
        new AbortController().signal,
        () => {},
        syncService,
        undefined,
        { syncGate: undefined },
      );
    } finally {
      dispose();
    }

    assertEquals(roots, [{
      hookMatches: true,
      flushes: syncService !== undefined,
    }]);
    if (syncService) assertEquals(syncService.pushCalledCount, 1);
  }
});

Deno.test("executeWorkflowWithLocks: the post-run push waits while a pull holds the sync gate", async () => {
  // a poller pull that overlaps a run's push prunes the entries that push
  // commits, so the push must queue behind the pull
  const syncService = stubSyncService();
  const ctx = stubRepoContextWithRepos();
  const gate = createSyncGate();
  await gate.acquire();

  const run = executeWorkflowWithLocks(
    "/tmp/repo",
    ctx,
    datastoreConfig,
    { workflowIdOrName: "nonexistent" },
    new AbortController().signal,
    () => {},
    syncService,
    undefined,
    { syncGate: gate },
  );

  await waitFor(() => gate.waiters === 1, "post-run push queued on the gate");
  assertEquals(syncService.pushCalledCount, 0);

  gate.release();
  await run;

  assertEquals(syncService.pushCalledCount, 1);
  assertEquals(gate.sharedHolders, 0);
});

Deno.test("executeWorkflowWithLocks: post-run pushes of concurrent runs share the gate", async () => {
  const ctx = stubRepoContextWithRepos();
  const gate = createSyncGate();
  let active = 0;
  let maxActive = 0;
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  const syncService: DatastoreSyncService = {
    pullChanged: () => Promise.resolve(),
    pushChanged: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await released;
      active--;
    },
    markDirty: () => Promise.resolve(),
  };

  const runOnce = () =>
    executeWorkflowWithLocks(
      "/tmp/repo",
      ctx,
      datastoreConfig,
      { workflowIdOrName: "nonexistent" },
      new AbortController().signal,
      () => {},
      syncService,
      undefined,
      { syncGate: gate },
    );
  const runs = [runOnce(), runOnce()];

  await waitFor(() => active === 2, "both post-run pushes in flight");
  release();
  await Promise.all(runs);

  assertEquals(maxActive, 2);
});

// Serve runs requests under the locks a client forwarded
// (runAdoptingForwardedLocks). A step run in that scope whose hook did not
// name its locks would have its nested swamp wait on the step's own lock.
Deno.test("createStepLockHook: names the lock it took by the nonce in its lock file", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-step-lock-hook-" });
  try {
    const homeDir = join(repoDir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const modelId = crypto.randomUUID();
    const hook = createStepLockHook(
      repoDir,
      stubRepoContext(),
      datastoreConfig,
      undefined,
      undefined,
    );

    const lock = await hook("test/step-lock-hook", modelId);
    try {
      const nonces: string[] = [];
      for await (
        const entry of walk(datastoreConfig.path, {
          includeDirs: false,
          match: [/\.lock$/],
        })
      ) {
        if (!entry.path.includes(modelId)) continue;
        nonces.push(
          String(JSON.parse(await Deno.readTextFile(entry.path)).nonce),
        );
      }

      assertEquals(nonces.length, 1);
      assertMatch(nonces[0], /^[A-Za-z0-9-]+$/);
      assertEquals(lock.heldLockIds, nonces);
      // the step's scope is given the locks themselves, so a hop's end can
      // re-key them
      assertEquals(lock.lentLocks?.lockIds(), nonces);
    } finally {
      await lock.flush();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
});

Deno.test("createStepLockHook: a step cancelled while waiting for its model lock stops waiting and holds nothing", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-step-lock-hook-" });
  try {
    const homeDir = join(repoDir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const modelId = crypto.randomUUID();
    const hook = createStepLockHook(
      repoDir,
      stubRepoContext(),
      datastoreConfig,
      undefined,
      undefined,
    );
    const held = await hook("test/step-lock-hook", modelId);
    try {
      const abort = new AbortController();
      const waiting = hook(
        "test/step-lock-hook",
        modelId,
        undefined,
        abort.signal,
      );
      abort.abort(new Error("run cancelled"));
      await assertRejects(() => waiting, Error, "run cancelled");
      const lockKeys = getRegisteredLockKeys().filter((key) =>
        key.includes(modelId)
      );
      assertEquals(lockKeys.length, 1);
    } finally {
      await held.flush();
    }
    assertEquals(
      getRegisteredLockKeys().filter((key) => key.includes(modelId)),
      [],
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
});

// a CLI workflow run builds its step lock hook here too, and gives each step's
// lock messages a writer labelled with the step's model
Deno.test("createStepLockHook: asks progressWriter for each step's writer by its model id", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-step-lock-hook-" });
  try {
    const homeDir = join(repoDir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    const asked: string[] = [];
    const hook = createStepLockHook(
      repoDir,
      stubRepoContext(),
      datastoreConfig,
      undefined,
      undefined,
      (modelId) => {
        asked.push(modelId);
        return () => {};
      },
    );
    const modelId = crypto.randomUUID();

    const lock = await hook("test/step-lock-hook", modelId);
    await lock.flush();

    assertEquals(asked, [modelId]);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
});

function recordingCatalogRefresh(answer: boolean | Error) {
  const calls: string[] = [];
  return {
    calls,
    query: {
      refreshModels: (
        models: ReadonlyArray<{ modelType: string; modelId: string }>,
      ) => {
        calls.push(
          `refresh ${
            models.map((m) => `${m.modelType}/${m.modelId}`).join(",")
          }`,
        );
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer);
      },
    },
    catalog: { invalidate: () => calls.push("invalidate") },
  };
}

Deno.test("refreshCatalogAfterLockPull: a scoped pull refreshes only its behaviors, anything else rebuilds the whole catalog", async () => {
  const pulled = [{ modelType: "aws-ec2", modelId: "server-1" }];
  const cases: Array<{
    label: string;
    syncedModels: typeof pulled | undefined;
    answer: boolean | Error;
    calls: string[];
  }> = [
    {
      label: "scoped, populated",
      syncedModels: pulled,
      answer: true,
      calls: ["refresh aws-ec2/server-1"],
    },
    {
      label: "scoped, not populated",
      syncedModels: pulled,
      answer: false,
      calls: ["refresh aws-ec2/server-1", "invalidate"],
    },
    {
      label: "scoped, refresh failed",
      syncedModels: pulled,
      answer: new Error("disk read failed"),
      calls: ["refresh aws-ec2/server-1", "invalidate"],
    },
    {
      label: "unscoped",
      syncedModels: undefined,
      answer: true,
      calls: ["invalidate"],
    },
  ];
  for (const c of cases) {
    const fake = recordingCatalogRefresh(c.answer);
    await refreshCatalogAfterLockPull(
      { syncedModels: c.syncedModels },
      fake.query,
      fake.catalog,
    );
    assertEquals(fake.calls, c.calls, c.label);
  }
});
