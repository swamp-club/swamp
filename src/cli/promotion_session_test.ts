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

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { z } from "zod";
import { hasControlCharacter } from "../domain/control_characters.ts";
import { UserError } from "../domain/errors.ts";
import { PromotionRefusedError } from "../libswamp/workspace/promotion_server.ts";
import {
  CONNECTION_LOST_CODE,
  PromotionSession,
  type PromotionSessionOptions,
  sendPromotionRequest,
} from "./promotion_session.ts";

interface Sent {
  type: string;
  id: string;
  payload?: unknown;
}

const READ = { type: "workflow.search" };
const WRITE = { type: "workflow.create", payload: { name: "w" } };

class FakeSocket {
  readyState: number = WebSocket.CONNECTING;
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: Sent[] = [];
  closedByClient = false;

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    private readonly answer: (socket: FakeSocket, request: Sent) => void,
    refuse?: string,
  ) {
    queueMicrotask(() => {
      if (refuse !== undefined) {
        this.onerror?.(new ErrorEvent("error", { message: refuse }));
        return;
      }
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string): void {
    const request = JSON.parse(data) as Sent;
    this.sent.push(request);
    queueMicrotask(() => this.answer(this, request));
  }

  reply(request: Sent, payload: unknown): void {
    this.onmessage?.({
      data: JSON.stringify({ type: request.type, id: request.id, payload }),
    });
  }

  error(request: Sent, error: unknown): void {
    this.onmessage?.({
      data: JSON.stringify({ type: "error", id: request.id, error }),
    });
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code, reason }));
  }

  close(): void {
    this.closedByClient = true;
    this.readyState = WebSocket.CLOSED;
  }
}

function harness(
  answer: (socket: FakeSocket, request: Sent, opened: number) => void,
  options: Partial<PromotionSessionOptions> & { refuse?: string } = {},
) {
  const sockets: FakeSocket[] = [];
  const tokens: string[] = [];
  const waits: number[] = [];
  const { refuse, ...rest } = options;
  const session = new PromotionSession({
    server: "ws://swamp.test",
    headers: {},
    resolveToken: () => {
      tokens.push(`token-${tokens.length + 1}`);
      return Promise.resolve(tokens.at(-1));
    },
    createSocket: (url, headers) => {
      const opened = sockets.length + 1;
      const socket = new FakeSocket(
        url,
        headers ?? {},
        (s, request) => answer(s, request, opened),
        refuse,
      );
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    log: () => {},
    ...rest,
  });
  return { session, sockets, tokens, waits };
}

async function gzip(text: string): Promise<ArrayBuffer> {
  return await new Response(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
}

Deno.test("PromotionSession: many requests share one socket, one at a time", async () => {
  let inFlight = 0;
  let most = 0;
  const { session, sockets, tokens } = harness((socket, request) => {
    most = Math.max(most, ++inFlight);
    queueMicrotask(() => {
      inFlight--;
      socket.reply(request, { of: request.payload });
    });
  });

  const replies = await Promise.all(
    Array.from(
      { length: 60 },
      (_, n) => session.request({ ...READ, payload: n }),
    ),
  );

  assertEquals(replies, Array.from({ length: 60 }, (_, n) => ({ of: n })));
  assertEquals(sockets.length, 1);
  assertEquals(tokens.length, 1);
  assertEquals(most, 1);
  assertEquals(new Set(sockets[0].sent.map((r) => r.id)).size, 60);
  assertEquals(sockets[0].headers.Authorization, "Bearer token-1");
  assertStringIncludes(sockets[0].url, "compress=gzip");
  await session.close();
  assert(sockets[0].closedByClient);
});

Deno.test("PromotionSession: close then a request opens again with a new token", async () => {
  const { session, sockets } = harness((s, r) => s.reply(r, 1));
  await session.request(READ);
  await session.close();
  await session.request(READ);
  assertEquals(sockets.map((s) => s.headers.Authorization), [
    "Bearer token-1",
    "Bearer token-2",
  ]);
});

Deno.test("PromotionSession: no token sends no Authorization", async () => {
  const { session, sockets } = harness((s, r) => s.reply(r, 1), {
    resolveToken: () => Promise.resolve(undefined),
  });
  await session.request(READ);
  assertEquals(sockets[0].headers, {});
});

Deno.test("PromotionSession: a gzip frame is read, and one followed at once by a close is still the reply", async () => {
  const { session } = harness(async (socket, request) => {
    const data = await gzip(
      JSON.stringify({ type: request.type, id: request.id, payload: "zipped" }),
    );
    socket.onmessage?.({ data });
    socket.serverClose(1001);
  });
  assertEquals(await session.request(WRITE), "zipped");
  const lost = await assertRejects(() => session.request(READ), UserError);
  assertEquals(lost.code, CONNECTION_LOST_CODE);
});

Deno.test("PromotionSession: a text reply followed at once by a close is still the reply", async () => {
  const { session } = harness((socket, request) => {
    socket.reply(request, "done");
    socket.serverClose(1001);
  });
  assertEquals(await session.request(WRITE), "done");
});

Deno.test("PromotionSession: a frame that does not decode ends the session", async () => {
  const { session, sockets } = harness((socket) =>
    socket.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer })
  );
  const error = await assertRejects(() => session.request(READ), UserError);
  assertEquals(error.code, CONNECTION_LOST_CODE);
  assertStringIncludes(error.message, "could not be decoded");
  await assertRejects(() => session.request(READ), UserError);
  assertEquals(sockets.length, 1);
});

