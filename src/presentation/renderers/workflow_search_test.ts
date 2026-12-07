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
  createWorkflowSearchRenderer,
  matchWorkflowPickerItems,
} from "./workflow_search.tsx";
import { captureLog } from "./search_list_test_helpers.ts";
import type { WorkflowSearchItem } from "../../libswamp/workflows/search.ts";

function workflow(name: string, jobCount = 1): WorkflowSearchItem {
  return {
    id: `id-${name}`,
    name,
    jobCount,
    stepCount: 1,
    hasInputs: false,
  };
}

Deno.test("createWorkflowSearchRenderer: non-interactive log lists the matching workflows", async () => {
  const renderer = createWorkflowSearchRenderer("log", undefined, {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        query: "deploy",
        results: [
          workflow("deploy-app", 2),
          workflow("cleanup"),
          workflow(
            "deploy-db",
          ),
        ],
      },
    })
  );
  assertEquals(lines, [
    "deploy-app (2 jobs)\n\ndeploy-db (1 jobs)",
    "",
    "workflows: 2",
  ]);
  assertEquals(renderer.selectedItem(), undefined);
  assertEquals(renderer.selectedAction(), undefined);
});

Deno.test("createWorkflowSearchRenderer: non-interactive log with no match prints the no-results line", async () => {
  const renderer = createWorkflowSearchRenderer("log", undefined, {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: { query: "nope", results: [workflow("deploy")] },
    })
  );
  assertEquals(lines, ["No matching workflows found"]);
});

Deno.test("createWorkflowSearchRenderer: json mode ignores interactive false", async () => {
  const data = { query: "", results: [workflow("deploy")] };
  const plain = await captureLog(() =>
    createWorkflowSearchRenderer("json").handlers().completed({
      kind: "completed",
      data,
    })
  );
  const remote = await captureLog(() =>
    createWorkflowSearchRenderer("json", undefined, { interactive: false })
      .handlers().completed({ kind: "completed", data })
  );
  assertEquals(remote, plain);
  assertEquals(JSON.parse(remote[0]).results[0].name, "deploy");
});

Deno.test("createWorkflowSearchRenderer: non-interactive log shows tags, what a workflow uses and run-time references", async () => {
  const renderer = createWorkflowSearchRenderer("log", undefined, {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        query: "tag:env=prod",
        results: [
          {
            ...workflow("deploy"),
            tags: { env: "prod" },
            references: {
              definitions: ["web-server"],
              types: ["@swamp/aws/ec2"],
              workflows: ["notify"],
            },
            dynamicReferences: true,
          },
          { ...workflow("other"), tags: { env: "dev" } },
        ],
      },
    })
  );
  assertEquals(lines, [
    "deploy (1 jobs)\n  tags: env=prod\n  uses: web-server, @swamp/aws/ec2, notify\n  uses references decided at run time",
    "",
    "workflows: 1",
  ]);
});

const PICKER_ITEMS: WorkflowSearchItem[] = [
  {
    ...workflow("deploy-web"),
    description: "ships the web tier",
    tags: { team: "platform" },
    references: {
      definitions: ["web-server"],
      types: ["@swamp/aws/ec2"],
      workflows: [],
    },
  },
  { ...workflow("backup-db"), tags: { team: "data" } },
  { ...workflow("deploy-db"), tags: { team: "data" } },
];

function picked(query: string): string[] {
  return matchWorkflowPickerItems(PICKER_ITEMS, query).map((item) => item.name);
}

Deno.test("matchWorkflowPickerItems: an empty query keeps every item in order", () => {
  assertEquals(picked(""), ["deploy-web", "backup-db", "deploy-db"]);
});

Deno.test("matchWorkflowPickerItems: a typo still finds its workflow by fuzzy match", () => {
  assertEquals(picked("dploy-web")[0], "deploy-web");
});

Deno.test("matchWorkflowPickerItems: word matches, including descriptions, come before fuzzy ones", () => {
  assertEquals(picked("tier")[0], "deploy-web");
  assertEquals(picked("db").slice(0, 2), ["backup-db", "deploy-db"]);
});

Deno.test("matchWorkflowPickerItems: filters hold for fuzzy matches too", () => {
  assertEquals(picked("tag:team=data dploy"), ["deploy-db"]);
  assertEquals(picked("uses:@swamp/aws"), ["deploy-web"]);
});

Deno.test("matchWorkflowPickerItems: re-parses the query on each keystroke", () => {
  const typed = "uses:web-server";
  const seen = [...typed].map((_, i) => picked(typed.slice(0, i + 1)));
  // "uses:" with no value is a search term, not a filter
  assertEquals(seen[4], []);
  assertEquals(
    matchWorkflowPickerItems(
      [{ ...workflow("notes"), description: "what uses: means" }],
      "uses:",
    ).map((item) => item.name),
    ["notes"],
  );
  assertEquals(seen[5], []);
  assertEquals(seen[seen.length - 1], ["deploy-web"]);
});
