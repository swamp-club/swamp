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
import type { ActionConfirmation } from "../../client/workspace_actions.ts";

/** A modal confirmation; with typeName, Confirm waits for the name typed exactly. */
export function ConfirmActionDialog(
  { name, confirmation, typed, onType, onKeep, onConfirm }: {
    name: string;
    confirmation: ActionConfirmation;
    typed: string;
    onType: (text: string) => void;
    onKeep: () => void;
    onConfirm: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const inputId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  const ready = !confirmation.typeName || typed === name;
  return (
    <dialog
      ref={ref}
      className="host-console-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onKeep();
      }}
      onKeyDown={(e) => {
        // Escape closes the dialog, not the details panel behind it.
        if (e.key === "Escape") e.stopPropagation();
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onConfirm();
        }}
      >
        <h2 id={titleId}>{confirmation.title}</h2>
        {confirmation.body.map((line) => <p key={line}>{line}</p>)}
        {confirmation.typeName && (
          <p>
            <label htmlFor={inputId}>
              Type <span className="mono">{name}</span> to confirm.
            </label>
            <input
              id={inputId}
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(e) => onType(e.currentTarget.value)}
            />
          </p>
        )}
        <div className="host-console-dialog-actions">
          <button type="button" className="btn-sm" onClick={onKeep}>
            Cancel
          </button>
          <button
            type="submit"
            className={confirmation.typeName ? "btn-sm btn-reject" : "btn-sm"}
            disabled={!ready}
          >
            {confirmation.confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}
