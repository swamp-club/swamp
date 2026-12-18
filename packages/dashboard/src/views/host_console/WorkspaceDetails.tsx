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
import { type ReactNode, useEffect, useState } from "react";
import {
  type ConsoleWorkspace,
  heldByLabel,
  retryText,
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
import { WorkspaceState } from "./WorkspaceTable.tsx";

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </>
  );
}

function RetryCountdown({ workspace }: { workspace: ConsoleWorkspace }) {
  const [now, setNow] = useState(() => Date.now());
  const { state, retryAt } = workspace;
  const counting = state === "backoff" && retryAt !== null &&
    Date.parse(retryAt) > now;
  useEffect(() => {
    if (!counting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting, retryAt]);
  const shown = retryText(state, retryAt, now);
  return shown === null
    ? null
    : <span className="host-console-reason">{shown}</span>;
}

/** creator is null until workspace.get answers, or when the caller may not read it */
export function WorkspaceDetails(
  {
    name,
    workspace,
    creator,
    onClose,
    copy,
    actionStep,
    onAction,
    log,
    onLogRetry,
    authMode,
  }: {
    name: string;
    /** null once the list no longer has the selected name */
    workspace: ConsoleWorkspace | null;
    creator: string | null;
    onClose: () => void;
    copy: CopyFn;
    actionStep: ActionStep;
    onAction: (event: ActionEvent) => void;
    log: LogTail;
    onLogRetry: () => void;
    /** the root's auth mode; null until known */
    authMode: string | null;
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
                <WorkspaceState workspace={workspace}>
                  <RetryCountdown workspace={workspace} />
                </WorkspaceState>
              </Row>
              <Row term="Should be">{wantedLabel(workspace.wanted)}</Row>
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
              {workspace.address !== null && (
                <Row term="Address">
                  <span className="mono">{workspace.address}</span>
                </Row>
              )}
              {workspace.whose === "host" && creator !== null && (
                <Row term="Created by">
                  <span className="mono">{creator}</span>
                </Row>
              )}
            </dl>
            <WorkspaceActions
              workspace={workspace}
              step={actionStep}
              onEvent={onAction}
              copy={copy}
            />
            <WorkspaceLog
              name={name}
              tail={log}
              onRetry={onLogRetry}
              authMode={authMode}
            />
          </>
        )}
    </section>
  );
}
