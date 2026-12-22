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
import type { ReactNode } from "react";
import { StatusPill } from "../../components/StatusPill.tsx";
import {
  type ConsoleWorkspace,
  heldByLabel,
  nextTryText,
  restartsTone,
  shownState,
  stateLabel,
  stateSince,
  stoppedAt,
  whoseLabel,
  type WorkspaceArrangement,
  type WorkspaceFilters,
  workspacePath,
} from "../../client/host_console_workspaces.ts";
import { consolePath } from "../../client/console_route.ts";
import { isPlainLeftClick } from "../../routes.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/format.ts";

/** The pill's colour for a workspace; the text is always its state. */
export function statePill(workspace: ConsoleWorkspace): string {
  switch (shownState(workspace)) {
    case "ready":
      return "healthy";
    case "starting":
      return "pending";
    case "backoff":
      return "degraded";
    case "failed":
    case "refused":
      return "failed";
    case "stopped":
      // a closed terminal may be an accident, any other stop was asked for
      return workspace.heldBy === "terminal_closed" ? "suspended" : "idle";
    case "not_running":
      return "idle";
  }
}

export function WorkspaceState(
  { workspace, children }: {
    workspace: ConsoleWorkspace;
    children?: ReactNode;
  },
) {
  const since = stateSince(workspace);
  return (
    <span className="host-console-state">
      <StatusPill
        status={statePill(workspace)}
        label={stateLabel(shownState(workspace))}
      />
      {since !== null && (
        <span className="host-console-since">
          {since.suspended && "suspended "}
          <time dateTime={since.at} title={formatAbsoluteTime(since.at)}>
            {formatRelativeTime(since.at)}
          </time>
        </span>
      )}
      {workspace.reason !== null && (
        <span className="host-console-reason">{workspace.reason}</span>
      )}
      {children}
    </span>
  );
}

function HeldBy({ workspace }: { workspace: ConsoleWorkspace }) {
  const at = stoppedAt(workspace);
  return (
    <div className="host-console-cell">
      <span>{heldByLabel(workspace.heldBy)}</span>
      {at !== null && (
        <span className="host-console-stopped">
          stopped{" "}
          <time dateTime={at} title={formatAbsoluteTime(at)}>
            {formatRelativeTime(at)}
          </time>
        </span>
      )}
    </div>
  );
}

function Restarts({ workspace }: { workspace: ConsoleWorkspace }) {
  const tone = restartsTone(workspace);
  return (
    <span
      className={tone === null
        ? "host-console-restarts"
        : `host-console-restarts is-${tone}`}
    >
      {workspace.restarts === null ? "—" : workspace.restarts}
    </span>
  );
}

function GroupHeading({ label, count }: { label: string; count: number }) {
  return (
    <tr className="host-console-group">
      <th colSpan={5} scope="rowgroup">
        {label} <span className="panel-count">{count}</span>
      </th>
    </tr>
  );
}

export function WorkspaceTable(
  { arrangement, filters, selected, onSelect, now }: {
    arrangement: WorkspaceArrangement;
    /** kept in each row's link */
    filters: WorkspaceFilters;
    selected: string | null;
    onSelect: (name: string) => void;
    /** epoch ms the next try is counted from */
    now: number;
  },
) {
  const { attention, rest } = arrangement;
  const row = (workspace: ConsoleWorkspace) => {
    const nextTry = nextTryText(workspace, now);
    return (
      <tr
        key={workspace.name}
        className={workspace.name === selected ? "is-selected" : ""}
        aria-selected={workspace.name === selected}
      >
        <td>
          <div className="host-console-cell">
            <a
              className="host-console-name mono"
              href={consolePath(workspace.name, filters)}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                onSelect(workspace.name);
              }}
            >
              {workspace.name}
            </a>
            <span className="host-console-path mono">
              {workspacePath(workspace.name)}
            </span>
          </div>
        </td>
        <td>
          <WorkspaceState workspace={workspace}>
            {nextTry !== null && (
              <span className="host-console-since">{nextTry}</span>
            )}
          </WorkspaceState>
        </td>
        <td>
          <HeldBy workspace={workspace} />
        </td>
        <td>{whoseLabel(workspace.whose)}</td>
        <td>
          <Restarts workspace={workspace} />
        </td>
      </tr>
    );
  };
  return (
    <div className="table-wrap">
      <table className="data-table host-console-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>State</th>
            <th>Held by</th>
            <th>Whose</th>
            <th>Restarts</th>
          </tr>
        </thead>
        {attention.length > 0 && (
          <tbody>
            <GroupHeading label="Needs attention" count={attention.length} />
            {attention.map(row)}
          </tbody>
        )}
        {rest.length > 0 && (
          <tbody>
            {attention.length > 0 && (
              <GroupHeading label="Everything else" count={rest.length} />
            )}
            {rest.map(row)}
          </tbody>
        )}
      </table>
    </div>
  );
}
