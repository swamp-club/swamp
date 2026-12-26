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
import { configure, type LogRecord } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  FollowerForwarder,
  isFinalFrame,
  isRpcFrame,
} from "./follower_forwarder.ts";
import type { LeaderLink } from "./leader_link.ts";

Deno.test("isFinalFrame: errors, done frames and plain replies end a request; events and more-to-come replies do not", () => {
  assert(isFinalFrame({ type: "error", id: "1" }, "workflow.run"));
  assert(isFinalFrame({ type: "done", id: "1" }, "workflow.run"));
  assert(!isFinalFrame({ type: "event", id: "1" }, "workflow.run"));
  assert(
    isFinalFrame({ type: "vault.put", id: "1", payload: {} }, "vault.put"),
  );
  assert(
    !isFinalFrame(
      { type: "audit.export", id: "1", payload: { done: false } },
      "audit.export",
    ),
  );
  assert(
    isFinalFrame(
      { type: "audit.export", id: "1", payload: { done: true } },
      "audit.export",
    ),
  );
  assert(!isFinalFrame({ type: "other", id: "1" }, "vault.put"));
  assert(isFinalFrame({ type: "run.elsewhere", id: "1" }, "run.attach"));
  assert(isFinalFrame({ type: "run.interrupted", id: "1" }, "run.attach"));
  assert(!isFinalFrame({ type: "run.attached", id: "1" }, "run.attach"));
});

Deno.test("isRpcFrame: only a worker's rpc.* frames", () => {
  assert(isRpcFrame(JSON.stringify({ type: "rpc.request", id: "1" })));
  assert(!isRpcFrame(JSON.stringify({ type: "workflow.run", id: "1" })));
  assert(!isRpcFrame(JSON.stringify({ type: "x", note: '"rpc.' })));
  assert(!isRpcFrame("not json"));
});

Deno.test("FollowerForwarder: a relayed reply over the frame limit reaches the client as frame_too_large", async () => {
  const toClient: string[] = [];
  const client = new EventTarget() as EventTarget & {
    readyState: number;
    send: (data: string) => void;
  };
  client.readyState = WebSocket.OPEN;
  client.send = (data) => toClient.push(data);
  const upstream = {
    readyState: WebSocket.OPEN,
    binaryType: "blob",
    send: () => {},
    close: () => {},
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
  };
  const link = {
    openSocket: () => ({ socket: upstream, leader: {} }),
  } as unknown as LeaderLink;
  const forwarder = new FollowerForwarder(
    client as unknown as WebSocket,
    link,
    { headers: {}, pathAndQuery: "/" },
  );
  const requestId = crypto.randomUUID();
  const done = Promise.withResolvers<void>();

  forwarder.forward(
    requestId,
    "data.get",
    JSON.stringify({ type: "data.get", id: requestId }),
    new AbortController().signal,
    () => done.resolve(),
  );
  upstream.onmessage?.({
    data: JSON.stringify({
      type: "data.get",
      id: requestId,
      payload: { data: { content: "x".repeat(64 * 1024 * 1024) } },
    }),
  });
  await done.promise;
  upstream.onmessage?.({
    data: JSON.stringify({ type: "done", id: requestId }),
  });

  assertEquals(toClient.length, 1);
  const reply = JSON.parse(toClient[0]);
  assertEquals([reply.type, reply.id, reply.error.code], [
    "error",
    requestId,
    "frame_too_large",
  ]);
});

