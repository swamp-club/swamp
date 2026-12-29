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
import { Workflow } from "../workflows/workflow.ts";
import type { StepTaskData } from "../workflows/step_task.ts";
import {
  type NamedItem,
  namedStepReferences,
  type ReferenceTargets,
  type StepReference,
} from "./step_references.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

type Field = StepReference["field"];

const FIELDS: readonly Field[] = [
  "modelIdOrName",
  "modelName",
  "workflowIdOrName",
];

function task(field: Field, value: string): StepTaskData {
  switch (field) {
    case "modelIdOrName":
      return { type: "model_method", modelIdOrName: value, methodName: "run" };
    case "modelName":
      return {
        type: "model_method",
        modelType: "command/shell",
        modelName: value,
        methodName: "run",
      };
    case "workflowIdOrName":
      return { type: "workflow", workflowIdOrName: value };
  }
}

function targets(field: Field, items: NamedItem[]): ReferenceTargets {
  return field === "workflowIdOrName"
    ? { behaviors: [], workflows: items }
    : { behaviors: items, workflows: [] };
}

function resolve(field: Field, value: string, items: NamedItem[]) {
  const workflow = Workflow.fromData({
    id: crypto.randomUUID(),
    name: "release",
    inputs: undefined,
    jobs: [{ name: "j", steps: [{ name: "s", task: task(field, value) }] }],
  });
  return namedStepReferences(workflow.toData(), targets(field, items));
}

function reference(field: Field, value: string): StepReference {
  return { job: "j", step: "s", field, value };
}

function resolvedTo(field: Field, value: string, items: NamedItem[]) {
  const result = resolve(field, value, items);
  return result.ok
    ? (result.workflow.jobs[0].steps[0].task as Record<string, unknown>)[field]
    : undefined;
}

function refusal(field: Field, value: string, items: NamedItem[]) {
  const result = resolve(field, value, items);
  return result.ok ? undefined : result.unresolved;
}

for (const field of FIELDS) {
  Deno.test(`namedStepReferences: ${field} replaces a literal id with the item's name`, () => {
    assertEquals(resolvedTo(field, ID, [{ id: ID, name: "edge" }]), "edge");
  });

  Deno.test(`namedStepReferences: ${field} keeps a name, known or not`, () => {
    assertEquals(resolvedTo(field, "edge", [{ id: ID, name: "edge" }]), "edge");
    assertEquals(resolvedTo(field, "edge", []), "edge");
  });

  Deno.test(`namedStepReferences: ${field} takes a name shaped like an id before an id`, () => {
    const items = [{ id: ID, name: "edge" }, {
      id: crypto.randomUUID(),
      name: ID,
    }];
    assertEquals(resolvedTo(field, ID, items), ID);
  });

  Deno.test(`namedStepReferences: ${field} refuses an id no item holds`, () => {
    assertEquals(refusal(field, ID, []), [
      { ...reference(field, ID), reason: "not_found" },
    ]);
  });

  Deno.test(`namedStepReferences: ${field} refuses an id or a name several items hold`, () => {
    const ambiguous = [
      { ...reference(field, ID), reason: "ambiguous" as const },
    ];
    assertEquals(
      refusal(field, ID, [{ id: ID, name: "a" }, { id: ID, name: "b" }]),
      ambiguous,
    );
    assertEquals(
      refusal(field, ID, [
        { id: ID, name: "a" },
        { id: crypto.randomUUID(), name: "a" },
      ]),
      ambiguous,
    );
  });

  Deno.test(`namedStepReferences: ${field} refuses an item whose name is an expression`, () => {
    assertEquals(
      refusal(field, ID, [{ id: ID, name: "${{ inputs.x }}" }]),
      [{ ...reference(field, ID), reason: "unusable_name" }],
    );
  });

  Deno.test(`namedStepReferences: ${field} keeps and reports an expression`, () => {
    const value = "${{ inputs.target }}";
    const result = resolve(field, value, [{ id: ID, name: "edge" }]);
    assertEquals(result.ok && result.computed, [reference(field, value)]);
    assertEquals(resolvedTo(field, value, []), value);
  });
}

Deno.test("namedStepReferences: a behavior id does not resolve to a workflow", () => {
  const workflow = Workflow.fromData({
    id: crypto.randomUUID(),
    name: "release",
    inputs: undefined,
    jobs: [{
      name: "j",
      steps: [{ name: "s", task: task("modelIdOrName", ID) }],
    }],
  });
  const result = namedStepReferences(workflow.toData(), {
    behaviors: [],
    workflows: [{ id: ID, name: "edge" }],
  });
  assertEquals(result.ok, false);
});

Deno.test("namedStepReferences: lists every reference at fault", () => {
  const data = Workflow.fromData({
    id: crypto.randomUUID(),
    name: "release",
    inputs: undefined,
    jobs: [{
      name: "j",
      steps: [
        { name: "one", task: task("modelIdOrName", ID) },
        { name: "two", task: task("workflowIdOrName", ID) },
        { name: "three", task: { type: "manual_approval", prompt: "ok?" } },
      ],
    }],
  }).toData();
  const result = namedStepReferences(data, { behaviors: [], workflows: [] });
  assertEquals(
    result.ok ? [] : result.unresolved.map((r) => r.step),
    ["one", "two"],
  );
});

Deno.test("namedStepReferences: leaves the workflow it was given alone", () => {
  const data = Workflow.fromData({
    id: crypto.randomUUID(),
    name: "release",
    inputs: undefined,
    jobs: [{
      name: "j",
      steps: [{ name: "s", task: task("workflowIdOrName", ID) }],
    }],
  }).toData();
  const before = structuredClone(data);
  const result = namedStepReferences(data, {
    behaviors: [],
    workflows: [{ id: ID, name: "edge" }],
  });
  assertEquals(result.ok, true);
  assertEquals(data, before);
});
