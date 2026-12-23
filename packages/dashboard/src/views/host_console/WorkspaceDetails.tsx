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
import type { RefObject } from "react";
import {
  type ConsoleRepo,
  type ConsoleWorkspace,
  type ConsoleWorkspaceDetail,
  creatorLabel,
  currentDetail,
  exitText,
  heldByShown,
  inspectorReason,
  pendingChange,
  retryText,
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
import { ApprovalPanel } from "./ApprovalPanel.tsx";
import { Fact } from "./Fact.tsx";
import { WorkspaceActions } from "./WorkspaceActions.tsx";
import { WorkspaceLog } from "./WorkspaceLog.tsx";
import { WorkspaceStatus } from "./WorkspaceTable.tsx";

function When({ at }: { at: string }) {
  return (
    <time dateTime={at} title={formatAbsoluteTime(at)}>
      {formatRelativeTime(at)}
    </time>
  );
}

/** the facts that explain the state */
function StateFacts(
  { workspace, detail }: {
    workspace: ConsoleWorkspace;
    detail: ConsoleWorkspaceDetail | null;
  },
) {
  const lastExit = currentDetail(workspace, detail)?.lastExit ?? null;
  return (
    <dl className="host-console-facts">
      {pendingChange(workspace) === null && wantedDiffers(workspace) && (
        <Fact term="Should be">{wantedLabel(workspace.wanted)}</Fact>
      )}
      <Fact term="Restarts">
        {workspace.restarts === null ? "—" : workspace.restarts}
      </Fact>
      {lastExit !== null && (
        <Fact term="Last exit">
          {exitText(lastExit)}, <When at={lastExit.at} />
        </Fact>
      )}
      <Fact term="Last change">
        {workspace.changedAt === null
          ? "Not recorded"
          : <When at={workspace.changedAt} />}
      </Fact>
      <Fact term="Held by">{heldByShown(workspace)}</Fact>
    </dl>
  );
}

/** the rest, closed at first so the log keeps its height */
function MoreDetails(
  { workspace, detail }: {
    workspace: ConsoleWorkspace;
    detail: ConsoleWorkspaceDetail | null;
  },
) {
  const { authMode, state } = workspace;
  const upSince = state === "ready"
    ? currentDetail(workspace, detail)?.upSince ?? null
    : null;
  const creator = workspace.whose === "host" ? detail?.creator ?? null : null;
  const registeredAt = detail?.registeredAt ?? null;
  const folder = detail?.folder ?? null;
  const repo = detail?.repo ?? null;
  return (
    <details className="host-console-more-details">
      <summary>More details</summary>
      <dl className="host-console-facts">
        {upSince !== null && (
          <Fact term="Up since">{formatAbsoluteTime(upSince)}</Fact>
        )}
        {authMode !== null && (
          <Fact term="Auth mode">
            {authMode}
            {state !== "ready" && " when it last ran"}
          </Fact>
        )}
        <Fact term="Whose">{whoseLabel(workspace.whose)}</Fact>
        {creator !== null && (
          <Fact term="Created by">
            <span className="mono">
              {creatorLabel(creator, detail?.creatorName)}
            </span>
          </Fact>
        )}
        {registeredAt !== null && (
          <Fact term="Registered">
            <When at={registeredAt} />
          </Fact>
        )}
        {workspace.address !== null && (
          <Fact term="Address" wide>
            <span className="mono">{workspace.address}</span>
          </Fact>
        )}
        {folder !== null && (
          <Fact term="Folder" wide>
            <span className="mono">{folder}</span>
          </Fact>
        )}
      </dl>
      {repo !== null && <RepoFacts repo={repo} />}
    </details>
  );
}

/** the time is always said: a serve that is running may not have reported since it started */
function RepoFacts({ repo }: { repo: ConsoleRepo }) {
  const { extensions, extensionsTotal } = repo;
  const leftOut = extensionsTotal - extensions.length;
  return (
    <section className="host-console-repo" aria-label="Repo">
      <h3>
        Repo{" "}
        <span className="host-console-repo-when">
          reported <When at={repo.reportedAt} />
        </span>
      </h3>
      <dl className="host-console-facts">
        <Fact term="Datastore">
          {repo.datastoreKind} ({repo.datastoreFormat})
        </Fact>
        <Fact term="Deployment mode">{repo.deploymentMode}</Fact>
        <Fact term="Vaults">
          {repo.vaultKinds.length === 0 ? "None" : repo.vaultKinds.join(", ")}
        </Fact>
        {extensionsTotal === 0 && <Fact term="Extensions">None</Fact>}
      </dl>
      {extensionsTotal > 0 && (
        <details className="host-console-extensions">
          <summary>
            {extensionsTotal}{" "}
            {extensionsTotal === 1 ? "extension" : "extensions"}
          </summary>
          <ul>
            {extensions.map(({ name, version }, index) => (
              <li key={index} className="mono">{name} {version}</li>
            ))}
          </ul>
          {leftOut > 0 && <p>{leftOut} more not listed</p>}
        </details>
      )}
    </section>
  );
}

/** detail is null until workspace.get answers, or when the caller may not read it */
export function WorkspaceDetails(
  {
    name,
    workspace,
    detail,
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
    detail: ConsoleWorkspaceDetail | null;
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
  const reason = workspace === null ? null : inspectorReason(workspace, detail);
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
            <ApprovalPanel
              workspace={workspace}
              detail={detail}
              copy={copy}
              now={now}
            />
            <StateFacts workspace={workspace} detail={detail} />
            <MoreDetails
              key={`${name} details`}
              workspace={workspace}
              detail={detail}
            />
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
