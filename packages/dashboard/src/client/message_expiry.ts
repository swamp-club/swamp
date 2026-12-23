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

import type { Timers } from "./connection.ts";
import type { ActionMessage } from "./workspace_progress.ts";

export const DONE_SHOWN_MS = 10_000;

export interface MessageExpiry {
  /** starts the time of each new message that went well, and leaves those already counting alone */
  show(messages: readonly ActionMessage[]): void;
  /** stops its time while it is pointed at or focused */
  hold(message: ActionMessage): void;
  /** starts its time again from the beginning */
  release(message: ActionMessage): void;
  stop(): void;
}

/** Kept outside React: the console renders at every list read, which must not start a message's time again. */
export function createMessageExpiry(
  timers: Timers,
  onExpired: (message: ActionMessage) => void,
): MessageExpiry {
  // null while held
  const counting = new Map<ActionMessage, number | null>();
  const pause = (message: ActionMessage) => {
    const timer = counting.get(message);
    if (timer !== undefined && timer !== null) timers.clearTimer(timer);
  };
  const start = (message: ActionMessage) => {
    counting.set(
      message,
      timers.setTimer(() => {
        counting.delete(message);
        onExpired(message);
      }, DONE_SHOWN_MS),
    );
  };
  return {
    show(messages) {
      for (const message of [...counting.keys()]) {
        if (messages.includes(message)) continue;
        pause(message);
        counting.delete(message);
      }
      for (const message of messages) {
        if (message.tone === "done" && !counting.has(message)) start(message);
      }
    },
    hold(message) {
      if (!counting.has(message)) return;
      pause(message);
      counting.set(message, null);
    },
    release(message) {
      if (counting.get(message) === null) start(message);
    },
    stop() {
      for (const message of counting.keys()) pause(message);
      counting.clear();
    },
  };
}
