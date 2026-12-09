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
import type React from "react";
import type { PreviewSections } from "./components/preview_pane.tsx";
import { PREVIEW_TEXT_MAX_ROWS } from "./components/preview_text.ts";
import {
  createCrossWorkspaceWorkflowSearchRenderer,
  createWorkflowSearchRenderer,
  crossWorkspaceUnsearchedFooter,
  crossWorkspaceWorkflowPreviewSections,
  crossWorkspaceWorkflowSearchJson,
  matchCrossWorkspaceWorkflowPickerItems,
  matchWorkflowPickerItems,
  renderCrossWorkspaceWorkflowResultLine,
  renderCrossWorkspaceWorkflowScrollback,
} from "./workflow_search.tsx";
import { crossWorkspaceSearchFooter } from "./model_search.tsx";
import type {
  CrossWorkspaceWorkflowResult,
  CrossWorkspaceWorkflowSearchData,
} from "../../libswamp/workspace/cross_workspace_workflow_search.ts";
import { captureLog } from "./search_list_test_helpers.ts";
import { UserError } from "../../domain/errors.ts";
import type { WorkflowSearchItem } from "../../libswamp/workflows/search.ts";
import { parseWorkflowQuery } from "../../domain/workflows/workflow_query.ts";
import { matchWorkflow } from "../../domain/workflows/workflow_match.ts";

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

function split(
  query: string,
  items: readonly WorkflowSearchItem[] = PICKER_ITEMS,
): { matches: string[]; similar: string[] } {
  const { matches, similar } = matchWorkflowPickerItems(items, query);
  return {
    matches: matches.map((item) => item.name),
    similar: similar.map((item) => item.name),
  };
}

function picked(query: string): string[] {
  const { matches, similar } = split(query);
  return [...matches, ...similar];
}

Deno.test("matchWorkflowPickerItems: an empty query matches every item in order", () => {
  assertEquals(split(""), {
    matches: ["deploy-web", "backup-db", "deploy-db"],
    similar: [],
  });
});

Deno.test("matchWorkflowPickerItems: a typo still finds its workflow as similar", () => {
  const { matches, similar } = split("dploy-web");
  assertEquals(matches, []);
  assertEquals(similar[0], "deploy-web");
});

Deno.test("matchWorkflowPickerItems: word matches, including descriptions, are the matches", () => {
  assertEquals(split("tier").matches, ["deploy-web"]);
  assertEquals(split("db").matches, ["backup-db", "deploy-db"]);
});

Deno.test("matchWorkflowPickerItems: filters hold for similar rows too", () => {
  assertEquals(split("tag:team=data dploy"), {
    matches: [],
    similar: ["deploy-db"],
  });
  assertEquals(split("uses:@swamp/aws").matches, ["deploy-web"]);
});

Deno.test("matchWorkflowPickerItems: a description is matched by word, never fuzzily", () => {
  const shared =
    "Provisions the shared network, then deploys services and notifies the on-call channel.";
  const items: WorkflowSearchItem[] = [
    { ...workflow("rollout"), description: shared },
    { ...workflow("network"), description: shared },
    { ...workflow("zone-sync"), description: "pushes dns records" },
  ];
  assertEquals(split("dns", items), { matches: ["zone-sync"], similar: [] });
});

