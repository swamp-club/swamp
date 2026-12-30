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
import { captureLog } from "./search_list_test_helpers.ts";
import { UserError } from "../../domain/errors.ts";
import { buildErrorJson } from "../output/error_output.ts";
import { parseBehaviorQuery } from "../../domain/models/behavior_query.ts";
import { matchBehavior } from "../../domain/models/behavior_match.ts";
import type {
  CrossWorkspaceBehaviorResult,
  CrossWorkspaceSearchData,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import type {
  ModelSearchData,
  ModelSearchItem,
  ModelSearchStateItem,
} from "../../libswamp/models/search.ts";
import {
  type BuiltInTypeDetailFetcher,
  createCrossWorkspaceSearchRenderer,
  createModelSearchRenderer,
  crossWorkspacePreviewSections,
  crossWorkspaceResultKey,
  crossWorkspaceSearchFooter,
  crossWorkspaceSearchJson,
  matchCrossWorkspacePickerItems,
  matchModelPickerItems,
  type ModelPreviewFetcher,
  type ModelSearchFetchers,
  modelSearchPickerLabels,
  modelSearchStateText,
  type ModelTypeDetailFetcher,
  renderCrossWorkspaceResultLine,
  renderCrossWorkspaceScrollback,
  renderModelResultLine,
} from "./model_search.tsx";

Deno.test("JsonModelSearchRenderer: single match returns envelope shape", async () => {
  const renderer = createModelSearchRenderer("json");
  const handlers = renderer.handlers();

  const items: ModelSearchItem[] = [
    { id: "id-1", name: "unique-model", type: "swamp/echo" },
  ];

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    const data: ModelSearchData = { query: "unique", results: items };
    await handlers.completed({ kind: "completed", data });
  } finally {
    console.log = originalLog;
  }

  assertEquals(logs.length, 1);
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.query, "unique");
  assertEquals(parsed.results.length, 1);
  assertEquals(parsed.results[0].name, "unique-model");
  assertEquals(renderer.selectedItem(), undefined);
});

Deno.test("JsonModelSearchRenderer: multiple matches returns envelope shape", async () => {
  const renderer = createModelSearchRenderer("json");
  const handlers = renderer.handlers();

  const items: ModelSearchItem[] = [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
    { id: "id-2", name: "model-b", type: "swamp/echo" },
  ];

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    const data: ModelSearchData = { query: "model", results: items };
    await handlers.completed({ kind: "completed", data });
  } finally {
    console.log = originalLog;
  }

  assertEquals(logs.length, 1);
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.query, "model");
  assertEquals(parsed.results.length, 2);
  assertEquals(renderer.selectedItem(), undefined);
});

Deno.test("JsonModelSearchRenderer: zero matches returns envelope shape", async () => {
  const renderer = createModelSearchRenderer("json");
  const handlers = renderer.handlers();

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    const data: ModelSearchData = { query: "nonexistent", results: [] };
    await handlers.completed({ kind: "completed", data });
  } finally {
    console.log = originalLog;
  }

  assertEquals(logs.length, 1);
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.query, "nonexistent");
  assertEquals(parsed.results.length, 0);
  assertEquals(renderer.selectedItem(), undefined);
});

async function renderJson(
  fetchers: ModelSearchFetchers,
  items: ModelSearchItem[],
): Promise<{ results: Array<Record<string, unknown>> }> {
  const renderer = createModelSearchRenderer("json", fetchers);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    await renderer.handlers().completed({
      kind: "completed",
      data: { query: "", results: items },
    });
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(logs[0]);
}

Deno.test("JsonModelSearchRenderer: includes methods and globalArgumentsSchema from the type detail", async () => {
  const methods = [
    {
      name: "run",
      description: "Execute the model",
      arguments: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
      kindSource: "none" as const,
    },
  ];
  const globalArgumentsSchema = {
    type: "object",
    properties: { timeout: { type: "number" } },
  };
  const typeDetail: ModelTypeDetailFetcher = (type) =>
    type === "swamp/echo"
      ? Promise.resolve({ methods, globalArgumentsSchema })
      : Promise.reject(new Error("not found"));

  const parsed = await renderJson({ typeDetail }, [
    { id: "id-1", name: "my-model", type: "swamp/echo" },
  ]);

  assertEquals(parsed.results.length, 1);
  assertEquals(parsed.results[0].methods, methods);
  assertEquals(parsed.results[0].globalArgumentsSchema, globalArgumentsSchema);
});

