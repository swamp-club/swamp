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
import {
  type AuthAnswer,
  type AuthInfo,
  type ConnectionDeps,
  createConnection,
  loadAuthInfo,
  parseAuthInfo,
  requestAuthAnswer,
  requestAuthInfo,
  requestTokenProbe,
  type SocketHandlers,
  socketProtocols,
  type Timers,
  type WorkspaceAbsence,
} from "./connection.ts";
import { MAX_DELAY_MS, type ProbeResult } from "./reconnect.ts";
import { PING_AFTER_MS } from "../../../client/connection_liveness.ts";
import { SERVE_ANSWER_WITHIN_MS } from "../../../client/client.ts";

// Fake timers tell check timeouts from retries by this duration. Retries are
// capped at MAX_DELAY_MS (30s), so no retry can ever share it.
const CHECK_TIMEOUT = 99_999;

Deno.test("fakeTimers: check timeouts cannot collide with retry delays", () => {
  assert(MAX_DELAY_MS < CHECK_TIMEOUT);
});

class FakeSocket {
  closed = false;
  readonly sent: { type: string; id: string }[] = [];
  constructor(
    readonly protocols: string[] | undefined,
    readonly handlers: SocketHandlers,
  ) {}
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closed = true;
  }
}

/** A timer queue the test advances by hand. */
function fakeTimers() {
  let nextId = 1;
  let time = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const api: Timers = {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
  };
  // no backoff delay in these tests is either of the connection check's
  const checksConnection = (ms: number) =>
    ms === PING_AFTER_MS || ms === SERVE_ANSWER_WITHIN_MS;
  const find = (timeout: boolean) =>
    [...timers].filter(([, t]) =>
      !checksConnection(t.ms) && (t.ms === CHECK_TIMEOUT) === timeout
    );
  return {
    api,
    /** Delays of pending retry timers. */
    retries: () => find(false).map(([, t]) => t.ms),
    /** Number of pending check timeouts. */
    checkTimeouts: () => find(true).length,
    /** Delays of the open connection's own check. */
    connectionChecks: () =>
      [...timers.values()].map((t) => t.ms).filter(checksConnection),
    /** Lets `ms`, the delay of the pending connection check, pass. */
    fireConnectionCheck(ms: number) {
      const [id, timer] = [...timers].find(([, t]) => t.ms === ms)!;
      timers.delete(id);
      time += ms;
      timer.fn();
    },
    now: () => time,
    fireRetry() {
      const [[id, timer]] = find(false);
      timers.delete(id);
      timer.fn();
    },
    fireCheckTimeout() {
      const [[id, timer]] = find(true);
      timers.delete(id);
      timer.fn();
    },
  };
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

interface Pending<T> {
  arg: string | null;
  signal: AbortSignal;
  reply: (value: T) => void;
}

function harness(overrides: Partial<ConnectionDeps<FakeSocket>> = {}) {
  const timers = fakeTimers();
  const sockets: FakeSocket[] = [];
  const events: string[] = [];
  const probes: Pending<ProbeResult>[] = [];
  // an AuthInfo reply stands for the usable answer carrying it
  const authChecks: Pending<AuthInfo | WorkspaceAbsence | null>[] = [];
  const connection = createConnection<FakeSocket>({
    ...timers.api,
    now: timers.now,
    random: () => 1,
    checkTimeoutMs: CHECK_TIMEOUT,
    createSocket: (protocols, handlers) => {
      const socket = new FakeSocket(protocols, handlers);
      sockets.push(socket);
      return socket;
    },
    probe: (token, signal) =>
      new Promise((reply) => probes.push({ arg: token, signal, reply })),
    fetchAuthAnswer: (signal) =>
      new Promise<AuthAnswer | null>((resolve) =>
        authChecks.push({
          arg: null,
          signal,
          reply: (value) =>
            resolve(
              value === null || "kind" in value
                ? value
                : { kind: "info", info: value },
            ),
        })
      ),
    onOpen: (socket) => events.push(`open:${sockets.indexOf(socket)}`),
    onMessage: (socket, text) =>
      events.push(`message:${sockets.indexOf(socket)}:${text}`),
    onDisconnect: () => events.push("disconnect"),
    onReauth: () => events.push("reauth"),
    onAuthModeChanged: (info) => events.push(`mode:${info.mode}`),
    ...overrides,
  });
  const latest = () => sockets[sockets.length - 1];
  return { connection, timers, sockets, events, probes, authChecks, latest };
}

Deno.test("createConnection: a close after open schedules one retry and reconnects", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onMessage("hi");
  h.latest().handlers.onClose(1006);
  assertEquals(h.events, ["open:0", "message:0:hi", "disconnect"]);
  assertEquals(h.timers.retries(), [500]);
  h.timers.fireRetry();
  assertEquals(h.sockets.length, 2);
  h.latest().handlers.onOpen();
  assertEquals(h.events[h.events.length - 1], "open:1");
});

