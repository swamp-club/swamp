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
import { assertEquals } from "@std/assert";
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
  resolveDatastoreForRepo,
  tryAcquireModelLock,
} from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { runRepoRetention } from "../src/libswamp/retention/run.ts";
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
      const result = await versionLimitPass(repo);
      assertEquals(result.complete, true);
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
      await retentionPass(repo, { data: "1d" }, ["data"]);
      assertEquals(await repo.data.listVersions(TYPE, MODEL, "log"), [1, 2]);
    } finally {
      await lock.release();
    }
    await retentionPass(repo, { data: "1d" }, ["data"]);
    assertEquals(await repo.data.listVersions(TYPE, MODEL, "log"), []);
  });
});