Deno.test("JsonModelSearchRenderer: resolves each distinct type once, by type", async () => {
  const requested: string[] = [];
  const typeDetail: ModelTypeDetailFetcher = (type) => {
    requested.push(type);
    return Promise.resolve({
      methods: [{
        name: type,
        description: "",
        arguments: {},
        kindSource: "none" as const,
      }],
    });
  };

  const parsed = await renderJson({ typeDetail }, [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
    { id: "id-2", name: "model-b", type: "command/shell" },
    { id: "id-3", name: "model-c", type: "swamp/echo" },
  ]);

  assertEquals(requested, ["swamp/echo", "command/shell"]);
  assertEquals(
    parsed.results.map((r) => (r.methods as Array<{ name: string }>)[0].name),
    ["swamp/echo", "command/shell", "swamp/echo"],
  );
});

Deno.test("JsonModelSearchRenderer: never calls the definition preview", async () => {
  let previews = 0;
  const preview: ModelPreviewFetcher = () => {
    previews++;
    return Promise.reject(new Error("unexpected preview"));
  };

  await renderJson({ preview, typeDetail: () => Promise.resolve({}) }, [
    { id: "id-1", name: "model-a", type: "swamp/echo" },
  ]);

  assertEquals(previews, 0);
});

Deno.test("JsonModelSearchRenderer: a type whose detail fails is listed without methods or schema", async () => {
  const typeDetail: ModelTypeDetailFetcher = () =>
    Promise.reject(new Error("type not found"));

  const parsed = await renderJson({ typeDetail }, [
    { id: "id-1", name: "broken-model", type: "missing/type" },
  ]);

  assertEquals(parsed.results.length, 1);
  assertEquals(parsed.results[0].name, "broken-model");
  assertEquals(parsed.results[0].methods, undefined);
  assertEquals(parsed.results[0].globalArgumentsSchema, undefined);
});

Deno.test("modelSearchPickerLabels: the legacy picker keeps its labels and default title", () => {
  assertEquals(modelSearchPickerLabels("model"), {
    itemLabel: "models",
    commandName: undefined,
  });
});

Deno.test("modelSearchPickerLabels: the behavior picker lists behaviors under behavior search", () => {
  assertEquals(modelSearchPickerLabels("behavior"), {
    itemLabel: "behaviors",
    commandName: "behavior search",
  });
});

Deno.test("createModelSearchRenderer: non-interactive log lists matching models under the surface label", async () => {
  const results: ModelSearchItem[] = [
    { id: "id-1", name: "web", type: "command/shell" },
    { id: "id-2", name: "db", type: "swamp/echo" },
  ];
  for (
    const [surface, label] of [["model", "models"], [
      "behavior",
      "behaviors",
    ]] as const
  ) {
    const renderer = createModelSearchRenderer("log", {}, surface, {
      interactive: false,
    });
    const lines = await captureLog(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { query: "web", results },
      })
    );
    assertEquals(lines, ["web (command/shell)", "", `${label}: 1`]);
    assertEquals(modelSearchPickerLabels(surface).itemLabel, label);
  }
});

Deno.test("JsonModelSearchRenderer: re-filters an unfiltered reply from an older serve, keeping description, tags and workspace", async () => {
  const renderer = createModelSearchRenderer("json");
  const items: ModelSearchItem[] = [
    {
      id: "id-1",
      name: "prod-web",
      type: "@swamp/aws/ec2",
      description: "Serves the storefront",
      tags: { env: "prod" },
      workspace: "infra",
    },
    { id: "id-2", name: "prod-db", type: "@swamp/aws/rds" },
    { id: "id-3", name: "web-staging", type: "command/shell" },
  ];
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    await renderer.handlers().completed({
      kind: "completed",
      data: { query: "web prod", results: items },
    });
  } finally {
    console.log = originalLog;
  }
  assertEquals(JSON.parse(logs[0]), {
    query: "web prod",
    results: [items[0]],
    warnings: [],
  });
});

Deno.test("createModelSearchRenderer: non-interactive log applies type: and tag: filters", async () => {
  const renderer = createModelSearchRenderer("log", {}, "behavior", {
    interactive: false,
  });
  const results: ModelSearchItem[] = [
    { id: "id-1", name: "web", type: "@swamp/aws/ec2", tags: { env: "prod" } },
    { id: "id-2", name: "db", type: "@swamp/aws/rds", tags: { env: "dev" } },
    { id: "id-3", name: "sh", type: "command/shell", tags: { env: "prod" } },
  ];
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: { query: "type:@swamp/aws tag:env=prod", results },
    })
  );
  assertEquals(lines, ["web (@swamp/aws/ec2)", "", "behaviors: 1"]);
});

const PICKER_ITEMS: ModelSearchItem[] = [
  { id: "id-1", name: "web-prod", type: "@swamp/aws/ec2", tags: {} },
  { id: "id-2", name: "db-prod", type: "@swamp/aws/rds", tags: {} },
  {
    id: "id-3",
    name: "storefront",
    type: "command/shell",
    description: "Serves prod traffic",
    tags: {},
  },
  { id: "id-4", name: "web-staging", type: "@swamp/aws/ec2", tags: {} },
];

