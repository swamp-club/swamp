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
import { RunKey } from "./windows_run_key.ts";
import { type CommandResult, Schtasks } from "./schtasks.ts";
import type { WindowsTaskDaemonDeps } from "./windows_task_daemon.ts";
import { renderSupervisorPidRecord } from "./windows_supervisor_spec.ts";

export const TEST_SID = "S-1-5-21-1-2-3-1000";

export type SupervisorBehavior = "honors-stop" | "ignores-stop" | "unkillable";

/**
 * Task Scheduler, the Run key and the processes a started task leaves, all in
 * memory; starting a task writes the pid record a real supervisor would.
 */
export class FakeWindows {
  readonly calls: string[][] = [];
  readonly tasks = new Set<string>();
  readonly runKey = new Map<string, string>();
  readonly processes = new Map<number, string>();
  supervisor: SupervisorBehavior = "honors-stop";
  /** a started supervisor that cannot spawn its child records itself alone */
  childStarts = true;
  /** commands that answer as refused, such as "/Create" or "add" */
  readonly refuse = new Set<string>();
  sidLookups = 0;
  clock = 0;
  private nextPid = 500;

  constructor(readonly baseDir: string) {}

  deps(): WindowsTaskDaemonDeps {
    const run = (command: string, args: readonly string[]) =>
      Promise.resolve(this.answer(command, args));
    return {
      baseDir: () => this.baseDir,
      userSid: () => {
        this.sidLookups++;
        return Promise.resolve(TEST_SID);
      },
      schtasks: new Schtasks(run),
      runKey: new RunKey(run),
      processStart: (pid) => this.processes.get(pid),
      requestStop: (pid) => {
        if (!this.processes.has(pid)) return false;
        if (this.supervisor === "honors-stop") this.exitDaemon();
        return true;
      },
      kill: (pid) => {
        if (this.supervisor === "unkillable") throw new Error("access denied");
        if (this.processes.has(pid)) this.exitDaemon();
      },
      sleep: (ms) => {
        this.clock += ms;
        return Promise.resolve();
      },
      now: () => this.clock,
    };
  }

  daemonDir(name: string): string {
    return join(this.baseDir, name);
  }

  /** the supervisor and child a started task would run */
  supervisorPid?: number;
  childPid?: number;
  private pidRecordPath?: string;

  private exitDaemon(): void {
    if (this.supervisorPid !== undefined) {
      this.processes.delete(this.supervisorPid);
    }
    if (this.childPid !== undefined) this.processes.delete(this.childPid);
    if (this.pidRecordPath !== undefined) {
      try {
        Deno.removeSync(this.pidRecordPath);
      } catch { /* already gone */ }
    }
  }

  private answer(command: string, args: readonly string[]): CommandResult {
    this.calls.push([command, ...args]);
    const ok = { success: true, stdout: "", stderr: "" };
    const missing = { success: false, stdout: "", stderr: "not found" };
    if (this.refuse.has(args[0])) {
      return { success: false, stdout: "", stderr: "ERROR: Access is denied." };
    }
    if (command === "reg") {
      const name = args[args.indexOf("/v") + 1];
      if (args[0] === "query") return this.runKey.has(name) ? ok : missing;
      if (args[0] === "add") {
        this.runKey.set(name, args[args.indexOf("/d") + 1]);
        return ok;
      }
      if (args[0] === "delete") {
        return this.runKey.delete(name) ? ok : missing;
      }
    }
    const name = args[args.indexOf("/TN") + 1];
    switch (args[0]) {
      case "/Query":
        return this.tasks.has(name) ? ok : missing;
      case "/Create":
        this.tasks.add(name);
        return ok;
      case "/Delete":
        return this.tasks.delete(name) ? ok : missing;
      case "/End":
        // ends the task's conhost alone: a supervisor that ignores stops lives on
        if (this.supervisor === "honors-stop") this.exitDaemon();
        return ok;
      case "/Run": {
        const daemon = name.replace(/^swamp-/, "").replace(`-${TEST_SID}`, "");
        this.supervisorPid = this.nextPid++;
        this.childPid = this.childStarts ? this.nextPid++ : undefined;
        this.processes.set(this.supervisorPid, `start-${this.supervisorPid}`);
        if (this.childPid !== undefined) {
          this.processes.set(this.childPid, `start-${this.childPid}`);
        }
        this.pidRecordPath = join(this.daemonDir(daemon), "pid.json");
        Deno.writeTextFileSync(
          this.pidRecordPath,
          renderSupervisorPidRecord({
            supervisorPid: this.supervisorPid,
            supervisorStart: `start-${this.supervisorPid}`,
            ...(this.childPid === undefined ? {} : {
              childPid: this.childPid,
              childStart: `start-${this.childPid}`,
            }),
          }),
        );
        return ok;
      }
    }
    return { success: false, stdout: "", stderr: `unexpected ${args[0]}` };
  }
}

export async function makeTempDaemonDir(): Promise<
  { readonly path: string } & AsyncDisposable
> {
  const path = await Deno.makeTempDir({ prefix: "swamp-windows-daemon-" });
  return {
    path,
    [Symbol.asyncDispose]: () =>
      Deno.remove(path, { recursive: true }).catch(() => {}),
  };
}
