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
  TEST_LOCALHOST_CERT_PEM,
  TEST_LOCALHOST_KEY_PEM,
} from "./serve_host_tls_fixture.ts";

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly httpVersion: string;
  readonly connection: number;
}

export type Handler = (
  req: Request,
  body: Uint8Array,
) => Response | Promise<Response>;

export interface Server extends AsyncDisposable {
  readonly url: string;
  readonly seen: Seen[];
  /** connections by negotiated protocol, and how many are still open */
  readonly connections: { h1: number; h2: number; open: number };
}

// a TLS front offers h2 and http/1.1 over ALPN, as serve's listener does, and
// records each connection's protocol before piping it to a cleartext Deno.serve
export function startServer(handler: Handler): Server {
  const seen: Seen[] = [];
  const connections = { h1: 0, h2: 0, open: 0 };
  // the backend sees each front connection as its own client port
  const fronts = new Map<number, { id: number; httpVersion: string }>();
  let next = 0;
  const backend = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, async (req, info) => {
    const body = new Uint8Array(await req.arrayBuffer());
    const front = fronts.get(info.remoteAddr.port);
    seen.push({
      method: req.method,
      path: new URL(req.url).pathname,
      httpVersion: front?.httpVersion ?? "unknown",
      connection: front?.id ?? -1,
    });
    return await handler(req, body);
  });
  const listener = Deno.listenTls({
    hostname: "127.0.0.1",
    port: 0,
    cert: TEST_LOCALHOST_CERT_PEM,
    key: TEST_LOCALHOST_KEY_PEM,
    alpnProtocols: ["h2", "http/1.1"],
  });
  const open = new Set<Deno.Conn>();
  const pumps = new Set<Promise<void>>();
  const relay = async (tls: Deno.TlsConn): Promise<void> => {
    connections.open++;
    let up: Deno.TcpConn | undefined;
    try {
      const { alpnProtocol } = await tls.handshake();
      const httpVersion = alpnProtocol === "h2" ? "2.0" : "1.1";
      if (httpVersion === "2.0") connections.h2++;
      else connections.h1++;
      up = await Deno.connect({
        hostname: "127.0.0.1",
        port: backend.addr.port,
      });
      fronts.set(up.localAddr.port, { id: next++, httpVersion });
      open.add(up);
      // either side ending ends the connection, so neither leg waits on the other
      await Promise.race([
        tls.readable.pipeTo(up.writable),
        up.readable.pipeTo(tls.writable),
      ]).catch(() => {});
    } catch {
      // a client that hangs up mid-handshake leaves nothing to relay
    } finally {
      for (const conn of [tls, up]) {
        if (conn === undefined) continue;
        open.delete(conn);
        try {
          conn.close();
        } catch {
          // already closed by the pipe that ended
        }
      }
      connections.open--;
    }
  };
  const accepting = (async () => {
    for await (const tls of listener) {
      open.add(tls);
      const pump = relay(tls);
      pumps.add(pump);
    }
  })().catch(() => {});
  return {
    url: `https://localhost:${listener.addr.port}`,
    seen,
    connections,
    async [Symbol.asyncDispose]() {
      listener.close();
      await accepting;
      for (const conn of open) {
        try {
          conn.close();
        } catch {
          // already closed by its relay
        }
      }
      await Promise.allSettled([...pumps]);
      await backend.shutdown();
    },
  };
}