function pickerNames(
  query: string,
  items: readonly ModelSearchItem[] = PICKER_ITEMS,
): { matches: string[]; similar: string[] } {
  const { matches, similar } = matchModelPickerItems(items, query);
  return {
    matches: matches.map((item) => item.name),
    similar: similar.map((item) => item.name),
  };
}

Deno.test("matchModelPickerItems: an empty query matches every item in order", () => {
  assertEquals(pickerNames(""), {
    matches: ["web-prod", "db-prod", "storefront", "web-staging"],
    similar: [],
  });
});

Deno.test("matchModelPickerItems: a typo still finds its behavior as similar", () => {
  assertEquals(pickerNames("webprd"), { matches: [], similar: ["web-prod"] });
});

Deno.test("matchModelPickerItems: word matches, including descriptions, are the matches", () => {
  assertEquals(pickerNames("prod").matches, [
    "web-prod",
    "db-prod",
    "storefront",
  ]);
  // only db-prod has rds as a word; the other two match it fuzzily
  assertEquals(pickerNames("rds"), {
    matches: ["db-prod"],
    similar: ["web-prod", "storefront"],
  });
});

Deno.test("matchModelPickerItems: filters hold for similar rows too", () => {
  assertEquals(pickerNames("type:@swamp/aws/rds webprd"), {
    matches: [],
    similar: [],
  });
  assertEquals(pickerNames("type:@swamp/aws prd"), {
    matches: [],
    similar: ["web-prod", "db-prod"],
  });
  assertEquals(pickerNames("type:command/shell").matches, ["storefront"]);
});

Deno.test("matchModelPickerItems: a UUID id is matched by substring, never fuzzily", () => {
  const items: ModelSearchItem[] = [
    {
      id: "0d0b0000-0000-4000-8000-000000000000",
      name: "cache",
      type: "command/shell",
      tags: {},
    },
  ];
  assertEquals(pickerNames("db", items), { matches: [], similar: [] });
  assertEquals(pickerNames("0d0b0000", items).matches, ["cache"]);
});

function crossResult(
  workspace: string,
  name: string,
  extra: Partial<CrossWorkspaceBehaviorResult> = {},
): CrossWorkspaceBehaviorResult {
  return {
    workspace: { name: workspace, folder: `/repos/${workspace}` },
    trusted: true,
    id: `${workspace}-${name}`,
    name,
    type: "command/shell",
    tags: {},
    methodOverrides: [],
    ...extra,
  };
}

