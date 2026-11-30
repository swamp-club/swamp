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

import { join } from "@std/path";
import type {
  HostServiceConfig,
  ServiceConfig,
} from "../../domain/serve/service_config.ts";
import type {
  ServiceRestartOutcome,
  ServiceScheduler,
  ServiceStatus,
} from "../../domain/serve/service_scheduler.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import type { LaunchdMode } from "../update/launchd_scheduler.ts";
import {
  escapeSystemdPath,
  systemdUnitDir,
} from "../update/systemd_scheduler.ts";
import { atomicWriteTextFile } from "../persistence/atomic_write.ts";

/** one installable service: its unit name and how its config is rendered */
export interface SystemdServiceUnit<C> {
  readonly name: string;
  render(config: C, mode: LaunchdMode): string;
}

interface UnitContent {
  readonly description: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly stopTimeoutSeconds?: number;
  readonly env?: Readonly<Record<string, string>>;
}

function renderUnit(content: UnitContent, mode: LaunchdMode): string {
  const envLines = Object.entries(content.env ?? {}).map(([k, v]) =>
    `Environment="${escapeSystemdPath(k)}=${escapeSystemdPath(v)}"`
  );
  const envBlock = envLines.length > 0 ? "\n" + envLines.join("\n") : "";
  const stopTimeout = content.stopTimeoutSeconds === undefined
    ? ""
    : `TimeoutStopSec=${content.stopTimeoutSeconds}\n`;

  return `[Unit]
Description=${content.description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${content.args.join(" ")}
ExecReload=/bin/kill -HUP $MAINPID
KillMode=mixed
${stopTimeout}WorkingDirectory=${escapeSystemdPath(content.workingDirectory)}
Restart=always
RestartSec=10${envBlock}

[Install]
WantedBy=${mode === "daemon" ? "multi-user.target" : "default.target"}
`;
}

export function buildHostService(
  config: HostServiceConfig,
  mode: LaunchdMode = "agent",
): string {
  return renderUnit({
    description: "Swamp serve host daemon",
    args: [`"${escapeSystemdPath(config.binaryPath)}"`, "serve", "host"],
    workingDirectory: config.configDir,
    stopTimeoutSeconds: config.stopTimeoutSeconds,
    env: config.env,
  }, mode);
}

export function buildServeService(
  config: ServiceConfig,
  mode: LaunchdMode = "agent",
): string {
  const escapedBinary = escapeSystemdPath(config.binaryPath);
  const escapedRepoDir = escapeSystemdPath(config.repoDir);

  const args = [
    `"${escapedBinary}"`,
    "serve",
    "--repo-dir",
    `"${escapedRepoDir}"`,
    "--port",
    String(config.port),
    "--host",
    `"${escapeSystemdPath(config.host)}"`,
  ];

  if (config.certFile) {
    args.push("--cert-file", `"${escapeSystemdPath(config.certFile)}"`);
  }
  if (config.keyFile) {
    args.push("--key-file", `"${escapeSystemdPath(config.keyFile)}"`);
  }
  if (config.extraArgs) {
    for (const arg of config.extraArgs) {
      args.push(`"${escapeSystemdPath(arg)}"`);
    }
  }

  return renderUnit({
    description: "Swamp serve daemon",
    args,
    workingDirectory: config.repoDir,
    env: config.env,
  }, mode);
}

export const SERVE_UNIT: SystemdServiceUnit<ServiceConfig> = {
  name: "swamp-serve",
  render: buildServeService,
};

export const HOST_UNIT: SystemdServiceUnit<HostServiceConfig> = {
  name: "swamp-serve-host",
  render: buildHostService,
};

async function systemctl(
  mode: LaunchdMode,
  ...args: string[]
): Promise<{ success: boolean; stdout: string }> {
  const modeArgs = mode === "agent" ? ["--user"] : [];
  const cmd = new Deno.Command("systemctl", {
    args: [...modeArgs, ...args],
    stdout: "piped",
    stderr: "null",
  });
  const result = await cmd.output();
  return {
    success: result.success,
    stdout: new TextDecoder().decode(result.stdout).trim(),
  };
}

export class SystemdServiceScheduler<C> implements ServiceScheduler<C> {
  constructor(
    readonly mode: LaunchdMode,
    private readonly unit: SystemdServiceUnit<C>,
  ) {}

  private get serviceUnit(): string {
    return `${this.unit.name}.service`;
  }

  private get unitPath(): string {
    return join(systemdUnitDir(this.mode), this.serviceUnit);
  }

  async enable(config: C): Promise<void> {
    await this.disable();

    try {
      const dir = systemdUnitDir(this.mode);
      await Deno.mkdir(dir, { recursive: true });

      await atomicWriteTextFile(
        this.unitPath,
        this.unit.render(config, this.mode),
        { mode: 0o600 },
      );
    } catch (err: unknown) {
      if (err instanceof Deno.errors.PermissionDenied) {
        const dir = systemdUnitDir(this.mode);
        const hint = this.mode === "agent"
          ? `  Check permissions on ${dir} and its parent directories`
          : `  Option 1: Run with sudo for a system-wide service\n` +
            `  Option 2: Use --user to install as a per-user service`;
        throw markErrorPaths(
          new UserError(
            `Permission denied writing to ${dir}.\n\n${hint}`,
          ),
          [dir],
        );
      }
      throw err;
    }

    await systemctl(this.mode, "daemon-reload");
    const result = await systemctl(
      this.mode,
      "enable",
      "--now",
      this.serviceUnit,
    );
    if (!result.success) {
      throw new Error(
        `Failed to enable systemd service ${this.serviceUnit}`,
      );
    }
  }

  async disable(): Promise<void> {
    await systemctl(this.mode, "disable", "--now", this.serviceUnit);
    await systemctl(this.mode, "daemon-reload");

    await Deno.remove(this.unitPath).catch(() => {});
  }

  async status(): Promise<ServiceStatus> {
    try {
      await Deno.stat(this.unitPath);
    } catch {
      return { enabled: false, running: false };
    }

    const isActive = await systemctl(
      this.mode,
      "is-active",
      this.serviceUnit,
    );
    const running = isActive.stdout === "active";

    let pid: number | undefined;
    const showPid = await systemctl(
      this.mode,
      "show",
      "--property=MainPID",
      this.serviceUnit,
    );
    const pidMatch = showPid.stdout.match(/MainPID=(\d+)/);
    if (pidMatch) {
      const parsed = parseInt(pidMatch[1], 10);
      if (parsed > 0) {
        pid = parsed;
      }
    }

    const logHint = this.mode === "agent"
      ? `journalctl --user -u ${this.unit.name}`
      : `journalctl -u ${this.unit.name}`;

    return {
      enabled: true,
      running,
      pid,
      logPath: logHint,
    };
  }

  async restart(): Promise<ServiceRestartOutcome> {
    try {
      await Deno.stat(this.unitPath);
    } catch {
      return "not_installed";
    }
    const isActive = await systemctl(
      this.mode,
      "is-active",
      this.serviceUnit,
    );
    if (isActive.stdout !== "active") return "not_running";

    // --no-block: the updater does not wait out the unit's drain on stop.
    const result = await systemctl(
      this.mode,
      "--no-block",
      "try-restart",
      this.serviceUnit,
    );
    if (!result.success) {
      throw new Error(`systemctl try-restart ${this.serviceUnit} failed`);
    }
    return "restarted";
  }
}
