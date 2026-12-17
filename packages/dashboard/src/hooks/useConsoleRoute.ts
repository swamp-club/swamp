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
} from "../client/console_route.ts";
import type { ConsoleViews } from "../client/host_console_workspaces.ts";

export interface ConsoleRouter {
  route: ConsoleRoute;
  /** shows the named workspace's details, or the table for null */
  select: (name: string | null) => void;
  /** opens a view, the Workspaces view with nothing selected */
  go: (view: ConsoleView) => void;
}

interface Place {
  readonly pathname: string;
  readonly rest: string;
}

function here(): Place {
  return { pathname: location.pathname, rest: location.search + location.hash };
}

/**
 * The console's place in history: back and forward move between the table and a selection.
 * views is null until the root has said which views the caller may open; the
 * route follows each new answer without a history entry.
 */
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
    if (location.pathname !== path) history.pushState(null, "", path);
    setPlace({ pathname: path, rest: "" });
  }, []);
  const select = useCallback(
    (name: string | null) => push(consolePath(name)),
    [push],
  );
  const go = useCallback(
    (view: ConsoleView) => push(consoleViewPath(view)),
    [push],
  );

  return { route, select, go };
}
