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

// a behavior lock on a filesystem datastore two hosts share: a live holder on
// the other host keeps its lock, whatever its pid means here

import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { hostname } from "node:os";
import {
  createModelLock,
  resolveDatastoreForRepo,
} from "../src/cli/repo_context.ts";
import {
  type DatastoreConfig,
  LOCK_TIMEOUT_ENV_VAR,
} from "../src/domain/datastore/datastore_config.ts";
import { LockTimeoutError } from "../src/domain/datastore/distributed_lock.ts";
import type { ProcessIdentity } from "../src/domain/datastore_v3/process_liveness.ts";
import { localProcess } from "../src/infrastructure/datastore_v3/process_identity.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { modelLockKey } from "../src/libswamp/datastores/lock.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

// above every platform's pid limit, so it is absent here as a remote pid is
const ABSENT_PID = 2147483647;

async function assertForeignHolderKept(
  config: DatastoreConfig,
  datastorePath: string,
  modelType: string,
): Promise<void> {
  const { identity } = await localProcess();
  const otherHost = {
    host: "otherhost",
    process: { ...identity, host: "otherhost#pid:[4026531836]" },
  };
  const holders: Record<
    string,
    { host: string; process: ProcessIdentity; skewMs?: number }
  > = {
    "another host": otherHost,
    "another host whose clock is ahead": { ...otherHost, skewMs: 600_000 },
    "another host whose clock is behind": { ...otherHost, skewMs: -600_000 },
    "a container sharing this host name": {
      host: hostname(),
      process: { ...identity, host: `${hostname()}#pid:[1]` },
    },
  };
  for (
    const [name, { host, process, skewMs = 0 }] of Object.entries(holders)
  ) {
    const modelId = crypto.randomUUID();
    const lockPath = join(
      datastorePath,
      modelLockKey(undefined, modelType, modelId),
    );
    const plant = async (ageMs: number) => {
      await Deno.mkdir(dirname(lockPath), { recursive: true });
      await Deno.writeTextFile(
        lockPath,
        JSON.stringify({
          holder: `someone@${host}`,
          hostname: host,
          pid: ABSENT_PID,
          acquiredAt: new Date(Date.now() - ageMs + skewMs).toISOString(),
          ttlMs: 30_000,
          nonce: "foreign",
          process,
        }),
      );
      const writtenAt = new Date(Date.now() - ageMs);
      await Deno.utime(lockPath, writtenAt, writtenAt);
    };

    await plant(0);
    await withMockedEnv({ [LOCK_TIMEOUT_ENV_VAR]: "150" }, async () => {
      const waiter = await createModelLock(config, modelType, modelId);
      const error = await assertRejects(
        () => waiter.acquire(),
        LockTimeoutError,
        undefined,
        name,
      );
      assertEquals(error.holder?.nonce, "foreign", name);
      assertEquals((await waiter.inspect())?.nonce, "foreign", name);
    });

    // its host died: the heartbeat stopped a TTL ago
    await plant(31_000);
    const lock = await createModelLock(config, modelType, modelId);
    await lock.acquire();
    try {
      assertEquals((await lock.inspect())?.process, identity, name);
    } finally {
      await lock.release();
    }
  }
}

Deno.test("createModelLock: a live foreign holder on a shared v2 filesystem datastore keeps its lock until its TTL passes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-foreign-holder-" });
  try {
    await assertForeignHolderKept(
      { type: "filesystem", path: dir },
      dir,
      "test/foreign-holder",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createModelLock: a live foreign holder on a shared v3 filesystem datastore keeps its lock until its TTL passes", async () => {
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const { datastoreConfig } = await resolveDatastoreForRepo(repos.repoB);
    await assertForeignHolderKept(
      datastoreConfig,
      datastorePath,
      repos.modelType.normalized,
    );
  });
});
