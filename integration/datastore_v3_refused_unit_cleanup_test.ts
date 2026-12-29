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
import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { WriterFencedError } from "../src/domain/datastore_v3/writer_lease.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import {
  closeV3Datastores,
  keepV3WriterMarkers,
  v3RepositoryFactoryConfig,
  wholeCommandHoldForTesting,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  readWriterMarker,
  writerMarkerPath,
} from "../src/infrastructure/datastore_v3/interrupted_writer_recovery.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import { saveData, saveModel } from "./serve_request_harness.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";
import {
  assertCheckoutsAgree,
  datastoreRecords,
  withV3RowRepos,
} from "./usecase_v3_fixtures.ts";

import {
  dataFilesOf,
  droppedWorkTest,
  latestCount,
  Process,
  refuseData,
  seeded,
} from "./v3_dropped_work_fixtures.ts";

await initializeLogging({});

/** A pid no process has, for a marker whose writer is gone. */
const GONE_PID = 99_999_999;

function filesystemConfig(repos: RowRepos) {
  const config = repos.a.datastoreConfig;
  if (isCustomDatastoreConfig(config) || config.type !== "filesystem") {
    throw new Error("a v3 row runs on a filesystem datastore");
  }
  return config;
}

function inRoot<T>(repos: RowRepos, fn: () => Promise<T>): Promise<T> {
  return runInRootUnitOfWork(repos.a.repoContext, { flush: undefined }, fn);
}

async function localVersions(repos: RowRepos, name: string): Promise<number[]> {
  const versions = new Set<number>();
  for (const key of (await datastoreRecords(repos.repoA)).keys()) {
    const parts = key.split("/");
    const at = parts.indexOf(name);
    if (at > 0 && parts[0] === "data" && /^\d+$/.test(parts[at + 1] ?? "")) {
      versions.add(Number(parts[at + 1]));
    }
  }
  return [...versions].sort((x, y) => x - y);
}

async function latestMarker(
  repos: RowRepos,
  name: string,
): Promise<string | undefined> {
  const key = [...(await datastoreRecords(repos.repoA)).keys()].find((k) =>
    k.split("/").includes(name) && k.endsWith("/latest")
  );
  return key === undefined ? undefined : (await Deno.readTextFile(
    join(swampPath(repos.repoA), ...key.split("/")),
  )).trim();
}

async function recordsOf(repos: RowRepos, name: string): Promise<string[]> {
  return [...(await datastoreRecords(repos.repoA)).keys()].filter((key) =>
    key.split("/").includes(name)
  );
}

function fencedRefusal(error: unknown): WriterFencedError | undefined {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e instanceof WriterFencedError) return e;
  }
  return undefined;
}

async function committedModel(
  repos: RowRepos,
  name: string,
): Promise<Definition> {
  const model = await inRoot(repos, () => saveModel(repos.serveRepo, "m1"));
  await inRoot(repos, () => saveData(repos.serveRepo, model, name));
  return model;
}

/**
 * Sets every file of A's checkout back an hour, so a recovery's replay,
 * which rewrites every committed file, shows in their mtimes.
 */
async function ageCheckout(repos: RowRepos): Promise<Map<string, number>> {
  const old = new Date(Date.now() - 3_600_000);
  const mtimes = new Map<string, number>();
  for (const key of (await datastoreRecords(repos.repoA)).keys()) {
    const path = join(swampPath(repos.repoA), ...key.split("/"));
    await Deno.utime(path, old, old);
    mtimes.set(key, (await Deno.stat(path)).mtime!.getTime());
  }
  return mtimes;
}

async function assertNotReplayed(
  repos: RowRepos,
  before: Map<string, number>,
): Promise<void> {
  for (const [key, mtime] of before) {
    const path = join(swampPath(repos.repoA), ...key.split("/"));
    assertEquals(
      (await Deno.stat(path)).mtime!.getTime(),
      mtime,
      `${key} was rewritten: a recovery ran`,
    );
  }
}

