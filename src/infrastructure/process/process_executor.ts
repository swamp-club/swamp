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

import { getLogger, type Logger } from "@logtape/logtape";
import type { SecretRedactor } from "../../domain/secrets/mod.ts";
import { escapeLogTemplate } from "../logging/logger.ts";
import {
  ASYNC_QUEUE_SLICE_MS,
  yieldToEventLoop,
} from "../stream/async_queue.ts";
import { pendingOutputBackpressure } from "../../domain/models/method_events.ts";
import { shouldIsolateProcessGroup } from "./process_group_policy.ts";
import { isProcessAlive } from "./process_kill.ts";
import { attachProcessJob, type ProcessJob } from "./windows_job.ts";
import { hasChildExited } from "../runtime/process.ts";
import { swampPath } from "../persistence/paths.ts";
import {
  type SpooledStdout,
  type StdoutSpoolOptions,
  StdoutSpoolWriter,
} from "./spooled_stdout.ts";
import { Utf8StreamDecoder } from "../../domain/utf8_stream_decoder.ts";
import type {
  OutputMask,
  OutputMaskMatcher,
} from "../../domain/secrets/output_mask.ts";

const spoolLogger = getLogger(["process", "stdout-spool"]);

/** owned by the repo's .swamp, on the disk its data is stored on, never TMPDIR */
export function stdoutSpoolDir(repoDir: string): string {
  return swampPath(repoDir, "cache", "stdout-spool");
}

/** the resource attribute budget: past it a whole stdout is never kept in memory */
export const STDOUT_SPOOL_PAST_BYTES = 16 * 1024 * 1024;

export interface StdoutSpoolRequest extends StdoutSpoolOptions {
  readonly pastBytes: number;
}

export interface ProcessExecutorOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** When true, the child starts with an empty environment and gets only
   *  the variables from `env`. Without this, `env` augments the inherited
   *  parent environment (Deno default). */
  clearEnv?: boolean;
  timeoutMs?: number;
  logger?: Logger;
  redactor?: SecretRedactor;
  /** masked in live lines and returned text; a spooled stdout is only checked */
  outputMask?: OutputMask;
  onOutput?: (line: string, stream: "stdout" | "stderr") => void;
  signal?: AbortSignal;
  /**
   * abort or timeout kills the whole tree: its own process group on POSIX,
   * taskkill /T plus a kill-on-close Job Object on Windows; a command that
   * exits on its own is never signalled
   */
  terminateProcessTree?: boolean;
  killGraceMs?: number;
  /**
   * drops a CR ending a line so CRLF shell output matches LF output; off by
   * default, so every CR the command writes is kept
   */
  normalizeCrlf?: boolean;
  attachJob?: (pid: number) => ProcessJob | undefined;
  /**
   * stdout past `pastBytes` goes to a file returned as `stdoutSpool`, with
   * `stdout` empty; the caller disposes it, and every throw removes it
   */
  spoolStdout?: StdoutSpoolRequest;
}

export interface ProcessResult {
  exitCode: number;
  success: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  stdoutSpool?: SpooledStdout;
  /** the spooled stdout holds a value of the output mask, still unmasked */
  stdoutSpoolNeedsMask?: boolean;
}

type StreamedOutput = string | SpooledStdout;

/**
 * on abort returns the output accumulated so far; with normalizeCrlf only a CR
 * ending an LF-terminated line is dropped, and an unterminated final line is
 * kept as written
 */
export async function streamLines(
  stream: ReadableStream<Uint8Array>,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
  options: Omit<StreamLinesOptions, "spool"> = {},
): Promise<string> {
  return await streamOutput(stream, onLine, signal, options) as string;
}

export interface StreamLinesOptions {
  normalizeCrlf?: boolean;
  /** a consumer far behind on this output: the next chunk waits for it */
  backpressure?: () => Promise<void> | undefined;
  spool?: StdoutSpoolRequest;
  maskMatcher?: OutputMaskMatcher;
}

