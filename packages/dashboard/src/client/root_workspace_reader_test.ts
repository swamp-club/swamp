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

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { AuthInfo, SocketHandlers, Timers } from "./connection.ts";
import { HOST_LIST_INTERVAL_MS } from "./host_workspace_list.ts";
import { PRINCIPAL_REVOKED_CLOSE_CODE } from "./reconnect.ts";
import {
  CONSOLE_LIST_INTERVAL_MS,
  CONSOLE_SETTLE_INTERVAL_MS,
  CONSOLE_SETTLE_LIMIT_MS,
  type PageVisibility,
  type RootListView,
  type RootSessionEvent,
  startConsoleListReader,
  startOwnConnectionReader,
  startRootWorkspaceReader,
} from "./root_workspace_reader.ts";

/** A timer queue the test fires by hand. */
function fakeTimers() {
  let nextId = 1;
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
  return {
    api,
    pending: () => [...timers.values()].map((t) => t.ms),
    fire() {
      const [[id, timer]] = timers;
      timers.delete(id);
      timer.fn();
    },
    /** fires the first timer set for `ms` */
    fireAfter(ms: number) {
      const found = [...timers].find(([, t]) => t.ms === ms);
      if (found === undefined) throw new Error(`no ${ms} ms timer`);
      timers.delete(found[0]);
      found[1].fn();
    },
  };
}

function fakeVisibility(initially = true) {
  let visible = initially;
  const listeners = new Set<() => void>();
  const api: PageVisibility = {
    visible: () => visible,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
  return {
    api,
    set(next: boolean) {
      visible = next;
      for (const listener of listeners) listener();
    },
  };
}

class FakeSocket {
  sent: { type: string; id: string }[] = [];
  closed = false;
  constructor(readonly handlers: SocketHandlers) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.handlers.onOpen();
  }
  reply(payload: unknown) {
    const { id } = this.sent[this.sent.length - 1];
    this.handlers.onMessage(
      JSON.stringify({ type: "workspace.list", id, payload }),
    );
  }
  refuse(code: string) {
    const { id } = this.sent[this.sent.length - 1];
    this.handlers.onMessage(
      JSON.stringify({ type: "error", id, error: { code, message: "no" } }),
    );
  }
  drop(code: number) {
    this.handlers.onClose(code);
  }
}

const LISTED = {
  data: {
    workspaces: [
      { name: "edge-dns", state: "ready" },
      { name: "cost", state: "stopped" },
    ],
  },
};

function harness(options: {
  info?: AuthInfo | null;
  signedIn?: boolean;
  visible?: boolean;
  /** the first session check answers when this settles */
  holdFirstSession?: Promise<boolean>;
} = {}) {
  const timers = fakeTimers();
  const visibility = fakeVisibility(options.visible ?? true);
  const sockets: FakeSocket[] = [];
  const views: RootListView[] = [];
  const sessionListeners = new Set<(event: RootSessionEvent) => void>();
  const calls = { authInfo: 0, session: 0 };
  const state = {
    info: options.info === undefined
      ? { mode: "oauth" } as AuthInfo
      : options.info,
    signedIn: options.signedIn ?? true,
    hold: options.holdFirstSession ?? null as Promise<boolean> | null,
  };
  const reader = startRootWorkspaceReader({
    authInfo: () => {
      calls.authInfo++;
      return Promise.resolve(state.info);
    },
    sessionRestored: () => {
      calls.session++;
      const held = state.hold;
      state.hold = null;
      return held ?? Promise.resolve(state.signedIn);
    },
    openSocket: (handlers) => {
      const socket = new FakeSocket(handlers);
      sockets.push(socket);
      return socket;
    },
    timers: timers.api,
    visibility: visibility.api,
    sessionEvents: (onEvent) => {
      sessionListeners.add(onEvent);
      return () => sessionListeners.delete(onEvent);
    },
    onChange: (view) => views.push(view),
  });
  return {
    reader,
    timers,
    visibility,
    sockets,
    views,
    calls,
    state,
    last: () => views[views.length - 1],
    broadcast(event: RootSessionEvent) {
      for (const listener of sessionListeners) listener(event);
    },
  };
}

