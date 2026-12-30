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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import {
  arrangeWorkspaces,
  type ConsoleHeldBy,
  type ConsoleWorkspace,
  type ConsoleWorkspaceDetail,
  filterWorkspaces,
  heldByLabel,
  NO_FILTERS,
  type WorkspaceFilters,
} from "../../client/host_console_workspaces.ts";
import { LOG_LOADING } from "../../client/host_console_log.ts";
import { WorkspacesView } from "./WorkspacesView.tsx";
import { ReposInWorkspaces } from "./ReposInWorkspaces.tsx";
import { statePill } from "./WorkspaceTable.tsx";

const copy = () => Promise.resolve(true);

const EDGE: ConsoleWorkspace = {
  name: "edge-dns",
  address: "https://host.example/w/edge-dns",
  wanted: "active",
  state: "ready",
  restarts: 1,
  reason: null,
  whose: "host",
  heldBy: "terminal",
  changedAt: "2026-11-17T10:00:00.000Z",
  observedAt: "2026-11-17T10:00:05.000Z",
  retryAt: null,
  authMode: null,
  approvalExpiresAt: null,
  allowed: { suspend: true, resume: true, delete: true, approve: false },
};

const EDGE_DETAIL: ConsoleWorkspaceDetail = {
  ...EDGE,
  creator: "user:alice",
  creatorName: null,
  upSince: null,
  lastExit: null,
  refusal: null,
  registeredAt: null,
  folder: null,
  repo: null,
  approval: null,
};

const COST: ConsoleWorkspace = {
  name: "cost",
  address: "https://host.example/w/cost",
  wanted: "active",
  state: "stopped",
  restarts: 0,
  reason: "Its terminal closed, so the host stopped it.",
  whose: "operator",
  heldBy: "terminal_closed",
  changedAt: null,
  observedAt: "2026-11-17T12:00:00.000Z",
  retryAt: null,
  authMode: null,
  approvalExpiresAt: null,
  allowed: { suspend: false, resume: false, delete: false, approve: false },
};

const INFRA: ConsoleWorkspace = {
  ...EDGE,
  name: "infra",
  address: "https://host.example/w/infra",
  state: "backoff",
  restarts: 4,
  whose: "operator",
};

const REFUSED: ConsoleWorkspace = {
  ...EDGE,
  name: "refused",
  address: "https://host.example/w/refused",
  state: "stopped",
  restarts: 0,
  reason: "The host reported a problem with it.",
  heldBy: "background",
};

const FRESH: ConsoleWorkspace = {
  ...EDGE,
  name: "fresh",
  address: "https://host.example/w/fresh",
  wanted: "suspended",
  state: null,
  restarts: 0,
  heldBy: "not_running",
  changedAt: null,
  observedAt: null,
};

function render(
  props: Partial<Parameters<typeof WorkspacesView>[0]> = {},
): string {
  const list = "list" in props ? props.list : [COST, EDGE];
  const filters = props.filters ?? NO_FILTERS;
  return renderToStaticMarkup(
    <WorkspacesView
      list={list}
      unreadable={false}
      selected={null}
      selectedDetail={null}
      authMode="oauth"
      host={{ kind: "loading" }}
      onSelect={() => {}}
      copy={copy}
      actionSteps={{}}
      onAction={() => {}}
      onNewWorkspace={() => {}}
      log={LOG_LOADING}
      onLogRetry={() => {}}
      filters={filters}
      onFilters={() => {}}
      arrangement={arrangeWorkspaces(filterWorkspaces(list ?? [], filters))}
      onHover={() => {}}
      {...props}
    />,
  );
}

function named(query: string): WorkspaceFilters {
  return { query, state: "all" };
}

function chips(html: string): string[] {
  return [
    ...html.matchAll(
      /<button type="button" class="host-console-chip([^"]*)" aria-pressed="(true|false)">(.*?)<\/button>/g,
    ),
  ].map(([, tone, pressed, body]) =>
    `${text(body).trim()}${tone}${pressed === "true" ? " pressed" : ""}`
  );
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

Deno.test("WorkspacesView: the table has a name, a state with its reason, Held by and an action, and leaves Whose and the path to the details", () => {
  const html = render();
  for (
    const expected of [
      ">Name<",
      ">State<",
      ">Held by<",
      ">Action<",
      ">Ready<",
      ">Stopped<",
      "Terminal closed",
      "Its terminal closed, so the host stopped it.",
      "Terminal",
      'href="/dashboard/workspaces/edge-dns"',
    ]
  ) {
    assertStringIncludes(html, expected);
  }
  assertEquals((html.match(/role="columnheader"/g) ?? []).length, 4);
  for (const gone of ["Whose", "Your repo", "Created here", "/w/cost<"]) {
    assert(!html.includes(gone), gone);
  }
  const details = text(render({ selected: "cost" }));
  assertStringIncludes(details, "Whose Your repo");
  assertStringIncludes(details, "Restarts 0");
});

