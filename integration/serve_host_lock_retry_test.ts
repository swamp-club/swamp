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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  defaultHostStopDeps,
  runServeHostStop,
} from "../src/cli/commands/serve_host_stop.ts";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../src/domain/errors.ts";
import {
  acquireHostStateLock,
  type HostStateLock,
} from "../src/infrastructure/persistence/host_state_lock.ts";
import { readHostRecord } from "../src/infrastructure/persistence/host_record_file.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import {
  type ServeHost,
  type ServeHostOptions,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import type { ServeProcessPort } from "../src/serve/host/serve_process.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../src/serve/host/workspace_registration.ts";
import { startProcessHost } from "./process_host.ts";

type Request = "lock" | "release";
type Message = "locked" | "released";

/** another swamp process checking whether a host runs: it takes .host-lock and lets go when told */
function checker(stateDir: string) {
  const messages: Message[] = [];
  const handle = startProcessHost<Request, Message>(
    "host-lock-checker",
    (post) => {
      let lock: HostStateLock | null = null;
      return (request) => {
        if (request === "lock") {
          acquireHostStateLock(stateDir).then((held) => {
            lock = held;
            post("locked");
          }, () => {});
        } else {
          lock?.release();
          lock = null;
          post("released");
        }
      };
    },
    (message) => messages.push(message),
  );
  return {
    async lock() {
      handle.postMessage("lock");
      await waitFor(() => messages.includes("locked"), "the checker's lock");
    },
    async release() {
      handle.postMessage("release");
      await waitFor(
        () => messages.includes("released"),
        "the checker's release",
      );
    },
    async [Symbol.asyncDispose]() {
      handle.postMessage("release");
      await waitFor(
        () => messages.includes("released"),
        "the checker's release",
      );
      handle.terminate();
    },
  };
}

const NO_CHILDREN: ServeProcessPort = {
  spawn() {
    throw new Error("no child is expected");
  },
};

async function withDirs(
  fn: (
    dirs: { configDir: string; dataDir: string; stateDir: string },
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-host-lock-" }),
  );
  try {
    const configDir = join(dir, "config");
    await Deno.mkdir(configDir);
    const dataDir = join(dir, "data");
    await fn({ configDir, dataDir, stateDir: join(dataDir, "host") });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function startHost(
  dirs: { configDir: string; dataDir: string; stateDir: string },
  lockRetry?: ServeHostOptions["lockRetry"],
): Promise<ServeHost> {
  return startServeHost({
    config: HostConfig.fromValue(
      { address: "http://127.0.0.1:8080", listen: { port: 0 } },
      { source: "the test's host settings", stateDir: dirs.stateDir },
    ),
    processPort: NO_CHILDREN,
    childEnv: { PATH: "/usr/bin" },
    workspaceStore: hostWorkspaceStore(dirs),
    configuredParent: hostConfiguredParent(dirs.configDir),
    ...(lockRetry !== undefined ? { lockRetry } : {}),
  });
}

Deno.test("host lock: a host started while another process checks .host-lock starts anyway, after retrying its lock", async () => {
  await withDirs(async (dirs) => {
    await using check = checker(dirs.stateDir);
    await check.lock();
    // a wait between tries comes only after a try found the lock taken
    let waits = 0;
    const host = await startHost(dirs, {
      sleep: async () => {
        if (++waits === 1) await check.release();
      },
    });
    assertEquals(waits, 1);
    try {
      const read = await readHostRecord(dirs.stateDir);
      assertEquals(read.kind === "found" && read.record.state, "listening");
    } finally {
      await host.shutdown();
    }
  });
});

Deno.test("host lock: a lock held past the retry window is refused as host_state_locked, and no record is written", async () => {
  await withDirs(async (dirs) => {
    await using check = checker(dirs.stateDir);
    await check.lock();
    const error = await assertRejects(() => startHost(dirs), UserError);
    assertEquals((error as UserError).code, "host_state_locked");
    assertEquals((await readHostRecord(dirs.stateDir)).kind, "absent");
  });
});

Deno.test("host lock: swamp serve host stop reports a host that holds the lock without a record, and none once it is gone", async () => {
  await withDirs(async (dirs) => {
    const deps = {
      ...defaultHostStopDeps(dirs.stateDir),
      sleep: () => Promise.resolve(),
    };
    assertEquals(
      (await runServeHostStop(dirs.stateDir, 1, deps)).outcome,
      "not-running",
    );
    await using older = checker(dirs.stateDir);
    await older.lock();
    let now = 0;
    const error = await assertRejects(
      () =>
        runServeHostStop(dirs.stateDir, 1, { ...deps, now: () => now += 500 }),
      UserError,
    );
    assertStringIncludes(error.message, "keeps no record");
    await older.release();
    assertEquals(
      (await runServeHostStop(dirs.stateDir, 1, deps)).outcome,
      "not-running",
    );
  });
});
