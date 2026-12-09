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
import type { ServiceStatus } from "../../domain/serve/service_scheduler.ts";
import type { OutputMode } from "./output.ts";

export type ServiceMode = "user" | "system";

export function serviceModeLabel(serviceMode: ServiceMode): string {
  return serviceMode === "user" ? "user service" : "system service";
}

export function toServiceMode(launchdMode: "agent" | "daemon"): ServiceMode {
  return launchdMode === "agent" ? "user" : "system";
}

export function renderDaemonEnabled(
  mode: OutputMode,
  serviceMode: ServiceMode,
  warnings: readonly string[] = [],
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(
      JSON.stringify(
        { enabled: true, serviceMode, warnings },
        null,
        2,
      ),
    );
  } else {
    writeEnabledLines("Daemon", serviceMode, BOOT_HINT);
    writeWarnings(warnings);
  }
}

const BOOT_HINT =
  "loginctl enable-linger $USER (Linux) or re-run with sudo (macOS)";

// a system-wide host serves root's workspaces, so sudo is no way to start this user's at boot
const HOST_BOOT_HINT = "loginctl enable-linger $USER (Linux)";

/** a per-user Windows task has no way to start before sign-in until the system-wide service exists */
export function userServiceStartLine(
  bootHint: string,
  os: typeof Deno.build.os = Deno.build.os,
): string {
  return os === "windows"
    ? "  Starts when you sign in to Windows; starting at boot is not available on Windows yet"
    : `  To start at boot: ${bootHint}`;
}

function writeEnabledLines(
  name: string,
  serviceMode: ServiceMode,
  bootHint: string,
): void {
  const label = serviceModeLabel(serviceMode);
  if (serviceMode === "system") {
    writeOutput(
      `${
        green("✓")
      } ${name} enabled as ${label} — starts automatically at boot`,
    );
  } else {
    writeOutput(
      `${
        green("✓")
      } ${name} enabled as ${label} — runs while you are logged in`,
    );
    writeOutput(dim(userServiceStartLine(bootHint)));
  }
}

function writeWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) {
    writeOutput(`${yellow("⚠")} ${warning}`);
  }
}

export interface HostDaemonEnabledData {
  readonly serviceMode: ServiceMode;
  /** the user a system-wide host runs as; null for a per-user service */
  readonly user: string | null;
  readonly configFile: string;
  readonly configCreated: boolean;
  readonly configDir: string;
  readonly dataDir: string;
  /** the PATH the service was given; null when it keeps the service manager's */
  readonly path: string | null;
  readonly apiKeyFile: string | null;
  readonly warnings: readonly string[];
}

export function renderHostDaemonEnabled(
  data: HostDaemonEnabledData,
  mode: OutputMode,
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(JSON.stringify({ enabled: true, ...data }, null, 2));
    return;
  }
  writeEnabledLines("Host daemon", data.serviceMode, HOST_BOOT_HINT);
  writeOutput(
    `${dim("Config:")}     ${data.configFile}${
      data.configCreated ? " (created with the defaults)" : ""
    }`,
  );
  if (data.user !== null) {
    writeOutput(`${dim("Serves:")}     ${data.user}'s workspaces`);
  }
  writeOutput(`${dim("Config dir:")} ${data.configDir}`);
  writeOutput(`${dim("Data dir:")}   ${data.dataDir}`);
  writeOutput(
    `${dim("PATH:")}       ${data.path ?? "the service manager's default"}`,
  );
  if (data.apiKeyFile !== null) {
    writeOutput(`${dim("API key:")}    ${data.apiKeyFile}`);
  }
  writeWarnings(data.warnings);
}

export function renderDaemonDisabled(
  mode: OutputMode,
  serviceMode: ServiceMode,
  name = "Daemon",
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(
      JSON.stringify(
        { enabled: false, serviceMode },
        null,
        2,
      ),
    );
  } else {
    const label = serviceModeLabel(serviceMode);
    writeOutput(
      `${green("✓")} ${name} disabled — ${label} definition removed`,
    );
  }
}

export function renderDaemonStatus(
  status: ServiceStatus,
  mode: OutputMode,
  serviceMode: ServiceMode,
  enableCommand = "swamp serve daemon enable",
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(JSON.stringify({ ...status, serviceMode }, null, 2));
    return;
  }

  const label = serviceModeLabel(serviceMode);

  if (status.leftover) {
    writeOutput(
      `${dim(`Status (${label}):`)} ${yellow("not configured")}, but ${
        status.running
          ? `still running${
            status.pid === undefined ? "" : ` as PID ${status.pid}`
          }`
          : "the service manager still holds it"
      }`,
    );
    return;
  }

  if (!status.enabled) {
    writeOutput(
      `${dim(`Status (${label}):`)} ${dim("not configured")}`,
    );
    writeOutput(
      `${dim("Run")} ${bold(enableCommand)} ${dim("to set up the daemon")}`,
    );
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
  if (!status.running && status.lastExitCode !== undefined) {
    writeOutput(`${dim("Exit:")}    ${String(status.lastExitCode)}`);
  }
  if (status.logPath) {
    writeOutput(`${dim("Logs:")}    ${status.logPath}`);
  }
}
