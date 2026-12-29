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
import { Workflow } from "./workflow.ts";
import {
  createWorkflowSummary,
  workflowSummaryFromData,
  workflowSummaryOf,
  workflowSummaryToData,
} from "./workflow_summary.ts";

function workflowWith(
  tasks: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Workflow {
  return Workflow.fromData(
    {
      id: crypto.randomUUID(),
      name: "w",
      version: 1,
      jobs: [{
        name: "main",
        steps: tasks.map((task, i) => ({ name: `s${i}`, task })),
      }],
      ...extra,
    } as unknown as Parameters<typeof Workflow.fromData>[0],
  );
}

Deno.test("workflowSummaryOf: records definitions, normalized types and nested workflows", () => {
  const summary = workflowSummaryOf(workflowWith([
    { type: "model_method", modelIdOrName: "db", methodName: "get" },
    {
      type: "model_method",
      modelType: "@Acme::Thing",
      modelName: "t1",
      methodName: "create",
    },
    { type: "workflow", workflowIdOrName: "child" },
    { type: "behavior", behavior: "cache", methodName: "get" },
    { type: "model_method", modelIdOrName: "db", methodName: "put" },
    { type: "manual_approval", prompt: "go?" },
  ]));
  assertEquals(summary.references, {
    definitions: ["cache", "db"],
    types: ["@acme/thing"],
    workflows: ["child"],
  });
  assertEquals(summary.dynamicReferences, false);
  assertEquals(summary.jobCount, 1);
  assertEquals(summary.stepCount, 6);
});

Deno.test("workflowSummaryOf: a reference holding an expression is left out and marks the summary", () => {
  const summary = workflowSummaryOf(workflowWith([
    {
      type: "model_method",
      modelIdOrName: "${{ inputs.m }}",
      methodName: "get",
    },
    { type: "workflow", workflowIdOrName: "child" },
  ]));
  assertEquals(summary.references.definitions, []);
  assertEquals(summary.references.workflows, ["child"]);
  assertEquals(summary.dynamicReferences, true);
});

Deno.test("workflowSummaryOf: carries id, name, description, tags and the workspace, never inputs", () => {
  const workflow = workflowWith([{ type: "manual_approval", prompt: "go?" }], {
    description: "Deploy it",
    tags: { env: "prod" },
    inputs: { properties: { target: { type: "string" } } },
  });
  const summary = workflowSummaryOf(workflow, { name: "infra", folder: "/r" });
  assertEquals(Object.keys(summary).sort(), [
    "description",
    "dynamicReferences",
    "id",
    "jobCount",
    "name",
    "references",
    "stepCount",
    "tags",
    "workspace",
  ]);
  assertEquals(summary.id, workflow.id);
  assertEquals(summary.description, "Deploy it");
  assertEquals(summary.tags, { env: "prod" });
  assertEquals(summary.workspace, { name: "infra", folder: "/r" });
});

Deno.test("createWorkflowSummary: missing fields read as empty, and a __proto__ tag stays a tag", () => {
  const tags = JSON.parse('{"__proto__": "x"}') as Record<string, string>;
  const summary = createWorkflowSummary({ id: "i", name: "n", tags });
  assertEquals(summary.references, {
    definitions: [],
    types: [],
    workflows: [],
  });
  assertEquals(summary.dynamicReferences, false);
  assertEquals(Object.keys(summary.tags), ["__proto__"]);
  assertEquals(summary.workspace, undefined);
});

Deno.test("workflowSummaryFromData: reads back what workflowSummaryToData wrote, through JSON", () => {
  const summary = createWorkflowSummary({
    workspace: { name: "infra", folder: "/w/infra" },
    id: "id-1",
    name: "deploy",
    description: "ships it",
    tags: { env: "prod", ["__proto__"]: "x" },
    jobCount: 2,
    stepCount: 5,
    references: {
      definitions: ["db"],
      types: ["@swamp/aws/s3"],
      workflows: ["child"],
    },
    dynamicReferences: true,
  });
  const read = workflowSummaryFromData(
    JSON.parse(JSON.stringify(workflowSummaryToData(summary))),
  );
  assertEquals(read, summary);
  assertEquals(Object.keys(read?.tags ?? {}).sort(), ["__proto__", "env"]);
});

Deno.test("workflowSummaryFromData: any wrong shape is undefined, never a partial summary", () => {
  const good = workflowSummaryToData(
    createWorkflowSummary({ id: "i", name: "n" }),
  ) as unknown as Record<string, unknown>;
  const bad: unknown[] = [
    undefined,
    null,
    "summary",
    [],
    { ...good, id: 1 },
    { ...good, name: undefined },
    { ...good, description: 3 },
    { ...good, tags: { k: 1 } },
    { ...good, tags: [] },
    { ...good, jobCount: -1 },
    { ...good, stepCount: 1.5 },
    { ...good, jobCount: "2" },
    { ...good, dynamicReferences: "no" },
    { ...good, references: undefined },
    { ...good, references: { definitions: [], types: [1], workflows: [] } },
    { ...good, references: { definitions: [], types: [] } },
    { ...good, workspace: "infra" },
    { ...good, workspace: { name: "infra" } },
  ];
  for (const data of bad) {
    assertEquals(
      workflowSummaryFromData(data),
      undefined,
      JSON.stringify(data),
    );
  }
  assertEquals(workflowSummaryFromData(good)?.name, "n");
});