/** as streamLines; output past `spool.pastBytes` comes back as a spool the caller disposes */
export async function streamOutput(
  stream: ReadableStream<Uint8Array>,
  onLine?: (line: string) => void,
  signal?: AbortSignal,
  options: StreamLinesOptions = {},
): Promise<StreamedOutput> {
  const reader = stream.getReader();
  let sliceStart = performance.now();
  const decoder = new Utf8StreamDecoder();
  // the output is kept as the bytes read and decoded once at the end, so no
  // per-read strings outlive their lines
  const output = new OutputBytes(
    options.normalizeCrlf === true,
    options.spool,
  );
  // the unterminated line's pieces, joined once it ends: re-splitting a growing
  // buffer on every read is quadratic in a long line
  let open: string[] = [];
  const emit = (line: string) => {
    onLine?.(
      options.normalizeCrlf && line.endsWith("\r") ? line.slice(0, -1) : line,
    );
  };

  const abortPromise = signal
    ? new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
      if (signal.aborted) {
        resolve({ done: true, value: undefined });
        return;
      }
      signal.addEventListener("abort", () => {
        resolve({ done: true, value: undefined });
      }, { once: true });
    })
    : undefined;

  try {
    while (true) {
      if (signal?.aborted) break;

      const { done, value } = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();
      if (done) break;

      const spooling = output.append(value);
      if (spooling !== undefined) await spooling;
      options.maskMatcher?.feed(value);
      if (onLine) {
        const text = decoder.decode(value);
        let start = 0;
        for (
          let end = text.indexOf("\n");
          end !== -1;
          end = text.indexOf("\n", start)
        ) {
          open.push(text.slice(start, end));
          emit(open.join(""));
          open = [];
          start = end + 1;
        }
        if (start < text.length) open.push(text.slice(start));
      }

      // a full pipe's reads resolve without returning to the event loop, so
      // the line work here would starve timers and I/O, a lease's renewal among them
      const behind = options.backpressure?.();
      if (behind !== undefined) await behind;
      if (performance.now() - sliceStart >= ASYNC_QUEUE_SLICE_MS) {
        await yieldToEventLoop();
        sliceStart = performance.now();
      }
    }

    const rest = open.join("");
    if (rest) onLine?.(rest);
  } catch (error) {
    await output.discard();
    throw error;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Reader may already be closed
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released by cancel
    }
  }

  return await output.finish();
}

/**
 * past this no decode fits in a string, as each UTF-16 unit takes at most
 * three bytes; the buffer reserves address space up to it, never memory
 */
const MAX_OUTPUT_BYTES = 3 * 2 ** 29;

/**
 * the bytes read, grown in place, with a CR before an LF dropped if asked;
 * past a spool's threshold they go to its file instead
 */
class OutputBytes {
  private buffer = new ArrayBuffer(0, {
    maxByteLength: MAX_OUTPUT_BYTES,
  });
  private view = new Uint8Array(this.buffer);
  private length = 0;
  private overflowed = false;
  private spool: StdoutSpoolWriter | undefined;
  // kept back from the spool, so a CR before the next read's LF can still go
  private held = 0;

  constructor(
    private readonly normalizeCrlf: boolean,
    private spoolRequest?: StdoutSpoolRequest,
  ) {}

  append(chunk: Uint8Array): Promise<void> | undefined {
    if (this.overflowed) return;
    const needed = this.length + chunk.byteLength;
    if (needed > MAX_OUTPUT_BYTES) {
      this.overflowed = true;
      return;
    }
    if (this.spool !== undefined) return this.appendToSpool(chunk);
    if (needed > this.buffer.byteLength) {
      this.buffer.resize(
        Math.min(
          MAX_OUTPUT_BYTES,
          Math.max(needed, this.buffer.byteLength * 2),
        ),
      );
      this.view = new Uint8Array(this.buffer);
    }
    this.length = appendNormalized(
      this.view,
      this.length,
      chunk,
      this.normalizeCrlf,
    );
    if (
      this.spoolRequest !== undefined &&
      this.length > this.spoolRequest.pastBytes
    ) {
      return this.startSpool(this.spoolRequest);
    }
  }

