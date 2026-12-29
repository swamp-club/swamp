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

import { describePlacement } from "../../domain/remote/scheduler.ts";
import {
  chooseSourceWorker,
  isPlaced,
  type SourcePlacement,
} from "../../domain/remote/source_placement.ts";
import { WorkerMethod } from "../../domain/remote/protocol.ts";
import type { RpcChannel } from "../../domain/remote/rpc_channel.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { BundleRegistry } from "../bundle_registry.ts";
import { messageOf } from "../extension_config.ts";
import type { SourceRuns } from "../source_runs.ts";
import type { SourceWorker } from "../worker_gateway.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";
import type { EventSourcePlacement } from "./worker_event_source.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

export interface SourcePlacementsDeps {
  readonly gateway: {
    sourceCandidates(): readonly SourceWorker[];
    sourceChannel(worker: string): RpcChannel;
    sourceStarted(
      run: { worker: string; instanceUuid: string; source: string },
    ): () => void;
  };
  readonly runs: SourceRuns;
  readonly bundles: BundleRegistry;
  /** how long a source waits for a worker that left without ending it */
  readonly holdMs: number;
  readonly now: () => number;
}

export type SourcePlace =
  | { readonly kind: "serve" }
  | {
    readonly kind: "worker";
    readonly placement: EventSourcePlacement;
    /** once the run is over, or was never started */
    readonly release: () => void;
  }
  | { readonly kind: "waiting"; readonly waitingFor: string };

interface Assignment {
  readonly worker: string;
  readonly instanceUuid: string;
  /** its token lost its authority, so nothing it still runs counts */
  removed: boolean;
}

interface Hold {
  readonly worker: string;
  readonly instanceUuid: string;
  readonly until: number;
  /** the connection the worker was asked on */
  asked?: RpcChannel;
}

/**
 * which worker each source is on. A source has one place at a time, and none
 * while a worker that left may still be running it
 */
export class SourcePlacements {
  readonly #deps: SourcePlacementsDeps;
  readonly #assigned = new Map<string, Assignment>();
  readonly #holds = new Map<string, Hold>();

  constructor(deps: SourcePlacementsDeps) {
    this.#deps = deps;
  }

  /** chosen and taken in one turn, so sources that start together spread out */
  take(
    entry: Pick<EventSourceConfigEntry, "name" | keyof SourcePlacement>,
    options: { readonly lastFailedOn?: string } = {},
  ): SourcePlace {
    const { name } = entry;
    const hold = this.#holdOn(name);
    if (hold !== undefined) {
      return {
        kind: "waiting",
        waitingFor:
          `worker '${hold.worker}' to say that the source's last run there has ended`,
      };
    }
    if (this.#assigned.has(name)) {
      return { kind: "waiting", waitingFor: "the source's last run to end" };
    }
    if (!isPlaced(entry)) return { kind: "serve" };
    const chosen = chooseSourceWorker(
      entry,
      this.#deps.gateway.sourceCandidates(),
      { sourcesOn: (worker) => this.#sourcesOn(worker), ...options },
    );
    if (chosen === undefined) {
      return {
        kind: "waiting",
        waitingFor: `a worker that runs event sources and matches ${
          describePlacement(entry)
        }`,
      };
    }
    const assignment: Assignment = {
      worker: chosen.name,
      instanceUuid: chosen.instanceUuid,
      removed: false,
    };
    this.#assigned.set(name, assignment);
    return {
      kind: "worker",
      placement: {
        worker: chosen.name,
        channel: () => {
          // one that restarted since may not match any more
          if (this.#instance(assignment) === undefined) {
            throw new Error("it left before the source could start");
          }
          return this.#deps.gateway.sourceChannel(chosen.name);
        },
        runs: this.#deps.runs,
        bundles: this.#deps.bundles,
        unconfirmed: () => this.#hold(name, assignment),
        started: () =>
          this.#deps.gateway.sourceStarted({
            worker: chosen.name,
            instanceUuid: chosen.instanceUuid,
            source: name,
          }),
      },
      release: () => {
        if (this.#assigned.get(name) === assignment) {
          this.#assigned.delete(name);
        }
      },
    };
  }

  /** a worker cut off for its token: its sources may start elsewhere at once */
  workerRemoved(
    { name, instanceUuid }: { name: string; instanceUuid: string },
  ): void {
    const isIts = (of: { worker: string; instanceUuid: string }) =>
      of.worker === name && of.instanceUuid === instanceUuid;
    for (const assignment of this.#assigned.values()) {
      if (isIts(assignment)) assignment.removed = true;
    }
    for (const [source, hold] of this.#holds) {
      if (isIts(hold)) this.#holds.delete(source);
    }
  }

  #instance(
    of: Pick<Assignment, "worker" | "instanceUuid">,
  ): SourceWorker | undefined {
    return this.#deps.gateway.sourceCandidates().find((worker) =>
      worker.name === of.worker && worker.instanceUuid === of.instanceUuid
    );
  }

  #sourcesOn(worker: string): number {
    return [...this.#assigned.values()].filter((a) => a.worker === worker)
      .length;
  }

  #hold(source: string, { worker, instanceUuid, removed }: Assignment): void {
    if (removed) return;
    this.#holds.set(source, {
      worker,
      instanceUuid,
      until: this.#deps.now() + this.#deps.holdMs,
    });
  }

  #holdOn(source: string): Hold | undefined {
    const hold = this.#holds.get(source);
    if (hold === undefined) return undefined;
    if (this.#deps.now() >= hold.until) {
      this.#holds.delete(source);
      return undefined;
    }
    this.#ask(source, hold);
    return hold;
  }

  /** a restarted worker is another instance, which knows nothing of the run */
  #ask(source: string, hold: Hold): void {
    const channel = this.#instance(hold)?.channel;
    if (!channel || channel === hold.asked) return;
    hold.asked = channel;
    channel.call(WorkerMethod.sourceSettled, { source }).then(() => {
      if (this.#holds.get(source) === hold) this.#holds.delete(source);
    }, (error: unknown) => {
      if (hold.asked === channel) hold.asked = undefined;
      logger.debug(
        "Worker {worker} did not say whether event source {source} ended: {error}",
        { worker: hold.worker, source, error: messageOf(error) },
      );
    });
  }
}
