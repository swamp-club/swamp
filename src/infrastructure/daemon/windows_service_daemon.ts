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

import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import { atomicWriteTextFile } from "../persistence/atomic_write.ts";
import {
  type BinaryTrust,
  checkBinaryTrust,
  describeBinaryTrustFailure,
} from "./windows_binary_trust.ts";
import {
  type ServiceControlManager,
  Win32ServiceControlManager,
} from "./windows_scm.ts";
import {
  renderServiceImagePath,
  ScmError,
  SERVICE_CONTROL_RESTART_CHILD,
  ServiceControl,
  ServiceState,
} from "./windows_scm_structs.ts";
import {
  defaultServiceFolderDeps,
  LOCKED_FOLDER_SDDL,
  ServiceFolders,
  windowsSystemDaemonBaseDir,
  windowsSystemDaemonRoot,
} from "./windows_service_files.ts";
import {
  createDirectoryWithSddl,
  isElevated,
  isReparsePoint,
  readOwnerAndDaclSddl,
} from "./windows_security.ts";
import {
  WINDOWS_FALLBACK_STOP_TIMEOUT_SECONDS,
  WINDOWS_STOP_MARGIN_SECONDS,
} from "./windows_stop_timeouts.ts";
import {
  type DaemonFiles,
  daemonFiles,
  parseSupervisorPidRecord,
  parseSupervisorSpec,
  renderSupervisorSpec,
  type SupervisorSpec,
} from "./windows_supervisor_spec.ts";
import {
  DAEMON_SUPERVISOR_COMMAND,
  type DaemonLaunch,
  RESTART_DELAY_SECONDS,
} from "./windows_task_daemon.ts";
import {
  isRecordedProcess,
  type ProcessStartProbe,
  windowsProcessStart,
} from "./windows_process_probe.ts";

const STOP_POLL_MS = 250;
const RESTART_ATTEMPTS = 3;
const FAILURE_RESET_SECONDS = 24 * 60 * 60;

export function windowsServiceName(daemon: string): string {
  return `swamp-${daemon}`;
}

