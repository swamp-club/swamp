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
import type {
  ServiceControlManager,
  ServiceDefinition,
} from "./windows_scm.ts";
import {
  ScmError,
  SERVICE_CONTROL_RESTART_CHILD,
  ServiceControl,
  type ServiceProcessStatus,
  ServiceState,
} from "./windows_scm_structs.ts";
import {
  stopAllowanceMs,
  WindowsServiceDaemon,
  type WindowsServiceDaemonDeps,
} from "./windows_service_daemon.ts";
import type { DaemonLaunch } from "./windows_task_daemon.ts";
import { makeTempDaemonDir } from "./windows_task_daemon_test_helpers.ts";
import { renderSupervisorPidRecord } from "./windows_supervisor_spec.ts";

type StopBehavior = "honors-stop" | "ignores-stop" | "unkillable";

class FakeScm implements ServiceControlManager {
  readonly services = new Map<
    string,
    { definition: ServiceDefinition; state: number; processId: number }
  >();
  readonly calls: string[] = [];
  readonly refuse = new Map<string, number>();
  stopBehavior: StopBehavior = "honors-stop";
  private nextPid = 700;

  private check(operation: string): void {
    const code = this.refuse.get(operation);
    if (code !== undefined) throw new ScmError(operation, code);
  }

  query(name: string): ServiceProcessStatus | undefined {
    this.check("query");
    const service = this.services.get(name);
    if (service === undefined) return undefined;
    return {
      state: service.state,
      processId: service.processId,
      win32ExitCode: 0,
      serviceExitCode: 0,
    };
  }

  create(definition: ServiceDefinition): void {
    this.calls.push(`create ${definition.name}`);
    this.check("create");
    if (this.services.has(definition.name)) {
      throw new ScmError("CreateServiceW", 1073);
    }
    this.services.set(definition.name, {
      definition,
      state: ServiceState.stopped,
      processId: 0,
    });
  }

  start(name: string): void {
    this.calls.push(`start ${name}`);
    this.check("start");
    const service = this.services.get(name)!;
    service.state = ServiceState.running;
    service.processId = this.nextPid++;
  }

  control(name: string, control: number): void {
    this.calls.push(`control ${name} ${control}`);
    this.check(`control ${control}`);
    const service = this.services.get(name);
    if (service === undefined) throw new ScmError("OpenServiceW", 1060);
    if (
      control === ServiceControl.stop && this.stopBehavior === "honors-stop"
    ) {
      service.state = ServiceState.stopped;
      service.processId = 0;
    }
  }

  remove(name: string): void {
    this.calls.push(`remove ${name}`);
    this.check("remove");
    this.services.delete(name);
  }

  kill(pid: number): void {
    if (this.stopBehavior === "unkillable") throw new Error("access denied");
    for (const service of this.services.values()) {
      if (service.processId === pid) {
        service.state = ServiceState.stopped;
        service.processId = 0;
      }
    }
  }
}

function setup(baseDir: string) {
  const scm = new FakeScm();
  const processes = new Map<number, string>();
  let clock = 0;
  const state = {
    elevated: true,
    trusted: true,
    unsafeFolder: false,
    recreated: [] as string[],
  };
  const deps: WindowsServiceDaemonDeps = {
    scm,
    isElevated: () => state.elevated,
    binaryTrust: (binaryPath) =>
      state.trusted ? { trusted: true } : {
        trusted: false,
        path: binaryPath,
        reason: "grant",
        sid: "S-1-5-11",
        mask: 0x2,
      },
    baseDir: () => baseDir,
    folders: () => ({
      assertRecreatable: () =>
        state.unsafeFolder
          ? Promise.reject(new UserError("a link in the daemon folder"))
          : Promise.resolve(),
      recreate: async (folder) => {
        state.recreated.push(folder);
        await Deno.remove(folder, { recursive: true }).catch(() => {});
        await Deno.mkdir(folder, { recursive: true });
      },
      keep: (folder) => Deno.mkdir(folder, { recursive: true }),
      assertSafe: () => Promise.resolve(),
    }),
    processStart: (pid) => processes.get(pid),
    kill: (pid) => scm.kill(pid),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return { scm, deps, state, processes };
}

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

Deno.test("WindowsServiceDaemon.uninstall: refuses without elevation", async () => {
  await using dir = await makeTempDaemonDir();
  const { deps, state } = setup(dir.path);
  state.elevated = false;
  const daemon = new WindowsServiceDaemon("serve", "Swamp serve daemon", deps);
  await assertRejects(() => daemon.uninstall(), UserError, "elevated shell");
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
