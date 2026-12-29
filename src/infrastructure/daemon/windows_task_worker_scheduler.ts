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

import type { WorkerDaemonConfig } from "../../domain/worker/worker_daemon_config.ts";
import type {
  WorkerDaemonRestartOutcome,
  WorkerDaemonScheduler,
  WorkerDaemonStatus,
} from "../../domain/worker/worker_daemon_scheduler.ts";
import { WORKER_DAEMON_NEEDS_REENABLE } from "./daemon_restart_commands.ts";
import {
  type DaemonLaunch,
  defaultWindowsTaskDaemonDeps,
  WindowsTaskDaemon,
  type WindowsTaskDaemonDeps,
} from "./windows_task_daemon.ts";

// the systemd worker unit's stop timeout, so a draining worker gets the same time
const WORKER_STOP_TIMEOUT_SECONDS = 300;

export function workerLaunch(
  config: WorkerDaemonConfig,
  homeDir: string,
): DaemonLaunch {
  return {
    binaryPath: config.binaryPath,
    args: ["worker", "connect", ...(config.extraArgs ?? [])],
    env: config.env ?? {},
    workingDirectory: config.cacheDir ?? homeDir,
    restart: "on-failure",
    stopTimeoutSeconds: WORKER_STOP_TIMEOUT_SECONDS,
  };
}

export class WindowsTaskWorkerScheduler implements WorkerDaemonScheduler {
  private readonly daemon: WindowsTaskDaemon;

  constructor(
    deps: WindowsTaskDaemonDeps = defaultWindowsTaskDaemonDeps(),
    private readonly homeDir: () => string = () =>
      Deno.env.get("USERPROFILE") ?? Deno.cwd(),
  ) {
    this.daemon = new WindowsTaskDaemon(
      "worker",
      "Swamp worker daemon",
      deps,
    );
  }

  async enable(config: WorkerDaemonConfig): Promise<void> {
    await this.daemon.install(workerLaunch(config, this.homeDir()));
  }

  async disable(): Promise<void> {
    await this.daemon.uninstall();
  }

  async status(): Promise<WorkerDaemonStatus> {
    const state = await this.daemon.state();
    if (!state.installed && !state.registered && !state.running) {
      return { enabled: false, running: false };
    }
    return {
      enabled: state.installed,
      running: state.running,
      ...(state.childPid === undefined ? {} : { pid: state.childPid }),
      logPath: state.logPath,
    };
  }

  async restart(): Promise<WorkerDaemonRestartOutcome> {
    const spec = await this.daemon.readSpec();
    if (spec === undefined) return "not_installed";
    if (!(await this.daemon.state()).running) return "not_running";
    if (spec.env.SWAMP_WORKER_CACHE_DIR === undefined) {
      throw new Error(WORKER_DAEMON_NEEDS_REENABLE);
    }
    return await this.daemon.restartChild();
  }
}