function crossData(
  results: CrossWorkspaceBehaviorResult[],
  extra: Partial<CrossWorkspaceSearchData> = {},
): CrossWorkspaceSearchData {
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

const stubBuiltIn: BuiltInTypeDetailFetcher = (type) =>
  type === "command/shell"
    ? {
      methods: [{
        name: "execute",
        description: "Run it",
        arguments: {},
        kindSource: "none",
      }],
      globalArgumentsSchema: { type: "object" },
    }
    : undefined;

Deno.test("crossWorkspaceSearchJson: results are flat with workspace, folder and trust, and only built-in types carry methods", () => {
  const json = crossWorkspaceSearchJson(
    crossData([
      crossResult("apps", "api", {
        type: "@someone/ext",
        typeVersion: "2",
        description: "the api",
        tags: { env: "prod" },
        methodOverrides: ["create"],
        trusted: false,
      }),
      crossResult("infra", "web"),
    ], {
      query: "a",
      skipped: [
        {
          workspace: "big",
          reason: "too_large",
          limit: { name: "files", value: 3 },
        },
        { workspace: "old", reason: "missing" },
      ],
    }),
    stubBuiltIn,
  );
  const results = json.results as Record<string, unknown>[];
  assertEquals(results[0], {
    workspace: "apps",
    folder: "/repos/apps",
    trusted: false,
    id: "apps-api",
    name: "api",
    type: "@someone/ext",
    typeVersion: "2",
    description: "the api",
    tags: { env: "prod" },
    methodOverrides: ["create"],
  });
  assertEquals(Object.keys(results[1]), [
    "workspace",
    "folder",
    "trusted",
    "id",
    "name",
    "type",
    "tags",
    "methodOverrides",
    "methods",
    "globalArgumentsSchema",
  ]);
  assertEquals(json.query, "a");
  assertEquals(json.scanned, [
    { workspace: "apps", brokenFiles: 0, matched: 1 },
    { workspace: "infra", brokenFiles: 0, matched: 1 },
  ]);
  assertEquals(json.skipped, [
    {
      workspace: "big",
      reason: "too_large",
      limit: { name: "files", value: 3 },
    },
    { workspace: "old", reason: "missing" },
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: JSON prints one object and throws the error event as a UserError", async () => {
  const renderer = createCrossWorkspaceSearchRenderer("json");
  const handlers = renderer.handlers();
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
  assertEquals(buildErrorJson(thrown).code, "not_found");
});

Deno.test("createCrossWorkspaceSearchRenderer: with no workspace registered, log mode names workspace import and create and never opens the picker", async () => {
  const renderer = createCrossWorkspaceSearchRenderer("log");
  const lines = await captureLog(() =>
    renderer.handlers().completed({ kind: "completed", data: crossData([]) })
  );
  assertEquals(lines, [
    "No workspace is registered",
    "Register an existing repo with 'swamp workspace import <path>', or make one with 'swamp workspace create <name>'.",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: when every workspace was skipped, log mode prints the skips and never opens the picker", async () => {
  const renderer = createCrossWorkspaceSearchRenderer("log");
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: crossData([], {
        skipped: [
          { workspace: "old", reason: "missing" },
          { workspace: "slow", reason: "timed_out" },
        ],
      }),
    })
  );
  assertEquals(lines, [
    "No workspace could be searched",
    "Skipped workspaces:",
    "  old: folder not found",
    "  slow: scan timed out",
  ]);
});

Deno.test("crossWorkspaceSearchFooter: prints a plain phrase for each skip reason", () => {
  const lines = crossWorkspaceSearchFooter(crossData([], {
    skipped: [
      { workspace: "a", reason: "missing" },
      { workspace: "b", reason: "not_a_repo" },
      { workspace: "c", reason: "managed_config" },
      { workspace: "d", reason: "unreadable" },
      {
        workspace: "e",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
      { workspace: "f", reason: "too_large" },
      { workspace: "g", reason: "timed_out" },
    ],
  }));
  assertEquals(lines.slice(1), [
    "  a: folder not found",
    "  b: not a swamp repo",
    "  c: uses a managed datastore config (not searched yet)",
    "  d: folder could not be read",
    "  e: over the files scan limit (3)",
    "  f: over a scan limit",
    "  g: scan timed out",
  ]);
});

Deno.test("renderCrossWorkspaceResultLine: leads with the name, then the type, then the workspace", () => {
  const frame = frameOf(
    renderCrossWorkspaceResultLine(crossResult("infra", "web"), {
      showWorkspace: true,
    }),
  );
  assertEquals(frame, "web  (command/shell)  infra");
});

Deno.test("renderCrossWorkspaceResultLine: marks an untrusted result before its name, and pads trusted rows when the column is shown", () => {
  const untrusted = frameOf(
    renderCrossWorkspaceResultLine(
      crossResult("apps", "api", { trusted: false }),
      { trustColumn: true, showWorkspace: true },
    ),
  );
  const trusted = frameOf(
    renderCrossWorkspaceResultLine(crossResult("infra", "web"), {
      trustColumn: true,
      showWorkspace: true,
    }),
  );
  assertEquals(untrusted, "! api  (command/shell)  apps");
  assertEquals(trusted, "  web  (command/shell)  infra");
});

Deno.test("renderCrossWorkspaceResultLine: leaves the workspace out for results from one workspace", () => {
  const frame = frameOf(
    renderCrossWorkspaceResultLine(crossResult("infra", "web")),
  );
  assertEquals(frame, "web  (command/shell)");
});

Deno.test("renderCrossWorkspaceScrollback: includes the definition id, and method names only for built-in types", () => {
  const builtIn = renderCrossWorkspaceScrollback(
    crossResult("infra", "web"),
    stubBuiltIn,
  );
  assertStringIncludes(builtIn, "  id: infra-web");
  assertStringIncludes(builtIn, "  methods: execute");
  const ext = renderCrossWorkspaceScrollback(
    crossResult("apps", "api", { type: "@someone/ext" }),
    stubBuiltIn,
  );
  assertStringIncludes(ext, "  id: apps-api");
  assertEquals(ext.includes("methods:"), false);
});

function sectionsFrame(sections: PreviewSections): string {
  return `${frameOf(sections.header)}\n${frameOf(sections.body)}`;
}

Deno.test("crossWorkspacePreviewSections: shows the summary, marks an untrusted workspace and lists built-in methods only", () => {
  const frame = sectionsFrame(
    crossWorkspacePreviewSections(
      crossResult("apps", "api", {
        trusted: false,
        typeVersion: "2",
        description: "the api",
        tags: { env: "prod" },
        methodOverrides: ["create"],
      }),
      stubBuiltIn,
      80,
    ),
  );
  for (
    const text of [
      "workspace: apps (untrusted)",
      "folder: /repos/apps",
      "type: command/shell",
      "version: 2",
      "the api",
      "tags: env=prod",
      "overrides: create",
      "execute",
    ]
  ) {
    assertStringIncludes(frame, text);
  }
  const ext = sectionsFrame(
    crossWorkspacePreviewSections(
      crossResult("apps", "api", { type: "@someone/ext" }),
      stubBuiltIn,
      80,
    ),
  );
  assertEquals(ext.includes("Methods:"), false);
});

Deno.test("cross-workspace output escapes control characters and terminal escapes from another workspace", () => {
  const hostile = crossResult("apps", "na\x1b[31mme", {
    id: "id\x1b]0;pwned\x07",
    description: "desc\x1b]0;pwned\x07\nnext",
    tags: { "k\x1b[2J": "v\r" },
  });
  const outputs = [
    sectionsFrame(crossWorkspacePreviewSections(hostile, undefined, 200)),
    frameOf(
      renderCrossWorkspaceResultLine(hostile, { showWorkspace: true }),
    ),
    renderCrossWorkspaceScrollback(hostile),
    // line 0 is the footer's own colored heading
    crossWorkspaceSearchFooter(crossData([], {
      skipped: [{ workspace: "bad\x1b[0m", reason: "missing" }],
    }))[1],
  ];
  for (const output of outputs) {
    assertEquals(output.includes("\x1b"), false, JSON.stringify(output));
    assertEquals(output.includes("\x07"), false, JSON.stringify(output));
    assertEquals(output.includes("\r"), false, JSON.stringify(output));
  }
});

Deno.test("crossWorkspaceSearchFooter: lists skipped workspaces with a plain reason, and broken-file counts", () => {
  const lines = crossWorkspaceSearchFooter(crossData([], {
    scanned: [
      { workspace: "apps", brokenFiles: 2, matched: 0 },
      { workspace: "infra", brokenFiles: 0, matched: 1 },
    ],
    skipped: [
      {
        workspace: "big",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
      { workspace: "old", reason: "missing" },
    ],
  })).map(stripAnsiCode);
  assertEquals(lines, [
    "Skipped workspaces:",
    "  big: over the files scan limit (3)",
    "  old: folder not found",
    "Unreadable definition files:",
    "  apps: 2",
  ]);
});

Deno.test("crossWorkspaceResultKey: the same id in two workspaces gets two keys", () => {
  const a = crossResult("a", "web", { id: "same" });
  const b = crossResult("b", "web", { id: "same" });
  assert(crossWorkspaceResultKey(a) !== crossWorkspaceResultKey(b));
});

Deno.test("matchCrossWorkspacePickerItems: word matches keep workspace order, fuzzy ones are similar, and filters hold", () => {
  const items = [
    crossResult("apps", "web-api"),
    crossResult("apps", "wexb"),
    crossResult("infra", "web"),
  ];
  const web = matchCrossWorkspacePickerItems(items, "web");
  assertEquals(
    web.matches.map(crossWorkspaceResultKey),
    [items[0], items[2]].map(crossWorkspaceResultKey),
  );
  assertEquals(
    web.similar.map(crossWorkspaceResultKey),
    [items[1]].map(crossWorkspaceResultKey),
  );
  const filtered = matchCrossWorkspacePickerItems(items, "web workspace:infra");
  assertEquals(filtered.matches.map((r) => r.workspace.name), ["infra"]);
  assertEquals(filtered.similar, []);
  assertEquals(matchCrossWorkspacePickerItems(items, ""), {
    matches: items,
    similar: [],
  });
});

Deno.test("matchCrossWorkspacePickerItems: a workspace name alone never matches or suggests a row", () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const items = [
    crossResult("aws-infra", "web", { id: uuid(1) }),
    crossResult("aws-infra", "cache", { id: uuid(2) }),
    crossResult("apps", "aws-sync", { id: uuid(3) }),
  ];
  const aws = matchCrossWorkspacePickerItems(items, "aws");
  assertEquals(aws.matches.map((r) => r.name), ["aws-sync"]);
  assertEquals(aws.similar, []);
  // as when --workspace names the workspace being searched for
  assertEquals(
    matchCrossWorkspacePickerItems(items, "infra workspace:aws-infra"),
    { matches: [], similar: [] },
  );
});

Deno.test("matchCrossWorkspacePickerItems: the matches are the rows matchBehavior accepts, as --json returns", () => {
  const items = [
    crossResult("apps", "web-api", { description: "serves the api" }),
    crossResult("apps", "wexb"),
    crossResult("infra", "db", { tags: { tier: "data" } }),
    crossResult("infra", "web"),
  ];
  for (const q of ["web", "api", "data", "db workspace:infra", "zzz"]) {
    const query = parseBehaviorQuery(q);
    assertEquals(
      matchCrossWorkspacePickerItems(items, q).matches,
      items.filter((item) => matchBehavior(query, item)),
      q,
    );
  }
});

function plainBehaviorRenderer() {
  return createCrossWorkspaceSearchRenderer("log", {}, "behavior", {
    interactive: false,
  });
}

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log prints one line per result, the count and the skips, and never opens the picker", async () => {
  const renderer = plainBehaviorRenderer();
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: crossData(
        [
          crossResult("apps", "web", {
            trusted: false,
            tags: { team: "web", tier: "front" },
          }),
          crossResult("infrastructure", "db", { type: "@swamp/aws/rds" }),
        ],
        { skipped: [{ workspace: "old", reason: "missing" }] },
      ),
    })
  );
  assertEquals(lines, [
    [
      "web  (command/shell)   apps (untrusted)  team=web, tier=front",
      "db   (@swamp/aws/rds)  infrastructure",
    ].join("\n"),
    "",
    "behaviors: 2",
    "Skipped workspaces:",
    "  old: folder not found",
  ]);
  assertEquals(renderer.selectedItem(), undefined);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log names the workspace in full and marks nothing when every workspace is trusted", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([
        crossResult("platform-infrastructure-staging-east", "web"),
      ]),
    })
  );
  assertEquals(lines, [
    "web  (command/shell)  platform-infrastructure-staging-east",
    "",
    "behaviors: 1",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log says nothing matched and still counts unreadable files", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], {
        query: "nomatch",
        scanned: [{ workspace: "infra", brokenFiles: 2, matched: 0 }],
      }),
    })
  );
  assertEquals(lines, [
    "No matching behaviors found",
    "Unreadable definition files:",
    "  infra: 2",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log with a workspace: filter that names no registered workspace says so, not that none is registered", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], { query: "aws workspace:nope" }),
    })
  );
  assertEquals(lines, [
    "No registered workspace matches the workspace: filter",
    "Run 'swamp workspace list' to see them, or 'swamp workspace import <path>' to register one.",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log with no workspace registered names workspace import and create", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], { query: "aws" }),
    })
  );
  assertEquals(lines, [
    "No workspace is registered",
    "Register an existing repo with 'swamp workspace import <path>', or make one with 'swamp workspace create <name>'.",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log escapes control characters from an untrusted workspace", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([
        crossResult("apps\x07", "web\x07", {
          trusted: false,
          type: "evil\x07type",
          tags: { "k\x07": "v\x07" },
        }),
      ]),
    })
  );
  assertEquals(lines[0].includes("\x07"), false);
  assertStringIncludes(lines[0], "web");
});

