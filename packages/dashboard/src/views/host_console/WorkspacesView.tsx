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
import { useEffect, useRef } from "react";
import {
  type ConsoleWorkspace,
  type ConsoleWorkspaceDetail,
  isFiltering,
  lastRetryMs,
  noMatchText,
  pendingChange,
  stateCounts,
  type StateFilter,
  type WorkspaceArrangement,
  type WorkspaceFilters,
} from "../../client/host_console_workspaces.ts";
import type { LogTail } from "../../client/host_console_log.ts";
import type { HostRead } from "../../client/host_strip_read.ts";
import {
  type ActionEvent,
  type ActionSteps,
  IDLE,
} from "../../client/workspace_actions.ts";
import { rowsNear } from "../../client/workspace_arrangement.ts";
import { useNowUntil } from "../../hooks/useNowUntil.ts";
import { useRowInView } from "../../hooks/useRowInView.ts";
import type { CopyFn } from "../AuditStates.tsx";
import {
  AuthNoneBanner,
  EmptyWorkspaces,
  ListStale,
  ListUnreadable,
} from "./ConsoleNotices.tsx";
import { HostStrip } from "./HostStrip.tsx";
import { WorkspaceDetails } from "./WorkspaceDetails.tsx";
import { WorkspaceTable } from "./WorkspaceTable.tsx";

function chipTone(state: StateFilter): string {
  switch (state) {
    case "failed":
    case "refused":
      return " is-failed";
    case "needs_approval":
    case "backoff":
      return " is-warning";
    default:
      return "";
  }
}

function StateChips(
  { list, filters, onFilters }: {
    list: readonly ConsoleWorkspace[];
    filters: WorkspaceFilters;
    onFilters: (filters: WorkspaceFilters) => void;
  },
) {
  const chip = (state: StateFilter, label: string, count: number) => (
    <button
      type="button"
      key={state}
      className={`host-console-chip${chipTone(state)}`}
      aria-pressed={filters.state === state}
      onClick={() =>
        onFilters({
          ...filters,
          state: filters.state === state ? "all" : state,
        })}
    >
      {label} <span className="host-console-chip-count">{count}</span>
    </button>
  );
  return (
    <div
      className="host-console-chips"
      role="group"
      aria-label="Filter workspaces by state"
    >
      {chip("all", "All", list.length)}
      {stateCounts(list, filters.state).map((c) =>
        chip(c.state, c.label, c.count)
      )}
    </div>
  );
}

export interface WorkspacesViewProps {
  /** the last list read: undefined while unread; null when none could be read */
  list: readonly ConsoleWorkspace[] | null | undefined;
  /** the newest read failed, so list is an older one */
  unreadable: boolean;
  selected: string | null;
  /** what workspace.get says of it; null until it answers, or when the caller may not read it */
  selectedDetail: ConsoleWorkspaceDetail | null;
  authMode: string | null;
  /** the strip's last read of host.get */
  host: HostRead;
  onSelect: (name: string | null) => void;
  copy: CopyFn;
  actionSteps: ActionSteps;
  onAction: (name: string, event: ActionEvent) => void;
  onNewWorkspace: () => void;
  /** the selected workspace's log */
  log: LogTail;
  onLogRetry: () => void;
  filters: WorkspaceFilters;
  onFilters: (filters: WorkspaceFilters) => void;
  /** the rows the filters leave, in the order to show them */
  arrangement: WorkspaceArrangement;
  /** a mouse came over the table's panel, or left it */
  onHover: (hovered: boolean) => void;
}

/** the element that had the focus is gone from the page */
function focusIsLost(): boolean {
  return document.activeElement === null ||
    document.activeElement === document.body;
}

/** focus follows a change of selection, so neither a page load nor a reconnect moves it */
function useSelectionFocus(
  selected: string | null,
  arrangement: WorkspaceArrangement,
  list: readonly ConsoleWorkspace[] | null | undefined,
) {
  const heading = useRef<HTMLHeadingElement>(null);
  const links = useRef(new Map<string, HTMLAnchorElement>());
  const filter = useRef<HTMLInputElement>(null);
  const create = useRef<HTMLButtonElement>(null);
  const last = useRef(selected);
  const lastRows = useRef(arrangement);
  useEffect(() => {
    const was = last.current;
    const rows = lastRows.current;
    last.current = selected;
    lastRows.current = arrangement;
    if (was === selected) return;
    if (selected !== null) {
      heading.current?.focus({ preventScroll: true });
    } else if (was !== null) {
      const row = links.current.get(was);
      // a row only filtered out is still on the host
      const listed = !!list?.some((w) => w.name === was);
      const near = listed ? [] : rowsNear(rows, was);
      // useRowInView has placed the list
      if (row !== undefined) row.focus({ preventScroll: true });
      // the row went as the inspector closed, so its delete closed it and not the reader
      else if (near.length > 0 && !focusIsLost()) return;
      else {
        const next = near.map((name) => links.current.get(name))
          .find((link) => link !== undefined);
        (next ?? filter.current ?? create.current)?.focus();
      }
    }
  }, [selected, arrangement, list]);
  return { heading, links, filter, create };
}

