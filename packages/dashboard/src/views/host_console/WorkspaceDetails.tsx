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
import type { ReactNode, RefObject } from "react";
import {
  type ConsoleWorkspace,
  heldByShown,
  pendingChange,
  retryText,
  shownReason,
  wantedDiffers,
  wantedLabel,
  whoseLabel,
} from "../../client/host_console_workspaces.ts";
import type { LogTail } from "../../client/host_console_log.ts";
import type {
  ActionEvent,
  ActionStep,
} from "../../client/workspace_actions.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/format.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { WorkspaceActions } from "./WorkspaceActions.tsx";
import { WorkspaceLog } from "./WorkspaceLog.tsx";
import { WorkspaceStatus } from "./WorkspaceTable.tsx";

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt>{term}</dt> <dd>{children}</dd>
    </div>
  );
}

function Facts(
  { workspace, creator }: {
    workspace: ConsoleWorkspace;
    creator: string | null;
  },
) {
  return (
    <dl className="host-console-facts">
      {pendingChange(workspace) === null && wantedDiffers(workspace) && (
        <Fact term="Should be">{wantedLabel(workspace.wanted)}</Fact>
      )}
      <Fact term="Restarts">
        {workspace.restarts === null ? "—" : workspace.restarts}
      </Fact>
      <Fact term="Last change">
        {workspace.changedAt === null ? "Not recorded" : (
          <time
            dateTime={workspace.changedAt}
            title={formatAbsoluteTime(workspace.changedAt)}
          >
            {formatRelativeTime(workspace.changedAt)}
          </time>
        )}
      </Fact>
      <Fact term="Held by">{heldByShown(workspace)}</Fact>
      <Fact term="Whose">{whoseLabel(workspace.whose)}</Fact>
      {workspace.whose === "host" && creator !== null && (
        <Fact term="Created by">
          <span className="mono">{creator}</span>
        </Fact>
      )}
      {workspace.address !== null && (
        <Fact term="Address">
          <span className="mono">{workspace.address}</span>
        </Fact>
      )}
    </dl>
  );
}

/** creator is null until workspace.get answers, or when the caller may not read it */
export function WorkspaceDetails(
  {
    name,
    workspace,
    creator,
    heading,
    onClose,
    copy,
    actionStep,
    onAction,
    log,
    onLogRetry,
    authMode,
    now,
  }: {
    name: string;
    /** null once the list no longer has the selected name */
    workspace: ConsoleWorkspace | null;
    creator: string | null;
    heading: RefObject<HTMLHeadingElement | null>;
    onClose: () => void;
    copy: CopyFn;
    actionStep: ActionStep;
    onAction: (event: ActionEvent) => void;
    log: LogTail;
    onLogRetry: () => void;
    /** the root's auth mode; null until known */
    authMode: string | null;
    /** epoch ms the next try and a pending change are counted from */
    now: number;
  },
) {
  const reason = workspace === null ? null : shownReason(workspace);
  const retry = workspace === null || pendingChange(workspace) !== null
    ? null
    : retryText(workspace.state, workspace.retryAt, now);
  return (
    <section
      className="panel host-console-inspector"
      aria-label={`Workspace ${name}`}
    >
      <header className="host-console-inspector-head">
        <div className="host-console-inspector-title">
          <h2 ref={heading} tabIndex={-1} className="mono">{name}</h2>
          {workspace !== null && (
            <WorkspaceStatus workspace={workspace} now={now} />
          )}
          <button
            type="button"
            className="panel-action host-console-inspector-close"
            onClick={onClose}
          >
            <span className="host-console-wide">Close</span>
            <span className="host-console-narrow">← Back to workspaces</span>
          </button>
        </div>
        {workspace !== null && (
          <>
            {(reason !== null || retry !== null) && (
              <p className="host-console-inspector-reason">
                {reason} {retry}
              </p>
            )}
            <WorkspaceActions
              key={name}
              workspace={workspace}
              step={actionStep}
              onEvent={onAction}
              copy={copy}
              heading={heading}
              now={now}
            />
          </>
        )}
      </header>
      {workspace === null
        ? (
          <p className="host-console-gone">
            This workspace is no longer on the host.
          </p>
        )
        : (
          <>
            <Facts workspace={workspace} creator={creator} />
            <WorkspaceLog
              key={name}
              name={name}
              tail={log}
              onRetry={onLogRetry}
              authMode={authMode}
              copy={copy}
            />
          </>
        )}
    </section>
  );
}