Deno.test("PromotionSession: a connection lost in a write says it may have taken effect, in a read does not", async () => {
  for (
    const [request, landed] of [[WRITE, true], [READ, false]] as const
  ) {
    const { session, sockets } = harness((socket) => socket.serverClose(1006));
    const error = await assertRejects(
      () => session.request(request),
      UserError,
    );
    assertEquals(error.code, CONNECTION_LOST_CODE);
    assertEquals(error.message.includes("may have taken effect"), landed);
    assert(!(error instanceof PromotionRefusedError));
    await assertRejects(() => session.request(READ), UserError);
    await session.close();
    await assertRejects(() => session.request(READ), UserError);
    assertEquals(sockets.length, 1, "a lost session never reconnects");
  }
});

Deno.test("PromotionSession: a connection lost between requests is reported by the next", async () => {
  const { session, sockets } = harness((s, r) => s.reply(r, 1));
  await session.request(READ);
  sockets[0].serverClose(4002, "Session expired");
  const error = await assertRejects(() => session.request(WRITE), UserError);
  assertStringIncludes(error.message, "Session expired");
  assert(!error.message.includes("may have taken effect"));
  assertEquals(sockets[0].sent.length, 1);
});

Deno.test("PromotionSession: a request that times out ends the session", async () => {
  const { session, sockets } = harness(() => {}, { timeoutMs: 1 });
  const error = await assertRejects(() => session.request(WRITE), UserError);
  assertStringIncludes(error.message, "Request timed out after 1ms");
  assertStringIncludes(error.message, "may have taken effect");
  assert(sockets[0].closedByClient);
  const next = await assertRejects(() => session.request(READ), UserError);
  assertEquals(next.code, CONNECTION_LOST_CODE);
});

Deno.test("PromotionSession: a frame for another request is ignored", async () => {
  const { session } = harness((socket, request) => {
    socket.reply({ ...request, id: "older" }, "late");
    socket.onmessage?.({ data: "not json" });
    socket.reply(request, "mine");
  });
  assertEquals(await session.request(READ), "mine");
});

Deno.test("PromotionSession: the read that opens the session waits out a restart on a new socket", async () => {
  for (const code of ["draining", "not_ready"]) {
    const { session, sockets, tokens, waits } = harness(
      (socket, request, opened) =>
        opened < 3
          ? socket.error(request, { code, message: "restarting" })
          : socket.reply(request, "up"),
    );
    assertEquals(await session.request(READ), "up");
    assertEquals(sockets.length, 3);
    assertEquals(tokens.length, 3);
    assertEquals(waits.length, 2);
  }
});

Deno.test("PromotionSession: a restart that outlasts the budget is reported with the serve's code", async () => {
  let now = 0;
  const { session } = harness(
    (s, r) => s.error(r, { code: "draining", message: "restarting" }),
    {
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
      restartRetryBudgetMs: 5_000,
    },
  );
  const error = await assertRejects(
    () => session.request(READ),
    PromotionRefusedError,
  );
  assertEquals(error.code, "draining");
  assertStringIncludes(error.message, "after retrying for");
});

Deno.test("PromotionSession: a restart refusal is not retried for a write or on an open session", async () => {
  const write = harness((s, r) =>
    s.error(r, { code: "draining", message: "restarting" })
  );
  const refused = await assertRejects(
    () => write.session.request(WRITE),
    PromotionRefusedError,
  );
  assertEquals(refused.code, "draining");
  assertEquals(write.sockets.length, 1);

  const later = harness((s, r) =>
    s.sent.length === 1
      ? s.reply(r, 1)
      : s.error(r, { code: "draining", message: "restarting" })
  );
  await later.session.request(READ);
  await assertRejects(
    () => later.session.request(READ),
    PromotionRefusedError,
  );
  assertEquals(later.sockets.length, 1);
});

Deno.test("PromotionSession: a close right behind a restart refusal does not end the session retried on a new socket", async () => {
  const { session, sockets } = harness((socket, request, opened) => {
    if (opened > 1) return socket.reply(request, "up");
    socket.error(request, { code: "draining", message: "restarting" });
    socket.serverClose(1001);
  });
  assertEquals(await session.request(READ), "up");
  assertEquals(await session.request(READ), "up");
  assertEquals(sockets.length, 2);
});

