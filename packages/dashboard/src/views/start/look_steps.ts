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

import { type ActiveRun, formatElapsed } from "./agent_activity.ts";

export type LookStepState = "done" | "now" | "todo";

export interface LookStep {
  readonly id: "ready" | "import" | "assess" | "readers" | "offer";
  readonly label: string;
  readonly state: LookStepState;
  /** how long its swamp run has gone, while one runs */
  readonly elapsed?: string;
  readonly usual?: string;
  readonly detail?: string;
}

const SWAMPIFY = "@swamp/agent-sessions";
const READERS = `${SWAMPIFY}/swampify-understand`;

const STEPS: ReadonlyArray<
  { id: LookStep["id"]; label: string; usual?: string }
> = [
  { id: "ready", label: "Getting ready" },
  { id: "import", label: "Reading your past sessions" },
  { id: "assess", label: "Finding what repeats" },
  {
    id: "readers",
    label: "Reading example sessions",
    usual: "usually 2–3 min",
  },
  { id: "offer", label: "Writing up the options" },
];

function stepOf(run: ActiveRun): LookStep["id"] | null {
  if (run.runKind === "workflow") {
    return run.workflowName === READERS ? "readers" : null;
  }
  if (run.modelType !== SWAMPIFY) return null;
  if (run.methodName === "import") return "import";
  if (run.methodName === "assess") return "assess";
  if (run.methodName === "offer") return "offer";
  return null;
}

/**
 * The steps of a Swampify look, from what the page already reads: the data
 * the look has written says what is done, and swamp's runs in progress say
 * what is happening now. Between runs, the step after the last one done is
 * the one under way.
 */
export function lookSteps(input: {
  /** candidates the assess step found, once it has run */
  readonly assessed: number | null;
  readonly offered: boolean;
  readonly runs: readonly ActiveRun[];
  readonly now: number;
  readonly runsReadAt: number;
  /** the furthest step this page has seen running */
  readonly furthest?: LookStep["id"] | null;
}): LookStep[] {
  const running = new Map<LookStep["id"], ActiveRun>();
  for (const run of input.runs) {
    const id = stepOf(run);
    // a step runs as several runs at once (reader batches); it began with the
    // earliest
    const seen = id === null ? undefined : running.get(id);
    if (id !== null && (seen === undefined || run.elapsedMs > seen.elapsedMs)) {
      running.set(id, run);
    }
  }
  const order = STEPS.map((s) => s.id);
  // a step is done once a later one has started or left its mark
  let reached = 0;
  for (const id of running.keys()) {
    reached = Math.max(reached, order.indexOf(id));
  }
  // a step seen running that runs no longer is done
  if (input.furthest) {
    const at = order.indexOf(input.furthest);
    reached = Math.max(reached, running.has(input.furthest) ? at : at + 1);
  }
  if (input.assessed !== null) {
    reached = Math.max(reached, order.indexOf("readers"));
  }
  if (input.offered) reached = order.length;
  return STEPS.map((step, i) => {
    const run = running.get(step.id);
    const state: LookStepState = run !== undefined
      ? "now"
      : i < reached
      ? "done"
      : i === reached
      ? "now"
      : "todo";
    const detail = step.id === "assess" && input.assessed !== null
      ? `Found ${
        input.assessed >= 100 ? "100 or more" : input.assessed
      } things that repeat`
      : undefined;
    return {
      id: step.id,
      label: step.label,
      state,
      ...(run !== undefined
        ? {
          elapsed: formatElapsed(
            run.elapsedMs + (input.now - input.runsReadAt),
          ),
        }
        : {}),
      ...(state === "now" && step.usual ? { usual: step.usual } : {}),
      ...(detail ? { detail } : {}),
    };
  });
}

/** the furthest look step among the runs in progress, if any */
export function furthestRunning(
  runs: readonly ActiveRun[],
): LookStep["id"] | null {
  let best = -1;
  for (const run of runs) {
    const id = stepOf(run);
    if (id !== null) best = Math.max(best, STEPS.findIndex((s) => s.id === id));
  }
  return best < 0 ? null : STEPS[best].id;
}

export function laterStep(
  a: LookStep["id"] | null,
  b: LookStep["id"] | null,
): LookStep["id"] | null {
  if (a === null) return b;
  if (b === null) return a;
  const order = STEPS.map((s) => s.id);
  return order.indexOf(a) >= order.indexOf(b) ? a : b;
}