Deno.test("crossWorkspacePreviewSections: a multi-line description keeps its line breaks, and the header is its own rows", () => {
  const sections = crossWorkspacePreviewSections(
    crossResult("apps", "api", {
      typeVersion: "2",
      description: "first\n\tsecond\n\nthird",
    }),
    stubBuiltIn,
    61,
  );
  assertEquals(frameOf(sections.header).split("\n").map((l) => l.trim()), [
    "api",
    "workspace: apps",
    "folder: /repos/apps",
    "type: command/shell",
    "version: 2",
  ]);
  const rows = frameOf(sections.body).split("\n");
  assertEquals(rows.length, sections.bodyRowCount);
  assertEquals(rows.slice(0, 4).map((r) => r.trimEnd()), [
    " first",
    "     second",
    "",
    " third",
  ]);
  assertStringIncludes(rows.join("\n"), "Methods:");
  assertEquals(rows.join("\n").includes("\\x0a"), false);
});

Deno.test("crossWorkspacePreviewSections: a description past the row cap ends in a note, and the scrollback prints it whole", () => {
  const lines = PREVIEW_TEXT_MAX_ROWS * 4;
  const item = crossResult("apps", "api", {
    description: Array.from({ length: lines }, (_, i) => `l${i}`).join("\n"),
  });
  const sections = crossWorkspacePreviewSections(item, undefined, 61);
  assertEquals(sections.bodyRowCount, PREVIEW_TEXT_MAX_ROWS);
  assertStringIncludes(
    frameOf(sections.body),
    "the rest prints when you press Enter",
  );
  assertStringIncludes(
    renderCrossWorkspaceScrollback(item),
    `  l${lines - 1}`,
  );
});

