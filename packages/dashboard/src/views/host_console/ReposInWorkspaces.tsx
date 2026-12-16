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
import type { ConsoleWorkspace } from "../../client/host_console_workspaces.ts";
import { workspaceViewHref } from "../../client/console_route.ts";
import { EmptyState } from "../../components/EmptyState.tsx";
import { stateLabel } from "../../client/host_console_workspaces.ts";

/** A link to a repo view on the root: the view lives in each workspace instead. */
export function ReposInWorkspaces(
  { title, rest, workspaces }: {
    title: string;
    rest: string;
    /** null while unread or when the list could not be read */
    workspaces: readonly ConsoleWorkspace[] | null;
  },
) {
  return (
    <>
      <div className="page-header">
        <h1>{title}</h1>
      </div>
      <div className="panel host-console-repo-view">
        <EmptyState title={`${title} live in workspaces`}>
          This is the host's root, which serves no repo of its own. Open{" "}
          {title.toLowerCase()} in one of its workspaces.
        </EmptyState>
        {workspaces !== null && workspaces.length > 0 && (
          <ul className="host-console-picker">
            {workspaces.map((workspace) => (
              <li key={workspace.name}>
                <a
                  className="mono"
                  href={workspaceViewHref(workspace.name, rest)}
                >
                  {workspace.name}
                </a>
                {workspace.state !== "ready" && (
                  <span className="host-console-reason">
                    {stateLabel(workspace.state)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
