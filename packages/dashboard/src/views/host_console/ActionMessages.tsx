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
import { useEffect, useRef, useState } from "react";
import { consolePath } from "../../client/console_route.ts";
import type { ActionMessage } from "../../client/workspace_progress.ts";
import { isPlainLeftClick } from "../../routes.ts";

const DONE_SHOWN_MS = 10_000;

function Message(
  { message, linked, onDismiss, onSelect }: {
    message: ActionMessage;
    linked: boolean;
    onDismiss: (message: ActionMessage) => void;
    onSelect: (name: string) => void;
  },
) {
  const { name, tone, text } = message;
  const [held, setHeld] = useState(false);
  const leaves = tone === "done" && !held;
  useEffect(() => {
    if (!leaves) return;
    const timer = setTimeout(() => onDismiss(message), DONE_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [leaves, message, onDismiss]);
  return (
    <div
      className={`host-console-message is-${tone}`}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <p>
        <strong className="mono">{name}</strong> {text}.
        {linked && (
          <>
            {" "}
            <a
              href={consolePath(name)}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                onSelect(name);
              }}
            >
              See its details
            </a>
          </>
        )}
      </p>
      <button
        type="button"
        className="btn-sm"
        aria-label={`Dismiss the message about ${name}`}
        onClick={() => onDismiss(message)}
      >
        Dismiss
      </button>
    </div>
  );
}

/** Always on the page, empty or not: a screen reader announces only what is added to a region it knows. */
export function ActionMessages(
  { messages, selected, onDismiss, onSelect }: {
    messages: readonly ActionMessage[];
    /** the open inspector's workspace, whose message needs no link to it */
    selected: string | null;
    onDismiss: (message: ActionMessage) => void;
    onSelect: (name: string) => void;
  },
) {
  const region = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={region}
      className="host-console-messages"
      role="status"
      aria-live="polite"
      aria-atomic="false"
      tabIndex={-1}
    >
      {messages.map((message) => (
        <Message
          key={`${message.name} ${message.text}`}
          message={message}
          linked={message.tone === "problem" && message.name !== selected}
          onDismiss={(gone) => {
            if (region.current?.contains(document.activeElement)) {
              region.current.focus();
            }
            onDismiss(gone);
          }}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}
