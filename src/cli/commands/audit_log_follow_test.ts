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
import {
  followAuditLog,
  type FollowRenderer,
  type FollowStart,
} from "./audit_log_follow.ts";
import type { AuditQueryResponse } from "../../serve/protocol.ts";

type AuditEventRecord = Record<string, unknown>;

function recorder(): { lines: string[]; render: FollowRenderer } {
  const lines: string[] = [];
  return {
    lines,
    render: {
      history: (events) =>
        lines.push(`history ${events.map((e) => e.id).join(",")}`),
      truncated: () => lines.push("truncated"),
      olderServe: () => lines.push("older serve"),
      live: (event) => lines.push(`live ${event.id}`),
    },
  };
}

function subscription(
  live: readonly AuditEventRecord[],
  holdOpenUntil?: AbortSignal,
) {
  const state = { closed: false };
  async function* events(): AsyncGenerator<AuditEventRecord> {
    for (const event of live) yield event;
    if (holdOpenUntil && !holdOpenUntil.aborted) {
      await new Promise((resolve) =>
        holdOpenUntil.addEventListener("abort", resolve, { once: true })
      );
    }
  }
  return {
    state,
    open: () =>
      Promise.resolve({
        events: events(),
        close: () => {
          state.closed = true;
        },
      }),
  };
}

function reply(
  ids: readonly string[],
  extra: Partial<AuditQueryResponse> = {},
): AuditQueryResponse {
  return { events: ids.map((id) => ({ id })), total: ids.length, ...extra };
}

Deno.test("followAuditLog: prints the newest page, then live events, each once", async () => {
  const { lines, render } = recorder();
  const sub = subscription([{ id: "b" }, { id: "c" }, { id: "d" }]);
  const asked: FollowStart[] = [];
  await followAuditLog({
    openSubscription: sub.open,
    query: (start) => {
      asked.push(start);
      return Promise.resolve(reply(["a", "b"]));
    },
    render,
    signal: new AbortController().signal,
  });
  assertEquals(asked, [{ newest: true }]);
  assertEquals(lines, ["history a,b", "live c", "live d"]);
  assertEquals(sub.state.closed, true);
});

Deno.test("followAuditLog: subscribes before it reads", async () => {
  const order: string[] = [];
  const sub = subscription([]);
  await followAuditLog({
    openSubscription: async () => {
      order.push("subscribe");
      return await sub.open();
    },
    query: () => {
      order.push("query");
      return Promise.resolve(reply([]));
    },
    render: recorder().render,
    signal: new AbortController().signal,
  });
  assertEquals(order, ["subscribe", "query"]);
});

Deno.test("followAuditLog: an explicit cursor pages from it and sends no newest", async () => {
  const { lines, render } = recorder();
  const asked: FollowStart[] = [];
  await followAuditLog({
    openSubscription: subscription([]).open,
    query: (start) => {
      asked.push(start);
      return Promise.resolve(reply(["x"], { cursor: "x" }));
    },
    render,
    signal: new AbortController().signal,
    cursor: "w",
  });
  assertEquals(asked, [{ cursor: "w" }]);
  assertEquals(lines, ["history x"]);
});

Deno.test("followAuditLog: a reply to newest whose cursor is its last event came from an older serve, and says so", async () => {
  const { lines, render } = recorder();
  await followAuditLog({
    openSubscription: subscription([]).open,
    query: () => Promise.resolve(reply(["a", "b"], { cursor: "b" })),
    render,
    signal: new AbortController().signal,
  });
  assertEquals(lines, ["history a,b", "older serve"]);
});

Deno.test("followAuditLog: a reply to newest whose cursor is its first event prints no older-serve note", async () => {
  const { lines, render } = recorder();
  await followAuditLog({
    openSubscription: subscription([]).open,
    query: () => Promise.resolve(reply(["a", "b"], { cursor: "a" })),
    render,
    signal: new AbortController().signal,
  });
  assertEquals(lines, ["history a,b"]);
});

Deno.test("followAuditLog: a one-event page with a cursor prints no older-serve note", async () => {
  const { lines, render } = recorder();
  await followAuditLog({
    openSubscription: subscription([]).open,
    query: () => Promise.resolve(reply(["a"], { cursor: "a" })),
    render,
    signal: new AbortController().signal,
  });
  assertEquals(lines, ["history a"]);
});

Deno.test("followAuditLog: a cut reply prints the truncated note after the history", async () => {
  const { lines, render } = recorder();
  await followAuditLog({
    openSubscription: subscription([{ id: "z" }]).open,
    query: () => Promise.resolve(reply(["a"], { truncated: true })),
    render,
    signal: new AbortController().signal,
  });
  assertEquals(lines, ["history a", "truncated", "live z"]);
});

Deno.test("followAuditLog: a query that fails after the subscription opened rethrows and closes it", async () => {
  const sub = subscription([]);
  await assertRejects(
    () =>
      followAuditLog({
        openSubscription: sub.open,
        query: () => Promise.reject(new Error("audit_query_failed")),
        render: recorder().render,
        signal: new AbortController().signal,
      }),
    Error,
    "audit_query_failed",
  );
  assertEquals(sub.state.closed, true);
});

Deno.test("followAuditLog: an abort during the query ends quietly and closes the subscription", async () => {
  const ac = new AbortController();
  const { lines, render } = recorder();
  const sub = subscription([]);
  await followAuditLog({
    openSubscription: sub.open,
    query: () => {
      ac.abort();
      return Promise.reject(new Error("aborted"));
    },
    render,
    signal: ac.signal,
  });
  assertEquals(lines, []);
  assertEquals(sub.state.closed, true);
});

Deno.test("followAuditLog: an abort during the stream ends it and closes the subscription", async () => {
  const ac = new AbortController();
  const { lines, render } = recorder();
  const sub = subscription([{ id: "b" }], ac.signal);
  const following = followAuditLog({
    openSubscription: sub.open,
    query: () => Promise.resolve(reply(["a"])),
    render: {
      ...render,
      live: (event) => {
        render.live(event);
        ac.abort();
      },
    },
    signal: ac.signal,
  });
  await following;
  assertEquals(lines, ["history a", "live b"]);
  assertEquals(sub.state.closed, true);
});

Deno.test("followAuditLog: a refused subscription rethrows, but one refused by an abort ends quietly", async () => {
  const render = recorder().render;
  let queried = false;
  const query = () => {
    queried = true;
    return Promise.resolve(reply([]));
  };
  await assertRejects(
    () =>
      followAuditLog({
        openSubscription: () => Promise.reject(new Error("forbidden")),
        query,
        render,
        signal: new AbortController().signal,
      }),
    Error,
    "forbidden",
  );
  const ac = new AbortController();
  ac.abort();
  await followAuditLog({
    openSubscription: () => Promise.reject(new Error("Subscription aborted")),
    query,
    render,
    signal: ac.signal,
  });
  assertEquals(queried, false);
});
