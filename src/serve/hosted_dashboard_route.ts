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

import type { WorkspaceAddress } from "../domain/workspace/workspace_address.ts";
import { APPS_PAGE_PATH } from "./dashboard_assets.ts";

const DASHBOARD_PAGE_PATH = "/dashboard";

function pageArea(
  pathname: string,
): { area: string; rest: string } | null {
  for (const area of [DASHBOARD_PAGE_PATH, APPS_PAGE_PATH]) {
    if (pathname === area || pathname.startsWith(`${area}/`)) {
      return { area, rest: pathname.slice(area.length) };
    }
  }
  return null;
}

// a path Location keeps the origin and cookies the browser used; it starts with
// one slash and the address's own path, never the request's, so it names no other site
export function hostedDashboardRedirect(
  req: Request,
  address: WorkspaceAddress,
): Response | null {
  const url = new URL(req.url);
  const page = pageArea(url.pathname);
  if (page === null) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const hostPath = new URL(address.hostAddress).pathname
    .replace(/^\/+/, "/")
    .replace(/\/+$/, "");
  const location = `${hostPath}${page.area}/w/${
    encodeURIComponent(address.name)
  }${page.rest}${url.search}`;
  return new Response(null, { status: 302, headers: { location } });
}

export function hostRootDashboardOff(req: Request): Response | null {
  const url = new URL(req.url);
  if (pageArea(url.pathname) === null) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  return new Response(
    "This host serves its workspaces' dashboard from its root, and the root's dashboard is off. Set dashboard: true in the root workspace's serve.yaml.\n",
    { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } },
  );
}

export interface RootDashboardOffResponder {
  respond(req: Request): Response | null;
  /** the next refused page warns again */
  rearm(): void;
}

// told when someone is refused, not at every start: most roots are never browsed
export function rootDashboardOffResponder(
  warn: () => void,
): RootDashboardOffResponder {
  let warned = false;
  return {
    respond(req) {
      const refused = hostRootDashboardOff(req);
      if (refused?.status === 404 && !warned) {
        warned = true;
        warn();
      }
      return refused;
    },
    rearm() {
      warned = false;
    },
  };
}

export function hostRootDashboardWarning(configPath: string): string {
  return `A dashboard page was refused: this host's root has its dashboard off, so its workspaces' pages at /dashboard/w/<name>/ answer 404. Set dashboard: true in ${configPath} to serve them.`;
}
