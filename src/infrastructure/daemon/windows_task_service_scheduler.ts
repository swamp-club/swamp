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

import { WINDOWS_SERVE_STOP_TIMEOUT_SECONDS } from "./windows_stop_timeouts.ts";
import type {
  HostServiceConfig,
  ServiceConfig,
} from "../../domain/serve/service_config.ts";
import type {
  ServiceRestartOutcome,
  ServiceScheduler,
  ServiceStatus,
} from "../../domain/serve/service_scheduler.ts";
import {
  type DaemonLaunch,
  defaultWindowsTaskDaemonDeps,
  WindowsTaskDaemon,
  type WindowsTaskDaemonDeps,
} from "./windows_task_daemon.ts";

export interface WindowsTaskJob<C> {
  readonly name: string;
  readonly description: string;
  launch(config: C): DaemonLaunch;
}

// as long as launchd allows a stopping serve; the host carries its own

export function serveLaunch(config: ServiceConfig): DaemonLaunch {
  const args = [
    "serve",
    "--repo-dir",
    config.repoDir,
    "--port",
    String(config.port),
    "--host",
    config.host,
  ];
  if (config.certFile) args.push("--cert-file", config.certFile);
  if (config.keyFile) args.push("--key-file", config.keyFile);
  return {
    binaryPath: config.binaryPath,
    args: [...args, ...(config.extraArgs ?? [])],
    env: config.env ?? {},
    workingDirectory: config.repoDir,
    restart: "always",
    stopTimeoutSeconds: WINDOWS_SERVE_STOP_TIMEOUT_SECONDS,
  };
}

export function hostLaunch(config: HostServiceConfig): DaemonLaunch {
  return {
    binaryPath: config.binaryPath,
    args: ["serve", "host"],
    env: config.env,
    workingDirectory: config.configDir,
    restart: "always",
    stopTimeoutSeconds: config.stopTimeoutSeconds,
  };
}

export const SERVE_TASK: WindowsTaskJob<ServiceConfig> = {
  name: "serve",
  description: "Swamp serve daemon",
  launch: serveLaunch,
};

export const HOST_TASK: WindowsTaskJob<HostServiceConfig> = {
  name: "serve-host",
  description: "Swamp serve host daemon",
  launch: hostLaunch,
};

export class WindowsTaskServiceScheduler<C> implements ServiceScheduler<C> {
  private readonly daemon: WindowsTaskDaemon;

  constructor(
    private readonly job: WindowsTaskJob<C>,
    deps: WindowsTaskDaemonDeps = defaultWindowsTaskDaemonDeps(),
  ) {
    this.daemon = new WindowsTaskDaemon(job.name, job.description, deps);
  }

  async enable(config: C): Promise<void> {
    await this.daemon.install(this.job.launch(config));
  }

  async disable(): Promise<void> {
    await this.daemon.uninstall();
  }

  async status(): Promise<ServiceStatus> {
    const state = await this.daemon.state();
    if (!state.installed && !state.registered && !state.running) {
      return { enabled: false, running: false };
    }
    return {
      enabled: state.installed,
      running: state.running,
      ...(state.childPid === undefined ? {} : { pid: state.childPid }),
      logPath: state.logPath,
      ...(state.installed ? {} : { leftover: true }),
    };
  }

  async restart(): Promise<ServiceRestartOutcome> {
    return await this.daemon.restartChild();
  }
}