Deno.test("startRootWorkspaceReader: signed in to the root, it opens one socket, reads workspace.list and keeps each name and state", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  assertEquals(h.sockets[0].sent.map((m) => m.type), ["workspace.list"]);
  h.sockets[0].reply(LISTED);
  assertEquals(h.last(), {
    kind: "listed",
    workspaces: [
      { name: "edge-dns", state: "ready" },
      { name: "cost", state: "stopped" },
    ],
  });
  h.reader.stop();
  assertEquals(h.sockets[0].closed, true);
});

Deno.test("startRootWorkspaceReader: not signed in to the root, it shows sign-in and opens no socket, so the root is sent nothing it would refuse", async () => {
  const h = harness({ signedIn: false });
  await waitFor(() => h.views.length === 1, "h.views.length === 1");
  assertEquals(h.last(), { kind: "sign-in" });
  assertEquals(h.sockets.length, 0);
  assertEquals(h.timers.pending(), []);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a root in auth mode none is read without a session check", async () => {
  const h = harness({ info: { mode: "none" }, signedIn: false });
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  assertEquals(h.calls.session, 0);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: reads again every interval over the same socket, so a resumed workspace changes state at the next read", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].reply(LISTED);
  assertEquals(h.timers.pending(), [HOST_LIST_INTERVAL_MS]);
  h.timers.fire();
  assertEquals(h.sockets.length, 1);
  assertEquals(h.sockets[0].sent.length, 2);
  h.sockets[0].reply({
    data: { workspaces: [{ name: "cost", state: "ready" }] },
  });
  assertEquals(h.last(), {
    kind: "listed",
    workspaces: [{ name: "cost", state: "ready" }],
  });
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a hidden tab closes the socket and reads nothing; coming back reads at once", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.visibility.set(false);
  assertEquals(h.sockets[0].closed, true);
  assertEquals(h.timers.pending(), []);
  h.visibility.set(true);
  assertEquals(h.sockets.length, 2);
  h.sockets[1].open();
  assertEquals(h.sockets[1].sent.length, 1);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a tab hidden at load opens nothing until it is shown", async () => {
  const h = harness({ visible: false });
  await waitFor(() => h.calls.session === 1, "h.calls.session === 1");
  assertEquals(h.sockets.length, 0);
  h.visibility.set(true);
  assertEquals(h.sockets.length, 1);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a revoked principal's close turns the switcher to sign-in and opens nothing more", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].drop(PRINCIPAL_REVOKED_CLOSE_CODE);
  assertEquals(h.last(), { kind: "sign-in" });
  h.timers.fire();
  assertEquals(h.sockets.length, 1);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a close before open asks the root's session once, and an ended session turns to sign-in", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.state.signedIn = false;
  h.sockets[0].drop(1006);
  await waitFor(() => h.calls.session === 2, "h.calls.session === 2");
  await waitFor(
    () => h.last()?.kind === "sign-in",
    `h.last()?.kind === "sign-in"`,
  );
  h.timers.fire();
  assertEquals(h.sockets.length, 1);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a close before open with the session still held waits for the next tick to reopen", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].drop(1006);
  await waitFor(() => h.calls.session === 2, "h.calls.session === 2");
  assertEquals(h.sockets.length, 1);
  h.timers.fire();
  assertEquals(h.sockets.length, 2);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a close after open reopens at the next tick without asking the root's session", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].drop(1001);
  assertEquals(h.sockets.length, 1);
  h.timers.fire();
  assertEquals(h.sockets.length, 2);
  assertEquals(h.calls.session, 1);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a refused read shows the list as unread and keeps the socket", async () => {
  const h = harness();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].refuse("not_a_host_root");
  assertEquals(h.last(), { kind: "listed", workspaces: null });
  assertEquals(h.sockets[0].closed, false);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a sign-in to the root in another tab fills the list, and a sign-out there closes the socket", async () => {
  const h = harness({ signedIn: false });
  await waitFor(
    () => h.last()?.kind === "sign-in",
    `h.last()?.kind === "sign-in"`,
  );
  h.state.signedIn = true;
  h.broadcast("reauthenticated");
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].reply(LISTED);
  assertEquals(h.last()?.kind, "listed");
  h.broadcast("logout");
  assertEquals(h.sockets[0].closed, true);
  assertEquals(h.last(), { kind: "sign-in" });
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a root that does not answer /auth/info shows the list as unread and asks again after the interval", async () => {
  const h = harness({ info: null });
  await waitFor(() => h.views.length === 1, "h.views.length === 1");
  assertEquals(h.last(), { kind: "listed", workspaces: null });
  assertEquals(h.timers.pending(), [HOST_LIST_INTERVAL_MS]);
  h.state.info = { mode: "oauth" };
  h.timers.fire();
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.reader.stop();
});

