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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  LITESTREAM_TIMEOUT_SLACK_S,
  LitestreamControlError,
  parseResponse,
  unixLitestreamControl,
} from "./litestream_control_client.ts";

const UNIX = Deno.build.os !== "windows";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  // short: macOS caps a socket path at 104 bytes, and TMPDIR can be long
  const dir = await Deno.makeTempDir({ prefix: "l" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function withServer(
  answer: (request: string) => string | undefined,
  fn: (socket: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const socket = join(dir, "ls.sock");
    const listener = Deno.listen({ transport: "unix", path: socket });
    const open: Deno.Conn[] = [];
    const serving = (async () => {
      for await (const conn of listener) {
        open.push(conn);
        // a close with the body unread resets the client before it reads the answer
        const reply = answer(await readRequest(conn));
        if (reply === undefined) continue;
        await conn.write(new TextEncoder().encode(reply)).catch(() => {});
        try {
          conn.close();
        } catch {
          // Closed by the client.
        }
      }
    })();
    try {
      await fn(socket);
    } finally {
      listener.close();
      for (const conn of open) {
        try {
          conn.close();
        } catch {
          // Closed already.
        }
      }
      await serving.catch(() => {});
    }
  });
}

async function readRequest(conn: Deno.Conn): Promise<string> {
  const decoder = new TextDecoder();
  const buffer = new Uint8Array(4096);
  let received = new Uint8Array(0);
  while (true) {
    const n = await conn.read(buffer).catch(() => null);
    if (n === null) break;
    const next = new Uint8Array(received.length + n);
    next.set(received);
    next.set(buffer.subarray(0, n), received.length);
    received = next;
    const text = decoder.decode(received);
    const headEnd = text.indexOf("\r\n\r\n");
    if (headEnd < 0) continue;
    const length = Number(/Content-Length: (\d+)/i.exec(text)?.[1] ?? 0);
    const headBytes = new TextEncoder().encode(text.slice(0, headEnd + 4));
    if (received.length >= headBytes.length + length) break;
  }
  return decoder.decode(received);
}

function json(status: number, body: unknown): string {
  const text = JSON.stringify(body);
  return `HTTP/1.1 ${status} X\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${text.length}\r\nConnection: close\r\n\r\n${text}`;
}

Deno.test({
  name:
    "unixLitestreamControl.sync: posts the path with wait and returns the answer",
  ignore: !UNIX,
  async fn() {
    let seen = "";
    await withServer((request) => {
      seen = request;
      return json(200, { status: "synced", txid: 3, replicated_txid: 3 });
    }, async (socket) => {
      const answer = await unixLitestreamControl.sync(
        socket,
        "/db/commits.db",
        5_000,
      );
      assertEquals(answer.status, "synced");
      assertEquals(answer.replicated_txid, 3);
    });
    const body = JSON.parse(seen.slice(seen.indexOf("\r\n\r\n") + 4));
    // Litestream's wait outlasts the client's 5 s deadline, so a slow upload
    // ends as a client timeout, never as Litestream's own error answer
    assertEquals(body, {
      path: "/db/commits.db",
      wait: true,
      timeout: 5 + LITESTREAM_TIMEOUT_SLACK_S,
    });
    assertEquals(seen.startsWith("POST /sync HTTP/1.1"), true);
  },
});

Deno.test({
  name: "unixLitestreamControl.info: reads the pid and version",
  ignore: !UNIX,
  async fn() {
    await withServer(
      () => json(200, { version: "0.5.17", pid: 42 }),
      async (socket) => {
        assertEquals(await unixLitestreamControl.info(socket, 5_000), {
          version: "0.5.17",
          pid: 42,
        });
      },
    );
  },
});

Deno.test({
  name: "unixLitestreamControl.sync: an error answer is a definite failure",
  ignore: !UNIX,
  async fn() {
    await withServer(
      () => json(404, { error: "database not found" }),
      async (socket) => {
        const error = await assertRejects(
          () => unixLitestreamControl.sync(socket, "/db", 5_000),
          LitestreamControlError,
          "database not found",
        );
        assertEquals(error.timedOut, false);
        assertEquals(error.sidecarError, "database not found");
      },
    );
  },
});

Deno.test({
  name:
    "unixLitestreamControl.info: a socket that never answers fails at the deadline",
  ignore: !UNIX,
  async fn() {
    await withServer(() => undefined, async (socket) => {
      const error = await assertRejects(
        () => unixLitestreamControl.info(socket, 100),
        LitestreamControlError,
      );
      assertEquals(error.timedOut, true);
    });
  },
});

Deno.test({
  name: "unixLitestreamControl.info: a missing socket is a definite failure",
  ignore: !UNIX,
  async fn() {
    await withTempDir(async (dir) => {
      const error = await assertRejects(
        () => unixLitestreamControl.info(join(dir, "none.sock"), 1_000),
        LitestreamControlError,
      );
      assertEquals(error.timedOut, false);
    });
  },
});

Deno.test({
  name:
    "unixLitestreamControl.sync: a sidecar that closes without answering is a definite failure, as a missing socket is",
  ignore: !UNIX,
  async fn() {
    await withTempDir(async (dir) => {
      const socket = join(dir, "ls.sock");
      const listener = Deno.listen({ transport: "unix", path: socket });
      const serving = (async () => {
        const conn = await listener.accept();
        await conn.read(new Uint8Array(4096)).catch(() => null);
        conn.close();
      })();
      try {
        const error = await assertRejects(
          () => unixLitestreamControl.sync(socket, "/db", 5_000),
          LitestreamControlError,
          "the control response has no headers",
        );
        assertEquals(error.timedOut, false);
      } finally {
        listener.close();
        await serving.catch(() => {});
      }
    });
  },
});

Deno.test({
  name:
    "unixLitestreamControl.info: a symlink in place of the socket is refused",
  ignore: !UNIX,
  async fn() {
    await withServer(() => json(200, {}), async (socket) => {
      const link = `${socket}.link`;
      await Deno.symlink(socket, link, { type: "file" });
      await assertRejects(
        () => unixLitestreamControl.info(link, 1_000),
        LitestreamControlError,
        "not this user's",
      );
    });
  },
});

Deno.test("parseResponse: reads a chunked body", () => {
  const body = '{"status":"no_change"}';
  const raw = `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n` +
    `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;
  assertEquals(parseResponse(new TextEncoder().encode(raw)), {
    status: 200,
    body: { status: "no_change" },
  });
});

Deno.test("parseResponse: rejects a response without headers or JSON", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  assertEquals(parseResponse(bytes("HTTP/1.1 204 No\r\n\r\n")).status, 204);
  try {
    parseResponse(bytes("garbage"));
    throw new Error("expected a failure");
  } catch (error) {
    assertEquals(error instanceof LitestreamControlError, true);
  }
  try {
    parseResponse(bytes("HTTP/1.1 200 OK\r\n\r\nnot json"));
    throw new Error("expected a failure");
  } catch (error) {
    assertEquals(error instanceof LitestreamControlError, true);
  }
});

Deno.test("parseResponse: dechunks by bytes, so non-ASCII text survives", () => {
  const body = new TextEncoder().encode(
    '{"error":"database not found: /tmp/caf\u00e9.db"}',
  );
  const head = new TextEncoder().encode(
    `HTTP/1.1 404 X\r\nTransfer-Encoding: chunked\r\n\r\n${
      body.length.toString(16)
    }\r\n`,
  );
  const tail = new TextEncoder().encode("\r\n0\r\n\r\n");
  const raw = new Uint8Array(head.length + body.length + tail.length);
  raw.set(head);
  raw.set(body, head.length);
  raw.set(tail, head.length + body.length);
  assertEquals(parseResponse(raw).body, {
    error: "database not found: /tmp/caf\u00e9.db",
  });
});

Deno.test({
  name:
    "unixLitestreamControl.sync: a signal aborted mid-request ends the wait as a definite failure carrying its reason (swamp-club#3802)",
  ignore: !UNIX,
  async fn() {
    const controller = new AbortController();
    const reason = new Error("the datastore's storage could not be reached");
    await withServer(
      () => {
        controller.abort(reason);
        return undefined;
      },
      async (socket) => {
        const error = await assertRejects(
          () =>
            unixLitestreamControl.sync(
              socket,
              "/db",
              60_000,
              controller.signal,
            ),
          LitestreamControlError,
          "was given up",
        );
        assertEquals(error.timedOut, false);
        assertEquals(error.cause, reason);
      },
    );
  },
});

Deno.test({
  name:
    "unixLitestreamControl.sync: an already aborted signal rejects before connecting (swamp-club#3802)",
  ignore: !UNIX,
  async fn() {
    let connections = 0;
    await withServer(
      () => {
        connections++;
        return json(200, { replicated_txid: "0000000000000001" });
      },
      async (socket) => {
        const controller = new AbortController();
        controller.abort(new Error("cut off"));
        await assertRejects(() =>
          unixLitestreamControl.sync(socket, "/db", 5_000, controller.signal)
        );
        assertEquals(connections, 0);
      },
    );
  },
});
