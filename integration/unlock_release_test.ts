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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../src/domain/errors.ts";
import { CommitsDbGate } from "../src/infrastructure/datastore_v3/commits_db_gate.ts";
import { acquireHostStateLock } from "../src/infrastructure/persistence/host_state_lock.ts";
import { startLoadedWorker } from "./graph_worker.ts";
import type { SpawnerMessage } from "./unlock_release_spawn_worker.ts";

const SPAWNS = 200;

// Windows has no fork, so no child ever shares a lock
const noFork = Deno.build.os === "windows";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-unlock-release-" });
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

/** a Worker, since a spawn on this thread never overlaps a release on it */
async function whileSpawning(body: () => Promise<void>): Promise<void> {
  let message: SpawnerMessage | undefined;
  const worker = await startLoadedWorker<SpawnerMessage>(
    new URL("./unlock_release_spawn_worker.ts", import.meta.url),
    {
      loadTimeoutMs: 20_000,
      attempts: 3,
      onMessage: (received) => message = received,
      onError: (event) => {
        event.preventDefault();
        message = { failed: event.message };
      },
    },
  );
  try {
    worker.postMessage({ spawns: SPAWNS });
    do await body(); while (message === undefined);
    assertEquals(message, { spawned: SPAWNS });
  } finally {
    worker.terminate();
  }
}

Deno.test({
  name:
    "acquireHostStateLock: a released lock is free at once while another thread spawns children",
  ignore: noFork,
  fn: async () => {
    await withTempDir(async (dir) => {
      let refused = 0;
      await whileSpawning(async () => {
        try {
          (await acquireHostStateLock(dir)).release();
        } catch (error) {
          if (
            !(error instanceof UserError) || error.code !== "host_state_locked"
          ) throw error;
          refused++;
        }
      });
      assertEquals(refused, 0);
    });
  },
});

Deno.test({
  name:
    "CommitsDbGate.release: a released gate is free at once while another thread spawns children",
  ignore: noFork,
  fn: async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "commits.db");
      let refused = 0;
      await whileSpawning(async () => {
        for (let i = 0; i < 500; i++) {
          const held = CommitsDbGate.holdShared(path, false);
          assert(held !== undefined);
          held.release();
          const next = CommitsDbGate.holdShared(path, false);
          assert(next !== undefined);
          if (!next.tryExclusive()) refused++;
          next.release();
        }
        // lets the Worker's message in
        await new Promise((done) => setTimeout(done, 0));
      });
      assertEquals(refused, 0);
    });
  },
});