Deno.test("createConnection: a socket that goes silent is left once and replaced, and its late close is ignored", () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  const first = h.latest();
  first.handlers.onOpen();
  h.timers.fireConnectionCheck(PING_AFTER_MS);
  assertEquals(first.sent.map((f) => f.type), ["connection.ping"]);
  h.timers.fireConnectionCheck(SERVE_ANSWER_WITHIN_MS);

  assertEquals(h.events, ["open:0", "disconnect"]);
  assert(first.closed);
  assertEquals(h.timers.connectionChecks(), []);
  assertEquals(h.timers.retries(), [500]);
  assertEquals(h.probes.length, 0);

  first.handlers.onClose(1006);
  first.handlers.onMessage("late");
  assertEquals(h.events, ["open:0", "disconnect"]);
  assertEquals(h.timers.retries(), [500]);

  h.timers.fireRetry();
  h.latest().handlers.onOpen();
  assertEquals(h.events, ["open:0", "disconnect", "open:1"]);
});

Deno.test("createConnection: any frame answers the ping, so a quiet socket is kept", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onOpen();
  h.timers.fireConnectionCheck(PING_AFTER_MS);
  h.latest().handlers.onMessage("anything");
  assertEquals(h.timers.connectionChecks(), [PING_AFTER_MS]);
  assertEquals(h.events, ["open:0", "message:0:anything"]);
});

Deno.test("createConnection: stop and an ordinary close end the connection check", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onOpen();
  assertEquals(h.timers.connectionChecks(), [PING_AFTER_MS]);
  h.latest().handlers.onClose(1006);
  assertEquals(h.timers.connectionChecks(), []);
  h.timers.fireRetry();
  h.latest().handlers.onOpen();
  h.connection.stop();
  assertEquals(h.timers.connectionChecks(), []);
});

Deno.test("createConnection: presents the token as a bearer subprotocol", () => {
  const h = harness();
  h.connection.start({ token: "abc", authMode: "token" });
  assertEquals(h.latest().protocols, ["bearer.abc"]);
});

Deno.test("createConnection: delays grow while failing and reset after an open", () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(1001);
  assertEquals(h.timers.retries(), [500]);
  h.timers.fireRetry();
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(1001);
  // The open in between reset the backoff.
  assertEquals(h.timers.retries(), [500]);
  h.timers.fireRetry();
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(4002);
  assertEquals(h.timers.retries(), [500]);
});

Deno.test("createConnection: backoff grows across failed reconnects", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(1006);
  const delays = [...h.timers.retries()];
  for (let i = 0; i < 3; i++) {
    h.timers.fireRetry();
    h.latest().handlers.onClose(1006);
    h.probes[h.probes.length - 1].reply("network-error");
    await settle();
    delays.push(...h.timers.retries());
  }
  assertEquals(delays, [500, 1000, 2000, 4000]);
});

