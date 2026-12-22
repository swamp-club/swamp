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
import {
  type ConsoleWorkspace,
  isFiltering,
  lastRetryMs,
  noMatchText,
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
  selectedCreator: string | null;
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

export function WorkspacesView(
  {
    list,
    unreadable,
    selected,
    selectedCreator,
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
  const selectedWorkspace = selected === null || !list
    ? null
    : list.find((w) => w.name === selected) ?? null;
  const { listRef, detailsRef } = useRowInView(
    selected,
    selectedWorkspace !== null,
  );
  const showsTable = !!list && (list.length > 0 || selected !== null);
  const filtering = isFiltering(filters);
  const shown = [...arrangement.attention, ...arrangement.rest];
  // a selected workspace the filter hides still counts down in its details
  const now = useNowUntil(
    lastRetryMs(
      selectedWorkspace === null ? shown : [...shown, selectedWorkspace],
    ),
  );
  return (
    <>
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
              type="search"
              className="host-console-filter"
              placeholder="Filter by name"
              aria-label="Filter workspaces by name"
              value={filters.query}
              onChange={(e) => onFilters({ ...filters, query: e.target.value })}
            />
          )}
          <button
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
            className={`host-console-layout${
              selected === null ? "" : " has-details"
            }`}
          >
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
                    actionSteps={actionSteps}
                    onAction={onAction}
                    now={now}
                  />
                )}
            </div>
            {selected !== null && (
              <WorkspaceDetails
                ref={detailsRef}
                name={selected}
                workspace={selectedWorkspace}
                creator={selectedCreator}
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
        )}
    </>
  );
}
