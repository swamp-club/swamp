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
import { Data } from "../src/domain/data/data.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RetentionPolicy } from "../src/domain/retention/retention_policy.ts";
import type { DatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import type { DatastorePathResolver } from "../src/domain/datastore/datastore_path_resolver.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { DefaultDatastorePathResolver } from "../src/infrastructure/persistence/default_datastore_path_resolver.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { catalogDbPath } from "../src/infrastructure/persistence/repository_factory.ts";
import { SWAMP_SUBDIRS } from "../src/infrastructure/persistence/paths.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import {
  acquireModelLocks,
  createDatastoreLock,
  createModelLock,
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
  tryAcquireModelLock,
} from "../src/cli/repo_context.ts";
import {
  asTryLock,
  DatastoreLockLeases,
} from "../src/serve/datastore_locks.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { runRepoRetention } from "../src/libswamp/retention/run.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  DAY_MS,
  saveAgedDataVersions,
} from "../src/libswamp/retention/retention_fixture_test_helpers.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/retention-lock");
const MODEL = "m1";
const NAME = "_lifecycle_intent";

interface Repo {
  repoDir: string;
  config: DatastoreConfig;
  resolver: DatastorePathResolver;
  catalog: CatalogStore;
  data: FileSystemUnifiedDataRepository;
  runs: YamlWorkflowRunRepository;
}

async function withRepo(fn: (repo: Repo) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-retention-lock-" });
  const repoDir = join(dir, "repo");
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(dir, "home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const resolver = new DefaultDatastorePathResolver(repoDir, datastoreConfig);
  const catalog = new CatalogStore(catalogDbPath(repoDir, resolver));
  try {
    await fn({
      repoDir,
      config: datastoreConfig,
      resolver,
      catalog,
      data: new FileSystemUnifiedDataRepository(
        repoDir,
        resolver.resolvePath(SWAMP_SUBDIRS.data),
        catalog,
      ),
      runs: new YamlWorkflowRunRepository(
        repoDir,
        undefined,
        resolver.resolvePath(SWAMP_SUBDIRS.workflowRuns),
      ),
    });
  } finally {
    catalog.close();
    await flushDatastoreSync().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function save(repo: Repo, n: number) {
  return repo.data.save(
    TYPE,
    MODEL,
    Data.create({
      name: NAME,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 1,
      tags: { type: "resource", specName: NAME },
      ownerDefinition: { ownerType: "model-method", ownerRef: MODEL },
    }),
    new TextEncoder().encode(`{"v":${n}}`),
  );
}

function latestMarker(repo: Repo): Promise<string> {
  return Deno.readTextFile(
    join(repo.data.getContentPath(TYPE, MODEL, NAME, 1), "..", "..", "latest"),
  );
}

function versionLimitPass(repo: Repo) {
  return retentionPass(repo, {}, ["versionLimits"]);
}

function retentionPass(
  repo: Repo,
  config: Parameters<typeof RetentionPolicy.fromConfig>[0],
  kinds: Array<"versionLimits" | "data">,
  record?: string[],
) {
  const policy = RetentionPolicy.fromConfig(config);
  return runRepoRetention(
    {
      repoDir: repo.repoDir,
      datastoreResolver: repo.resolver,
      dataRepos: {
        catalogStore: repo.catalog,
        unifiedDataRepo: repo.data,
        workflowRunRepo: repo.runs,
      },
      runBatch: async (fn) => {
        const result = await fn();
        record?.push("committed");
        return result;
      },
      // as serve wires it
      tryLockBehavior: async (modelType, modelId) => {
        const release = await tryAcquireModelLock(
          repo.config,
          { modelType, modelId },
          repo.repoDir,
          repo.catalog,
        );
        if (release === undefined) return undefined;
        record?.push("locked");
        return async () => {
          record?.push("released");
          await release();
        };
      },
    },
    { policy, batchSize: 100, kinds },
  );
}

/** calls during() once, at the point the pass rewrites NAME's latest marker */
function barrierAtLatestRewrite(repo: Repo, during: () => Promise<void>) {
  const target = repo.data as unknown as {
    writeLatestMarker: (...args: unknown[]) => Promise<void>;
  };
  const original = target.writeLatestMarker.bind(repo.data);
  let fired = false;
  target.writeLatestMarker = async (...args: unknown[]) => {
    if (!fired && args[2] === NAME) {
      fired = true;
      await during();
    }
    return original(...args);
  };
  return () => fired;
}

Deno.test("retention: a version-limit pass never moves latest back over a version a run holding the behavior's lock writes meanwhile", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    const lock = await acquireModelLocks(repo.config, [{
      modelType: TYPE.normalized,
      modelId: MODEL,
    }], repo.repoDir);
    try {
      // the run writes v3 inside the pass's window, or after a pass that left
      // the busy behavior alone
      const fired = barrierAtLatestRewrite(repo, async () => {
        await save(repo, 3);
      });
      await versionLimitPass(repo);
      if (!fired()) await save(repo, 3);
    } finally {
      await lock.release();
    }
    // the marker is what a datastore push carries and a catalog rebuild reads
    assertEquals(await latestMarker(repo), "3");
    assertEquals(repo.data.getLatestVersionSync(TYPE, MODEL, NAME), 3);
  });
});

