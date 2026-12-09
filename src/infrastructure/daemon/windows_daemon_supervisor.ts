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
  parseSupervisorPidRecord,
  renderSupervisorPidRecord,
  type SupervisorPidRecord,
  type SupervisorSpec,
} from "./windows_supervisor_spec.ts";

export interface SupervisedChild {
  readonly pid: number;
  /** settles with the exit code as soon as the child itself exits */
  readonly status: Promise<number>;
  /** settles once its output is copied; a descendant holding the pipes delays it */
  readonly output: Promise<void>;
}

export interface SupervisorRequests {
  stop(reason: string): void;
  restart(): void;
}

export interface SupervisorDeps {
  readonly pid: number;
  /** throws when the binary or working directory cannot be used */
  spawn(spec: SupervisorSpec): SupervisedChild;
  attachJob(pid: number): ProcessJob | undefined;
  processStart(pid: number): string | undefined;
  /** stop and restart requests, from any session; returns the unsubscribe */
  watch(requests: SupervisorRequests): () => void;
  /** asks the child to drain; false until it is listening */
  requestStop(pid: number): boolean;
  kill(pid: number): void;
  writePidRecord(record: SupervisorPidRecord): Promise<void>;
  removePidRecord(): Promise<void>;
  /** resolves early when the signal aborts */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  log(message: string): void;
}

export const STOP_REQUEST_RETRY_MS = 250;
export const STOP_REQUEST_ATTEMPTS = 40;
export const OUTPUT_DRAIN_MS = 5000;

interface RunningChild {
  readonly child: SupervisedChild;
  readonly exited: AbortController;
  stopping?: Promise<void>;
}