Deno.test("WorkspacesView: the page never says owner on its own", () => {
  const html = render({ selected: "edge-dns", selectedDetail: EDGE_DETAIL });
  assert(!/\bowners?\b/i.test(text(html)), text(html));
});

Deno.test("WorkspacesView: the selected workspace's details, with its creator when it was created here", () => {
  const html = render({ selected: "edge-dns", selectedDetail: EDGE_DETAIL });
  assertStringIncludes(html, 'aria-selected="true"');
  assertStringIncludes(html, "Workspace edge-dns");
  assertStringIncludes(text(html), "Created by alice");
  assertStringIncludes(html, "https://host.example/w/edge-dns");
  assertStringIncludes(text(html), "Restarts 1");
});

Deno.test("WorkspacesView: no creator for the operator's own repo, and no change time says so", () => {
  const html = render({
    selected: "cost",
    selectedDetail: { ...EDGE_DETAIL, ...COST },
  });
  assert(!html.includes("Created by"));
  assertStringIncludes(html, "Not recorded");
});

Deno.test("WorkspacesView: a selection the list no longer has says it is gone", () => {
  const html = render({ selected: "removed" });
  assertStringIncludes(html, "This workspace is no longer on the host.");
  assert(!html.includes("Log of removed"));
});

Deno.test("WorkspacesView: the selected workspace's details end with its log", () => {
  const html = render({ selected: "edge-dns" });
  assertStringIncludes(html, 'aria-label="Log of edge-dns"');
  assertStringIncludes(html, "Loading log");
});

Deno.test("WorkspacesView: no workspaces shows the empty state with swamp serve --via-host to copy", () => {
  const html = render({ list: [] });
  assertStringIncludes(html, "No workspaces yet");
  assertStringIncludes(html, "swamp serve --via-host");
  assert(!html.includes("<table"));
});

Deno.test("WorkspacesView: the empty state names the address, the terminal and New workspace, with no legend", () => {
  const html = render({ list: [] });
  const said = text(html);
  assertStringIncludes(html, "/w/&lt;name&gt;");
  assertStringIncludes(said, "It runs while that terminal stays open.");
  assertStringIncludes(said, "Or create an empty one with New workspace.");
  assert(!said.includes("runs until suspended"), said);
});

// keyed by the type, so a new Held by value fails the type check until it is listed
const EVERY_HELD_BY: Record<ConsoleHeldBy, true> = {
  background: true,
  not_running: true,
  stopped_by_terminal: true,
  terminal_closed: true,
  terminal: true,
};

Deno.test("WorkspacesView: a legend behind the Held by header explains every Held by label and Keep running", () => {
  const labels = [
    ...(Object.keys(EVERY_HELD_BY) as ConsoleHeldBy[]).map(heldByLabel),
    heldByLabel(null),
  ];
  for (const props of [{}, { list: [], selected: "edge-dns" }]) {
    const said = text(render(props));
    for (const label of labels) {
      assertStringIncludes(said, `${label}:`);
    }
    for (
      const expected of [
        "Terminal: started by swamp serve --via-host ; it stops when that terminal exits.",
        "Stopped by its terminal: its swamp serve --via-host was stopped with Ctrl-C.",
        "Terminal closed: its terminal exited, so the host stopped it.",
        "Background: runs until suspended.",
        "Not running: suspended, being removed, or not yet started by the host.",
        "Unknown: the host could not read its wanted or status file.",
        "Keep running turns a terminal workspace into a background one.",
      ]
    ) {
      assertStringIncludes(said, expected);
    }
  }
});

Deno.test("WorkspacesView: the legend goes with the table when a filter matches nothing, and stays when one matches", () => {
  assert(!render({ filters: named("lake") }).includes("runs until suspended"));
  assertStringIncludes(
    render({ filters: named("EDGE") }),
    "runs until suspended",
  );
});

Deno.test("WorkspacesView: no legend while loading or when the list could not be read", () => {
  for (const props of [{ list: undefined }, { list: null, unreadable: true }]) {
    assert(!render(props).includes("runs until suspended"));
  }
});

Deno.test("WorkspacesView: the selected workspace's log follows the root's auth mode", () => {
  assertStringIncludes(
    text(render({ selected: "edge-dns" })),
    "needs read on workspace-log:edge-dns",
  );
  const none = text(render({ selected: "edge-dns", authMode: "none" }));
  assertStringIncludes(
    none,
    "In auth mode none, anyone who can reach the host",
  );
  assert(!none.includes("workspace-log:"), none);
});

Deno.test("WorkspacesView: a list that could not be read is an error, not the empty state", () => {
  const html = render({ list: null, unreadable: true });
  assertStringIncludes(html, "could not be read");
  assert(!html.includes("No workspaces yet"));
});