Deno.test("v3 dropped work: a writer refused after another process took its lease keeps its marker, and the next command removes the refused version", async () => {
  // the whole-command hold a bucket writer takes
  using _wholeCommand = wholeCommandHoldForTesting();
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const model = await committedModel(repos, "glass");
    assertEquals(await localVersions(repos, "glass"), [1]);

    const taker = await plantV3WriterLease(datastorePath, { pid: Deno.pid });
    const store = SqliteCommitStore.open(join(datastorePath, "commits.db"));
    try {
      await store.raiseWriterFence(taker.fence);
    } finally {
      await store.close();
    }
    const error = await assertRejects(() =>
      inRoot(repos, () => saveData(repos.serveRepo, model, "glass"))
    );
    assert(fencedRefusal(error) !== undefined, `not fenced: ${error}`);
    assertEquals(await localVersions(repos, "glass"), [1, 2]);

    // A lost the lease, so it cannot recover: its marker stays.
    await closeV3Datastores();
    const marker = await readWriterMarker(repos.repoA);
    assertExists(marker, "a writer that dropped work keeps its marker");
    await taker.release();

    await Deno.writeTextFile(
      writerMarkerPath(repos.repoA),
      JSON.stringify({ ...marker, pid: GONE_PID, instance: undefined }),
    );
    await v3RepositoryFactoryConfig(repos.repoA, filesystemConfig(repos), {
      readOnly: true,
    });
    await closeV3Datastores();
    assertEquals(await localVersions(repos, "glass"), [1]);
    assertEquals(await latestMarker(repos, "glass"), "1");
    assert(await assertCheckoutsAgree(repos, datastorePath, "recovered") > 0);
    await closeV3Datastores();

    const next = await requireInitializedRepoUnlocked({
      repoDir: repos.repoA,
      outputMode: "json",
    });
    await runInRootUnitOfWork(
      next.repoContext,
      { flush: undefined },
      () =>
        saveData(
          { ...repos.serveRepo, repoContext: next.repoContext },
          model,
          "glass",
        ),
    );
    assertEquals(await localVersions(repos, "glass"), [1, 2]);
    await closeV3Datastores();
    assert(await assertCheckoutsAgree(repos, datastorePath, "next write") > 0);
  });
});

Deno.test("v3 dropped work: an abandoned root's files are removed before the command ends, and its marker goes", async () => {
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const model = await committedModel(repos, "glass");
    await runInRootUnitOfWork(repos.a.repoContext, {
      flush: undefined,
      pushWhen: "completed",
    }, async () => {
      await saveData(repos.serveRepo, model, "glass");
      await saveData(repos.serveRepo, model, "dropped");
      throw new Error("the operation failed");
    }).catch(() => {});
    assertEquals(await localVersions(repos, "glass"), [1, 2]);

    await closeV3Datastores();
    assertEquals(await localVersions(repos, "glass"), [1]);
    assertEquals(await latestMarker(repos, "glass"), "1");
    assertEquals(await recordsOf(repos, "dropped"), []);
    assertEquals(await readWriterMarker(repos.repoA), undefined);
    assert(await assertCheckoutsAgree(repos, datastorePath, "abandoned") > 0);
  });
});

Deno.test("v3 dropped work: a use case that threw inside a root that commits leaves none of its files", async () => {
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const model = await committedModel(repos, "glass");
    await inRoot(repos, async () => {
      await saveData(repos.serveRepo, model, "kept");
      await runInRootUnitOfWork(repos.a.repoContext, {
        flush: undefined,
        pushWhen: "completed",
      }, async () => {
        await saveData(repos.serveRepo, model, "glass");
        throw new Error("the use case failed");
      }).catch(() => {});
    });
    assertEquals(await localVersions(repos, "glass"), [1, 2]);

    await closeV3Datastores();
    assertEquals(await localVersions(repos, "glass"), [1]);
    assertEquals(await localVersions(repos, "kept"), [1]);
    assertEquals(await readWriterMarker(repos.repoA), undefined);
    assert(await assertCheckoutsAgree(repos, datastorePath, "use case") > 0);
  });
});

