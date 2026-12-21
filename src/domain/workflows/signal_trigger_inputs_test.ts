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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { signalTriggerInputs } from "./signal_trigger_inputs.ts";
import { Workflow } from "./workflow.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import type { JsonSchemaProperty } from "../definitions/definition.ts";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";

function workflow(
  scope: string | undefined,
  properties: Record<string, JsonSchemaProperty>,
  required: string[] = [],
): Workflow {
  return Workflow.create({
    name: "on-pr",
    inputs: { required, properties },
    trigger: {
      signal: {
        key: "pr-opened",
        ...(scope !== undefined ? { scope } : {}),
        inputs: { title: "${{ signal.payload.title }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "build", task: StepTask.model("m", "run") })],
    })],
  });
}

Deno.test("signalTriggerInputs: maps the payload and sets the scope input from the signal's scope", async () => {
  const mapped = await signalTriggerInputs(
    workflow("pr", { pr: { type: "string" }, title: { type: "string" } }, [
      "pr",
      "title",
    ]),
    { key: "pr-opened", scope: "PR-7", payload: { title: "Fix" } },
    new CelEvaluator(),
  );
  assert(mapped.valid);
  assertEquals(mapped.inputs, { title: "Fix", pr: "PR-7" });
});

Deno.test("signalTriggerInputs: a mapping that cannot read the payload is refused without quoting the mapping", async () => {
  const mapped = await signalTriggerInputs(
    workflow(undefined, { title: { type: "string" } }),
    { key: "pr-opened", payload: { other: 1 } },
    new CelEvaluator(),
  );
  assert(!mapped.valid);
  assertEquals(mapped.errors.length, 1);
  assertEquals(mapped.errors[0].path, "payload");
  assertEquals(mapped.errors[0].message.includes("signal.payload"), false);
});

Deno.test("signalTriggerInputs: a scope input named __proto__ is set as an own input, never on the prototype", async () => {
  const mapped = await signalTriggerInputs(
    workflow("__proto__", {
      ["__proto__"]: { type: "string" },
      title: { type: "string" },
    }),
    { key: "pr-opened", scope: "PR-7", payload: { title: "Fix" } },
    new CelEvaluator(),
  );
  assert(mapped.valid, JSON.stringify(mapped));
  assertEquals(
    Object.getOwnPropertyDescriptor(mapped.inputs, "__proto__")?.value,
    "PR-7",
  );
  assertEquals(Object.getPrototypeOf(mapped.inputs), Object.prototype);
});

Deno.test("signalTriggerInputs: the mapped inputs are checked as the run checks them", async () => {
  const mapped = await signalTriggerInputs(
    workflow(undefined, { title: { type: "integer" } }),
    { key: "pr-opened", payload: { title: "not a number" } },
    new CelEvaluator(),
  );
  assertEquals(mapped.valid, false);
});

Deno.test("signalTriggerInputs: a workflow with no signal trigger is a programming error", async () => {
  const plain = Workflow.create({
    name: "plain",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "build", task: StepTask.model("m", "run") })],
    })],
  });
  await assertRejects(() =>
    signalTriggerInputs(
      plain,
      { key: "pr-opened", payload: {} },
      new CelEvaluator(),
    )
  );
});