Deno.test("createConnection: a revoked principal reauths once and stops", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(4003);
  // The auth mode is re-read before going to login.
  assertEquals(h.authChecks.length, 1);
  h.authChecks[0].reply({ mode: "token" });
  await settle();
  assertEquals(h.events, ["open:0", "disconnect", "reauth"]);
  assertEquals(h.timers.retries(), []);
  assertEquals(h.timers.checkTimeouts(), 0);
  assertEquals(h.sockets.length, 1);
});

Deno.test("createConnection: reauth reports a changed token-based mode first", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onClose(1006);
  h.probes[0].reply(401);
  await settle();
  h.authChecks[0].reply({ mode: "oauth", verificationBaseUri: "https://x" });
  await settle();
  assertEquals(h.events, ["disconnect", "mode:oauth", "reauth"]);
  assertEquals(h.timers.retries(), []);
});

Deno.test("createConnection: reauth still happens when the auth mode cannot be read", () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(4003);
  h.timers.fireCheckTimeout();
  assertEquals(h.authChecks[0].signal.aborted, true);
  assertEquals(h.events, ["open:0", "disconnect", "reauth"]);
  assertEquals(h.timers.retries(), []);
});

Deno.test("createConnection: stop during the reauth mode check cancels it", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(4003);
  h.connection.stop();
  h.authChecks[0].reply({ mode: "oauth" });
  await settle();
  assertEquals(h.events, ["open:0", "disconnect"]);
});

Deno.test("createConnection: a failed upgrade with a token probes it", async () => {
  for (
    const [result, expected] of [
      [401, "reauth"],
      [403, "recheck"],
      [429, "recheck"],
      [200, "recheck"],
      ["network-error", "retry"],
    ] as const
  ) {
    const h = harness();
    h.connection.start({ token: "t", authMode: "token" });
    h.latest().handlers.onClose(1006);
    assertEquals(h.probes.map((p) => p.arg), ["t"]);
    assertEquals(h.timers.retries(), []);
    h.probes[0].reply(result);
    await settle();
    // Both reauth and recheck read the auth mode; network-error does not.
    assertEquals(
      h.authChecks.length,
      expected === "retry" ? 0 : 1,
      `${result}`,
    );
    if (expected !== "retry") {
      h.authChecks[0].reply({ mode: "token" });
      await settle();
    }
    assertEquals(
      h.events.includes("reauth"),
      expected === "reauth",
      `${result}`,
    );
    assertEquals(h.timers.retries().length, expected === "reauth" ? 0 : 1);
    assertEquals(h.timers.checkTimeouts(), 0);
  }
});

Deno.test("createConnection: serve back with auth off stops a token connection with mode none", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(1006);
  h.timers.fireRetry();
  // Serve drops the bearer subprotocol when auth is off, so the upgrade fails.
  h.latest().handlers.onClose(1006);
  h.probes[0].reply(200);
  await settle();
  h.authChecks[0].reply({ mode: "none" });
  await settle();
  assertEquals(h.events, ["open:0", "disconnect", "disconnect", "mode:none"]);
  assertEquals(h.timers.retries(), []);
});

Deno.test("createConnection: a socket constructor that throws counts as a failed upgrade", async () => {
  let throwNext = true;
  const h = harness({
    createSocket: (protocols, handlers) => {
      if (throwNext) {
        throwNext = false;
        throw new SyntaxError("bad subprotocol");
      }
      const socket = new FakeSocket(protocols, handlers);
      h.sockets.push(socket);
      return socket;
    },
  });
  // Logs "could not open a WebSocket" once; the controller reports it there.
  h.connection.start({ token: "t", authMode: "token" });
  assertEquals(h.sockets.length, 0);
  assertEquals(h.probes.map((p) => p.arg), ["t"]);
  h.probes[0].reply("network-error");
  await settle();
  h.timers.fireRetry();
  assertEquals(h.sockets.length, 1);
});

Deno.test("createConnection: a probe that never answers times out and retries", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onClose(1006);
  h.timers.fireCheckTimeout();
  assertEquals(h.probes[0].signal.aborted, true);
  assertEquals(h.timers.retries(), [500]);
  // A reply after the timeout is ignored.
  h.probes[0].reply(401);
  await settle();
  assertEquals(h.events.includes("reauth"), false);
});

