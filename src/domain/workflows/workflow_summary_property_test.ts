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
import fc from "fast-check";
import { Workflow } from "./workflow.ts";
import {
  createWorkflowSummary,
  workflowSummaryFromData,
  workflowSummaryOf,
  workflowSummaryToData,
} from "./workflow_summary.ts";

const word = fc.tuple(
  fc.constantFrom("a", "b", "z"),
  fc.stringOf(fc.constantFrom("a", "b", "z", "-", "_", "/", "@", "."), {
    maxLength: 8,
  }),
).map(([first, rest]) => first + rest);

const expressionReference = fc.tuple(
  fc.string({ maxLength: 4 }),
  fc.constantFrom("inputs.m", "self.item", "steps.a.outputs.name", "env.X"),
  fc.string({ maxLength: 4 }),
).map(([before, expr, after]) =>
  `${before.replace(/[$}{]/g, "")}\${{ ${expr} }}${after.replace(/[$}{]/g, "")}`
);

const referenceTask = (reference: fc.Arbitrary<string>) =>
  fc.oneof(
    fc.record({
      type: fc.constant("model_method"),
      modelIdOrName: reference,
      methodName: word,
    }),
    fc.record({
      type: fc.constant("model_method"),
      modelType: reference,
      modelName: word,
      methodName: word,
    }),
    fc.record({
      type: fc.constant("workflow"),
      workflowIdOrName: reference,
    }),
  );

function workflowOf(tasks: Record<string, unknown>[]): Workflow {
  return Workflow.fromData(
    {
      id: crypto.randomUUID(),
      name: "w",
      version: 1,
      jobs: [{
        name: "main",
        steps: tasks.map((task, i) => ({ name: `s${i}`, task })),
      }],
    } as unknown as Parameters<typeof Workflow.fromData>[0],
  );
}

Deno.test("workflowSummaryOf: an expression in every reference field records no references", () => {
  fc.assert(
    fc.property(
      fc.array(referenceTask(expressionReference), {
        minLength: 1,
        maxLength: 6,
      }),
      (tasks) => {
        const summary = workflowSummaryOf(workflowOf(tasks));
        assertEquals(summary.references, {
          definitions: [],
          types: [],
          workflows: [],
        });
        assertEquals(summary.dynamicReferences, true);
        assertEquals(JSON.stringify(summary).includes("${{"), false);
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("workflowSummaryOf: static references are recorded and never mark the summary", () => {
  fc.assert(
    fc.property(
      fc.array(referenceTask(word), { minLength: 1, maxLength: 6 }),
      (tasks) => {
        const summary = workflowSummaryOf(workflowOf(tasks));
        const recorded = summary.references.definitions.length +
          summary.references.types.length +
          summary.references.workflows.length;
        assertEquals(summary.dynamicReferences, false);
        assertEquals(recorded > 0, true);
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("workflowSummaryFromData: any summary survives a JSON round trip unchanged", () => {
  fc.assert(
    fc.property(
      fc.record({
        id: fc.string(),
        name: fc.string(),
        description: fc.option(fc.string(), { nil: undefined }),
        tags: fc.dictionary(fc.string(), fc.string()),
        jobCount: fc.nat(),
        stepCount: fc.nat(),
        definitions: fc.array(fc.string(), { maxLength: 4 }),
        types: fc.array(fc.string(), { maxLength: 4 }),
        workflows: fc.array(fc.string(), { maxLength: 4 }),
        dynamicReferences: fc.boolean(),
        workspace: fc.option(
          fc.record({ name: fc.string(), folder: fc.string() }),
          { nil: undefined },
        ),
      }),
      (props) => {
        const summary = createWorkflowSummary({
          ...(props.workspace !== undefined
            ? { workspace: props.workspace }
            : {}),
          id: props.id,
          name: props.name,
          ...(props.description !== undefined
            ? { description: props.description }
            : {}),
          tags: props.tags,
          jobCount: props.jobCount,
          stepCount: props.stepCount,
          references: {
            definitions: props.definitions,
            types: props.types,
            workflows: props.workflows,
          },
          dynamicReferences: props.dynamicReferences,
        });
        const stored = JSON.parse(
          JSON.stringify(workflowSummaryToData(summary)),
        );
        assertEquals(workflowSummaryFromData(stored), summary);
      },
    ),
  );
});
