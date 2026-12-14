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
import { Workflow } from "../../domain/workflows/workflow.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import {
  filterWorkflowSearchItems,
  readDefinitionTypeEntries,
  workflowSearch,
  type WorkflowSearchDeps,
  type WorkflowSearchEvent,
  type WorkflowSearchItem,
} from "./search.ts";

const APPROVAL = {
  name: "ok",
  task: { type: "manual_approval", prompt: "go?" },
};

function workflowOf(data: Record<string, unknown>): Workflow {
  return Workflow.fromData(
    {
      id: crypto.randomUUID(),
      version: 1,
      jobs: [{ name: "main", steps: [APPROVAL] }],
      ...data,
    } as unknown as Parameters<typeof Workflow.fromData>[0],
  );
}

const DEPLOY = workflowOf({
  name: "deploy",
  description: "Deploy to production",
  tags: { env: "prod" },
  jobs: [
    {
      name: "build",
      steps: [
        {
          name: "make",
          task: {
            type: "model_method",
            modelIdOrName: "builder",
            methodName: "run",
          },
        },
        {
          name: "ship",
          task: {
            type: "model_method",
            modelType: "@swamp/aws/ec2",
            modelName: "web",
            methodName: "create",
          },
        },
      ],
    },
    {
      name: "tell",
      steps: [{
        name: "notify",
        task: { type: "workflow", workflowIdOrName: "notify-slack" },
      }],
    },
  ],
  inputs: { properties: { target: { type: "string", default: "prod" } } },
  trigger: { schedule: "0 8 * * 1-5" },
});

const TEST = workflowOf({ name: "test" });

function makeDeps(
  overrides: Partial<WorkflowSearchDeps> = {},
): WorkflowSearchDeps {
  return {
    findAllWorkflows: () => Promise.resolve([DEPLOY, TEST]),
    ...overrides,
  };
}

async function completedOf(
  deps: WorkflowSearchDeps,
  query?: string,
): Promise<{ query: string; results: WorkflowSearchItem[] }> {
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(createLibSwampContext(), deps, { query }),
  );
  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  return completed.data;
}

Deno.test("workflowSearch: returns all workflows with no query", async () => {
  const data = await completedOf(makeDeps());
  assertEquals(data.query, "");
  assertEquals(data.results.length, 2);
  const [deploy, test] = data.results;
  assertEquals(deploy.id, DEPLOY.id);
  assertEquals(deploy.name, "deploy");
  assertEquals(deploy.description, "Deploy to production");
  assertEquals(deploy.jobCount, 2);
  assertEquals(deploy.stepCount, 3);
  assertEquals(deploy.hasInputs, true);
  assertEquals(deploy.trigger?.schedule, "0 8 * * 1-5");
  assertEquals(test.name, "test");
  assertEquals(test.description, undefined);
  assertEquals(test.jobCount, 1);
  assertEquals(test.stepCount, 1);
  assertEquals(test.hasInputs, false);
  assertEquals(test.trigger, undefined);
});

Deno.test("workflowSearch: times the definitions load under the search span and records the counts", async () => {
  await withCapturedSpans(async (spans) => {
    await completedOf(makeDeps());
    const search = findSpan(spans, "swamp.workflow.search");
    assertEquals(search.attributes["search.results"], 2);
    const load = findSpan(spans, "swamp.workflow.definitions.load");
    assertEquals(isChildOf(load, search), true);
    assertEquals(load.attributes["workflows.count"], 2);
  });
});

Deno.test("workflowSearch: a result carries tags, static references and dynamicReferences", async () => {
  const [deploy, test] = (await completedOf(makeDeps())).results;
  assertEquals(deploy.tags, { env: "prod" });
  assertEquals(deploy.references, {
    definitions: ["builder"],
    types: ["@swamp/aws/ec2"],
    workflows: ["notify-slack"],
  });
  assertEquals(deploy.dynamicReferences, false);
  assertEquals(test.tags, {});
  assertEquals(test.references, {
    definitions: [],
    types: [],
    workflows: [],
  });
});

Deno.test("workflowSearch: passes the query through and still returns every workflow", async () => {
  const data = await completedOf(makeDeps(), "deploy");
  assertEquals(data.query, "deploy");
  assertEquals(data.results.length, 2);
});

Deno.test("workflowSearch: returns empty results when no workflows exist", async () => {
  const data = await completedOf(
    makeDeps({ findAllWorkflows: () => Promise.resolve([]) }),
    "foo",
  );
  assertEquals(data.results.length, 0);
});

Deno.test("workflowSearch: a registered repo names its workspace on each result, never its folder", async () => {
  const data = await completedOf(makeDeps({
    currentWorkspace: () =>
      Promise.resolve({ name: "infra", folder: "/secret/path" }),
  }));
  assertEquals(data.results.map((r) => r.workspace), ["infra", "infra"]);
  assertEquals(JSON.stringify(data).includes("/secret/path"), false);
  assertEquals(
    filterWorkflowSearchItems(data.results, "workspace:infra").length,
    2,
  );
});

