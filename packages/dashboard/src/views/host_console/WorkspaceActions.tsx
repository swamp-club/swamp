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
import { type RefObject, useEffect, useRef } from "react";
import type { ConsoleWorkspace } from "../../client/host_console_workspaces.ts";
import { workspaceViewHref } from "../../client/console_route.ts";
import {
  type ActionButton,
  actionConfirmation,
  type ActionEvent,
  type ActionStep,
  inspectorActions,
  workspaceActions,
} from "../../client/workspace_actions.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { ConfirmActionDialog } from "./ConfirmActionDialog.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { MoreMenu } from "./MoreMenu.tsx";

/** a sent action disables its button or takes it away, so focus goes to the heading; Cancel gives it back */
function useActionFocus(
  step: ActionStep,
  heading: RefObject<HTMLElement | null>,
): RefObject<HTMLElement | null> {
  const opener = useRef<HTMLElement>(null);
  const last = useRef(step.kind);
  useEffect(() => {
    const was = last.current;
    last.current = step.kind;
    if (was === step.kind) return;
    if (step.kind === "sending") heading.current?.focus();
    else if (was === "confirming" && step.kind === "idle") {
      (opener.current ?? heading.current)?.focus();
    }
  }, [step.kind, heading]);
  return opener;
}

/** Keyed by the workspace's name, since each workspace has its own step. */
export function WorkspaceActions(
  { workspace, step, onEvent, copy, heading }: {
    workspace: ConsoleWorkspace;
    step: ActionStep;
    onEvent: (event: ActionEvent) => void;
    copy: CopyFn;
    /** takes the focus once an action is sent */
    heading: RefObject<HTMLElement | null>;
  },
) {
  const set = workspaceActions(workspace);
  const { primary, secondary, remove } = inspectorActions(set);
  const opener = useActionFocus(step, heading);
  const more = useRef<HTMLButtonElement>(null);
  const busy = step.kind === "sending";
  const confirming = step.kind === "confirming"
    ? actionConfirmation(step.action, workspace)
    : null;
  const actionButton = (
    button: ActionButton,
    className: string,
    onAsk: (target: HTMLButtonElement) => void,
  ) => (
    <button
      key={button.action}
      type="button"
      className={className}
      disabled={!button.enabled || busy}
      title={button.why ?? undefined}
      onClick={(e) => {
        onAsk(e.currentTarget);
        onEvent({
          type: "ask",
          action: button.action,
          confirmation: actionConfirmation(button.action, workspace),
        });
      }}
    >
      {busy && step.action === button.action
        ? `${button.label}…`
        : button.label}
    </button>
  );
  const fromRow = (target: HTMLButtonElement) => {
    opener.current = target;
  };
  return (
    <div className="host-console-actions">
      <div
        className="host-console-action-row"
        role="group"
        aria-label="Actions"
      >
        {primary === "open"
          ? (
            <a
              className="btn-sm host-console-primary"
              href={workspaceViewHref(workspace.name, "")}
            >
              Open
            </a>
          )
          : primary !== null &&
            actionButton(primary, "btn-sm host-console-primary", fromRow)}
        {secondary.map((button) => actionButton(button, "btn-sm", fromRow))}
        {(workspace.address !== null || remove !== null ||
          set.removeCommand !== null) && (
          <MoreMenu toggleRef={more}>
            {(close) => (
              <>
                {workspace.address !== null && (
                  <>
                    <CopyButton
                      text={workspace.address}
                      label="Copy address"
                      copy={copy}
                    />
                    <CopyButton
                      text={`--server ${workspace.address}`}
                      label="Copy CLI flag"
                      copy={copy}
                    />
                  </>
                )}
                {remove !== null &&
                  actionButton(remove, "btn-sm btn-reject", () => {
                    opener.current = more.current;
                    close();
                  })}
                {set.removeCommand !== null && (
                  <p>
                    This is a repo the host's user registered, so no request
                    deletes it. To stop serving it, run{" "}
                    <span className="mono">{set.removeCommand}</span>{" "}
                    on the host; its folder is kept.
                  </p>
                )}
              </>
            )}
          </MoreMenu>
        )}
      </div>
      {step.kind === "refused" && (
        <div className="notice notice-danger" role="alert">
          {step.message}
        </div>
      )}
      {step.kind === "confirming" && confirming !== null && (
        <ConfirmActionDialog
          name={workspace.name}
          confirmation={confirming}
          typed={step.typed}
          onType={(text) => onEvent({ type: "type", text })}
          onKeep={() => onEvent({ type: "keep" })}
          onConfirm={() => onEvent({ type: "confirm" })}
        />
      )}
    </div>
  );
}
