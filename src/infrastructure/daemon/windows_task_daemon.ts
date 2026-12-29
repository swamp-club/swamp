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

import {
  WINDOWS_FALLBACK_STOP_TIMEOUT_SECONDS,
  WINDOWS_STOP_MARGIN_SECONDS,
} from "./windows_stop_timeouts.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { requestStop } from "../process/windows_stop_request.ts";
import { atomicWriteTextFile } from "../persistence/atomic_write.ts";
import {
  isRecordedProcess,
  type ProcessStartProbe,
  windowsProcessStart,
} from "./windows_process_probe.ts";
import { currentUserSid, Schtasks } from "./schtasks.ts";
import {
  type DaemonFiles,
  daemonFiles,
  parseSupervisorPidRecord,
  parseSupervisorSpec,
  renderSupervisorSpec,
  type SupervisorPidRecord,
  type SupervisorSpec,
  windowsDaemonBaseDir,
} from "./windows_supervisor_spec.ts";
import { encodeUtf16le, renderOnDemandTaskXml } from "./windows_task_xml.ts";
import { RunKey, runTaskAtSignIn } from "./windows_run_key.ts";

export const DAEMON_SUPERVISOR_COMMAND = "daemon-supervisor";
export const RESTART_DELAY_SECONDS = 10;
const STOP_POLL_MS = 250;

export interface DaemonLaunch {
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
  readonly restart: SupervisorSpec["restart"];
  readonly stopTimeoutSeconds: number;
}