  private async startSpool(request: StdoutSpoolRequest): Promise<void> {
    let spool: StdoutSpoolWriter | undefined;
    try {
      spool = await StdoutSpoolWriter.create(request);
      await spool.write(this.view.subarray(0, this.length - 1));
    } catch (error) {
      // the bytes are still in memory, so the output stays there as it did
      // before it could be spooled
      await spool?.discard().catch(() => {});
      this.stopSpooling(error);
      return;
    }
    this.spool = spool;
    this.held = this.view[this.length - 1];
    this.buffer = new ArrayBuffer(0, { maxByteLength: 0 });
    this.view = new Uint8Array(this.buffer);
  }

  private async appendToSpool(chunk: Uint8Array): Promise<void> {
    const out = new Uint8Array(chunk.byteLength + 1);
    out[0] = this.held;
    const end = appendNormalized(out, 1, chunk, this.normalizeCrlf);
    try {
      await this.spool!.write(out.subarray(0, end - 1));
    } catch (error) {
      await this.backToMemory(error);
      this.append(chunk);
      return;
    }
    this.length += end - 1;
    this.held = out[end - 1];
  }

  /** the spooled bytes and the held one come back into memory, which keeps the rest */
  private async backToMemory(error: unknown): Promise<void> {
    const spool = this.spool!;
    this.spool = undefined;
    const spooled = await spool.recover();
    this.buffer = new ArrayBuffer(spooled.length + 1, {
      maxByteLength: MAX_OUTPUT_BYTES,
    });
    this.view = new Uint8Array(this.buffer);
    this.view.set(spooled);
    this.view[spooled.length] = this.held;
    this.length = spooled.length + 1;
    this.stopSpooling(error);
  }

  private stopSpooling(error: unknown): void {
    this.spoolRequest = undefined;
    spoolLogger.warn(
      "Large stdout is kept in memory: its spool could not be written ({reason})",
      { reason: error instanceof Error ? error.message : String(error) },
    );
  }

  /** the LF ending the output is dropped, as joining its lines drops it */
  text(): string {
    // as joining an output too long for a string would
    if (this.overflowed) throw new RangeError("Invalid string length");
    // never flushed: a sequence cut off at the end is dropped
    const text = new TextDecoder().decode(
      this.view.subarray(0, this.length),
      { stream: true },
    );
    return text.endsWith("\n") ? text.slice(0, -1) : text;
  }

  /** throws what text() would, having removed any spool */
  async finish(): Promise<StreamedOutput> {
    const spool = this.spool;
    if (spool === undefined) return this.text();
    if (this.overflowed) {
      await spool.discard();
      throw new RangeError("Invalid string length");
    }
    try {
      await spool.write(Uint8Array.of(this.held));
    } catch (error) {
      await this.backToMemory(error);
      return this.text();
    }
    return await spool.finish();
  }

  async discard(): Promise<void> {
    await this.spool?.discard();
  }
}

function appendNormalized(
  view: Uint8Array,
  length: number,
  chunk: Uint8Array,
  normalizeCrlf: boolean,
): number {
  if (!normalizeCrlf) {
    view.set(chunk, length);
    return length + chunk.byteLength;
  }
  let from = 0;
  for (
    let lf = chunk.indexOf(0x0a);
    lf !== -1;
    lf = chunk.indexOf(0x0a, lf + 1)
  ) {
    view.set(chunk.subarray(from, lf), length);
    length += lf - from;
    // a CR is one byte and ends any sequence it interrupts, so dropping its
    // byte decodes as dropping it from the text
    if (length > 0 && view[length - 1] === 0x0d) {
      length--;
    }
    view[length++] = 0x0a;
    from = lf + 1;
  }
  view.set(chunk.subarray(from), length);
  return length + chunk.byteLength - from;
}

const PIPE_DRAIN_GRACE_MS = 5000;

/**
 * kept under STEP_STOP_GRACE_MS, itself under SHUTDOWN_ABORT_GRACE_MS, so a
 * step that ignores SIGTERM still records its cancellation; swamp model cancel
 * budgets its wait on it
 */