Deno.test("PromotionSession: an answer that the request may have run is not a refusal, and stays in flight", async () => {
  for (const inFlight of [true, "true", undefined]) {
    const { session } = harness((s, r) =>
      s.error(r, {
        code: "serve_not_leader",
        message: "it may already have run",
        details: { inFlight },
      })
    );
    const error = await assertRejects(() => session.request(WRITE), UserError);
    assertEquals(error.code, "serve_not_leader");
    assertEquals(error instanceof PromotionRefusedError, inFlight !== true);
    assertEquals("inFlight" in error, inFlight === true);
  }
});

Deno.test("PromotionSession: a refusal keeps the serve's code, and the session goes on", async () => {
  const { session } = harness((s, r) =>
    s.sent.length === 1
      ? s.error(r, { code: "forbidden", message: "no write" })
      : s.reply(r, "ok")
  );
  const error = await assertRejects(
    () => session.request(WRITE),
    PromotionRefusedError,
    "Server reported forbidden: no write",
  );
  assertEquals(error.code, "forbidden");
  assertEquals(await session.request(WRITE), "ok");
});

Deno.test("PromotionSession: a serve's reason, code and close reason are printed without control characters", async () => {
  const { session } = harness((s, r) =>
    s.error(r, {
      code: "bad\x1b[31mcode\x07",
      message: "\x1b]0;title\x07red \x1b[31mtext\x9b2J\r\nnext",
      details: { exceptionType: "\x1b[31mBoom" },
    })
  );
  const refused = await assertRejects(
    () => session.request(WRITE),
    PromotionRefusedError,
  );
  assert(!hasControlCharacter(refused.message), refused.message);
  assert(!hasControlCharacter(refused.code!));
  assert(!refused.message.includes("title"));
  assert(!refused.message.includes("Boom"));

  const closing = harness((s) => s.serverClose(4003, "revoked\x1b[2J"));
  const lost = await assertRejects(
    () => closing.session.request(READ),
    UserError,
  );
  assert(!hasControlCharacter(lost.message));
  assertStringIncludes(lost.message, "revoked");
});

Deno.test("PromotionSession: an error frame it cannot read is a malformed reply", async () => {
  for (const error of [null, {}, { code: 5, message: {} }]) {
    const { session } = harness((s, r) => s.error(r, error));
    const thrown = await assertRejects(
      () => session.request(WRITE),
      UserError,
    );
    assertEquals(thrown.code, "malformed_server_reply");
    assertStringIncludes(thrown.message, "may have taken effect");
  }
});

Deno.test("PromotionSession: a refusal with no code to print says so", async () => {
  const { session } = harness((s, r) =>
    s.error(r, { code: "\x07", message: "no" })
  );
  const error = await assertRejects(
    () => session.request(WRITE),
    PromotionRefusedError,
    "Server reported unknown: no",
  );
  assertEquals(error.code, "unknown");
});

Deno.test("PromotionSession: a request that cannot be written as JSON leaves the session open", async () => {
  const { session, sockets } = harness((s, r) => s.reply(r, "ok"));
  await session.request(READ);
  await assertRejects(
    () => session.request({ ...WRITE, payload: 1n }),
    TypeError,
  );
  assertEquals(await session.request(READ), "ok");
  assertEquals(sockets.length, 1);
});

Deno.test("PromotionSession: a refused upgrade is explained and not retried", async () => {
  const { session, sockets, waits } = harness(() => {}, {
    refuse: "Invalid status code: 429",
  });
  const error = await assertRejects(() => session.request(READ), UserError);
  assertStringIncludes(error.message, "Rate-limited by server");
  assertEquals(sockets.length, 1);
  assertEquals(waits, []);
});

Deno.test("sendPromotionRequest: gives the reply itself, with every key of a definition", async () => {
  const sent = '{"definition":{"b":1,"a":{"__proto__":{"x":1}}},"extra":true}';
  const { session } = harness((s, r) => s.reply(r, JSON.parse(sent)));
  const reply = await sendPromotionRequest(
    session,
    READ,
    z.object({ definition: z.record(z.string(), z.unknown()) }),
  );
  assertEquals(JSON.stringify(reply), sent);
});

Deno.test("sendPromotionRequest: a reply the schema refuses names the request and no control character", async () => {
  const { session } = harness((s, r) => s.reply(r, { "k\x1b[31m": { x: 1 } }));
  const error = await assertRejects(
    () =>
      sendPromotionRequest(
        session,
        WRITE,
        z.record(z.string(), z.object({ x: z.string() })),
      ),
    UserError,
    "answered workflow.create",
  );
  assertInstanceOf(error, UserError);
  assertEquals(error.code, "malformed_server_reply");
  assert(!error.message.includes("\x1b"));
  assertStringIncludes(error.message, "may have taken effect");
});
