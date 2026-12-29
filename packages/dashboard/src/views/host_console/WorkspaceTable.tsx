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
import { type ReactNode, type RefObject, useId, useState } from "react";
import { StatusPill } from "../../components/StatusPill.tsx";
import {
  authModeMark,
  type ConsoleWorkspace,
  heldByShown,
  isOverdue,
  nextTryText,
  pendingChange,
  pendingFor,
  pendingLabel,
  restartsTone,
  shownReason,
  shownState,
  stateLabel,
  stateSince,
  stoppedAt,
  type WorkspaceArrangement,
  type WorkspaceFilters,
} from "../../client/host_console_workspaces.ts";
import { consolePath, workspaceViewHref } from "../../client/console_route.ts";
import {
  actionConfirmation,
  type ActionEvent,
  type ActionStep,
  type ActionSteps,
  IDLE,
  rowAction,
} from "../../client/workspace_actions.ts";
import {
  opensDetails,
  ROW_ACTION_CELL,
} from "../../client/workspace_row_click.ts";
import { isPlainLeftClick } from "../../routes.ts";
import { formatAbsoluteTime, formatRelativeTime } from "../../lib/format.ts";
import { HeldByLegend } from "./ConsoleNotices.tsx";

/** The pill's colour for a workspace; the text is always its state. */
export function statePill(workspace: ConsoleWorkspace): string {
  if (pendingChange(workspace) !== null) return "pending";
  switch (shownState(workspace)) {
    case "ready":
      return "healthy";
    case "starting":
      return "pending";
    case "needs_approval":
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

/** the state's pill, and how long ago it failed, was refused or was suspended, or how long a change has been pending */
export function WorkspaceStatus(
  { workspace, now }: { workspace: ConsoleWorkspace; now: number },
) {
  const pending = pendingChange(workspace);
  if (pending !== null) {
    const elapsed = pendingFor(workspace, now);
    return (
      <>
        <StatusPill
          status={statePill(workspace)}
          label={pendingLabel(pending)}
        />
        {elapsed !== null && (
          <span className="host-console-since">
            {isOverdue(workspace, now)
              ? `still not ${
                pending === "suspending" ? "stopped" : "removed"
              } after ${elapsed}`
              : elapsed}
          </span>
        )}
      </>
    );
  }
  const since = stateSince(workspace);
  return (
    <>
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
    </>
  );
}

function WorkspaceState(
  { workspace, now, children }: {
    workspace: ConsoleWorkspace;
    now: number;
    children?: ReactNode;
  },
) {
  const reason = shownReason(workspace);
  return (
    <span className="host-console-state">
      <WorkspaceStatus workspace={workspace} now={now} />
      {reason !== null && (
        <span className="host-console-reason" title={reason}>
          {reason}
        </span>
      )}
      {children}
    </span>
  );
}

function HeldBy({ workspace }: { workspace: ConsoleWorkspace }) {
  const at = stoppedAt(workspace);
  return (
    <div className="host-console-cell">
      <span>{heldByShown(workspace)}</span>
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

/** the count while it says something about the state now; the inspector always has it */
function Restarts({ workspace }: { workspace: ConsoleWorkspace }) {
  const tone = restartsTone(workspace);
  const { restarts } = workspace;
  if (tone === null || restarts === null || restarts === 0) return null;
  return (
    <span className={`host-console-restarts is-${tone}`}>
      {restarts === 1 ? "1 restart" : `${restarts} restarts`}
    </span>
  );
}

function RowAction(
  { workspace, step, onAction }: {
    workspace: ConsoleWorkspace;
    step: ActionStep;
    onAction: (name: string, event: ActionEvent) => void;
  },
) {
  const { name } = workspace;
  const action = rowAction(workspace);
  if (action === null) return null;
  if (action.kind === "open") {
    return (
      <a
        className="btn-sm"
        href={workspaceViewHref(name, "")}
        aria-label={`Open ${name}`}
      >
        Open
      </a>
    );
  }
  const { button } = action;
  const busy = step.kind === "sending";
  return (
    <button
      type="button"
      className="btn-sm"
      aria-label={`${button.label} ${name}`}
      disabled={!button.enabled || busy}
      title={button.why ?? undefined}
      onClick={() =>
        onAction(name, {
          type: "ask",
          action: button.action,
          confirmation: actionConfirmation(button.action, workspace),
        })}
    >
      {busy && step.action === button.action
        ? `${button.label}…`
        : button.label}
    </button>
  );
}

function AuthMark(
  { workspace, rootAuthMode }: {
    workspace: ConsoleWorkspace;
    rootAuthMode: string | null;
  },
) {
  const mark = authModeMark(workspace, rootAuthMode);
  if (mark === null) return null;
  return (
    <span className={`host-console-auth is-${mark.tone}`} title={mark.title}>
      {mark.label}
    </span>
  );
}

/** a Resume the host refused, until it no longer applies */
function refusalOf(
  workspace: ConsoleWorkspace,
  step: ActionStep,
): string | null {
  return step.kind === "refused" && step.action === "resume" &&
      rowAction(workspace)?.kind === "resume"
    ? step.message
    : null;
}

// display: flex on a narrow list's rows drops the table's own roles, so each is named
function GroupHeading({ label, count }: { label: string; count: number }) {
  return (
    <tr className="host-console-group" role="row">
      <th colSpan={4} scope="rowgroup" role="rowheader">
        {label} <span className="panel-count">{count}</span>
      </th>
    </tr>
  );
}

function HeldByHeader(
  { open, controls, onToggle }: {
    open: boolean;
    controls: string;
    onToggle: () => void;
  },
) {
  return (
    <button
      type="button"
      className="host-console-held-by-toggle"
      aria-expanded={open}
      aria-controls={controls}
      title="What each Held by value means"
      onClick={onToggle}
    >
      <span>Held by</span>
      <span className="host-console-held-by-mark" aria-hidden="true">?</span>
    </button>
  );
}

export function WorkspaceTable(
  {
    arrangement,
    filters,
    selected,
    onSelect,
    links,
    actionSteps,
    onAction,
    rootAuthMode,
    now,
  }: {
    arrangement: WorkspaceArrangement;
    /** kept in each row's link */
    filters: WorkspaceFilters;
    selected: string | null;
    onSelect: (name: string) => void;
    /** each listed workspace's link, by name */
    links: RefObject<Map<string, HTMLAnchorElement>>;
    actionSteps: ActionSteps;
    onAction: (name: string, event: ActionEvent) => void;
    /** null until known, when no row is marked */
    rootAuthMode: string | null;
    /** epoch ms the next try and a pending change are counted from */
    now: number;
  },
) {
  const [explains, setExplains] = useState(false);
  const legendId = useId();
  const { attention, rest } = arrangement;
  const row = (workspace: ConsoleWorkspace) => {
    const { name } = workspace;
    const nextTry = nextTryText(workspace, now);
    const step = actionSteps[name] ?? IDLE;
    // the inspector shows the selected workspace's own refusal
    const refusal = name === selected ? null : refusalOf(workspace, step);
    return (
      <tr
        key={name}
        role="row"
        data-workspace={name}
        className={name === selected ? "is-selected" : ""}
        aria-selected={name === selected}
        onClick={(e) => {
          const text = globalThis.getSelection?.()?.toString() ?? "";
          if (opensDetails(e, e.target as Element, text)) onSelect(name);
        }}
      >
        <td role="cell" className="host-console-name-cell">
          <a
            ref={(link) => {
              if (link === null) return;
              links.current.set(name, link);
              return () => {
                links.current.delete(name);
              };
            }}
            className="host-console-name mono"
            href={consolePath(name, filters)}
            onClick={(e) => {
              if (!isPlainLeftClick(e)) return;
              e.preventDefault();
              onSelect(name);
            }}
          >
            {name}
          </a>
          <AuthMark workspace={workspace} rootAuthMode={rootAuthMode} />
        </td>
        <td role="cell" className="host-console-state-cell">
          <WorkspaceState workspace={workspace} now={now}>
            {nextTry !== null && (
              <span className="host-console-since">{nextTry}</span>
            )}
            <Restarts workspace={workspace} />
          </WorkspaceState>
          {refusal !== null && (
            <div className="host-console-row-refusal" role="alert">
              {refusal}
            </div>
          )}
        </td>
        <td role="cell" className="host-console-held-by-cell">
          <HeldBy workspace={workspace} />
        </td>
        <td role="cell" className={ROW_ACTION_CELL}>
          <RowAction workspace={workspace} step={step} onAction={onAction} />
        </td>
      </tr>
    );
  };
  return (
    <>
      <div id={legendId} className="host-console-legend" hidden={!explains}>
        <HeldByLegend />
      </div>
      <div className="table-wrap">
        <table
          className="data-table host-console-table host-console-workspaces"
          role="table"
        >
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader">Name</th>
              <th role="columnheader">State</th>
              <th role="columnheader" className="host-console-held-by-cell">
                <HeldByHeader
                  open={explains}
                  controls={legendId}
                  onToggle={() => setExplains(!explains)}
                />
              </th>
              <th role="columnheader" className={ROW_ACTION_CELL}>
                <span className="visually-hidden">Action</span>
              </th>
            </tr>
          </thead>
          {attention.length > 0 && (
            <tbody role="rowgroup">
              <GroupHeading label="Needs attention" count={attention.length} />
              {attention.map(row)}
            </tbody>
          )}
          {rest.length > 0 && (
            <tbody role="rowgroup">
              {attention.length > 0 && (
                <GroupHeading label="Everything else" count={rest.length} />
              )}
              {rest.map(row)}
            </tbody>
          )}
        </table>
      </div>
    </>
  );
}