Deno.test("createConnection: a failed upgrade without a token re-checks the auth mode", async () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onClose(1006);
  assertEquals(h.probes.length, 0);
  assertEquals(h.authChecks.length, 1);
  h.authChecks[0].reply({ mode: "none" });
  await settle();
  assertEquals(h.timers.retries(), [500]);
  assertEquals(h.events, ["disconnect"]);
});

Deno.test("createConnection: serve back in a different auth mode stops with the new mode", async () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onClose(1006);
  h.authChecks[0].reply({ mode: "token" });
  await settle();
  assertEquals(h.events, ["disconnect", "mode:token"]);
  assertEquals(h.timers.retries(), []);
});

Deno.test("createConnection: an unreachable auth check retries", async () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onClose(1006);
  h.authChecks[0].reply(null);
  await settle();
  assertEquals(h.timers.retries(), [500]);
});

Deno.test("createConnection: a token the local hub refuses on recheck stops reconnecting and reports it", async () => {
  const refused: string[] = [];
  const h = harness({ onRefused: () => refused.push("refused") });
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onClose(1006);
  h.authChecks[0].reply({ kind: "refused", tokenOffered: true });
  await settle();
  assertEquals(refused, ["refused"]);
  assertEquals(h.events, ["disconnect"]);
  assertEquals(h.timers.retries(), []);
});

Deno.test("createConnection: on recheck, only a refusal ends it; an unavailable hub, an absent workspace or no answer retries", async () => {
  for (
    const answer of [
      { kind: "unavailable", state: null },
      { kind: "absent" },
      null,
    ] as const
  ) {
    const refused: string[] = [];
    const h = harness({ onRefused: () => refused.push("refused") });
    h.connection.start({ token: null, authMode: "none" });
    h.latest().handlers.onClose(1006);
    h.authChecks[0].reply(answer);
    await settle();
    assertEquals(refused, []);
    assertEquals(h.timers.retries(), [500]);
  }
});

Deno.test("createConnection: without onRefused, a refusal on recheck retries as before", async () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onClose(1006);
  h.authChecks[0].reply({ kind: "refused", tokenOffered: true });
  await settle();
  assertEquals(h.timers.retries(), [500]);
});

Deno.test("createConnection: a superseded socket's events are ignored", () => {
  const h = harness();
  h.connection.start({ token: "old", authMode: "token" });
  const old = h.latest();
  old.handlers.onOpen();
  h.connection.start({ token: "new", authMode: "token" });
  assertEquals(old.closed, true);
  old.handlers.onMessage("late");
  old.handlers.onClose(1000);
  assertEquals(h.events, ["open:0", "disconnect"]);
  assertEquals(h.timers.retries(), []);
  assertEquals(h.latest().protocols, ["bearer.new"]);
});

Deno.test("createConnection: stop closes a connecting socket without retrying", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  const socket = h.latest();
  h.connection.stop();
  assertEquals(socket.closed, true);
  socket.handlers.onClose(1006);
  assertEquals(h.events, []);
  assertEquals(h.timers.retries(), []);
  assertEquals(h.authChecks.length, 0);
});

Deno.test("createConnection: stop on an open socket reports the disconnect once", () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  const socket = h.latest();
  socket.handlers.onOpen();
  h.connection.stop();
  assertEquals(socket.closed, true);
  // The socket's own close arrives later and is stale.
  socket.handlers.onClose(1000);
  assertEquals(h.events, ["open:0", "disconnect"]);
  assertEquals(h.timers.retries(), []);
  h.connection.stop();
  assertEquals(h.events, ["open:0", "disconnect"]);
});

Deno.test("createConnection: restarting an open connection reports the disconnect first", () => {
  const h = harness();
  h.connection.start({ token: "old", authMode: "token" });
  h.latest().handlers.onOpen();
  h.connection.start({ token: "new", authMode: "token" });
  h.latest().handlers.onOpen();
  assertEquals(h.events, ["open:0", "disconnect", "open:1"]);
});

