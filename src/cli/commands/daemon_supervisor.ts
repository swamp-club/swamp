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

import { Command } from "@cliffy/command";
import { UserError } from "../../domain/errors.ts";
import { attachProcessJob } from "../../infrastructure/process/windows_job.ts";
import {
  listenForStopRequests,
  requestStop,
} from "../../infrastructure/process/windows_stop_request.ts";
import {
  fileSupervisorDeps,
  superviseDaemon,
} from "../../infrastructure/daemon/windows_daemon_supervisor.ts";
import { windowsProcessStart } from "../../infrastructure/daemon/windows_process_probe.ts";
import {
  daemonFiles,
  parseSupervisorSpec,
  type SupervisorSpec,
} from "../../infrastructure/daemon/windows_supervisor_spec.ts";
import { basename, dirname } from "@std/path";
import { dispatchService } from "../../infrastructure/daemon/windows_scm.ts";
import { ScmError } from "../../infrastructure/daemon/windows_scm_structs.ts";
import {
  ServiceControlRouter,
  ServiceStatusReporter,
  serviceSupervisorDeps,
} from "../../infrastructure/daemon/windows_service_control.ts";
import {
  stopAllowanceMs,
  windowsServiceName,
} from "../../infrastructure/daemon/windows_service_daemon.ts";

// started by the scheduled task or Windows service that swamp serve, serve host
// and worker daemon enable register on Windows; never run by hand, so hidden from help
export const daemonSupervisorCommand = new Command()
  .name("daemon-supervisor")
  .description(
    "Run a Windows daemon under its scheduled task or service (internal)",
  )
  .hidden()
  .option(
    "--service <daemon:string>",
    "Run as that daemon's Windows service, started by the Service Control Manager",
  )
  .arguments("<spec:string>")
  .action(async function (options: { service?: string }, specPath: string) {
    if (Deno.build.os !== "windows") {
      throw new UserError(
        "swamp daemon-supervisor runs only on Windows, started by a daemon's scheduled task.",
      );
    }
    if (options.service !== undefined) {
      Deno.exit(await runAsService(options.service, specPath));
    }
    const files = daemonFiles(
      dirname(dirname(specPath)),
      basename(dirname(specPath)),
    );
    await Deno.mkdir(files.dir, { recursive: true });
    let spec: SupervisorSpec;
    try {
      spec = parseSupervisorSpec(await Deno.readTextFile(specPath), specPath);
    } catch (error) {
      // the task's console is hidden, so the log is the only place this shows
      await Deno.writeTextFile(
        files.log,
        `${new Date().toISOString()} [supervisor] ${
          error instanceof Error ? error.message : String(error)
        }\n`,
        { append: true, create: true },
      );
      throw error;
    }
    const deps = await fileSupervisorDeps(
      {
        specPath,
        pidRecordPath: files.pidRecord,
        stopRequestPath: files.stopRequest,
        restartRequestPath: files.restartRequest,
        logPath: files.log,
      },
      {
        parentPid: Deno.ppid,
        attachJob: (pid) => attachProcessJob(pid),
        processStart: (pid) => windowsProcessStart(pid),
        listenForStop: (handler) => listenForStopRequests(handler),
        requestStop: (pid) => requestStop(pid),
        kill: (pid) => {
          try {
            Deno.kill(pid, "SIGKILL");
          } catch { /* already gone */ }
        },
      },
    );
    let code: number;
    try {
      code = await superviseDaemon(spec, deps);
    } catch (error) {
      deps.log(
        `Supervisor failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    } finally {
      await deps.close();
    }
    Deno.exit(code);
  });

function appendLog(logPath: string, message: string): void {
  try {
    Deno.writeTextFileSync(
      logPath,
      `${new Date().toISOString()} [supervisor] ${message}\n`,
      { append: true, create: true },
    );
  } catch { /* a service has no console, so there is nowhere else to say it */ }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Connects to the SCM before any other work, since Windows fails a service
 * that has not connected within about 30 s. Writes nothing to stdout or
 * stderr: a service runs in session 0 with no console.
 */
async function runAsService(daemon: string, specPath: string): Promise<number> {
  const controls: { router?: ServiceControlRouter; early: number[] } = {
    early: [],
  };
  // a stop that arrives while the spec is still being read must not be lost
  const dispatch = dispatchService(
    windowsServiceName(daemon),
    (control) =>
      controls.router === undefined
        ? controls.early.push(control)
        : controls.router.handle(control),
  );

  // a dispatcher that fails rejects started as well, which is handled below
  const finished = dispatch.finished.catch(() => {});
  let sink;
  try {
    sink = await dispatch.started;
  } catch (error) {
    if (error instanceof ScmError && error.failure === "not_started_by_scm") {
      throw new UserError(
        "swamp daemon-supervisor --service runs only when Windows starts the service; use swamp serve daemon, serve host daemon or worker daemon to manage it.",
      );
    }
    throw error;
  }
  const files = daemonFiles(
    dirname(dirname(specPath)),
    basename(dirname(specPath)),
  );
  let spec: SupervisorSpec;
  try {
    spec = parseSupervisorSpec(await Deno.readTextFile(specPath), specPath);
  } catch (error) {
    appendLog(files.log, errorText(error));
    new ServiceStatusReporter(sink, 0).stopped(1);
    await finished;
    dispatch.close();
    return 1;
  }
  const reporter = new ServiceStatusReporter(
    sink,
    stopAllowanceMs(spec.stopTimeoutSeconds),
  );
  reporter.startPending();
  const router = new ServiceControlRouter(reporter);
  controls.router = router;
  for (const control of controls.early.splice(0)) router.handle(control);
  let code = 1;
  try {
    const fileDeps = await fileSupervisorDeps(
      {
        specPath,
        pidRecordPath: files.pidRecord,
        stopRequestPath: files.stopRequest,
        restartRequestPath: files.restartRequest,
        logPath: files.log,
      },
      {
        attachJob: (pid) => attachProcessJob(pid),
        processStart: (pid) => windowsProcessStart(pid),
        listenForStop: (handler) => listenForStopRequests(handler),
        requestStop: (pid) => requestStop(pid),
        kill: (pid) => {
          try {
            Deno.kill(pid, "SIGKILL");
          } catch { /* already gone */ }
        },
      },
    );
    try {
      code = await superviseDaemon(
        spec,
        serviceSupervisorDeps(fileDeps, reporter, router),
      );
    } catch (error) {
      fileDeps.log(`Supervisor failed: ${errorText(error)}`);
    } finally {
      await fileDeps.close();
    }
  } catch (error) {
    appendLog(files.log, `Supervisor failed: ${errorText(error)}`);
  }
  reporter.stopped(code);
  await finished;
  dispatch.close();
  return code;
}
