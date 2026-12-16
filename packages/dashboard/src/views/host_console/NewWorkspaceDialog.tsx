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
} from "../../client/workspace_actions.ts";

export function NewWorkspaceDialog(
  { step, problem, onEvent, onClose }: {
    step: CreateStep;
    problem: NewWorkspaceProblem;
    onEvent: (event: CreateEvent) => void;
    onClose: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const nameId = useId();
  const problemId = useId();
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
        {step.kind === "created-not-started"
          ? (
            <div className="notice notice-danger" role="alert">
              <span className="mono">{step.name}</span>{" "}
              was created, but could not be started: {step.message}
            </div>
          )
          : step.kind === "done"
          ? (
            <p role="status">
              <span className="mono">{step.name}</span>{" "}
              was created{step.start ? " and is starting" : ""}.
            </p>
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
                  aria-describedby={problemText === null
                    ? undefined
                    : problemId}
                  onChange={(e) =>
                    onEvent({ type: "name", name: e.currentTarget.value })}
                />
              </p>
              {problemText !== null && (
                <p id={problemId} className="host-console-field-problem">
                  {problemText}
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
              className="btn-sm"
              disabled={working || step.name === "" || problem !== null}
            >
              {step.kind === "creating"
                ? "Creating…"
                : step.kind === "starting"
                ? "Starting…"
                : "Create"}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