function holdLock(repo: Repo) {
  return acquireModelLocks(repo.config, [{
    modelType: TYPE.normalized,
    modelId: MODEL,
  }], repo.repoDir);
}

Deno.test("retention: a behavior whose lock a run holds is skipped without waiting, and a later pass collects it", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    const lock = await holdLock(repo);
    try {
      // a skipped name leaves the pass incomplete, so its cutoff is not taken
      // as done
      const result = await versionLimitPass(repo);
      assertEquals(result.complete, false);
      assertEquals(await repo.data.listVersions(TYPE, MODEL, NAME), [1, 2]);
    } finally {
      await lock.release();
    }
    await versionLimitPass(repo);
    assertEquals(await repo.data.listVersions(TYPE, MODEL, NAME), [2]);
    assertEquals(await latestMarker(repo), "2");
  });
});

Deno.test("retention: a batch's behavior locks are released only after the batch commits", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    const record: string[] = [];
    await retentionPass(repo, {}, ["versionLimits"], record);
    assertEquals(record, ["locked", "committed", "released"]);
    assertEquals(await repo.data.listVersions(TYPE, MODEL, NAME), [2]);
  });
});

Deno.test("retention: the data age pass also leaves a behavior a run holds the lock of", async () => {
  await withRepo(async (repo) => {
    await saveAgedDataVersions(
      repo.data,
      TYPE,
      MODEL,
      "log",
      [3 * DAY_MS, 2 * DAY_MS],
    );
    const lock = await holdLock(repo);
    try {
      const result = await retentionPass(repo, { data: "1d" }, ["data"]);
      assertEquals(result.complete, false);
      assertEquals(await repo.data.listVersions(TYPE, MODEL, "log"), [1, 2]);
    } finally {
      await lock.release();
    }
    await retentionPass(repo, { data: "1d" }, ["data"]);
    assertEquals(await repo.data.listVersions(TYPE, MODEL, "log"), []);
  });
});

const BEHAVIOR = { modelType: TYPE.normalized, modelId: MODEL };

Deno.test("tryAcquireModelLock: a behavior leased to a member through serve's lease manager is busy to retention, and free once released", async () => {
  await withRepo(async (repo) => {
    const leases = new DatastoreLockLeases({
      createLock: async (target) =>
        asTryLock(
          await createModelLock(
            repo.config,
            target.kind === "model" ? target.modelType : "",
            target.kind === "model" ? target.modelId : "",
          ),
        ),
    });
    try {
      const outcome = await leases.acquire({
        principal: "user:member",
        target: { kind: "model", ...BEHAVIOR },
        ttlMs: 30_000,
        waitMs: 0,
        signal: new AbortController().signal,
      });
      assertEquals(outcome.kind, "acquired");
      assertEquals(
        await tryAcquireModelLock(repo.config, BEHAVIOR, repo.repoDir),
        undefined,
      );
    } finally {
      await leases.dispose();
    }
    const release = await tryAcquireModelLock(
      repo.config,
      BEHAVIOR,
      repo.repoDir,
    );
    assert(release !== undefined, "free once the lease is gone");
    await release();
  });
});