export interface WindowsTaskDaemonDeps {
  readonly baseDir: () => string;
  readonly userSid: () => Promise<string>;
  readonly schtasks: Schtasks;
  readonly runKey: RunKey;
  readonly processStart: ProcessStartProbe;
  readonly requestStop: (pid: number) => boolean;
  readonly kill: (pid: number) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export function defaultWindowsTaskDaemonDeps(): WindowsTaskDaemonDeps {
  return {
    baseDir: () => windowsDaemonBaseDir(),
    userSid: () => currentUserSid(),
    schtasks: new Schtasks(),
    runKey: new RunKey(),
    processStart: (pid) => windowsProcessStart(pid),
    requestStop: (pid) => requestStop(pid),
    kill: (pid) => Deno.kill(pid, "SIGKILL"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

export interface DaemonState {
  /** the spec is on disk: enable ran and disable has not */
  readonly installed: boolean;
  /** the scheduled task or the sign-in entry is still registered */
  readonly registered: boolean;
  readonly running: boolean;
  readonly childPid?: number;
  readonly logPath: string;
}

/** one daemon: a task the user's Run key starts at sign-in, running the swamp supervisor */
export class WindowsTaskDaemon {
  constructor(
    readonly name: string,
    private readonly description: string,
    private readonly deps: WindowsTaskDaemonDeps,
  ) {}

  private sid: Promise<string> | undefined;

  private userSid(): Promise<string> {
    this.sid ??= this.deps.userSid().catch((error) => {
      this.sid = undefined;
      throw error;
    });
    return this.sid;
  }

  private get files(): DaemonFiles {
    return daemonFiles(this.deps.baseDir(), this.name);
  }

  private async taskName(): Promise<string> {
    return `swamp-${this.name}-${await this.userSid()}`;
  }

  /** the Run key belongs to this user alone, so its entry needs no SID */
  private get runKeyEntry(): string {
    return `swamp-${this.name}`;
  }

  async install(launch: DaemonLaunch): Promise<void> {
    await this.uninstall();
    const files = this.files;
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
    const xml = renderOnDemandTaskXml({
      description: this.description,
      userSid: await this.userSid(),
      // headless conhost gives the supervisor and its child a console no one sees
      command: "conhost.exe",
      arguments: [
        "--headless",
        launch.binaryPath,
        DAEMON_SUPERVISOR_COMMAND,
        files.spec,
      ],
      workingDirectory: files.dir,
    });
    // Task Scheduler expands %NAME% in a task's command, arguments and folder
    for (const path of [launch.binaryPath, files.spec]) {
      if (path.includes("%")) {
        throw markErrorPaths(
          new UserError(
            `Windows would read the % in ${path} as an environment variable when it starts the daemon. Install swamp, or set LOCALAPPDATA, to a path without %, then run enable again.`,
          ),
          [path],
        );
      }
    }
    const task = await this.taskName();
    try {
      await Deno.mkdir(files.dir, { recursive: true });
      await atomicWriteTextFile(files.spec, renderSupervisorSpec(spec));
      await Deno.writeFile(files.taskXml, encodeUtf16le(xml));
      await this.deps.schtasks.create(task, files.taskXml);
      await Deno.remove(files.taskXml).catch(() => {});
      await this.deps.runKey.set(this.runKeyEntry, runTaskAtSignIn(task));
      await this.deps.schtasks.start(task);
    } catch (error) {
      // a half-made daemon would read as enabled and keep forwarded secrets on disk
      await this.rollBack(task);
      if (error instanceof Deno.errors.PermissionDenied) {
        throw markErrorPaths(
          new UserError(
            `Permission denied writing to ${files.dir}. Enable undid its changes; make the folder writable for your user and run enable again.`,
          ),
          [files.dir],
        );
      }
      if (error instanceof UserError) {
        throw new UserError(
          `${error.message} Enable undid its changes, so no task or sign-in entry is left; fix this and run enable again.`,
        );
      }
      throw error;
    }
  }

  private async rollBack(task: string): Promise<void> {
    const files = this.files;
    await this.deps.runKey.delete(this.runKeyEntry).catch(() => {});
    if (await this.deps.schtasks.exists(task).catch(() => false)) {
      await this.deps.schtasks.delete(task).catch(() => {});
    }
    for (const path of [files.spec, files.taskXml]) {
      await Deno.remove(path).catch(() => {});
    }
  }

  async uninstall(): Promise<void> {
    const files = this.files;
    const task = await this.taskName();
    const record = await this.livePidRecord();
    if (record !== undefined) {
      // a spec someone broke must not keep disable from stopping the daemon
      const spec = await this.readSpec().catch(() => undefined);
      const timeout = spec?.stopTimeoutSeconds ??
        WINDOWS_FALLBACK_STOP_TIMEOUT_SECONDS;
      await this.stopSupervisor(record, task, timeout);
    }
    await this.deps.runKey.delete(this.runKeyEntry);
    if (await this.deps.schtasks.exists(task)) {
      await this.deps.schtasks.delete(task);
    }
    for (
      const path of [
        files.spec,
        files.taskXml,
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
              `The daemon is stopped and its task removed, but ${path} could not be removed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
            [path],
          );
        }
      }
    }
  }

  // killing the supervisor is enough: its Job Object takes the child with it
  private async stopSupervisor(
    record: SupervisorPidRecord,
    task: string,
    stopTimeoutSeconds: number,
  ): Promise<void> {
    await Deno.writeTextFile(this.files.stopRequest, "");
    this.deps.requestStop(record.supervisorPid);
    if (
      await this.waitForExit(
        record,
        stopTimeoutSeconds + WINDOWS_STOP_MARGIN_SECONDS,
      )
    ) {
      return;
    }
    await this.deps.schtasks.end(task);
    try {
      this.deps.kill(record.supervisorPid);
    } catch { /* gone between the check and the kill */ }
    if (await this.waitForExit(record, WINDOWS_STOP_MARGIN_SECONDS)) return;
    throw new UserError(
      `The ${this.name} daemon's supervisor (pid ${record.supervisorPid}) did not stop within ${
        stopTimeoutSeconds + 2 * WINDOWS_STOP_MARGIN_SECONDS
      } s and could not be ended, so it is still running and its task ${task} is still registered. End pid ${record.supervisorPid} in Task Manager, then run disable again.`,
    );
  }

  private async waitForExit(
    record: SupervisorPidRecord,
    seconds: number,
  ): Promise<boolean> {
    const deadline = this.deps.now() + seconds * 1000;
    while (this.deps.now() < deadline) {
      if (!this.isSupervisorAlive(record)) return true;
      await this.deps.sleep(STOP_POLL_MS);
    }
    return !this.isSupervisorAlive(record);
  }

  private isSupervisorAlive(record: SupervisorPidRecord): boolean {
    return isRecordedProcess(
      this.deps.processStart,
      record.supervisorPid,
      record.supervisorStart,
    );
  }

  private async livePidRecord(): Promise<SupervisorPidRecord | undefined> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.files.pidRecord);
    } catch {
      return undefined;
    }
    const record = parseSupervisorPidRecord(text);
    if (record === undefined || !this.isSupervisorAlive(record)) {
      return undefined;
    }
    return record;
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

  async state(): Promise<DaemonState> {
    const files = this.files;
    const installed = await exists(files.spec);
    const registered = await this.deps.schtasks.exists(await this.taskName()) ||
      await this.deps.runKey.exists(this.runKeyEntry);
    const record = await this.livePidRecord();
    const childAlive = record?.childPid !== undefined &&
      isRecordedProcess(
        this.deps.processStart,
        record.childPid,
        record.childStart,
      );
    return {
      installed,
      registered,
      running: record !== undefined,
      ...(childAlive ? { childPid: record.childPid } : {}),
      logPath: files.log,
    };
  }

  /** the supervisor stops the child alone and starts it again from the binary now on disk */
  async restartChild(): Promise<"restarted" | "not_running" | "not_installed"> {
    if (!(await exists(this.files.spec))) return "not_installed";
    if ((await this.livePidRecord()) === undefined) return "not_running";
    await Deno.writeTextFile(this.files.restartRequest, "");
    return "restarted";
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
