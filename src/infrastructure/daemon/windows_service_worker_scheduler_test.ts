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
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { WORKER_DAEMON_NEEDS_REENABLE } from "./daemon_restart_commands.ts";
import { SERVICE_CONTROL_RESTART_CHILD } from "./windows_scm_structs.ts";
import { setup } from "./windows_service_daemon_test_helpers.ts";
import { WindowsServiceWorkerScheduler } from "./windows_service_worker_scheduler.ts";
import { makeTempDaemonDir } from "./windows_task_daemon_test_helpers.ts";

Deno.test("WindowsServiceWorkerScheduler.enable: keeps the default cache in ProgramData and runs the worker from it", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  const cache = join(dir.path, "worker-cache");
  const scheduler = new WindowsServiceWorkerScheduler(deps, () => cache);
  await scheduler.enable({
    binaryPath: "C:\\Program Files\\swamp\\swamp.exe",
    extraArgs: ["wss://orchestrator:9090"],
    env: { SWAMP_WORKER_CACHE_DIR: cache },
    cacheDir: cache.toUpperCase(),
  });
  assertEquals(state.kept, [cache.toUpperCase()]);
  assertEquals(scm.services.has("swamp-worker"), true);
  assertEquals((await scheduler.status()).enabled, true);
});

Deno.test("WindowsServiceWorkerScheduler.enable: leaves a cache dir the user chose as it is", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps, state } = setup(dir.path);
  const judged: string[] = [];
  const scheduler = new WindowsServiceWorkerScheduler(
    deps,
    () => join(dir.path, "worker-cache"),
    (path) => {
      judged.push(path);
      return Promise.resolve(null);
    },
  );
  await scheduler.enable({
    binaryPath: "swamp.exe",
    cacheDir: join(dir.path, "mine"),
  });
  assertEquals(state.kept, []);
  assertEquals(judged, [join(dir.path, "mine")]);
});

Deno.test("WindowsServiceWorkerScheduler.enable: refuses a chosen cache dir others can change, before installing", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const scheduler = new WindowsServiceWorkerScheduler(
    deps,
    () => join(dir.path, "worker-cache"),
    (path) =>
      Promise.resolve({
        path,
        reason: "can be changed by S-1-5-11 (access mask 0x1301bf)",
      }),
  );
  const error = await assertRejects(
    () =>
      scheduler.enable({
        binaryPath: "swamp.exe",
        cacheDir: join(dir.path, "mine"),
      }),
    UserError,
    "LocalSystem",
  );
  assertStringIncludes(error.message, "S-1-5-11");
  assertStringIncludes(error.message, "--user");
  assertEquals(scm.services.size, 0);
});

Deno.test("WindowsServiceWorkerScheduler.enable: refuses without elevation before touching the cache", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps, state } = setup(dir.path);
  state.elevated = false;
  const cache = join(dir.path, "worker-cache");
  const scheduler = new WindowsServiceWorkerScheduler(deps, () => cache);
  await assertRejects(
    () => scheduler.enable({ binaryPath: "swamp.exe", cacheDir: cache }),
    UserError,
    "elevated shell",
  );
  assertEquals(state.kept, []);
});

Deno.test("WindowsServiceWorkerScheduler.status: a leftover service reads as not enabled, without the serve-only leftover flag", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps } = setup(dir.path);
  const scheduler = new WindowsServiceWorkerScheduler(deps, () => dir.path);
  await scheduler.enable({ binaryPath: "swamp.exe", cacheDir: dir.path });
  await Deno.remove(join(dir.path, "worker", "spec.json"));
  const status = await scheduler.status();
  assertEquals(status.enabled, false);
  assertEquals("leftover" in status, false);
});

Deno.test("WindowsServiceWorkerScheduler.restart: asks for a re-enable when the spec predates the cache dir, else restarts the child", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const scheduler = new WindowsServiceWorkerScheduler(deps, () => dir.path);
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
  assertEquals(
    scm.calls.at(-1),
    `control swamp-worker ${SERVICE_CONTROL_RESTART_CHILD}`,
  );
});
