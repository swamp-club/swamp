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

import { RemoteMethod } from "../domain/remote/protocol.ts";
import { observeExecutionWork } from "../domain/remote/observability.ts";
import {
  ChannelClosedError,
  DEFAULT_CALL_TIMEOUT_MS,
  type RpcChannel,
  type RpcHandlerContext,
} from "../domain/remote/rpc_channel.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { DISPATCH_HOLD_MS } from "./running_dispatches.ts";

const logger = getSwampLogger(["worker", "bridge"]);

/**
 * data-plane HTTP operations go directly from the child to the orchestrator,
 * not through the bridge
 */
const BRIDGED_VERBS: readonly string[] = [
  RemoteMethod.getData,
  RemoteMethod.queryData,
  RemoteMethod.listVersions,
  RemoteMethod.deleteData,
  RemoteMethod.resolveSecret,
  RemoteMethod.putSecret,
  RemoteMethod.readDefinition,
  RemoteMethod.readOutput,
  RemoteMethod.resolveModel,
  RemoteMethod.runModel,
] as const;

/** changes state on serve, so one cut off by a drop is never sent again */
const UNREPEATABLE_VERBS: ReadonlySet<string> = new Set([
  RemoteMethod.deleteData,
  RemoteMethod.putSecret,
  RemoteMethod.runModel,
]);

export interface RunnerBridgeOptions {
  childChannel: RpcChannel;
  orchestratorChannel: RpcChannel;
  /** the channel after a drop, once the worker is back; absent, a drop ends the call */
  reattached?: (signal: AbortSignal) => Promise<RpcChannel>;
  dispatchId: string;
  signal: AbortSignal;
  onChildStream?: (event: unknown) => void;
}

/** longer than a worker's pings take to find its connection dead, so a drop is not a timeout */
export const RESUMABLE_CALL_TIMEOUT_MS = 60_000;

/**
 * the runner's own limit: an attempt, the hold and one more attempt, since only
 * the bridge can tell a stalled call from one waiting out a drop
 */
export const RUNNER_CALL_TIMEOUT_MS = 2 * RESUMABLE_CALL_TIMEOUT_MS +
  DISPATCH_HOLD_MS;

export function bridgeCapabilityVerbs(
  options: RunnerBridgeOptions,
): void {
  const { childChannel, dispatchId, signal } = options;

  for (const verb of BRIDGED_VERBS) {
    childChannel.register(
      verb,
      async (params: unknown, ctx: RpcHandlerContext) => {
        const start = performance.now();
        logger.debug(
          "Bridging {verb} to orchestrator [{dispatchId}] (request {requestId})",
          { verb, dispatchId, requestId: ctx.requestId },
        );
        const combinedSignal = AbortSignal.any([signal, ctx.signal]);
        const { dispatchId: _childDispatchId, ...childParams } =
          params as Record<string, unknown>;
        const wrapped = { ...childParams, dispatchId };
        try {
          const result = await observeExecutionWork("rpc.server", {
            "swamp.rpc.request_id": ctx.requestId,
            "swamp.dispatch.id": dispatchId,
          }, (observation) => {
            ctx.responseTrace = observation.carrier;
            return callAcrossDrops(
              options,
              verb,
              combinedSignal,
              (channel) =>
                channel.call(verb, wrapped, {
                  signal: combinedSignal,
                  // a nested run lasts as long as its method; a dead child still
                  // cancels it, since closing its channel aborts ctx.signal
                  timeoutMs: verb === RemoteMethod.runModel
                    ? null
                    : options.reattached
                    ? RESUMABLE_CALL_TIMEOUT_MS
                    : DEFAULT_CALL_TIMEOUT_MS,
                  onStream: options.onChildStream
                    ? (event) => options.onChildStream!(event)
                    : undefined,
                }),
            );
          }, ctx.trace);
          const elapsedMs = Math.round(performance.now() - start);
          logger.debug(
            "Bridge {verb} completed in {elapsedMs}ms [{dispatchId}] (request {requestId})",
            { verb, elapsedMs, dispatchId, requestId: ctx.requestId },
          );
          return result;
        } catch (error) {
          const elapsedMs = Math.round(performance.now() - start);
          const message = error instanceof Error
            ? error.message
            : String(error);
          if (
            error instanceof DOMException && error.name === "TimeoutError"
          ) {
            logger.error(
              "Bridge {verb} timed out after {elapsedMs}ms [{dispatchId}] (request {requestId}): {error}",
              {
                verb,
                elapsedMs,
                dispatchId,
                requestId: ctx.requestId,
                error: message,
              },
            );
          } else {
            logger.warn(
              "Bridge {verb} failed after {elapsedMs}ms [{dispatchId}] (request {requestId}): {error}",
              {
                verb,
                elapsedMs,
                dispatchId,
                requestId: ctx.requestId,
                error: message,
              },
            );
          }
          throw error;
        }
      },
    );
  }
}

async function callAcrossDrops(
  options: RunnerBridgeOptions,
  verb: string,
  signal: AbortSignal,
  send: (channel: RpcChannel) => Promise<unknown>,
): Promise<unknown> {
  const { reattached } = options;
  if (reattached === undefined) return await send(options.orchestratorChannel);
  while (true) {
    const channel = await reattached(signal);
    try {
      return await send(channel);
    } catch (error) {
      if (!(error instanceof ChannelClosedError)) throw error;
      if (UNREPEATABLE_VERBS.has(verb)) {
        throw new Error(
          `The worker lost its connection to serve during ${
            verb.replace("capability.", "")
          }(), so ` +
            `whether it took effect is unknown; it was not sent again. Check ` +
            `its effect before running the step again`,
          { cause: error },
        );
      }
    }
  }
}

export { BRIDGED_VERBS };
