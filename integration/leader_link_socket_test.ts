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
import { startCutProxy } from "./cut_proxy.ts";
import { LeaderLink } from "../src/serve/leader_link.ts";

Deno.test("LeaderLink.renewClients: a client carrying an open socket is closed once that socket ends", async () => {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => Deno.upgradeWebSocket(req).response,
  );
  let closed = 0;
  const forwarder = new LeaderLink({
    leader: () => ({
      instanceId: "leader",
      fence: 1,
      since: "2026-10-29T00:00:00.000Z",
      address: `http://127.0.0.1:${server.addr.port}`,
    }),
    createClient: () => {
      const client = Deno.createHttpClient({});
      const close = client.close.bind(client);
      client.close = () => {
        closed++;
        close();
      };
      return client;
    },
  });
  try {
    const { socket } = forwarder.openSocket("/", {})!;
    await waitFor(() => socket.readyState === WebSocket.OPEN, "socket open");
    forwarder.renewClients();
    assertEquals(closed, 0);
    socket.close();
    await waitFor(() => closed === 1, "the client closed with its socket");
  } finally {
    forwarder.close();
    await server.shutdown();
  }
});

Deno.test("LeaderLink.leaderNamed: a socket to a leader that went silent ends at once when another serve leads (swamp-club#6444)", async () => {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => Deno.upgradeWebSocket(req).response,
  );
  const proxy = startCutProxy(`http://127.0.0.1:${server.addr.port}`);
  const link = new LeaderLink({
    leader: () => ({
      instanceId: "leader",
      fence: 1,
      since: "2026-10-29T00:00:00.000Z",
      address: proxy.url,
    }),
  });
  try {
    let ended = 0;
    const { socket } = link.openSocket("/", {}, () => ended++)!;
    await waitFor(() => socket.readyState === WebSocket.OPEN, "socket open");
    proxy.cut("reply");
    link.leaderNamed("leader");
    assertEquals(ended, 0);
    link.leaderNamed("other");
    assertEquals(ended, 1);
    link.leaderNamed("other");
    assertEquals(ended, 1);
    link.openSocket("/", {}, () => ended++);
    link.abortForwards();
    assertEquals(ended, 2);
  } finally {
    link.close();
    await proxy.close();
    await server.shutdown();
  }
});
