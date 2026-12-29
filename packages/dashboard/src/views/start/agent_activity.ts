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

/** no terminal output for this long reads as waiting, not working */
export const QUIET_AFTER_MS = 20_000;

/** a swamp run in progress, as `start.activity` reports it */
export interface ActiveRun {
  readonly runKind: "model_method" | "workflow";
  readonly modelType: string | null;
  readonly methodName: string | null;
  readonly workflowName: string | null;
  /** how long it had run when the server read it */
  readonly elapsedMs: number;
}

export type AgentActivity =
  | { kind: "asking"; label: string }
  | { kind: "running"; label: string; elapsed: string; usual?: string }
  | { kind: "working"; label: string; elapsed: string }
  | { kind: "quiet"; label: string };

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}

const SWAMPIFY = "@swamp/agent-sessions";

const SWAMPIFY_METHODS: Record<string, string> = {
  import: "Reading your past sessions",
  assess: "Finding what repeats",
  offer: "Writing up the options",
  pick: "Recording your pick",
  built: "Recording what was built",
  compare: "Comparing the costs",
};

const KNOWN_WORKFLOWS: Record<string, { label: string; usual?: string }> = {
  [`${SWAMPIFY}/swampify-understand`]: {
    label: "Reading example sessions",
    usual: "usually 2–3 min",
  },
};

/** what a swamp run is doing, in the page's words where it knows the run */
export function describeRun(
  run: ActiveRun,
): { label: string; usual?: string } {
  if (run.runKind === "workflow") {
    const name = run.workflowName ?? "a workflow";
    return KNOWN_WORKFLOWS[name] ?? { label: `Running ${name}` };
  }
  const method = run.methodName ?? "a method";
  if (run.modelType === SWAMPIFY && SWAMPIFY_METHODS[method]) {
    return { label: SWAMPIFY_METHODS[method] };
  }
  return {
    label: `Running ${method} on ${run.modelType ?? "a behavior"}`,
  };
}

/**
 * What the page says while the agent runs. A question on screen comes first:
 * tools still running beside it keep the terminal busy. Then a swamp run in
 * progress names the step; between runs the terminal decides: an agent at work
 * keeps redrawing its spinner, so silence means it has stopped, most often for
 * an answer.
 */
export function agentActivity(input: {
  name: string;
  now: number;
  /** a question is on the agent's screen */
  asking: boolean;
  lastOutputAt: number;
  workingSince: number;
  runs: readonly ActiveRun[];
  /** when the runs were read, on this clock */
  runsReadAt: number;
}): AgentActivity {
  const { name, now } = input;
  if (input.asking) {
    return { kind: "asking", label: `${name} is waiting for you` };
  }
  // a workflow's own steps run as methods, so a workflow names the step; of
  // several running at once (reader batches), the earliest began it
  const workflows = input.runs.filter((r) => r.runKind === "workflow");
  const run = workflows.length > 0
    ? workflows.reduce((a, b) => b.elapsedMs > a.elapsedMs ? b : a)
    : input.runs[0];
  if (run !== undefined) {
    const { label, usual } = describeRun(run);
    return {
      kind: "running",
      label,
      elapsed: formatElapsed(run.elapsedMs + (now - input.runsReadAt)),
      ...(usual ? { usual } : {}),
    };
  }
  const quietFor = now - input.lastOutputAt;
  if (quietFor >= QUIET_AFTER_MS) {
    return {
      kind: "quiet",
      label: `Waiting for you? ${name} has been quiet for ${
        formatElapsed(quietFor)
      }.`,
    };
  }
  return {
    kind: "working",
    label: `${name} is thinking`,
    elapsed: formatElapsed(now - input.workingSince),
  };
}
