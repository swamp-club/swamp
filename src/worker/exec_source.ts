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

import type {
  EventSource,
  SourceEvent,
} from "../domain/event_sources/event_source.ts";
import {
  EVENT_SOURCE_CREATE_TIMEOUT_MS,
  isStopSourceError,
} from "../domain/event_sources/event_source.ts";
import { sourceEventProblem } from "../domain/event_sources/source_event.ts";
import {
  parseExtensionConfig,
  within,
} from "../domain/extensions/extension_config.ts";
import {
  type EmitEventParams,
  MAX_REFUSED_EVENT_ID_LENGTH,
  MAX_SOURCE_ERROR_LENGTH,
  type RunSourceResult,
} from "../domain/remote/protocol.ts";
import {
  FRAME_TOO_LARGE,
  RpcChannel,
  type RpcChannelOptions,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import {
  createStdioReader,
  StdioTransport,
} from "../domain/remote/stdio_transport.ts";
import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import {
  getSwampLogger,
  runFileSink,
} from "../infrastructure/logging/logger.ts";
import { WorkerBundleCache } from "./bundle_cache.ts";
import {
  createDataPlaneFetch,
  DataPlaneClient,
  resolveDataPlaneTimeoutMs,
} from "./data_plane_client.ts";
import {
  EVENT_TOO_LARGE_PROBLEM,
  RUNNER_CANCEL_GRACE_MS,
  SOURCE_EMIT,
  SOURCE_ENDED,
  SOURCE_STOP,
  type SourceBootstrapParams,
  SourceBootstrapParamsSchema,
} from "./runner_protocol.ts";

const logger = getSwampLogger(["worker", "source"]);

export interface SourceRunnerOptions {
  /** ends the process when its worker is gone and the source does not return */
  readonly exit?: (code: number) => void;
  readonly graceMs?: number;
  /** the limits of the pipe to the worker */
  readonly channel?: RpcChannelOptions;
  /** a process that runs nothing else keeps its guards until it exits */
  readonly keepGuards?: boolean;
}

/** runs the one event source its worker names on stdin, until that ends */
export async function runSourceRunner(
  stdin: ReadableStream<Uint8Array>,
  stdout: WritableStream<Uint8Array>,
  options: SourceRunnerOptions = {},
): Promise<void> {
  const transport = new StdioTransport(stdout);
  const channel = new RpcChannel(transport, options.channel);
  const stop = new AbortController();
  const { signal } = stop;
  const bootstrap = Promise.withResolvers<SourceBootstrapParams>();
  let started = false;
  let orphaned: ReturnType<typeof setTimeout> | undefined;

  channel.register(SOURCE_STOP, () => {
    stop.abort();
    return Promise.resolve({});
  });
  createStdioReader(
    stdin,
    (data) => {
      if (started) {
        channel.handleRaw(data);
        return;
      }
      started = true;
      const parsed = SourceBootstrapParamsSchema.safeParse(JSON.parse(data));
      if (parsed.success) bootstrap.resolve(parsed.data);
      else bootstrap.reject(new Error("the bootstrap frame is out of form"));
    },
    () => {
      channel.close("stdin closed");
      stop.abort();
      bootstrap.reject(new Error("stdin closed before the bootstrap frame"));
      // the worker is gone, so nothing else would end a source that stays
      orphaned = setTimeout(
        () => options.exit?.(1),
        options.graceMs ?? RUNNER_CANCEL_GRACE_MS,
      );
    },
  ).catch((error: unknown) => bootstrap.reject(error));

  const redactor = new SecretRedactor();
  const registered = runFileSink.registerRedactor(redactor);
  const crash = Promise.withResolvers<never>();
  crash.promise.catch(() => {});
  // left to Deno, either one prints the error with the config's secrets in it
  const onRejection = (event: PromiseRejectionEvent) => {
    event.preventDefault();
    crash.reject(event.reason);
  };
  const onError = (event: ErrorEvent) => {
    event.preventDefault();
    crash.reject(event.error);
  };
  globalThis.addEventListener("unhandledrejection", onRejection);
  globalThis.addEventListener("error", onError);

  let result: RunSourceResult;
  try {
    const params = await bootstrap.promise;
    const source = await Promise.race([
      createSource(params, redactor, signal),
      crash.promise,
    ]);
    if (!signal.aborted) {
      await Promise.race([
        source.run({ emit: emitTo(channel, signal), signal }),
        crash.promise,
      ]);
    }
    result = { status: "returned" };
  } catch (error) {
    const message = redactor.redact(
      error instanceof Error ? error.message : String(error),
    );
    logger.debug("The event source failed: {error}", { error: message });
    result = {
      status: "failed",
      error: message.slice(0, MAX_SOURCE_ERROR_LENGTH),
      ...(isStopSourceError(error) ? { stop: true } : {}),
    };
  } finally {
    clearTimeout(orphaned);
    if (!options.keepGuards) {
      globalThis.removeEventListener("unhandledrejection", onRejection);
      globalThis.removeEventListener("error", onError);
      runFileSink.unregisterRedactor(registered);
    }
  }
  // the worker may have closed its end, and then nobody waits for the result
  await transport.sendFinal(JSON.stringify({ type: SOURCE_ENDED, result }))
    .catch(() => {});
}

async function createSource(
  params: SourceBootstrapParams,
  redactor: SecretRedactor,
  signal: AbortSignal,
): Promise<EventSource> {
  const { type } = params;
  const client = new DataPlaneClient({
    baseUrl: params.dataPlaneUrl,
    credential: () => params.credential,
    extraHeaders: params.extraHeaders,
    fetchImpl: createDataPlaneFetch(params.caCerts),
    timeoutMs: resolveDataPlaneTimeoutMs(),
  });
  const { configSchema, create } = await new WorkerBundleCache(
    params.cacheDirPath,
    client,
  ).loadEventSource(params.bundleFingerprint, type, signal);
  const { config, secrets } = await client.loadSourceConfig(signal);
  for (const secret of secrets) redactor.addSecret(secret);
  const parsed = parseExtensionConfig(
    `event source '${type}'`,
    configSchema,
    config,
    redactor,
  );
  const source = await within(
    (async () => await create(parsed))(),
    EVENT_SOURCE_CREATE_TIMEOUT_MS,
    "create",
  );
  if (typeof source?.run !== "function") {
    throw new Error("its create must return an object with a run function");
  }
  return source;
}

function endedError(): Error {
  return new Error("the source was stopped before the event was delivered");
}

function emitTo(
  channel: RpcChannel,
  signal: AbortSignal,
): (event: SourceEvent) => Promise<void> {
  let pending = false;
  const send = async (emitted: EmitEventParams["emitted"]) => {
    await channel.call(SOURCE_EMIT, emitted, { timeoutMs: null, signal });
  };
  return async (event) => {
    if (signal.aborted) throw endedError();
    if (pending) {
      throw new Error("emit was called while an earlier emit is still pending");
    }
    pending = true;
    try {
      const problem = sourceEventProblem(event);
      const id: unknown = (event as Partial<SourceEvent> | null)?.id;
      const refuse = (problem: string) =>
        send({
          refused: {
            id: typeof id === "string"
              ? id.slice(0, MAX_REFUSED_EVENT_ID_LENGTH)
              : "",
            problem,
          },
        });
      if (problem !== undefined) return await refuse(problem);
      const { body, attributes } = event;
      try {
        await send({ event: { id, body, attributes } });
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== FRAME_TOO_LARGE) {
          throw error;
        }
        await refuse(EVENT_TOO_LARGE_PROBLEM);
      }
    } catch (error) {
      throw signal.aborted ? endedError() : error;
    } finally {
      pending = false;
    }
  };
}