Deno.test("tryAcquireModelLock: on a format 3 datastore one attempt finds a held behavior busy, leaves the queued run its turn, and takes it once free", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-retention-lock-v3-" }),
  );
  const repoDir = join(dir, "repo");
  const datastorePath = join(dir, "datastore");
  try {
    await initializeV3Datastore(datastorePath, "test");
    await Deno.mkdir(repoDir, { recursive: true });
    const homeDir = join(dir, "home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const markerPath = join(repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).trimEnd() +
        `\ndatastore:\n  type: filesystem\n  path: ${
          JSON.stringify(datastorePath)
        }\n  format: 3\n`,
    );
    const ctx = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    try {
      const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
      const holder = await acquireModelLocks(
        datastoreConfig,
        [BEHAVIOR],
        repoDir,
      );
      let waiterHolds = false;
      const waiter = acquireModelLocks(datastoreConfig, [BEHAVIOR], repoDir)
        .then((locks) => {
          waiterHolds = true;
          return locks;
        });
      assertEquals(
        await tryAcquireModelLock(datastoreConfig, BEHAVIOR, repoDir),
        undefined,
      );
      await holder.release();
      const waiting = await waiter;
      assert(waiterHolds, "the queued run took the lock after the holder");
      assertEquals(
        await tryAcquireModelLock(datastoreConfig, BEHAVIOR, repoDir),
        undefined,
      );
      await waiting.release();
      const release = await tryAcquireModelLock(
        datastoreConfig,
        BEHAVIOR,
        repoDir,
      );
      assert(release !== undefined, "free once the run released it");
      await release();
    } finally {
      ctx.repoContext.catalogStore.close();
    }
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("retention: a batch tries each behavior's lock once, and a release that throws still releases the rest", async () => {
  await withRepo(async (repo) => {
    for (const model of ["m1", "m2"]) {
      for (const name of ["a", "b"]) {
        for (let n = 1; n <= 2; n++) {
          await repo.data.save(
            TYPE,
            model,
            Data.create({
              name,
              contentType: "application/json",
              lifetime: "infinite",
              garbageCollection: 1,
              tags: { type: "resource", specName: name },
              ownerDefinition: { ownerType: "model-method", ownerRef: model },
            }),
            new TextEncoder().encode(`{"v":${n}}`),
          );
        }
      }
    }
    const tried: string[] = [];
    const released: string[] = [];
    await runRepoRetention(
      {
        repoDir: repo.repoDir,
        datastoreResolver: repo.resolver,
        dataRepos: {
          catalogStore: repo.catalog,
          unifiedDataRepo: repo.data,
          workflowRunRepo: repo.runs,
        },
        runBatch: (fn) => fn(),
        tryLockBehavior: (_type, modelId) => {
          tried.push(modelId);
          return Promise.resolve(() => {
            released.push(modelId);
            return modelId === "m1"
              ? Promise.reject(new Error("release failed"))
              : Promise.resolve();
          });
        },
      },
      {
        policy: RetentionPolicy.fromConfig({}),
        batchSize: 100,
        kinds: ["versionLimits"],
      },
    );
    assertEquals(tried.sort(), ["m1", "m2"]);
    assertEquals(released.sort(), ["m1", "m2"]);
  });
});

Deno.test("retention: a lock that cannot be taken counts its behavior as failed and the pass goes on to the next", async () => {
  await withRepo(async (repo) => {
    for (const model of ["m1", "m2"]) {
      for (let n = 1; n <= 2; n++) {
        await repo.data.save(
          TYPE,
          model,
          Data.create({
            name: NAME,
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 1,
            tags: { type: "resource", specName: NAME },
            ownerDefinition: { ownerType: "model-method", ownerRef: model },
          }),
          new TextEncoder().encode(`{"v":${n}}`),
        );
      }
    }
    const result = await runRepoRetention(
      {
        repoDir: repo.repoDir,
        datastoreResolver: repo.resolver,
        dataRepos: {
          catalogStore: repo.catalog,
          unifiedDataRepo: repo.data,
          workflowRunRepo: repo.runs,
        },
        runBatch: (fn) => fn(),
        tryLockBehavior: (_type, modelId) =>
          modelId === "m1"
            ? Promise.reject(new Error("lock backend down"))
            : Promise.resolve(() => Promise.resolve()),
      },
      {
        policy: RetentionPolicy.fromConfig({}),
        batchSize: 100,
        kinds: ["versionLimits"],
      },
    );
    assertEquals(result.complete, false);
    assertEquals(await repo.data.listVersions(TYPE, "m1", NAME), [1, 2]);
    assertEquals(await repo.data.listVersions(TYPE, "m2", NAME), [2]);
  });
});

Deno.test("tryAcquireModelLock: a busy filesystem behavior lock is tried once and never waited for", async () => {
  await withRepo(async (repo) => {
    const holder = await holdLock(repo);
    const original = FileLock.prototype.acquire;
    let waits = 0;
    FileLock.prototype.acquire = function (
      this: FileLock,
      ...args: Parameters<typeof original>
    ) {
      waits++;
      return original.apply(this, args);
    };
    try {
      assertEquals(
        await tryAcquireModelLock(repo.config, BEHAVIOR, repo.repoDir),
        undefined,
      );
    } finally {
      FileLock.prototype.acquire = original;
      await holder.release();
    }
    // acquire is the only path that sleeps or joins a queue
    assertEquals(waits, 0);
  });
});

function fakeRetention(
  repo: Repo,
  options: {
    tryLock: (
      modelType: string,
      modelId: string,
    ) => Promise<(() => Promise<void>) | undefined>;
    runBatch?: <T>(fn: () => Promise<T>) => Promise<T>;
  },
) {
  return runRepoRetention(
    {
      repoDir: repo.repoDir,
      datastoreResolver: repo.resolver,
      dataRepos: {
        catalogStore: repo.catalog,
        unifiedDataRepo: repo.data,
        workflowRunRepo: repo.runs,
      },
      runBatch: options.runBatch ?? ((fn) => fn()),
      tryLockBehavior: options.tryLock,
    },
    {
      policy: RetentionPolicy.fromConfig({}),
      batchSize: 100,
      kinds: ["versionLimits"],
    },
  );
}

Deno.test("retention: a provider lock that waits is tried before the batch's gate, never inside it", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    const events: string[] = [];
    let inGate = false;
    await fakeRetention(repo, {
      tryLock: async (_type, modelId) => {
        events.push(inGate ? `tried ${modelId} inside the gate` : "tried");
        // a provider's bounded wait, which must not hold the gate
        await new Promise((resolve) => setTimeout(resolve, 0));
        return () => Promise.resolve();
      },
      runBatch: async (fn) => {
        inGate = true;
        events.push("gate");
        try {
          return await fn();
        } finally {
          inGate = false;
        }
      },
    });
    assertEquals(events, ["tried", "gate"]);
    assertEquals(await repo.data.listVersions(TYPE, MODEL, NAME), [2]);
  });
});

