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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { runUnderProxy } from "./proxy_env_harness.ts";

const FIXTURE = fromFileUrl(
  new URL("./serve_host_proxy_env_fixture.ts", import.meta.url),
);

interface FixtureResult {
  readonly control: string;
  readonly forwarded: { readonly status: number; readonly body: string };
  readonly relayed: string;
  readonly refused: string;
}

const runHost = (proxyPort: number) =>
  runUnderProxy<FixtureResult>(FIXTURE, proxyPort);

function assertReached(result: FixtureResult): void {
  assertEquals(result.forwarded, { status: 200, body: "child /page" });
  assertEquals(result.relayed, "echo hi");
  assertStringIncludes(result.refused, "Invalid status code: 403");
}

Deno.test("serve host: with the proxy variables naming a closed port, a workspace reaches ready and answers HTTP and WebSockets", async () => {
  const closed = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = closed.addr;
  closed.close();
  const result = await runHost(port);
  assertEquals(result.control, "failed", "the proxy variables took effect");
  assertReached(result);
});

Deno.test("serve host: with the proxy variables naming a live proxy, no request to a workspace's child reaches the proxy", async () => {
  const seen: string[] = [];
  const server = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const refuse = async (conn: Deno.Conn): Promise<void> => {
    using _ = conn;
    const head = new Uint8Array(4_096);
    const read = await conn.read(head) ?? 0;
    seen.push(new TextDecoder().decode(head.subarray(0, read)).split("\r")[0]);
    await conn.write(
      new TextEncoder().encode(
        "HTTP/1.1 418 Proxy\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
      ),
    );
  };
  const proxying = (async () => {
    for await (const conn of server) await refuse(conn).catch(() => {});
  })();
  try {
    const result = await runHost(server.addr.port);
    assertEquals(result.control, "answered 418");
    assertReached(result);
  } finally {
    server.close();
    await proxying;
  }
  // the child's own Deno may ask the proxy for npm's registry on a cold cache
  const toLoopback = seen.filter((line) => line.includes("127.0.0.1"));
  assertEquals(toLoopback.length, 1, seen.join("\n"));
  assertStringIncludes(toLoopback[0], "/control");
});