Deno.test("startOwnConnectionReader: the root page reads over its own connection each interval, and a failed read shows the list as unread", async () => {
  const timers = fakeTimers();
  const visibility = fakeVisibility();
  const views: RootListView[] = [];
  let fail = false;
  let reads = 0;
  const reader = startOwnConnectionReader({
    read: () => {
      reads++;
      return fail ? Promise.reject(new Error("no")) : Promise.resolve(LISTED);
    },
    timers: timers.api,
    visibility: visibility.api,
    onChange: (view) => views.push(view),
  });
  await waitFor(() => views.length === 1, "views.length === 1");
  assertEquals(views[0].kind, "listed");
  fail = true;
  timers.fire();
  await waitFor(() => views.length === 2, "views.length === 2");
  assertEquals(views[1], { kind: "listed", workspaces: null });
  visibility.set(false);
  assertEquals(timers.pending(), []);
  assertEquals(reads, 2);
  reader.stop();
});

Deno.test("startRootWorkspaceReader: a sign-in to the root broadcast while the first check is waiting is not lost", async () => {
  const held = Promise.withResolvers<boolean>();
  const h = harness({ signedIn: false, holdFirstSession: held.promise });
  await waitFor(() => h.calls.session === 1, "first session check sent");
  h.state.signedIn = true;
  h.broadcast("reauthenticated");
  held.resolve(false);
  await waitFor(() => h.sockets.length === 1, "socket opened after the redo");
  assertEquals(h.calls.session, 2);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a sign-out broadcast while a check is waiting is not undone by that check", async () => {
  const held = Promise.withResolvers<boolean>();
  const h = harness({ signedIn: false, holdFirstSession: held.promise });
  await waitFor(() => h.calls.session === 1, "first session check sent");
  h.state.signedIn = false;
  h.broadcast("logout");
  held.resolve(true);
  await waitFor(() => h.calls.session === 2, "check redone");
  await waitFor(() => h.last()?.kind === "sign-in", "still sign-in");
  assertEquals(h.sockets.length, 0);
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a root that does not answer is not asked again while the tab is hidden", async () => {
  const h = harness({ info: null });
  await waitFor(() => h.views.length === 1, "unread shown");
  h.visibility.set(false);
  h.timers.fire();
  assertEquals(h.calls.authInfo, 1);
  assertEquals(h.timers.pending(), [HOST_LIST_INTERVAL_MS]);
  h.visibility.set(true);
  h.timers.fire();
  await waitFor(() => h.calls.authInfo === 2, "asked again once visible");
  h.reader.stop();
});

