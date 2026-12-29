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
import { MemoryStorage } from "../client/memory_storage_test_helpers.ts";
import {
  PLAIN_SERVE_NOTE,
  Sidebar,
  workspaceSwitcherKind,
} from "./Sidebar.tsx";
import type { AuthMode } from "../client/connection.ts";
import {
  type ServerVersion,
  serverVersionFrom,
} from "../client/server_version.ts";
import type { HealthSnapshot } from "../client/useHealthStream.ts";
import { NAV_ICONS } from "./nav_icons.tsx";
import type { LogoutStep } from "./logout_confirm.ts";

const OLD_LOGOUT_ARROW = "M6 2H3v12h3M10 5l3 3-3 3M13 8H6";
const POWER = "M4.5 4.5a5 5 0 1 0 7 0M8 2v6";

function render(
  options: {
    local?: boolean;
    logoutStep?: LogoutStep;
    agentSessionsVisible?: boolean;
    swampifyVisible?: boolean;
    appCount?: number;
    canReviewApps?: boolean;
    serverVersion?: ServerVersion | null;
    health?: HealthSnapshot | null;
    expanded?: boolean;
    workspace?: string | null;
    authMode?: AuthMode | null;
  } = {},
): string {
  return renderToStaticMarkup(
    <Sidebar
      activeView="overview"
      onNavigate={() => {}}
      health={options.health ?? null}
      serverVersion={options.serverVersion}
      approvalCount={0}
      agentSessionsVisible={options.agentSessionsVisible}
      swampifyVisible={options.swampifyVisible}
      appCount={options.appCount}
      canReviewApps={options.canReviewApps}
      local={options.local}
      onLogout={() => {}}
      collapsed={!options.expanded}
      authMode={options.authMode ?? null}
      workspace={options.workspace ?? null}
      onToggleCollapsed={() => {}}
      drawerOpen={false}
      onCloseDrawer={() => {}}
      initialLogoutStep={options.logoutStep}
      themeStorage={() => new MemoryStorage()}
    />,
  );
}

Deno.test("Sidebar: the collapsed Logout shows a power icon, not an arrow", () => {
  const html = render();
  assertStringIncludes(html, `d="${POWER}"`);
  assert(!html.includes(OLD_LOGOUT_ARROW), "the old arrow glyph is gone");
  // The expand toggle keeps its chevron.
  assertStringIncludes(html, 'aria-label="Expand sidebar"');
  assertStringIncludes(html, 'd="M6 3l5 5-5 5"');
});

Deno.test("Sidebar: the collapsed Logout carries a rail tooltip label", () => {
  const html = render();
  assertStringIncludes(html, 'aria-label="Logout"');
  assertStringIncludes(html, 'data-tooltip="Logout"');
});

Deno.test("Sidebar: Logout opens a confirm instead of logging out", () => {
  const idle = render();
  assert(!idle.includes("sidebar-logout-confirm"), "no confirm until asked");

  const html = render({ logoutStep: "confirming" });
  assertStringIncludes(html, 'aria-label="Confirm logout"');
  assertStringIncludes(html, "Log out of the dashboard?");
  const keep = html.indexOf(">Keep</button>");
  const logOut = html.indexOf(">Log out</button>");
  assert(keep !== -1 && logOut !== -1, "both choices are labelled");
  assert(keep < logOut, "Keep comes before Log out");
  // Confirming hides the hover label so it can't cover the flyout.
  assert(!html.includes('data-tooltip="Logout"'));
});

Deno.test("Sidebar: the local dashboard has no Logout", () => {
  const html = render({ local: true, logoutStep: "confirming" });
  assert(!html.includes('aria-label="Logout"'));
  assert(!html.includes("sidebar-logout-confirm"));
});

Deno.test("Sidebar: Agent sessions is hidden, not Off, until the viewer can read a session", () => {
  const hidden = render({ local: true });
  assert(!hidden.includes("Agent sessions"), "no item, faded or otherwise");
  const shown = render({ local: true, agentSessionsVisible: true });
  assertStringIncludes(shown, "Agent sessions");
  // Shown items are never marked Off.
  const at = shown.indexOf("Agent sessions");
  assert(!shown.slice(at, at + 200).includes("Needs swamp serve"));
});

Deno.test("Sidebar: Swampify comes right after Agent sessions", () => {
  const html = render({
    local: true,
    agentSessionsVisible: true,
    swampifyVisible: true,
  });
  const sessions = html.indexOf("Agent sessions");
  const swampify = html.indexOf("Swampify");
  assert(sessions !== -1 && swampify > sessions);
  assert(!html.slice(sessions, swampify).includes("Activity"));
});

Deno.test("Sidebar: Swampify uses the shared Swampify icon", () => {
  const html = render({ swampifyVisible: true });
  assertStringIncludes(html, NAV_ICONS.swampify);
});

