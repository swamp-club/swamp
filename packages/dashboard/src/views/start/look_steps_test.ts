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
import type { ActiveRun } from "./agent_activity.ts";
import { furthestRunning, laterStep, lookSteps } from "./look_steps.ts";

const method = (methodName: string, elapsedMs = 0): ActiveRun => ({
  runKind: "model_method",
  modelType: "@swamp/agent-sessions",
  methodName,
  workflowName: null,
  elapsedMs,
});
const readers = (elapsedMs = 0): ActiveRun => ({
  runKind: "workflow",
  modelType: null,
  methodName: null,
  workflowName: "@swamp/agent-sessions/swampify-understand",
  elapsedMs,
});

const base = {
  assessed: null,
  offered: false,
  runs: [] as ActiveRun[],
  now: 10_000,
  runsReadAt: 10_000,
};

const states = (steps: ReturnType<typeof lookSteps>) =>
  steps.map((s) => `${s.id}:${s.state}`).join(" ");

Deno.test("lookSteps: before anything runs, the agent is getting ready", () => {
  assertEquals(
    states(lookSteps(base)),
    "ready:now import:todo assess:todo readers:todo offer:todo",
  );
});

Deno.test("lookSteps: a running import is the step under way, timed", () => {
  const steps = lookSteps({
    ...base,
    now: 13_000,
    runs: [method("import", 40_000)],
  });
  assertEquals(
    states(steps),
    "ready:done import:now assess:todo readers:todo offer:todo",
  );
  assertEquals(steps[1].elapsed, "43s");
});

Deno.test("lookSteps: between runs, the step after the one last seen running is under way", () => {
  assertEquals(
    states(lookSteps({ ...base, furthest: "import" })),
    "ready:done import:done assess:now readers:todo offer:todo",
  );
});

Deno.test("lookSteps: once assessed, the readers are next, with the count and their usual time", () => {
  const steps = lookSteps({ ...base, assessed: 240 });
  assertEquals(
    states(steps),
    "ready:done import:done assess:done readers:now offer:todo",
  );
  assertEquals(steps[2].detail, "Found 100 or more things that repeat");
  assertEquals(steps[3].usual, "usually 2–3 min");
});

Deno.test("lookSteps: the readers' workflow is the step under way, timed", () => {
  const steps = lookSteps({ ...base, assessed: 12, runs: [readers(90_000)] });
  assertEquals(steps[3].state, "now");
  assertEquals(steps[3].elapsed, "1m 30s");
  assertEquals(steps[2].detail, "Found 12 things that repeat");
});

Deno.test("lookSteps: an offer makes every step done", () => {
  assertEquals(
    states(lookSteps({ ...base, assessed: 12, offered: true })),
    "ready:done import:done assess:done readers:done offer:done",
  );
});

Deno.test("lookSteps: runs that are not Swampify's change nothing", () => {
  assertEquals(
    states(lookSteps({
      ...base,
      runs: [{ ...method("import"), modelType: "@swamp/git" }],
    })),
    "ready:now import:todo assess:todo readers:todo offer:todo",
  );
});

Deno.test("furthestRunning and laterStep: the furthest step only moves forward", () => {
  assertEquals(furthestRunning([method("assess"), method("import")]), "assess");
  assertEquals(furthestRunning([]), null);
  assertEquals(laterStep("assess", "import"), "assess");
  assertEquals(laterStep(null, "import"), "import");
  assertEquals(laterStep("readers", null), "readers");
});

Deno.test("lookSteps: a step running as several batches is timed from the earliest", () => {
  const steps = lookSteps({
    ...base,
    assessed: 12,
    runs: [readers(20_000), readers(57_000), readers(40_000)],
  });
  assertEquals(steps[3].elapsed, "57s");
});