Deno.test("v3 dropped work: a command that drops nothing, or fails before it writes, runs no recovery", async () => {
  await withV3RowRepos({}, async (repos) => {
    const model = await committedModel(repos, "glass");
    const aged = await ageCheckout(repos);
    await inRoot(repos, () => saveData(repos.serveRepo, model, "other"));
    await runInRootUnitOfWork(repos.a.repoContext, {
      flush: undefined,
      pushWhen: "completed",
    }, () => Promise.reject(new Error("refused before any write")))
      .catch(() => {});
    await closeV3Datastores();
    await assertNotReplayed(repos, aged);
    assertEquals(await readWriterMarker(repos.repoA), undefined);
  });
});

Deno.test("v3 dropped work: a teardown with a unit still open keeps the marker, so the next command recovers", async () => {
  await withV3RowRepos({}, async (repos) => {
    const model = await committedModel(repos, "glass");
    const release = Promise.withResolvers<void>();
    const open = inRoot(repos, () => release.promise).catch(() => {});
    await runInRootUnitOfWork(repos.a.repoContext, {
      flush: undefined,
      pushWhen: "completed",
    }, async () => {
      await saveData(repos.serveRepo, model, "glass");
      throw new Error("the operation failed");
    }).catch(() => {});

    await closeV3Datastores();
    assertExists(
      await readWriterMarker(repos.repoA),
      "a unit was still open: the next command recovers",
    );
    assertEquals(await localVersions(repos, "glass"), [1, 2]);
    release.resolve();
    await open;
  });
});

Deno.test("v3 dropped work: a teardown after serve's drain left runs writing keeps the marker and recovers nothing", async () => {
  await withV3RowRepos({}, async (repos) => {
    const model = await committedModel(repos, "glass");
    await runInRootUnitOfWork(repos.a.repoContext, {
      flush: undefined,
      pushWhen: "completed",
    }, async () => {
      await saveData(repos.serveRepo, model, "glass");
      throw new Error("the operation failed");
    }).catch(() => {});

    keepV3WriterMarkers();
    await closeV3Datastores();
    assertExists(await readWriterMarker(repos.repoA));
    assertEquals(await localVersions(repos, "glass"), [1, 2]);
  });
});

for (
  const [size, pad] of [["small", undefined], ["large", "x".repeat(400_000)]]
) {
  droppedWorkTest(
    `a command that dropped a write leaves the files of another process's open ${size} write alone when it closes`,
    async (repos, _datastorePath, fault) => {
      const type = repos.modelType.normalized;
      using a = new Process("a");
      using c = new Process("c");
      using b = new Process("b");
      await a.open(repos.repoA, type);
      const modelId = await seeded(a);
      const write = {
        kind: "write",
        model: "other",
        data: "d",
        lock: true,
      } as const;
      a.send({ ...write, id: "first" });
      const other = (await a.written("first")).modelId;
      await c.open(repos.repoA, type);
      c.send({ ...write, id: "slow", pause: true, pad });
      await c.paused("slow");
      const open = await dataFilesOf(repos.repoA, other);
      assert(open.includes("2/raw"), "the open write is on disk");

      refuseData(fault, modelId);
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
      });
      assert(await a.ended("a") !== undefined, "the run was refused");
      fault.refuses = () => false;
      await a.close();
      assertEquals(await dataFilesOf(repos.repoA, other), open);

      c.send({ kind: "resume", id: "slow" });
      assertEquals((await c.written("slow")).count, 2);
      await b.open(repos.repoB, type);
      assertEquals(await latestCount(b, other, "b"), 2);
      for (const process of [b, c]) await process.close();
    },
  );
}
