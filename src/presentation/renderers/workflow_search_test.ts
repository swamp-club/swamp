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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { render } from "ink-testing-library";
import {
  createCrossWorkspaceWorkflowSearchRenderer,
  createWorkflowSearchRenderer,
  crossWorkspaceWorkflowSearchJson,
  matchCrossWorkspaceWorkflowPickerItems,
  matchWorkflowPickerItems,
  renderCrossWorkspaceWorkflowPreview,
  renderCrossWorkspaceWorkflowResultLine,
  renderCrossWorkspaceWorkflowScrollback,
} from "./workflow_search.tsx";
import { crossWorkspaceSearchFooter } from "./model_search.tsx";
import type {
  CrossWorkspaceWorkflowResult,
  CrossWorkspaceWorkflowSearchData,
} from "../../libswamp/workspace/cross_workspace_workflow_search.ts";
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

function crossResult(
  workspace: string,
  name: string,
  extra: Partial<CrossWorkspaceWorkflowResult> = {},
): CrossWorkspaceWorkflowResult {
  return {
    workspace: { name: workspace, folder: `/repos/${workspace}` },
    trusted: true,
    id: `${workspace}-${name}`,
    name,
    tags: {},
    jobCount: 3,
    stepCount: 7,
    references: { definitions: [], types: [], workflows: [] },
    dynamicReferences: false,
    ...extra,
  };
}

function crossData(
  results: CrossWorkspaceWorkflowResult[],
  extra: Partial<CrossWorkspaceWorkflowSearchData> = {},
): CrossWorkspaceWorkflowSearchData {
  return {
    query: "",
    results,
    scanned: [...new Set(results.map((r) => r.workspace.name))].map((w) => ({
      workspace: w,
      brokenFiles: 0,
      matched: results.filter((r) => r.workspace.name === w).length,
    })),
    skipped: [],
    ...extra,
  };
}

function frameOf(
  element: ReturnType<typeof renderCrossWorkspaceWorkflowPreview>,
) {
  const instance = render(element);
  try {
    return stripAnsiCode(instance.lastFrame() ?? "");
  } finally {
    instance.unmount();
  }
}

Deno.test("crossWorkspaceWorkflowSearchJson: results are flat with workspace, folder, trust, counts and references", () => {
  const json = crossWorkspaceWorkflowSearchJson(crossData([
    crossResult("infra", "deploy", {
      trusted: false,
      description: "ship it",
      tags: { tier: "web" },
      references: {
        definitions: ["db"],
        types: ["@swamp/aws/s3"],
        workflows: ["child"],
      },
      dynamicReferences: true,
    }),
  ], {
    skipped: [{
      workspace: "big",
      reason: "too_large",
      limit: { name: "files", value: 3 },
    }],
  }));
  assertEquals(json, {
    query: "",
    results: [{
      workspace: "infra",
      folder: "/repos/infra",
      trusted: false,
      id: "infra-deploy",
      name: "deploy",
      description: "ship it",
      tags: { tier: "web" },
      jobCount: 3,
      stepCount: 7,
      references: {
        definitions: ["db"],
        types: ["@swamp/aws/s3"],
        workflows: ["child"],
      },
      dynamicReferences: true,
    }],
    scanned: [{ workspace: "infra", brokenFiles: 0, matched: 1 }],
    skipped: [{
      workspace: "big",
      reason: "too_large",
      limit: { name: "files", value: 3 },
    }],
  });
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: JSON prints one object and throws the error event as a UserError", async () => {
  const handlers = createCrossWorkspaceWorkflowSearchRenderer("json")
    .handlers();
  const lines = await captureLog(() =>
    handlers.completed({ kind: "completed", data: crossData([]) })
  );
  assertEquals(JSON.parse(lines.join("\n")), {
    query: "",
    results: [],
    scanned: [],
    skipped: [],
  });
  let thrown: unknown;
  try {
    await handlers.error(
      {
        kind: "error",
        error: { code: "not_found", message: 'No workspace named "x"' },
      } as Parameters<typeof handlers.error>[0],
    );
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof Error);
  assertStringIncludes(thrown.message, "No workspace named");
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: with no workspace registered, log mode names workspace import and create", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log").handlers().completed({
      kind: "completed",
      data: crossData([]),
    })
  );
  assertEquals(lines, [
    "No workspace is registered",
    "Register an existing repo with 'swamp workspace import <path>', or make one with 'swamp workspace create <name>'.",
  ]);
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: when every workspace was skipped, log mode prints the skips and never opens the picker", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log").handlers().completed({
      kind: "completed",
      data: crossData([], {
        skipped: [{ workspace: "managed", reason: "managed_config" }],
      }),
    })
  );
  assertEquals(lines, [
    "No workspace could be searched",
    "Skipped workspaces:",
    "  managed: uses a managed datastore config (not searched yet)",
  ]);
});