Deno.test("WorkspacesView: a failed read keeps the last list on screen and says it is the last one read", () => {
  const html = render({ unreadable: true, selected: "edge-dns" });
  assertStringIncludes(text(html), "could not be read just now");
  assertStringIncludes(html, "<table");
  assertStringIncludes(html, "Workspace edge-dns");
  assert(!render().includes("could not be read"));
});

Deno.test("WorkspacesView: the details say what the host should keep the workspace at", () => {
  const html = render({ selected: "cost" });
  assertStringIncludes(text(html), "Should be running");
  assert(!html.includes(">Wanted<"));
});

Deno.test("WorkspacesView: nothing read yet shows loading", () => {
  const html = render({ list: undefined });
  assertStringIncludes(html, "Loading workspaces");
  assert(!html.includes("No workspaces yet"));
});

Deno.test("WorkspacesView: the auth mode none banner shows only in auth mode none", () => {
  assertStringIncludes(
    render({ authMode: "none" }),
    "Anyone on this machine can manage these workspaces",
  );
  assert(!render().includes("Anyone on this machine"));
});

Deno.test("WorkspacesView: the host strip comes first, above the Workspaces header and the auth mode none banner", () => {
  const html = render({
    authMode: "none",
    host: {
      kind: "read",
      record: {
        kind: "found",
        address: "http://localhost:8080",
        version: "20261214.1",
        startedBy: "detached",
        state: "listening",
        live: true,
        uptimeMs: null,
        capabilities: null,
      },
      receivedAt: 0,
    },
  });
  const strip = html.indexOf("host-console-strip");
  assert(strip !== -1);
  assert(strip < html.indexOf("<h1>Workspaces</h1>"));
  assert(strip < html.indexOf("Anyone on this machine"));
  assertStringIncludes(text(html), "Host listening http://localhost:8080");
  assertStringIncludes(text(html), "Root auth: none");
});

Deno.test("ReposInWorkspaces: names the view and links each workspace to the same view in it", () => {
  const html = renderToStaticMarkup(
    <ReposInWorkspaces
      title="Workflows"
      rest="/workflows/deploy"
      workspaces={[COST, EDGE]}
    />,
  );
  assertStringIncludes(html, "This page lives in each workspace");
  assertStringIncludes(text(html), "Open Workflows in one of its workspaces");
  assertStringIncludes(html, 'href="/dashboard/w/cost/workflows/deploy"');
  assertStringIncludes(html, 'href="/dashboard/w/edge-dns/workflows/deploy"');
  assertEquals((html.match(/host-console-reason/g) ?? []).length, 1);
});

Deno.test("ReposInWorkspaces: an unread list shows the panel without a picker", () => {
  const html = renderToStaticMarkup(
    <ReposInWorkspaces title="Data" rest="/data" workspaces={null} />,
  );
  assertStringIncludes(text(html), "Open Data in one of its workspaces");
  assert(!html.includes("host-console-picker"));
});

Deno.test("statePill: red for failed and refused, amber for backing off and a closed terminal, grey for a suspend", () => {
  const pill = (props: Partial<ConsoleWorkspace>) =>
    statePill({ ...EDGE, ...props });
  assertEquals(
    (["ready", "starting", "backoff", "failed", null] as const).map((state) =>
      pill({ state })
    ),
    ["healthy", "pending", "degraded", "failed", "idle"],
  );
  assertEquals(statePill(REFUSED), "failed");
  assertEquals(statePill(COST), "suspended");
  assertEquals(
    pill({ state: "stopped", wanted: "suspended", heldBy: "not_running" }),
    "idle",
  );
  assertEquals(
    pill({
      state: "stopped",
      wanted: "suspended",
      heldBy: "stopped_by_terminal",
    }),
    "idle",
  );
});

Deno.test("WorkspacesView: the page header offers New workspace, and the inspector carries the actions", () => {
  const header = render().match(
    /<button type="button" class="[^"]*"><svg[^>]*>.*?<\/svg>New workspace<\/button>/,
  )?.[0] ?? "";
  assertStringIncludes(header, 'class="btn-sm host-console-primary"');
  assertStringIncludes(header, '<svg aria-hidden="true"');
  const html = render({ selected: "edge-dns" });
  assertStringIncludes(html, ">Keep running</button>");
  assertStringIncludes(html, 'aria-label="Actions"');
});

Deno.test("WorkspacesView: under the heading, a chip for all and for each state that has workspaces", () => {
  const html = render({ list: [COST, EDGE, FRESH, INFRA, REFUSED] });
  assertEquals(chips(html), [
    "All 5 pressed",
    "Refused 1 is-failed",
    "Backing off 1 is-warning",
    "Ready 1",
    "Stopped 1",
    "Not running 1",
  ]);
  assert(!text(html).includes(" backoff"));
});

