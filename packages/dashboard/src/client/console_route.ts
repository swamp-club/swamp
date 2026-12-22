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
import {
  type ConsoleViews,
  NO_CONSOLE_VIEWS,
  NO_FILTERS,
  stateFilterOf,
  type WorkspaceFilters,
} from "./host_console_workspaces.ts";
import { dashboardBaseFor } from "./workspace_path.ts";

const BASE = dashboardBaseFor(null);
const WORKSPACES_SEGMENT = "workspaces";
const HOST_SEGMENT = "host";
const ACTIVITY_SEGMENT = "activity";
const ACCESS_SEGMENT = "access";
// the rule parseWorkspaceName applies on the server
const WORKSPACE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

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

export type ConsoleView = "workspaces" | "host" | "activity" | "access";

export type ConsoleRoute =
  | { readonly kind: "workspaces"; readonly selected: string | null }
  | { readonly kind: "host" }
  | { readonly kind: "activity" }
  | { readonly kind: "access" }
  /** a view the caller may be allowed, before the root has said */
  | { readonly kind: "pending" }
  /** a repo view linked on the root; rest is the path below /dashboard with its query and hash, kept as sent */
  | {
    readonly kind: "repoView";
    readonly title: string;
    readonly rest: string;
  };

export function rendersHostConsole(page: {
  area: "apps" | "dashboard";
  hostRoot: boolean;
  hostConsole: boolean;
  pageWorkspace: string | null;
}): boolean {
  return page.area === "dashboard" && page.hostRoot && page.hostConsole &&
    page.pageWorkspace === null;
}

/** views is null until the root says which views the caller may open */
export function consoleRoute(
  pathname: string,
  search = "",
  views: ConsoleViews | null = NO_CONSOLE_VIEWS,
): ConsoleRoute {
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) {
    return { kind: "workspaces", selected: null };
  }
  const rest = pathname.slice(BASE.length);
  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 0) return { kind: "workspaces", selected: null };
  if (segments[0] === WORKSPACES_SEGMENT) {
    return { kind: "workspaces", selected: selectedName(segments[1]) };
  }
  // no repo view is named host, so this never hides one
  if (segments[0] === HOST_SEGMENT && segments.length === 1) {
    return { kind: "host" };
  }
  // activity is also a repo view, so a caller refused the console's keeps the panel
  if (segments.length === 1 && segments[0] === ACTIVITY_SEGMENT) {
    if (views === null) return { kind: "pending" };
    if (views.activity) return { kind: "activity" };
  }
  if (segments.length === 1 && segments[0] === ACCESS_SEGMENT) {
    if (views === null) return { kind: "pending" };
    if (views.access) return { kind: "access" };
  }
  const { view, detail } = parseRoute(pathname);
  const shown = detail === null ? view : viewForDetail(detail);
  if (shown === "overview") return { kind: "workspaces", selected: null };
  return { kind: "repoView", title: VIEW_TITLES[shown], rest: rest + search };
}

export function isWorkspaceName(name: string): boolean {
  return WORKSPACE_NAME.test(name);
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

/** the query parameters the Workspaces view keeps its filters in */
export const QUERY_PARAM = "q";
export const STATE_PARAM = "state";

export function workspaceFiltersOf(search: string): WorkspaceFilters {
  const params = new URLSearchParams(search);
  return {
    query: params.get(QUERY_PARAM) ?? "",
    state: stateFilterOf(params.get(STATE_PARAM)),
  };
}

export function consolePath(
  selected: string | null,
  filters: WorkspaceFilters = NO_FILTERS,
): string {
  const params = new URLSearchParams();
  if (filters.query !== "") params.set(QUERY_PARAM, filters.query);
  if (filters.state !== "all") params.set(STATE_PARAM, filters.state);
  const path = selected === null
    ? `${BASE}/`
    : `${BASE}/${WORKSPACES_SEGMENT}/${encodeURIComponent(selected)}`;
  return params.size === 0 ? path : `${path}?${params}`;
}

export function consoleHostPath(): string {
  return `${BASE}/${HOST_SEGMENT}`;
}

export function consoleViewPath(view: ConsoleView): string {
  switch (view) {
    case "workspaces":
      return consolePath(null);
    case "host":
      return consoleHostPath();
    case "activity":
      return `${BASE}/${ACTIVITY_SEGMENT}`;
    case "access":
      return `${BASE}/${ACCESS_SEGMENT}`;
  }
}

export function workspaceViewHref(name: string, rest: string): string {
  return `${dashboardBaseFor(name)}${rest === "" ? "/" : rest}`;
}