Deno.test("Sidebar: apps open under /apps; only a manager or reviewer sees Manage apps", () => {
  const viewer = render({ appCount: 2 });
  assert(viewer.includes('href="/apps"'));
  assert(!viewer.includes("Manage apps"));
  const reviewer = render({ canReviewApps: true });
  assert(reviewer.includes("Manage apps"));
  assert(!reviewer.includes('href="/apps"'));
  assert(!render().includes('href="/apps"'));
});

Deno.test("workspaceSwitcherKind: the local hub's list on a local workspace page, the host's on a hosted page or a host root, only the page's own elsewhere", () => {
  const kind = (
    workspace: string | null,
    local: boolean,
    hostRoot: boolean,
    authMode: "none" | "token" | "oauth" | null = "oauth",
  ) => workspaceSwitcherKind({ workspace, local, hostRoot, authMode });
  assertEquals(kind("repo1", true, false, "none"), "local");
  assertEquals(kind(null, true, false, "none"), null);
  assertEquals(kind("edge-dns", false, false), "host");
  assertEquals(kind(null, false, true), "host");
  assertEquals(kind(null, false, false), "single");
  // before /auth/info answers, a local page is not yet known to be local
  assertEquals(kind("repo1", false, false, null), "single");
  assertEquals(kind(null, false, true, null), "single");
});

const RELEASE = serverVersionFrom({
  version: "20261207.185327.0-sha.acf28990",
  gitSha: "acf28990",
})!;

Deno.test("Sidebar: the footer shows the version, leaving the SHA to the tooltip", () => {
  const html = render({ serverVersion: RELEASE });
  assertStringIncludes(
    html,
    '<span class="sidebar-meta-label">version:</span> 20261207.185327.0<',
  );
  assert(!html.includes("sha:"));
  assertStringIncludes(
    html,
    'title="swamp 20261207.185327.0-sha.acf28990 (acf28990)"',
  );
});

Deno.test("Sidebar: the footer labels the instance id and uptime", () => {
  const html = render({
    health: {
      instanceId: "f62ed8ff-0000-4000-8000-000000000000",
      uptimeMs: 297_000,
      ready: true,
    } as HealthSnapshot,
  });
  assertStringIncludes(
    html,
    '<span class="sidebar-meta-label">instance:</span> f62ed8ff<',
  );
  assertStringIncludes(
    html,
    '<span class="sidebar-meta-label">up:</span> 4m 57s<',
  );
});

Deno.test("Sidebar: the footer shows no version line when serve gave none", () => {
  assert(!render({ serverVersion: null }).includes("sidebar-version"));
  assert(!render().includes("sidebar-version"));
});

Deno.test("Sidebar: before /auth/info answers, the switcher offers only the page's workspace, with no note", () => {
  const html = render({ expanded: true, workspace: "demo-shop" });
  assertStringIncludes(
    html,
    '<option value="demo-shop" selected="">demo-shop</option></select>',
  );
  assertStringIncludes(html, `disabled=""`);
  assert(!html.includes("workspace-switcher-note"));
});

Deno.test("Sidebar: a local dashboard offers only its workspace before its list arrives", () => {
  const html = render({
    expanded: true,
    local: true,
    authMode: "none",
    workspace: "demo-shop",
  });
  assertStringIncludes(
    html,
    '<option value="demo-shop" selected="">demo-shop</option>',
  );
  assertStringIncludes(html, `disabled=""`);
});

Deno.test("Sidebar: a plain serve, with no workspace, shows the switcher holding default and why it cannot switch", () => {
  const html = render({ expanded: true, workspace: null, authMode: "token" });
  assertStringIncludes(
    html,
    '<option value="default" selected="">default</option>',
  );
  assertStringIncludes(html, `disabled=""`);
  assertStringIncludes(html, PLAIN_SERVE_NOTE);
});

Deno.test("Sidebar: a plain serve in a registered repo shows the name serve sent", () => {
  const html = render({
    expanded: true,
    workspace: null,
    authMode: "token",
    serverVersion: serverVersionFrom({
      version: "1.2.3",
      workspaceName: "infra",
    }),
  });
  assertStringIncludes(
    html,
    '<option value="infra" selected="">infra</option>',
  );
  assert(!html.includes(">default<"));
});

Deno.test("Sidebar: the page's own workspace beats the name serve sent", () => {
  const html = render({
    expanded: true,
    workspace: "demo-shop",
    serverVersion: serverVersionFrom({
      version: "1.2.3",
      workspaceName: "infra",
    }),
  });
  assertStringIncludes(
    html,
    '<option value="demo-shop" selected="">demo-shop</option>',
  );
  assert(!html.includes(">infra<"));
});

