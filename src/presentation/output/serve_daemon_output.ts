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

export function serviceModeLabel(
  serviceMode: ServiceMode,
  os: typeof Deno.build.os = Deno.build.os,
): string {
  if (os === "windows") {
    return serviceMode === "user"
      ? "per-user sign-in task"
      : "system-wide Windows service";
  }
  return serviceMode === "user" ? "user service" : "system service";
}

/** on Windows, a sign-in task and a service of one daemon can both be left installed */
export function alsoInstalledLine(
  alsoInstalledAs: ServiceMode,
  command: string,
): string {
  return alsoInstalledAs === "user"
    ? `Also installed as a per-user sign-in task; remove it with ${command} disable --user`
    : `Also installed as a system-wide Windows service; remove it with ${command} disable, run from an elevated shell with the swamp installed for all users`;
}

export function writeAlsoInstalled(
  alsoInstalledAs: ServiceMode | undefined,
  command: string,
): void {
  if (alsoInstalledAs === undefined) return;
  writeOutput(`${yellow("⚠")} ${alsoInstalledLine(alsoInstalledAs, command)}`);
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

/** Windows picks the system-wide service from who owns the binary, so starting at boot needs an install for all users */
export function userServiceStartLine(
  bootHint: string,
  os: typeof Deno.build.os = Deno.build.os,
): string {
  return os === "windows"
    ? "  Starts when you sign in to Windows; to start at boot, install swamp for all users and run enable, both from an elevated shell"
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
  os: typeof Deno.build.os = Deno.build.os,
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
  // a Windows service keeps the enabling admin's dirs, so it serves theirs, not LocalSystem's
  if (data.user !== null && os === "windows") {
    writeOutput(`${dim("Runs as:")}    ${data.user}`);
  } else if (data.user !== null) {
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
  alsoInstalled?: { readonly as: ServiceMode; readonly command: string },
): void {
  if (mode === "json") {
    // deno-lint-ignore no-console
    console.log(
      JSON.stringify(
        {
          enabled: false,
          serviceMode,
          ...(alsoInstalled === undefined
            ? {}
            : { alsoInstalledAs: alsoInstalled.as }),
        },
        null,
        2,
      ),
    );
  } else {
    const label = serviceModeLabel(serviceMode);
    writeOutput(
      `${green("✓")} ${name} disabled — ${label} definition removed`,
    );
    writeAlsoInstalled(alsoInstalled?.as, alsoInstalled?.command ?? "");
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
  const statusCommand = enableCommand.replace(/ enable( .*)?$/, "");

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
    writeAlsoInstalled(status.alsoInstalledAs, statusCommand);
    return;
  }

  if (!status.enabled) {
    writeOutput(
      `${dim(`Status (${label}):`)} ${dim("not configured")}`,
    );
    writeOutput(
      `${dim("Run")} ${bold(enableCommand)} ${dim("to set up the daemon")}`,
    );
    writeAlsoInstalled(status.alsoInstalledAs, statusCommand);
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
  writeAlsoInstalled(status.alsoInstalledAs, statusCommand);
}
