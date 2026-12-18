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
import type { LogTail } from "../../client/host_console_log.ts";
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
import { WorkspaceDetails } from "./WorkspaceDetails.tsx";
import { WorkspaceTable } from "./WorkspaceTable.tsx";

export function WorkspacesView(
  {
    list,
    unreadable,
    selected,
    selectedCreator,
    authMode,
    onSelect,
    copy,
    actionStep,
    onAction,
    onNewWorkspace,
    log,
    onLogRetry,
  }: {
    /** the last list read: undefined while unread; null when none could be read */
    list: readonly ConsoleWorkspace[] | null | undefined;
    /** the newest read failed, so list is an older one */
    unreadable: boolean;
    selected: string | null;
    selectedCreator: string | null;
    authMode: string | null;
    onSelect: (name: string | null) => void;
    copy: CopyFn;
    actionStep: ActionStep;
    onAction: (event: ActionEvent) => void;
    onNewWorkspace: () => void;
    /** the selected workspace's log */
    log: LogTail;
    onLogRetry: () => void;
  },
) {
  const selectedWorkspace = selected === null || !list
    ? null
    : list.find((w) => w.name === selected) ?? null;
  return (
    <>
      <div className="page-header">
        <h1>Workspaces</h1>
        <button type="button" className="btn-sm" onClick={onNewWorkspace}>
          New workspace
        </button>
      </div>
      {authMode === "none" && <AuthNoneBanner />}
      {unreadable && list && <ListStale />}
      {list === undefined
        ? <div className="loading">Loading workspaces…</div>
        : list === null
        ? <ListUnreadable />
        : list.length === 0 && selected === null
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
                  Workspaces <span className="panel-count">{list.length}</span>
                </div>
              </div>
              <WorkspaceTable
                workspaces={list}
                selected={selected}
                onSelect={onSelect}
              />
              <HeldByLegend />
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
