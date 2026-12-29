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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import {
  SERVICE_CONTROL_RESTART_CHILD,
  ServiceControl,
  ServiceState,
} from "./windows_scm_structs.ts";
import {
  stopAllowanceMs,
  stripVerbatimPrefix,
  WindowsServiceDaemon,
} from "./windows_service_daemon.ts";
import type { DaemonLaunch } from "./windows_task_daemon.ts";
import { makeTempDaemonDir } from "./windows_task_daemon_test_helpers.ts";
import { setup } from "./windows_service_daemon_test_helpers.ts";
import { renderSupervisorPidRecord } from "./windows_supervisor_spec.ts";

const launch: DaemonLaunch = {
  binaryPath: "C:\\Program Files\\swamp\\swamp.exe",
  args: ["serve", "--repo-dir", "C:\\repo", "--port", "9090"],
  env: { SWAMP_HOME: "C:\\Users\\u\\.swamp" },
  workingDirectory: "C:\\repo",
  restart: "always",
  stopTimeoutSeconds: 60,
};

Deno.test("WindowsServiceDaemon.install: registers swamp-<daemon> to run the supervisor in service mode, then starts it", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  const service = scm.services.get("swamp-serve");
  assert(service !== undefined);
  assertEquals(service.state, ServiceState.running);
  const spec = join(dir.path, "serve", "spec.json");
  assertEquals(
    service.definition.imagePath,
    `"${launch.binaryPath}" daemon-supervisor --service serve ${
      spec.includes(" ") ? `"${spec}"` : spec
    }`,
  );
  assertEquals(service.definition.restartDelayMs, 10_000);
  assertEquals(service.definition.preshutdownTimeoutMs, stopAllowanceMs(60));
  assertEquals(state.recreated, [join(dir.path, "serve")]);
  const written = JSON.parse(await Deno.readTextFile(spec));
  assertEquals(written.args, launch.args);
  assertEquals(written.env, launch.env);
});

Deno.test("WindowsServiceDaemon.install: refuses without elevation, before touching anything", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  state.elevated = false;
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  const error = await assertRejects(() => daemon.install(launch), UserError);
  assertStringIncludes(error.message, "elevated shell");
  assertStringIncludes(error.message, "--user");
  assertEquals(scm.calls, []);
});

Deno.test("WindowsServiceDaemon.install: refuses a binary a non-administrator could replace", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  state.trusted = false;
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  const error = await assertRejects(() => daemon.install(launch), UserError);
  assertStringIncludes(error.message, "LocalSystem");
  assertStringIncludes(error.message, "S-1-5-11");
  assertEquals(scm.calls, []);
});

Deno.test("WindowsServiceDaemon.install: a daemon folder it would refuse leaves the running service alone", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  state.unsafeFolder = true;
  await assertRejects(() => daemon.install(launch), UserError, "a link");
  assertEquals(scm.services.get("swamp-serve")?.state, ServiceState.running);
  assertEquals((await daemon.readSpec())?.args, launch.args);
});

Deno.test("WindowsServiceDaemon.install: a refused start removes the service and the spec", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  scm.refuse.set("start", 1053);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  const error = await assertRejects(() => daemon.install(launch), UserError);
  assertStringIncludes(error.message, "Enable undid its changes");
  assertEquals(scm.services.size, 0);
  assertEquals(await daemon.readSpec(), undefined);
});

Deno.test("WindowsServiceDaemon.install: a service Windows is still deleting is explained", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  scm.refuse.set("create", 1072);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  const error = await assertRejects(() => daemon.install(launch), UserError);
  assertStringIncludes(error.message, "Services console");
});

Deno.test("WindowsServiceDaemon.install: replaces a service already installed", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  await daemon.install({ ...launch, args: ["serve", "--port", "9191"] });
  assertEquals(
    scm.calls.filter((call) => call.startsWith("control")),
    [`control swamp-serve ${ServiceControl.stop}`],
  );
  assertEquals((await daemon.readSpec())?.args, ["serve", "--port", "9191"]);
});

Deno.test("WindowsServiceDaemon.uninstall: stops the service, waits for it, and deletes it", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  await daemon.uninstall();
  assertEquals(scm.services.size, 0);
  assertEquals(await daemon.readSpec(), undefined);
});

Deno.test("WindowsServiceDaemon.uninstall: ends a service that ignores the stop once the stop timeout has passed", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  scm.stopBehavior = "ignores-stop";
  await daemon.uninstall();
  assertEquals(scm.services.size, 0);
});

Deno.test("WindowsServiceDaemon.uninstall: names the pid when the service cannot be ended", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  scm.stopBehavior = "unkillable";
  const pid = scm.services.get("swamp-serve")!.processId;
  const error = await assertRejects(() => daemon.uninstall(), UserError);
  assertStringIncludes(error.message, `pid ${pid}`);
  assertEquals(scm.services.size, 1);
});

