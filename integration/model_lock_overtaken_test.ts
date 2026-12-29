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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  acquireModelLocks,
  resolveDatastoreForRepo,
} from "../src/cli/repo_context.ts";
import type { DatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { ModelLockLostError } from "../src/domain/datastore/datastore_sync_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { modelLockKey } from "../src/libswamp/datastores/lock.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

const MODEL_TYPE = "test/overtaken";

async function assertLossReported(
  config: DatastoreConfig,
  datastorePath: string,
  repoDir: string,
): Promise<void> {
  const take = async () => {
    const modelId = crypto.randomUUID();
    const locks = await acquireModelLocks(
      config,
      [{ modelType: MODEL_TYPE, modelId }],
      repoDir,
    );
    const lockPath = join(
      datastorePath,
      modelLockKey(undefined, MODEL_TYPE, modelId),
    );
    return { modelId, locks, lockPath };
  };

  const kept = await take();
  await kept.locks.flush();
  assertEquals(kept.locks.leaseLost?.aborted, false);

  const overtaken = await take();
  const theirs = JSON.stringify({
    holder: "ann@otherhost",
    hostname: "otherhost",
    pid: 7,
    acquiredAt: new Date().toISOString(),
    ttlMs: 30_000,
    nonce: "theirs",
  });
  await Deno.writeTextFile(overtaken.lockPath, theirs);
  const error = await assertRejects(
    () => overtaken.locks.flush(),
    ModelLockLostError,
  );
  assertEquals(error.code, "model_lock_lost");
  assertEquals(error.lost, [{
    modelType: MODEL_TYPE,
    modelId: overtaken.modelId,
    heldBy: { holder: "ann@otherhost", pid: 7 },
  }]);
  assert(
    overtaken.locks.leaseLost?.reason === error,
    "the run is told to stop",
  );
  assertEquals(await Deno.readTextFile(overtaken.lockPath), theirs);

  // the run that overtook this one has finished too
  const gone = await take();
  await Deno.remove(gone.lockPath);
  await assertRejects(() => gone.locks.flush(), ModelLockLostError);
}

Deno.test("acquireModelLocks: a run overtaken on a v2 filesystem datastore fails at its flush and leaves the new holder's lock", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-overtaken-" });
  try {
    await assertLossReported({ type: "filesystem", path: dir }, dir, dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("acquireModelLocks: a run overtaken on a v3 filesystem datastore fails at its flush and leaves the new holder's lock", async () => {
  await withV3RowRepos({}, async (repos, datastorePath) => {
    const { datastoreConfig } = await resolveDatastoreForRepo(repos.repoA);
    await assertLossReported(datastoreConfig, datastorePath, repos.repoA);
  });
});
