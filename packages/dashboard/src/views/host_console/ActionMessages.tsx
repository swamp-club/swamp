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
import { useEffect, useMemo, useRef } from "react";
import { consolePath } from "../../client/console_route.ts";
import {
  createMessageExpiry,
  type MessageExpiry,
} from "../../client/message_expiry.ts";
import { browserTimers } from "../../client/serve_socket.ts";
import type { ActionMessage } from "../../client/workspace_progress.ts";
import { isPlainLeftClick } from "../../routes.ts";

function Message(
  { message, linked, expiry, onDismiss, onSelect }: {
    message: ActionMessage;
    linked: boolean;
    expiry: MessageExpiry;
    onDismiss: (message: ActionMessage) => void;
    onSelect: (name: string) => void;
  },
) {
  const { name, tone, text } = message;
  return (
    <div
      className={`host-console-message is-${tone}`}
      onPointerEnter={() => expiry.hold(message, "pointer")}
      onPointerLeave={() => expiry.release(message, "pointer")}
      onFocus={() => expiry.hold(message, "focus")}
      onBlur={() => expiry.release(message, "focus")}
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
    /** the same function at every render, since a new one starts every message's time again */
    onDismiss: (message: ActionMessage) => void;
    onSelect: (name: string) => void;
  },
) {
  const region = useRef<HTMLDivElement>(null);
  const expiry = useMemo(
    () => createMessageExpiry(browserTimers, onDismiss),
    [onDismiss],
  );
  useEffect(() => () => expiry.stop(), [expiry]);
  useEffect(() => expiry.show(messages), [expiry, messages]);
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
          expiry={expiry}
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
