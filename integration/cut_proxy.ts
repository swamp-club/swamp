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

export interface CutProxy {
  readonly url: string;
  /**
   * Every connection open now goes silent for good without closing, as when a
   * route dies; later ones work. `lost` says which way bytes stop first: a lost
   * reply still lets the request through.
   */
  cut(
    lost: "request" | "reply",
    options?: { keepControlSockets: boolean },
  ): void;
  /** holds every reply, as a stalled serve does, until the returned call */
  holdReplies(): () => void;
  /** while true, a new connection is cut as soon as it carries a request */
  loseNewRequests: boolean;
  /** how a new connection fares; `ignore` accepts it and never answers */
  newConnections: "serve" | "close" | "ignore" | "limit";
  /** requests sent into a cut connection, its control sockets left out */
  lostRequests(): number;
  dataRequests(): number;
  close(): Promise<void>;
}

/** a TCP proxy to `target`, a ws:// or http:// address on this host */
export function startCutProxy(target: string): CutProxy {
  const { port, protocol } = new URL(target);
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const connections = new Set<{
    conns: Deno.TcpConn[];
    lost?: "request" | "reply";
    controlSocket: boolean;
  }>();
  let lostRequests = 0;
  let dataRequests = 0;
  let held: Promise<void> | undefined;

  const ignored = new Set<Deno.TcpConn>();
  const refuse = async (
    client: Deno.TcpConn,
    how: "close" | "ignore" | "limit",
  ) => {
    if (how === "ignore") return void ignored.add(client);
    if (how === "limit") {
      await client.read(new Uint8Array(64 * 1024));
      await client.write(
        new TextEncoder().encode(
          "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 7\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ),
      );
    }
    closeQuietly(client);
  };

  const serve = async (client: Deno.TcpConn) => {
    if (proxy.newConnections !== "serve") {
      return await refuse(client, proxy.newConnections);
    }
    const upstream = await Deno.connect({
      hostname: "127.0.0.1",
      port: Number(port),
    });
    const connection: typeof connections extends Set<infer C> ? C : never = {
      conns: [client, upstream],
      controlSocket: false,
    };
    connections.add(connection);
    let first = true;
    const pump = async (
      from: Deno.TcpConn,
      to: Deno.TcpConn,
      way: "request" | "reply",
    ) => {
      const buffer = new Uint8Array(64 * 1024);
      while (true) {
        const read = await from.read(buffer);
        if (read === null) break;
        const chunk = buffer.slice(0, read);
        if (way === "request") {
          if (first) {
            connection.controlSocket = /upgrade: *websocket/i.test(
              new TextDecoder().decode(chunk),
            );
            first = false;
            if (proxy.loseNewRequests && !connection.controlSocket) {
              connection.lost = "reply";
            }
          }
          // a request's body may come in later chunks than its head
          if (
            !connection.controlSocket &&
            /^(GET|POST|DELETE) /.test(new TextDecoder().decode(chunk))
          ) {
            dataRequests++;
            if (connection.lost !== undefined) lostRequests++;
          }
        }
        if (way === "reply") await held;
        if (connection.lost === way) continue;
        for (let sent = 0; sent < chunk.length;) {
          sent += await to.write(chunk.subarray(sent));
        }
      }
      // a cut connection says nothing, not even that one end has left
      if (connection.lost === undefined) await to.closeWrite();
    };
    await Promise.allSettled([
      pump(client, upstream, "request"),
      pump(upstream, client, "reply"),
    ]);
    for (const conn of connection.conns) closeQuietly(conn);
    connections.delete(connection);
  };

  const accepting = (async () => {
    for await (const client of listener) serve(client).catch(() => {});
  })();

  const proxy: CutProxy = {
    loseNewRequests: false,
    newConnections: "serve",
    url: `${protocol}//127.0.0.1:${listener.addr.port}`,
    cut: (lost, options) => {
      for (const connection of connections) {
        if (options?.keepControlSockets && connection.controlSocket) continue;
        connection.lost = lost;
      }
    },
    holdReplies: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return resolve;
    },
    lostRequests: () => lostRequests,
    dataRequests: () => dataRequests,
    close: async () => {
      listener.close();
      for (const { conns } of connections) conns.forEach(closeQuietly);
      ignored.forEach(closeQuietly);
      await accepting;
    },
  };
  return proxy;
}

function closeQuietly(conn: Deno.TcpConn): void {
  try {
    conn.close();
  } catch {
    // Already closed.
  }
}
