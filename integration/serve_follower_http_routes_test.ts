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
import type { ServeLeader } from "../src/domain/datastore_v3/serve_leader.ts";
import type { FollowerGate } from "../src/serve/follower_requests.ts";
import {
  dataPlaneOnFollower,
  forwardDeviceTokenPoll,
  refuseExchangeOnFollower,
} from "../src/serve/follower_http_routes.ts";
import { LeaderLink } from "../src/serve/leader_link.ts";

/** a leader that records what reaches it and answers 200 */
async function withLeader(
  fn: (leader: ServeLeader, seen: string[]) => Promise<void>,
): Promise<void> {
  const seen: string[] = [];
  const http = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (req) => {
      seen.push(
        `${req.method} ${new URL(req.url).pathname} ${await req.text()}`,
      );
      return Response.json({ token: "minted" });
    },
  );
  try {
    await fn({
      instanceId: "leader-1",
      fence: 1,
      address: `http://127.0.0.1:${http.addr.port}`,
      since: "2026-12-10T00:00:00.000Z",
    }, seen);
  } finally {
    await http.shutdown();
  }
}

function follower(leader: () => ServeLeader | undefined) {
  const followerGate: FollowerGate = {
    role: "follower",
    leader,
    isStale: () => false,
  };
  return { followerGate, leaderLink: new LeaderLink({ leader }) };
}

function post(path: string, body = '{"deviceCode":"d-1"}'): Request {
  return new Request(`http://follower.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

for (const path of ["/auth/device/token", "/auth/dashboard/device/token"]) {
  Deno.test(`follower routes: a device-flow poll to ${path} on a follower reaches the leader untouched`, async () => {
    await withLeader(async (leader, seen) => {
      const ctx = follower(() => leader);
      try {
        const reply = await forwardDeviceTokenPoll(post(path), ctx, "10.0.0.1");
        assertEquals(reply?.status, 200);
        assertEquals(await reply?.json(), { token: "minted" });
        assertEquals(seen, [`POST ${path} {"deviceCode":"d-1"}`]);
      } finally {
        ctx.leaderLink.close();
      }
    });
  });
}

Deno.test("follower routes: a device-flow poll with no leader to reach is a retryable serve_not_leader, never a 500", async () => {
  const ctx = follower(() => undefined);
  try {
    const reply = await forwardDeviceTokenPoll(
      post("/auth/device/token"),
      ctx,
      "10.0.0.1",
    );
    assertEquals(reply?.status, 503);
    assertEquals((await reply?.json()).code, "serve_not_leader");
  } finally {
    ctx.leaderLink.close();
  }
});

Deno.test("follower routes: a leader answers its own device-flow poll", () => {
  const leaderGate: FollowerGate = {
    role: "leader",
    leader: () => undefined,
    isStale: () => false,
  };
  assertEquals(
    forwardDeviceTokenPoll(post("/auth/device/token"), {
      followerGate: leaderGate,
    }, "10.0.0.1"),
    undefined,
  );
});

Deno.test("follower routes: a follower refuses the sign-in exchange as serve_not_leader before its code is spent, and a leader takes it", async () => {
  const refused = refuseExchangeOnFollower({
    role: "follower",
    leader: () => undefined,
    isStale: () => false,
  });
  assertEquals(refused?.status, 503);
  const body = await refused?.json();
  assertEquals(body.code, "serve_not_leader");
  assertEquals("leader" in body, false);
  assertEquals(
    refuseExchangeOnFollower({
      role: "leader",
      leader: () => undefined,
      isStale: () => false,
    }),
    undefined,
  );
});

Deno.test("follower routes: a data-plane write on a follower that knows no leader is refused, and a read stays local", async () => {
  const link = new LeaderLink({ leader: () => undefined });
  try {
    const write = await dataPlaneOnFollower(
      new Request("http://follower.test/data/x", {
        method: "POST",
        body: "{}",
      }),
      link,
      "10.0.0.1",
    );
    assertEquals(write?.status, 503);
    assertEquals((await write?.json()).code, "serve_not_leader");
    assertEquals(
      await dataPlaneOnFollower(
        new Request("http://follower.test/data/x"),
        link,
        "10.0.0.1",
      ),
      undefined,
    );
  } finally {
    link.close();
  }
});

Deno.test("follower routes: a data-plane request on a follower that knows its leader reaches it", async () => {
  await withLeader(async (leader, seen) => {
    const link = new LeaderLink({ leader: () => leader });
    try {
      const reply = await dataPlaneOnFollower(
        new Request("http://follower.test/data/x", {
          method: "POST",
          body: "{}",
        }),
        link,
        "10.0.0.1",
      );
      assertEquals(reply?.status, 200);
      await reply?.body?.cancel();
      assertEquals(seen, ["POST /data/x {}"]);
    } finally {
      link.close();
    }
  });
});