Deno.test("renderCrossWorkspaceScrollback: prints a multi-line description line by line, indented", () => {
  const lines = renderCrossWorkspaceScrollback(
    crossResult("apps", "api", { description: "first\n\tsecond\n\nthird" }),
  ).split("\n");
  assertEquals(lines.slice(4, 8), ["  first", "      second", "", "  third"]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log prints a scope warning before the rows, leaving a named skip to the skip list", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([crossResult("apps", "web")], {
        query: "web uses:deploy",
        skipped: [{ workspace: "gone", reason: "missing" }],
        warnings: [
          {
            code: "named_workspace_skipped",
            workspace: "gone",
            reason: "missing",
          },
          {
            code: "foreign_filter",
            term: "uses:deploy",
            prefix: "uses:",
            understoodBy: "workflow",
          },
        ],
      }),
    })
  );
  assertEquals(lines.map(stripAnsiCode), [
    `Warning: uses: filters workflow search only, so "uses:deploy" was matched as text; try 'swamp workflow search'`,
    "web  (command/shell)  apps",
    "",
    "behaviors: 1",
    "Skipped workspaces:",
    "  gone: folder not found",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log with a mistyped workspace: filter that left nothing to search prints the warning in place of the generic line", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], {
        query: "workspace:platform-infr",
        warnings: [{
          code: "unknown_workspace",
          workspace: "platform-infr",
          suggestion: "platform-infra",
        }],
      }),
    })
  );
  assertEquals(lines.map(stripAnsiCode), [
    'Warning: No registered workspace is named "platform-infr"; did you mean "platform-infra"?',
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log with a workspace: filter outside --workspace says which flag to add", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], {
        query: "workspace:alpha",
        warnings: [{
          code: "workspace_not_searched",
          workspace: "alpha",
          scope: "workspaces",
        }],
      }),
    })
  );
  assertEquals(lines.map(stripAnsiCode), [
    "Warning: workspace:alpha names a workspace this search left out; add --workspace alpha",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: non-interactive log with only a foreign filter still prints the generic no-match line after it", async () => {
  const lines = await captureLog(() =>
    plainBehaviorRenderer().handlers().completed({
      kind: "completed",
      data: crossData([], {
        query: "workspace:nope uses:x",
        warnings: [{
          code: "foreign_filter",
          term: "uses:x",
          prefix: "uses:",
          understoodBy: "workflow",
        }],
      }),
    })
  );
  assertEquals(lines.map(stripAnsiCode), [
    `Warning: uses: filters workflow search only, so "uses:x" was matched as text; try 'swamp workflow search'`,
    "No registered workspace matches the workspace: filter",
    "Run 'swamp workspace list' to see them, or 'swamp workspace import <path>' to register one.",
  ]);
});

