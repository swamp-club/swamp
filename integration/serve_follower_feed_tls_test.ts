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

import { assert, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { FollowerFeed } from "../src/serve/follower_feed.ts";
import { hostedFollowerGivesUp } from "../src/serve/follower_ready.ts";
import { LeaderLink } from "../src/serve/leader_link.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  TEST_CA_PEM,
  TEST_LOCALHOST_CERT_PEM,
  TEST_LOCALHOST_KEY_PEM,
} from "./serve_host_tls_fixture.ts";

await initializeLogging({});

async function withTlsFeed(
  caCerts: readonly string[] | undefined,
  fn: (
    feed: FollowerFeed,
    leader: Parameters<FollowerFeed["follow"]>[0],
    fresh: () => number,
  ) => Promise<void>,
): Promise<void> {
  await using server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    cert: TEST_LOCALHOST_CERT_PEM,
    key: TEST_LOCALHOST_KEY_PEM,
    onListen: () => {},
  }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (event) => {
      const { id } = JSON.parse(event.data);
      socket.send(JSON.stringify({
        type: "commits.subscribe",
        id,
        payload: { changes: [], cursor: 0, head: 0, done: false },
      }));
    };
    return response;
  });
  const leader = {
    instanceId: "leader-1",
    fence: 1,
    address: `https://localhost:${server.addr.port}`,
    since: "2026-10-29T12:00:00.000Z",
  };
  const link = new LeaderLink({
    leader: () => leader,
    ...(caCerts === undefined ? {} : { caCerts }),
  });
  let fresh = 0;
  const feed = new FollowerFeed({
    link,
    peerToken: () => Promise.resolve("swamp-peer.k"),
    copyCursor: () => 0,
    apply: () => Promise.resolve(),
    onFresh: () => fresh++,
  });
  try {
    feed.follow(leader);
    await fn(feed, leader, () => fresh);
  } finally {
    await feed.stop();
    link.close();
  }
}

Deno.test({
  name:
    "follower feed over TLS: the socket trusts the CA certificates the leader link was given",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    withTlsFeed([TEST_CA_PEM], async (feed, leader, fresh) => {
      await waitFor(() => fresh() > 0, "the first frame");
      assert(feed.current(leader));
    }),
});

Deno.test({
  name:
    "follower feed over TLS: a leader certificate from an untrusted CA is named as the failure",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: () =>
    withTlsFeed(undefined, async (feed, leader) => {
      await waitFor(
        () => feed.describeCatchUp().lastFailure !== null,
        "the failure",
      );
      assertStringIncludes(feed.staleReason(leader) ?? "", "UnknownIssuer");
      const why = hostedFollowerGivesUp(
        feed.describeCatchUp(),
        leader?.address,
      );
      assertStringIncludes(why ?? "", "UnknownIssuer");
      assertStringIncludes(why ?? "", "https://localhost:");
    }),
});