Deno.test("retention: a version a run writes after the candidates are read and before the lock is taken is kept as latest", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    await fakeRetention(repo, {
      tryLock: async (modelType, modelId) => {
        // the run finishes and lets go just before retention takes the lock
        await save(repo, 3);
        return await tryAcquireModelLock(
          repo.config,
          { modelType, modelId },
          repo.repoDir,
          repo.catalog,
        );
      },
    });
    assertEquals(await repo.data.listVersions(TYPE, MODEL, NAME), [3]);
    assertEquals(await latestMarker(repo), "3");
  });
});

Deno.test("retention: a batch that throws still releases the locks taken for it", async () => {
  await withRepo(async (repo) => {
    await save(repo, 1);
    await save(repo, 2);
    const released: string[] = [];
    const result = await fakeRetention(repo, {
      tryLock: (_type, modelId) =>
        Promise.resolve(() => {
          released.push(modelId);
          return Promise.resolve();
        }),
      runBatch: () => Promise.reject(new Error("commit failed")),
    });
    assertEquals(released, [MODEL]);
    assertEquals(result.complete, false);
  });
});

Deno.test("retention: an age batch that reaches a behavior it never locked ends there, and a later batch locks and collects it", async () => {
  await withRepo(async (repo) => {
    // a1's aged versions fill the candidate budget, yet its live latest keeps
    // them, so the batch walks on to b2, which was never a candidate
    await saveAgedDataVersions(
      repo.data,
      TYPE,
      "a1",
      "kept",
      [3 * DAY_MS, 3 * DAY_MS, 3 * DAY_MS, 0],
    );
    await saveAgedDataVersions(
      repo.data,
      TYPE,
      "b2",
      "log",
      [3 * DAY_MS, 2 * DAY_MS],
    );
    const tried: string[] = [];
    const result = await runRepoRetention(
      {
        repoDir: repo.repoDir,
        datastoreResolver: repo.resolver,
        dataRepos: {
          catalogStore: repo.catalog,
          unifiedDataRepo: repo.data,
          workflowRunRepo: repo.runs,
        },
        runBatch: (fn) => fn(),
        tryLockBehavior: async (modelType, modelId) => {
          tried.push(modelId);
          return await tryAcquireModelLock(
            repo.config,
            { modelType, modelId },
            repo.repoDir,
            repo.catalog,
          );
        },
      },
      {
        policy: RetentionPolicy.fromConfig({ data: "1d" }),
        batchSize: 2,
        kinds: ["data"],
      },
    );
    assertEquals(await repo.data.listVersions(TYPE, "b2", "log"), []);
    assertEquals(tried.includes("b2"), true);
    assertEquals(result.complete, true);
  });
});

Deno.test("tryAcquireModelLock: while a structural command holds the datastore's global lock every behavior is busy to retention", async () => {
  await withRepo(async (repo) => {
    const global = await createDatastoreLock(repo.config);
    await global.acquire();
    try {
      assertEquals(
        await tryAcquireModelLock(repo.config, BEHAVIOR, repo.repoDir),
        undefined,
      );
    } finally {
      await global.release();
    }
    const release = await tryAcquireModelLock(
      repo.config,
      BEHAVIOR,
      repo.repoDir,
    );
    assert(release !== undefined, "free once the global lock is released");
    await release();
  });
});