Deno.test("workflowSearch: an unregistered repo or a failing lookup leaves workspace off", async () => {
  for (
    const currentWorkspace of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error("registry unreadable")),
      undefined,
    ]
  ) {
    const data = await completedOf(
      makeDeps(currentWorkspace ? { currentWorkspace } : {}),
    );
    assertEquals(data.results.map((r) => "workspace" in r), [false, false]);
    assertEquals(
      filterWorkflowSearchItems(data.results, "workspace:infra"),
      [],
    );
  }
});

Deno.test("workflowSearch: a result carries its guidance description, never the body", async () => {
  const deps = makeDeps({
    findAllWorkflows: () =>
      Promise.resolve([
        workflowOf({
          name: "rollback",
          guidance: {
            description: "Use when rolling back.",
            body: "secret-sounding body text",
          },
        }),
        workflowOf({ name: "plain" }),
      ]),
  });
  const [guided, plain] = (await completedOf(deps)).results;
  assertEquals(guided.guidance, { description: "Use when rolling back." });
  assertEquals(JSON.stringify(guided).includes("secret-sounding"), false);
  assertEquals("guidance" in plain, false);
});

function item(partial: Partial<WorkflowSearchItem>): WorkflowSearchItem {
  return {
    id: "id",
    name: "name",
    jobCount: 1,
    stepCount: 1,
    hasInputs: false,
    ...partial,
  };
}

const ITEMS = [
  item({
    id: "id-1",
    name: "Deploy",
    description: "ships the app to prod",
    tags: { team: "platform" },
    references: {
      definitions: ["web-server"],
      types: ["@swamp/aws/ec2"],
      workflows: ["notify"],
    },
  }),
  item({ id: "id-2", name: "backup", description: "Nightly DUMP" }),
  item({ id: "abc-3", name: "report" }),
];

function ids(query: string | undefined): string[] {
  return filterWorkflowSearchItems(ITEMS, query).map((w) => w.id);
}

Deno.test("filterWorkflowSearchItems: matches name, id, description or a tag value, ignoring case", () => {
  assertEquals(ids("deploy"), ["id-1"]);
  assertEquals(ids("dump"), ["id-2"]);
  assertEquals(ids("ABC"), ["abc-3"]);
  assertEquals(ids("platform"), ["id-1"]);
});

Deno.test("filterWorkflowSearchItems: every word must match, and quotes keep words together", () => {
  assertEquals(ids("deploy prod"), ["id-1"]);
  assertEquals(ids("prod deploy"), ["id-1"]);
  assertEquals(ids("deploy nightly"), []);
  assertEquals(ids('"app to prod"'), ["id-1"]);
  assertEquals(ids('"prod app"'), []);
});

Deno.test("filterWorkflowSearchItems: tag and uses filters", () => {
  assertEquals(ids("tag:team=platform"), ["id-1"]);
  assertEquals(ids("tag:team"), ["id-1"]);
  assertEquals(ids("uses:web-server"), ["id-1"]);
  assertEquals(ids("uses:@swamp/aws"), ["id-1"]);
  assertEquals(ids("uses:notify"), ["id-1"]);
  assertEquals(ids("uses:other"), []);
});

Deno.test("filterWorkflowSearchItems: an item without tags or references, as from an older serve, reads as empty", () => {
  assertEquals(ids("tag:team"), ["id-1"]);
  assertEquals(ids("uses:anything"), []);
  assertEquals(ids("report"), ["abc-3"]);
});

Deno.test("filterWorkflowSearchItems: a query that matches nothing returns nothing", () => {
  assertEquals(ids("zzqx-nomatch"), []);
});

Deno.test("filterWorkflowSearchItems: no query or an empty one returns every item", () => {
  assertEquals(filterWorkflowSearchItems(ITEMS, undefined), ITEMS);
  assertEquals(filterWorkflowSearchItems(ITEMS, ""), ITEMS);
});

Deno.test("filterWorkflowSearchItems: filtering its own output changes nothing", () => {
  for (const query of ["deploy prod", "uses:@swamp/aws", "tag:team", "x"]) {
    const once = filterWorkflowSearchItems(ITEMS, query);
    assertEquals(filterWorkflowSearchItems(once, query), once);
  }
});

Deno.test("workflowSearch: warns on another workspace's name and a behavior-only filter", async () => {
  const events = await collect<WorkflowSearchEvent>(
    workflowSearch(
      createLibSwampContext(),
      makeDeps({
        currentWorkspace: () =>
          Promise.resolve({ name: "infra", folder: "/repos/infra" }),
        registeredWorkspaceNames: () => Promise.resolve(["infra", "apps"]),
      }),
      { query: "workspace:apps type:aws" },
    ),
  );
  const completed = events.at(-1) as Extract<
    WorkflowSearchEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.warnings, [
    {
      code: "workspace_not_searched",
      workspace: "apps",
      scope: "current_repo",
      currentWorkspace: "infra",
    },
    {
      code: "foreign_filter",
      term: "type:aws",
      prefix: "type:",
      understoodBy: "behavior",
    },
  ]);
});