Deno.test("startConsoleListReader: reads every 5 s while the tab is visible, passes each reply as sent, and null for a failed read", async () => {
  const timers = fakeTimers();
  const visibility = fakeVisibility();
  const replies: unknown[] = [];
  let fail = false;
  let reads = 0;
  const reader = startConsoleListReader({
    read: () => {
      reads++;
      return fail ? Promise.reject(new Error("no")) : Promise.resolve(LISTED);
    },
    timers: timers.api,
    visibility: visibility.api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "replies.length === 1");
  assertEquals(replies[0], LISTED);
  assertEquals(timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  assertEquals(CONSOLE_LIST_INTERVAL_MS, 5_000);
  fail = true;
  timers.fire();
  await waitFor(() => replies.length === 2, "replies.length === 2");
  assertEquals(replies[1], null);
  visibility.set(false);
  assertEquals(timers.pending(), []);
  fail = false;
  visibility.set(true);
  await waitFor(() => replies.length === 3, "replies.length === 3");
  assertEquals(reads, 3);
  reader.stop();
  assertEquals(timers.pending(), []);
});

Deno.test("startConsoleListReader: a reply that lands after stop is dropped", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let answer: (value: unknown) => void = () => {};
  const reader = startConsoleListReader({
    read: () => new Promise((resolve) => (answer = resolve)),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  reader.stop();
  answer(LISTED);
  await Promise.resolve();
  assertEquals(replies, []);
});

Deno.test("startOwnConnectionReader: the switcher's own read stays at the 30 s interval", async () => {
  const timers = fakeTimers();
  const views: RootListView[] = [];
  const reader = startOwnConnectionReader({
    read: () => Promise.resolve(LISTED),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onChange: (view) => views.push(view),
  });
  await waitFor(() => views.length === 1, "views.length === 1");
  assertEquals(timers.pending(), [HOST_LIST_INTERVAL_MS]);
  reader.stop();
});

Deno.test("startRootWorkspaceReader: a console root marks every view it sends, so the switcher can name the root All workspaces", async () => {
  const h = harness({
    info: { mode: "oauth", hostRoot: true, console: true },
  });
  await waitFor(() => h.sockets.length === 1, "h.sockets.length === 1");
  h.sockets[0].open();
  h.sockets[0].reply(LISTED);
  assertEquals(h.last().rootConsole, true);
  assertEquals(h.last().kind, "listed");
  h.reader.stop();
});

Deno.test("startRootWorkspaceReader: a console root's sign-in view is marked too, and a root that is not a console never is", async () => {
  const signIn = harness({
    info: { mode: "oauth", hostRoot: true, console: true },
    signedIn: false,
  });
  await waitFor(() => signIn.views.length === 1, "signIn.views.length === 1");
  assertEquals(signIn.last(), { kind: "sign-in", rootConsole: true });
  signIn.reader.stop();

  const plain = harness({
    info: { mode: "oauth", hostRoot: true },
  });
  await waitFor(() => plain.sockets.length === 1, "plain.sockets.length === 1");
  plain.sockets[0].open();
  plain.sockets[0].reply(LISTED);
  assertEquals("rootConsole" in plain.last(), false);
  plain.reader.stop();
});

Deno.test("startConsoleListReader: a read still unanswered at the next tick counts as failed, and the next tick reads again", () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let reads = 0;
  const reader = startConsoleListReader({
    read: () => {
      reads++;
      return new Promise(() => {});
    },
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  assertEquals(replies, []);
  for (let tick = 0; tick < 10; tick++) timers.fire();
  assertEquals(reads, 11);
  assertEquals(replies, Array(10).fill(null));
  reader.stop();
});

Deno.test("startConsoleListReader: a reply that lands after its read was counted as failed is still shown, if nothing newer was", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  const answers: Array<(value: unknown) => void> = [];
  const reader = startConsoleListReader({
    read: () => new Promise((resolve) => answers.push(resolve)),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  timers.fire();
  assertEquals(replies, [null]);
  answers[0](LISTED);
  await waitFor(() => replies.length === 2, "replies.length === 2");
  assertEquals(replies, [null, LISTED]);
  reader.stop();
});

Deno.test("startConsoleListReader: a reply older than one already shown is dropped", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  const answers: Array<(value: unknown) => void> = [];
  const reader = startConsoleListReader({
    read: () => new Promise((resolve) => answers.push(resolve)),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  timers.fire();
  assertEquals(answers.length, 2);
  const newer = { data: { workspaces: [{ name: "newer" }] } };
  answers[1](newer);
  await waitFor(() => replies.length === 2, "replies.length === 2");
  answers[0](LISTED);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(replies, [null, newer]);
  reader.stop();
});

Deno.test("startConsoleListReader: hurry reads at once and every second until a reply settles it, then every 5 s again", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let answer: unknown = "moving";
  const reader = startConsoleListReader({
    read: () => Promise.resolve(answer),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  reader.hurry("a", (payload) => payload === "settled");
  await waitFor(() => replies.length === 2, "read at once");
  assertEquals(
    timers.pending().sort((a, b) => a - b),
    [CONSOLE_SETTLE_INTERVAL_MS, CONSOLE_SETTLE_LIMIT_MS],
  );
  assertEquals([CONSOLE_SETTLE_INTERVAL_MS, CONSOLE_SETTLE_LIMIT_MS], [
    1_000,
    120_000,
  ]);
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  await waitFor(() => replies.length === 3, "still moving");
  answer = "settled";
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  await waitFor(() => replies.length === 4, "settled");
  assertEquals(replies.at(-1), "settled");
  // the second already set runs once more, then the cadence is 5 s
  assertEquals(timers.pending(), [CONSOLE_SETTLE_INTERVAL_MS]);
  timers.fire();
  await waitFor(() => replies.length === 5, "after settling");
  assertEquals(timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  reader.stop();
});

Deno.test("startConsoleListReader: hurry ends at the settle limit counted from the action, also while the tab is hidden", async () => {
  const timers = fakeTimers();
  const visibility = fakeVisibility();
  const replies: unknown[] = [];
  const reader = startConsoleListReader({
    read: () => Promise.resolve("moving"),
    timers: timers.api,
    visibility: visibility.api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  reader.hurry("a", () => false);
  await waitFor(() => replies.length === 2, "read at once");
  visibility.set(false);
  assertEquals(timers.pending(), [CONSOLE_SETTLE_LIMIT_MS]);
  timers.fireAfter(CONSOLE_SETTLE_LIMIT_MS);
  assertEquals(timers.pending(), []);
  visibility.set(true);
  await waitFor(() => replies.length === 3, "read on coming back");
  assertEquals(timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  reader.stop();
});

Deno.test("startConsoleListReader: a newer hurry replaces an older one of the same name, a failed read settles nothing, and stop clears the limit", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let fail = false;
  const reader = startConsoleListReader({
    read: () => fail ? Promise.reject(new Error("no")) : Promise.resolve("x"),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  fail = true;
  let asked = 0;
  reader.hurry("a", () => {
    asked++;
    return true;
  });
  await waitFor(() => replies.length === 2, "failed read");
  assertEquals(asked, 0, "a failed read is not offered to settled");
  reader.hurry("a", () => false);
  await waitFor(() => replies.length === 3, "second hurry reads");
  assertEquals(
    timers.pending().filter((ms) => ms === CONSOLE_SETTLE_LIMIT_MS).length,
    1,
  );
  reader.stop();
  assertEquals(timers.pending(), []);
});

Deno.test("startConsoleListReader: while hurried, a read still out is waited on at 1 s ticks and counted as failed only after 5 s", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let reads = 0;
  let answer: (payload: unknown) => void = () => {};
  const reader = startConsoleListReader({
    read: () => {
      reads++;
      return reads === 1
        ? Promise.resolve("first")
        : new Promise((resolve) => (answer = resolve));
    },
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  reader.hurry("a", () => false);
  assertEquals(reads, 2);
  for (let tick = 1; tick < 5; tick++) {
    timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
    assertEquals([reads, replies.length], [2, 1], `tick ${tick}`);
  }
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  assertEquals(replies, ["first", null]);
  assertEquals(reads, 3);
  answer("late");
  reader.stop();
});

Deno.test("startConsoleListReader: a slow read answered within 5 s while hurried shows no failure", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let reads = 0;
  let answer: (payload: unknown) => void = () => {};
  const reader = startConsoleListReader({
    read: () => {
      reads++;
      return reads === 1
        ? Promise.resolve("first")
        : new Promise((resolve) => (answer = resolve));
    },
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  reader.hurry("a", () => false);
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  answer("slow");
  await waitFor(() => replies.length === 2, "slow reply");
  assertEquals(replies, ["first", "slow"]);
  reader.stop();
});

Deno.test("startConsoleListReader: several names are watched at once, each to its own end, and reads stay fast until the last", async () => {
  const timers = fakeTimers();
  const replies: unknown[] = [];
  let answer = "none";
  const reader = startConsoleListReader({
    read: () => Promise.resolve(answer),
    timers: timers.api,
    visibility: fakeVisibility().api,
    onReply: (payload) => replies.push(payload),
  });
  await waitFor(() => replies.length === 1, "first read");
  const asked: string[] = [];
  const watch = (name: string) => {
    reader.hurry(name, (payload) => {
      asked.push(name);
      return payload === "both" || payload === name;
    });
  };
  const limits = () =>
    timers.pending().filter((ms) => ms === CONSOLE_SETTLE_LIMIT_MS).length;
  watch("a");
  await waitFor(() => replies.length === 2, "first watch reads");
  watch("b");
  await waitFor(() => replies.length === 3, "second watch reads");
  assertEquals(limits(), 2);

  answer = "a";
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  await waitFor(() => replies.length === 4, "a settles");
  assertEquals(limits(), 1);
  asked.length = 0;
  answer = "both";
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  await waitFor(() => replies.length === 5, "b settles");
  assertEquals(asked, ["b"]);
  assertEquals(limits(), 0);
  timers.fireAfter(CONSOLE_SETTLE_INTERVAL_MS);
  await waitFor(() => replies.length === 6, "after both");
  assertEquals(timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  reader.stop();
});
