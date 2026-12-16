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
import { useState } from "react";
import type { ConsoleWorkspace } from "../../client/host_console_workspaces.ts";
import { workspaceViewHref } from "../../client/console_route.ts";
import {
  actionConfirmation,
  type ActionEvent,
  type ActionStep,
  workspaceActions,
} from "../../client/workspace_actions.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { ConfirmActionDialog } from "./ConfirmActionDialog.tsx";

function CopyButton(
  { text, label, copy }: { text: string; label: string; copy: CopyFn },
) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      className="btn-sm"
      onClick={() => {
        copy(text).then(
          (ok) => setCopied(ok ? "copied" : "failed"),
          () => setCopied("failed"),
        );
      }}
      onBlur={() => setCopied("idle")}
    >
      {copied === "copied"
        ? "Copied"
        : copied === "failed"
        ? "Copy failed"
        : label}
    </button>
  );
}

export function WorkspaceActions(
  { workspace, step, onEvent, copy }: {
    workspace: ConsoleWorkspace;
    step: ActionStep;
    onEvent: (event: ActionEvent) => void;
    copy: CopyFn;
  },
) {
  const set = workspaceActions(workspace);
  const busy = step.kind === "sending";
  const confirming = step.kind === "confirming"
    ? actionConfirmation(step.action, workspace)
    : null;
  return (
    <div className="host-console-actions">
      <div
        className="host-console-action-row"
        role="group"
        aria-label="Actions"
      >
        {set.open && (
          <a className="btn-sm" href={workspaceViewHref(workspace.name, "")}>
            Open
          </a>
        )}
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
        {set.buttons.map((button) => (
          <button
            key={button.action}
            type="button"
            className={button.action === "delete"
              ? "btn-sm btn-reject"
              : "btn-sm"}
            disabled={!button.enabled || busy}
            title={button.why ?? undefined}
            onClick={() =>
              onEvent({
                type: "ask",
                action: button.action,
                confirmation: actionConfirmation(button.action, workspace),
              })}
          >
            {busy && step.action === button.action
              ? `${button.label}…`
              : button.label}
          </button>
        ))}
      </div>
      {step.kind === "refused" && (
        <div className="notice notice-danger" role="alert">
          {step.message}
        </div>
      )}
      {set.removeCommand !== null && (
        <p className="host-console-note">
          This is a repo the host's user registered, so no request deletes it.
          To stop serving it, run{" "}
          <span className="mono">{set.removeCommand}</span>{" "}
          on the host; its folder is kept.
        </p>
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
