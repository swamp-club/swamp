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

import { dirname } from "@std/path";
import type { ProcessJob } from "../process/windows_job.ts";
import { isRecordedProcess } from "./windows_process_probe.ts";
import {
  renderSupervisorPidRecord,
  type SupervisorPidRecord,
  type SupervisorSpec,
} from "./windows_supervisor_spec.ts";

export interface SupervisedChild {
  readonly pid: number;
  /** settles with the exit code once the child and its output are done */
  readonly exited: Promise<number>;
}

export interface SupervisorRequests {
  stop(reason: string): void;
  restart(): void;
}

export interface SupervisorDeps {
  readonly pid: number;
  spawn(spec: SupervisorSpec): SupervisedChild;
  attachJob(pid: number): ProcessJob | undefined;
  processStart(pid: number): string | undefined;
  /** stop and restart requests, from any session; returns the unsubscribe */
  watch(requests: SupervisorRequests): () => void;
  sendStop(pid: number): void;
  writePidRecord(record: SupervisorPidRecord): Promise<void>;
  removePidRecord(): Promise<void>;
  /** resolves early when the signal aborts */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  log(message: string): void;
}

/** runs the daemon's command until a stop request, restarting it as its policy says; returns the exit code */
export async function superviseDaemon(
  spec: SupervisorSpec,
  deps: SupervisorDeps,
): Promise<number> {
  const stopped = new AbortController();
  let current: SupervisedChild | undefined;
  let restartRequested = false;
  let wake = new AbortController();
  const unwatch = deps.watch({
    stop(reason) {
      if (stopped.signal.aborted) return;
      deps.log(`${reason}; stopping the daemon`);
      stopped.abort();
      if (current !== undefined) deps.sendStop(current.pid);
    },
    restart() {
      if (stopped.signal.aborted) return;
      deps.log("Restart requested");
      restartRequested = true;
      if (current !== undefined) deps.sendStop(current.pid);
      else wake.abort();
    },
  });
  const supervisorStart = deps.processStart(deps.pid);
  try {
    while (true) {
      restartRequested = false;
      const child = deps.spawn(spec);
      current = child;
      // the job kills the child, and anything it left, if this supervisor dies
      const job = deps.attachJob(child.pid);
      await deps.writePidRecord({
        supervisorPid: deps.pid,
        supervisorStart,
        childPid: child.pid,
        childStart: deps.processStart(child.pid),
      });
      deps.log(`Started ${spec.args.join(" ")} as pid ${child.pid}`);
      // a request that arrived before current was set never reached the child
      if (stopped.signal.aborted || restartRequested) deps.sendStop(child.pid);

      const code = await child.exited;
      job?.terminate();
      current = undefined;
      if (stopped.signal.aborted) {
        deps.log(`Stopped with exit code ${code}`);
        return code;
      }
      if (restartRequested) {
        deps.log(`Exited with code ${code}; restarting as requested`);
        continue;
      }
      if (spec.restart === "on-failure" && code === 0) {
        deps.log("Exited with code 0; not restarting");
        return 0;
      }
      deps.log(
        `Exited with code ${code}; restarting in ${spec.restartDelaySeconds} s`,
      );
      wake = new AbortController();
      await deps.sleep(
        spec.restartDelaySeconds * 1000,
        AbortSignal.any([stopped.signal, wake.signal]),
      );
      if (stopped.signal.aborted) {
        deps.log("Stopped while waiting to restart");
        return code;
      }
    }
  } finally {
    unwatch();
    await deps.removePidRecord();
  }
}

export const LOG_ROLL_BYTES = 10 * 1024 * 1024;
export const REQUEST_POLL_MS = 1000;

