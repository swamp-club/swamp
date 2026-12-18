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
import type { HostWorkspaceState } from "./host_workspace_list.ts";
import type { HostConsoleViews } from "../../../../src/serve/protocol.ts";
import {
  consoleViewsOf,
  type ConsoleWorkspace,
  creatorLabel,
  filterWorkspaces,
  heldByLabel,
  NO_CONSOLE_VIEWS,
  parseConsoleViews,
  parseConsoleWorkspaceDetail,
  parseConsoleWorkspaceList,
  restartsTone,
  retryText,
  stateCounts,
  stateLabel,
  stoppedAt,
  wantedLabel,
  whoseLabel,
  workspacePath,
} from "./host_console_workspaces.ts";

const EDGE = {
  name: "edge-dns",
  address: "https://host.example/w/edge-dns",
  wanted: "active",
  state: "ready",
  restarts: 2,
  reason: null,
  owner: "host",
  start: "attached",
  heldBy: "terminal",
  changedAt: "2026-11-17T10:00:00.000Z",
  observedAt: "2026-11-17T11:00:00.000Z",
  // a flag that is not true is read as not allowed
  allowed: { suspend: true, resume: false, delete: "yes" },
};

Deno.test("parseConsoleWorkspaceList: keeps every field the console shows, sorted by name", () => {
  const listed = parseConsoleWorkspaceList({
    data: {
      workspaces: [EDGE, { name: "cost", state: "stopped", owner: "operator" }],
    },
  });
  assertEquals(listed, [
    {
      name: "cost",
      address: null,
      wanted: null,
      state: "stopped",
      restarts: null,
      reason: null,
      whose: "operator",
      heldBy: null,
      changedAt: null,
      observedAt: null,
      retryAt: null,
      allowed: null,
    },
    {
      name: "edge-dns",
      address: "https://host.example/w/edge-dns",
      wanted: "active",
      state: "ready",
      restarts: 2,
      reason: null,
      whose: "host",
      heldBy: "terminal",
      changedAt: "2026-11-17T10:00:00.000Z",
      observedAt: "2026-11-17T11:00:00.000Z",
      retryAt: null,
      allowed: { suspend: true, resume: false, delete: false },
    },
  ]);
});

Deno.test("parseConsoleWorkspaceList: drops an entry without a name and reads an unknown value as null", () => {
  const listed = parseConsoleWorkspaceList({
    data: {
      workspaces: [
        null,
        { name: "" },
        { state: "ready" },
        {
          name: "zeta",
          state: "exploded",
          wanted: "maybe",
          owner: "someone",
          heldBy: "a ghost",
          restarts: -1,
          secret: "/home/me/zeta",
        },
      ],
    },
  });
  assertEquals(listed, [{
    name: "zeta",
    address: null,
    wanted: null,
    state: null,
    restarts: null,
    reason: null,
    whose: null,
    heldBy: null,
    changedAt: null,
    observedAt: null,
    retryAt: null,
    allowed: null,
  }]);
  assertEquals(Object.keys(listed?.[0] ?? {}).includes("secret"), false);
});

Deno.test("parseConsoleWorkspaceList: null for a reply it cannot read", () => {
  assertEquals(parseConsoleWorkspaceList(null), null);
  assertEquals(parseConsoleWorkspaceList({}), null);
  assertEquals(parseConsoleWorkspaceList({ data: { workspaces: {} } }), null);
});

Deno.test("parseConsoleWorkspaceDetail: reads the creator beside the summary", () => {
  assertEquals(
    parseConsoleWorkspaceDetail({ data: { ...EDGE, creator: "user:alice" } })
      ?.creator,
    "user:alice",
  );
  assertEquals(parseConsoleWorkspaceDetail({ data: EDGE })?.creator, null);
  assertEquals(
    parseConsoleWorkspaceDetail({
      data: { ...EDGE, creator: "user:sub-1", creatorName: "alice" },
    })?.creatorName,
    "alice",
  );
  assertEquals(parseConsoleWorkspaceDetail({ data: EDGE })?.creatorName, null);
  assertEquals(parseConsoleWorkspaceDetail({ data: { creator: "x" } }), null);
  assertEquals(parseConsoleWorkspaceDetail(undefined), null);
});

