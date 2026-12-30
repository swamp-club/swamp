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

import type { ConnectionLiveness } from "../../../client/connection_liveness.ts";
import { randomId } from "../../../client/random_id.ts";
import { PING_ID, type Timers, watchServeConnection } from "./connection.ts";
import type { AuditEvent } from "./useAuditStream.ts";

/** What the live audit feed reports; nothing is reported once it is closed. */
export interface AuditFeedHandlers {
  onStreaming(): void;
  onEvent(event: AuditEvent): void;
  /** Serve answered the subscription with an error. */
  onRefused(code: string | undefined, message: string | undefined): void;
  /** The socket could not connect, or broke. */
  onFailed(): void;
  /** The feed ended; `reported` once onRefused or onFailed already said why. */
  onEnded(reported: boolean): void;
}

export interface AuditFeed {
  close(): void;
}

/** Subscribes to serve's live audit events over a socket of its own. */
export function openAuditFeed(
  ws: WebSocket,
  handlers: AuditFeedHandlers,
  clock: { timers?: Timers; now?: () => number } = {},
): AuditFeed {
  let closed = false;
  let reported = false;
  let liveness: ConnectionLiveness | null = null;

  const ended = () => {
    liveness?.stop();
    if (!closed) handlers.onEnded(reported);
  };

  ws.onopen = () => {
    if (closed) {
      ws.close();
      return;
    }
    ws.send(JSON.stringify({ type: "audit.subscribe", id: randomId() }));
    liveness = watchServeConnection({
      ...clock,
      send: (text) => ws.send(text),
      onSilent: () => {
        // A dead path may report the close much later, over a newer feed.
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.close();
        ended();
      },
    });
  };

  ws.onmessage = (event) => {
    liveness?.received();
    let msg: {
      type: string;
      id: string;
      payload?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    };
    try {
      msg = JSON.parse(event.data as string);
    } catch {
      return;
    }
    // An older serve answers a ping with an error, which is not the feed's.
    if (closed || msg.id === PING_ID) return;

    if (msg.type === "audit.subscribe" && msg.payload) {
      handlers.onStreaming();
    } else if (msg.type === "error") {
      reported = true;
      handlers.onRefused(msg.error?.code, msg.error?.message);
    } else if (msg.type === "audit.event" && msg.payload) {
      handlers.onEvent((msg.payload as { event: AuditEvent }).event);
    }
  };

  ws.onclose = ended;

  ws.onerror = () => {
    reported = true;
    if (!closed) handlers.onFailed();
  };

  return {
    close() {
      closed = true;
      liveness?.stop();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "audit.unsubscribe", id: randomId() }));
        ws.close();
      }
    },
  };
}