/** keeps one previous log beside the current one, so the file cannot grow across restarts without bound */
export async function rollLog(path: string): Promise<void> {
  try {
    const { size } = await Deno.stat(path);
    if (size > LOG_ROLL_BYTES) await Deno.rename(path, `${path}.1`);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function copyInto(
  stream: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  for await (const chunk of stream) await write(chunk);
}

async function takeFile(path: string): Promise<boolean> {
  try {
    await Deno.remove(path);
    return true;
  } catch {
    return false;
  }
}

export interface FileSupervisorPaths {
  readonly pidRecordPath: string;
  readonly stopRequestPath: string;
  readonly restartRequestPath: string;
  readonly log: Deno.FsFile;
}

export interface FileSupervisorPrimitives {
  attachJob(pid: number): ProcessJob | undefined;
  processStart(pid: number): string | undefined;
  /** the session-local fast path; undefined where it cannot listen */
  listenForStop(handler: () => void): (() => void) | undefined;
  sendStop(pid: number): void;
  readonly parentPid: number;
}

/**
 * Request files reach the supervisor from any session, where the session-local
 * stop event does not; the parent is the task's conhost, and schtasks /End
 * ends only that, so its exit is taken as a stop.
 */
export async function fileSupervisorDeps(
  paths: FileSupervisorPaths,
  primitives: FileSupervisorPrimitives,
): Promise<SupervisorDeps & { flush(): Promise<void> }> {
  // requests left by an earlier run are not meant for this one
  await takeFile(paths.stopRequestPath);
  await takeFile(paths.restartRequestPath);
  const parentStart = primitives.processStart(primitives.parentPid);

  const encoder = new TextEncoder();
  // both output streams and the supervisor's own lines share one append
  // handle; the chain is awaited through flush before the process exits
  let writes = Promise.resolve();
  const write = (chunk: Uint8Array): Promise<void> => {
    writes = writes.then(async () => {
      let offset = 0;
      while (offset < chunk.length) {
        offset += await paths.log.write(chunk.subarray(offset));
      }
    }).catch(() => {});
    return writes;
  };
  return {
    flush: () => writes,
    pid: Deno.pid,
    attachJob: primitives.attachJob,
    processStart: primitives.processStart,
    sendStop: primitives.sendStop,
    watch(requests) {
      const unlisten = primitives.listenForStop(() =>
        requests.stop("Stop requested")
      );
      let watching = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = async () => {
        if (await takeFile(paths.stopRequestPath)) {
          requests.stop("Stop requested");
        }
        if (await takeFile(paths.restartRequestPath)) requests.restart();
        if (
          parentStart !== undefined &&
          !isRecordedProcess(
            primitives.processStart,
            primitives.parentPid,
            parentStart,
          )
        ) {
          requests.stop("The task's console ended");
        }
      };
      const schedule = () => {
        if (!watching) return;
        timer = setTimeout(() => {
          tick().catch(() => {}).finally(schedule);
        }, REQUEST_POLL_MS);
      };
      schedule();
      return () => {
        watching = false;
        if (timer !== undefined) clearTimeout(timer);
        unlisten?.();
      };
    },
    spawn(spec) {
      const child = new Deno.Command(spec.binaryPath, {
        args: spec.args,
        env: spec.env,
        cwd: spec.workingDirectory,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const output = Promise.all([
        copyInto(child.stdout, write),
        copyInto(child.stderr, write),
      ]).catch(() => {});
      return {
        pid: child.pid,
        exited: Promise.all([child.status, output]).then(([status]) =>
          status.code
        ),
      };
    },
    async writePidRecord(record) {
      await Deno.mkdir(dirname(paths.pidRecordPath), { recursive: true });
      await Deno.writeTextFile(
        paths.pidRecordPath,
        renderSupervisorPidRecord(record),
      );
    },
    async removePidRecord() {
      await Deno.remove(paths.pidRecordPath).catch(() => {});
    },
    sleep(ms, signal) {
      return new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    },
    log(message) {
      write(
        encoder.encode(`${new Date().toISOString()} [supervisor] ${message}\n`),
      ).catch(() => {});
    },
  };
}
