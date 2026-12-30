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
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import {
  ATTACHED_START_CAPABILITY,
  type HostStartedBy,
  type HostStopReason,
} from "../../domain/serve/host_record.ts";
import type { AttachedEnvRead } from "./attached_env_file.ts";
import type { DetachedStartOutcome } from "./detached_host_launcher.ts";
import {
  type DetachedHostRestartDeps,
  restartDetachedHost,
} from "./detached_host_restart.ts";
import type { HostStopOutcome } from "./host_stop.ts";

function live(startedBy: HostStartedBy = "detached"): HostRecordView {
  return {
    kind: "found",
    liveness: "live",
    record: {
      pid: 42,
      version: "20261201.100000.0-sha.a",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy,
      state: "listening",
    },
  };
}

class Fake {
  record: HostRecordView = live();
  kept: AttachedEnvRead = {
    kind: "found",
    env: {
      PATH: "/home/me/bin:/usr/bin",
      SWAMP_API_KEY_FILE: "/home/me/.swamp-key",
      LD_PRELOAD: "/tmp/evil.so",
      NODE_OPTIONS: "--require /tmp/evil.js",
    },
  };
  execPresent = true;
  version = "20261214.000000.0-sha.b";
  insideUnit = false;
  stops: HostStopReason[] = [];
  stoppedPids: number[] = [];
  stopped: HostStopOutcome = {
    kind: "stopped",
    pid: 42,
    stopReason: "restart",
  };
  started: DetachedStartOutcome = { kind: "listening" };
  startedWith: Record<string, string>[] = [];

  deps(): DetachedHostRestartDeps {
    return {
      os: "linux",
      version: this.version,
      insideUpdateUnit: () => Promise.resolve(this.insideUnit),
      swampHome: "/home/me/.swamp",
      configDir: "/home/me/.config/swamp",
      launchEnvPath: "/home/me/.swamp/host/host.launch-env.json",
      readHostRecord: () => Promise.resolve(this.record),
      readLaunchEnv: () => Promise.resolve(this.kept),
      execPathPresent: () => Promise.resolve(this.execPresent),
      stopHost: (reason, expectPid) => {
        this.stops.push(reason);
        this.stoppedPids.push(expectPid);
        return Promise.resolve(this.stopped);
      },
      startHost: (env) => {
        this.startedWith.push(env);
        return Promise.resolve(this.started);
      },
    };
  }
}

Deno.test("restartDetachedHost: a live detached host is stopped with reason restart and started again with its kept environment", async () => {
  const fake = new Fake();
  assertEquals(await restartDetachedHost(fake.deps()), "restarted");
  assertEquals(fake.stops, ["restart"]);
  assertEquals(fake.stoppedPids, [42]);
  const env = fake.startedWith[0];
  assertEquals(env.PATH, "/home/me/bin:/usr/bin");
  assertEquals(env.SWAMP_API_KEY_FILE, "/home/me/.swamp-key");
  assertEquals(env.SWAMP_SERVE_HOST_STARTED_BY, "detached");
  assertEquals(env.SWAMP_HOME, "/home/me/.swamp");
});

Deno.test("restartDetachedHost: a variable the launcher's allowlist refuses never reaches the new host, even when the kept file holds it", async () => {
  const fake = new Fake();
  await restartDetachedHost(fake.deps());
  assertEquals("LD_PRELOAD" in fake.startedWith[0], false);
  assertEquals("NODE_OPTIONS" in fake.startedWith[0], false);
});

function draining(
  state: "starting" | "stopping",
  stopReason?: "stop",
): HostRecordView {
  const host = live();
  if (host.kind !== "found") throw new Error("unreachable");
  return { ...host, record: { ...host.record, state, stopReason } };
}

Deno.test("restartDetachedHost: no host, a stopped one, one still starting or draining for a stop, or one a daemon or a terminal runs is not_running, and nothing is stopped", async () => {
  for (
    const record of [
      { kind: "absent" } as HostRecordView,
      { ...live(), liveness: "stale" } as HostRecordView,
      draining("stopping", "stop"),
      draining("starting"),
      live("daemon"),
      live("foreground"),
    ]
  ) {
    const fake = new Fake();
    fake.record = record;
    assertEquals(await restartDetachedHost(fake.deps()), "not_running");
    assertEquals(fake.stops, []);
  }
});

Deno.test("restartDetachedHost: a missing launch environment reads as not running, and a refused one or a missing binary leaves the host running with an error", async () => {
  const missing = new Fake();
  missing.kept = { kind: "none" };
  assertEquals(await restartDetachedHost(missing.deps()), "not_running");
  assertEquals(missing.stops, []);

  const refused = new Fake();
  refused.kept = { kind: "refused", path: "/x", reason: "others can read it" };
  const error = await assertRejects(() => restartDetachedHost(refused.deps()));
  assertStringIncludes((error as Error).message, "left running");
  assertStringIncludes(
    (error as Error).message,
    "then swamp serve --via-host.",
  );
  assertEquals(refused.stops, []);

  const noBinary = new Fake();
  noBinary.execPresent = false;
  await assertRejects(() => restartDetachedHost(noBinary.deps()));
  assertEquals(noBinary.stops, []);
});

Deno.test("restartDetachedHost: a new host that exits is reported with the end of its log", async () => {
  const fake = new Fake();
  fake.started = { kind: "fail", why: "exited", logTail: ["port in use"] };
  const error = await assertRejects(() => restartDetachedHost(fake.deps()));
  assertStringIncludes((error as Error).message, "port in use");
  assertStringIncludes((error as Error).message, "next swamp serve --via-host");
});

Deno.test("restartDetachedHost: a host not older than the installed version, or a version that cannot be ordered, is left alone", async () => {
  for (
    const version of [
      "20261201.100000.0-sha.a",
      "20261101.000000.0-sha.c",
      "20261214.000000.0-sha.",
      "",
    ]
  ) {
    const fake = new Fake();
    fake.version = version;
    assertEquals(await restartDetachedHost(fake.deps()), "not_running");
    assertEquals(fake.stops, []);
  }
});

Deno.test("restartDetachedHost: inside the autoupdate's systemd unit the host is left running, naming why", async () => {
  const fake = new Fake();
  fake.insideUnit = true;
  const error = await assertRejects(() => restartDetachedHost(fake.deps()));
  assertStringIncludes(String(error), "systemd unit");
  assertEquals(fake.stops, []);
  assertEquals(fake.startedWith, []);
});

Deno.test("restartDetachedHost: a host stopped by someone meanwhile, or replaced by another, is not started again", async () => {
  for (
    const stopped of [
      { kind: "stopped", pid: 42, stopReason: "stop" },
      { kind: "changed", pid: 43 },
    ] as const
  ) {
    const fake = new Fake();
    fake.stopped = stopped;
    assertEquals(await restartDetachedHost(fake.deps()), "not_running");
    assertEquals(fake.startedWith, []);
  }
});
