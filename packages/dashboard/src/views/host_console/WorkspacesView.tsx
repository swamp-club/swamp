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
import { useState } from "react";
import {
  type ConsoleWorkspace,
  filterWorkspaces,
  stateCounts,
} from "../../client/host_console_workspaces.ts";
import type { LogTail } from "../../client/host_console_log.ts";
import type { HostRead } from "../../client/host_strip_read.ts";
import type {
  ActionEvent,
  ActionStep,
} from "../../client/workspace_actions.ts";
import type { CopyFn } from "../AuditStates.tsx";
import {
  AuthNoneBanner,
  EmptyWorkspaces,
  HeldByLegend,
  ListStale,
  ListUnreadable,
} from "./ConsoleNotices.tsx";
import { HostStrip } from "./HostStrip.tsx";
import { WorkspaceDetails } from "./WorkspaceDetails.tsx";
import { WorkspaceTable } from "./WorkspaceTable.tsx";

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
    actionStep,
    onAction,
    onNewWorkspace,
    log,
    onLogRetry,
    initialFilter = "",
  }: {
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
    actionStep: ActionStep;
    onAction: (event: ActionEvent) => void;
    onNewWorkspace: () => void;
    /** the selected workspace's log */
    log: LogTail;
    onLogRetry: () => void;
    initialFilter?: string;
  },
) {
  const [filter, setFilter] = useState(initialFilter);
  const selectedWorkspace = selected === null || !list
    ? null
    : list.find((w) => w.name === selected) ?? null;
  const showsTable = !!list && (list.length > 0 || selected !== null);
  const filtering = filter.trim() !== "";
  const shown = list ? filterWorkspaces(list, filter) : [];
  const counts = showsTable && list ? stateCounts(list) : [];
  return (
    <>
      <HostStrip read={host} authMode={authMode} />
      <div className="page-header">
        <div className="host-console-heading">
          <h1>Workspaces</h1>
          {counts.length > 0 && (
            <p className="host-console-counts">
              {counts.map((c) => `${c.count} ${c.label}`).join(" · ")}
            </p>
          )}
        </div>
        <div className="header-right">
          {showsTable && (
            <input
              type="search"
              className="host-console-filter"
              placeholder="Filter by name"
              aria-label="Filter workspaces by name"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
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
            <div className="panel host-console-list">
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
                    No workspaces match {filter.trim()}.
                  </p>
                )
                : (
                  <>
                    <WorkspaceTable
                      workspaces={shown}
                      selected={selected}
                      onSelect={onSelect}
                    />
                    <HeldByLegend />
                  </>
                )}
            </div>
            {selected !== null && (
              <WorkspaceDetails
                name={selected}
                workspace={selectedWorkspace}
                creator={selectedCreator}
                onClose={() => onSelect(null)}
                copy={copy}
                actionStep={actionStep}
                onAction={onAction}
                log={log}
                onLogRetry={onLogRetry}
                authMode={authMode}
              />
            )}
          </div>
        )}
    </>
  );
}