export function WorkspacesView(
  {
    list,
    unreadable,
    selected,
    selectedDetail,
    authMode,
    host,
    onSelect,
    copy,
    actionSteps,
    onAction,
    onNewWorkspace,
    log,
    onLogRetry,
    filters,
    onFilters,
    arrangement,
    onHover,
  }: WorkspacesViewProps,
) {
  const focus = useSelectionFocus(selected, arrangement, list);
  const selectedWorkspace = selected === null || !list
    ? null
    : list.find((w) => w.name === selected) ?? null;
  const listRef = useRowInView(
    selected,
    selectedWorkspace !== null,
  );
  const showsTable = !!list && (list.length > 0 || selected !== null);
  const filtering = isFiltering(filters);
  const shown = [...arrangement.attention, ...arrangement.rest];
  // a selected workspace the filter hides still counts in its details
  const counted = selectedWorkspace === null
    ? shown
    : [...shown, selectedWorkspace];
  const now = useNowUntil(
    counted.some((w) => pendingChange(w) !== null) ? Infinity : Math.max(
      lastRetryMs(counted) ?? 0,
      selectedDetail?.approval?.expiresAtMs ?? 0,
    ),
  );
  const inspecting = showsTable && selected !== null;
  return (
    <div className={`host-console-layout${inspecting ? " has-details" : ""}`}>
      <div className="host-console-page">
        <HostStrip read={host} authMode={authMode} />
        <div className="page-header">
          <div className="host-console-heading">
            <h1>Workspaces</h1>
            {!!list && list.length > 0 && (
              <StateChips list={list} filters={filters} onFilters={onFilters} />
            )}
          </div>
          <div className="header-right">
            {showsTable && (
              <input
                ref={focus.filter}
                type="search"
                className="host-console-filter"
                placeholder="Filter by name"
                aria-label="Filter workspaces by name"
                value={filters.query}
                onChange={(e) =>
                  onFilters({ ...filters, query: e.target.value })}
              />
            )}
            <button
              ref={focus.create}
              type="button"
              className="btn-sm host-console-primary"
              onClick={onNewWorkspace}
            >
              <svg
                aria-hidden="true"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              New workspace
            </button>
          </div>
        </div>
        {authMode === "none" && <AuthNoneBanner />}
        {unreadable && list && <ListStale />}
        {list === undefined
          ? <div className="loading">Loading workspaces…</div>
          : list === null
          ? <ListUnreadable />
          : !showsTable
          ? <EmptyWorkspaces copy={copy} />
          : (
            <div
              ref={listRef}
              className="panel host-console-list"
              // a touch enters and never leaves
              onPointerEnter={(e) => onHover(e.pointerType === "mouse")}
              onPointerLeave={() => onHover(false)}
            >
              <div className="panel-header">
                <div className="panel-title">
                  Workspaces{" "}
                  <span className="panel-count">
                    {filtering
                      ? `${shown.length} of ${list.length}`
                      : list.length}
                  </span>
                </div>
              </div>
              {filtering && shown.length === 0
                ? (
                  <p className="host-console-no-match">
                    {noMatchText(filters)}
                  </p>
                )
                : (
                  <WorkspaceTable
                    arrangement={arrangement}
                    filters={filters}
                    selected={selected}
                    onSelect={onSelect}
                    links={focus.links}
                    actionSteps={actionSteps}
                    onAction={onAction}
                    rootAuthMode={authMode}
                    now={now}
                  />
                )}
            </div>
          )}
      </div>
      {inspecting && (
        <WorkspaceDetails
          name={selected}
          workspace={selectedWorkspace}
          detail={selectedDetail}
          heading={focus.heading}
          onClose={() => onSelect(null)}
          copy={copy}
          actionStep={actionSteps[selected] ?? IDLE}
          onAction={(event) => onAction(selected, event)}
          log={log}
          onLogRetry={onLogRetry}
          authMode={authMode}
          now={now}
        />
      )}
    </div>
  );
}