Deno.test("WorkspacesView: a chosen state filters the table with the name, and the chips keep the host's counts", () => {
  const list = [COST, EDGE, INFRA, { ...INFRA, name: "lake" }];
  const html = render({ list, filters: { query: "inf", state: "backoff" } });
  assertEquals(chips(html), [
    "All 4",
    "Backing off 2 is-warning pressed",
    "Ready 1",
    "Stopped 1",
  ]);
  assertStringIncludes(html, '<span class="panel-count">1 of 4</span>');
  assertStringIncludes(
    html,
    'href="/dashboard/workspaces/infra?q=inf&amp;state=backoff"',
  );
  assert(!html.includes("/dashboard/workspaces/lake"));
});

Deno.test("WorkspacesView: a chosen state that empties keeps its chip and says so", () => {
  const html = render({ filters: { query: "", state: "failed" } });
  assertStringIncludes(html, "No workspaces are failed.");
  assert(chips(html).includes("Failed 0 is-failed pressed"));
});

Deno.test("WorkspacesView: what needs attention comes first under its own heading, and no heading when nothing does", () => {
  const html = render({ list: [COST, EDGE, INFRA, REFUSED] });
  const order = [...html.matchAll(/workspaces\/([a-z-]+)"/g)].map((m) => m[1]);
  assertEquals(order, ["refused", "infra", "cost", "edge-dns"]);
  assertStringIncludes(text(html), "Needs attention 2");
  assertStringIncludes(text(html), "Everything else 2");

  const calm = text(render());
  assert(!calm.includes("Needs attention"));
  assert(!calm.includes("Everything else"));
});

Deno.test("WorkspacesView: a failure's and a suspend's time sits beside the state, in the table and the details", () => {
  const since = (html: string) =>
    [...html.matchAll(/<span class="host-console-since">(.*?)<\/span>/g)]
      .map((m) => m[1].match(/^(suspended )?<time dateTime="([^"]*)"/))
      .map((m) => m && [m[1] ?? "", m[2]]);
  const failed: ConsoleWorkspace = { ...EDGE, state: "failed" };
  assertEquals(since(render({ list: [failed], selected: "edge-dns" })), [
    ["", "2026-11-17T10:00:05.000Z"],
    ["", "2026-11-17T10:00:05.000Z"],
  ]);
  const suspended: ConsoleWorkspace = {
    ...EDGE,
    state: "stopped",
    wanted: "suspended",
    heldBy: "not_running",
  };
  assertEquals(since(render({ list: [suspended] })), [
    ["suspended ", "2026-11-17T10:00:00.000Z"],
  ]);
  assertEquals(since(render()), []);
});

Deno.test("WorkspacesView: the page header has a name filter beside New workspace", () => {
  const html = render();
  assertStringIncludes(
    html,
    'aria-label="Filter workspaces by name" value=""/><button type="button" class="btn-sm host-console-primary"><svg',
  );
  assertStringIncludes(html, "</svg>New workspace</button>");
  assertStringIncludes(html, 'placeholder="Filter by name"');
});

Deno.test("WorkspacesView: a filter narrows the table by name, case ignored, and counts what matches", () => {
  const html = render({
    list: [COST, EDGE, INFRA],
    filters: named(" EDGE"),
  });
  assertStringIncludes(html, 'href="/dashboard/workspaces/edge-dns?q=+EDGE"');
  assert(!html.includes("/dashboard/workspaces/cost"));
  assert(!html.includes("/dashboard/workspaces/infra"));
  assertStringIncludes(html, '<span class="panel-count">1 of 3</span>');
  assertEquals(chips(html), [
    "All 3 pressed",
    "Backing off 1 is-warning",
    "Ready 1",
    "Stopped 1",
  ]);
});

Deno.test("WorkspacesView: a filter that matches nothing says so in place of the table", () => {
  const html = render({ filters: named("lake") });
  assertStringIncludes(text(html), "No workspaces match lake.");
  assert(!html.includes("<table"));
  assertStringIncludes(html, '<span class="panel-count">0 of 2</span>');
});

Deno.test("WorkspacesView: a selected workspace the filter hides keeps its details, actions and log", () => {
  const html = render({ selected: "edge-dns", filters: named("cost") });
  assert(!html.includes("/dashboard/workspaces/edge-dns"));
  assertStringIncludes(html, "Workspace edge-dns");
  assertStringIncludes(html, 'aria-label="Actions"');
  assertStringIncludes(html, 'aria-label="Log of edge-dns"');
});

Deno.test("WorkspacesView: no filter or count while loading, unreadable or empty", () => {
  for (
    const html of [
      render({ list: undefined, filters: named("x") }),
      render({ list: null, unreadable: true, filters: named("x") }),
      render({ list: [], filters: named("x") }),
    ]
  ) {
    assert(!html.includes("host-console-filter"));
    assert(!html.includes("host-console-chip"));
    assert(!html.includes("No workspaces match"));
  }
});

Deno.test("WorkspacesView: a selection on an empty list shows no count and no match message", () => {
  const html = render({ list: [], selected: "removed" });
  assertStringIncludes(html, "This workspace is no longer on the host.");
  assertStringIncludes(html, "host-console-filter");
  assert(!html.includes("host-console-chip"));
  assert(!html.includes("No workspaces match"));
});

Deno.test("WorkspacesView: the stopped line reads the status file's time for a closed terminal and the wanted file's for a terminal's stop", () => {
  const closed = render();
  assertStringIncludes(closed, 'dateTime="2026-11-17T12:00:00.000Z"');
  assertStringIncludes(text(closed), "stopped");
  assert(!closed.includes('dateTime="2026-11-17T10:00:05.000Z"'));

  const byTerminal = render({
    list: [{
      ...COST,
      wanted: "suspended",
      reason: null,
      heldBy: "stopped_by_terminal",
      changedAt: "2026-11-17T09:00:00.000Z",
    }],
  });
  assertStringIncludes(byTerminal, 'dateTime="2026-11-17T09:00:00.000Z"');
  assert(!byTerminal.includes('dateTime="2026-11-17T12:00:00.000Z"'));

  const terminal = render({ list: [EDGE] });
  assert(!terminal.includes("host-console-stopped"));
});

Deno.test("WorkspacesView: a restart count joins the state while a workspace is coming up or failed, and never says none", () => {
  const count = (workspace: ConsoleWorkspace) => {
    const match = render({ list: [workspace] }).match(
      /<span class="host-console-restarts ([^"]*)">([^<]*)<\/span>/,
    );
    return match === null ? null : [match[1], match[2]];
  };
  assertEquals(count(INFRA), ["is-warning", "4 restarts"]);
  assertEquals(count({ ...INFRA, restarts: 1 }), ["is-warning", "1 restart"]);
  assertEquals(count({ ...EDGE, state: "failed", restarts: 5 }), [
    "is-failed",
    "5 restarts",
  ]);
  for (
    const quiet of [
      EDGE,
      COST,
      { ...EDGE, state: "failed", restarts: 0 } as const,
      { ...EDGE, state: "failed", restarts: null } as const,
    ]
  ) {
    assertEquals(count(quiet), null);
  }
});

