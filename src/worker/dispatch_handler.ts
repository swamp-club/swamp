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

import { hostname } from "node:os";
import {
  observeExecutionWork,
  type TraceCarrier,
  traceCarrier,
} from "../domain/remote/observability.ts";
import { injectTraceContext } from "../infrastructure/tracing/propagation.ts";
import { runDetached } from "../infrastructure/tracing/tracer.ts";
import {
  type RemoteLockHolder,
  withRemoteLockHolder,
} from "../domain/datastore/lock_holder_marker.ts";
import { traceHeadersToEnv } from "../domain/models/execution_envelope.ts";
import {
  overlayEnvironment,
  stripInheritedTraceContext,
  stripWorkerCredentials,
} from "../domain/remote/environment_snapshot.ts";
import {
  ARGUMENTS_VALIDATED_EVENT,
  type DispatchParams,
  DispatchParamsSchema,
  type DispatchResult,
  ResumeDispatchParamsSchema,
  SettleDispatchParamsSchema,
  WorkerMethod,
} from "../domain/remote/protocol.ts";
import {
  ChannelClosedError,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import {
  createStdioReader,
  StdioTransport,
} from "../domain/remote/stdio_transport.ts";
import { basename, fromFileUrl } from "@std/path";
import { bridgeCapabilityVerbs } from "./runner_bridge.ts";
import {
  type RunningDispatch,
  RunningDispatches,
  type WorkerConnection,
} from "./running_dispatches.ts";
import type { RunnerBootstrapParams } from "./runner_protocol.ts";
import {
  RUNNER_ARGUMENTS_VALIDATED,
  RUNNER_CANCEL_GRACE_MS,
  RUNNER_RECONNECTED,
} from "./runner_protocol.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["worker", "dispatch"]);

export type WorkerDispatchEvent =
  | {
    kind: "dispatch_started";
    dispatchId: string;
    modelType: string;
    methodName: string;
    workflowName?: string;
    stepName?: string;
  }
  | {
    kind: "dispatch_finished";
    dispatchId: string;
    modelType: string;
    methodName: string;
    status: "success" | "error";
    durationMs: number;
    error?: string;
  };

export interface DispatchHandlerOptions {
  lifecycleTrace?: TraceCarrier;
  channel: RpcChannel;
  sessionCredential: () => string;
  dataPlaneUrl: () => string;
  /** the orchestrator's DataPlaneCapability values; none when absent */
  dataPlaneCapabilities?: () => readonly string[];
  cacheDirPath: string;
  caCerts?: string[];
  capacity: number;
  onDispatch?: (event: WorkerDispatchEvent) => void;
  runnerCommand?: { cmd: string; args: string[] };
  /**
   * a dispatch arriving before admission waits for it; if admission fails the
   * dispatch is refused as worker_draining so the orchestrator re-queues it
   */
  admitted?: Promise<void>;
  /** the worker's own, so its dispatches outlive this connection */
  dispatches?: RunningDispatches;
  connection?: WorkerConnection;
}

export interface DispatchHandlerHandle {
  drain: () => Promise<void>;
}

export function registerDispatchHandler(
  options: DispatchHandlerOptions,
): DispatchHandlerHandle {
  let admitting = 0;
  let answering = 0;
  const capacity = options.capacity;
  const dispatches = options.dispatches ?? new RunningDispatches();
  const connection = options.connection ??
    { channel: options.channel, resumable: false };
  let draining = false;
  let onAnswered: (() => void) | null = null;
  // a drain waits for each reply to leave before the socket closes under it
  const answered = () => {
    answering--;
    if (answering === 0) onAnswered?.();
  };

  options.channel.register(WorkerMethod.dispatch, async (rawParams, ctx) => {
    if (draining) {
      throw new RpcError({
        code: "worker_draining",
        message: "Worker is draining — no new dispatches accepted",
      });
    }
    const slotsInUse = admitting + dispatches.active;
    if (slotsInUse >= capacity) {
      throw new RpcError({
        code: "worker_busy",
        message:
          `Worker is at capacity (${slotsInUse}/${capacity} slots in use)`,
      });
    }
    answering++;
    try {
      admitting++;
      try {
        await options.admitted;
      } catch {
        // Admission failed and the worker is stopping. Answer as a draining
        // worker, never with the gate's error: the orchestrator re-queues a
        // worker_draining dispatch, where any other error fails the step.
        throw new RpcError({
          code: "worker_draining",
          message: "Worker was not admitted through the auth gate and is " +
            "stopping — no dispatches accepted",
        });
      } finally {
        admitting--;
      }
      // The connection closed while this dispatch waited for admission:
      // nothing could report its result, so the step must not run here. The
      // orchestrator handles it as it does any dispatch on a dropped worker.
      if (options.channel.closed) {
        throw new ChannelClosedError(
          "connection closed before the worker was admitted",
        );
      }
      const dispatch = DispatchParamsSchema.parse(rawParams);
      return await dispatches.start(
        dispatch.dispatchId,
        connection,
        ctx,
        (run) =>
          runDetached(() =>
            observeExecutionWork(
              "worker.dispatch",
              {
                "swamp.dispatch.id": dispatch.dispatchId,
                "swamp.lease.id": dispatch.leaseId,
              },
              async (observation) => {
                ctx.responseTrace = observation.carrier;
                const result = await handleDispatch(rawParams, run, options);
                if (result.status === "error") observation.end("error");
                return result;
              },
              traceCarrier(dispatch.execution.traceHeaders),
              options.lifecycleTrace ? [options.lifecycleTrace] : undefined,
            )
          ),
        // serve never resumes or settles a probe, so nothing would release it
        { holdable: dispatch.probeMarker === undefined },
      );
    } finally {
      answered();
    }
  });

  // both wait for admission, as the enroll reply names what serve still wants
  options.channel.register(
    WorkerMethod.resumeDispatch,
    async (rawParams, ctx) => {
      const params = ResumeDispatchParamsSchema.parse(rawParams);
      answering++;
      try {
        await options.admitted;
        return await dispatches.resume(
          params.dispatchId,
          params.afterSeq,
          connection,
          ctx,
        );
      } finally {
        answered();
      }
    },
  );
  options.channel.register(WorkerMethod.settleDispatch, async (rawParams) => {
    const params = SettleDispatchParamsSchema.parse(rawParams);
    await options.admitted;
    dispatches.settle(params.dispatchId);
    return {};
  });

  return {
    drain: async () => {
      draining = true;
      while (answering > 0 || dispatches.size > 0) {
        await dispatches.empty();
        if (answering === 0) continue;
        await new Promise<void>((resolve) => {
          onAnswered = resolve;
        });
      }
    },
  };
}

/**
 * the worker's CA certificates travel in the bootstrap frame, not the spawn
 * environment, which the orchestrator's environment snapshot can overlay
 */
export function buildRunnerBootstrapParams(
  params: DispatchParams,
  dispatchCredential: string | undefined,
  options: Pick<
    DispatchHandlerOptions,
    | "sessionCredential"
    | "dataPlaneUrl"
    | "dataPlaneCapabilities"
    | "cacheDirPath"
    | "caCerts"
  >,
  scratchDirPath?: string,
): RunnerBootstrapParams {
  const dataPlaneCapabilities = [...(options.dataPlaneCapabilities?.() ?? [])];
  return {
    sessionCredential: dispatchCredential ?? options.sessionCredential(),
    dataPlaneUrl: options.dataPlaneUrl(),
    ...(dataPlaneCapabilities.length > 0 ? { dataPlaneCapabilities } : {}),
    cacheDirPath: options.cacheDirPath,
    ...(scratchDirPath !== undefined ? { scratchDirPath } : {}),
    dispatch: params,
    ...(options.caCerts?.length ? { caCerts: options.caCerts } : {}),
  };
}

/**
 * a runner joins a trace only through its dispatch's trace headers; an
 * inherited or shipped TRACEPARENT would put every untraced dispatch into one
 * long-lived trace
 */
export function buildRunnerEnvironment(
  workerEnv: Record<string, string>,
  snapshot: Readonly<Record<string, string>>,
  traceHeaders: Readonly<Record<string, string>> | undefined,
  lockHolder?: RemoteLockHolder,
  host: string = hostname(),
): Record<string, string> {
  // overlayEnvironment applies the snapshot denylist, which covers
  // TRACEPARENT and TRACESTATE, so it drops any an orchestrator ships.
  const env = stripInheritedTraceContext(
    overlayEnvironment(workerEnv, snapshot),
  );
  // Both set directly, since the denylisted overlay would drop them: the
  // lock holder goes into SWAMP_* variables, and traceHeadersToEnv yields
  // only TRACEPARENT and TRACESTATE.
  return stripWorkerCredentials({
    ...withRemoteLockHolder(env, lockHolder, host),
    ...traceHeadersToEnv(traceHeaders),
  });
}

/**
 * clearEnv makes env the runner's whole environment; otherwise Deno merges it
 * over the worker's own and brings back the credentials and trace context that
 * were removed
 */
export function runnerSpawnOptions(
  args: string[],
  env: Record<string, string>,
): Deno.CommandOptions {
  return {
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env,
    clearEnv: true,
  };
}

async function handleDispatch(
  rawParams: unknown,
  run: RunningDispatch,
  options: DispatchHandlerOptions,
): Promise<DispatchResult> {
  let started: WorkerDispatchEvent | undefined;
  let finished = false;
  const start = performance.now();
  // the supervisor owns the scratch directory: a runner killed after a cancel
  // never reaches its own cleanup
  const scratchDir = await Deno.makeTempDir({
    prefix: `swamp-dispatch-${
      DispatchParamsSchema.parse(rawParams).dispatchId.slice(0, 8)
    }-`,
  });
  try {
    return await runDispatch(rawParams, run, {
      ...options,
      onDispatch: (event) => {
        if (event.kind === "dispatch_started") started = event;
        else finished = true;
        options.onDispatch?.(event);
      },
    }, scratchDir);
  } catch (error) {
    // a dispatch that fails before its runner reports still finishes, so the
    // count of running dispatches stays exact
    if (started !== undefined && !finished) {
      options.onDispatch?.({
        kind: "dispatch_finished",
        dispatchId: started.dispatchId,
        modelType: started.modelType,
        methodName: started.methodName,
        status: "error",
        durationMs: performance.now() - start,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    await Deno.remove(scratchDir, { recursive: true }).catch(() => {});
  }
}

async function runDispatch(
  rawParams: unknown,
  run: RunningDispatch,
  options: DispatchHandlerOptions,
  scratchDir: string,
): Promise<DispatchResult> {
  const params = DispatchParamsSchema.parse(rawParams);
  const execution = params.execution;
  const start = performance.now();

  logger.info(
    "Dispatch {dispatchId} started: {modelType}.{methodName}",
    {
      dispatchId: params.dispatchId,
      modelType: execution.modelType,
      methodName: execution.methodName,
    },
  );
  options.onDispatch?.({
    kind: "dispatch_started",
    dispatchId: params.dispatchId,
    modelType: execution.modelType,
    methodName: execution.methodName,
    workflowName: params.step?.workflowName,
    stepName: params.step?.stepName,
  });

  const spawnEnv = buildRunnerEnvironment(
    Deno.env.toObject(),
    params.environmentSnapshot,
    injectTraceContext(),
    params.lockHolder,
  );

  const rawParams2 = rawParams as Record<string, unknown>;
  const dispatchCredential = rawParams2.dispatchCredential as
    | string
    | undefined;
  const bootstrapParams = buildRunnerBootstrapParams(
    params,
    dispatchCredential,
    options,
    scratchDir,
  );

  const runnerCmd = options.runnerCommand ?? deriveRunnerCommand();
  const child = new Deno.Command(
    runnerCmd.cmd,
    runnerSpawnOptions(runnerCmd.args, spawnEnv),
  ).spawn();

  const childTransport = new StdioTransport(child.stdin);
  const childChannel = new RpcChannel(childTransport);
  const cancelController = new AbortController();

  bridgeCapabilityVerbs({
    childChannel,
    orchestratorChannel: options.channel,
    reattached: run.resumable ? run.orchestrator : undefined,
    dispatchId: params.dispatchId,
    signal: cancelController.signal,
  });

  childChannel.register("runner.event", (eventParams: unknown) => {
    const p = eventParams as { event: Record<string, unknown> };
    run.stream({ kind: "method_event", event: p.event });
    return Promise.resolve({});
  });
  // the runner's own report that arguments passed their schema; method events
  // travel inside method_event, so they cannot pass for it
  childChannel.register(RUNNER_ARGUMENTS_VALIDATED, () => {
    run.stream({ kind: ARGUMENTS_VALIDATED_EVENT });
    return Promise.resolve({});
  });

  // Start reading from the child's stdout and stderr BEFORE sending
  // the bootstrap frame. If the child responds before the supervisor
  // starts reading, the pipe buffer fills and both sides deadlock.
  const resultBox: { value: DispatchResult | null } = { value: null };
  const readerDone = createStdioReader(
    child.stdout,
    (data) => {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (parsed.type === "runner.result") {
        resultBox.value = parsed.result as DispatchResult;
      } else {
        childChannel.handleRaw(data);
      }
    },
    () => {
      childChannel.close("child stdout closed");
    },
  );

  const stderrChunks: Uint8Array[] = [];
  const stderrDone = (async () => {
    const reader = child.stderr.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      stderrChunks.push(new Uint8Array(value));
    }
    reader.releaseLock();
  })();

  childTransport.send(JSON.stringify(bootstrapParams));

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onCancel = () => {
    cancelController.abort();
    // Try cooperative cancel; force-kill after the grace period
    // regardless of whether the cooperative path succeeded.
    childChannel.call("runner.cancel", {}, {
      timeoutMs: RUNNER_CANCEL_GRACE_MS,
    }).catch(() => {});
    killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    }, RUNNER_CANCEL_GRACE_MS);
  };
  run.signal.addEventListener("abort", onCancel, { once: true });
  run.onResumed(() => {
    childChannel.call(RUNNER_RECONNECTED, {}).catch((error: unknown) => {
      logger.debug("Could not tell the runner of the reconnect: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  try {
    const status = await child.status;
    await readerDone.catch(() => {});
    await stderrDone.catch(() => {});

    const durationMs = performance.now() - start;

    if (stderrChunks.length > 0) {
      const stderr = new TextDecoder().decode(concatChunks(stderrChunks))
        .trim();
      for (const line of stderr ? stderr.split("\n") : []) {
        logger.debug("Runner [{dispatchId}]: {line}", {
          dispatchId: params.dispatchId,
          line,
        });
      }
    }

    const result = resultBox.value;
    if (result) {
      const statusStr = result.status === "success" ? "succeeded" : "failed";
      logger.info(
        "Dispatch {dispatchId} finished: {modelType}.{methodName} {status} in {durationMs}ms",
        {
          dispatchId: params.dispatchId,
          modelType: execution.modelType,
          methodName: execution.methodName,
          status: statusStr,
          durationMs: Math.round(durationMs),
        },
      );
      options.onDispatch?.({
        kind: "dispatch_finished",
        dispatchId: params.dispatchId,
        modelType: execution.modelType,
        methodName: execution.methodName,
        status: result.status,
        durationMs,
        error: result.error,
      });
      return result;
    }

    const message = status.success
      ? "Runner exited without sending a result"
      : `Runner crashed with exit code ${status.code}`;

    logger.warn("Dispatch {dispatchId} failed: {error}", {
      dispatchId: params.dispatchId,
      error: message,
    });
    options.onDispatch?.({
      kind: "dispatch_finished",
      dispatchId: params.dispatchId,
      modelType: execution.modelType,
      methodName: execution.methodName,
      status: "error",
      durationMs,
      error: message,
    });
    return {
      status: "error",
      error: message,
      outputs: [],
      logs: [],
      durationMs,
    };
  } finally {
    run.signal.removeEventListener("abort", onCancel);
    if (killTimer !== undefined) clearTimeout(killTimer);
    childTransport.close();
  }
}

export function deriveRunnerCommand(): { cmd: string; args: string[] } {
  const execPath = Deno.execPath();
  const base = basename(execPath);
  if (base === "deno" || base === "deno.exe") {
    const entryPoint = fromFileUrl(
      new URL(
        "../cli/commands/worker_exec_dispatch_entry.ts",
        import.meta.url,
      ),
    );
    return {
      cmd: execPath,
      args: [
        "run",
        "--unstable-bundle",
        "--allow-read",
        "--allow-write",
        "--allow-env",
        "--allow-run",
        "--allow-net",
        "--allow-sys",
        entryPoint,
      ],
    };
  }
  return { cmd: execPath, args: ["worker", "exec-dispatch"] };
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
