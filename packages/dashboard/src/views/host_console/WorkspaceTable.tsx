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
  restartsTone,
  stateLabel,
  stoppedAt,
  whoseLabel,
  workspacePath,
} from "../../client/host_console_workspaces.ts";
import type { HostWorkspaceState } from "../../client/host_workspace_list.ts";
import { consolePath } from "../../client/console_route.ts";
import { isPlainLeftClick } from "../../routes.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/format.ts";

/** The pill's colour for a workspace state; the text is always the state. */
export function statePill(state: HostWorkspaceState): string {
  switch (state) {
    case "ready":
      return "healthy";
    case "starting":
    case "backoff":
      return "pending";
    case "failed":
      return "failed";
    case "stopped":
      return "suspended";
    case null:
      return "idle";
  }
}

export function WorkspaceState(
  { workspace, children }: {
    workspace: ConsoleWorkspace;
    children?: ReactNode;
  },
) {
  return (
    <span className="host-console-state">
      <StatusPill
        status={statePill(workspace.state)}
        label={stateLabel(workspace.state)}
      />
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

export function WorkspaceTable(
  { workspaces, selected, onSelect }: {
    workspaces: readonly ConsoleWorkspace[];
    selected: string | null;
    onSelect: (name: string) => void;
  },
) {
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
        <tbody>
          {workspaces.map((workspace) => (
            <tr
              key={workspace.name}
              className={workspace.name === selected ? "is-selected" : ""}
              aria-selected={workspace.name === selected}
            >
              <td>
                <div className="host-console-cell">
                  <a
                    className="host-console-name mono"
                    href={consolePath(workspace.name)}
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
                <WorkspaceState workspace={workspace} />
              </td>
              <td>
                <HeldBy workspace={workspace} />
              </td>
              <td>{whoseLabel(workspace.whose)}</td>
              <td>
                <Restarts workspace={workspace} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
