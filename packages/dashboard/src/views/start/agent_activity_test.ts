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

import { assertEquals } from "@std/assert";
import {
  type ActiveRun,
  type AgentActivity,
  agentActivity,
  describeRun,
  formatElapsed,
  QUIET_AFTER_MS,
} from "./agent_activity.ts";

const method = (
  modelType: string,
  methodName: string,
  elapsedMs = 0,
): ActiveRun => ({
  runKind: "model_method",
  modelType,
  methodName,
  workflowName: null,
  elapsedMs,
});

const base = {
  name: "Claude Code",
  now: 100_000,
  asking: false,
  lastOutputAt: 99_000,
  workingSince: 88_000,
  runs: [] as ActiveRun[],
  runsReadAt: 100_000,
};

Deno.test("formatElapsed: seconds, then minutes and seconds", () => {
  assertEquals(formatElapsed(0), "0s");
  assertEquals(formatElapsed(42_900), "42s");
  assertEquals(formatElapsed(130_000), "2m 10s");
  assertEquals(formatElapsed(-5), "0s");
});

Deno.test("describeRun: names the Swampify steps in the page's words", () => {
  assertEquals(
    describeRun(method("@swamp/agent-sessions", "import")).label,
    "Reading your past sessions",
  );
  assertEquals(
    describeRun(method("@swamp/agent-sessions", "assess")).label,
    "Finding what repeats",
  );
  assertEquals(
    describeRun({
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: "@swamp/agent-sessions/swampify-understand",
      elapsedMs: 0,
    }),
    { label: "Reading example sessions", usual: "usually 2–3 min" },
  );
});

Deno.test("describeRun: any other run is named by its method and type", () => {
  assertEquals(
    describeRun(method("@swamp/git", "status")).label,
    "Running status on @swamp/git",
  );
  assertEquals(
    describeRun({
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: "nightly-check",
      elapsedMs: 0,
    }).label,
    "Running nightly-check",
  );
});

Deno.test("agentActivity: a swamp run names the step, timed from when it started", () => {
  assertEquals(
    agentActivity({
      ...base,
      now: 103_000,
      runs: [method("@swamp/agent-sessions", "import", 60_000)],
    }),
    { kind: "running", label: "Reading your past sessions", elapsed: "1m 3s" },
  );
});

Deno.test("agentActivity: a workflow names the step over the methods it runs", () => {
  const activity = agentActivity({
    ...base,
    runs: [
      method("@swamp/agent-runner", "run", 5_000),
      {
        runKind: "workflow",
        modelType: null,
        methodName: null,
        workflowName: "@swamp/agent-sessions/swampify-understand",
        elapsedMs: 90_000,
      },
    ],
  });
  assertEquals(
    activity.kind === "running" && activity.label,
    "Reading example sessions",
  );
});

Deno.test("agentActivity: a run is named even while the terminal is quiet", () => {
  assertEquals(
    agentActivity({
      ...base,
      lastOutputAt: 0,
      runs: [method("@swamp/agent-sessions", "assess", 1_000)],
    }).kind,
    "running",
  );
});

Deno.test("agentActivity: with no run, recent output is the agent thinking", () => {
  assertEquals(agentActivity(base), {
    kind: "working",
    label: "Claude Code is thinking",
    elapsed: "12s",
  });
});

Deno.test("agentActivity: with no run, silence past the limit asks whether it waits on you", () => {
  assertEquals(
    agentActivity({
      ...base,
      lastOutputAt: base.now - QUIET_AFTER_MS - 20_000,
    }),
    {
      kind: "quiet",
      label: "Waiting for you? Claude Code has been quiet for 40s.",
    },
  );
});

Deno.test("agentActivity: of several workflow runs at once, the earliest times the step", () => {
  const batch = (elapsedMs: number): ActiveRun => ({
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "@swamp/agent-sessions/swampify-understand",
    elapsedMs,
  });
  const activity = agentActivity({
    ...base,
    runs: [batch(26_000), batch(57_000), batch(40_000)],
  });
  assertEquals(activity.kind === "running" && activity.elapsed, "57s");
});

Deno.test("agentActivity: a question on screen is waiting for you, whatever else is happening", () => {
  const waiting: AgentActivity = {
    kind: "asking",
    label: "Claude Code is waiting for you",
  };
  assertEquals(agentActivity({ ...base, asking: true }), waiting);
  assertEquals(
    agentActivity({ ...base, asking: true, lastOutputAt: 0 }),
    waiting,
  );
  assertEquals(
    agentActivity({
      ...base,
      asking: true,
      runs: [method("@swamp/agent-sessions", "import", 60_000)],
    }),
    waiting,
  );
});
