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

import { dirname, join } from "@std/path";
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
import { escapeXml } from "../update/launchd_scheduler.ts";
import { atomicWriteTextFile } from "../persistence/atomic_write.ts";
import { homeDirectory } from "../persistence/paths.ts";
import {
  bootstrapJob,
  LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS,
  stopLoadedJob,
  type StopLoadedJobOptions,
} from "./launchd_job.ts";
import { launchdKickstartArgs } from "./daemon_restart_commands.ts";

export interface LaunchdServiceJob<C> {
  readonly label: string;
  /** whether disable waits for a draining job to go, and stops one whose plist is gone */
  readonly awaitsExit: boolean;
  render(config: C, mode: LaunchdMode): string;
}

function plistPath(mode: LaunchdMode, label: string): string {
  return mode === "agent"
    ? join(homeDirectory(), "Library", "LaunchAgents", `${label}.plist`)
    : join("/Library", "LaunchDaemons", `${label}.plist`);
}

export function serveLogDir(mode: LaunchdMode = "agent"): string {
  if (mode === "daemon") {
    return join("/var", "log", "swamp");
  }
  return join(homeDirectory(), "Library", "Logs", "swamp");
}

export function buildServePlist(
  config: ServiceConfig,
  mode: LaunchdMode = "agent",
): string {
  const escapedBinary = escapeXml(config.binaryPath);
  const escapedRepoDir = escapeXml(config.repoDir);

  const args = [
    `    <string>${escapedBinary}</string>`,
    `    <string>serve</string>`,
    `    <string>--repo-dir</string>`,
    `    <string>${escapedRepoDir}</string>`,
    `    <string>--port</string>`,
    `    <string>${config.port}</string>`,
    `    <string>--host</string>`,
    `    <string>${escapeXml(config.host)}</string>`,
  ];

  if (config.certFile) {
    args.push(`    <string>--cert-file</string>`);
    args.push(`    <string>${escapeXml(config.certFile)}</string>`);
  }
  if (config.keyFile) {
    args.push(`    <string>--key-file</string>`);
    args.push(`    <string>${escapeXml(config.keyFile)}</string>`);
  }
  if (config.extraArgs) {
    for (const arg of config.extraArgs) {
      args.push(`    <string>${escapeXml(arg)}</string>`);
    }
  }

  return renderPlist({
    label: SERVE_JOB.label,
    args,
    workingDirectory: config.repoDir,
    exitTimeoutSeconds: LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS,
    logPrefix: "serve",
    env: config.env,
  }, mode);
}

export function buildHostPlist(
  config: HostServiceConfig,
  mode: LaunchdMode = "agent",
): string {
  return renderPlist({
    label: HOST_JOB.label,
    args: [
      `    <string>${escapeXml(config.binaryPath)}</string>`,
      `    <string>serve</string>`,
      `    <string>host</string>`,
    ],
    workingDirectory: config.configDir,
    exitTimeoutSeconds: config.stopTimeoutSeconds,
    logPrefix: "serve-host",
    env: config.env,
  }, mode);
}

export const SERVE_JOB: LaunchdServiceJob<ServiceConfig> = {
  label: "club.swamp.serve",
  awaitsExit: false,
  render: buildServePlist,
};

export const HOST_JOB: LaunchdServiceJob<HostServiceConfig> = {
  label: "club.swamp.serve-host",
  awaitsExit: true,
  render: buildHostPlist,
};

interface PlistContent {
  readonly label: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly exitTimeoutSeconds: number;
  readonly logPrefix: string;
  readonly env?: Readonly<Record<string, string>>;
}

