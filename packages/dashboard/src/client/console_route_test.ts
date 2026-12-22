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
  consoleHostPath,
  consolePath,
  consoleRoute,
  consoleViewPath,
  rendersHostConsole,
  workspaceFiltersOf,
  workspaceViewHref,
} from "./console_route.ts";
import { NO_FILTERS } from "./host_console_workspaces.ts";

Deno.test("rendersHostConsole: only the dashboard area of a console root with no workspace segment", () => {
  const page = {
    area: "dashboard" as const,
    hostRoot: true,
    hostConsole: true,
    pageWorkspace: null,
  };
  assertEquals(rendersHostConsole(page), true);
  assertEquals(rendersHostConsole({ ...page, area: "apps" }), false);
  assertEquals(rendersHostConsole({ ...page, hostRoot: false }), false);
  assertEquals(rendersHostConsole({ ...page, hostConsole: false }), false);
  assertEquals(
    rendersHostConsole({ ...page, pageWorkspace: "edge-dns" }),
    false,
  );
});

Deno.test("consoleRoute: the root page and an unknown path are the Workspaces view with nothing selected", () => {
  for (const path of ["/dashboard", "/dashboard/", "/dashboard/nope/x"]) {
    assertEquals(consoleRoute(path), { kind: "workspaces", selected: null });
  }
});

Deno.test("consoleRoute: /dashboard/workspaces/<name> selects that workspace, and a name the server would refuse selects none", () => {
  assertEquals(consoleRoute("/dashboard/workspaces/edge-dns"), {
    kind: "workspaces",
    selected: "edge-dns",
  });
  assertEquals(consoleRoute("/dashboard/workspaces/"), {
    kind: "workspaces",
    selected: null,
  });
  for (const bad of ["Edge", "%E0%A4%A", "..", "a%2Fb", "-lead"]) {
    assertEquals(consoleRoute(`/dashboard/workspaces/${bad}`), {
      kind: "workspaces",
      selected: null,
    });
  }
});

Deno.test("consoleRoute: each repo view and detail is a panel titled for its view, keeping the path below /dashboard", () => {
  const cases: Array<[string, string]> = [
    ["/dashboard/workflows", "Workflows"],
    ["/dashboard/workflows/deploy", "Workflows"],
    ["/dashboard/executions", "Executions"],
    ["/dashboard/behaviors", "Behaviors"],
    ["/dashboard/behaviors/aws-vpc", "Behaviors"],
    ["/dashboard/schedules", "Schedules"],
    ["/dashboard/webhooks", "Webhooks"],
    ["/dashboard/approvals", "Approvals and signals"],
    ["/dashboard/activity", "Activity"],
    ["/dashboard/data", "Data"],
    ["/dashboard/vaults", "Vaults"],
    ["/dashboard/extensions", "Extensions"],
    ["/dashboard/workers", "Workers"],
    ["/dashboard/system", "System"],
  ];
  for (const [path, title] of cases) {
    assertEquals(consoleRoute(path), {
      kind: "repoView",
      title,
      rest: path.slice("/dashboard".length),
    });
  }
});

Deno.test("consoleRoute: the legacy models and behaviours segments are the Behaviors panel too", () => {
  for (const segment of ["models", "behaviours"]) {
    assertEquals(consoleRoute(`/dashboard/${segment}/aws-vpc`), {
      kind: "repoView",
      title: "Behaviors",
      rest: `/${segment}/aws-vpc`,
    });
  }
});

Deno.test("consolePath: the root page, or a selected workspace", () => {
  assertEquals(consolePath(null), "/dashboard/");
  assertEquals(consolePath("edge-dns"), "/dashboard/workspaces/edge-dns");
  assertEquals(
    consoleRoute(consolePath("edge-dns")),
    { kind: "workspaces", selected: "edge-dns" },
  );
});

Deno.test("consolePath: carries the filters that are set, and workspaceFiltersOf reads them back", () => {
  const filters = { query: "a&b c", state: "refused" } as const;
  const path = consolePath("edge-dns", filters);
  assertEquals(
    path,
    "/dashboard/workspaces/edge-dns?q=a%26b+c&state=refused",
  );
  assertEquals(workspaceFiltersOf(path.slice(path.indexOf("?"))), filters);
  assertEquals(
    consolePath(null, { query: "", state: "failed" }),
    "/dashboard/?state=failed",
  );
  assertEquals(consolePath(null, NO_FILTERS), "/dashboard/");
});

