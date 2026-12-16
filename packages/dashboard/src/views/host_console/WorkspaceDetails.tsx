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
import {
  type ConsoleWorkspace,
  creatorLabel,
  heldByLabel,
  wantedLabel,
  whoseLabel,
} from "../../client/host_console_workspaces.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/format.ts";
import { CopyableSnippet, type CopyFn } from "../AuditStates.tsx";
import { WorkspaceState } from "./WorkspaceTable.tsx";

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </>
  );
}

/**
 * The selected workspace. creator is shown only for one created here, and is
 * null until workspace.get answers or when the caller may not read it.
 */
export function WorkspaceDetails(
  { name, workspace, creator, onClose, copy }: {
    name: string;
    /** null once the list no longer has the selected name */
    workspace: ConsoleWorkspace | null;
    creator: string | null;
    onClose: () => void;
    copy: CopyFn;
  },
) {
  return (
    <section
      className="panel host-console-details"
      aria-label={`Workspace ${name}`}
    >
      <div className="panel-header">
        <div className="panel-title mono">{name}</div>
        <button
          type="button"
          className="panel-action"
          onClick={onClose}
          aria-label="Close details"
        >
          Close
        </button>
      </div>
      {workspace === null
        ? (
          <p className="host-console-gone">
            This workspace is no longer on the host.
          </p>
        )
        : (
          <>
            <dl className="host-console-facts">
              <Row term="State">
                <WorkspaceState workspace={workspace} />
              </Row>
              <Row term="Wanted">{wantedLabel(workspace.wanted)}</Row>
              <Row term="Restarts">
                {workspace.restarts === null ? "—" : workspace.restarts}
              </Row>
              <Row term="Last change">
                {workspace.changedAt === null ? "Not recorded" : (
                  <time
                    dateTime={workspace.changedAt}
                    title={formatAbsoluteTime(workspace.changedAt)}
                  >
                    {formatRelativeTime(workspace.changedAt)}
                  </time>
                )}
              </Row>
              <Row term="Held by">{heldByLabel(workspace.heldBy)}</Row>
              <Row term="Whose">{whoseLabel(workspace.whose)}</Row>
              {workspace.whose === "host" && creator !== null && (
                <Row term="Created by">
                  <span className="mono">{creatorLabel(creator)}</span>
                </Row>
              )}
            </dl>
            {workspace.address !== null && (
              <CopyableSnippet
                code={workspace.address}
                label="Address"
                copy={copy}
              />
            )}
          </>
        )}
    </section>
  );
}