export interface WindowsServiceDaemonDeps {
  readonly scm: ServiceControlManager;
  readonly isElevated: () => boolean;
  readonly binaryTrust: (binaryPath: string) => BinaryTrust;
  /** the binary with every link on its path resolved */
  readonly realPath: (path: string) => Promise<string>;
  /** C:\ProgramData\swamp\daemons */
  readonly baseDir: () => string;
  readonly folders: () => Pick<
    ServiceFolders,
    "recreate" | "assertRecreatable" | "assertSafe" | "keep"
  >;
  readonly processStart: ProcessStartProbe;
  readonly kill: (pid: number) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export function defaultWindowsServiceDaemonDeps(): WindowsServiceDaemonDeps {
  return {
    scm: new Win32ServiceControlManager(),
    isElevated: () => isElevated(),
    binaryTrust: (binaryPath) =>
      checkBinaryTrust(binaryPath, readOwnerAndDaclSddl, isReparsePoint),
    realPath: async (path) => stripVerbatimPrefix(await Deno.realPath(path)),
    baseDir: () => windowsSystemDaemonBaseDir(windowsSystemDaemonRoot()),
    folders: () =>
      new ServiceFolders(
        windowsSystemDaemonRoot(),
        defaultServiceFolderDeps({
          readSddl: readOwnerAndDaclSddl,
          isReparsePoint,
          mkdir: (path) => {
            createDirectoryWithSddl(path, LOCKED_FOLDER_SDDL);
            return Promise.resolve();
          },
        }),
      ),
    processStart: (pid) => windowsProcessStart(pid),
    kill: (pid) => Deno.kill(pid, "SIGKILL"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

/** Deno may return \\?\C:\...; the service's command line keeps the plain form */
export function stripVerbatimPrefix(path: string): string {
  if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
  return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

export interface ServiceDaemonState {
  /** the spec is on disk, or, where it cannot be read, the service is registered */
  readonly installed: boolean;
  readonly registered: boolean;
  readonly running: boolean;
  /** the serve, host or worker process when the pid record is readable, else the supervisor's */
  readonly pid?: number;
  readonly logPath: string;
}

function elevationError(action: string): UserError {
  return new UserError(
    `${action} a system-wide Windows service needs an elevated shell. Run it from a terminal started with "Run as administrator", or pass --user for a per-user sign-in task.`,
  );
}

/** one system-wide daemon: a Windows service running the swamp supervisor as LocalSystem */
export class WindowsServiceDaemon {
  readonly serviceName: string;

  constructor(
    readonly name: string,
    private readonly displayName: string,
    private readonly deps: WindowsServiceDaemonDeps,
  ) {
    this.serviceName = windowsServiceName(name);
  }

  private get files(): DaemonFiles {
    return daemonFiles(this.deps.baseDir(), this.name);
  }

  requireElevatedToEnable(): void {
    if (!this.deps.isElevated()) throw elevationError("Enabling");
  }

  /** a folder under ProgramData the daemon keeps across reinstalls, such as a worker's cache */
  async prepareKeptFolder(path: string): Promise<void> {
    this.requireElevatedToEnable();
    await this.deps.folders().keep(path);
  }

  async install(requested: DaemonLaunch): Promise<void> {
    if (!this.deps.isElevated()) throw elevationError("Enabling");
    // a link on the way to the binary could be retargeted by whoever owns it, so the service names the real path
    const launch: DaemonLaunch = {
      ...requested,
      binaryPath: await this.deps.realPath(requested.binaryPath),
    };
    const trust = this.deps.binaryTrust(launch.binaryPath);
    if (!trust.trusted) {
      throw markErrorPaths(
        new UserError(
          `A system-wide service would run ${launch.binaryPath} as LocalSystem, but ${
            describeBinaryTrustFailure(trust)
          }, so a non-administrator could replace what the service runs. Install swamp where only administrators can write (the default for an elevated install.ps1 is C:\\Program Files\\swamp), or pass --user for a per-user sign-in task.`,
        ),
        [trust.path],
      );
    }
    const files = this.files;
    const imagePath = renderServiceImagePath(launch.binaryPath, [
      DAEMON_SUPERVISOR_COMMAND,
      "--service",
      this.name,
      files.spec,
    ]);
    await this.deps.folders().assertRecreatable(files.dir);
    const replaced = this.query() !== undefined;
    await this.uninstall();
    const spec: SupervisorSpec = {
      version: 1,
      binaryPath: launch.binaryPath,
      args: [...launch.args],
      env: { ...launch.env },
      workingDirectory: launch.workingDirectory,
      restart: launch.restart,
      restartDelaySeconds: RESTART_DELAY_SECONDS,
      stopTimeoutSeconds: launch.stopTimeoutSeconds,
    };
    try {
      await this.deps.folders().recreate(files.dir);
    } catch (error) {
      if (!replaced) throw error;
      throw markErrorPaths(
        new UserError(
          `${
            error instanceof Error ? error.message : String(error)
          } The earlier service was already removed.`,
        ),
        errorPaths(error),
      );
    }
    try {
      await atomicWriteTextFile(files.spec, renderSupervisorSpec(spec));
      this.deps.scm.create({
        name: this.serviceName,
        displayName: this.displayName,
        description: `${this.displayName}, run by the swamp supervisor`,
        imagePath,
        restartDelayMs: RESTART_DELAY_SECONDS * 1000,
        restartAttempts: RESTART_ATTEMPTS,
        failureResetSeconds: FAILURE_RESET_SECONDS,
        preshutdownTimeoutMs: stopAllowanceMs(launch.stopTimeoutSeconds),
      });
      this.deps.scm.start(this.serviceName);
    } catch (error) {
      // a half-made service would read as enabled and keep forwarded secrets on disk
      await this.rollBack();
      throw this.explain(
        error,
        replaced
          ? "Enable removed the earlier service and undid its own changes; fix this and run enable again."
          : "Enable undid its changes; fix this and run enable again.",
      );
    }
  }

  private async rollBack(): Promise<void> {
    try {
      if (this.deps.scm.query(this.serviceName) !== undefined) {
        this.deps.scm.remove(this.serviceName);
      }
    } catch { /* the original failure is the one worth reporting */ }
    await Deno.remove(this.files.spec).catch(() => {});
  }

  private explain(error: unknown, suffix: string): Error {
    if (!(error instanceof ScmError)) return error as Error;
    switch (error.failure) {
      case "access_denied":
        return elevationError("Changing");
      case "marked_for_delete":
        return new UserError(
          `Windows is still deleting the ${this.serviceName} service, which an open Services console or Event Viewer keeps from finishing. Close them, then run the command again.`,
        );
      default:
        return new UserError(
          `${error.message} for ${this.serviceName}. ${suffix}`,
        );
    }
  }

  async uninstall(): Promise<void> {
    let status = this.query();
    if (!this.deps.isElevated()) {
      // files left in the locked folder are only for an elevated disable to remove
      if (status === undefined) return;
      throw elevationError("Disabling");
    }
    if (status !== undefined && status.state !== ServiceState.stopped) {
      // a spec someone broke must not keep disable from stopping the service
      const spec = await this.readSpec().catch(() => undefined);
      const timeout = spec?.stopTimeoutSeconds ??
        WINDOWS_FALLBACK_STOP_TIMEOUT_SECONDS;
      status = await this.stop(status.processId, timeout);
    }
    if (status !== undefined) {
      try {
        this.deps.scm.remove(this.serviceName);
      } catch (error) {
        if (
          !(error instanceof ScmError &&
            (error.failure === "marked_for_delete" ||
              error.failure === "does_not_exist"))
        ) {
          throw this.explain(error, "");
        }
      }
    }
    const files = this.files;
    await this.deps.folders().assertSafe(files.dir);
    for (
      const path of [
        files.spec,
        files.pidRecord,
        files.stopRequest,
        files.restartRequest,
      ]
    ) {
      try {
        await Deno.remove(path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw markErrorPaths(
            new UserError(
              `The service is stopped and removed, but ${path} could not be removed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
            [path],
          );
        }
      }
    }
  }

  private query() {
    try {
      return this.deps.scm.query(this.serviceName);
    } catch (error) {
      throw this.explain(error, "");
    }
  }

  private async stop(
    processId: number,
    stopTimeoutSeconds: number,
  ) {
    try {
      this.deps.scm.control(this.serviceName, ServiceControl.stop);
    } catch (error) {
      const settling = error instanceof ScmError &&
        (error.failure === "not_active" ||
          error.failure === "cannot_accept_control");
      if (!settling) throw this.explain(error, "");
    }
    const stopped = await this.waitForStopped(
      stopTimeoutSeconds + WINDOWS_STOP_MARGIN_SECONDS,
    );
    if (stopped !== null) return stopped;
    if (processId !== 0) {
      try {
        this.deps.kill(processId);
      } catch { /* gone between the check and the kill */ }
    }
    const killed = await this.waitForStopped(WINDOWS_STOP_MARGIN_SECONDS);
    if (killed !== null) return killed;
    throw new UserError(
      `The ${this.serviceName} service (pid ${processId}) did not stop within ${
        stopTimeoutSeconds + 2 * WINDOWS_STOP_MARGIN_SECONDS
      } s and could not be ended, so it is still registered. End pid ${processId} in Task Manager, then run disable again.`,
    );
  }

  /** the final status once stopped or gone, null when it is still running at the deadline */
  private async waitForStopped(seconds: number) {
    const deadline = this.deps.now() + seconds * 1000;
    while (true) {
      const status = this.query();
      if (status === undefined || status.state === ServiceState.stopped) {
        return status;
      }
      if (this.deps.now() >= deadline) return null;
      await this.deps.sleep(STOP_POLL_MS);
    }
  }

  async readSpec(): Promise<SupervisorSpec | undefined> {
    const path = this.files.spec;
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
    return parseSupervisorSpec(text, path);
  }

  async state(): Promise<ServiceDaemonState> {
    const files = this.files;
    const status = this.query();
    const registered = status !== undefined;
    const running = registered && status.state !== ServiceState.stopped;
    const installed = await readable(files.spec) ?? registered;
    const childPid = running ? await this.liveChildPid() : undefined;
    const supervisorPid = running && status.processId !== 0
      ? status.processId
      : undefined;
    const pid = childPid ?? supervisorPid;
    return {
      installed,
      registered,
      running,
      ...(pid === undefined ? {} : { pid }),
      logPath: files.log,
    };
  }

  private async liveChildPid(): Promise<number | undefined> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.files.pidRecord);
    } catch {
      return undefined;
    }
    const record = parseSupervisorPidRecord(text);
    if (record?.childPid === undefined) return undefined;
    return isRecordedProcess(
        this.deps.processStart,
        record.childPid,
        record.childStart,
      )
      ? record.childPid
      : undefined;
  }

  /** the supervisor restarts the child from the binary now on disk; the supervisor itself moves at the next service start */
  restartChild(): Promise<"restarted" | "not_running" | "not_installed"> {
    try {
      const status = this.query();
      if (status === undefined) return Promise.resolve("not_installed");
      if (status.state !== ServiceState.running) {
        return Promise.resolve("not_running");
      }
      this.deps.scm.control(this.serviceName, SERVICE_CONTROL_RESTART_CHILD);
    } catch (error) {
      return Promise.reject(this.explain(error, ""));
    }
    return Promise.resolve("restarted");
  }
}

/** the stop timeout plus the margin disable allows, as the SCM's preshutdown and stop wait */
export function stopAllowanceMs(stopTimeoutSeconds: number): number {
  return (stopTimeoutSeconds + WINDOWS_STOP_MARGIN_SECONDS) * 1000;
}

/** true or false when the file can be checked, undefined when a non-elevated caller cannot see into the locked folder */
async function readable(path: string): Promise<boolean | undefined> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    if (error instanceof Deno.errors.PermissionDenied) return undefined;
    throw error;
  }
}