Deno.test("heldByLabel: each holder the root sends, and Unknown for a file it could not read", () => {
  assertEquals(
    [
      "background",
      "not_running",
      "stopped_by_terminal",
      "terminal_closed",
      "terminal",
      null,
    ].map((h) => heldByLabel(h as Parameters<typeof heldByLabel>[0])),
    [
      "Background",
      "Not running",
      "Stopped by its terminal",
      "Terminal closed",
      "Terminal",
      "Unknown",
    ],
  );
});

Deno.test("whoseLabel: Your repo, Created here, and Unknown, never owner", () => {
  assertEquals(
    [whoseLabel("operator"), whoseLabel("host"), whoseLabel(null)],
    ["Your repo", "Created here", "Unknown"],
  );
});

Deno.test("stateLabel and wantedLabel: words for each state, and not running before the host wrote one", () => {
  assertEquals(
    (["ready", "starting", "backoff", "failed", "stopped", null] as const).map(
      stateLabel,
    ),
    ["Ready", "Starting", "Backing off", "Failed", "Stopped", "Not running"],
  );
  assertEquals(wantedLabel("active"), "running");
  assertEquals(wantedLabel("deleted"), "removed");
  assertEquals(wantedLabel(null), "unknown");
});

function workspaceIn(
  name: string,
  state: HostWorkspaceState,
): ConsoleWorkspace {
  return {
    name,
    address: null,
    wanted: "active",
    state,
    restarts: 0,
    reason: null,
    whose: "host",
    heldBy: "background",
    changedAt: null,
    observedAt: null,
    retryAt: null,
    allowed: null,
  };
}

Deno.test("filterWorkspaces: matches part of a name, case ignored, and a blank query keeps all", () => {
  const list = [
    workspaceIn("cost-reports", "ready"),
    workspaceIn("edge-dns", "ready"),
    workspaceIn("Infra", "backoff"),
  ];
  assertEquals(filterWorkspaces(list, " DNS ").map((w) => w.name), [
    "edge-dns",
  ]);
  assertEquals(filterWorkspaces(list, "inf").map((w) => w.name), ["Infra"]);
  assertEquals(filterWorkspaces(list, "  "), list);
  assertEquals(filterWorkspaces(list, "lake"), []);
});

Deno.test("stateCounts: each state with workspaces, in a fixed order, not running last", () => {
  const list = [
    workspaceIn("a", "stopped"),
    workspaceIn("b", null),
    workspaceIn("c", "ready"),
    workspaceIn("d", "backoff"),
    workspaceIn("e", "ready"),
  ];
  assertEquals(
    stateCounts(list).map((c) => [c.label, c.count]),
    [["ready", 2], ["backing off", 1], ["stopped", 1], ["not running", 1]],
  );
  assertEquals(stateCounts([]), []);
});

Deno.test("creatorLabel: drops the user: prefix and keeps anything else as sent", () => {
  assertEquals(creatorLabel("user:alice"), "alice");
  assertEquals(creatorLabel("user:"), "user:");
  assertEquals(creatorLabel("service:ci"), "service:ci");
});

Deno.test("creatorLabel: an oauth creator shows the username the root sent for it", () => {
  assertEquals(creatorLabel("user:0f9c-sub", "alice"), "alice");
  assertEquals(creatorLabel("user:0f9c-sub", null), "0f9c-sub");
});

Deno.test("parseConsoleViews: reads the views a console root says the caller may open", () => {
  const views: HostConsoleViews = parseConsoleViews({
    data: { workspaces: [], consoleViews: { activity: true, access: false } },
  });
  assertEquals(views, { activity: true, access: false });
});

Deno.test("parseConsoleViews: a reply without the field, or with one it cannot read, opens neither view", () => {
  for (
    const payload of [
      { data: { workspaces: [] } },
      { data: { workspaces: [], consoleViews: null } },
      { data: { workspaces: [], consoleViews: "all" } },
      {
        data: { workspaces: [], consoleViews: { activity: "yes", access: 1 } },
      },
      null,
      undefined,
    ]
  ) {
    assertEquals(parseConsoleViews(payload), NO_CONSOLE_VIEWS);
  }
});