Deno.test("FollowerForwarder: a socket to the leader that fails logs why, tells the client only serve_not_leader, and logs nothing once the client left", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "follower-forwarder"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
    ],
    reset: true,
  });
  try {
    const cause = "invalid peer certificate: UnknownIssuer";
    const toClient: string[] = [];
    const client = Object.assign(new EventTarget(), {
      readyState: WebSocket.OPEN as number,
      send: (data: string) => toClient.push(data),
    });
    const upstreams: {
      onopen: (() => void) | null;
      onerror: ((event: Event) => void) | null;
      onclose: ((event: CloseEvent) => void) | null;
    }[] = [];
    const link = {
      leader: () => undefined,
      openSocket: () => {
        const socket = {
          readyState: WebSocket.CONNECTING as number,
          binaryType: "blob",
          send: () => {},
          close: () => {},
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        };
        upstreams.push(socket);
        return { socket, leader: {} };
      },
    } as unknown as LeaderLink;
    const forwarder = new FollowerForwarder(
      client as unknown as WebSocket,
      link,
      { headers: {}, pathAndQuery: "/" },
    );
    const forward = () => {
      const id = crypto.randomUUID();
      const done = Promise.withResolvers<void>();
      forwarder.forward(
        id,
        "data.get",
        JSON.stringify({ type: "data.get", id }),
        new AbortController().signal,
        () => done.resolve(),
      );
      return done.promise;
    };
    const fail = (upstream: typeof upstreams[number]) => {
      upstream.onerror?.(new ErrorEvent("error", { message: cause }));
      upstream.onclose?.(new CloseEvent("close", { code: 0 }));
    };
    const logged = () =>
      records.map((record) => record.message.map(String).join(""));

    const first = forward();
    fail(upstreams[0]);
    await first;
    assertEquals(logged(), [`Opening a socket to the leader failed: ${cause}`]);
    assertEquals(JSON.parse(toClient[0]).error.code, "serve_not_leader");
    assert(!toClient[0].includes(cause));

    const second = forward();
    upstreams[1].onopen?.();
    fail(upstreams[1]);
    await second;
    assertEquals(logged().slice(1), [
      `The socket to the leader failed: ${cause}`,
    ]);

    void forward();
    forwarder.close();
    upstreams[2].onerror?.(new ErrorEvent("error", { message: cause }));
    assertEquals(logged().length, 2);
  } finally {
    await initializeLogging({ _reset: true });
  }
});

Deno.test("FollowerForwarder: a relayed worker's end renews the connections to the leader, and a client's does not (swamp-club#6430)", () => {
  for (const relayed of [true, false]) {
    let renewed = 0;
    const link = {
      openSocket: () => ({
        socket: { readyState: WebSocket.OPEN, send: () => {}, close: () => {} },
        leader: {},
      }),
      renewClients: () => renewed++,
    } as unknown as LeaderLink;
    const client = Object.assign(new EventTarget(), {
      readyState: WebSocket.OPEN,
      send: () => {},
    });
    const forwarder = new FollowerForwarder(
      client as unknown as WebSocket,
      link,
      { headers: {}, pathAndQuery: "/" },
    );
    if (relayed) forwarder.relay("{}");
    client.dispatchEvent(new Event("close"));
    assertEquals(renewed, relayed ? 1 : 0);
  }
});

Deno.test("FollowerForwarder: a changed leader fails what waits on the old one at once, and the old socket's late close spares newer requests (swamp-club#6444)", async () => {
  const toClient: { id: string; type: string }[] = [];
  const client = Object.assign(new EventTarget(), {
    readyState: WebSocket.OPEN,
    send: (data: string) => toClient.push(JSON.parse(data)),
  });
  const sockets: {
    onclose: ((event: CloseEvent) => void) | null;
    close: () => void;
  }[] = [];
  const changed: (() => void)[] = [];
  const link = {
    leader: () => undefined,
    openSocket: (_path: string, _headers: unknown, onChange: () => void) => {
      const socket = {
        readyState: WebSocket.OPEN,
        send: () => {},
        // a frozen peer never lets the close finish
        close: () => {},
        onopen: null as (() => void) | null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      sockets.push(socket);
      changed.push(onChange);
      return { socket, leader: {} };
    },
  } as unknown as LeaderLink;
  const forwarder = new FollowerForwarder(
    client as unknown as WebSocket,
    link,
    { headers: {}, pathAndQuery: "/" },
  );
  const forward = (id: string) => {
    const done = Promise.withResolvers<void>();
    forwarder.forward(
      id,
      "workflow.run",
      JSON.stringify({ type: "workflow.run", id }),
      new AbortController().signal,
      () => done.resolve(),
    );
    return done.promise;
  };
  const first = forward("first");
  const lateClose = sockets[0].onclose!;
  changed[0]();
  await first;
  assertEquals(toClient.map((f) => [f.type, f.id]), [["error", "first"]]);
  assertEquals(sockets[0].onclose, null);

  forward("second");
  assertEquals(sockets.length, 2);
  sockets[0].onclose?.(new CloseEvent("close"));
  assertEquals(toClient.length, 1);
  assertEquals(typeof lateClose, "function");
});
