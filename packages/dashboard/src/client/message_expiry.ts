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

export type HeldBy = "pointer" | "focus";

export interface MessageExpiry {
  /** starts the time of each new message that went well, and leaves those already counting alone */
  show(messages: readonly ActionMessage[]): void;
  /** stops its time while it is pointed at or focused */
  hold(message: ActionMessage, by: HeldBy): void;
  /** starts its time again from the beginning once nothing holds it */
  release(message: ActionMessage, by: HeldBy): void;
  stop(): void;
}

/** Kept outside React: the console renders at every list read, which must not start a message's time again. */
export function createMessageExpiry(
  timers: Timers,
  onExpired: (message: ActionMessage) => void,
): MessageExpiry {
  const shown = new Map<
    ActionMessage,
    { timer: number | null; readonly holds: Set<HeldBy> }
  >();
  const pause = (message: ActionMessage) => {
    const entry = shown.get(message);
    if (entry === undefined || entry.timer === null) return;
    timers.clearTimer(entry.timer);
    entry.timer = null;
  };
  const start = (message: ActionMessage) => {
    const entry = shown.get(message);
    if (entry === undefined) return;
    entry.timer = timers.setTimer(() => {
      shown.delete(message);
      onExpired(message);
    }, DONE_SHOWN_MS);
  };
  return {
    show(messages) {
      for (const message of [...shown.keys()]) {
        if (messages.includes(message)) continue;
        pause(message);
        shown.delete(message);
      }
      for (const message of messages) {
        if (message.tone !== "done" || shown.has(message)) continue;
        shown.set(message, { timer: null, holds: new Set() });
        start(message);
      }
    },
    hold(message, by) {
      shown.get(message)?.holds.add(by);
      pause(message);
    },
    release(message, by) {
      const holds = shown.get(message)?.holds;
      if (holds?.delete(by) && holds.size === 0) start(message);
    },
    stop() {
      for (const message of shown.keys()) pause(message);
      shown.clear();
    },
  };
}
