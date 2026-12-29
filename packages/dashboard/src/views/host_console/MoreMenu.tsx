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
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

/** A button that shows a few more actions, which are ordinary buttons. */
export function MoreMenu(
  { toggleRef, children }: {
    toggleRef: RefObject<HTMLButtonElement | null>;
    /** close hides the menu, for an action that opens something else */
    children: (close: () => void) => ReactNode;
  },
) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <div
      ref={root}
      className="host-console-more"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        // Escape closes the menu, not the inspector around it.
        e.preventDefault();
        e.stopPropagation();
        close();
        toggleRef.current?.focus();
      }}
      onBlur={(e) => {
        // Safari focuses no clicked button, so a null target is not a move away
        if (e.relatedTarget === null) return;
        if (!root.current?.contains(e.relatedTarget)) close();
      }}
    >
      <button
        ref={toggleRef}
        type="button"
        className="btn-sm"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        More
      </button>
      <div id={id} className="host-console-more-items" hidden={!open}>
        {children(close)}
      </div>
    </div>
  );
}