Deno.test("matchWorkflowPickerItems: a UUID id is matched by substring, never fuzzily", () => {
  const items: WorkflowSearchItem[] = [
    { ...workflow("cache"), id: "0d0b0000-0000-4000-8000-000000000000" },
  ];
  assertEquals(split("db", items), { matches: [], similar: [] });
  assertEquals(split("0d0b0000", items).matches, ["cache"]);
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
    ).matches.map((item) => item.name),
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
    warnings: [],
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

function frameOf(element: React.ReactElement) {
  const instance = render(element);
  try {
    return stripAnsiCode(instance.lastFrame() ?? "");
  } finally {
    instance.unmount();
  }
}

Deno.test("crossWorkspaceWorkflowSearchJson: warnings carry their code, fields and CLI message", () => {
  const json = crossWorkspaceWorkflowSearchJson(crossData([], {
    warnings: [{
      code: "unknown_workspace",
      workspace: "alpah",
      suggestion: "alpha",
    }],
  }));
  assertEquals(json.warnings, [{
    code: "unknown_workspace",
    workspace: "alpah",
    suggestion: "alpha",
    message: 'No registered workspace is named "alpah"; did you mean "alpha"?',
  }]);
});

Deno.test("createWorkflowSearchRenderer: non-interactive log writes warnings before the list", async () => {
  const lines = await captureLog(() =>
    createWorkflowSearchRenderer("log", undefined, { interactive: false })
      .handlers().completed({
        kind: "completed",
        data: {
          query: "",
          results: [],
          warnings: [{
            code: "foreign_filter",
            term: "type:aws",
            prefix: "type:",
            understoodBy: "behavior",
          }],
        },
      })
  );
  assertStringIncludes(
    stripAnsiCode(lines[0]),
    'Warning: type: filters behavior search only, so "type:aws" was matched as text',
  );
});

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
    warnings: [],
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
    warnings: [],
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
  assert(thrown instanceof UserError);
  assertStringIncludes(thrown.message, "No workspace named");
  assertEquals(thrown.code, "not_found");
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

Deno.test("renderCrossWorkspaceWorkflowResultLine: the name, the counts, then the workspace, with the untrusted glyph before the name", () => {
  const untrusted = frameOf(
    renderCrossWorkspaceWorkflowResultLine(
      crossResult("ab", "deploy", { trusted: false }),
      { showWorkspace: true },
    ),
  );
  assertEquals(untrusted, "! deploy  (3 jobs, 7 steps)  ab");
  const trusted = frameOf(
    renderCrossWorkspaceWorkflowResultLine(crossResult("ab", "deploy"), {
      trustColumn: true,
      showWorkspace: true,
    }),
  );
  assertEquals(trusted, "  deploy  (3 jobs, 7 steps)  ab");
});

Deno.test("renderCrossWorkspaceWorkflowResultLine: one job and one step read in the singular", () => {
  const line = frameOf(
    renderCrossWorkspaceWorkflowResultLine(
      crossResult("ab", "deploy", { jobCount: 1, stepCount: 1 }),
    ),
  );
  assertEquals(line, "deploy  (1 job, 1 step)");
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

function sectionsFrame(sections: PreviewSections): string {
  return `${frameOf(sections.header)}\n${frameOf(sections.body)}`;
}

Deno.test("crossWorkspaceWorkflowPreviewSections: shows the summary and marks an untrusted workspace", () => {
  const frame = sectionsFrame(
    crossWorkspaceWorkflowPreviewSections(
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
    typesFromDefinitions: [`resolved${bad}`],
    workspace: { name: `ws${bad}`, folder: `/repos/f${bad}` },
  });
  const outputs = [
    sectionsFrame(crossWorkspaceWorkflowPreviewSections(hostile, 400)),
    frameOf(
      renderCrossWorkspaceWorkflowResultLine(hostile, { showWorkspace: true }),
    ),
    renderCrossWorkspaceWorkflowScrollback(hostile),
  ];
  for (const output of outputs) {
    assertEquals(output.includes("\x1b"), false, JSON.stringify(output));
    assertEquals(output.includes("\x07"), false, JSON.stringify(output));
    assertEquals(output.includes("\r"), false, JSON.stringify(output));
  }
  const scrollback = outputs[2];
  for (
    const field of ["def", "type", "wf", "k", "v", "desc", "id", "resolved"]
  ) {
    assertStringIncludes(scrollback, field);
  }
});

Deno.test("matchCrossWorkspaceWorkflowPickerItems: word matches are the matches, fuzzy ones are similar, and filters hold", () => {
  const items = [
    crossResult("a", "deploy-web", { tags: { tier: "web" } }),
    crossResult("a", "dploy-api"),
    crossResult("b", "deploy-db", {
      references: { definitions: ["db"], types: [], workflows: [] },
    }),
  ];
  const words = matchCrossWorkspaceWorkflowPickerItems(items, "deploy");
  assertEquals(words.matches.map((i) => i.id), ["a-deploy-web", "b-deploy-db"]);
  assertEquals(words.similar, []);
  const typo = matchCrossWorkspaceWorkflowPickerItems(items, "dploy");
  assertEquals(typo.matches.map((i) => i.id), ["a-dploy-api"]);
  assertEquals(
    typo.similar.map((i) => i.id).sort(),
    ["a-deploy-web", "b-deploy-db"],
  );
  assertEquals(
    matchCrossWorkspaceWorkflowPickerItems(items, "uses:db").matches.map((i) =>
      i.id
    ),
    ["b-deploy-db"],
  );
  const filtered = matchCrossWorkspaceWorkflowPickerItems(
    items,
    "dploy workspace:a",
  );
  assertEquals(filtered.matches.map((i) => i.id), ["a-dploy-api"]);
  assertEquals(filtered.similar.map((i) => i.id), ["a-deploy-web"]);
});

Deno.test("matchCrossWorkspaceWorkflowPickerItems: neither a workspace name nor a description suggests a row", () => {
  const shared =
    "Provisions the shared network, then deploys services and notifies the on-call channel.";
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const items = [
    crossResult("dns-ops", "rollout", { id: uuid(1), description: shared }),
    crossResult("infra", "network", { id: uuid(2), description: shared }),
    crossResult("infra", "zone-sync", {
      id: uuid(3),
      description: "pushes dns records",
    }),
  ];
  const dns = matchCrossWorkspaceWorkflowPickerItems(items, "dns");
  assertEquals(dns.matches.map((i) => i.name), ["zone-sync"]);
  assertEquals(dns.similar, []);
});

Deno.test("matchCrossWorkspaceWorkflowPickerItems: the matches are the rows matchWorkflow accepts, as --json returns", () => {
  const items = [
    crossResult("a", "deploy-web", { description: "ships the web tier" }),
    crossResult("a", "dploy-api"),
    crossResult("b", "backup-db", { tags: { team: "data" } }),
  ];
  for (const q of ["deploy", "tier", "data", "dploy workspace:a", "zzz"]) {
    const query = parseWorkflowQuery(q);
    assertEquals(
      matchCrossWorkspaceWorkflowPickerItems(items, q).matches,
      items.filter((item) => matchWorkflow(query, item)),
      q,
    );
  }
});

Deno.test("crossWorkspaceWorkflowSearchJson: a partly searched workspace carries unsearched, and a fully searched one does not", () => {
  const json = crossWorkspaceWorkflowSearchJson(crossData([], {
    scanned: [
      { workspace: "plain", brokenFiles: 0, matched: 0 },
      {
        workspace: "swamp",
        brokenFiles: 0,
        matched: 3,
        unsearched: [
          {
            kind: "workflows_dir",
            folder: "flows",
            reason: "too_large",
            limit: { name: "files", value: 2 },
          },
          {
            kind: "workflows_dir",
            folder: "../x",
            reason: "outside_workspace",
          },
          { kind: "extension_sources" },
          { kind: "pulled_extensions" },
        ],
      },
    ],
  }));
  assertEquals(json.scanned, [
    { workspace: "plain", brokenFiles: 0, matched: 0 },
    {
      workspace: "swamp",
      brokenFiles: 0,
      matched: 3,
      unsearched: [
        {
          kind: "workflows_dir",
          folder: "flows",
          reason: "too_large",
          limit: { name: "files", value: 2 },
        },
        { kind: "workflows_dir", folder: "../x", reason: "outside_workspace" },
        { kind: "extension_sources" },
        { kind: "pulled_extensions" },
      ],
    },
  ]);
});

Deno.test("crossWorkspaceUnsearchedFooter: names each partly searched workspace and what it left out, escaped", () => {
  const bad = "\x1b]0;pwned\x07\x1b[2J\r";
  assertEquals(
    crossWorkspaceUnsearchedFooter([
      { workspace: "plain", brokenFiles: 0, matched: 1 },
    ]),
    [],
  );
  const lines = crossWorkspaceUnsearchedFooter([
    {
      workspace: `ws${bad}`,
      brokenFiles: 0,
      matched: 0,
      unsearched: [
        { kind: "workflows_dir", folder: `f${bad}`, reason: "unreadable" },
        { kind: "pulled_extensions" },
      ],
    },
  ]).map(stripAnsiCode);
  assertEquals(lines.length, 2);
  assertEquals(lines[0], "Not searched:");
  assertStringIncludes(lines[1], "(could not be read)");
  assertStringIncludes(lines[1], "workflows from pulled extensions");
  for (const char of ["\x1b", "\x07", "\r"]) {
    assertEquals(lines[1].includes(char), false, JSON.stringify(lines[1]));
  }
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
      "deploy  (3 jobs, 7 steps)  apps (untrusted)  team=web",
      "rotate  (1 job, 1 step)    infrastructure",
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

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: non-interactive log with contradictory workspace: filters prints the warning, not that none matches", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log", { interactive: false })
      .handlers().completed({
        kind: "completed",
        data: crossData([], {
          query: "workspace:alpha workspace:beta",
          warnings: [{
            code: "contradictory_workspace_filters",
            workspaces: ["alpha", "beta"],
          }],
        }),
      })
  );
  assertEquals(lines.map(stripAnsiCode), [
    "Warning: workspace:alpha and workspace:beta can't all match: a result belongs to one workspace. Keep one, or drop the workspace: filters and pass --workspace alpha --workspace beta",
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

Deno.test("createCrossWorkspaceWorkflowSearchRenderer: non-interactive log ends with the workspaces it searched only in part", async () => {
  const lines = await captureLog(() =>
    createCrossWorkspaceWorkflowSearchRenderer("log", { interactive: false })
      .handlers().completed({
        kind: "completed",
        data: crossData([crossResult("infra", "deploy")], {
          scanned: [{
            workspace: "infra",
            brokenFiles: 0,
            matched: 1,
            unsearched: [{ kind: "pulled_extensions" }],
          }],
        }),
      })
  );
  assertEquals(lines, [
    "deploy  (3 jobs, 7 steps)  infra",
    "",
    "workflows: 1",
    "Not searched:",
    "  infra: workflows from pulled extensions",
  ]);
});

const MULTI_LINE_DESCRIPTION = Array.from(
  { length: 40 },
  (_, i) =>
    i % 5 === 4
      ? ""
      : i % 3 === 0
      ? `\tindented line ${i}`
      : `line ${i} of a long description`,
).join("\n");

function longDescription(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `l${i}`).join("\n");
}

Deno.test("crossWorkspaceWorkflowPreviewSections: a multi-line description keeps its line breaks, and the header is its own rows", () => {
  const sections = crossWorkspaceWorkflowPreviewSections(
    crossResult("infra", "deploy", {
      description: MULTI_LINE_DESCRIPTION,
      tags: { tier: "web" },
    }),
    61,
  );
  assertEquals(frameOf(sections.header).split("\n").map((l) => l.trim()), [
    "deploy",
    "workspace: infra",
    "folder: /repos/infra",
    "3 jobs, 7 steps",
  ]);
  const body = frameOf(sections.body);
  assertEquals(body.includes("\\x0a"), false);
  assertEquals(body.includes("\\x09"), false);
  const rows = body.split("\n");
  assertEquals(sections.bodyRowCount, 41);
  assertEquals(rows.length, sections.bodyRowCount);
  assertEquals(rows[3], "     indented line 3");
  assertStringIncludes(rows[1], "line 1 of a long description");
  assertStringIncludes(rows[40], "tags: tier=web");
});

Deno.test("crossWorkspaceWorkflowPreviewSections: a description past the row cap ends in a note, and the scrollback prints it whole", () => {
  const item = crossResult("infra", "deploy", {
    description: longDescription(PREVIEW_TEXT_MAX_ROWS * 4),
  });
  const sections = crossWorkspaceWorkflowPreviewSections(item, 61);
  assertEquals(sections.bodyRowCount, PREVIEW_TEXT_MAX_ROWS);
  assertStringIncludes(
    frameOf(sections.body),
    "the rest prints when you press Enter",
  );
  assertStringIncludes(
    renderCrossWorkspaceWorkflowScrollback(item),
    `  l${PREVIEW_TEXT_MAX_ROWS * 4 - 1}`,
  );
});

Deno.test("renderCrossWorkspaceWorkflowScrollback: prints a multi-line description line by line, indented", () => {
  const lines = renderCrossWorkspaceWorkflowScrollback(
    crossResult("infra", "deploy", { description: "first\n\tsecond\n\nthird" }),
  ).split("\n");
  assertEquals(lines.slice(4, 8), ["  first", "      second", "", "  third"]);
});

Deno.test("createWorkflowSearchRenderer: non-interactive log names the types a workflow reaches through its definitions", async () => {
  const renderer = createWorkflowSearchRenderer("log", undefined, {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        query: "uses:command",
        results: [{
          ...workflow("deploy"),
          references: { definitions: ["builder"], types: [], workflows: [] },
          typesFromDefinitions: ["command/shell"],
        }],
      },
    })
  );
  assertEquals(lines, [
    "deploy (1 jobs)\n  uses: builder\n  types via definitions: command/shell",
    "",
    "workflows: 1",
  ]);
});

Deno.test("matchWorkflowPickerItems: uses:<type> keeps a row that reaches the type through a definition", () => {
  const items: WorkflowSearchItem[] = [
    {
      ...workflow("roll-out"),
      references: { definitions: ["web"], types: [], workflows: [] },
      typesFromDefinitions: ["@swamp/kubernetes/deployment"],
    },
    workflow("other"),
  ];
  assertEquals(
    matchWorkflowPickerItems(items, "uses:@swamp/kubernetes").matches.map((
      i,
    ) => i.name),
    ["roll-out"],
  );
});

Deno.test("cross-workspace workflow output: types via definitions show in scrollback, preview and JSON", () => {
  const item = crossResult("infra", "deploy", {
    references: { definitions: ["db"], types: [], workflows: [] },
    typesFromDefinitions: ["@swamp/aws/rds"],
  });
  assertStringIncludes(
    renderCrossWorkspaceWorkflowScrollback(item),
    "  types via definitions: @swamp/aws/rds",
  );
  assertStringIncludes(
    sectionsFrame(crossWorkspaceWorkflowPreviewSections(item, 200)),
    "types via definitions: @swamp/aws/rds",
  );
  const json = crossWorkspaceWorkflowSearchJson(crossData([item]));
  const [result] = json.results as Array<Record<string, unknown>>;
  assertEquals(result.typesFromDefinitions, ["@swamp/aws/rds"]);
  const [plain] = crossWorkspaceWorkflowSearchJson(
    crossData([crossResult("infra", "plain")]),
  ).results as Array<Record<string, unknown>>;
  assertEquals("typesFromDefinitions" in plain, false);
});

Deno.test("cross-workspace workflow output: a workspace whose definitions were not read says so in JSON and the footer", () => {
  const scanned = [
    { workspace: "plain", brokenFiles: 0, matched: 1 },
    {
      workspace: "big",
      brokenFiles: 0,
      matched: 1,
      unresolvedDefinitionTypes: {
        reason: "too_large" as const,
        limit: { name: "files" as const, value: 3 },
      },
    },
    {
      workspace: "slow",
      brokenFiles: 0,
      matched: 0,
      unresolvedDefinitionTypes: { reason: "timed_out" as const },
    },
  ];
  assertEquals(
    crossWorkspaceWorkflowSearchJson(crossData([], { scanned })).scanned,
    scanned,
  );
  assertEquals(crossWorkspaceUnsearchedFooter(scanned).map(stripAnsiCode), [
    "Not searched:",
    "  big: definitions, so uses:<type> matched only types steps name directly (over the files scan limit of 3)",
    "  slow: definitions, so uses:<type> matched only types steps name directly (timed out)",
  ]);
});

Deno.test("crossWorkspaceUnsearchedFooter: the unresolved-types note can be left out, keeping unsearched folders, and names managed config", () => {
  const scanned = [
    {
      workspace: "managed",
      brokenFiles: 0,
      matched: 1,
      unresolvedDefinitionTypes: { reason: "managed_config" as const },
    },
    {
      workspace: "partial",
      brokenFiles: 0,
      matched: 1,
      unsearched: [{ kind: "pulled_extensions" as const }],
      unresolvedDefinitionTypes: { reason: "unreadable" as const },
    },
  ];
  assertEquals(
    crossWorkspaceUnsearchedFooter(scanned, { unresolvedTypes: false }).map(
      stripAnsiCode,
    ),
    ["Not searched:", "  partial: workflows from pulled extensions"],
  );
  assertStringIncludes(
    crossWorkspaceUnsearchedFooter(scanned).map(stripAnsiCode)[1],
    "(managed config)",
  );
});