function rowOf(html: string, name: string): string {
  const row = html.match(
    new RegExp(`<tr[^>]*data-workspace="${name}".*?</tr>`),
  );
  assert(row, `no row for ${name}`);
  return row[0];
}

const FAILED: ConsoleWorkspace = {
  ...EDGE,
  name: "lake",
  state: "failed",
  heldBy: "background",
};

Deno.test("WorkspacesView: a ready row ends in a link that opens the workspace", () => {
  const row = rowOf(render(), "edge-dns");
  assertStringIncludes(
    row,
    '<a class="btn-sm" href="/dashboard/w/edge-dns/" aria-label="Open edge-dns">Open</a>',
  );
  assert(!row.includes("<button"), row);
});

Deno.test("WorkspacesView: a failed or stopped row ends in Resume, disabled with a reason when not allowed", () => {
  const html = render({ list: [COST, FAILED] });
  const allowed = rowOf(html, "lake");
  assertStringIncludes(allowed, ">Resume</button>");
  assert(!allowed.includes("disabled"), allowed);
  const refused = rowOf(html, "cost");
  assertStringIncludes(refused, 'disabled=""');
  assertStringIncludes(refused, "root&#x27;s admins");
});

Deno.test("WorkspacesView: a row with nothing to offer has an empty action cell", () => {
  const held: ConsoleWorkspace = { ...FAILED, heldBy: "terminal" };
  for (const workspace of [INFRA, held]) {
    assertStringIncludes(
      rowOf(render({ list: [workspace] }), workspace.name),
      '<td role="cell" class="host-console-row-action"></td>',
    );
  }
});

Deno.test("WorkspacesView: only the row being resumed is busy", () => {
  const html = render({
    list: [FAILED, { ...FAILED, name: "pond" }],
    actionSteps: { lake: { kind: "sending", action: "resume" } },
  });
  assertStringIncludes(rowOf(html, "lake"), ">Resume…</button>");
  assertStringIncludes(rowOf(html, "lake"), 'disabled=""');
  assertStringIncludes(rowOf(html, "pond"), ">Resume</button>");
  assert(!rowOf(html, "pond").includes("disabled"));
});

Deno.test("WorkspacesView: a refused Resume says why once, in the row or in the open details, until it no longer applies", () => {
  const message = "You may not resume lake.";
  const actionSteps = {
    lake: { kind: "refused", action: "resume", message },
  } as const;
  assertStringIncludes(
    rowOf(render({ list: [FAILED], actionSteps }), "lake"),
    `role="alert">${message}`,
  );
  const open = render({ list: [FAILED], actionSteps, selected: "lake" });
  assert(!rowOf(open, "lake").includes(message));
  assertEquals(open.split(message).length, 2);
  assert(
    !render({ list: [{ ...FAILED, state: "ready" }], actionSteps })
      .includes(message),
  );
});

