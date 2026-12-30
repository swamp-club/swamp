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
import { waitFor } from "@swamp-club/swamp-testing";
import { parsePrincipal } from "../src/domain/access/principal.ts";
import { handleConnection } from "../src/serve/connection.ts";
import { FollowerFeed } from "../src/serve/follower_feed.ts";
import { LeaderLink } from "../src/serve/leader_link.ts";
import { LeaderSteppingDown } from "../src/serve/leader_stepping_down.ts";
import { markPeerSocket } from "../src/serve/peer_auth.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  blobSaveOps,
  commitBody,
  fencedLease,
  partitionPath,
  post,
  save,
  type Server,
  sha256Hex,
  TOKENS,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";

import { watchServeFeed } from "../src/infrastructure/datastore_v3/serve_feed_client.ts";
import { startSilentRelay } from "./silent_relay.ts";

const PEER_TOKEN = "swamp-peer.test";

async function withFeedSocket(
  server: Server,
  fn: (wsUrl: string) => Promise<void>,
): Promise<void> {
  const store = server.v3.commitStore;
  const ctx = server.ctx as ConnectionContext;
  ctx.commitFeed = {
    datastore: server.v3,
    bound: () => store.highWaterMark().cursor,
    onMoved: (listener) => store.onHeadMoved(listener),
  };
  const http = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const token = (req.headers.get("authorization") ?? "").replace(
        /^Bearer /,
        "",
      );
      const { socket, response } = Deno.upgradeWebSocket(req);
      if (token === PEER_TOKEN) {
        markPeerSocket(socket);
        handleConnection(socket, ctx, null);
      } else {
        handleConnection(socket, ctx, parsePrincipal(TOKENS[token]));
      }
      return response;
    },
  );
  try {
    await fn(`http://127.0.0.1:${http.addr.port}`);
  } finally {
    await http.shutdown();
  }
}

interface Subscriber {
  readonly socket: WebSocket;
  readonly frames: {
    type: string;
    id: string;
    payload?: {
      changes: unknown[];
      cursor: number;
      head: number;
      steppingDown?: boolean;
    };
    error?: { code: string };
  }[];
}

async function subscribe(
  wsUrl: string,
  token: string,
  cursor: number,
  features?: string[],
): Promise<Subscriber> {
  return await open(wsUrl, token, {
    type: "commits.subscribe",
    id: "feed",
    payload: features === undefined ? { cursor } : { cursor, features },
  });
}

async function open(
  wsUrl: string,
  token: string,
  request: Record<string, unknown>,
): Promise<Subscriber> {
  const socket = new WebSocket(wsUrl.replace("http", "ws"), {
    headers: { authorization: `Bearer ${token}` },
  } as unknown as string[]);
  const subscriber: Subscriber = { socket, frames: [] };
  socket.onmessage = (event) =>
    subscriber.frames.push(JSON.parse(String(event.data)));
  await new Promise((resolve) => (socket.onopen = resolve));
  socket.send(JSON.stringify(request));
  return subscriber;
}

