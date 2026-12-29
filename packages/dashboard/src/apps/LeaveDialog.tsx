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

import { useEffect, useId, useRef } from "react";

/** The host's question before a move would lose an app's unsaved changes; Escape stays. */
export function LeaveDialog(
  { title, onStay, onLeave }: {
    title: string;
    onStay: () => void;
    onLeave: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="app-leave-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onStay();
      }}
    >
      <h2 id={titleId}>Leave with unsaved changes?</h2>
      <p>{title} has changes that are not saved. Leaving loses them.</p>
      <div className="app-leave-dialog-actions">
        <button type="button" className="btn-sm" onClick={onStay} autoFocus>
          Stay
        </button>
        <button type="button" className="btn-sm btn-reject" onClick={onLeave}>
          Leave
        </button>
      </div>
    </dialog>
  );
}
