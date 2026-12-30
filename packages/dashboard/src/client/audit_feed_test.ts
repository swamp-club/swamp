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

import { assert, assertEquals } from "@std/assert";
import { PING_AFTER_MS } from "../../../client/connection_liveness.ts";
import { SERVE_ANSWER_WITHIN_MS } from "../../../client/client.ts";
import { type AuditFeedHandlers, openAuditFeed } from "./audit_feed.ts";
import { PING_ID } from "./connection.ts";

class FakeSocket {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: { type: string; id: string }[] = [];
  closes = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closes++;
    this.readyState = WebSocket.CLOSING;
  }
  open() {
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function feed() {
  const socket = new FakeSocket();
  const said: string[] = [];
  let time = 0;
  let timer: { fn: () => void; ms: number } | null = null;
  const handlers: AuditFeedHandlers = {
    onStreaming: () => said.push("streaming"),
    onEvent: (event) => said.push(`event:${event.id}`),
    onRefused: (code, message) => said.push(`refused:${code}:${message}`),
    onFailed: () => said.push("failed"),
    onEnded: (reported) => said.push(`ended:${reported}`),
  };
  const opened = openAuditFeed(socket as unknown as WebSocket, handlers, {
    timers: {
      setTimer: (fn, ms) => {
        timer = { fn, ms };
        return 1;
      },
      clearTimer: () => {
        timer = null;
      },
    },
    now: () => time,
  });
  return {
    socket,
    said,
    close: () => opened.close(),
    pendingMs: () => timer?.ms,
    /** Lets the pending timer, expected to be `ms` long, run out. */
    pass(ms: number) {
      assertEquals(timer?.ms, ms);
      const { fn } = timer!;
      timer = null;
      time += ms;
      fn();
    },
  };
}

const SUBSCRIBED = {
  type: "audit.subscribe",
  id: "s",
  payload: { subscriptionId: "sub-1" },
};
const event = (id: string) => ({
  type: "audit.event",
  id: "sub-1",
  payload: { event: { id } },
});

Deno.test("openAuditFeed: subscribes on open and hands over each event", () => {
  const f = feed();
  f.socket.open();
  assertEquals(f.socket.sent.map((frame) => frame.type), ["audit.subscribe"]);
  f.socket.receive(SUBSCRIBED);
  f.socket.receive(event("a"));
  f.socket.receive(event("b"));
  assertEquals(f.said, ["streaming", "event:a", "event:b"]);
});

Deno.test("openAuditFeed: a feed that goes silent ends once, and its late error, close and frames say nothing", () => {
  const f = feed();
  f.socket.open();
  f.socket.receive(SUBSCRIBED);
  f.pass(PING_AFTER_MS);
  assertEquals(f.socket.sent.at(-1), {
    type: "connection.ping",
    id: PING_ID,
  });
  f.pass(SERVE_ANSWER_WITHIN_MS);

  assertEquals(f.said, ["streaming", "ended:false"]);
  assertEquals(f.socket.closes, 1);
  assertEquals(f.pendingMs(), undefined);

  f.socket.onerror?.();
  f.socket.onclose?.();
  f.socket.receive(event("late"));
  assertEquals(f.said, ["streaming", "ended:false"]);
});

Deno.test("openAuditFeed: an older serve's refusal of the ping keeps the feed, and is not taken for the subscription's", () => {
  const f = feed();
  f.socket.open();
  f.socket.receive(SUBSCRIBED);
  f.pass(PING_AFTER_MS);
  f.socket.receive({
    type: "error",
    id: PING_ID,
    error: { code: "invalid_request", message: "Invalid request: type" },
  });
  assertEquals(f.said, ["streaming"]);
  assertEquals(f.pendingMs(), PING_AFTER_MS);
  f.socket.receive(event("a"));
  assertEquals(f.said, ["streaming", "event:a"]);
});

Deno.test("openAuditFeed: a refused subscription is reported with its code, and the close after it says so", () => {
  const f = feed();
  f.socket.open();
  f.socket.receive({
    type: "error",
    id: f.socket.sent[0]!.id,
    error: { code: "audit_not_configured", message: "No audit log" },
  });
  f.socket.onclose?.();
  assertEquals(f.said, [
    "refused:audit_not_configured:No audit log",
    "ended:true",
  ]);
  assertEquals(f.pendingMs(), undefined);
});

Deno.test("openAuditFeed: a socket that breaks is reported once, before its close", () => {
  const f = feed();
  f.socket.onerror?.();
  f.socket.onclose?.();
  assertEquals(f.said, ["failed", "ended:true"]);
});

Deno.test("openAuditFeed: closing unsubscribes, stops the check and silences the feed", () => {
  const f = feed();
  f.socket.open();
  f.socket.receive(SUBSCRIBED);
  f.close();
  assertEquals(f.socket.sent.at(-1)?.type, "audit.unsubscribe");
  assertEquals(f.socket.closes, 1);
  assertEquals(f.pendingMs(), undefined);
  f.socket.receive(event("late"));
  f.socket.onclose?.();
  assertEquals(f.said, ["streaming"]);
});

Deno.test("openAuditFeed: closed while connecting, the socket is closed on open and never subscribes", () => {
  const f = feed();
  f.close();
  f.socket.open();
  assertEquals(f.socket.sent, []);
  assert(f.socket.closes === 1);
  assertEquals(f.said, []);
});
