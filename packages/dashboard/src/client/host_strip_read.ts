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
import { hostRecordOfPayload, type HostRecordView } from "./host_record.ts";
import { CONSOLE_LIST_INTERVAL_MS } from "./root_workspace_reader.ts";

/** what the page has of host.get: a reply carries the time it arrived, to date the uptime by */
export type HostRead =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
    readonly kind: "read";
    readonly record: HostRecordView | null;
    readonly receivedAt: number;
  };

export interface HostStripReaderDeps {
  /** `host.get` over the console's own connection */
  readonly read: () => Promise<unknown>;
  readonly timers: Timers;
  readonly onRead: (read: HostRead) => void;
  readonly now?: () => number;
}

export interface HostStripReader {
  /** reads now unless a read is still out */
  tick(): void;
  stop(): void;
}

/** the strip's host.get: one read out at a time, failed once it outlasts the list's patience */
export function startHostStripReader(
  deps: HostStripReaderDeps,
): HostStripReader {
  const now = deps.now ?? Date.now;
  let stopped = false;
  let out = false;
  let answered = false;
  let patience: number | null = null;
  const clearPatience = () => {
    if (patience !== null) deps.timers.clearTimer(patience);
    patience = null;
  };
  const show = (read: HostRead) => {
    if (stopped) return;
    answered = true;
    deps.onRead(read);
  };
  const answer = (read: HostRead) => {
    out = false;
    clearPatience();
    show(read);
  };
  return {
    tick() {
      if (stopped || out) return;
      out = true;
      if (!answered) deps.onRead({ kind: "loading" });
      // a read that never answers stays out until the connection ends, which remounts the console
      patience = deps.timers.setTimer(() => {
        patience = null;
        show({ kind: "failed" });
      }, CONSOLE_LIST_INTERVAL_MS);
      let sent: Promise<unknown>;
      try {
        sent = deps.read();
      } catch {
        answer({ kind: "failed" });
        return;
      }
      sent.then(
        (payload) =>
          answer({
            kind: "read",
            record: hostRecordOfPayload(payload),
            receivedAt: now(),
          }),
        () => answer({ kind: "failed" }),
      );
    },
    stop() {
      stopped = true;
      clearPatience();
    },
  };
}