Deno.test("crossWorkspaceSearchFooter: names broken workflow files as workflow files", () => {
  const lines = crossWorkspaceSearchFooter(
    {
      scanned: [{ workspace: "infra", brokenFiles: 2, matched: 0 }],
      skipped: [],
    },
    "workflow",
  ).map(stripAnsiCode);
  assertEquals(lines, ["Unreadable workflow files:", "  infra: 2"]);
});

Deno.test("renderCrossWorkspaceWorkflowResultLine: a padded workspace column, the untrusted marker before the name, and the counts", () => {
  const untrusted = frameOf(
    renderCrossWorkspaceWorkflowResultLine(
      crossResult("ab", "deploy", { trusted: false }),
      5,
    ),
  );
  assertEquals(untrusted, "ab    untrusted deploy (3 jobs, 7 steps)");
  const trusted = frameOf(
    renderCrossWorkspaceWorkflowResultLine(
      crossResult("ab", "deploy"),
      5,
      true,
    ),
  );
  assertEquals(trusted, "ab              deploy (3 jobs, 7 steps)");
});

Deno.test("renderCrossWorkspaceWorkflowResultLine: one job and one step read in the singular", () => {
  const line = frameOf(
    renderCrossWorkspaceWorkflowResultLine(
      crossResult("ab", "deploy", { jobCount: 1, stepCount: 1 }),
      2,
    ),
  );
  assertEquals(line, "ab deploy (1 job, 1 step)");
});

Deno.test("renderCrossWorkspaceWorkflowScrollback: lists the summary, what it uses and a dynamic-reference note", () => {
  const text = renderCrossWorkspaceWorkflowScrollback(
    crossResult("infra", "deploy", {
      trusted: false,
      description: "ship it",
      tags: { tier: "web" },
      references: { definitions: ["db"], types: [], workflows: ["child"] },
      dynamicReferences: true,
    }),
  );
  assertEquals(text.split("\n"), [
    "deploy (3 jobs, 7 steps)",
    "  id: infra-deploy",
    "  workspace: infra (untrusted)",
    "  folder: /repos/infra",
    "  ship it",
    "  tags: tier=web",
    "  uses: db, child",
    "  uses references decided at run time",
  ]);
});

Deno.test("renderCrossWorkspaceWorkflowPreview: shows the summary and marks an untrusted workspace", () => {
  const frame = frameOf(
    renderCrossWorkspaceWorkflowPreview(
      crossResult("infra", "deploy", {
        trusted: false,
        references: {
          definitions: [],
          types: ["@swamp/aws/s3"],
          workflows: [],
        },
      }),
      200,
    ),
  );
  assertStringIncludes(frame, "workspace: infra (untrusted)");
  assertStringIncludes(frame, "3 jobs, 7 steps");
  assertStringIncludes(frame, "uses: @swamp/aws/s3");
});