function renderPlist(content: PlistContent, mode: LaunchdMode): string {
  const logDir = serveLogDir(mode);
  const stdoutLog = escapeXml(join(logDir, `${content.logPrefix}.stdout.log`));
  const stderrLog = escapeXml(join(logDir, `${content.logPrefix}.stderr.log`));

  const userNameEntry = mode === "daemon"
    ? `\n  <key>UserName</key>\n  <string>root</string>`
    : "";

  let envBlock = "";
  if (content.env && Object.keys(content.env).length > 0) {
    const entries = Object.entries(content.env)
      .map(
        ([k, v]) =>
          `    <key>${escapeXml(k)}</key>\n    <string>${
            escapeXml(v)
          }</string>`,
      )
      .join("\n");
    envBlock =
      `\n  <key>EnvironmentVariables</key>\n  <dict>\n${entries}\n  </dict>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${content.label}</string>
  <key>ProgramArguments</key>
  <array>
${content.args.join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(content.workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>${content.exitTimeoutSeconds}</integer>${userNameEntry}${envBlock}
  <key>StandardOutPath</key>
  <string>${stdoutLog}</string>
  <key>StandardErrorPath</key>
  <string>${stderrLog}</string>
</dict>
</plist>
`;
}

// nested blocks repeat keys, indented deeper
function jobNumber(printed: string, key: string): number | undefined {
  const match = printed.match(new RegExp(`^\\t${key} = (-?\\d+)`, "m"));
  return match === null ? undefined : parseInt(match[1], 10);
}

async function getUid(): Promise<string> {
  const cmd = new Deno.Command("id", {
    args: ["-u"],
    stdout: "piped",
    stderr: "null",
  });
  const result = await cmd.output();
  return new TextDecoder().decode(result.stdout).trim();
}

export class LaunchdServiceScheduler<C> implements ServiceScheduler<C> {
  constructor(
    readonly mode: LaunchdMode,
    private readonly job: LaunchdServiceJob<C>,
    private readonly stopOptions: StopLoadedJobOptions = {},
  ) {}

  private get plistPath(): string {
    return plistPath(this.mode, this.job.label);
  }

  async enable(config: C): Promise<void> {
    const domain = await this.launchctlDomain();
    await stopLoadedJob(`${domain}/${this.job.label}`, this.stopOptions);

    const path = this.plistPath;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.mkdir(serveLogDir(this.mode), { recursive: true });
    await atomicWriteTextFile(path, this.job.render(config, this.mode), {
      mode: 0o600,
    });

    await bootstrapJob(domain, path);
  }

  async disable(): Promise<void> {
    const path = this.plistPath;
    let installed = true;
    try {
      await Deno.stat(path);
    } catch {
      installed = false;
    }
    if (!installed && !this.job.awaitsExit) return;

    const target = `${await this.launchctlDomain()}/${this.job.label}`;
    if (this.job.awaitsExit) {
      await stopLoadedJob(target, this.stopOptions);
    } else {
      await new Deno.Command("launchctl", {
        args: ["bootout", target],
        stdout: "null",
        stderr: "null",
      }).output();
    }

    try {
      await Deno.remove(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw markErrorPaths(
          new UserError(
            `The launchd job ${this.job.label} is still installed: ${path} could not be removed: ${
              error instanceof Error ? error.message : String(error)
            }${
              this.mode === "daemon"
                ? "\n\n  Option 1: Run with sudo for the system-wide service\n  Option 2: Use --user for the per-user service"
                : ""
            }`,
          ),
          [path],
        );
      }
    }
  }

  async status(): Promise<ServiceStatus> {
    let enabled = true;
    try {
      await Deno.stat(this.plistPath);
    } catch {
      enabled = false;
    }

    const domain = await this.launchctlDomain();
    const cmd = new Deno.Command("launchctl", {
      args: ["print", `${domain}/${this.job.label}`],
      stdout: "piped",
      stderr: "null",
    });
    const result = await cmd.output();
    const output = new TextDecoder().decode(result.stdout);

    if (!enabled && !result.success) return { enabled, running: false };

    // a loaded job has no pid between a crash and its next start
    const pid = jobNumber(output, "pid");
    const lastExitCode = jobNumber(output, "last exit code");
    return {
      enabled,
      running: pid !== undefined,
      pid,
      logPath: serveLogDir(this.mode),
      ...(lastExitCode === undefined ? {} : { lastExitCode }),
      ...(enabled ? {} : { leftover: true }),
    };
  }

  async restart(): Promise<ServiceRestartOutcome> {
    const status = await this.status();
    if (!status.enabled) return "not_installed";
    // A loaded job with no pid exited on purpose; kickstart would start it.
    if (status.pid === undefined) return "not_running";

    const domain = await this.launchctlDomain();
    const cmd = new Deno.Command("launchctl", {
      args: launchdKickstartArgs(domain, this.job.label),
      stdout: "null",
      stderr: "null",
    });
    const result = await cmd.output();
    if (!result.success) {
      throw new Error(
        `launchctl kickstart ${this.job.label} failed with exit code ${result.code}`,
      );
    }
    return "restarted";
  }

  private async launchctlDomain(): Promise<string> {
    if (this.mode === "daemon") {
      return "system";
    }
    const uid = await getUid();
    return `gui/${uid}`;
  }
}