Deno.test("tryAcquireModelLock: a global lock taken just after the behavior lock makes it give the behavior lock back", async () => {
  await withRepo(async (repo) => {
    const global = await createDatastoreLock(repo.config);
    const original = FileLock.prototype.tryAcquire;
    let globalTaken = false;
    FileLock.prototype.tryAcquire = async function (
      this: FileLock,
      ...args: Parameters<typeof original>
    ) {
      const taken = await original.apply(this, args);
      if (taken && !globalTaken) {
        globalTaken = true;
        await global.acquire();
      }
      return taken;
    };
    try {
      assertEquals(
        await tryAcquireModelLock(repo.config, BEHAVIOR, repo.repoDir),
        undefined,
      );
    } finally {
      FileLock.prototype.tryAcquire = original;
      await global.release();
    }
    // the behavior lock it gave back is free for a run
    const run = await holdLock(repo);
    await run.release();
  });
});

Deno.test("retention on format 3: a version-limit pass never moves latest back over a version a run holding the behavior's lock commits meanwhile", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-retention-latest-v3-" }),
  );
  const repoDir = join(dir, "repo");
  const datastorePath = join(dir, "datastore");
  try {
    await initializeV3Datastore(datastorePath, "test");
    await Deno.mkdir(repoDir, { recursive: true });
    const homeDir = join(dir, "home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const markerPath = join(repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).trimEnd() +
        `\ndatastore:\n  type: filesystem\n  path: ${
          JSON.stringify(datastorePath)
        }\n  format: 3\n`,
    );
    const { repoContext, datastoreResolver } =
      await requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    const repo = repoContext.unifiedDataRepo;
    const modelId = crypto.randomUUID();
    const save = (n: number) =>
      runInRootUnitOfWork(repoContext, { flush: undefined }, () =>
        repo.save(
          TYPE,
          modelId,
          Data.create({
            name: NAME,
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 1,
            tags: { type: "resource", specName: NAME },
            ownerDefinition: { ownerType: "model-method", ownerRef: modelId },
          }),
          new TextEncoder().encode(`{"v":${n}}`),
        ));
    try {
      await save(1);
      await save(2);
      const lock = await acquireModelLocks(datastoreConfig, [{
        modelType: TYPE.normalized,
        modelId,
      }], repoDir);
      let reached!: () => void;
      const atBarrier = new Promise<void>((resolve) => (reached = resolve));
      let resume!: () => void;
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      const target = repo as unknown as {
        writeLatestMarker: (...args: unknown[]) => Promise<void>;
      };
      const original = target.writeLatestMarker.bind(repo);
      target.writeLatestMarker = async (...args: unknown[]) => {
        if (args[2] === NAME) {
          reached();
          await resumed;
        }
        return original(...args);
      };
      try {
        const pass = runInRootUnitOfWork(
          repoContext,
          { flush: undefined },
          () =>
            runRepoRetention(
              {
                repoDir,
                datastoreResolver,
                dataRepos: {
                  catalogStore: repoContext.catalogStore,
                  unifiedDataRepo: repo,
                  workflowRunRepo: repoContext.workflowRunRepo,
                },
                runBatch: (fn) => fn(),
                // as serve wires it
                tryLockBehavior: async (modelType, behaviorId) => {
                  const release = await tryAcquireModelLock(
                    datastoreConfig,
                    { modelType, modelId: behaviorId },
                    repoDir,
                    repoContext.catalogStore,
                  );
                  return release === undefined ? undefined : release;
                },
              },
              {
                policy: RetentionPolicy.fromConfig({}),
                batchSize: 100,
                kinds: ["versionLimits"],
              },
            ),
        );
        // the run commits v3 while the pass is at its latest rewrite, or after
        // a pass that left the busy behavior alone
        await Promise.race([atBarrier, pass]);
        await save(3);
        resume();
        await pass;
      } finally {
        resume();
        target.writeLatestMarker = original;
        await lock.release();
      }
      assertEquals(
        await Deno.readTextFile(
          join(
            repo.getContentPath(TYPE, modelId, NAME, 1),
            "..",
            "..",
            "latest",
          ),
        ),
        "3",
      );
      assertEquals(repo.getLatestVersionSync(TYPE, modelId, NAME), 3);
    } finally {
      repoContext.catalogStore.close();
    }
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync().catch(() => {});
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
