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
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "@swamp-club/swamp-testing";
import { z } from "zod";
import type { DistributedLock } from "../src/domain/datastore/distributed_lock.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  configureTestDatastore,
  registerTestDatastoreType,
} from "../src/infrastructure/testing/test_datastore_type.ts";
import { runCli } from "./usecase_sync_fixtures.ts";

await initializeLogging({});

interface Synced {
  remote: InMemoryRemote;
  steps: string[];
  run: (
    method: string,
    options?: { stdin?: string },
  ) => Promise<string[]>;
  published: () => { binding: boolean; versions: number };
}

/** a v2 checkout of an in-memory remote, whose behavior locks are recorded */
async function withSyncedRepo(
  fn: (synced: Synced) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-first-run-publish-" });
  const remote = createInMemoryRemote();
  const steps: string[] = [];
  const type = ModelType.create(
    `test/first-run-${crypto.randomUUID().slice(0, 8)}`,
  );
  const ofBehavior = `/${type.normalized}/`;
  const store = registerTestDatastoreType(remote, {
    createLock: (options): DistributedLock => {
      const note = (what: string) => {
        if (options?.lockKey?.includes(ofBehavior)) steps.push(what);
      };
      const lock: DistributedLock = {
        acquire: () => Promise.resolve(note("lock")),
        release: () => Promise.resolve(note("release")),
        withLock: async (work) => {
          await lock.acquire();
          try {
            return await work();
          } finally {
            await lock.release();
          }
        },
        inspect: () => Promise.resolve(null),
        forceRelease: () => Promise.resolve(true),
      };
      return lock;
    },
  });
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    resources: {
      out: {
        description: "one version per run",
        schema: z.object({ n: z.number() }),
        lifetime: "infinite",
        garbageCollection: 20,
      },
    },
    methods: {
      write: {
        description: "writes one version",
        kind: "update",
        arguments: z.object({ n: z.number() }),
        execute: async (args, context) => {
          steps.push("method");
          return {
            dataHandles: [
              await context.writeResource!("out", "out", args as { n: number }),
            ],
          };
        },
      },
      touch: {
        description: "writes nothing",
        kind: "update",
        arguments: z.object({ n: z.number() }),
        execute: () => {
          steps.push("method");
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  });
  try {
    const homeDir = join(dir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(dir), { tools: [] });
    await configureTestDatastore(dir, store.typeName);
    await fn({
      remote,
      steps,
      run: (method, options = {}) =>
        runCli({
          args: [
            "model",
            "method",
            "run",
            `@${type.normalized}`,
            method,
            "fresh",
            ...(options.stdin === undefined
              ? ["--input", "n:json=1"]
              : ["--stdin"]),
            "--repo-dir",
            dir,
            "--json",
          ],
          stdin: options.stdin,
        }),
      published: () => {
        const keys = [...remote.files().keys()];
        return {
          binding: keys.some((key) =>
            key.includes("auto-definitions/") && key.endsWith("/fresh.yaml")
          ),
          versions: keys.filter((key) => /\/out\/\d+\/raw$/.test(key)).length,
        };
      },
    });
  } finally {
    modelRegistry.invalidateType(type);
    store.dispose();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a first run on a synced datastore holds the behavior's one lock around its method and publishes", async () => {
  await withSyncedRepo(async ({ steps, run, published }) => {
    await run("write");
    assertEquals(steps, ["lock", "method", "release"]);
    assertEquals(published(), { binding: true, versions: 1 });
  });
});

Deno.test("a first run on a synced datastore that writes no data still publishes the definition it created", async () => {
  await withSyncedRepo(async ({ run, published }) => {
    await run("touch");
    assertEquals(published(), { binding: true, versions: 0 });
  });
});

Deno.test("a first run whose items come from stdin runs them all under one lock", async () => {
  await withSyncedRepo(async ({ steps, run, published }) => {
    await run("write", { stdin: '{"n":1}\n{"n":2}\n' });
    assertEquals(steps, ["lock", "method", "method", "release"]);
    assertEquals(published(), { binding: true, versions: 2 });
  });
});

Deno.test("a first run that cannot publish succeeds, and the next run publishes both", async () => {
  await withSyncedRepo(async ({ remote, run, published }) => {
    remote.failNext("prepare", new Error("remote refused the push"));
    await run("write");
    assertEquals(published(), { binding: false, versions: 0 });
    await run("write");
    assertEquals(published(), { binding: true, versions: 2 });
  });
});
