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
import { assertFalse } from "@std/assert/false";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import type {
  HostServiceConfig,
  ServiceConfig,
} from "../../domain/serve/service_config.ts";
import {
  HOST_TASK,
  hostLaunch,
  SERVE_TASK,
  serveLaunch,
  WindowsTaskServiceScheduler,
} from "./windows_task_service_scheduler.ts";
import { parseSupervisorSpec } from "./windows_supervisor_spec.ts";
import {
  FakeWindows,
  makeTempDaemonDir,
  TEST_SID,
} from "./windows_task_daemon_test_helpers.ts";

const config: ServiceConfig = {
  binaryPath: "C:\\Program Files\\swamp\\swamp.exe",
  repoDir: "C:\\Users\\a b\\repo",
  port: 9090,
  host: "127.0.0.1",
  certFile: "C:\\certs\\c.pem",
  keyFile: "C:\\certs\\k.pem",
  extraArgs: ["--auth-mode", "token"],
  env: { SWAMP_HOME: "C:\\Users\\a b\\.swamp" },
};

const TASK = `swamp-serve-${TEST_SID}`;

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test("serveLaunch: forwards every serve option as its own argument, so no quoting is involved", () => {
  const launch = serveLaunch(config);
  assertEquals(launch.args, [
    "serve",
    "--repo-dir",
    "C:\\Users\\a b\\repo",
    "--port",
    "9090",
    "--host",
    "127.0.0.1",
    "--cert-file",
    "C:\\certs\\c.pem",
    "--key-file",
    "C:\\certs\\k.pem",
    "--auth-mode",
    "token",
  ]);
  assertEquals(launch.workingDirectory, config.repoDir);
  assertEquals(launch.env, config.env);
  assertEquals(launch.restart, "always");
});

Deno.test("hostLaunch: runs serve host in its config dir with its own stop timeout", () => {
  const host: HostServiceConfig = {
    binaryPath: "swamp.exe",
    configDir: "C:\\cfg",
    env: { SWAMP_CONFIG_DIR: "C:\\cfg" },
    stopTimeoutSeconds: 75,
  };
  const launch = hostLaunch(host);
  assertEquals(launch.args, ["serve", "host"]);
  assertEquals(launch.workingDirectory, "C:\\cfg");
  assertEquals(launch.stopTimeoutSeconds, 75);
});

Deno.test("WindowsTaskServiceScheduler: enable writes the spec, registers the task and its sign-in entry, and starts it", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);

  const specPath = join(windows.daemonDir("serve"), "spec.json");
  const spec = parseSupervisorSpec(await Deno.readTextFile(specPath), specPath);
  assertEquals(spec.args, serveLaunch(config).args);
  assertEquals(spec.env, config.env);
  assertEquals(windows.tasks.has(TASK), true);
  assertEquals(
    windows.runKey.get("swamp-serve"),
    `conhost.exe --headless schtasks.exe /Run /TN ${TASK}`,
  );
  assertEquals(windows.calls.at(-1), ["schtasks", "/Run", "/TN", TASK]);
  assertFalse(await exists(join(windows.daemonDir("serve"), "task.xml")));

  assertEquals(await scheduler.status(), {
    enabled: true,
    running: true,
    pid: windows.childPid,
    logPath: join(windows.daemonDir("serve"), "serve.log"),
  });
});

Deno.test("WindowsTaskServiceScheduler: disable asks the supervisor to stop and removes everything enable made", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  await scheduler.disable();

  assertFalse(windows.calls.some((call) => call[1] === "/End"));
  assertEquals(windows.tasks.size, 0);
  assertEquals(windows.runKey.size, 0);
  assertFalse(await exists(join(windows.daemonDir("serve"), "spec.json")));
  assertFalse(await exists(join(windows.daemonDir("serve"), "stop-requested")));
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: disable ends the task and kills the supervisor once the stop timeout passes", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  windows.supervisor = "ignores-stop";
  await scheduler.disable();

  assertEquals(windows.calls.some((call) => call[1] === "/End"), true);
  assertEquals(windows.clock >= 60_000, true);
  assertEquals(windows.processes.size, 0);
  assertEquals(windows.tasks.size, 0);
});

Deno.test("WindowsTaskServiceScheduler: disable says the daemon is still running when nothing could end it", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  windows.supervisor = "unkillable";
  const error = await assertRejects(() => scheduler.disable(), UserError);
  assertStringIncludes(error.message, "still running");
  assertEquals(windows.tasks.has(TASK), true);
});

