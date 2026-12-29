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
import { UserError } from "../src/domain/errors.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import { hostLaunchEnvFile } from "../src/serve/host/host_layout.ts";
import {
  type ServeHost,
  type ServeHostOptions,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import type {
  ServeChild,
  ServeChildExit,
  ServeProcessPort,
} from "../src/serve/host/serve_process.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../src/serve/host/workspace_registration.ts";
import {
  probeHostProcess,
  readHostRecord,
} from "../src/infrastructure/persistence/host_record_file.ts";
import {
  ATTACHED_START_CAPABILITY,
  HostRecord,
} from "../src/domain/serve/host_record.ts";
import type { HostRecordRead } from "../src/infrastructure/persistence/host_record_file.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { writeHostStopRequest } from "../src/infrastructure/persistence/host_stop_request_file.ts";

interface HostDirs extends AsyncDisposable {
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
}

async function hostDirs(): Promise<HostDirs> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-host-record-" }),
  );
  const configDir = join(dir, "config");
  const dataDir = join(dir, "data");
  await Deno.mkdir(configDir);
  return {
    configDir,
    dataDir,
    stateDir: join(dataDir, "host"),
    async [Symbol.asyncDispose]() {
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    },
  };
}

// a host with no workspace and no root starts no child
const NO_CHILDREN: ServeProcessPort = {
  spawn() {
    throw new Error("no child is expected");
  },
};

/** a serve that listens, and exits when told to stop */
function quietChild(): ServeChild {
  const exit = Promise.withResolvers<ServeChildExit>();
  const end = () => exit.resolve({ code: 0, stderrTail: [] });
  return {
    exited: exit.promise,
    listening: Promise.resolve({ port: 1, authMode: "none" }),
    ready: Promise.resolve(),
    terminate: end,
    kill: end,
    reload() {},
    release: () => exit.promise.then(() => {}),
  };
}

const ADDRESS = "http://127.0.0.1:8080";

function startHost(
  h: HostDirs,
  extra: Partial<ServeHostOptions> = {},
  port = 0,
): Promise<ServeHost> {
  return startServeHost({
    config: HostConfig.fromValue(
      { address: ADDRESS, listen: { port } },
      { source: "the test's host settings", stateDir: h.stateDir },
    ),
    processPort: NO_CHILDREN,
    childEnv: { PATH: "/usr/bin" },
    workspaceStore: hostWorkspaceStore({
      dataDir: h.dataDir,
      configDir: h.configDir,
    }),
    configuredParent: hostConfiguredParent(h.configDir),
    ...extra,
  });
}

function recordOf(read: HostRecordRead): HostRecord {
  assert(read.kind === "found", `no record: ${JSON.stringify(read)}`);
  return read.record;
}

Deno.test("host record: written in state starting once the lock is held, listening once bound, stopped with its reason on a clean exit", async () => {
  await using h = await hostDirs();
  let duringStart: HostRecordRead | null = null;
  const host = await startHost(h, {
    // runs after the first write and before the bind
    rootWorkspace: async () => {
      duringStart = await readHostRecord(h.stateDir);
      throw new UserError("stop here");
    },
  }).catch((error) => error);
  assert(host instanceof UserError);
  const starting = recordOf(duringStart!);
  assertEquals(starting.state, "starting");
  assertEquals(starting.fields.pid, Deno.pid);
  assertEquals(starting.fields.version, VERSION);
  assertEquals(starting.fields.address, ADDRESS);
  assertEquals(starting.fields.startedBy, "foreground");
  assertEquals(starting.fields.capabilities, [ATTACHED_START_CAPABILITY]);

  const running = await startHost(h, { startedBy: "daemon" });
  let shutDown = false;
  try {
    const listening = recordOf(await readHostRecord(h.stateDir));
    assertEquals(listening.state, "listening");
    assertEquals(listening.fields.startedBy, "daemon");
    assertEquals(listening.judge(probeHostProcess), "live");
    await running.shutdown();
    shutDown = true;
  } finally {
    if (!shutDown) await running.shutdown();
  }
  const stopped = recordOf(await readHostRecord(h.stateDir));
  assertEquals(stopped.state, "stopped");
  assertEquals(stopped.stopReason, "stop");
  assertEquals(stopped.judge(probeHostProcess), "stopped");
});

Deno.test("host record: a start whose listener cannot bind leaves the record starting, written by this process", async () => {
  await using h = await hostDirs();
  using taken = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  await assertRejects(
    () => startHost(h, {}, taken.addr.port),
    UserError,
    "cannot listen",
  );
  const record = recordOf(await readHostRecord(h.stateDir));
  assertEquals(record.state, "starting");
  assertEquals(record.stopReason, undefined);
});

