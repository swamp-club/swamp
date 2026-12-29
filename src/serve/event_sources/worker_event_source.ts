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
  EventSourceRunContext,
} from "../../domain/event_sources/event_source.ts";
import {
  type RunSourceParams,
  type RunSourceResult,
  RunSourceResultSchema,
  type SourceConfigResponse,
  WorkerMethod,
} from "../../domain/remote/protocol.ts";
import type { RpcChannel } from "../../domain/remote/rpc_channel.ts";
import { parseUntrusted } from "../../domain/untrusted_parse.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { BundleRegistry } from "../bundle_registry.ts";
import type { SourceRuns } from "../source_runs.ts";
import { messageOf } from "../extension_config.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

/** the worker a source runs on, instead of in serve */
export interface EventSourcePlacement {
  readonly worker: string;
  /** the worker's connection now; throws when it cannot take a source */
  readonly channel: () => RpcChannel;
  readonly runs: SourceRuns;
  readonly bundles: BundleRegistry;
}

export interface WorkerEventSourceOptions {
  /** serve.yaml's name for the source */
  readonly name: string;
  readonly type: string;
  readonly placement: EventSourcePlacement;
  readonly bundleFingerprint: string;
  /** the config as it was written, with its references read */
  readonly config: SourceConfigResponse;
}

/** stands in for a source whose create and run happen on a worker */
export class WorkerEventSource implements EventSource {
  readonly #options: WorkerEventSourceOptions;

  constructor(options: WorkerEventSourceOptions) {
    this.#options = options;
  }

  async run({ emit, signal }: EventSourceRunContext): Promise<void> {
    if (signal.aborted) return;
    const { name, type, placement, bundleFingerprint, config } = this.#options;
    const { worker, runs } = placement;
    const channel = placement.channel();
    const run = runs.open({ worker, channel, bundleFingerprint, config, emit });
    const close = () => runs.close(run);
    // added before the call's own listener, so no emit counts once it cancels
    signal.addEventListener("abort", close, { once: true });
    let result: RunSourceResult;
    try {
      const params: RunSourceParams = {
        runId: run.id,
        source: name,
        type,
        bundleFingerprint,
        credential: run.credential,
      };
      const answer = parseUntrusted(
        RunSourceResultSchema,
        await channel.call(WorkerMethod.runSource, params, {
          timeoutMs: null,
          signal,
          waitForPeerOnCancel: true,
        }),
      );
      result = answer.success
        ? answer.data
        : { status: "failed", error: "its answer was out of form" };
    } catch (error) {
      if (signal.aborted) {
        logger.debug(
          "Event source {source} on worker {worker} ended without an answer: {error}",
          { source: name, worker, error: messageOf(error) },
        );
        return;
      }
      result = { status: "failed", error: messageOf(error) };
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
    if (result.status === "failed" && !signal.aborted) {
      throw new Error(`on worker '${worker}': ${result.error}`);
    }
  }
}