Deno.test("consoleViewsOf: unknown until a list is read, neither view for a root never read, and otherwise what the last list read says", () => {
  assertEquals(consoleViewsOf({ kind: "loading" }), null);
  assertEquals(
    consoleViewsOf({ kind: "read", payload: null }),
    { activity: false, access: false },
  );
  const payload = {
    data: { workspaces: [], consoleViews: { activity: true, access: false } },
  };
  assertEquals(consoleViewsOf({ kind: "read", payload }), {
    activity: true,
    access: false,
  });
});

const STOPPED: ConsoleWorkspace = {
  name: "cost",
  address: null,
  wanted: "suspended",
  state: "stopped",
  restarts: 0,
  reason: null,
  whose: "operator",
  heldBy: "stopped_by_terminal",
  changedAt: "2026-11-17T09:00:00.000Z",
  observedAt: "2026-11-17T11:00:00.000Z",
  retryAt: null,
  allowed: null,
};

Deno.test("workspacePath: the path a workspace is served at, from its name", () => {
  assertEquals(workspacePath("edge-dns"), "/w/edge-dns");
});

Deno.test("stoppedAt: the wanted file's time for a terminal's stop, the status file's for a closed terminal", () => {
  assertEquals(stoppedAt(STOPPED), "2026-11-17T09:00:00.000Z");
  assertEquals(
    stoppedAt({ ...STOPPED, heldBy: "terminal_closed" }),
    "2026-11-17T11:00:00.000Z",
  );
  assertEquals(
    stoppedAt({ ...STOPPED, heldBy: "terminal_closed", observedAt: null }),
    null,
  );
  for (
    const heldBy of ["terminal", "background", "not_running", null] as const
  ) {
    assertEquals(stoppedAt({ ...STOPPED, heldBy }), null, String(heldBy));
  }
});

Deno.test("restartsTone: failed for a failed workspace, a warning above none, else nothing", () => {
  assertEquals(restartsTone(STOPPED), null);
  assertEquals(restartsTone({ ...STOPPED, restarts: null }), null);
  assertEquals(
    restartsTone({ ...STOPPED, state: "backoff", restarts: 4 }),
    "warning",
  );
  assertEquals(
    restartsTone({ ...STOPPED, state: "failed", restarts: 5 }),
    "failed",
  );
  assertEquals(
    restartsTone({ ...STOPPED, state: "failed", restarts: 0 }),
    "failed",
  );
});
Deno.test("parseConsoleWorkspaceList: reads a retry time, and anything that is not one as null", () => {
  const retryAtOf = (retryAt: unknown) =>
    parseConsoleWorkspaceList({
      data: { workspaces: [{ ...EDGE, state: "backoff", retryAt }] },
    })?.[0]?.retryAt;
  assertEquals(
    retryAtOf("2026-11-17T10:00:08.000Z"),
    "2026-11-17T10:00:08.000Z",
  );
  for (const unreadable of [undefined, null, "", "soon", 8_000, {}]) {
    assertEquals(retryAtOf(unreadable), null, String(unreadable));
  }
});

Deno.test("retryText: counts down to the next try in whole seconds, then says it is trying now", () => {
  const retryAt = "2026-11-17T10:00:08.000Z";
  const at = Date.parse(retryAt);
  assertEquals(
    retryText("backoff", retryAt, at - 8_000),
    "The host tries again in 8s.",
  );
  assertEquals(
    retryText("backoff", retryAt, at - 7_001),
    "The host tries again in 8s.",
  );
  assertEquals(
    retryText("backoff", retryAt, at - 1),
    "The host tries again in 1s.",
  );
  assertEquals(
    retryText("backoff", retryAt, at),
    "The host is trying again now.",
  );
  assertEquals(
    retryText("backoff", retryAt, at + 60_000),
    "The host is trying again now.",
  );
});

Deno.test("retryText: nothing outside backoff or without a time", () => {
  const retryAt = "2026-11-17T10:00:08.000Z";
  const before = Date.parse(retryAt) - 5_000;
  for (
    const state of ["ready", "starting", "failed", "stopped", null] as const
  ) {
    assertEquals(retryText(state, retryAt, before), null, String(state));
  }
  assertEquals(retryText("backoff", null, before), null);
});
