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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QUERY_PARAM, STATE_PARAM } from "../../client/console_route.ts";
import {
  arrangeWorkspaces,
  type ConsoleWorkspace,
  filterWorkspaces,
  stateFilterOf,
  type WorkspaceArrangement,
  type WorkspaceFilters,
} from "../../client/host_console_workspaces.ts";
import { asString, useQueryState } from "../../client/useQueryState.ts";
import { holdArrangement } from "../../client/workspace_arrangement.ts";
import { WorkspacesView, type WorkspacesViewProps } from "./WorkspacesView.tsx";

const NO_WORKSPACES: readonly ConsoleWorkspace[] = [];

/** while `hold`, rows stay where they were last shown under the same filters */
function useArrangement(
  list: readonly ConsoleWorkspace[],
  filters: WorkspaceFilters,
  hold: boolean,
): WorkspaceArrangement {
  const last = useRef<
    { filters: WorkspaceFilters; arrangement: WorkspaceArrangement } | null
  >(null);
  const fresh = useMemo(
    () => arrangeWorkspaces(filterWorkspaces(list, filters)),
    [list, filters],
  );
  const arrangement = hold && last.current?.filters === filters
    ? holdArrangement(last.current.arrangement, fresh, list)
    : fresh;
  // an unread list has no order to hold
  last.current = list.length === 0 ? null : { filters, arrangement };
  return arrangement;
}

/** The Workspaces view with its filters in the URL; leaving the view drops them. */
export function WorkspacesPage(
  props: Omit<
    WorkspacesViewProps,
    "filters" | "onFilters" | "arrangement" | "onHover"
  >,
) {
  const [query, setQuery] = useQueryState(QUERY_PARAM, "", asString);
  const [state, setState] = useQueryState(STATE_PARAM, "all", stateFilterOf);
  const filters = useMemo(() => ({ query, state }), [query, state]);
  const onFilters = useCallback((next: WorkspaceFilters) => {
    setQuery(next.query);
    setState(next.state);
  }, [setQuery, setState]);

  const [hovered, setHovered] = useState(false);
  const list = props.list ?? NO_WORKSPACES;
  const listed = list.length > 0;
  // a panel that goes from under the pointer sends no leave
  useEffect(() => {
    if (!listed) setHovered(false);
  }, [listed]);
  const arrangement = useArrangement(
    list,
    filters,
    hovered || props.selected !== null,
  );
  return (
    <WorkspacesView
      {...props}
      filters={filters}
      onFilters={onFilters}
      arrangement={arrangement}
      onHover={setHovered}
    />
  );
}