Deno.test("workspaceFiltersOf: no filters for a query without them, and all for a state it does not know", () => {
  assertEquals(workspaceFiltersOf(""), NO_FILTERS);
  assertEquals(workspaceFiltersOf("?tab=logs&state=broken"), NO_FILTERS);
});

Deno.test("consoleRoute: a repo view keeps its query and hash for the link into a workspace", () => {
  const route = consoleRoute("/dashboard/executions", "?status=failed#top");
  assertEquals(route, {
    kind: "repoView",
    title: "Executions",
    rest: "/executions?status=failed#top",
  });
  assertEquals(
    workspaceViewHref("edge-dns", route.kind === "repoView" ? route.rest : ""),
    "/dashboard/w/edge-dns/executions?status=failed#top",
  );
  assertEquals(consoleRoute("/dashboard/workspaces/edge-dns", "?x=1"), {
    kind: "workspaces",
    selected: "edge-dns",
  });
});

Deno.test("workspaceViewHref: the same view under the named workspace", () => {
  assertEquals(
    workspaceViewHref("edge-dns", "/workflows/deploy"),
    "/dashboard/w/edge-dns/workflows/deploy",
  );
  assertEquals(workspaceViewHref("edge-dns", ""), "/dashboard/w/edge-dns/");
});

Deno.test("consoleRoute: /dashboard/host is the Host view, and a path below it is not", () => {
  assertEquals(consoleRoute("/dashboard/host"), { kind: "host" });
  assertEquals(consoleRoute("/dashboard/host/"), { kind: "host" });
  assertEquals(consoleRoute("/dashboard/host/x"), {
    kind: "workspaces",
    selected: null,
  });
  assertEquals(consoleRoute("/dashboard/workspaces/host"), {
    kind: "workspaces",
    selected: "host",
  });
});

Deno.test("consoleHostPath: the Host view's path reads back as the Host view", () => {
  assertEquals(consoleHostPath(), "/dashboard/host");
  assertEquals(consoleRoute(consoleHostPath()), { kind: "host" });
});

Deno.test("consoleRoute: /dashboard/activity is the console's Activity for a caller the root allows it, and the repo-view panel otherwise", () => {
  const allowed = { activity: true, access: false };
  assertEquals(consoleRoute("/dashboard/activity", "", allowed), {
    kind: "activity",
  });
  assertEquals(consoleRoute("/dashboard/activity/", "", allowed), {
    kind: "activity",
  });
  const refused = { activity: false, access: true };
  assertEquals(consoleRoute("/dashboard/activity", "?c=auth", refused), {
    kind: "repoView",
    title: "Activity",
    rest: "/activity?c=auth",
  });
  assertEquals(consoleRoute("/dashboard/activity").kind, "repoView");
});

Deno.test("consoleRoute: /dashboard/access is the Access view for a caller the root allows it, and the Workspaces view otherwise", () => {
  assertEquals(
    consoleRoute("/dashboard/access", "", { activity: false, access: true }),
    { kind: "access" },
  );
  assertEquals(
    consoleRoute("/dashboard/access", "", { activity: true, access: false }),
    { kind: "workspaces", selected: null },
  );
});

Deno.test("consoleRoute: before the root has said which views the caller may open, Activity and Access are pending and nothing else waits", () => {
  assertEquals(consoleRoute("/dashboard/activity", "", null), {
    kind: "pending",
  });
  assertEquals(consoleRoute("/dashboard/access", "", null), {
    kind: "pending",
  });
  assertEquals(consoleRoute("/dashboard/host", "", null), { kind: "host" });
  assertEquals(consoleRoute("/dashboard/workflows", "", null).kind, "repoView");
  assertEquals(
    consoleRoute("/dashboard/activity/x", "", null).kind,
    "repoView",
  );
});

Deno.test("consoleViewPath: each view's path reads back as that view", () => {
  const all = { activity: true, access: true };
  assertEquals(consoleViewPath("workspaces"), "/dashboard/");
  assertEquals(consoleViewPath("host"), "/dashboard/host");
  assertEquals(consoleViewPath("activity"), "/dashboard/activity");
  assertEquals(consoleViewPath("access"), "/dashboard/access");
  for (const view of ["host", "activity", "access"] as const) {
    assertEquals(consoleRoute(consoleViewPath(view), "", all), { kind: view });
  }
  assertEquals(consoleRoute(consoleViewPath("workspaces"), "", all), {
    kind: "workspaces",
    selected: null,
  });
});
