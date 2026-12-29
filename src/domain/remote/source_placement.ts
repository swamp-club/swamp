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

import {
  hasPlacement,
  type SchedulableWorker,
  type StepPlacement,
  unmetPlacement,
} from "./scheduler.ts";

/** where an event source may run; one with none of these runs in serve */
export type SourcePlacement = Readonly<
  Pick<StepPlacement, "target" | "labels" | "platform">
>;

export interface SourceCandidate {
  readonly name: string;
  readonly instanceUuid: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly platform: string;
  readonly arch: string;
  readonly status: SchedulableWorker["status"];
  readonly connected: boolean;
  /** it declared that it runs event sources */
  readonly runsEventSources: boolean;
}

export function isPlaced(placement: SourcePlacement): boolean {
  return hasPlacement(placement);
}

function matches(
  placement: SourcePlacement,
  worker: SourceCandidate,
): boolean {
  // not the instance id, which a step's target matches too: a worker sends its
  // own, so any token holder could claim the source and its secrets
  if (placement.target !== undefined) return worker.name === placement.target;
  return unmetPlacement(placement, {
    ...worker,
    labels: { ...worker.labels },
    capacity: 1,
    activeDispatchIds: [],
  }) === null;
}

/**
 * the worker with the fewest sources, then by name. One the source last failed
 * on is taken only when no other qualifies
 */
export function chooseSourceWorker<W extends SourceCandidate>(
  placement: SourcePlacement,
  candidates: readonly W[],
  options: {
    readonly sourcesOn: (worker: string) => number;
    readonly lastFailedOn?: string;
  },
): W | undefined {
  const rank = (worker: W) => worker.name === options.lastFailedOn ? 1 : 0;
  return candidates
    .filter((worker) =>
      worker.connected && worker.runsEventSources &&
      worker.status !== "unverified" && worker.status !== "draining" &&
      matches(placement, worker)
    )
    .sort((a, b) =>
      rank(a) - rank(b) ||
      options.sourcesOn(a.name) - options.sourcesOn(b.name) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    )[0];
}
