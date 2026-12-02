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
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  filterWorkflowSearchItems,
  workflowSearch,
  type WorkflowSearchDeps,
  type WorkflowSearchEvent,
} from "./search.ts";

function makeDeps(
  overrides: Partial<WorkflowSearchDeps> = {},
): WorkflowSearchDeps {
  return {
    findAllWorkflows: () =>
      Promise.resolve([
        {
          id: "wf-1",
          name: "deploy",
          description: "Deploy to production",
          jobs: [{ steps: [{}, {}] }, { steps: [{}] }],
          inputs: {
            properties: {
              target: { type: "string", default: "prod" },
            },
          },
          trigger: { schedule: "0 8 * * 1-5" },
        },
        {
          id: "wf-2",
          name: "test",
          jobs: [{ steps: [] }],
        },
      ]),
    ...overrides,
  };
}

Deno.test("workflowSearch: returns all workflows with no query", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(createLibSwampContext(), deps, {}),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.query, "");
  assertEquals(completed.data.results.length, 2);
  assertEquals(completed.data.results[0].id, "wf-1");
  assertEquals(completed.data.results[0].name, "deploy");
  assertEquals(completed.data.results[0].description, "Deploy to production");
  assertEquals(completed.data.results[0].jobCount, 2);
  assertEquals(completed.data.results[0].stepCount, 3);
  assertEquals(completed.data.results[0].hasInputs, true);
  assertEquals(completed.data.results[0].trigger, { schedule: "0 8 * * 1-5" });
  assertEquals(completed.data.results[1].id, "wf-2");
  assertEquals(completed.data.results[1].name, "test");
  assertEquals(completed.data.results[1].description, undefined);
  assertEquals(completed.data.results[1].jobCount, 1);
  assertEquals(completed.data.results[1].stepCount, 0);
  assertEquals(completed.data.results[1].hasInputs, false);
  assertEquals(completed.data.results[1].trigger, undefined);
});

Deno.test("workflowSearch: passes query through in data", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(createLibSwampContext(), deps, { query: "deploy" }),
  );

  assertEquals(events.length, 2);
  const completed = events[1] as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.query, "deploy");
  assertEquals(completed.data.results.length, 2);
});

Deno.test("workflowSearch: returns empty results when no workflows exist", async () => {
  const deps = makeDeps({
    findAllWorkflows: () => Promise.resolve([]),
  });
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(createLibSwampContext(), deps, { query: "foo" }),
  );

  assertEquals(events.length, 2);
  const completed = events[1] as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.results.length, 0);
});

Deno.test("filterWorkflowSearchItems: matches name, id or description, ignoring case", () => {
  const items = [
    { id: "id-1", name: "Deploy", description: "ships the app" },
    { id: "id-2", name: "backup", description: "Nightly DUMP" },
    { id: "abc-3", name: "report" },
  ];
  assertEquals(filterWorkflowSearchItems(items, "deploy").map((w) => w.id), [
    "id-1",
  ]);
  assertEquals(filterWorkflowSearchItems(items, "dump").map((w) => w.id), [
    "id-2",
  ]);
  assertEquals(filterWorkflowSearchItems(items, "ABC").map((w) => w.id), [
    "abc-3",
  ]);
});

Deno.test("filterWorkflowSearchItems: a query that matches nothing returns nothing", () => {
  assertEquals(
    filterWorkflowSearchItems([{ id: "id-1", name: "deploy" }], "zzqx-nomatch"),
    [],
  );
});

Deno.test("filterWorkflowSearchItems: no query or an empty one returns every item", () => {
  const items = [{ id: "id-1", name: "deploy" }, {
    id: "id-2",
    name: "backup",
  }];
  assertEquals(filterWorkflowSearchItems(items, undefined), items);
  assertEquals(filterWorkflowSearchItems(items, ""), items);
});

Deno.test("workflowSearch: a result carries its guidance description, never the body", async () => {
  const deps = makeDeps({
    findAllWorkflows: () =>
      Promise.resolve([
        {
          id: "wf-1",
          name: "rollback",
          jobs: [{ steps: [{}] }],
          guidance: {
            description: "Use when rolling back.",
            body: "secret-sounding body text",
          } as { readonly description: string },
        },
        { id: "wf-2", name: "plain", jobs: [{ steps: [{}] }] },
      ]),
  });
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(createLibSwampContext(), deps, {}),
  );
  const completed = events[1] as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  const [guided, plain] = completed.data.results;
  assertEquals(guided.guidance, { description: "Use when rolling back." });
  assertEquals(JSON.stringify(guided).includes("body"), false);
  assertEquals("guidance" in plain, false);
});
