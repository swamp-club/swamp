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
import { V3ReplicationUnavailableError } from "../src/domain/datastore_v3/litestream_replication.ts";
import { UserError } from "../src/domain/errors.ts";
import { CommitsDbGate } from "../src/infrastructure/datastore_v3/commits_db_gate.ts";
import {
  DEFAULT_REPLICATOR_TIMINGS,
  LitestreamReplicator,
} from "../src/infrastructure/datastore_v3/litestream/litestream_replicator.ts";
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

Deno.test({
  name:
    "LitestreamReplicator.acquire: its probe of the supervisor lock is free again at once while another thread spawns children",
  ignore: noFork,
  fn: async () => {
    // Under /tmp: macOS TMPDIR is too long for a socket path.
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-unlock-ls-" }),
    );
    try {
      const db = join(dir, "ds", "commits.db");
      await Deno.mkdir(join(dir, "ds"));
      await Deno.writeTextFile(db, "");
      let time = 0;
      let nextPid = 900_000;
      // a supervisor that lives but never takes its lock: every poll is a probe
      const replicator = new LitestreamReplicator({
        processes: {
          launch: () => nextPid++,
          commandLine: () => Promise.resolve(undefined),
          isAlive: () => true,
          signal: () => {},
          signalGroup: () => {},
        },
        control: {
          info: () => Promise.reject(new Error("no sidecar")),
          sync: () => Promise.reject(new Error("no sidecar")),
        },
        resolveBinary: () => Promise.resolve("/bin/litestream"),
        supervisor: { command: "swamp", prefixArgs: [] },
        timings: {
          ...DEFAULT_REPLICATOR_TIMINGS,
          lockWaitMs: 1,
          startWaitMs: 1,
          pollMs: 1,
        },
        now: () => time,
        sleep: async (ms) => {
          time += ms;
          await new Promise((done) => setTimeout(done, 0));
        },
        privateRoot: join(dir, "priv"),
      });
      const refusals: string[] = [];
      await whileSpawning(async () => {
        const error = await assertRejects(
          () =>
            replicator.acquire({
              commitsDb: db,
              replica: { type: "file", path: join(dir, "replica") },
              fence: 1,
              assertLeaseCurrent: () => Promise.resolve(),
            }),
          V3ReplicationUnavailableError,
        );
        if (!error.message.includes("did not start in time")) {
          refusals.push(error.message);
        }
      });
      assertEquals(refusals, []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