Deno.test("createConnection: stop cancels a pending retry", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onOpen();
  h.latest().handlers.onClose(1006);
  assertEquals(h.timers.retries(), [500]);
  h.connection.stop();
  assertEquals(h.timers.retries(), []);
  assertEquals(h.sockets.length, 1);
});

Deno.test("createConnection: stop aborts an in-flight probe and ignores its reply", async () => {
  const h = harness();
  h.connection.start({ token: "t", authMode: "token" });
  h.latest().handlers.onClose(1006);
  h.connection.stop();
  assertEquals(h.probes[0].signal.aborted, true);
  assertEquals(h.timers.checkTimeouts(), 0);
  h.probes[0].reply(401);
  await settle();
  assertEquals(h.events, ["disconnect"]);
});

Deno.test("createConnection: start after stop connects again", () => {
  const h = harness();
  h.connection.start({ token: null, authMode: "none" });
  h.connection.stop();
  h.connection.start({ token: null, authMode: "none" });
  h.latest().handlers.onOpen();
  assertEquals(h.events, ["open:1"]);
});

Deno.test("parseAuthInfo: accepts known modes only", () => {
  assertEquals(parseAuthInfo({ mode: "token" }), { mode: "token" });
  assertEquals(
    parseAuthInfo({ mode: "oauth", verificationBaseUri: "https://x" }),
    { mode: "oauth", verificationBaseUri: "https://x" },
  );
  assertEquals(parseAuthInfo({ mode: "none", local: true }), {
    mode: "none",
    local: true,
  });
  assertEquals(parseAuthInfo({ mode: "none", local: "yes" }), {
    mode: "none",
  });
  assertEquals(parseAuthInfo({ mode: "oauth", exchange: true }), {
    mode: "oauth",
    exchange: true,
  });
  assertEquals(parseAuthInfo({ mode: "token", exchange: "yes" }), {
    mode: "token",
  });
  assertEquals(parseAuthInfo({ mode: "token", hostRoot: true }), {
    mode: "token",
    hostRoot: true,
  });
  assertEquals(parseAuthInfo({ mode: "token", hostRoot: "yes" }), {
    mode: "token",
  });
  assertEquals(
    parseAuthInfo({ mode: "token", hostRoot: true, console: true }),
    { mode: "token", hostRoot: true, console: true },
  );
  assertEquals(
    parseAuthInfo({ mode: "token", hostRoot: true, console: "yes" }),
    { mode: "token", hostRoot: true },
  );
  assertEquals(parseAuthInfo({ mode: "magic" }), null);
  assertEquals(parseAuthInfo(null), null);
  assertEquals(parseAuthInfo("none"), null);
});

Deno.test("requestAuthInfo: returns null for errors and unusable answers", async () => {
  const signal = new AbortController().signal;
  const reply = (body: string, status = 200) => () =>
    Promise.resolve(new Response(body, { status }));
  assertEquals(
    await requestAuthInfo(reply('{"mode":"none"}'), signal),
    { mode: "none" },
  );
  assertEquals(await requestAuthInfo(reply("oops", 503), signal), null);
  assertEquals(await requestAuthInfo(reply("<html>"), signal), null);
  assertEquals(
    await requestAuthInfo(() => Promise.reject(new TypeError("down")), signal),
    null,
  );
});

Deno.test("requestAuthAnswer: tells the local dashboard from a hosted workspace", async () => {
  const signal = new AbortController().signal;
  const reply = (body: string) => () =>
    Promise.resolve(new Response(body, { status: 200 }));
  assertEquals(
    await requestAuthAnswer(reply('{"mode":"none","local":true}'), signal, "w"),
    { kind: "info", info: { mode: "none", local: true } },
  );
  assertEquals(
    await requestAuthAnswer(
      reply(
        '{"mode":"oauth","verificationBaseUri":"https://p","exchange":true}',
      ),
      signal,
      "w",
    ),
    {
      kind: "info",
      info: { mode: "oauth", verificationBaseUri: "https://p", exchange: true },
    },
  );
  assertEquals(
    await requestAuthAnswer(reply('{"mode":"token"}'), signal, "w"),
    { kind: "info", info: { mode: "token" } },
  );
});

