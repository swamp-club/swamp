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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { WORKER_DAEMON_NEEDS_REENABLE } from "./daemon_restart_commands.ts";
import {
  WindowsTaskWorkerScheduler,
  workerLaunch,
} from "./windows_task_worker_scheduler.ts";
import {
  FakeWindows,
  makeTempDaemonDir,
} from "./windows_task_daemon_test_helpers.ts";

Deno.test("workerLaunch: connects with the extra args, in the cache dir, restarting only on failure", () => {
  const launch = workerLaunch(
    {
      binaryPath: "swamp.exe",
      extraArgs: ["wss://orchestrator:9090", "--token", "a.b"],
      cacheDir: "C:\\cache",
      env: { SWAMP_WORKER_CACHE_DIR: "C:\\cache" },
    },
    "C:\\Users\\me",
  );
  assertEquals(launch.args, [
    "worker",
    "connect",
    "wss://orchestrator:9090",
    "--token",
    "a.b",
  ]);
  assertEquals(launch.workingDirectory, "C:\\cache");
  assertEquals(launch.restart, "on-failure");
  assertEquals(launch.stopTimeoutSeconds, 300);
});

Deno.test("workerLaunch: runs in the home directory without a cache dir", () => {
  assertEquals(
    workerLaunch({ binaryPath: "swamp.exe" }, "C:\\Users\\me").workingDirectory,
    "C:\\Users\\me",
  );
});

Deno.test("WindowsTaskWorkerScheduler: enable, status and disable", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskWorkerScheduler(
    windows.deps(),
    () => dir.path,
  );
  assertEquals(await scheduler.status(), { enabled: false, running: false });
  await scheduler.enable({ binaryPath: "swamp.exe", extraArgs: ["wss://o"] });
  assertEquals(await scheduler.status(), {
    enabled: true,
    running: true,
    pid: windows.childPid,
    logPath: join(windows.daemonDir("worker"), "worker.log"),
  });
  await scheduler.disable();
  assertEquals(await scheduler.status(), { enabled: false, running: false });
  assertEquals(windows.tasks.size, 0);
});

Deno.test("WindowsTaskWorkerScheduler: restart leaves a worker with no stable cache dir running", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskWorkerScheduler(
    windows.deps(),
    () => dir.path,
  );
  assertEquals(await scheduler.restart(), "not_installed");
  await scheduler.enable({ binaryPath: "swamp.exe" });
  await assertRejects(
    () => scheduler.restart(),
    Error,
    WORKER_DAEMON_NEEDS_REENABLE,
  );
  await scheduler.enable({
    binaryPath: "swamp.exe",
    env: { SWAMP_WORKER_CACHE_DIR: dir.path },
    cacheDir: dir.path,
  });
  assertEquals(await scheduler.restart(), "restarted");
});

Deno.test("WindowsTaskWorkerScheduler: a running worker whose spec is gone is reported running, not enabled", async () => {
  await using dir = await makeTempDaemonDir();
  const windows = new FakeWindows(dir.path);
  const scheduler = new WindowsTaskWorkerScheduler(
    windows.deps(),
    () => dir.path,
  );
  await scheduler.enable({ binaryPath: "swamp.exe", extraArgs: ["wss://o"] });
  await Deno.remove(join(windows.daemonDir("worker"), "spec.json"));
  assertEquals(await scheduler.status(), {
    enabled: false,
    running: true,
    pid: windows.childPid,
    logPath: join(windows.daemonDir("worker"), "worker.log"),
  });
});