Deno.test("host record: a record a crashed host left, whatever its state, reads stale; one left stopped reads stopped", async () => {
  await using h = await hostDirs();
  const host = await startHost(h);
  await host.shutdown();
  const left = recordOf(await readHostRecord(h.stateDir));
  // a crash leaves the record as it was; the process it names is gone or reused
  const gone = () => ({ present: false });
  const reused = () => ({ present: true, startTime: "another start" });
  const crashed = HostRecord.parse(
    JSON.stringify({
      ...left.fields,
      state: "listening",
      stopReason: undefined,
    }),
  );
  assert(crashed.kind === "parsed");
  assertEquals(crashed.record.judge(gone), "stale");
  if (crashed.record.fields.processStart !== undefined) {
    assertEquals(crashed.record.judge(reused), "stale");
  }
  assertEquals(left.judge(gone), "stopped");
});

Deno.test("host record: a detached host whose log relay is gone drains without recording a stop, so its record reads stale once it exits", async () => {
  await using h = await hostDirs();
  const host = await startHost(h, { startedBy: "detached" });
  await host.shutdown("lost");
  const left = recordOf(await readHostRecord(h.stateDir));
  assertEquals(left.state, "listening");
  assertEquals(left.stopReason, undefined);
  assertEquals(left.fields.startedBy, "detached");
  assertEquals(left.judge(() => ({ present: false })), "stale");
});

Deno.test("host record: a detached host keeps the environment it was launched with, readable by its user only, and any other host removes it", async () => {
  await using h = await hostDirs();
  const launchEnv = {
    PATH: "/usr/bin",
    SWAMP_API_KEY_FILE: "/run/keys/swamp",
  };
  const detached = await startHost(h, { startedBy: "detached", launchEnv });
  const path = hostLaunchEnvFile(h.stateDir);
  try {
    assertEquals(JSON.parse(await Deno.readTextFile(path)), launchEnv);
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
  } finally {
    await detached.shutdown();
  }
  const foreground = await startHost(h, { launchEnv });
  try {
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
  } finally {
    await foreground.shutdown();
  }
});

Deno.test("host record: a launch environment that cannot be kept leaves none behind and the detached host still starts", async () => {
  await using h = await hostDirs();
  const path = hostLaunchEnvFile(h.stateDir);
  await Deno.mkdir(h.stateDir, { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(path, JSON.stringify({ PATH: "/old" }), {
    mode: 0o600,
  });
  const detached = await startHost(h, {
    startedBy: "detached",
    launchEnv: { PATH: "x".repeat(512 * 1024) },
  });
  try {
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
  } finally {
    await detached.shutdown();
  }
});

Deno.test("host record: a stop asked while the host drains for a restart is recorded as the reason, and a restart alone stays a restart", async () => {
  await using h = await hostDirs();
  const restarted = await startHost(h, { startedBy: "detached" });
  await restarted.shutdown("restart");
  assertEquals(
    recordOf(await readHostRecord(h.stateDir)).stopReason,
    "restart",
  );
  const stopped = await startHost(h, { startedBy: "detached" });
  await writeHostStopRequest(h.stateDir, "stop");
  await stopped.shutdown("restart");
  assertEquals(recordOf(await readHostRecord(h.stateDir)).stopReason, "stop");
});

Deno.test("host record: a host that sets root: keeps a record that says it takes no attached repo", async () => {
  await using h = await hostDirs();
  const root = join(h.configDir, "root-repo");
  await Deno.mkdir(root);
  await Deno.writeTextFile(join(root, ".swamp.yaml"), "repoId: r\n");
  const host = await startHost(h, {
    config: HostConfig.fromValue(
      { address: ADDRESS, listen: { port: 0 }, root },
      { source: "the test's host settings", stateDir: h.stateDir },
    ),
    processPort: { spawn: quietChild },
  });
  try {
    const { fields } = recordOf(await readHostRecord(h.stateDir));
    assertEquals(fields.state, "listening");
    assertEquals(fields.capabilities, []);
  } finally {
    await host.shutdown();
  }
});

Deno.test("host record: a host whose record cannot be written starts and listens anyway", async () => {
  await using h = await hostDirs();
  // a folder in its place fails every write, as a full disk does
  await Deno.mkdir(join(h.stateDir, "host.record.json", "in-the-way"), {
    recursive: true,
  });
  const host = await startHost(h);
  try {
    assert(host.port > 0);
    assert((await readHostRecord(h.stateDir)).kind !== "found");
  } finally {
    await host.shutdown();
  }
});