Deno.test("WindowsTaskServiceScheduler: enable over an installed daemon stops the old one first", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  const first = windows.supervisorPid;
  await scheduler.enable({ ...config, port: 9191 });
  assertFalse(windows.processes.has(first!));
  assertEquals(windows.calls.filter((call) => call[1] === "/Run").length, 2);
  assertEquals((await scheduler.status()).running, true);
});

Deno.test("WindowsTaskServiceScheduler: status reports a task left without its spec as a leftover", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  windows.tasks.add(TASK);
  assertEquals(await scheduler.status(), {
    enabled: false,
    running: false,
    logPath: join(windows.daemonDir("serve"), "serve.log"),
    leftover: true,
  });
});

Deno.test("WindowsTaskServiceScheduler: status does not take a reused pid for the daemon", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  windows.processes.set(windows.supervisorPid!, "a later process");
  const status = await scheduler.status();
  assertEquals(status.running, false);
  assertEquals(status.pid, undefined);
});

Deno.test("WindowsTaskServiceScheduler: restart leaves a request for the supervisor only when it runs", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  assertEquals(await scheduler.restart(), "not_installed");
  await scheduler.enable(config);
  const request = join(windows.daemonDir("serve"), "restart-requested");
  assertEquals(await scheduler.restart(), "restarted");
  assertEquals(await exists(request), true);
  await Deno.remove(request);
  windows.processes.clear();
  assertEquals(await scheduler.restart(), "not_running");
  assertFalse(await exists(request));
});

Deno.test("WindowsTaskServiceScheduler: serve and serve host keep separate tasks, entries and files", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const serve = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  const host = new WindowsTaskServiceScheduler(HOST_TASK, windows.deps());
  await serve.enable(config);
  await host.enable({
    binaryPath: "swamp.exe",
    configDir: dir.path,
    env: {},
    stopTimeoutSeconds: 30,
  });
  assertEquals([...windows.tasks].sort(), [
    `swamp-serve-${TEST_SID}`,
    `swamp-serve-host-${TEST_SID}`,
  ]);
  assertEquals([...windows.runKey.keys()].sort(), [
    "swamp-serve",
    "swamp-serve-host",
  ]);
  assertEquals(
    await exists(join(windows.daemonDir("serve"), "spec.json")),
    true,
  );
  assertEquals(
    await exists(join(windows.daemonDir("serve-host"), "spec.json")),
    true,
  );
});

Deno.test("WindowsTaskServiceScheduler: a refused task registration leaves nothing that reads as enabled", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  windows.refuse.add("/Create");
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await assertRejects(() => scheduler.enable(config), UserError, "denied");
  assertFalse(await exists(join(windows.daemonDir("serve"), "spec.json")));
  assertFalse(await exists(join(windows.daemonDir("serve"), "task.xml")));
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: a refused sign-in entry removes the task enable registered", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  windows.refuse.add("add");
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await assertRejects(() => scheduler.enable(config), UserError);
  assertEquals(windows.tasks.size, 0);
  assertFalse(await exists(join(windows.daemonDir("serve"), "spec.json")));
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: enable looks the user's SID up once", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  assertEquals(windows.sidLookups, 1);
});

Deno.test("WindowsTaskServiceScheduler: disable stops a supervisor that never started its child", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  windows.childStarts = false;
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  assertEquals((await scheduler.status()).running, true);
  const supervisor = windows.supervisorPid!;
  await scheduler.disable();
  assertFalse(windows.processes.has(supervisor));
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: disable stops a running daemon whose spec was broken by hand", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await scheduler.enable(config);
  const supervisor = windows.supervisorPid!;
  await Deno.writeTextFile(join(windows.daemonDir("serve"), "spec.json"), "{");
  await scheduler.disable();
  assertFalse(windows.processes.has(supervisor));
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: a refused start says enable undid its changes, and leaves nothing behind", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  windows.refuse.add("/Run");
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  const error = await assertRejects(() => scheduler.enable(config), UserError);
  assertStringIncludes(error.message, "could not be started");
  assertStringIncludes(error.message, "Enable undid its changes");
  assertFalse(error.message.includes("is registered"));
  assertEquals(windows.tasks.size, 0);
  assertEquals(windows.runKey.size, 0);
  assertEquals(await scheduler.status(), { enabled: false, running: false });
});

Deno.test("WindowsTaskServiceScheduler: a binary path with % is refused before anything is written", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskServiceScheduler(SERVE_TASK, windows.deps());
  await assertRejects(
    () => scheduler.enable({ ...config, binaryPath: "C:\\100%\\swamp.exe" }),
    UserError,
    "environment variable",
  );
  assertEquals(windows.tasks.size, 0);
  assertFalse(await exists(join(windows.daemonDir("serve"), "spec.json")));
});