Deno.test("WindowsServiceDaemon.uninstall: refuses without elevation when a service is installed", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  state.elevated = false;
  await assertRejects(() => daemon.uninstall(), UserError, "elevated shell");
  assertEquals(scm.services.get("swamp-serve")?.state, ServiceState.running);
});

Deno.test("WindowsServiceDaemon.uninstall: with nothing installed, succeeds without elevation", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  state.elevated = false;
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.uninstall();
  assertEquals(scm.services.size, 0);
});

Deno.test("WindowsServiceDaemon.uninstall: files left by an earlier install do not make a disable with no service need elevation", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps, state } = setup(dir.path);
  await Deno.mkdir(join(dir.path, "serve"));
  await Deno.writeTextFile(join(dir.path, "serve", "serve.log"), "");
  state.elevated = false;
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.uninstall();
});

Deno.test("WindowsServiceDaemon.install: an image path it cannot write leaves the running service alone", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  await assertRejects(() =>
    daemon.install({ ...launch, binaryPath: "C:\\100%\\swamp.exe" })
  );
  assertEquals(scm.services.get("swamp-serve")?.state, ServiceState.running);
});

Deno.test("WindowsServiceDaemon.state: reports the serve process from the pid record, else the supervisor", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, processes } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  const supervisorPid = scm.services.get("swamp-serve")!.processId;
  assertEquals((await daemon.state()).pid, supervisorPid);
  processes.set(9001, "start-9001");
  await Deno.writeTextFile(
    join(dir.path, "serve", "pid.json"),
    renderSupervisorPidRecord({
      supervisorPid,
      childPid: 9001,
      childStart: "start-9001",
    }),
  );
  const state = await daemon.state();
  assertEquals(state, {
    installed: true,
    registered: true,
    running: true,
    pid: 9001,
    logPath: join(dir.path, "serve", "serve.log"),
  });
});

Deno.test("WindowsServiceDaemon.state: a registered service with no spec reads as a leftover", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  await Deno.remove(join(dir.path, "serve", "spec.json"));
  const state = await daemon.state();
  assertEquals(state.installed, false);
  assertEquals(state.registered, true);
  assertEquals(scm.services.size, 1);
});

Deno.test("WindowsServiceDaemon.restartChild: sends the restart control to a running service", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  assertEquals(await daemon.restartChild(), "not_installed");
  await daemon.install(launch);
  assertEquals(await daemon.restartChild(), "restarted");
  assertEquals(
    scm.calls.at(-1),
    `control swamp-serve ${SERVICE_CONTROL_RESTART_CHILD}`,
  );
  scm.services.get("swamp-serve")!.state = ServiceState.stopped;
  assertEquals(await daemon.restartChild(), "not_running");
});

Deno.test("WindowsServiceDaemon.restartChild: a caller Windows refuses is told to elevate", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  scm.refuse.set(`control ${SERVICE_CONTROL_RESTART_CHILD}`, 5);
  await assertRejects(() => daemon.restartChild(), UserError, "elevated shell");
});

Deno.test("WindowsServiceDaemon.install: registers and checks the binary's real path, not a link to it", async () => {
  await using dir = await makeTempDaemonDir();
  const { scm, deps, state } = setup(dir.path);
  const checked: string[] = [];
  state.links.set(
    "C:\\tools\\swamp.exe",
    "C:\\Program Files\\swamp\\swamp.exe",
  );
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", {
    ...deps,
    binaryTrust: (path) => {
      checked.push(path);
      return { trusted: true };
    },
  });
  await daemon.install({ ...launch, binaryPath: "C:\\tools\\swamp.exe" });
  assertEquals(checked, ["C:\\Program Files\\swamp\\swamp.exe"]);
  assertStringIncludes(
    scm.services.get("swamp-serve")!.definition.imagePath,
    '"C:\\Program Files\\swamp\\swamp.exe" daemon-supervisor',
  );
  assertEquals(
    (await daemon.readSpec())?.binaryPath,
    "C:\\Program Files\\swamp\\swamp.exe",
  );
});

Deno.test("stripVerbatimPrefix: drops the \\\\?\\ prefix Windows may return, local or UNC", () => {
  assertEquals(
    stripVerbatimPrefix("\\\\?\\C:\\x\\swamp.exe"),
    "C:\\x\\swamp.exe",
  );
  assertEquals(
    stripVerbatimPrefix("\\\\?\\UNC\\server\\share\\swamp.exe"),
    "\\\\server\\share\\swamp.exe",
  );
  assertEquals(stripVerbatimPrefix("C:\\x"), "C:\\x");
});

Deno.test("WindowsServiceDaemon.install: a folder it cannot rebuild after removing the earlier service says so", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps } = setup(dir.path);
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await daemon.install(launch);
  const failing = new WindowsServiceDaemon("serve", "Swamp serve daemon", {
    ...deps,
    folders: () => ({
      ...deps.folders(),
      recreate: () => Promise.reject(new UserError("icacls failed.")),
    }),
  });
  await assertRejects(
    () => failing.install(launch),
    UserError,
    "icacls failed. The earlier service was already removed.",
  );
});