Deno.test("workflowSearch: a result carries the types of the definitions its steps name, and uses:<type> finds it", async () => {
  const deps = makeDeps({
    findDefinitions: () =>
      Promise.resolve([
        { id: crypto.randomUUID(), name: "builder", type: "command/shell" },
        { id: crypto.randomUUID(), name: "unused", type: "@swamp/aws/s3" },
      ]),
  });
  const data = await completedOf(deps);
  const deploy = data.results.find((r) => r.name === "deploy")!;
  assertEquals(deploy.typesFromDefinitions, ["command/shell"]);
  assertEquals(deploy.references?.types, ["@swamp/aws/ec2"]);
  assertEquals(
    filterWorkflowSearchItems(data.results, "uses:command").map((r) => r.name),
    ["deploy"],
  );
  assertEquals(
    filterWorkflowSearchItems(data.results, "uses:@swamp/aws/s3"),
    [],
  );
});

Deno.test("workflowSearch: findDefinitions is asked once for the definitions steps reference, each once", async () => {
  const again = workflowOf({
    name: "rebuild",
    jobs: [{
      name: "main",
      steps: ["builder", "packer"].map((model) => ({
        name: model,
        task: {
          type: "model_method",
          modelIdOrName: model,
          methodName: "run",
        },
      })),
    }],
  });
  const asked: (readonly string[])[] = [];
  const data = await completedOf(
    makeDeps({
      findAllWorkflows: () => Promise.resolve([DEPLOY, again, TEST]),
      findDefinitions: (references) => {
        asked.push(references);
        return Promise.resolve([
          { id: crypto.randomUUID(), name: "packer", type: "command/shell" },
        ]);
      },
    }),
  );
  const referenced = new Set(
    data.results.flatMap((r) => r.references?.definitions ?? []),
  );
  assertEquals(asked.length, 1);
  assertEquals([...asked[0]].sort(), [...referenced].sort());
  assertEquals(asked[0].length, referenced.size);
  assertEquals(
    [...referenced].filter((r) => r === "builder" || r === "packer").sort(),
    ["builder", "packer"],
  );
  assertEquals(
    data.results.find((r) => r.name === "rebuild")?.typesFromDefinitions,
    ["command/shell"],
  );
});

Deno.test("workflowSearch: without findDefinitions a result has no typesFromDefinitions", async () => {
  const data = await completedOf(makeDeps());
  assertEquals(
    data.results.every((r) => r.typesFromDefinitions === undefined),
    true,
  );
});

Deno.test("filterWorkflowSearchItems: keeps a match made through a definition, as when the remote CLI re-filters serve's reply", () => {
  const item: WorkflowSearchItem = {
    id: "wf",
    name: "roll-out",
    jobCount: 1,
    stepCount: 1,
    hasInputs: false,
    references: { definitions: ["web"], types: [], workflows: [] },
    typesFromDefinitions: ["@swamp/kubernetes/deployment"],
  };
  const reply = JSON.parse(JSON.stringify([item])) as WorkflowSearchItem[];
  assertEquals(
    filterWorkflowSearchItems(reply, "uses:@swamp/kubernetes").map((r) =>
      r.name
    ),
    ["roll-out"],
  );
  const { typesFromDefinitions: _, ...older } = item;
  assertEquals(
    filterWorkflowSearchItems([older], "uses:@swamp/kubernetes"),
    [],
  );
});

Deno.test("readDefinitionTypeEntries: marks auto-definitions and falls back to findAllGlobal", async () => {
  const definition = (name: string) => ({ id: `${name}-id`, name });
  const type = { normalized: "command/shell" };
  const withAuto = {
    findAllIncludingAutoGlobal: () =>
      Promise.resolve([
        { definition: definition("a"), type },
        { definition: definition("b"), type, auto: true as const },
      ]),
    findAllGlobal: () => Promise.reject(new Error("not used")),
  };
  assertEquals(
    await readDefinitionTypeEntries(
      withAuto as unknown as Parameters<typeof readDefinitionTypeEntries>[0],
    ),
    [
      { id: "a-id", name: "a", type: "command/shell" },
      { id: "b-id", name: "b", type: "command/shell", auto: true },
    ],
  );
  const primaryOnly = {
    findAllGlobal: () =>
      Promise.resolve([{ definition: definition("a"), type }]),
  };
  assertEquals(
    await readDefinitionTypeEntries(
      primaryOnly as unknown as Parameters<typeof readDefinitionTypeEntries>[0],
    ),
    [{ id: "a-id", name: "a", type: "command/shell" }],
  );
});

Deno.test("workflowSearch: definitions that cannot be read leave typesFromDefinitions off and the search still answers", async () => {
  const data = await completedOf(makeDeps({
    findDefinitions: () => Promise.reject(new Error("EACCES: models/x.yaml")),
  }));
  assertEquals(data.results.map((r) => r.name), ["deploy", "test"]);
  assertEquals(
    data.results.every((r) => r.typesFromDefinitions === undefined),
    true,
  );
  assertEquals(
    filterWorkflowSearchItems(data.results, "uses:@swamp/aws/ec2").map((r) =>
      r.name
    ),
    ["deploy"],
  );
});