Deno.test("requestAuthAnswer: reads the host's and the hub's refusals on a workspace page", async () => {
  const signal = new AbortController().signal;
  const reply = (body: string, status: number) => () =>
    Promise.resolve(new Response(body, { status }));
  assertEquals(
    await requestAuthAnswer(reply("Unauthorized", 401), signal, "w", {}),
    { kind: "refused", tokenOffered: false },
  );
  assertEquals(
    await requestAuthAnswer(reply("Unauthorized", 401), signal, "w", {
      "x-swamp-local-token": "stale",
    }),
    { kind: "refused", tokenOffered: true },
  );
  assertEquals(
    await requestAuthAnswer(
      reply('{"error":"No workspace answers at this address."}', 404),
      signal,
      "w",
    ),
    { kind: "absent" },
  );
  assertEquals(
    await requestAuthAnswer(
      reply(
        '{"error":"The workspace is not running.","workspace":"w","state":"stopped"}',
        503,
      ),
      signal,
      "w",
    ),
    { kind: "unavailable", state: "stopped" },
  );
  assertEquals(
    await requestAuthAnswer(
      reply('{"error":"The host is shutting down."}', 503),
      signal,
      "w",
    ),
    { kind: "unavailable", state: null },
  );
  // a plain serve's or the local hub's 404 also says no such workspace
  assertEquals(
    await requestAuthAnswer(reply("No workspace named w", 404), signal, "w"),
    { kind: "absent" },
  );
  assertEquals(
    await requestAuthAnswer(reply("Not Found", 404), signal, "w"),
    { kind: "absent" },
  );
  // the local hub's plain-text 503 stays retryable
  assertEquals(
    await requestAuthAnswer(reply("Stopping", 503), signal, "w"),
    null,
  );
  assertEquals(
    await requestAuthAnswer(
      () => Promise.reject(new TypeError("down")),
      signal,
      "w",
    ),
    null,
  );
});

Deno.test("requestAuthAnswer: a page with no workspace segment retries every refusal", async () => {
  const signal = new AbortController().signal;
  const reply = (body: string, status: number) => () =>
    Promise.resolve(new Response(body, { status }));
  assertEquals(
    await requestAuthAnswer(reply("Unauthorized", 401), signal, null),
    null,
  );
  assertEquals(
    await requestAuthAnswer(reply('{"error":"gone"}', 404), signal, null),
    null,
  );
  assertEquals(
    await requestAuthAnswer(
      reply('{"error":"x","state":"stopped"}', 503),
      signal,
      null,
    ),
    null,
  );
});

Deno.test("requestTokenProbe: sends the token and reports the status", async () => {
  const signal = new AbortController().signal;
  let seen: RequestInit | undefined;
  const status = await requestTokenProbe(
    (url, init) => {
      seen = init;
      assertEquals(url, "/api/v1/health");
      return Promise.resolve(new Response("no", { status: 401 }));
    },
    "abc",
    signal,
  );
  assertEquals(status, 401);
  assertEquals(seen?.headers, { Authorization: "Bearer abc" });
  assertEquals(seen?.signal, signal);
  assertEquals(
    await requestTokenProbe(
      () => Promise.reject(new TypeError("down")),
      "abc",
      signal,
    ),
    "network-error",
  );
});

function authLoader() {
  const timers = fakeTimers();
  const requests: Pending<AuthAnswer | null>[] = [];
  const loaded: AuthInfo[] = [];
  const absences: WorkspaceAbsence[] = [];
  const cancel = loadAuthInfo(
    {
      ...timers.api,
      random: () => 1,
      checkTimeoutMs: CHECK_TIMEOUT,
      fetchAuthAnswer: (signal) =>
        new Promise((reply) => requests.push({ arg: null, signal, reply })),
    },
    (info) => loaded.push(info),
    (absence) => absences.push(absence),
  );
  return { timers, requests, loaded, absences, cancel };
}

