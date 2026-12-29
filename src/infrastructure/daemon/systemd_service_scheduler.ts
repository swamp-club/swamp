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
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const modeArgs = mode === "agent" ? ["--user"] : [];
  const cmd = new Deno.Command("systemctl", {
    args: [...modeArgs, ...args],
    stdout: "piped",
    stderr: "piped",
  });
  const result = await cmd.output();
  return {
    success: result.success,
    stdout: new TextDecoder().decode(result.stdout).trim(),
    stderr: new TextDecoder().decode(result.stderr).trim(),
  };
}

interface UnitState {
  readonly active: string;
  /** empty when systemd finds no unit file */
  readonly unitFile: string;
  readonly pid: number | undefined;
}

const STOPPED_STATES: readonly string[] = ["inactive", "failed"];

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
      throw new UserError(
        `Failed to enable systemd service ${this.serviceUnit}${
          result.stderr === "" ? "." : `: ${result.stderr}`
        }`,
      );
    }
  }

  async disable(): Promise<void> {
    const installed = await this.installed();
    // asked before anything changes: a manager that cannot be reached cannot stop the unit
    const unchanged = `${this.serviceUnit} was not changed`;
    let state = await this.unitState(unchanged);
    if (!installed && state.unitFile !== "") {
      // systemd keeps the state of a file removed by hand until it reloads
      await systemctl(this.mode, "daemon-reload");
      state = await this.unitState(unchanged);
    }
    if (!STOPPED_STATES.includes(state.active)) {
      await this.change("stop");
    }
    if (installed || state.unitFile !== "") await this.change("disable");
    try {
      await Deno.remove(this.unitPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw markErrorPaths(
          new UserError(
            `${this.serviceUnit} is stopped, but ${this.unitPath} could not be removed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
          [this.unitPath],
        );
      }
    }
    await systemctl(this.mode, "daemon-reload");
  }

  private async installed(): Promise<boolean> {
    try {
      await Deno.stat(this.unitPath);
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  /** state is null where systemd cannot be reached */
  private async queryUnit(): Promise<
    { readonly state: UnitState | null; readonly stderr: string }
  > {
    const shown = await systemctl(
      this.mode,
      "show",
      "--property=ActiveState,MainPID,UnitFileState",
      this.serviceUnit,
    );
    const property = (name: string) =>
      shown.stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1].trim() ?? "";
    const active = property("ActiveState");
    if (!shown.success || active === "") {
      return { state: null, stderr: shown.stderr };
    }
    const pid = Number(property("MainPID"));
    return {
      state: {
        active,
        unitFile: property("UnitFileState"),
        pid: pid > 0 ? pid : undefined,
      },
      stderr: shown.stderr,
    };
  }

  private async unitState(outcome: string): Promise<UnitState> {
    const { state, stderr } = await this.queryUnit();
    if (state === null) throw this.unreachable(outcome, stderr);
    return state;
  }

  private unreachable(outcome: string, stderr: string): UserError {
    return new UserError(
      `${
        this.mode === "agent"
          ? "This user's systemd manager"
          : "The systemd manager"
      } cannot be reached, so ${outcome}${stderr === "" ? "." : `: ${stderr}`}${
        this.mode === "agent"
          ? "\n\nRun the command from a login session of this user, or set XDG_RUNTIME_DIR=/run/user/<uid> for it (cron and sudo -u set none)."
          : ""
      }`,
    );
  }

  private async change(verb: "stop" | "disable"): Promise<void> {
    const result = await systemctl(this.mode, verb, this.serviceUnit);
    if (result.success) return;
    throw new UserError(
      `systemctl ${verb} ${this.serviceUnit} failed, so the service is ${
        verb === "stop"
          ? "still installed and may still be running"
          : "stopped but still installed"
      }${result.stderr === "" ? "." : `: ${result.stderr}`}${
        this.mode === "daemon"
          ? "\n\n  Option 1: Run with sudo for the system-wide service\n  Option 2: Use --user for the per-user service"
          : ""
      }`,
    );
  }

  async status(): Promise<ServiceStatus> {
    const enabled = await this.installed();
    const { state, stderr } = await this.queryUnit();
    if (state === null) {
      // only an installed unit's state is in question
      if (!enabled) return { enabled: false, running: false };
      throw this.unreachable(
        `whether ${this.serviceUnit} is running is not known`,
        stderr,
      );
    }
    const { active, pid } = state;
    // a draining unit is deactivating and keeps its pid
    const running = active === "active" || pid !== undefined;
    if (!enabled && !running) return { enabled: false, running: false };

    const logHint = this.mode === "agent"
      ? `journalctl --user -u ${this.unit.name}`
      : `journalctl -u ${this.unit.name}`;

    return {
      enabled,
      running,
      pid,
      logPath: logHint,
      ...(enabled ? {} : { leftover: true }),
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
