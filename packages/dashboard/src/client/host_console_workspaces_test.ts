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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import type { HostWorkspaceState } from "./host_workspace_list.ts";
import type { HostConsoleViews } from "../../../../src/serve/protocol.ts";
import { HOSTED_WORKSPACE_REFUSALS } from "../../../../src/domain/serve/workspace_refusal.ts";
import {
  approvalTimeLeft,
  arrangeWorkspaces,
  authModeMark,
  consoleViewsOf,
  type ConsoleWorkspace,
  creatorLabel,
  currentDetail,
  exitText,
  filterWorkspaces,
  heldByLabel,
  heldByShown,
  inspectorReason,
  isOverdue,
  lastRetryMs,
  nextTryText,
  NO_CONSOLE_VIEWS,
  noMatchText,
  parseConsoleViews,
  parseConsoleWorkspaceDetail,
  parseConsoleWorkspaceList,
  pendingChange,
  pendingFor,
  restartsTone,
  retryText,
  shownReason,
  shownState,
  stateCounts,
  stateFilterOf,
  stateLabel,
  stateSince,
  stoppedAt,
  wantedDiffers,
  wantedLabel,
  whoseLabel,
  type WorkspaceFilters,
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
      authMode: null,
      approvalExpiresAt: null,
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
      authMode: null,
      approvalExpiresAt: null,
      allowed: { suspend: true, resume: false, delete: false, approve: false },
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
    authMode: null,
    approvalExpiresAt: null,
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
    ([
      "ready",
      "starting",
      "backoff",
      "failed",
      "refused",
      "stopped",
      "not_running",
    ] as const).map(
      stateLabel,
    ),
    [
      "Ready",
      "Starting",
      "Backing off",
      "Failed",
      "Refused",
      "Stopped",
      "Not running",
    ],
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
    authMode: null,
    approvalExpiresAt: null,
    allowed: null,
  };
}

const REFUSED: ConsoleWorkspace = {
  ...workspaceIn("refused", "stopped"),
  reason: "The host reported a problem with it.",
};

Deno.test("shownState: refused is a stop with a reason of a workspace wanted active, other than a closed terminal", () => {
  assertEquals(shownState(REFUSED), "refused");
  assertEquals(shownState({ ...REFUSED, heldBy: "terminal" }), "refused");
  assertEquals(
    shownState({ ...REFUSED, heldBy: "terminal_closed" }),
    "stopped",
  );
  assertEquals(shownState({ ...REFUSED, reason: null }), "stopped");
  for (const wanted of ["suspended", "deleted", null] as const) {
    assertEquals(
      shownState({ ...REFUSED, wanted }),
      "stopped",
      String(wanted),
    );
  }
});

Deno.test("shownState: any other state is the host's own, whatever the reason", () => {
  for (const state of ["ready", "starting", "backoff", "failed"] as const) {
    assertEquals(shownState({ ...REFUSED, state }), state);
  }
  assertEquals(shownState({ ...REFUSED, state: null }), "not_running");
});

Deno.test("filterWorkspaces: matches part of a name, case ignored, and a blank query keeps all", () => {
  const list = [
    workspaceIn("cost-reports", "ready"),
    workspaceIn("edge-dns", "ready"),
    workspaceIn("Infra", "backoff"),
  ];
  const named = (query: string) =>
    filterWorkspaces(list, { query, state: "all" }).map((w) => w.name);
  assertEquals(named(" DNS "), ["edge-dns"]);
  assertEquals(named("inf"), ["Infra"]);
  assertEquals(named("  "), ["cost-reports", "edge-dns", "Infra"]);
  assertEquals(named("lake"), []);
});

Deno.test("filterWorkspaces: a state narrows with the name, and a refused workspace is not a stopped one", () => {
  const list = [
    workspaceIn("edge-a", "failed"),
    workspaceIn("edge-b", "stopped"),
    workspaceIn("infra", "failed"),
    REFUSED,
  ];
  const names = (filters: WorkspaceFilters) =>
    filterWorkspaces(list, filters).map((w) => w.name);
  assertEquals(names({ query: "", state: "failed" }), ["edge-a", "infra"]);
  assertEquals(names({ query: "edge", state: "failed" }), ["edge-a"]);
  assertEquals(names({ query: "", state: "stopped" }), ["edge-b"]);
  assertEquals(names({ query: "", state: "refused" }), ["refused"]);
});