const info = (value: AuthInfo): AuthAnswer => ({ kind: "info", info: value });

Deno.test("loadAuthInfo: retries with backoff until serve answers", async () => {
  const l = authLoader();
  l.requests[0].reply(null);
  await settle();
  assertEquals(l.timers.retries(), [500]);
  l.timers.fireRetry();
  l.requests[1].reply(null);
  await settle();
  assertEquals(l.timers.retries(), [1000]);
  l.timers.fireRetry();
  l.requests[2].reply(info({ mode: "token" }));
  await settle();
  assertEquals(l.loaded, [{ mode: "token" }]);
  assertEquals(l.timers.retries(), []);
});

Deno.test("loadAuthInfo: reports a workspace that is not running and retries until it answers", async () => {
  const l = authLoader();
  l.requests[0].reply({ kind: "unavailable", state: "starting" });
  await settle();
  assertEquals(l.absences, [{ kind: "unavailable", state: "starting" }]);
  assertEquals(l.timers.retries(), [500]);
  l.timers.fireRetry();
  l.requests[1].reply(info({ mode: "token", exchange: true }));
  await settle();
  assertEquals(l.loaded, [{ mode: "token", exchange: true }]);
  assertEquals(l.timers.retries(), []);
});

Deno.test("loadAuthInfo: an absent workspace or a refused page stops asking", async () => {
  for (
    const absence of [
      { kind: "absent" },
      { kind: "refused", tokenOffered: false },
      { kind: "refused", tokenOffered: true },
    ] as const
  ) {
    const l = authLoader();
    l.requests[0].reply(absence);
    await settle();
    assertEquals(l.absences, [absence]);
    assertEquals(l.loaded, []);
    assertEquals(l.timers.retries(), []);
    assertEquals(l.requests.length, 1);
  }
});

Deno.test("loadAuthInfo: a request that never answers times out and retries", () => {
  const l = authLoader();
  l.timers.fireCheckTimeout();
  assertEquals(l.requests[0].signal.aborted, true);
  assertEquals(l.timers.retries(), [500]);
});

Deno.test("loadAuthInfo: cancel stops further attempts", async () => {
  const l = authLoader();
  l.requests[0].reply(null);
  await settle();
  l.cancel();
  assertEquals(l.timers.retries(), []);
  const inFlight = authLoader();
  inFlight.cancel();
  assertEquals(inFlight.requests[0].signal.aborted, true);
  inFlight.requests[0].reply(info({ mode: "none" }));
  await settle();
  assertEquals(inFlight.loaded, []);
});

Deno.test("socketProtocols: presents no token in none mode", () => {
  assertEquals(socketProtocols("stale", "none"), undefined);
});

Deno.test("socketProtocols: presents the bearer subprotocol in token and oauth modes", () => {
  assertEquals(socketProtocols("abc", "token"), ["bearer.abc"]);
  assertEquals(socketProtocols("abc", "oauth"), ["bearer.abc"]);
});

Deno.test("socketProtocols: requests no subprotocol without a token", () => {
  assertEquals(socketProtocols(null, "none"), undefined);
  assertEquals(socketProtocols(null, "token"), undefined);
  assertEquals(socketProtocols(null, "oauth"), undefined);
  assertEquals(socketProtocols("", "token"), undefined);
});

Deno.test("requestTokenProbe: uses browser credentials when no bearer token is supplied", async () => {
  let seen: RequestInit | undefined;
  await requestTokenProbe(
    (_url, init) => {
      seen = init;
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    "",
    new AbortController().signal,
  );
  assertEquals(seen?.headers, undefined);
});

Deno.test("socketProtocols: presents no token before the auth mode is known", () => {
  assertEquals(socketProtocols("abc", null), undefined);
});