Deno.test("WorkspacesView: a row's reason carries its full text in a title", () => {
  assertStringIncludes(
    rowOf(render(), "cost"),
    'title="Its terminal closed, so the host stopped it."',
  );
});

Deno.test("WorkspacesView: the Held by header is a button for definitions that start hidden", () => {
  const html = render();
  const button = html.match(
    /<button type="button" class="host-console-held-by-toggle" aria-expanded="false" aria-controls="([^"]*)"/,
  );
  assert(button, html);
  assertStringIncludes(
    html,
    `<div id="${button[1]}" class="host-console-legend" hidden="">`,
  );
});

Deno.test("WorkspacesView: the details of a workspace in backoff count down to the host's next try", () => {
  const backoff = (retryAt: string): ConsoleWorkspace => ({
    ...EDGE,
    state: "backoff",
    reason: "Its serve exited, and the host starts it again shortly.",
    retryAt,
  });
  const ahead = text(render({
    list: [COST, backoff("2999-01-01T00:00:00.000Z")],
    selected: "edge-dns",
  }));
  assert(/The host tries again in \d+s\./.test(ahead), ahead);

  const passed = text(render({
    list: [COST, backoff("2026-01-01T00:00:00.000Z")],
    selected: "edge-dns",
  }));
  assertStringIncludes(passed, "The host is trying again now.");

  const table = text(render({
    list: [COST, backoff("2999-01-01T00:00:00.000Z")],
  }));
  assert(/next try in \d+s/.test(table), table);
  assert(!table.includes("The host tries again"), table);
});

Deno.test("WorkspacesView: no countdown for a workspace out of backoff, whatever retry time it carries", () => {
  const markup = render({
    list: [COST, { ...EDGE, retryAt: "2999-01-01T00:00:00.000Z" }],
    selected: "edge-dns",
  });
  const html = text(markup);
  assert(!html.includes("The host tries again"), html);
  assert(!markup.includes("host-console-inspector-reason"), markup);
  assert(!html.includes("trying again now"), html);
  assert(!html.includes("next try"), html);
});

Deno.test("WorkspacesView: Should be shows only when the state is not what the host should keep", () => {
  assertStringIncludes(text(render({ selected: "cost" })), "Should be running");
  assert(!text(render({ selected: "edge-dns" })).includes("Should be"));
});

Deno.test("WorkspacesView: the inspector sits beside the whole page, its heading focusable, with its actions before its log", () => {
  const html = render({ selected: "edge-dns" });
  const order = [
    "host-console-strip",
    "<h1>Workspaces</h1>",
    "<table",
    '<section class="panel host-console-inspector"',
    '<h2 tabindex="-1" class="mono">edge-dns</h2>',
    ">Open</a>",
    "Restarts",
    'aria-label="Log of edge-dns"',
  ].map((part) => html.lastIndexOf(part));
  assert(order.every((at) => at !== -1), order.join());
  // Restarts is also a column, so its last place is the inspector's
  assertEquals(order, [...order].sort((a, b) => a - b));
  assertStringIncludes(html, "Back to workspaces");
});

Deno.test("WorkspacesView: the stale notice is marked, so a narrow window keeps it beside the inspector", () => {
  assertStringIncludes(
    render({ unreadable: true, selected: "edge-dns" }),
    'class="host-console-banner host-console-stale"',
  );
});

Deno.test("WorkspacesView: a workspace being suspended says so in its row and its details, with no word against it", () => {
  const changedAt = new Date(Date.now() - 30_000).toISOString();
  const suspending: ConsoleWorkspace = {
    ...EDGE,
    wanted: "suspended",
    heldBy: "stopped_by_terminal",
    changedAt,
  };
  const row = render({ list: [suspending] });
  assertStringIncludes(row, ">Suspending<");
  assertStringIncludes(row, "<span>Stopping</span>");
  assert(!row.includes(">Open<"), row);
  assert(!row.includes(">Ready</span>"), row);
  assert(!row.includes("host-console-stopped"), row);
  assertEquals(chips(row), ["All 1 pressed", "Ready 1"]);

  const details = render({ list: [suspending], selected: "edge-dns" });
  assertStringIncludes(details, "Stopping its serve.");
  assert(!details.includes("Should be"), details);
});