Deno.test("stateFilterOf: a state the console shows, and all for anything else", () => {
  assertEquals(stateFilterOf("refused"), "refused");
  assertEquals(stateFilterOf("not_running"), "not_running");
  for (const raw of [null, "", "all", "Failed", "constructor"]) {
    assertEquals(stateFilterOf(raw), "all", String(raw));
  }
});

Deno.test("noMatchText: names each filter that is set", () => {
  assertEquals(
    noMatchText({ query: " lake ", state: "all" }),
    "No workspaces match lake.",
  );
  assertEquals(
    noMatchText({ query: "", state: "backoff" }),
    "No workspaces are backing off.",
  );
  assertEquals(
    noMatchText({ query: "lake", state: "failed" }),
    "No workspaces that are failed match lake.",
  );
});

Deno.test("stateCounts: each state with workspaces, what is broken first and not running last", () => {
  const list = [
    workspaceIn("a", "stopped"),
    workspaceIn("b", null),
    workspaceIn("c", "ready"),
    workspaceIn("d", "backoff"),
    workspaceIn("e", "ready"),
    REFUSED,
  ];
  assertEquals(
    stateCounts(list).map((c) => [c.label, c.count]),
    [
      ["Refused", 1],
      ["Backing off", 1],
      ["Ready", 2],
      ["Stopped", 1],
      ["Not running", 1],
    ],
  );
  assertEquals(stateCounts([]), []);
});

Deno.test("stateCounts: the chosen state stays with none in it", () => {
  assertEquals(
    stateCounts([workspaceIn("a", "ready")], "failed").map((c) => [
      c.state,
      c.count,
    ]),
    [["failed", 0], ["ready", 1]],
  );
});

