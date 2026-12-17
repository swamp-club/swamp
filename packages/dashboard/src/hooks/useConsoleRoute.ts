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

import { useCallback, useEffect, useState } from "react";
import {
  consoleHostPath,
  consolePath,
  type ConsoleRoute,
  consoleRoute,
  type ConsoleView,
} from "../client/console_route.ts";

export interface ConsoleRouter {
  route: ConsoleRoute;
  /** shows the named workspace's details, or the table for null */
  select: (name: string | null) => void;
  /** opens a view, the Workspaces view with nothing selected */
  go: (view: ConsoleView) => void;
}

/** The console's place in history: back and forward move between the table and a selection. */
export function useConsoleRoute(): ConsoleRouter {
  const [route, setRoute] = useState(() =>
    consoleRoute(location.pathname, location.search + location.hash)
  );

  useEffect(() => {
    const onPopState = () =>
      setRoute(
        consoleRoute(location.pathname, location.search + location.hash),
      );
    globalThis.addEventListener("popstate", onPopState);
    return () => globalThis.removeEventListener("popstate", onPopState);
  }, []);

  const push = useCallback((path: string) => {
    if (location.pathname !== path) history.pushState(null, "", path);
    setRoute(consoleRoute(path));
  }, []);
  const select = useCallback(
    (name: string | null) => push(consolePath(name)),
    [push],
  );
  const go = useCallback(
    (view: ConsoleView) =>
      push(view === "host" ? consoleHostPath() : consolePath(null)),
    [push],
  );

  return { route, select, go };
}
