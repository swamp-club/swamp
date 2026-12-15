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

import type { WorkerDaemonScheduler } from "../../domain/worker/worker_daemon_scheduler.ts";
import type { LaunchdMode } from "../update/launchd_scheduler.ts";
import { UserError } from "../../domain/errors.ts";
import { LaunchdWorkerScheduler } from "./launchd_worker_scheduler.ts";
import { SystemdWorkerScheduler } from "./systemd_worker_scheduler.ts";
import { UnsupportedPlatformWorkerScheduler } from "./unsupported_platform_worker_scheduler.ts";
import { hasSystemctl } from "./has_systemctl.ts";
import { WindowsTaskWorkerScheduler } from "./windows_task_worker_scheduler.ts";
import { WindowsServiceWorkerScheduler } from "./windows_service_worker_scheduler.ts";
import { WindowsExclusiveScheduler } from "./windows_service_scheduler.ts";

export interface WorkerDaemonSchedulerOptions {
  mode?: LaunchdMode;
  os?: typeof Deno.build.os;
}

export async function createWorkerDaemonScheduler(
  options?: WorkerDaemonSchedulerOptions,
): Promise<WorkerDaemonScheduler> {
  const mode = options?.mode ?? "agent";
  const os = options?.os ?? Deno.build.os;
  switch (os) {
    case "darwin":
      return new LaunchdWorkerScheduler(mode);
    case "linux":
      if (await hasSystemctl()) {
        return new SystemdWorkerScheduler(mode);
      }
      throw new UserError(
        "swamp worker daemon currently requires systemd on Linux, but systemctl was not found.\n" +
          "If you need support for your init system, please file a feature request:\n\n" +
          "  swamp issue feature",
      );
    case "windows": {
      const signInTask = new WindowsTaskWorkerScheduler();
      const service = new WindowsServiceWorkerScheduler();
      return mode === "daemon"
        ? new WindowsExclusiveScheduler("swamp worker daemon", service, {
          kind: "user",
          status: () => signInTask.status(),
          disableCommand: "swamp worker daemon disable --user",
        })
        : new WindowsExclusiveScheduler("swamp worker daemon", signInTask, {
          kind: "system",
          status: () => service.status(),
          disableCommand:
            "swamp worker daemon disable, run from an elevated shell with the swamp installed for all users",
        });
    }
    default:
      return new UnsupportedPlatformWorkerScheduler(os);
  }
}