Deno.test("WorkspacesView: a change pending past the limit says it is still not done, and several can be pending", () => {
  const changedAt = new Date(Date.now() - 130_000).toISOString();
  const html = render({
    list: [
      { ...EDGE, wanted: "suspended", changedAt },
      { ...EDGE, name: "old", wanted: "deleted", changedAt },
      { ...EDGE, name: "zeta" },
    ],
  });
  assert(/still not stopped after \d+m/.test(html), html);
  assert(/still not removed after \d+m/.test(html), html);
  assertStringIncludes(html, ">Removing<");
  assertEquals(html.match(/>Open</g)?.length, 1);
});

Deno.test("WorkspacesView: the inspector shows how a serve lets people in, where it is, how long it is up and how it last exited", () => {
  const ready = { ...EDGE, authMode: "token" } as const;
  const detail: ConsoleWorkspaceDetail = {
    ...EDGE_DETAIL,
    ...ready,
    upSince: "2026-11-17T09:00:00.000Z",
    lastExit: { code: 3, at: "2026-11-17T08:59:00.000Z" },
    registeredAt: "2026-10-01T00:00:00.000Z",
    folder: "/srv/repos/edge",
  };
  const shown = (
    workspace: ConsoleWorkspace,
    selectedDetail: ConsoleWorkspaceDetail | null,
  ) =>
    text(render({
      list: [workspace],
      selected: "edge-dns",
      selectedDetail,
    }));
  const html = shown(ready, detail);
  for (
    const fact of [
      "Auth mode token",
      "Up since 2026-11-17 09:00:00 UTC",
      "Last exit Code 3,",
      "Registered",
      "Folder /srv/repos/edge",
    ]
  ) assertStringIncludes(html, fact);
  assert(!html.includes("when it last ran"));

  const bare = shown(EDGE, null);
  for (
    const term of ["Auth mode", "Up since", "Last exit", "Registered", "Folder"]
  ) assert(!bare.includes(term), term);

  const moved = shown({
    ...ready,
    state: "backoff",
    observedAt: "2026-11-17T10:30:00.000Z",
  }, detail);
  assertStringIncludes(moved, "Auth mode token when it last ran");
  assertStringIncludes(moved, "Folder /srv/repos/edge");
  assert(!moved.includes("Up since"), "read for an earlier status");
  assert(!moved.includes("Last exit"), "read for an earlier status");
});

Deno.test("WorkspacesView: the inspector shows how the repo is set up and when that was reported, running or not", () => {
  const repo = {
    deploymentMode: "durable",
    datastoreKind: "@swamp/s3-datastore",
    datastoreFormat: "v3",
    vaultKinds: ["local_encryption", "<b>odd</b>"],
    extensions: [{ name: "@swamp/git", version: "2026.10.23.1" }],
    extensionsTotal: 3,
    reportedAt: "2026-11-17T10:00:00.000Z",
  };
  const shown = (
    workspace: ConsoleWorkspace,
    shownRepo: ConsoleWorkspaceDetail["repo"],
  ) =>
    render({
      list: [workspace],
      selected: "edge-dns",
      selectedDetail: { ...EDGE_DETAIL, ...workspace, repo: shownRepo },
    });
  for (const state of ["ready", "stopped"] as const) {
    const html = shown({ ...EDGE, state }, repo);
    assert(!html.includes("<b>odd"), "shown as text");
    assertStringIncludes(html, 'dateTime="2026-11-17T10:00:00.000Z"');
    const words = text(html);
    for (
      const fact of [
        "Repo reported",
        "Datastore @swamp/s3-datastore (v3)",
        "Deployment mode durable",
        "Vaults local_encryption,",
        "3 extensions",
        "@swamp/git 2026.10.23.1",
        "2 more not listed",
      ]
    ) assertStringIncludes(words, fact);
  }
  const bare = text(shown(EDGE, {
    ...repo,
    vaultKinds: [],
    extensions: [],
    extensionsTotal: 0,
  }));
  assertStringIncludes(bare, "Vaults None");
  assertStringIncludes(bare, "Extensions None");
  assert(!text(shown(EDGE, null)).includes("Datastore"));
});

