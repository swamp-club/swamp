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
  rollLog,
  superviseDaemon,
} from "../../infrastructure/daemon/windows_daemon_supervisor.ts";
import { windowsProcessStart } from "../../infrastructure/daemon/windows_process_probe.ts";
import {
  daemonFiles,
  parseSupervisorSpec,
  type SupervisorSpec,
} from "../../infrastructure/daemon/windows_supervisor_spec.ts";
import { basename, dirname } from "@std/path";

// started by the scheduled task that swamp serve, serve host and worker daemon
// enable register on Windows; never run by hand, so hidden from help
export const daemonSupervisorCommand = new Command()
  .name("daemon-supervisor")
  .description("Run a Windows daemon under its scheduled task (internal)")
  .hidden()
  .arguments("<spec:string>")
  .action(async function (_options: unknown, specPath: string) {
    if (Deno.build.os !== "windows") {
      throw new UserError(
        "swamp daemon-supervisor runs only on Windows, started by a daemon's scheduled task.",
      );
    }
    const files = daemonFiles(
      dirname(dirname(specPath)),
      basename(dirname(specPath)),
    );
    await Deno.mkdir(files.dir, { recursive: true });
    await rollLog(files.log);
    using log = await Deno.open(files.log, { create: true, append: true });
    let spec: SupervisorSpec;
    try {
      spec = parseSupervisorSpec(await Deno.readTextFile(specPath), specPath);
    } catch (error) {
      // the task's console is hidden, so the log is the only place this shows
      await log.write(
        new TextEncoder().encode(
          `${new Date().toISOString()} [supervisor] ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        ),
      );
      throw error;
    }
    const deps = await fileSupervisorDeps(
      {
        pidRecordPath: files.pidRecord,
        stopRequestPath: files.stopRequest,
        restartRequestPath: files.restartRequest,
        log,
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
      await deps.flush();
    }
    Deno.exit(code);
  });
