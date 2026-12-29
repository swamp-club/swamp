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

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  consolePath,
  type ConsoleRoute,
  consoleRoute,
  type ConsoleView,
  consoleViewPath,
  workspaceFiltersOf,
} from "../client/console_route.ts";
import type { ConsoleViews } from "../client/host_console_workspaces.ts";

export interface ConsoleRouter {
  route: ConsoleRoute;
  /** shows the named workspace's details, or the table for null, keeping the view's filters */
  select: (name: string | null) => void;
  /** opens a view, the Workspaces view with nothing selected and, from another view, no filters */
  go: (view: ConsoleView) => void;
}

interface Place {
  readonly pathname: string;
  readonly rest: string;
}

function here(): Place {
  return { pathname: location.pathname, rest: location.search + location.hash };
}

/** The console's place in history; the route follows each new answer about views without a history entry. */
export function useConsoleRoute(views: ConsoleViews | null): ConsoleRouter {
  const [place, setPlace] = useState(here);

  useEffect(() => {
    const onPopState = () => setPlace(here());
    globalThis.addEventListener("popstate", onPopState);
    return () => globalThis.removeEventListener("popstate", onPopState);
  }, []);

  const route = useMemo(
    () => consoleRoute(place.pathname, place.rest, views),
    [place, views],
  );

  const push = useCallback((path: string) => {
    const { pathname, search } = new URL(path, location.origin);
    if (location.pathname !== pathname) history.pushState(null, "", path);
    setPlace({ pathname, rest: search });
  }, []);
  const onWorkspaces = route.kind === "workspaces";
  const select = useCallback(
    (name: string | null) =>
      push(consolePath(
        name,
        // another view's query is its own
        onWorkspaces ? workspaceFiltersOf(location.search) : undefined,
      )),
    [push, onWorkspaces],
  );
  const go = useCallback(
    (view: ConsoleView) => {
      // the view stays mounted with its filters, so the URL keeps them too
      if (view === "workspaces" && onWorkspaces) select(null);
      else push(consoleViewPath(view));
    },
    [push, select, onWorkspaces],
  );

  return { route, select, go };
}