Deno.test("cross-workspace workflow output escapes control characters and terminal escapes in every field from another workspace", () => {
  const bad = "\x1b]0;pwned\x07\x1b[2J\r";
  const hostile = crossResult(`ws${bad}`, `na${bad}me`, {
    id: `id${bad}`,
    description: `desc${bad}\nnext`,
    tags: { [`k${bad}`]: `v${bad}` },
    references: {
      definitions: [`def${bad}`],
      types: [`type${bad}`],
      workflows: [`wf${bad}`],
    },
    workspace: { name: `ws${bad}`, folder: `/repos/f${bad}` },
  });
  const outputs = [
    frameOf(renderCrossWorkspaceWorkflowPreview(hostile, 400)),
    frameOf(renderCrossWorkspaceWorkflowResultLine(hostile, 4)),
    renderCrossWorkspaceWorkflowScrollback(hostile),
  ];
  for (const output of outputs) {
    assertEquals(output.includes("\x1b"), false, JSON.stringify(output));
    assertEquals(output.includes("\x07"), false, JSON.stringify(output));
    assertEquals(output.includes("\r"), false, JSON.stringify(output));
  }
  const scrollback = outputs[2];
  for (const field of ["def", "type", "wf", "k", "v", "desc", "id"]) {
    assertStringIncludes(scrollback, field);
  }
});

Deno.test("matchCrossWorkspaceWorkflowPickerItems: word matches come first, fuzzy ones follow, and filters hold", () => {
  const items = [
    crossResult("a", "deploy-web", { tags: { tier: "web" } }),
    crossResult("a", "dploy-api"),
    crossResult("b", "deploy-db", {
      references: { definitions: ["db"], types: [], workflows: [] },
    }),
  ];
  const words = matchCrossWorkspaceWorkflowPickerItems(items, "deploy");
  assertEquals(words.map((i) => i.id), ["a-deploy-web", "b-deploy-db"]);
  const fuzzy = matchCrossWorkspaceWorkflowPickerItems(items, "dploy");
  assertEquals(fuzzy[0].id, "a-dploy-api");
  assertEquals(
    fuzzy.slice(1).map((i) => i.id).sort(),
    ["a-deploy-web", "b-deploy-db"],
  );
  assertEquals(
    matchCrossWorkspaceWorkflowPickerItems(items, "uses:db").map((i) => i.id),
    ["b-deploy-db"],
  );
  assertEquals(
    matchCrossWorkspaceWorkflowPickerItems(items, "dploy workspace:a").map((
      i,
    ) => i.id),
    ["a-dploy-api", "a-deploy-web"],
  );
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: non-interactive log prints one line per workflow, the count and the skips, and never opens the picker", async () => {
  const renderer = createCrossWorkspaceWorkflowSearchRenderer("log", {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: crossData(
        [
          crossResult("apps", "deploy", {
            trusted: false,
            tags: { team: "web" },
          }),
          crossResult("infrastructure", "rotate", {
            jobCount: 1,
            stepCount: 1,
          }),
        ],
        {
          skipped: [{ workspace: "old", reason: "missing" }],
          scanned: [
            { workspace: "apps", brokenFiles: 1, matched: 1 },
            { workspace: "infrastructure", brokenFiles: 0, matched: 1 },
          ],
        },
      ),
    })
  );
  assertEquals(lines, [
    [
      "apps           untrusted deploy (3 jobs, 7 steps)  team=web",
      "infrastructure           rotate (1 job, 1 step)",
    ].join("\n"),
    "",
    "workflows: 2",
    "Skipped workspaces:",
    "  old: folder not found",
    "Unreadable workflow files:",
    "  apps: 1",
  ]);
  assertEquals(renderer.selectedItem(), undefined);
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: non-interactive log with a workspace: filter that names no registered workspace says so", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log", { interactive: false })
      .handlers().completed({
        kind: "completed",
        data: crossData([], { query: "deploy workspace:nope" }),
      })
  );
  assertEquals(lines, [
    "No registered workspace matches the workspace: filter",
    "Run 'swamp workspace list' to see them, or 'swamp workspace import <path>' to register one.",
  ]);
});

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: non-interactive log says no workflow matched", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log", { interactive: false })
      .handlers().completed({
        kind: "completed",
        data: crossData([], {
          query: "nomatch",
          scanned: [{ workspace: "infra", brokenFiles: 0, matched: 0 }],
        }),
      })
  );
  assertEquals(lines, ["No matching workflows found"]);
});