/** runs the daemon's command until a stop request, restarting it as its policy says; returns the exit code */
export async function superviseDaemon(
  spec: SupervisorSpec,
  deps: SupervisorDeps,
): Promise<number> {
  const stopped = new AbortController();
  let current: RunningChild | undefined;
  let restartRequested = false;
  let wake = new AbortController();

  // a child still starting has no stop listener yet, so it is asked again
  // before it is killed; the stop timeout runs from the first ask, so it
  // ends inside the margin disable allows
  const deliverStop = async (running: RunningChild): Promise<void> => {
    const { pid } = running.child;
    const timeoutMs = spec.stopTimeoutSeconds * 1000;
    for (let attempt = 0; attempt < STOP_REQUEST_ATTEMPTS; attempt++) {
      if (running.exited.signal.aborted) return;
      if (deps.requestStop(pid)) {
        const waited = attempt * STOP_REQUEST_RETRY_MS;
        await deps.sleep(
          Math.max(0, timeoutMs - waited),
          running.exited.signal,
        );
        if (running.exited.signal.aborted) return;
        deps.log(
          `Pid ${pid} was still stopping after ${spec.stopTimeoutSeconds} s; ending it`,
        );
        deps.kill(pid);
        return;
      }
      await deps.sleep(STOP_REQUEST_RETRY_MS, running.exited.signal);
    }
    if (running.exited.signal.aborted) return;
    deps.log(`Pid ${pid} did not take the stop request; ending it`);
    deps.kill(pid);
  };
  const stopChild = (running: RunningChild | undefined) => {
    if (running === undefined || running.stopping !== undefined) return;
    running.stopping = deliverStop(running);
  };

  const unwatch = deps.watch({
    stop(reason) {
      if (stopped.signal.aborted) return;
      deps.log(`${reason}; stopping the daemon`);
      stopped.abort();
      stopChild(current);
      wake.abort();
    },
    restart() {
      if (stopped.signal.aborted) return;
      deps.log("Restart requested");
      restartRequested = true;
      if (current !== undefined) stopChild(current);
      else wake.abort();
    },
  });
  const restartDelay = async (): Promise<void> => {
    wake = new AbortController();
    await deps.sleep(
      spec.restartDelaySeconds * 1000,
      AbortSignal.any([stopped.signal, wake.signal]),
    );
  };
  const supervisorStart = deps.processStart(deps.pid);
  // the subcommand alone: the arguments after it can carry webhook secrets
  const command = commandWords(spec.args);
  try {
    // recorded before any spawn, so disable finds a supervisor that cannot start its child
    await deps.writePidRecord({ supervisorPid: deps.pid, supervisorStart });
    while (true) {
      if (stopped.signal.aborted) {
        deps.log("Stopped before the daemon started");
        return 0;
      }
      restartRequested = false;
      let child: SupervisedChild;
      try {
        child = deps.spawn(spec);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        deps.log(
          `Could not start ${spec.binaryPath}: ${reason}; retrying in ${spec.restartDelaySeconds} s`,
        );
        await restartDelay();
        if (stopped.signal.aborted) {
          deps.log("Stopped while waiting to retry");
          return 0;
        }
        continue;
      }
      const running: RunningChild = { child, exited: new AbortController() };
      current = running;
      // the job kills the child, and anything it left, if this supervisor dies
      const job = deps.attachJob(child.pid);
      await deps.writePidRecord({
        supervisorPid: deps.pid,
        supervisorStart,
        childPid: child.pid,
        childStart: deps.processStart(child.pid),
      });
      deps.log(`Started ${command} as pid ${child.pid}`);
      if (stopped.signal.aborted || restartRequested) stopChild(running);

      const code = await child.status;
      running.exited.abort();
      // closing the job ends descendants that would hold the output pipes open
      job?.terminate();
      await running.stopping;
      await drainOutput(child, deps);
      current = undefined;
      // a requested stop exits 0, so Task Scheduler never restarts the task
      if (stopped.signal.aborted) {
        deps.log(`Stopped with exit code ${code}`);
        return 0;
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
      await restartDelay();
      if (stopped.signal.aborted) {
        deps.log("Stopped while waiting to restart");
        return 0;
      }
    }
  } finally {
    unwatch();
    await deps.removePidRecord();
  }
}

function commandWords(args: readonly string[]): string {
  const words: string[] = [];
  for (const arg of args.slice(0, 2)) {
    if (!/^[a-z]+$/.test(arg)) break;
    words.push(arg);
  }
  return words.join(" ");
}

async function drainOutput(
  child: SupervisedChild,
  deps: SupervisorDeps,
): Promise<void> {
  const waited = new AbortController();
  const copied = await Promise.race([
    child.output.then(() => true),
    deps.sleep(OUTPUT_DRAIN_MS, waited.signal).then(() => false),
  ]);
  waited.abort();
  if (!copied) {
    deps.log(`Output of pid ${child.pid} is still open; not waiting for it`);
  }
}

export const LOG_ROLL_BYTES = 10 * 1024 * 1024;
export const REQUEST_POLL_MS = 1000;

/** keeps one previous log beside the current one, so the file cannot grow without bound */
export async function rollLog(path: string): Promise<void> {
  try {
    const { size } = await Deno.stat(path);
    if (size > LOG_ROLL_BYTES) await Deno.rename(path, `${path}.1`);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

interface OpenLog {
  readonly file: Deno.FsFile;
  readonly size: number;
}

async function openLog(path: string): Promise<OpenLog> {
  // a log someone holds open without delete sharing cannot be renamed; it is
  // rolled on a later pass instead of keeping the daemon from starting
  await rollLog(path).catch(() => {});
  const file = await Deno.open(path, { create: true, append: true });
  return { file, size: (await file.stat()).size };
}

/** never leaves the log on a closed handle: a roll that fails keeps writing where it was */
async function rollOpenLog(current: OpenLog, path: string): Promise<OpenLog> {
  try {
    await Deno.rename(path, `${path}.1`);
  } catch (error) {
    // NotFound: an earlier roll renamed the log but could not reopen it
    if (!(error instanceof Deno.errors.NotFound)) {
      return { file: current.file, size: 0 };
    }
  }
  try {
    const file = await Deno.open(path, { create: true, append: true });
    current.file.close();
    return { file, size: 0 };
  } catch {
    return current;
  }
}

/** null when the spec is gone, undefined when it could not be checked this time */
async function specStamp(path: string): Promise<string | null | undefined> {
  try {
    const info = await Deno.stat(path);
    return `${info.mtime?.getTime()}:${info.size}`;
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? null : undefined;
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
  readonly specPath: string;
  readonly pidRecordPath: string;
  readonly stopRequestPath: string;
  readonly restartRequestPath: string;
  readonly logPath: string;
}

export interface FileSupervisorPrimitives {
  attachJob(pid: number): ProcessJob | undefined;
  processStart(pid: number): string | undefined;
  /** the session-local fast path; undefined where it cannot listen */
  listenForStop(handler: () => void): (() => void) | undefined;
  requestStop(pid: number): boolean;
  kill(pid: number): void;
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
): Promise<
  SupervisorDeps & { flush(): Promise<void>; close(): Promise<void> }
> {
  // requests left by an earlier run are not meant for this one
  await takeFile(paths.stopRequestPath);
  await takeFile(paths.restartRequestPath);
  const parentStart = primitives.processStart(primitives.parentPid);
  // the spec was read just before this, so one already gone counts as removed
  let startedSpec = await specStamp(paths.specPath);

  const encoder = new TextEncoder();
  let log = await openLog(paths.logPath);
  // both output streams and the supervisor's own lines share one append
  // handle; the chain is awaited through flush before the process exits
  let writes = Promise.resolve();
  const write = (chunk: Uint8Array): Promise<void> => {
    writes = writes.then(async () => {
      let offset = 0;
      while (offset < chunk.length) {
        offset += await log.file.write(chunk.subarray(offset));
      }
      log = { file: log.file, size: log.size + chunk.length };
      if (log.size > LOG_ROLL_BYTES) {
        log = await rollOpenLog(log, paths.logPath);
      }
    }).catch(() => {});
    return writes;
  };
  return {
    flush: () => writes,
    async close() {
      await writes;
      try {
        log.file.close();
      } catch { /* already closed */ }
    },
    pid: Deno.pid,
    attachJob: primitives.attachJob,
    processStart: primitives.processStart,
    requestStop: primitives.requestStop,
    kill: primitives.kill,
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
        // an enable or disable that ran before this supervisor recorded
        // itself could not stop it; a removed or rewritten spec still does
        const spec = await specStamp(paths.specPath);
        if (startedSpec === undefined) startedSpec = spec;
        if (
          startedSpec === null || (spec !== undefined && spec !== startedSpec)
        ) {
          requests.stop("The daemon's spec was removed or replaced");
        }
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
      return {
        pid: child.pid,
        status: child.status.then((status) => status.code),
        output: Promise.all([
          copyInto(child.stdout, write),
          copyInto(child.stderr, write),
        ]).then(() => {}, () => {}),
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
      // a newer supervisor may own the record by now
      const text = await Deno.readTextFile(paths.pidRecordPath).catch(() =>
        undefined
      );
      if (text === undefined) return;
      if (parseSupervisorPidRecord(text)?.supervisorPid !== Deno.pid) return;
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