export const KILL_GRACE_MS = 3000;
const GROUP_POLL_MS = 50;

type TerminationMode =
  | "group"
  | "tree"
  | "child";

interface Spawned {
  child: Deno.ChildProcess;
  job?: ProcessJob;
}

const liveProcessGroups = new Map<number, "running" | "terminating">();
let unloadListenerInstalled = false;

/**
 * runs on unload, which fires on Deno.exit, so no isolated process group
 * outlives swamp; a command that exited on its own is spared, but a group being
 * terminated is not, as its leader can be gone before a member ignoring SIGTERM
 */
export function killLiveProcessGroups(): void {
  for (const [pgid, state] of liveProcessGroups) {
    if (state === "running" && hasChildExited(pgid)) continue;
    try {
      Deno.kill(-pgid, "SIGKILL");
    } catch { /* group already gone */ }
  }
  liveProcessGroups.clear();
}

function trackProcessGroup(pgid: number): void {
  if (!unloadListenerInstalled) {
    globalThis.addEventListener("unload", killLiveProcessGroups);
    unloadListenerInstalled = true;
  }
  liveProcessGroups.set(pgid, "running");
}

/**
 * terminates at most once however many triggers fire, and never once the child
 * exited on its own: a late abort must not reach what it backgrounded
 */
interface Terminator {
  /** The child's status. Every path awaits this instead of `child.status`,
   *  so the terminator learns when the child exits. */
  status: Promise<Deno.CommandStatus>;
  terminate(): void;
  settled(): Promise<void>;
}

function createTerminator(
  { child, job }: Spawned,
  mode: TerminationMode,
  graceMs: number,
): Terminator {
  let running: Promise<void> | undefined;
  let exited = false;
  return {
    status: child.status.then((status) => {
      exited = true;
      // Exited on its own: what it backgrounded is not the exit sweep's.
      if (!running) {
        liveProcessGroups.delete(child.pid);
        try {
          job?.release();
        } catch { /* the job closes with swamp instead */ }
      }
      return status;
    }),
    terminate: () => {
      if (exited || running) return;
      // `exited` lags the exit itself, so the kernel is asked before signalling.
      if (hasChildExited(child.pid)) return;
      running = terminateProcess(child, mode, graceMs, job);
    },
    settled: () => running ?? Promise.resolve(),
  };
}

function onSignalAbort(
  signal: AbortSignal | undefined,
  onAbort: () => void,
): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** never rejects: it is started from a synchronous listener and awaited later */
async function terminateProcess(
  child: Deno.ChildProcess,
  mode: TerminationMode,
  graceMs: number,
  job: ProcessJob | undefined,
): Promise<void> {
  try {
    if (mode === "group") {
      await terminateGroup(child.pid, graceMs);
    } else if (mode === "tree") {
      await terminateWindowsTree(child, graceMs);
    } else {
      await terminateChild(child, graceMs);
    }
  } catch {
    // Best effort: the process may already have exited.
  } finally {
    // After the tree kill, which walks parent links from the live child and
    // so reaches a process the command started before it joined the job.
    // The job then ends descendants whose parent already exited.
    try {
      job?.terminate();
    } catch { /* best effort, as above */ }
  }
}