Deno.test("WorkspacesView: the facts that explain the state are in view, and the rest are behind a closed More details", () => {
  const failed = { ...EDGE, state: "failed", authMode: "token" } as const;
  const shown = (selectedDetail: ConsoleWorkspaceDetail | null) => {
    const html = render({
      list: [failed],
      selected: "edge-dns",
      selectedDetail,
    });
    const inspector = html.slice(html.indexOf("host-console-inspector"));
    const start = inspector.indexOf(
      '<details class="host-console-more-details"><summary>More details</summary>',
    );
    assert(start !== -1, "More details is there, and closed");
    const end = inspector.indexOf('aria-label="Log of edge-dns"');
    const terms = (part: string) =>
      [...part.matchAll(/<dt>(.*?)<\/dt>/g)].map(([, term]) => term);
    return {
      inView: terms(inspector.slice(0, start)),
      behind: terms(inspector.slice(start, end)),
    };
  };
  const inView = ["Should be", "Restarts", "Last change", "Held by"];
  assertEquals(
    shown({
      ...EDGE_DETAIL,
      ...failed,
      lastExit: { code: 3, at: "2026-11-17T08:59:00.000Z" },
      registeredAt: "2026-10-01T00:00:00.000Z",
      folder: "/srv/repos/edge",
      repo: {
        deploymentMode: "durable",
        datastoreKind: "filesystem",
        datastoreFormat: "v3",
        vaultKinds: [],
        extensions: [],
        extensionsTotal: 0,
        reportedAt: "2026-11-17T10:00:00.000Z",
      },
    }),
    {
      inView: inView.toSpliced(2, 0, "Last exit"),
      behind: [
        "Auth mode",
        "Whose",
        "Created by",
        "Registered",
        "Address",
        "Folder",
        "Datastore",
        "Deployment mode",
        "Vaults",
        "Extensions",
      ],
    },
  );
  assertEquals(shown(null), {
    inView,
    behind: ["Auth mode", "Whose", "Address"],
  });
});

Deno.test("WorkspacesView: a refused workspace's inspector names the cause", () => {
  const html = text(render({
    list: [REFUSED],
    selected: "refused",
    selectedDetail: { ...EDGE_DETAIL, ...REFUSED, refusal: "auth_none" },
  }));
  assertStringIncludes(html, "Its auth mode is none, which this host refuses.");
});

Deno.test("WorkspacesView: a row is marked with its auth mode only when it is not the root's", () => {
  const list = [{ ...EDGE, authMode: "none" } as const];
  const marked = render({ list, authMode: "oauth" });
  assertStringIncludes(marked, 'class="host-console-auth is-warning"');
  assertStringIncludes(text(marked), "auth: none");
  assert(!render({ list, authMode: "none" }).includes("host-console-auth"));
  assert(!render({ list, authMode: null }).includes("host-console-auth"));
});

const WAITING: ConsoleWorkspace = {
  ...EDGE,
  state: "starting",
  restarts: 0,
  approvalExpiresAt: "2026-11-17T10:15:00.000Z",
  allowed: { suspend: true, resume: true, delete: true, approve: true },
};

function waitingHtml(
  link: string | null,
  msLeft = 60_000_000,
  workspace = WAITING,
): string {
  return render({
    list: [workspace],
    selected: "edge-dns",
    selectedDetail: {
      ...EDGE_DETAIL,
      ...workspace,
      approval: {
        code: "ABCD-EFGH",
        url: "https://club.example/device",
        host: "club.example",
        link,
        expiresAtMs: Date.now() + msLeft,
      },
    },
  });
}

Deno.test("WorkspacesView: a workspace that needs approval shows its code to copy, a link in a new tab and the time left", () => {
  const html = waitingHtml("https://club.example/device");
  assertStringIncludes(html, "Needs approval");
  assertStringIncludes(html, "ABCD-EFGH");
  assertStringIncludes(html, "Copy code");
  assert(
    /<a[^>]*href="https:\/\/club\.example\/device"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/
      .test(html),
    html,
  );
  assertStringIncludes(text(html), "Approve on club.example");
  assertStringIncludes(text(html), " left");
});

Deno.test("WorkspacesView: an approval page off the root's provider is text with its host, never a link", () => {
  const html = waitingHtml(null);
  assert(!html.includes('href="https://club.example'), html);
  assertStringIncludes(text(html), "own sign-in provider, so it is not a link");
  assertStringIncludes(html, "https://club.example/device");
});

Deno.test("WorkspacesView: an expired code and its link are gone", () => {
  const html = waitingHtml("https://club.example/device", -1);
  assert(!html.includes("ABCD-EFGH"), html);
  assert(!html.includes("club.example/device"), html);
  assertStringIncludes(text(html), "The code has expired");
});

Deno.test("WorkspacesView: a caller who may not approve is told whom to ask, and shown no code", () => {
  const html = render({
    list: [{ ...WAITING, allowed: null }],
    selected: "edge-dns",
    selectedDetail: null,
  });
  assertStringIncludes(html, "Needs approval");
  assertStringIncludes(text(html), "admins to open this page and approve it");
});

Deno.test("WorkspacesView: a pending suspend hides the approval", () => {
  const html = waitingHtml("https://club.example/device", 60_000, {
    ...WAITING,
    wanted: "suspended",
  });
  assert(!html.includes("ABCD-EFGH"), html);
});

Deno.test("WorkspacesView: a workspace that needs approval is under what needs attention, with its own chip", () => {
  const html = render({ list: [EDGE, { ...WAITING, name: "new-ws" }] });
  assert(chips(html).some((chip) => chip.includes("Needs approval")), html);
  assertEquals(
    arrangeWorkspaces([EDGE, { ...WAITING, name: "new-ws" }]).attention
      .map((w) => w.name),
    ["new-ws"],
  );
});