Deno.test("Sidebar: the local hub's start page, with no workspace, shows no switcher", () => {
  const html = render({
    expanded: true,
    local: true,
    authMode: "none",
    workspace: null,
  });
  assert(!html.includes("workspace-switcher"));
});

Deno.test("Sidebar: the collapsed rail hides the workspace name", () => {
  const html = render({ workspace: "demo-shop" });
  assert(!html.includes("demo-shop"));
});

Deno.test("Sidebar: the console variant shows Workspaces and Logout, and none of the repo's views", () => {
  const html = renderToStaticMarkup(
    <Sidebar
      variant="console"
      activeView="workspaces"
      onNavigate={() => {}}
      hostList={{ kind: "loading" }}
      views={{ activity: false, access: false }}
      hostRoot
      authMode="oauth"
      onLogout={() => {}}
      collapsed
      onToggleCollapsed={() => {}}
      drawerOpen={false}
      onCloseDrawer={() => {}}
      themeStorage={() => new MemoryStorage()}
      workspace={null}
    />,
  );
  assertStringIncludes(html, ">Workspaces<");
  assertStringIncludes(html, 'href="/dashboard/"');
  assertStringIncludes(html, 'aria-current="page"');
  assertStringIncludes(html, 'aria-label="Logout"');
  assertStringIncludes(html, NAV_ICONS.workspaces);
  for (
    const repoView of [
      ">Workflows<",
      ">Executions<",
      ">Schedules<",
      ">Data<",
      ">Vaults<",
      ">System<",
    ]
  ) {
    assert(!html.includes(repoView), `${repoView} is listed`);
  }
});

Deno.test("Sidebar: the console variant lists Host after Workspaces, and marks the one shown", () => {
  const consoleSidebar = (activeView: "workspaces" | "host") =>
    renderToStaticMarkup(
      <Sidebar
        variant="console"
        activeView={activeView}
        onNavigate={() => {}}
        hostList={{ kind: "loading" }}
        views={{ activity: false, access: false }}
        hostRoot
        authMode="oauth"
        onLogout={() => {}}
        collapsed
        onToggleCollapsed={() => {}}
        drawerOpen={false}
        onCloseDrawer={() => {}}
        themeStorage={() => new MemoryStorage()}
        workspace={null}
      />,
    );
  const onHost = consoleSidebar("host");
  assertStringIncludes(onHost, 'href="/dashboard/host"');
  const entry = (label: string) => onHost.indexOf(`nav-label">${label}<`);
  assert(entry("Workspaces") >= 0 && entry("Workspaces") < entry("Host"));
  const current = /<a[^>]*aria-current="page"[^>]*>/.exec(onHost)?.[0] ?? "";
  assertStringIncludes(current, 'href="/dashboard/host"');
  const onWorkspaces = consoleSidebar("workspaces");
  const currentThere =
    /<a[^>]*aria-current="page"[^>]*>/.exec(onWorkspaces)?.[0] ?? "";
  assertStringIncludes(currentThere, 'href="/dashboard/"');
});

Deno.test("Sidebar: the repo variant lists no Workspaces entry", () => {
  const html = render({ expanded: true });
  assertStringIncludes(html, ">Workflows<");
  assert(!html.includes(">Workspaces<"));
});

Deno.test("Sidebar: the console variant lists Activity and Access only when the root says the caller may open them, in the design's order", () => {
  const consoleSidebar = (
    views: { activity: boolean; access: boolean },
    activeView: "workspaces" | "activity" | "access" = "workspaces",
  ) =>
    renderToStaticMarkup(
      <Sidebar
        variant="console"
        activeView={activeView}
        onNavigate={() => {}}
        hostList={{ kind: "loading" }}
        views={views}
        hostRoot
        authMode="oauth"
        onLogout={() => {}}
        collapsed
        onToggleCollapsed={() => {}}
        drawerOpen={false}
        onCloseDrawer={() => {}}
        themeStorage={() => new MemoryStorage()}
        workspace={null}
      />,
    );
  const neither = consoleSidebar({ activity: false, access: false });
  assert(!neither.includes(">Activity<"));
  assert(!neither.includes(">Access<"));
  const onlyAccess = consoleSidebar({ activity: false, access: true });
  assert(!onlyAccess.includes(">Activity<"));
  assertStringIncludes(onlyAccess, 'href="/dashboard/access"');

  const both = consoleSidebar({ activity: true, access: true }, "activity");
  const entry = (label: string) => both.indexOf(`nav-label">${label}<`);
  assert(entry("Workspaces") >= 0);
  assert(entry("Workspaces") < entry("Activity"));
  assert(entry("Activity") < entry("Access"));
  assert(entry("Access") < entry("Host"));
  assertStringIncludes(both, NAV_ICONS.access);
  const current = /<a[^>]*aria-current="page"[^>]*>/.exec(both)?.[0] ?? "";
  assertStringIncludes(current, 'href="/dashboard/activity"');
});
