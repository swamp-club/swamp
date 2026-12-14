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
  defaultWindowsServiceDaemonDeps,
  WindowsServiceDaemon,
  type WindowsServiceDaemonDeps,
} from "./windows_service_daemon.ts";
import { windowsWorkerServiceCacheDir } from "./windows_service_files.ts";
import { serviceDaemonStatus } from "./windows_service_scheduler.ts";
import { workerLaunch } from "./windows_task_worker_scheduler.ts";

export class WindowsServiceWorkerScheduler implements WorkerDaemonScheduler {
  private readonly daemon: WindowsServiceDaemon;

  constructor(
    private readonly deps: WindowsServiceDaemonDeps =
      defaultWindowsServiceDaemonDeps(),
    private readonly defaultCacheDir: () => string = () =>
      windowsWorkerServiceCacheDir(),
  ) {
    this.daemon = new WindowsServiceDaemon(
      "worker",
      "Swamp worker daemon",
      deps,
    );
  }

  async enable(config: WorkerDaemonConfig): Promise<void> {
    if (config.cacheDir !== undefined && this.isDefaultCache(config.cacheDir)) {
      await this.daemon.prepareKeptFolder(config.cacheDir);
    }
    // enable always passes the cache dir; the fallback keeps LocalSystem out of System32
    await this.daemon.install(workerLaunch(config, this.deps.baseDir()));
  }

  private isDefaultCache(cacheDir: string): boolean {
    return cacheDir.toLowerCase() === this.defaultCacheDir().toLowerCase();
  }

  async disable(): Promise<void> {
    await this.daemon.uninstall();
  }

  async status(): Promise<WorkerDaemonStatus> {
    const { leftover: _leftover, ...status } = serviceDaemonStatus(
      await this.daemon.state(),
    );
    return status;
  }

  async restart(): Promise<WorkerDaemonRestartOutcome> {
    const state = await this.daemon.state();
    if (!state.registered) return "not_installed";
    if (!state.running) return "not_running";
    const spec = await this.daemon.readSpec();
    if (spec === undefined) return "not_installed";
    if (spec.env.SWAMP_WORKER_CACHE_DIR === undefined) {
      throw new Error(WORKER_DAEMON_NEEDS_REENABLE);
    }
    return await this.daemon.restartChild();
  }
}