async function terminateGroup(pgid: number, graceMs: number): Promise<void> {
  liveProcessGroups.set(pgid, "terminating");
  try {
    Deno.kill(-pgid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (isProcessAlive(-pgid)) {
    if (Date.now() >= deadline) {
      // SIGKILL cannot be ignored, so it is final: a member that stays
      // visible afterwards is an unreaped zombie, not a live process.
      try {
        Deno.kill(-pgid, "SIGKILL");
      } catch { /* exited in between */ }
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  liveProcessGroups.delete(pgid);
}

async function terminateChild(
  child: Deno.ChildProcess,
  graceMs: number,
): Promise<void> {
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  // Wait on the status rather than probing the pid: once the child is
  // reaped, its pid can belong to an unrelated process.
  if (!await exitsWithin(child, graceMs)) {
    try {
      child.kill("SIGKILL");
    } catch { /* exited in between */ }
  }
}

async function terminateWindowsTree(
  child: Deno.ChildProcess,
  graceMs: number,
): Promise<void> {
  try {
    const result = await new Deno.Command("taskkill", {
      args: ["/PID", String(child.pid), "/T", "/F"],
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(graceMs),
    }).output();
    if (result.success) return;
  } catch {
    // taskkill unavailable or timed out; fall back to the direct child
  }
  try {
    child.kill("SIGKILL");
  } catch { /* already exited */ }
}

async function exitsWithin(
  child: Deno.ChildProcess,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      child.status.then(() => true, () => true),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function executeProcess(
  options: ProcessExecutorOptions,
): Promise<ProcessResult> {
  const startTime = Date.now();

  const commandOptions: Deno.CommandOptions = {
    args: options.args,
    stdout: "piped",
    stderr: "piped",
  };

  if (options.cwd) {
    commandOptions.cwd = options.cwd;
  }

  if (options.env) {
    commandOptions.env = options.env;
  }

  if (options.clearEnv) {
    commandOptions.clearEnv = true;
  }

  const isolated = options.terminateProcessTree === true &&
    shouldIsolateProcessGroup();
  if (isolated) {
    // setsid(): the child leads its own session and process group, so the
    // group id to signal is its pid.
    commandOptions.detached = true;
  }
  const mode: TerminationMode = isolated
    ? "group"
    : options.terminateProcessTree && Deno.build.os === "windows"
    ? "tree"
    : "child";
  const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const lineOptions = {
    normalizeCrlf: options.normalizeCrlf === true,
    backpressure: () => pendingOutputBackpressure(options.logger),
  };

  const command = new Deno.Command(options.command, commandOptions);
  const attachJob = options.attachJob ?? attachProcessJob;
  const spawn = (): Spawned => {
    const child = command.spawn();
    if (isolated) trackProcessGroup(child.pid);
    // Deno cannot spawn suspended, so a process the command starts before
    // this line runs is outside the job; `taskkill /T` still reaches it.
    const job = options.terminateProcessTree ? attachJob(child.pid) : undefined;
    return { child, job };
  };
  // waits out any termination, then stops tracking the group; a path ending
  // while the child still runs (a throwing output callback) terminates it
  // rather than leave it untracked
  const release = async (
    child: Deno.ChildProcess,
    terminator: Terminator,
  ): Promise<void> => {
    terminator.terminate();
    await terminator.settled();
    liveProcessGroups.delete(child.pid);
  };

  const maskMatcher = options.outputMask?.matcher();
  const stdoutOptions = {
    ...lineOptions,
    spool: options.spoolStdout,
    maskMatcher,
  };

  let stdout: StreamedOutput;
  let stderr: string;
  let exitCode: number;

  if (options.timeoutMs) {
    // race the status against the timeout and drain pipes separately, so
    // orphans holding pipes open cannot cause a spurious timeout after a
    // successful exit
    const spawned = spawn();
    const process = spawned.child;
    const terminator = createTerminator(spawned, mode, graceMs);
    const pipeAbort = new AbortController();
    const stop = () => {
      terminator.terminate();
      pipeAbort.abort();
    };

    const { stdoutOnLine, stderrOnLine } = outputLineCallbacks(options);

    // Start pipe reading immediately (prevents buffer deadlock)
    const stdoutPromise = streamOutput(
      process.stdout,
      stdoutOnLine,
      pipeAbort.signal,
      stdoutOptions,
    );
    const stderrPromise = streamLines(
      process.stderr,
      stderrOnLine,
      pipeAbort.signal,
      lineOptions,
    );
    // awaited only once the child exits, so a reader failing first must not
    // be reported unhandled before then
    stdoutPromise.catch(() => {});
    stderrPromise.catch(() => {});

    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);

    const detachAbort = onSignalAbort(options.signal, stop);

    try {
      // Wait for the direct child to exit — process.status resolves
      // independently of pipe closure, so orphaned children holding pipes
      // open do not block this.
      const status = await terminator.status;
      clearTimeout(timeoutId);

      if (timedOut) {
        throw new Error(`Command timed out after ${options.timeoutMs}ms`);
      }

      if (options.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }

      exitCode = status.code;

      // Process exited — drain pipes with a grace period.  If orphaned
      // children hold pipes open past the deadline, abort the readers and
      // return whatever output has been accumulated.
      const graceTimeout = setTimeout(
        () => pipeAbort.abort(),
        PIPE_DRAIN_GRACE_MS,
      );
      try {
        const pipeResults = await Promise.all([stdoutPromise, stderrPromise]);
        stdout = pipeResults[0];
        stderr = pipeResults[1];
      } finally {
        clearTimeout(graceTimeout);
      }
    } catch (err) {
      await disposeSettled([stdoutPromise, stderrPromise]);
      throw err;
    } finally {
      clearTimeout(timeoutId);
      detachAbort();
      await release(process, terminator);
    }
  } else {
    const spawned = spawn();
    const process = spawned.child;
    const terminator = createTerminator(spawned, mode, graceMs);
    const pipeAbort = new AbortController();
    const stop = () => {
      terminator.terminate();
      pipeAbort.abort();
    };

    const detachAbort = onSignalAbort(options.signal, stop);

    const { stdoutOnLine, stderrOnLine } = outputLineCallbacks(options);

    const stdoutPromise = streamOutput(
      process.stdout,
      stdoutOnLine,
      pipeAbort.signal,
      stdoutOptions,
    );
    const stderrPromise = streamLines(
      process.stderr,
      stderrOnLine,
      pipeAbort.signal,
      lineOptions,
    );
    try {
      const [stdoutResult, stderrResult, status] = await Promise.all([
        stdoutPromise,
        stderrPromise,
        terminator.status,
      ]);
      stdout = stdoutResult;
      stderr = stderrResult;
      exitCode = status.code;
    } catch (error) {
      // the reader still running may yet return a spool, which is removed
      stop();
      await disposeSettled([stdoutPromise, stderrPromise]);
      throw error;
    } finally {
      detachAbort();
      await release(process, terminator);
    }

    if (options.signal?.aborted) {
      await disposeSettled([stdout]);
      throw new DOMException("The operation was aborted.", "AbortError");
    }
  }

  const durationMs = Date.now() - startTime;
  const mask = (text: string) => options.outputMask?.mask(text) ?? text;

  return {
    exitCode,
    success: exitCode === 0,
    stdout: typeof stdout === "string" ? mask(stdout) : "",
    stderr: mask(stderr),
    durationMs,
    ...(typeof stdout === "string" ? {} : {
      stdoutSpool: stdout,
      ...(maskMatcher?.matched ? { stdoutSpoolNeedsMask: true } : {}),
    }),
  };
}

function outputLineCallbacks(options: ProcessExecutorOptions): {
  stdoutOnLine?: (line: string) => void;
  stderrOnLine?: (line: string) => void;
} {
  const logger = options.logger;
  if (!logger) return {};
  const outputMask = options.outputMask;
  const hide = (line: string) => {
    const redacted = options.redactor?.hasSecrets
      ? options.redactor.redact(line)
      : line;
    return outputMask ? outputMask.mask(redacted) : redacted;
  };
  const onOutput = options.onOutput;
  return {
    stdoutOnLine: (line) => {
      const hidden = hide(line);
      if (onOutput) onOutput(hidden, "stdout");
      logger.info(escapeLogTemplate(hidden));
    },
    stderrOnLine: (line) => {
      const hidden = hide(line);
      if (onOutput) onOutput(hidden, "stderr");
      logger.warn(escapeLogTemplate(hidden));
    },
  };
}

/** waits for every reader, so no spool is created after this returns, and removes any */
async function disposeSettled(
  outputs: readonly (StreamedOutput | Promise<StreamedOutput>)[],
): Promise<void> {
  for (const result of await Promise.allSettled(outputs)) {
    if (result.status === "fulfilled" && typeof result.value !== "string") {
      await result.value[Symbol.asyncDispose]();
    }
  }
}