function subscribeData(
  wsUrl: string,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<Subscriber> {
  return open(wsUrl, token, { type: "data.subscribe", id: "data", payload });
}

async function land(server: Server): Promise<void> {
  const content = new TextEncoder().encode(crypto.randomUUID());
  const seq = Number(
    (await (await fetch(`${partitionPath(server)}?after=0`, {
      headers: { authorization: "Bearer alice-token" },
    })).json()).head,
  );
  const landed = await post(
    partitionPath(server),
    "alice-token",
    commitBody({
      expectedSeq: seq,
      txnId: crypto.randomUUID(),
      ops: await blobSaveOps(server, "vpc", seq + 1, content),
      chunks: [{ sha256: await sha256Hex(content), size: content.length }],
    }, [content]),
  );
  assertEquals(landed.status, 200, JSON.stringify(landed.json));
}

const changesOf = (subscriber: Subscriber) =>
  subscriber.frames.flatMap((frame) => frame.payload?.changes ?? []);
const lastCursor = (subscriber: Subscriber) =>
  subscriber.frames.at(-1)?.payload?.cursor ?? -1;

Deno.test({
  name:
    "commit feed: a commit reaches a subscriber as it lands; a caller who may not read it sees only the cursor move",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const start = server.v3.commitStore.highWaterMark().cursor;
        const alice = await subscribe(wsUrl, "alice-token", start);
        const bob = await subscribe(wsUrl, "bob-token", start);
        try {
          await waitFor(
            () => alice.frames.length > 0 && bob.frames.length > 0,
            "the first frames",
          );
          await land(server);
          const head = server.v3.commitStore.highWaterMark().cursor;
          await waitFor(
            () => changesOf(alice).length === 1,
            "the commit at alice",
          );
          await waitFor(() => lastCursor(bob) === head, "bob's cursor moved");
          assertEquals(changesOf(bob), []);
          assertEquals(lastCursor(alice), head);
        } finally {
          alice.socket.close();
          bob.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a resubscribe from the last cursor picks up only what landed after it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        await land(server);
        const after = server.v3.commitStore.highWaterMark().cursor;
        await land(server);
        const again = await subscribe(wsUrl, "alice-token", after);
        try {
          await waitFor(() => changesOf(again).length === 1, "one commit");
          const [change] = changesOf(again) as { cursor: number }[];
          assert(change.cursor > after);
        } finally {
          again.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a cursor below the compaction point ends the stream with commits_compacted",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        await land(server);
        await land(server);
        const store = server.v3.commitStore;
        await store.compactHistory(store.highWaterMark().cursor, {
          fence: store.writerFence(),
        });
        const late = await subscribe(wsUrl, "alice-token", 0);
        try {
          await waitFor(() => late.frames.length > 0, "a frame");
          assertEquals(late.frames[0].type, "error");
          assertEquals(late.frames[0].error?.code, "commits_compacted");
        } finally {
          late.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name: "commit feed: one connection holds a bounded number of subscriptions",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const first = await subscribe(wsUrl, "alice-token", 0);
        try {
          for (let i = 1; i <= 4; i++) {
            first.socket.send(JSON.stringify({
              type: "commits.subscribe",
              id: `feed-${i}`,
              payload: { cursor: 0 },
            }));
          }
          await waitFor(
            () => first.frames.some((frame) => frame.id === "feed-4"),
            "the fifth subscription's reply",
          );
          const fifth = first.frames.find((frame) => frame.id === "feed-4");
          assertEquals(fifth?.type, "error");
          assertEquals(fifth?.error?.code, "subscription_limit");
        } finally {
          first.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a subscription already running ends once fail-secure audit cannot record",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const sub = await subscribe(wsUrl, "alice-token", 0);
        try {
          await waitFor(() => sub.frames.length > 0, "the first frame");
          const ctx = server.ctx as ConnectionContext;
          Object.assign(ctx, {
            auditFailOpen: false,
            auditEmitter: { durableStalled: true },
          });
          // Checked again at the next frame, a heartbeat at the latest.
          await waitFor(
            () => sub.frames.some((frame) => frame.type === "error"),
            "the refusal",
          );
          assertEquals(
            sub.frames.find((frame) => frame.type === "error")?.error?.code,
            "audit_unavailable",
          );
        } finally {
          sub.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a running subscription on a follower ends once its copy is stale (swamp-club#4148)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      let stale = false;
      (server.ctx as ConnectionContext).followerGate = {
        role: "follower",
        leader: () => undefined,
        isStale: () => stale,
      };
      await withFeedSocket(server, async (wsUrl) => {
        const sub = await subscribe(wsUrl, "alice-token", 0);
        try {
          await waitFor(() => sub.frames.length > 0, "the first frame");
          stale = true;
          await waitFor(
            () => sub.frames.some((frame) => frame.type === "error"),
            "the refusal",
          );
          assertEquals(
            sub.frames.find((frame) => frame.type === "error")?.error?.code,
            "serve_not_leader",
          );
        } finally {
          sub.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a team peer reads the whole feed, and is refused any other request",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const start = server.v3.commitStore.highWaterMark().cursor;
        const peer = await subscribe(wsUrl, PEER_TOKEN, start);
        try {
          await land(server);
          await waitFor(() => changesOf(peer).length === 1, "the commit");
          peer.socket.send(JSON.stringify({
            type: "data.query",
            id: "q",
            payload: { predicate: "true" },
          }));
          await waitFor(
            () => peer.frames.some((frame) => frame.id === "q"),
            "the refusal",
          );
          const refusal = peer.frames.find((frame) => frame.id === "q");
          assertEquals(refusal?.type, "error");
          assertEquals(refusal?.error?.code, "forbidden");
        } finally {
          peer.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a follower's feed applies the leader's commits in order, keeps its copy fresh, and answers the barrier",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const leader = {
          instanceId: "leader-1",
          fence: 1,
          address: wsUrl,
          since: "2026-10-29T12:00:00.000Z",
        };
        const link = new LeaderLink({ leader: () => leader });
        const applied: number[] = [];
        let fresh = 0;
        const feed = new FollowerFeed({
          link,
          peerToken: () => Promise.resolve(PEER_TOKEN),
          copyCursor: () => server.v3.commitStore.highWaterMark().cursor,
          apply: (changes) => {
            applied.push(...changes.map((change) => change.cursor));
            return Promise.resolve();
          },
          onFresh: () => fresh++,
        });
        try {
          feed.follow(leader);
          await waitFor(() => fresh > 0, "the first frame");
          assert(feed.current(leader));
          assert(!feed.current({ ...leader, fence: 2 }));
          await land(server);
          await waitFor(() => applied.length === 1, "the commit applied");
          await feed.barrier();
          assertEquals(
            applied,
            [server.v3.commitStore.highWaterMark().cursor],
          );
        } finally {
          await feed.stop();
          link.close();
        }
        assert(!feed.current(leader));
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a subscriber that does not name lease ops is sent commits without them, as a follower before them reads them (swamp-club#4168)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const start = server.v3.commitStore.highWaterMark().cursor;
        const lease = await fencedLease(server, "alice-token");
        const saved = await save(server, "alice-token", 1, 0, {
          lease: lease.leaseId,
        });
        assertEquals(saved.status, 200, JSON.stringify(saved.json));
        const head = server.v3.commitStore.highWaterMark().cursor;
        const older = await subscribe(wsUrl, PEER_TOKEN, start);
        const current = await subscribe(wsUrl, PEER_TOKEN, start, [
          "lease-ops",
        ]);
        try {
          await waitFor(
            () => lastCursor(older) === head && lastCursor(current) === head,
            "both subscribers at the head",
          );
          const kinds = (subscriber: Subscriber) =>
            (changesOf(subscriber) as {
              cursor: number;
              commit: { ops: { kind: string }[] };
            }[]).map((change) => ({
              cursor: change.cursor,
              kinds: change.commit.ops.map((op) => op.kind),
            }));
          const leaseOpsOf = (subscriber: Subscriber) =>
            kinds(subscriber).flatMap((change) =>
              change.kinds.filter((kind) => kind === "lease")
            );
          assertEquals(leaseOpsOf(older), []);
          assertEquals(leaseOpsOf(current), ["lease"]);
          // Every other op is sent as it is, in order.
          assertEquals(
            kinds(current).map((change) => ({
              cursor: change.cursor,
              kinds: change.kinds.filter((kind) => kind !== "lease"),
            })),
            kinds(older),
          );
          assert(kinds(older).some((change) => change.kinds.length > 0));
        } finally {
          older.socket.close();
          current.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a subscribe naming more features than the bound is refused (swamp-club#4168)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const subscriber = await subscribe(
          wsUrl,
          PEER_TOKEN,
          0,
          Array.from({ length: 17 }, (_, i) => `feature-${i}`),
        );
        try {
          await waitFor(
            () => subscriber.frames.length > 0,
            "the subscribe's reply",
          );
          assertEquals(subscriber.frames[0].type, "error");
          assertEquals(subscriber.frames[0].error?.code, "invalid_request");
        } finally {
          subscriber.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a leader stepping down tells, once, each subscriber that named the feature, and no other",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      const steppingDown = new LeaderSteppingDown();
      (server.ctx as ConnectionContext).steppingDown = steppingDown;
      await withFeedSocket(server, async (wsUrl) => {
        const start = server.v3.commitStore.highWaterMark().cursor;
        const told = (subscriber: Subscriber) =>
          subscriber.frames.filter((frame) =>
            frame.payload?.steppingDown === true
          ).length;
        const current = await subscribe(wsUrl, PEER_TOKEN, start, [
          "leader-stepping-down",
        ]);
        const older = await subscribe(wsUrl, PEER_TOKEN, start);
        try {
          await waitFor(
            () => current.frames.length > 0 && older.frames.length > 0,
            "the first frames",
          );
          assertEquals(told(current), 0);
          steppingDown.begin();
          steppingDown.begin();
          await waitFor(() => told(current) === 1, "the stepping-down frame");
          await land(server);
          const head = server.v3.commitStore.highWaterMark().cursor;
          await waitFor(() => lastCursor(current) === head, "a later commit");
          await waitFor(() => lastCursor(older) === head, "the older's commit");
          assertEquals(told(current), 1);
          assertEquals(told(older), 0);
        } finally {
          current.socket.close();
          older.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "data feed: a save reaches a subscriber as the behavior, item and version; a caller who may not read it hears nothing",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const alice = await subscribeData(wsUrl, "alice-token");
        const bob = await subscribeData(wsUrl, "bob-token");
        try {
          await waitFor(
            () => alice.frames.length > 0 && bob.frames.length > 0,
            "the first frames",
          );
          await land(server);
          const head = server.v3.commitStore.highWaterMark().cursor;
          await waitFor(() => changesOf(alice).length > 0, "alice's change");
          const [change] = changesOf(alice) as Record<string, unknown>[];
          assertEquals(
            [change!.behavior, change!.type, change!.name, change!.change],
            ["web", server.modelType.normalized, "vpc", "saved"],
          );
          assertEquals(change!.cursor, head);
          await waitFor(() => lastCursor(bob) === head, "bob's cursor moved");
          assertEquals(changesOf(bob), []);
        } finally {
          alice.socket.close();
          bob.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "data feed: a subscriber resumes from its cursor, and a filter keeps only the behaviors it names",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        const start = server.v3.commitStore.highWaterMark().cursor;
        await land(server);
        const resumed = await subscribeData(wsUrl, "alice-token", {
          cursor: start,
        });
        const other = await subscribeData(wsUrl, "alice-token", {
          cursor: start,
          behaviors: ["board"],
        });
        try {
          await waitFor(() => changesOf(resumed).length > 0, "the missed save");
          const head = server.v3.commitStore.highWaterMark().cursor;
          await waitFor(() => lastCursor(other) === head, "other caught up");
          assertEquals(changesOf(other), []);
        } finally {
          resumed.socket.close();
          other.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "data feed: a follower answers from its own copy, and ends the stream once that copy is stale",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      let stale = false;
      (server.ctx as ConnectionContext).followerGate = {
        role: "follower",
        leader: () => undefined,
        isStale: () => stale,
      };
      await withFeedSocket(server, async (wsUrl) => {
        const sub = await subscribeData(wsUrl, "alice-token");
        try {
          await waitFor(() => sub.frames.length > 0, "the first frame");
          assertEquals(sub.frames[0]!.type, "data.subscribe");
          stale = true;
          await waitFor(
            () => sub.frames.some((frame) => frame.type === "error"),
            "the refusal",
          );
          assertEquals(
            sub.frames.find((frame) => frame.type === "error")?.error?.code,
            "serve_not_leader",
          );
        } finally {
          sub.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "data feed: a serve without a commit log says so, so the caller polls instead",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (wsUrl) => {
        (server.ctx as ConnectionContext).commitFeed = undefined;
        const sub = await subscribeData(wsUrl, "alice-token");
        try {
          await waitFor(() => sub.frames.length > 0, "the answer");
          assertEquals(sub.frames[0]!.error?.code, "data_feed_unavailable");
        } finally {
          sub.socket.close();
        }
      });
    });
  },
});

Deno.test({
  name:
    "commit feed: a checkout whose path to serve goes silent subscribes again, and catches up on a commit that lands after it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServer(writer(), async (server) => {
      await withFeedSocket(server, async (url) => {
        await using relay = startSilentRelay(Number(new URL(url).port));
        let applied = server.v3.commitStore.highWaterMark().cursor;
        const watch = watchServeFeed({
          target: {
            serverUrl: `http://127.0.0.1:${relay.port}`,
            token: "alice-token",
            caCerts: undefined,
            extraHeaders: {},
          },
          appliedCursor: () => applied,
          catchUp: () => {
            applied = server.v3.commitStore.highWaterMark().cursor;
            return Promise.resolve();
          },
          liveness: { pingAfterMs: 50, answerWithinMs: 500 },
        });
        try {
          await waitFor(() => relay.accepted() >= 1, "the first connection");
          relay.goSilent();
          await waitFor(() => relay.accepted() >= 2, "a new connection");
          await land(server);
          const head = server.v3.commitStore.highWaterMark().cursor;
          await waitFor(() => applied >= head, "the commit to be caught up on");
        } finally {
          await watch.stop();
        }
      });
    });
  },
});
