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

import { bold, dim, green, red, yellow } from "@std/fmt/colors";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { WorkerDaemonStatus } from "../../domain/worker/worker_daemon_scheduler.ts";
import type { OutputMode } from "./output.ts";
import {
  type ServiceMode,
  serviceModeLabel,
  userServiceStartLine,
  writeAlsoInstalled,
} from "./serve_daemon_output.ts";

/**
 * `extraHeaderNames` lists the SWAMP_SERVE_EXTRA_HEADERS names written into
 * the service — names only, since header values often carry a tunnel secret.
 */
export function renderWorkerDaemonEnabled(
  mode: OutputMode,
  serviceMode: ServiceMode,
  extraHeaderNames: string[] = [],
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(
      JSON.stringify(
        extraHeaderNames.length > 0
          ? { enabled: true, serviceMode, extraHeaderNames }
          : { enabled: true, serviceMode },
        null,
        2,
      ),
    );
  } else {
    const label = serviceModeLabel(serviceMode);
    if (serviceMode === "system") {
      writeOutput(
        `${
          green("✓")
        } Worker daemon enabled as ${label} — starts automatically at boot`,
      );
    } else {
      writeOutput(
        `${
          green("✓")
        } Worker daemon enabled as ${label} — runs while you are logged in`,
      );
      writeOutput(
        dim(
          userServiceStartLine(
            "loginctl enable-linger $USER (Linux) or re-run with sudo (macOS)",
          ),
        ),
      );
    }
    if (extraHeaderNames.length > 0) {
      writeOutput(
        dim(
          `  Extra headers from SWAMP_SERVE_EXTRA_HEADERS: ${
            extraHeaderNames.join(", ")
          }`,
        ),
      );
    }
  }
}

export function renderWorkerDaemonDisabled(
  mode: OutputMode,
  serviceMode: ServiceMode,
  alsoInstalledAs?: ServiceMode,
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(
      JSON.stringify(
        {
          enabled: false,
          serviceMode,
          ...(alsoInstalledAs === undefined ? {} : { alsoInstalledAs }),
        },
        null,
        2,
      ),
    );
  } else {
    const label = serviceModeLabel(serviceMode);
    writeOutput(
      `${green("✓")} Worker daemon disabled — ${label} definition removed`,
    );
    writeAlsoInstalled(alsoInstalledAs, WORKER_DAEMON_COMMAND);
  }
}

const WORKER_DAEMON_COMMAND = "swamp worker daemon";

export function renderWorkerDaemonStatus(
  status: WorkerDaemonStatus,
  mode: OutputMode,
  serviceMode: ServiceMode,
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(JSON.stringify({ ...status, serviceMode }, null, 2));
    return;
  }

  const label = serviceModeLabel(serviceMode);

  if (!status.enabled && status.running) {
    writeOutput(
      `${dim(`Status (${label}):`)} ${
        yellow("not configured")
      }, but still running${
        status.pid === undefined ? "" : ` as PID ${status.pid}`
      }`,
    );
    writeOutput(
      `${dim("Run")} ${bold("swamp worker daemon disable")} ${
        dim("to stop it")
      }`,
    );
    writeAlsoInstalled(status.alsoInstalledAs, WORKER_DAEMON_COMMAND);
    return;
  }

  if (!status.enabled) {
    writeOutput(
      `${dim(`Status (${label}):`)} ${dim("not configured")}`,
    );
    if (status.unsupportedReason) {
      writeOutput(dim(status.unsupportedReason));
      return;
    }
    writeOutput(
      `${dim("Run")} ${bold("swamp worker daemon enable")} ${
        dim("to set up the daemon")
      }`,
    );
    writeAlsoInstalled(status.alsoInstalledAs, WORKER_DAEMON_COMMAND);
    return;
  }

  const stateLabel = status.running ? green("running") : red("stopped");

  writeOutput(`${dim(`Status (${label}):`)}  ${stateLabel}`);
  writeOutput(`${dim("Enabled:")} ${green("yes")}`);
  if (serviceMode === "user") {
    writeOutput(`${dim("Startup:")} on login`);
  } else {
    writeOutput(`${dim("Startup:")} at boot`);
  }
  if (status.pid !== undefined) {
    writeOutput(`${dim("PID:")}     ${String(status.pid)}`);
  }
  if (status.logPath) {
    writeOutput(`${dim("Logs:")}    ${status.logPath}`);
  }
  writeAlsoInstalled(status.alsoInstalledAs, WORKER_DAEMON_COMMAND);
}
