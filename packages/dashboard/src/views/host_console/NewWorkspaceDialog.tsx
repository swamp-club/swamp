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
import { useEffect, useId, useRef } from "react";
import {
  type CreateEvent,
  type CreateStep,
  INVALID_NAME_MESSAGE,
  type NewWorkspaceProblem,
  workspaceAddress,
} from "../../client/workspace_actions.ts";

export function NewWorkspaceDialog(
  { step, problem, hostAddress, authMode, onEvent, onClose }: {
    step: CreateStep;
    problem: NewWorkspaceProblem;
    /** null until host.get answers, or when the host record has none */
    hostAddress: string | null;
    authMode: string | null;
    onEvent: (event: CreateEvent) => void;
    onClose: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const nameId = useId();
  const problemId = useId();
  const addressId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  const editing = step.kind === "editing" || step.kind === "refused";
  const working = step.kind === "creating" || step.kind === "starting";
  const close = () => {
    if (!working) onClose();
  };
  const problemText = problem === "invalid"
    ? INVALID_NAME_MESSAGE
    : problem === "taken"
    ? "A workspace with that name is already on the host."
    : null;
  // a taken name's address is another workspace's, so it is left out too
  const address = hostAddress === null || step.name === "" || problem !== null
    ? null
    : workspaceAddress(hostAddress, step.name);
  // workspace.create grants no first admin under auth mode none
  const grantsAdmin = authMode === "token" || authMode === "oauth";
  return (
    <dialog
      ref={ref}
      className="host-console-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation();
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          onEvent({ type: "submit", problem });
        }}
      >
        <h2 id={titleId}>New workspace</h2>
        <p className="host-console-dialog-lead">
          {grantsAdmin
            ? "The host sets up an empty repo in the workspace location, with you as its first admin."
            : "The host sets up an empty repo in the workspace location."}
        </p>
        {step.kind === "created-not-started"
          ? (
            <div className="notice notice-danger" role="alert">
              <span className="mono">{step.name}</span>{" "}
              was created, but could not be started: {step.message}
            </div>
          )
          : (
            <>
              <p>
                <label htmlFor={nameId}>Name</label>
                <input
                  id={nameId}
                  className="mono"
                  autoComplete="off"
                  spellCheck={false}
                  value={step.name}
                  disabled={!editing}
                  aria-invalid={problemText !== null}
                  aria-describedby={problemText !== null
                    ? problemId
                    : address !== null
                    ? addressId
                    : undefined}
                  onChange={(e) =>
                    onEvent({ type: "name", name: e.currentTarget.value })}
                />
              </p>
              {problemText !== null && (
                <p id={problemId} className="host-console-field-problem">
                  {problemText}
                </p>
              )}
              {address !== null && (
                <p id={addressId} className="host-console-field-note">
                  Address: <span className="mono">{address}</span>
                </p>
              )}
              <p>
                <label>
                  <input
                    type="checkbox"
                    checked={step.kind === "starting" ||
                      ("start" in step && step.start)}
                    disabled={!editing}
                    onChange={(e) =>
                      onEvent({
                        type: "start",
                        start: e.currentTarget.checked,
                      })}
                  />{" "}
                  Start it now
                </label>
              </p>
              {step.kind === "refused" && (
                <div className="notice notice-danger" role="alert">
                  {step.message}
                </div>
              )}
            </>
          )}
        <div className="host-console-dialog-actions">
          <button
            type="button"
            className="btn-sm"
            disabled={working}
            onClick={close}
          >
            {editing ? "Cancel" : "Close"}
          </button>
          {(editing || working) && (
            <button
              type="submit"
              className="btn-sm host-console-primary"
              disabled={working || step.name === "" || problem !== null}
            >
              {step.kind === "creating"
                ? "Creating…"
                : step.kind === "starting"
                ? "Starting…"
                : "Create workspace"}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
