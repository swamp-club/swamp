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

import { eventSourceEnvironment } from "../domain/remote/environment_snapshot.ts";
import {
  type EmitEventParams,
  MAX_REFUSED_EVENT_ID_LENGTH,
  RemoteMethod,
  type RunSourceParams,
  RunSourceParamsSchema,
  type RunSourceResult,
  RunSourceResultSchema,
  SourceSettledParamsSchema,
  WORKER_DRAINING,
  WorkerMethod,
} from "../domain/remote/protocol.ts";
import {
  ChannelClosedError,
  FRAME_TOO_LARGE,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import {
  createStdioReader,
  StdioTransport,
} from "../domain/remote/stdio_transport.ts";
import { Utf8StreamDecoder } from "../domain/utf8_stream_decoder.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { deriveRunnerCommand, runnerSpawnOptions } from "./dispatch_handler.ts";
import {
  EVENT_SOURCE_FLAG,
  EVENT_TOO_LARGE_PROBLEM,
  RUNNER_CANCEL_GRACE_MS,
  SOURCE_EMIT,
  SOURCE_ENDED,
  SOURCE_STOP,
  type SourceBootstrapParams,
} from "./runner_protocol.ts";

const logger = getSwampLogger(["worker", "source"]);

/** a process the source left behind may hold the pipes open after its end */
const PIPE_DRAIN_MS = 1_000;
const MAX_LOG_LINE_BYTES = 16 * 1024;

export interface RunningSourcesOptions {
  readonly cacheDirPath: string;
  readonly caCerts?: string[];
  readonly extraHeaders?: Record<string, string>;
  readonly runnerCommand?: { cmd: string; args: string[] };
  readonly killGraceMs?: number;
  readonly onStarted?: () => void;
  /** called when no source runs any more, except by a drain */
  readonly onEmpty?: () => void;
}

export interface SourceConnection {
  readonly channel: RpcChannel;
  readonly dataPlaneUrl: () => string;
  /** a source that arrives before the worker is admitted waits for it */
  readonly admitted: Promise<void>;
}

interface RunningSource {
  readonly stop: AbortController;
  readonly gone: Promise<void>;
}

/**
 * the event sources this worker runs, one process each. Unlike a dispatch,
 * none outlives the connection it was started on
 */
export class RunningSources {
  readonly #options: RunningSourcesOptions;
  readonly #running = new Set<RunningSource>();
  readonly #latest = new Map<string, RunningSource>();
  #draining = false;

  constructor(options: RunningSourcesOptions) {
    this.#options = options;
  }

  get size(): number {
    return this.#running.size;
  }

  register(connection: SourceConnection): void {
    connection.channel.register(WorkerMethod.sourceSettled, async (raw) => {
      const { source } = SourceSettledParamsSchema.parse(raw);
      // the latest run waited for the one before it, so its end covers both
      await this.#latest.get(source)?.gone;
      return {};
    });
    connection.channel.register(WorkerMethod.runSource, async (raw, ctx) => {
      const params = RunSourceParamsSchema.parse(raw);
      const gone = Promise.withResolvers<void>();
      const running: RunningSource = {
        stop: new AbortController(),
        gone: gone.promise,
      };
      const signal = AbortSignal.any([ctx.signal, running.stop.signal]);
      const earlier = this.#latest.get(params.source);
      this.#running.add(running);
      this.#latest.set(params.source, running);
      this.#options.onStarted?.();
      try {
        // serve is done with the earlier run, whether or not it could say so
        earlier?.stop.abort();
        await earlier?.gone;
        await connection.admitted.catch(() => {
          throw drainingError();
        });
        if (this.#draining) throw drainingError();
        if (connection.channel.closed) {
          throw new ChannelClosedError("the connection closed");
        }
        if (signal.aborted) return { status: "returned" };
        const result = await this.#runProcess(params, connection, signal);
        if (this.#draining && !ctx.signal.aborted) throw drainingError();
        return result;
      } finally {
        this.#running.delete(running);
        if (this.#latest.get(params.source) === running) {
          this.#latest.delete(params.source);
        }
        gone.resolve();
        if (this.#running.size === 0 && !this.#draining) {
          this.#options.onEmpty?.();
        }
      }
    });
  }

  /** resolves once every process is gone; none is started from here on */
  async drain(): Promise<void> {
    this.#draining = true;
    for (const { stop } of this.#running) stop.abort();
    while (this.#running.size > 0) {
      await Promise.all([...this.#running].map(({ gone }) => gone));
    }
  }

  async #runProcess(
    params: RunSourceParams,
    connection: SourceConnection,
    signal: AbortSignal,
  ): Promise<RunSourceResult> {
    const { source, runId } = params;
    const bootstrap: SourceBootstrapParams = {
      source,
      type: params.type,
      bundleFingerprint: params.bundleFingerprint,
      credential: params.credential,
      dataPlaneUrl: connection.dataPlaneUrl(),
      cacheDirPath: this.#options.cacheDirPath,
      ...(this.#options.caCerts?.length
        ? { caCerts: this.#options.caCerts }
        : {}),
      ...(this.#options.extraHeaders
        ? { extraHeaders: this.#options.extraHeaders }
        : {}),
    };
    const { cmd, args } = this.#options.runnerCommand ?? deriveRunnerCommand();
    const child = new Deno.Command(
      cmd,
      runnerSpawnOptions(
        [...args, EVENT_SOURCE_FLAG],
        eventSourceEnvironment(Deno.env.toObject()),
      ),
    ).spawn();
    logger.info("Event source {source} started (pid {pid})", {
      source,
      pid: child.pid,
    });

    const kill = () => {
      try {
        // a source can catch SIGTERM, and a blocked one never handles it
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    };
    const transport = new StdioTransport(child.stdin);
    const channel = new RpcChannel(transport);
    channel.register(
      SOURCE_EMIT,
      (emitted, ctx) =>
        forwardEmit(
          connection.channel,
          runId,
          emitted as EmitEventParams["emitted"],
          AbortSignal.any([signal, ctx.signal]),
        ),
    );

    let ended: RunSourceResult | undefined;
    let broken = false;
    const outputDone = createStdioReader(
      child.stdout,
      (data) => {
        const frame = JSON.parse(data) as Record<string, unknown>;
        if (frame.type === SOURCE_ENDED) {
          ended = RunSourceResultSchema.parse(frame.result);
        } else {
          channel.handleParsed(frame);
        }
      },
      () => channel.close("the source's process closed its output"),
    ).catch(() => {
      broken = true;
      kill();
    });
    const logDone = logLines(child.stderr, source).catch(() => {});

    let killed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const graceMs = this.#options.killGraceMs ?? RUNNER_CANCEL_GRACE_MS;
    const onStop = () => {
      channel.call(SOURCE_STOP, {}, { timeoutMs: graceMs }).catch(() => {});
      killTimer = setTimeout(() => {
        killed = true;
        logger.warn(
          "Event source {source} did not return within {seconds}s of being stopped; killing its process",
          { source, seconds: graceMs / 1000 },
        );
        kill();
      }, graceMs);
    };
    transport.send(JSON.stringify(bootstrap));
    if (signal.aborted) onStop();
    else signal.addEventListener("abort", onStop, { once: true });

    let status: Deno.CommandStatus;
    try {
      status = await child.status;
      await settledWithin(Promise.all([outputDone, logDone]), PIPE_DRAIN_MS);
    } finally {
      signal.removeEventListener("abort", onStop);
      clearTimeout(killTimer);
      channel.close("the source's process ended");
      transport.close();
    }
    const result: RunSourceResult = ended ?? {
      status: "failed",
      error: killed
        ? `its process was killed, as it did not return within ${
          graceMs / 1000
        }s of being stopped`
        : broken
        ? "its process wrote to its standard output, which swamp uses"
        : `its process ended without a result (${
          status.signal ?? `exit code ${status.code}`
        })`,
    };
    logger.info("Event source {source} ended ({status})", {
      source,
      status: signal.aborted ? "stopped" : result.status,
    });
    return result;
  }
}

function drainingError(): RpcError {
  return new RpcError({
    code: WORKER_DRAINING,
    message: "Worker is stopping, so it runs no event source",
  });
}

/** the run id is the worker's record, never what the source's process says */
async function forwardEmit(
  serve: RpcChannel,
  runId: string,
  emitted: EmitEventParams["emitted"],
  signal: AbortSignal,
): Promise<unknown> {
  const send = (params: EmitEventParams["emitted"]) =>
    serve.call(RemoteMethod.emitEvent, { runId, emitted: params }, {
      timeoutMs: null,
      signal,
    });
  try {
    return await send(emitted);
  } catch (error) {
    if (
      !(error instanceof RpcError) || error.code !== FRAME_TOO_LARGE ||
      !("event" in emitted)
    ) throw error;
    // it fitted the process's frame, but not the one with the run id added
    const id = String((emitted.event as { id?: unknown } | null)?.id ?? "")
      .slice(0, MAX_REFUSED_EVENT_ID_LENGTH);
    return await send({ refused: { id, problem: EVENT_TOO_LARGE_PROBLEM } });
  }
}

/** a source may run for weeks, so its log is passed on as it comes */
async function logLines(
  stderr: ReadableStream<Uint8Array>,
  source: string,
): Promise<void> {
  const decoder = new Utf8StreamDecoder();
  let rest = "";
  const log = (line: string) => {
    if (line !== "") {
      logger.debug("Source [{source}]: {line}", { source, line });
    }
  };
  for await (const chunk of stderr) {
    const lines = (rest + decoder.decode(chunk)).split("\n");
    rest = lines.pop()!;
    lines.forEach(log);
    if (rest.length > MAX_LOG_LINE_BYTES) {
      log(rest);
      rest = "";
    }
  }
  log(rest + decoder.end());
}

async function settledWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
