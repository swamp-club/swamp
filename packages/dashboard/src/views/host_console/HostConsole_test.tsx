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
  type ConsoleHeldBy,
  type ConsoleWorkspace,
  heldByLabel,
} from "../../client/host_console_workspaces.ts";
import { IDLE } from "../../client/workspace_actions.ts";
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
  allowed: { suspend: true, resume: true, delete: true },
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
  allowed: { suspend: false, resume: false, delete: false },
};

function render(
  props: Partial<Parameters<typeof WorkspacesView>[0]> = {},
): string {
  return renderToStaticMarkup(
    <WorkspacesView
      list={[COST, EDGE]}
      unreadable={false}
      selected={null}
      selectedCreator={null}
      authMode="oauth"
      onSelect={() => {}}
      copy={copy}
      actionStep={IDLE}
      onAction={() => {}}
      onNewWorkspace={() => {}}
      log={LOG_LOADING}
      onLogRetry={() => {}}
      {...props}
    />,
  );
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

Deno.test("WorkspacesView: the table shows each workspace's state with its reason, Held by and Whose", () => {
  const html = render();
  for (
    const expected of [
      ">Name<",
      ">State<",
      ">Held by<",
      ">Whose<",
      "Terminal closed",
      "Its terminal closed, so the host stopped it.",
      "Your repo",
      "Created here",
      "Terminal",
      'href="/dashboard/workspaces/edge-dns"',
    ]
  ) {
    assertStringIncludes(html, expected);
  }
});

Deno.test("WorkspacesView: the page never says owner on its own", () => {
  const html = render({ selected: "edge-dns", selectedCreator: "alice" });
  assert(!/\bowners?\b/i.test(text(html)), text(html));
});

Deno.test("WorkspacesView: the selected workspace's details, with its creator when it was created here", () => {
  const html = render({ selected: "edge-dns", selectedCreator: "alice" });
  assertStringIncludes(html, 'aria-selected="true"');
  assertStringIncludes(html, "Workspace edge-dns");
  assertStringIncludes(text(html), "Created by alice");
  assertStringIncludes(html, "https://host.example/w/edge-dns");
  assertStringIncludes(text(html), "Restarts 1");
});

Deno.test("WorkspacesView: no creator for the operator's own repo, and no change time says so", () => {
  const html = render({ selected: "cost", selectedCreator: "alice" });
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

Deno.test("WorkspacesView: no workspaces shows the empty state with swamp serve to copy", () => {
  const html = render({ list: [] });
  assertStringIncludes(html, "No workspaces yet");
  assertStringIncludes(html, "swamp serve");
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

Deno.test("WorkspacesView: a legend under the table explains every Held by label and Keep running", () => {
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
        "Terminal: started by swamp serve ; it stops when that terminal exits.",
        "Stopped by its terminal: its swamp serve was stopped with Ctrl-C.",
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

Deno.test("statePill: each state's colour, with not running drawn idle", () => {
  assertEquals(
    (["ready", "starting", "backoff", "failed", "stopped", null] as const).map(
      statePill,
    ),
    ["healthy", "pending", "pending", "failed", "suspended", "idle"],
  );
});

Deno.test("WorkspacesView: the page header offers New workspace, and the details panel carries the actions", () => {
  assertStringIncludes(render(), ">New workspace</button>");
  const html = render({ selected: "edge-dns" });
  assertStringIncludes(html, ">Keep running</button>");
  assertStringIncludes(html, 'aria-label="Actions"');
});