Deno.test("createCrossWorkspaceSearchRenderer: a non-interactive error keeps its code", async () => {
  const handlers = plainBehaviorRenderer().handlers();
  let thrown: unknown;
  try {
    await handlers.error(
      {
        kind: "error",
        error: { code: "not_found", message: 'No workspace named "nope"' },
      } as Parameters<typeof handlers.error>[0],
    );
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof UserError);
  assertEquals(buildErrorJson(thrown).code, "not_found");
});

Deno.test("createModelSearchRenderer: JSON carries a warning's code and CLI message", async () => {
  const lines = await captureLog(() =>
    createModelSearchRenderer("json").handlers().completed({
      kind: "completed",
      data: {
        query: "workspace:apps",
        results: [],
        warnings: [{
          code: "workspace_not_searched",
          workspace: "apps",
          scope: "current_repo",
          currentWorkspace: "infra",
        }],
      },
    })
  );
  assertEquals(JSON.parse(lines.join("\n")).warnings, [{
    code: "workspace_not_searched",
    workspace: "apps",
    scope: "current_repo",
    currentWorkspace: "infra",
    message:
      'workspace:apps only filters this repo, registered as "infra"; use --workspace apps to search that workspace',
  }]);
});

Deno.test("createModelSearchRenderer: a --server list words warnings for the server's repo, without --workspace", async () => {
  const lines = await captureLog(() =>
    createModelSearchRenderer("log", {}, "behavior", {
      interactive: false,
      remote: true,
    }).handlers().completed({
      kind: "completed",
      data: {
        query: "workspace:apps",
        results: [],
        warnings: [{
          code: "workspace_not_searched",
          workspace: "apps",
          scope: "current_repo",
          currentWorkspace: "infra",
        }],
      },
    })
  );
  assertEquals(
    stripAnsiCode(lines[0]),
    'Warning: workspace:apps only filters the server\'s repo, registered as "infra"',
  );
});

Deno.test("createModelSearchRenderer: a search filtered by state lists each row's state, and JSON carries it", async () => {
  const results: ModelSearchStateItem[] = [
    {
      id: "id-1",
      name: "web",
      type: "command/shell",
      lifecycle: { state: "review" },
    },
    {
      id: "id-2",
      name: "db",
      type: "swamp/echo",
      lifecycle: { state: "draft", noRecord: true },
    },
    {
      id: "id-3",
      name: "old",
      type: "swamp/echo",
      lifecycle: { state: null, reason: "lifecycle_changed" },
    },
  ];
  const renderer = createModelSearchRenderer("log", {}, "behavior", {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: { query: "", results },
    })
  );
  assertEquals(lines, [
    [
      "web (command/shell) state: review",
      "db (swamp/echo) state: draft (no record)",
      "old (swamp/echo) state: unknown (lifecycle_changed)",
    ].join("\n\n"),
    "",
    "behaviors: 3",
  ]);
  const json = await captureLog(() =>
    createModelSearchRenderer("json").handlers().completed({
      kind: "completed",
      data: { query: "", results },
    })
  );
  assertEquals(
    JSON.parse(json.join("\n")).results.map((r: ModelSearchStateItem) =>
      r.lifecycle
    ),
    results.map((r) => r.lifecycle),
  );
});