Deno.test("arrangeWorkspaces: failed, refused and backing off come first, by name in each, then the rest by name", () => {
  const arranged = arrangeWorkspaces([
    workspaceIn("a", "ready"),
    workspaceIn("b", "backoff"),
    { ...REFUSED, name: "c" },
    workspaceIn("d", "failed"),
    workspaceIn("e", "starting"),
    workspaceIn("f", "failed"),
    workspaceIn("g", null),
  ]);
  assertEquals(arranged.attention.map((w) => w.name), ["d", "f", "c", "b"]);
  assertEquals(arranged.rest.map((w) => w.name), ["a", "e", "g"]);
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
  authMode: null,
  approvalExpiresAt: null,
  allowed: null,
};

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

Deno.test("restartsTone: failed for a failed workspace, a warning for restarts while it is coming up, else nothing", () => {
  const tone = (state: HostWorkspaceState, restarts: number | null) =>
    restartsTone({ ...STOPPED, wanted: "active", state, restarts });
  assertEquals(tone("failed", 5), "failed");
  assertEquals(tone("failed", 0), "failed");
  for (const state of ["backoff", "starting"] as const) {
    assertEquals(tone(state, 4), "warning");
    assertEquals(tone(state, 0), null);
    assertEquals(tone(state, null), null);
  }
  for (const state of ["ready", "stopped", null] as const) {
    assertEquals(tone(state, 4), null, String(state));
  }
});

Deno.test("stateSince: the status file's time for a failure or a refusal, the wanted file's for a suspend", () => {
  const observed = { at: "2026-11-17T11:00:00.000Z", suspended: false };
  assertEquals(stateSince({ ...STOPPED, state: "failed" }), observed);
  const refused = { ...REFUSED, observedAt: STOPPED.observedAt };
  assertEquals(stateSince(refused), observed);
  assertEquals(stateSince({ ...refused, observedAt: null }), null);
  assertEquals(stateSince({ ...STOPPED, heldBy: "not_running" }), {
    at: "2026-11-17T09:00:00.000Z",
    suspended: true,
  });
});

Deno.test("stateSince: nothing for a terminal's stop, a suspend with no time, or a workspace that is up", () => {
  assertEquals(stateSince(STOPPED), null);
  assertEquals(
    stateSince({ ...STOPPED, heldBy: "not_running", changedAt: null }),
    null,
  );
  assertEquals(
    stateSince({ ...STOPPED, wanted: "active", heldBy: "terminal_closed" }),
    null,
  );
  for (const state of ["ready", "starting", "backoff", null] as const) {
    assertEquals(stateSince({ ...STOPPED, state }), null, String(state));
  }
});

Deno.test("nextTryText: counts down in the table's words, and nothing outside backoff", () => {
  const retryAt = "2026-11-17T10:00:08.000Z";
  const at = Date.parse(retryAt);
  const backoff = { ...workspaceIn("a", "backoff"), retryAt };
  assertEquals(nextTryText(backoff, at - 7_001), "next try in 8s");
  assertEquals(nextTryText(backoff, at), "trying again now");
  assertEquals(nextTryText({ ...backoff, retryAt: null }, at), null);
  assertEquals(nextTryText({ ...backoff, state: "ready" }, at), null);
});

Deno.test("lastRetryMs: the latest next try, from workspaces in backoff alone", () => {
  const early = "2026-11-17T10:00:08.000Z";
  const late = "2026-11-17T10:01:00.000Z";
  assertEquals(
    lastRetryMs([
      { ...workspaceIn("a", "backoff"), retryAt: late },
      { ...workspaceIn("b", "backoff"), retryAt: early },
      { ...workspaceIn("c", "ready"), retryAt: "2999-01-01T00:00:00.000Z" },
    ]),
    Date.parse(late),
  );
  assertEquals(lastRetryMs([workspaceIn("a", "backoff")]), null);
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

Deno.test("wantedDiffers: only a state the host should keep agrees", () => {
  const states = [
    "ready",
    "starting",
    "backoff",
    "failed",
    "stopped",
    null,
  ] as const;
  const agreeing = (wanted: ConsoleWorkspace["wanted"]) =>
    states.filter((state) =>
      !wantedDiffers({ wanted, state } as ConsoleWorkspace)
    );
  assertEquals(agreeing("active"), ["ready", "starting"]);
  assertEquals(agreeing("suspended"), ["stopped", null]);
  assertEquals(agreeing("deleted"), []);
  assertEquals(agreeing(null), []);
});

const PENDING_BASE: ConsoleWorkspace = {
  name: "edge-dns",
  address: null,
  wanted: "suspended",
  state: "ready",
  restarts: 2,
  reason: "Its serve exited, and the host starts it again shortly.",
  whose: "host",
  heldBy: "stopped_by_terminal",
  changedAt: "2026-11-17T10:00:00.000Z",
  observedAt: "2026-11-17T09:00:00.000Z",
  retryAt: "2026-11-17T10:05:00.000Z",
  authMode: null,
  approvalExpiresAt: null,
  allowed: null,
};

Deno.test("pendingChange: suspending while the serve may be up, removing until it is gone, and nothing for any other pair", () => {
  const states = [
    "ready",
    "starting",
    "backoff",
    "failed",
    "stopped",
    null,
  ] as const;
  const read = (wanted: ConsoleWorkspace["wanted"]) =>
    states.map((state) => pendingChange({ ...PENDING_BASE, wanted, state }));
  const none = states.map(() => null);
  assertEquals(read("active"), none);
  assertEquals(read(null), none);
  assertEquals(read("suspended"), [
    "suspending",
    "suspending",
    "suspending",
    null,
    null,
    null,
  ]);
  assertEquals(read("deleted"), states.map(() => "removing"));
  assertEquals(
    pendingChange({ ...PENDING_BASE, wanted: "deleted", whose: "operator" }),
    null,
    "the host never removes the operator's repo",
  );
});

Deno.test("pendingFor: whole seconds since the change, never below zero, and overdue from 120 s", () => {
  const at = (seconds: number) =>
    Date.parse("2026-11-17T10:00:00.000Z") + seconds * 1000;
  assertEquals(pendingFor(PENDING_BASE, at(12.9)), "12s");
  assertEquals(pendingFor(PENDING_BASE, at(-30)), "0s");
  assertEquals(pendingFor(PENDING_BASE, at(130)), "2m 10s");
  assertEquals(isOverdue(PENDING_BASE, at(119)), false);
  assertEquals(isOverdue(PENDING_BASE, at(120)), true);
  const untimed = { ...PENDING_BASE, changedAt: null };
  assertEquals(pendingFor(untimed, at(130)), null);
  assertEquals(isOverdue(untimed, at(130)), false);
  const stopped = { ...PENDING_BASE, state: "stopped" } as const;
  assertEquals(pendingFor(stopped, at(130)), null);
  assertEquals(isOverdue(stopped, at(130)), false);
});

Deno.test("a pending workspace: Held by, the stop time, the reason, the next try and the restarts say nothing against it", () => {
  const backoff = { ...PENDING_BASE, state: "backoff" } as const;
  assertEquals(heldByShown(backoff), "Stopping");
  assertEquals(stoppedAt(backoff), null);
  assertEquals(shownReason(backoff), null);
  assertEquals(nextTryText(backoff, 0), null);
  assertEquals(restartsTone(backoff), null);

  const removing = {
    ...PENDING_BASE,
    wanted: "deleted",
    state: "stopped",
    heldBy: "not_running",
    reason: "Removing it failed.",
  } as const;
  assertEquals(heldByShown(removing), "Not running");
  assertEquals(shownReason(removing), "Removing it failed.");
  assertEquals(
    heldByShown({ ...backoff, wanted: "active" }),
    "Stopped by its terminal",
  );
});

Deno.test("a pending workspace: the chips and the filter still go by the host's state", () => {
  assertEquals(shownState(PENDING_BASE), "ready");
  assertEquals(stateCounts([PENDING_BASE]).map((c) => c.state), ["ready"]);
});

const REFUSED_DATA = {
  ...EDGE,
  state: "stopped",
  reason: "The host reported a problem with it.",
  heldBy: "background",
  authMode: "none",
  refusal: "auth_none",
  upSince: null,
  lastExit: { code: 0, at: "2026-11-17T10:59:59.000Z" },
  registeredAt: "2026-10-01T00:00:00.000Z",
};

function detailOf(data: Record<string, unknown>) {
  const detail = parseConsoleWorkspaceDetail({ data });
  assert(detail !== null);
  return detail;
}

Deno.test("parseConsoleWorkspaceDetail: reads the host's facts, and anything it does not know as null", () => {
  const facts = (data: Record<string, unknown>) => {
    const { authMode, upSince, lastExit, refusal, registeredAt, folder } =
      detailOf(data);
    return { authMode, upSince, lastExit, refusal, registeredAt, folder };
  };
  assertEquals(facts({ ...REFUSED_DATA, folder: "/srv/edge" }), {
    authMode: "none",
    upSince: null,
    lastExit: { code: 0, at: "2026-11-17T10:59:59.000Z" },
    refusal: "auth_none",
    registeredAt: "2026-10-01T00:00:00.000Z",
    folder: "/srv/edge",
  });
  const unknown = {
    authMode: null,
    upSince: null,
    lastExit: null,
    refusal: null,
    registeredAt: null,
    folder: null,
  };
  assertEquals(facts(EDGE), unknown);
  assertEquals(
    facts({
      ...EDGE,
      authMode: "password",
      upSince: "a while",
      lastExit: { code: 1 },
      refusal: "toString",
      registeredAt: 5,
      folder: "",
    }),
    unknown,
  );
  assertEquals(
    detailOf({
      ...EDGE,
      lastExit: { code: null, at: "2026-11-17T10:59:59.000Z" },
    }).lastExit?.code,
    null,
  );
});

const REPO = {
  deploymentMode: "durable",
  datastoreKind: "@swamp/s3-datastore",
  datastoreFormat: "v3",
  vaultKinds: ["local_encryption"],
  extensions: [{ name: "@swamp/git", version: "2026.10.23.1" }],
  extensionsTotal: 3,
  reportedAt: "2026-11-17T10:00:00.000Z",
};

Deno.test("parseConsoleWorkspaceDetail: reads how the repo is set up, and null when any part of it does not read", () => {
  assertEquals(detailOf({ ...EDGE, repo: REPO }).repo, REPO);
  assertEquals(detailOf(EDGE).repo, null);
  for (
    const repo of [
      null,
      "filesystem",
      { ...REPO, datastoreKind: 5 },
      { ...REPO, deploymentMode: "" },
      { ...REPO, vaultKinds: "local_encryption" },
      { ...REPO, vaultKinds: [null] },
      { ...REPO, extensions: [null] },
      { ...REPO, extensions: [{ name: "@swamp/git" }] },
      { ...REPO, extensionsTotal: 0 },
      { ...REPO, reportedAt: "recently" },
    ]
  ) {
    assertEquals(detailOf({ ...EDGE, repo }).repo, null, JSON.stringify(repo));
  }
});

Deno.test("inspectorReason: every cause the host names has its own text, with no absolute path", () => {
  const texts = HOSTED_WORKSPACE_REFUSALS.map((refusal) => {
    const detail = detailOf({ ...REFUSED_DATA, refusal });
    const shown = inspectorReason(detail, detail);
    assertNotEquals(shown, REFUSED_DATA.reason, refusal);
    assert(!/(^|\s)(\/|[A-Z]:\\)/.test(shown ?? ""), shown ?? "");
    return shown;
  });
  assertEquals(new Set(texts).size, HOSTED_WORKSPACE_REFUSALS.length);
});

Deno.test("inspectorReason: the list's reason until the detail names a cause for the same status", () => {
  const detail = detailOf(REFUSED_DATA);
  const { reason } = REFUSED_DATA;
  assertEquals(inspectorReason(detail, null), reason);
  assertEquals(inspectorReason(detail, { ...detail, refusal: null }), reason);
  const later = { ...detail, observedAt: "2026-11-17T12:00:00.000Z" };
  assertEquals(inspectorReason(later, detail), reason);
  assertEquals(currentDetail(later, detail), null);
  assertEquals(currentDetail({ ...detail, name: "other" }, detail), null);
  assertEquals(
    inspectorReason({ ...detail, state: "ready", reason: null }, detail),
    null,
  );
});

Deno.test("authModeMark: marks only a known mode that is not the root's, and warns for none", () => {
  const none = detailOf({ ...EDGE, authMode: "none" });
  assertEquals(authModeMark(none, "oauth"), {
    label: "auth: none",
    title: "Its auth mode is none. The host's root uses oauth.",
    tone: "warning",
  });
  assertEquals(authModeMark(none, "none"), null);
  assertEquals(authModeMark(none, null), null);
  assertEquals(authModeMark(detailOf(EDGE), "oauth"), null);
  const stopped = detailOf({ ...EDGE, state: "stopped", authMode: "oauth" });
  assertEquals(authModeMark(stopped, "none"), {
    label: "auth: oauth",
    title:
      "Its auth mode was, when it last ran, oauth. The host's root uses none.",
    tone: "plain",
  });
});

Deno.test("exitText: the code, or that there was none", () => {
  const at = "2026-11-17T10:59:59.000Z";
  assertEquals(exitText({ code: 0, at }), "Code 0");
  assertEquals(exitText({ code: null, at }), "No exit code");
});

const APPROVAL = {
  code: "ABCD-EFGH",
  url: "https://club.example/device",
  host: "club.example",
  link: "https://club.example/device",
  secondsLeft: 90,
};

Deno.test("parseConsoleWorkspaceDetail: an approval's deadline is counted from when the reply came", () => {
  const read = (approval: unknown) =>
    parseConsoleWorkspaceDetail({ data: { ...EDGE, approval } }, 1_000)
      ?.approval;
  const { secondsLeft: _, ...shown } = APPROVAL;
  assertEquals(read(APPROVAL), { ...shown, expiresAtMs: 91_000 });
  assertEquals(read({ ...APPROVAL, link: null })?.link, null);
  assertEquals(
    read({ ...APPROVAL, link: "javascript:alert(1)" })?.link,
    null,
    "only an https link is opened",
  );
  for (
    const bad of [
      null,
      "x",
      { ...APPROVAL, code: "" },
      { ...APPROVAL, url: 5 },
      { ...APPROVAL, secondsLeft: "90" },
    ]
  ) assertEquals(read(bad), null);
});

Deno.test("approvalTimeLeft: counts down and is null from the moment the code expires", () => {
  const approval = { ...APPROVAL, expiresAtMs: 900_000 };
  assertEquals(approvalTimeLeft(approval, 855_000), "45s");
  assertEquals(approvalTimeLeft(approval, 899_999), "1s");
  assertEquals(approvalTimeLeft(approval, 900_000), null);
  assertEquals(approvalTimeLeft(approval, 900_001), null);
});

Deno.test("shownState: a starting workspace with an approval waiting needs it, and a pending suspend is shown over it", () => {
  const waiting = {
    ...workspaceIn("edge-dns", "starting"),
    approvalExpiresAt: "2026-11-17T10:15:00.000Z",
  };
  assertEquals(shownState(waiting), "needs_approval");
  assertEquals(shownState({ ...waiting, state: "ready" }), "ready");
  assertEquals(shownState({ ...waiting, approvalExpiresAt: null }), "starting");
  assertEquals(
    pendingChange({ ...waiting, wanted: "suspended" }),
    "suspending",
  );
});
