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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { containsExpression } from "../expressions/expression_parser.ts";
import { isUuid } from "../models/model_lookup.ts";
import type { StepTaskData } from "../workflows/step_task.ts";
import { Workflow } from "../workflows/workflow.ts";
import { type NamedItem, namedStepReferences } from "./step_references.ts";

const IDS = [
  "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d",
  "7b1d9e64-2c3f-4a5b-8e6d-1f2a3b4c5d6e",
  "c2a4e6f8-1b3d-4c5e-9f70-8a9b0c1d2e3f",
];
const NAMES = ["edge", "core", IDS[0], "${{ inputs.x }}"];

const arbItems: fc.Arbitrary<NamedItem[]> = fc.array(
  fc.record({
    id: fc.constantFrom(...IDS),
    name: fc.constantFrom(...NAMES),
  }),
  { maxLength: 4 },
);

const arbValue = fc.constantFrom(...IDS, ...NAMES, "unknown");

const arbTask: fc.Arbitrary<StepTaskData> = fc.oneof(
  arbValue.map((value) => ({
    type: "model_method" as const,
    modelIdOrName: value,
    methodName: "run",
  })),
  arbValue.map((value) => ({
    type: "model_method" as const,
    modelType: "command/shell",
    modelName: value,
    methodName: "run",
  })),
  arbValue.map((value) => ({
    type: "workflow" as const,
    workflowIdOrName: value,
  })),
);

const arbWorkflow = fc.array(arbTask, { minLength: 1, maxLength: 4 }).map((
  tasks,
) =>
  Workflow.fromData({
    id: IDS[0],
    name: "release",
    inputs: undefined,
    jobs: [{
      name: "j",
      steps: tasks.map((task, i) => ({ name: `s${i}`, task })),
    }],
  }).toData()
);

const arbTargets = fc.record({ behaviors: arbItems, workflows: arbItems });

Deno.test("namedStepReferences property: resolving a resolved workflow changes nothing", () => {
  fc.assert(fc.property(arbWorkflow, arbTargets, (workflow, targets) => {
    const once = namedStepReferences(workflow, targets);
    if (!once.ok) return;
    const twice = namedStepReferences(once.workflow, targets);
    assert(twice.ok);
    assertEquals(twice.workflow, once.workflow);
    assertEquals(twice.computed, once.computed);
  }));
});

Deno.test("namedStepReferences property: every reference becomes a name, is computed, or refuses the workflow", () => {
  fc.assert(fc.property(arbWorkflow, arbTargets, (workflow, targets) => {
    const result = namedStepReferences(workflow, targets);
    if (!result.ok) {
      assert(result.unresolved.length > 0);
      for (const { value } of result.unresolved) assert(isUuid(value));
      return;
    }
    for (const step of result.workflow.jobs[0].steps) {
      const task = step.task;
      const [value, items] = task.type === "workflow"
        ? [task.workflowIdOrName, targets.workflows]
        : task.type === "model_method"
        ? [task.modelIdOrName ?? task.modelName ?? "", targets.behaviors]
        : ["", []];
      assertEquals(
        containsExpression(value),
        result.computed.some((r) => r.step === step.name),
      );
      if (isUuid(value)) assert(items.some((item) => item.name === value));
    }
  }));
});