Deno.test("modelSearchStateText: names a behavior --adopt was not permitted to adopt", () => {
  assertEquals(
    modelSearchStateText({
      id: "id-1",
      name: "web",
      type: "command/shell",
      lifecycle: {
        state: "draft",
        noRecord: true,
        reason: "adopt_not_permitted",
      },
    }),
    "state: draft (no record; not adopted: run is not permitted)",
  );
});

Deno.test("modelSearchStateText: empty for a search not filtered by state", () => {
  assertEquals(
    modelSearchStateText({ id: "id-1", name: "web", type: "command/shell" }),
    "",
  );
});

Deno.test("renderModelResultLine: a picker row shows its state only on a search filtered by state", () => {
  const plain = render(
    renderModelResultLine({ id: "id-1", name: "web", type: "command/shell" }),
  );
  assertEquals(stripAnsiCode(plain.lastFrame() ?? ""), "web (command/shell)");
  plain.unmount();
  const filtered = render(
    renderModelResultLine({
      id: "id-1",
      name: "web",
      type: "command/shell",
      lifecycle: { state: "draft", noRecord: true },
    }),
  );
  assertEquals(
    stripAnsiCode(filtered.lastFrame() ?? ""),
    "web (command/shell) state: draft (no record)",
  );
  filtered.unmount();
});

Deno.test("createModelSearchRenderer: non-interactive log names a --state filter that left nothing, and words an undeclared state", async () => {
  const renderer = createModelSearchRenderer("log", {}, "behavior", {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        query: "",
        results: [],
        state: ["review", "bogus"],
        warnings: [{ code: "undeclared_lifecycle_state", state: "bogus" }],
      },
    })
  );
  assertEquals(lines, [
    'Warning: No lifecycle in this repo declares the state "bogus", so no behavior can be in it',
    "No matching behaviors found",
    "No behaviors in state review or bogus",
  ]);
});

Deno.test("createModelSearchRenderer: non-interactive log without a --state filter keeps the plain empty message", async () => {
  const renderer = createModelSearchRenderer("log", {}, "behavior", {
    interactive: false,
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: { query: "nomatch", results: [] },
    })
  );
  assertEquals(lines, ["No matching behaviors found"]);
});

Deno.test("createModelSearchRenderer: log marks an auto-created row and ends with what the search left out", async () => {
  const renderer = createModelSearchRenderer("log", {}, "behavior", {
    interactive: false,
    leftOutNote: "not searched",
  });
  for (
    const [results, expected] of [
      [
        [{
          id: "id-1",
          name: "web",
          type: "command/shell",
          autoCreated: true as const,
        }],
        ["web (command/shell) (auto)", "", "behaviors: 1", "not searched"],
      ],
      [[], ["No matching behaviors found", "not searched"]],
    ] as const
  ) {
    const lines = await captureLog(() =>
      renderer.handlers().completed({
        kind: "completed",
        data: { query: "", results: [...results] },
      })
    );
    assertEquals(lines, [...expected]);
  }
});

Deno.test("createModelSearchRenderer: json carries autoCreated and includesAuto, never the note", async () => {
  const renderer = createModelSearchRenderer("json", {}, "behavior", {
    leftOutNote: "not searched",
  });
  const lines = await captureLog(() =>
    renderer.handlers().completed({
      kind: "completed",
      data: {
        query: "",
        results: [{
          id: "id-1",
          name: "web",
          type: "command/shell",
          autoCreated: true,
        }],
        includesAuto: true,
      },
    })
  );
  const printed = lines.join("\n");
  assertEquals(printed.includes("not searched"), false);
  const data = JSON.parse(printed);
  assertEquals(data.includesAuto, true);
  assertEquals(data.results[0].autoCreated, true);
});

Deno.test("renderModelResultLine: a picker row marks an auto-created behavior", () => {
  const row = render(
    renderModelResultLine({
      id: "id-1",
      name: "web",
      type: "command/shell",
      autoCreated: true,
    }),
  );
  assertEquals(
    stripAnsiCode(row.lastFrame() ?? ""),
    "web (command/shell) (auto)",
  );
  row.unmount();
});

Deno.test("modelSearchStateText: a lost move names its method and start time and says a run may still be in progress", () => {
  assertEquals(
    modelSearchStateText({
      id: "id-1",
      name: "web",
      type: "command/shell",
      lifecycle: {
        state: null,
        reason: "lifecycle_transition_lost",
        pending: {
          method: "finish",
          from: "review",
          to: "done",
          startedAt: "2026-12-14T00:00:00.000Z",
        },
      },
    }),
    "state: unknown (lifecycle_transition_lost) finish started 2026-12-14T00:00:00.000Z; a run may still be in progress",
  );
});
