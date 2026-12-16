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

import { parseRoute, viewForDetail } from "../routes.ts";
import type { View } from "../types.ts";
import { dashboardBaseFor } from "./workspace_path.ts";

const BASE = dashboardBaseFor(null);
const WORKSPACES_SEGMENT = "workspaces";
// the rule parseWorkspaceName applies on the server
const WORKSPACE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Each repo view's title, as its panel on the console names it. */
const VIEW_TITLES: Readonly<Record<View, string>> = {
  overview: "Dashboard",
  workflows: "Workflows",
  executions: "Executions",
  models: "Behaviors",
  schedules: "Schedules",
  webhooks: "Webhooks",
  approvals: "Approvals and signals",
  activity: "Activity",
  swampify: "Swampify",
  "agent-sessions": "Agent sessions",
  apps: "Apps",
  data: "Data",
  vaults: "Vaults",
  extensions: "Extensions",
  workers: "Workers",
  system: "System",
};

export type ConsoleRoute =
  | { readonly kind: "workspaces"; readonly selected: string | null }
  /** a repo view linked on the root; rest is the path below /dashboard, kept as sent */
  | {
    readonly kind: "repoView";
    readonly title: string;
    readonly rest: string;
  };

/** The host console replaces the dashboard only on a gated host's root page. */
export function rendersHostConsole(page: {
  area: "apps" | "dashboard";
  hostRoot: boolean;
  hostConsole: boolean;
  pageWorkspace: string | null;
}): boolean {
  return page.area === "dashboard" && page.hostRoot && page.hostConsole &&
    page.pageWorkspace === null;
}

export function consoleRoute(pathname: string): ConsoleRoute {
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) {
    return { kind: "workspaces", selected: null };
  }
  const rest = pathname.slice(BASE.length);
  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 0) return { kind: "workspaces", selected: null };
  if (segments[0] === WORKSPACES_SEGMENT) {
    return { kind: "workspaces", selected: selectedName(segments[1]) };
  }
  const { view, detail } = parseRoute(pathname);
  const shown = detail === null ? view : viewForDetail(detail);
  if (shown === "overview") return { kind: "workspaces", selected: null };
  return { kind: "repoView", title: VIEW_TITLES[shown], rest };
}

function selectedName(segment: string | undefined): string | null {
  if (segment === undefined) return null;
  let name: string;
  try {
    name = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return WORKSPACE_NAME.test(name) ? name : null;
}

export function consolePath(selected: string | null): string {
  return selected === null
    ? `${BASE}/`
    : `${BASE}/${WORKSPACES_SEGMENT}/${encodeURIComponent(selected)}`;
}

/** The same repo view, in the named workspace. */
export function workspaceViewHref(name: string, rest: string): string {
  return `${dashboardBaseFor(name)}${rest === "" ? "/" : rest}`;
}
