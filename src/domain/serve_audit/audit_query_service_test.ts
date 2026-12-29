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
import { AuditQueryService } from "./audit_query_service.ts";
import { AuditChainState } from "./audit_chain.ts";
import { createAuditEvent } from "./audit_event.ts";
import { auditEventKey } from "./audit_event_key.ts";
import type { AuditCategory, ChainedAuditEvent } from "./audit_event.ts";
import type { AuditStore } from "./audit_store.ts";
import {
  generateHmacKeyBytes,
  HmacKeyRegistry,
  importHmacKey,
} from "./audit_hmac.ts";

const encoder = new TextEncoder();

function makeChainedEvent(
  action: string,
  chain: AuditChainState,
  overrides: Partial<{
    category: string;
    outcome: string;
    principalId: string;
    resourceKind: string;
    resourceName: string;
    timestamp: string;
    instanceId: string;
  }> = {},
): Promise<ChainedAuditEvent> {
  const event = createAuditEvent({
    instanceId: overrides.instanceId ?? "inst-1",
    category: (overrides.category ?? "execution") as AuditCategory,
    stage: "response",
    outcome: (overrides.outcome ?? "success") as
      | "success"
      | "failure"
      | "denied",
    action,
    resourceKind: overrides.resourceKind ?? "model",
    resourceName: overrides.resourceName ?? "test-model",
    principalKind: "user",
    principalId: overrides.principalId ?? "user-1",
    initiatedBy: `user:${overrides.principalId ?? "user-1"}`,
    sourceIp: "127.0.0.1",
    requestId: crypto.randomUUID(),
  });
  if (overrides.timestamp) {
    return chain.chain({ ...event, timestamp: overrides.timestamp });
  }
  return chain.chain(event);
}

function createInMemoryStore(
  events: ChainedAuditEvent[],
): AuditStore {
  const dateMap = new Map<string, ChainedAuditEvent[]>();
  for (const event of events) {
    const date = event.timestamp.slice(0, 10);
    const existing = dateMap.get(date) ?? [];
    existing.push(event);
    dateMap.set(date, existing);
  }

  const storage = new Map<string, Uint8Array>();
  for (const [date, dateEvents] of dateMap) {
    const jsonl = dateEvents.map((e) => JSON.stringify(e)).join("\n") + "\n";
    storage.set(`events/${date}/batch.jsonl`, encoder.encode(jsonl));
  }

  return {
    put(key: string, data: Uint8Array): Promise<void> {
      storage.set(key, data);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(storage.get(key) ?? null);
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...storage.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
    delete(key: string): Promise<void> {
      storage.delete(key);
      return Promise.resolve();
    },
  };
}

Deno.test("AuditQueryService.query: returns all events with no filters", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("model.method.run", chain),
    await makeChainedEvent("vault.get", chain),
  ];
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.query({});
  assertEquals(result.events.length, 2);
});

Deno.test("AuditQueryService.query: filters by principal", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("a", chain, { principalId: "user-1" }),
    await makeChainedEvent("b", chain, { principalId: "user-2" }),
    await makeChainedEvent("c", chain, { principalId: "user-1" }),
  ];
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.query({ principal: "user-1" });
  assertEquals(result.events.length, 2);
});

Deno.test("AuditQueryService.query: filters by action", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("vault.get", chain),
    await makeChainedEvent("model.method.run", chain),
    await makeChainedEvent("vault.get", chain),
  ];
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.query({ action: "vault.get" });
  assertEquals(result.events.length, 2);
});

Deno.test("AuditQueryService.query: filters by a set of actions", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("workspace.list", chain),
    await makeChainedEvent("workspace.suspend", chain),
    await makeChainedEvent("auth.login.completed", chain),
    await makeChainedEvent("workspace.get", chain),
  ];
  const service = new AuditQueryService(createInMemoryStore(events));

  const result = await service.query({
    actions: ["workspace.suspend", "auth.login.completed"],
  });
  assertEquals(result.events.map((e) => e.action), [
    "workspace.suspend",
    "auth.login.completed",
  ]);
  assertEquals(result.total, 2);
});

Deno.test("AuditQueryService.query: a set of actions narrows the other filters", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("workspace.suspend", chain, { category: "admin" }),
    await makeChainedEvent("workspace.sign-in", chain, { category: "auth" }),
  ];
  const service = new AuditQueryService(createInMemoryStore(events));

  const both = await service.query({
    actions: ["workspace.suspend", "workspace.sign-in"],
    category: "auth",
  });
  assertEquals(both.events.map((e) => e.action), ["workspace.sign-in"]);
  const disjoint = await service.query({
    actions: ["workspace.suspend"],
    action: "workspace.sign-in",
  });
  assertEquals(disjoint.events.length, 0);
});

Deno.test("AuditQueryService.query: a set of actions reads a behavior spelling as the stored model spelling", async () => {
  const chain = new AuditChainState();
  const events = [
    await makeChainedEvent("model.method.run", chain),
    await makeChainedEvent("vault.get", chain),
  ];
  const service = new AuditQueryService(createInMemoryStore(events));

  const result = await service.query({ actions: ["behavior.method.run"] });
  assertEquals(result.events.map((e) => e.action), ["model.method.run"]);
});

Deno.test("AuditQueryService.query: a set of actions that matches nothing returns no events", async () => {
  const chain = new AuditChainState();
  const events = [await makeChainedEvent("workspace.list", chain)];
  const service = new AuditQueryService(createInMemoryStore(events));

  const result = await service.query({ actions: ["workspace.delete"] });
  assertEquals(result.events.length, 0);
  assertEquals(result.total, 0);
});

Deno.test("AuditQueryService.query: respects limit", async () => {
  const chain = new AuditChainState();
  const events = [];
  for (let i = 0; i < 10; i++) {
    events.push(await makeChainedEvent(`action-${i}`, chain));
  }
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.query({ limit: 3 });
  assertEquals(result.events.length, 3);
  assertEquals(result.total, 10);
});

async function eventsSecondsApart(
  count: number,
  principalOf: (i: number) => string = () => "user-1",
): Promise<ChainedAuditEvent[]> {
  const chain = new AuditChainState();
  const now = Date.now();
  const events: ChainedAuditEvent[] = [];
  for (let i = 0; i < count; i++) {
    events.push(
      await makeChainedEvent(`action-${i}`, chain, {
        principalId: principalOf(i),
        timestamp: new Date(now - (count - i) * 1000).toISOString(),
      }),
    );
  }
  return events;
}

Deno.test("AuditQueryService.query: newest returns the last page of the window in chronological order", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(await eventsSecondsApart(1500)),
  );

  const result = await service.query({ limit: 1000, newest: true });

  assertEquals(result.events.length, 1000);
  assertEquals(result.events[0].action, "action-500");
  assertEquals(result.events[999].action, "action-1499");
  assertEquals(result.total, 1500);
  assertEquals(result.cursor, result.events[0].id);
});

Deno.test("AuditQueryService.query: without newest the first page is still the oldest", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(await eventsSecondsApart(1500)),
  );

  const result = await service.query({ limit: 1000 });

  assertEquals(result.events[0].action, "action-0");
  assertEquals(result.events[999].action, "action-999");
  assertEquals(result.cursor, result.events[999].id);
});

Deno.test("AuditQueryService.query: newest filters before taking the last page", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(
      await eventsSecondsApart(10, (i) => i % 2 === 0 ? "even" : "odd"),
    ),
  );

  const result = await service.query({
    principal: "even",
    limit: 2,
    newest: true,
  });

  assertEquals(result.events.map((e) => e.action), ["action-6", "action-8"]);
  assertEquals(result.total, 5);
});

Deno.test("AuditQueryService.query: newest returns every event when fewer than the limit match", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(await eventsSecondsApart(3)),
  );

  const result = await service.query({ limit: 100, newest: true });

  assertEquals(result.events.map((e) => e.action), [
    "action-0",
    "action-1",
    "action-2",
  ]);
  assertEquals(result.total, 3);
  assertEquals(result.cursor, undefined);
});

Deno.test("AuditQueryService.query: newest caps the page at the query limit", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(await eventsSecondsApart(1200)),
  );

  const result = await service.query({ limit: 5000, newest: true });

  assertEquals(result.events.length, 1000);
  assertEquals(result.events[999].action, "action-1199");
});

Deno.test("AuditQueryService.query: newest with a cursor pages back to the start of the window without gaps or repeats", async () => {
  const events = await eventsSecondsApart(25);
  const service = new AuditQueryService(createInMemoryStore(events));

  const pages: string[][] = [];
  const cursors: (string | undefined)[] = [];
  let cursor: string | undefined;
  do {
    const result = await service.query({ limit: 10, newest: true, cursor });
    pages.push(result.events.map((e) => e.action));
    cursors.push(result.cursor);
    assertEquals(result.total, 25);
    cursor = result.cursor;
  } while (cursor !== undefined);

  assertEquals(pages.length, 3);
  assertEquals(pages[1][0], "action-5");
  assertEquals(pages[1][9], "action-14");
  assertEquals(cursors, [events[15].id, events[5].id, undefined]);
  assertEquals(
    pages.toReversed().flat(),
    events.map((e) => e.action),
  );
});

Deno.test("AuditQueryService.query: newest with a cursor applies the filters to the older pages", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(
      await eventsSecondsApart(10, (i) => i % 2 === 0 ? "even" : "odd"),
    ),
  );

  const first = await service.query({
    principal: "even",
    limit: 2,
    newest: true,
  });
  const second = await service.query({
    principal: "even",
    limit: 2,
    newest: true,
    cursor: first.cursor,
  });
  const third = await service.query({
    principal: "even",
    limit: 2,
    newest: true,
    cursor: second.cursor,
  });

  assertEquals(second.events.map((e) => e.action), ["action-2", "action-4"]);
  assertEquals(third.events.map((e) => e.action), ["action-0"]);
  assertEquals(third.cursor, undefined);
});

Deno.test("AuditQueryService.query: newest pages stay anchored when events are written between requests", async () => {
  const events = await eventsSecondsApart(20);
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const first = await service.query({ limit: 10, newest: true });
  assertEquals(first.events[0].action, "action-10");

  const chain = new AuditChainState();
  const between = new Date(
    (Date.parse(events[6].timestamp) + Date.parse(events[7].timestamp)) / 2,
  ).toISOString();
  const late = [
    await makeChainedEvent("written-newer", chain, {
      timestamp: new Date().toISOString(),
    }),
    await makeChainedEvent("written-older", chain, { timestamp: between }),
  ];
  for (const event of late) {
    await store.put(
      `events/${event.timestamp.slice(0, 10)}/late-${event.action}.jsonl`,
      encoder.encode(JSON.stringify(event) + "\n"),
    );
  }

  const second = await service.query({
    limit: 10,
    newest: true,
    cursor: first.cursor,
  });
  const actions = second.events.map((e) => e.action);
  assertEquals(actions.at(-1), "action-9");
  assertEquals(actions.includes("written-older"), true);
  assertEquals(actions.includes("written-newer"), false);
  assertEquals(
    actions.indexOf("written-older"),
    actions.indexOf("action-6") + 1,
  );
});

Deno.test("AuditQueryService.query: newest with a cursor the window does not hold returns an empty page", async () => {
  const service = new AuditQueryService(
    createInMemoryStore(await eventsSecondsApart(5)),
  );

  const result = await service.query({
    newest: true,
    cursor: "not-an-event",
  });

  assertEquals(result.events, []);
  assertEquals(result.cursor, undefined);
  assertEquals(result.total, 5);
});

function utcDay(offsetDays: number): string {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() + offsetDays);
  return day.toISOString().slice(0, 10);
}

function rawDayStore(
  days: { date: string; count: number; files: number }[],
): { store: AuditStore; read: string[] } {
  const storage = new Map<string, Uint8Array>();
  for (const { date, count, files } of days) {
    const midnight = Date.parse(`${date}T00:00:00.000Z`);
    const batches: string[][] = Array.from({ length: files }, () => []);
    for (let i = 0; i < count; i++) {
      batches[i % files].push(JSON.stringify({
        id: `${date}-${i}`,
        timestamp: new Date(midnight + i).toISOString(),
        action: `${date}-${i}`,
      }));
    }
    batches.forEach((lines, n) =>
      storage.set(
        `events/${date}/${n}.jsonl`,
        encoder.encode(lines.join("\n") + "\n"),
      )
    );
  }
  const read: string[] = [];
  return {
    read,
    store: {
      put: (key, data) => {
        storage.set(key, data);
        return Promise.resolve();
      },
      get: (key) => {
        read.push(key);
        return Promise.resolve(storage.get(key) ?? null);
      },
      list: (prefix) =>
        Promise.resolve(
          [...storage.keys()].filter((k) => k.startsWith(prefix)),
        ),
      delete: (key) => {
        storage.delete(key);
        return Promise.resolve();
      },
    },
  };
}

Deno.test("AuditQueryService.query: newest returns the newest events when the window holds more than the load cap", async () => {
  const yesterday = utcDay(-1);
  const today = utcDay(0);
  const { store } = rawDayStore([
    { date: yesterday, count: 40_000, files: 4 },
    { date: today, count: 20_000, files: 4 },
  ]);

  const result = await new AuditQueryService(store).query({
    since: `${yesterday}T00:00:00.000Z`,
    until: `${today}T23:59:59.999Z`,
    limit: 1000,
    newest: true,
  });

  assertEquals(result.events.length, 1000);
  assertEquals(result.events[0].action, `${today}-19000`);
  assertEquals(result.events[999].action, `${today}-19999`);
  assertEquals(result.total, 50_000);
  assertEquals(result.truncated, true);
});

Deno.test("AuditQueryService.query: newest stops before an older day once the newest day fills the load cap", async () => {
  const yesterday = utcDay(-1);
  const today = utcDay(0);
  const { store, read } = rawDayStore([
    { date: yesterday, count: 10, files: 1 },
    { date: today, count: 50_500, files: 5 },
  ]);

  const result = await new AuditQueryService(store).query({
    since: `${yesterday}T00:00:00.000Z`,
    until: `${today}T23:59:59.999Z`,
    limit: 10,
    newest: true,
  });

  assertEquals(result.events[9].action, `${today}-50499`);
  assertEquals(result.total, 50_000);
  assertEquals(result.truncated, true);
  assertEquals(read.filter((k) => k.includes(yesterday)), []);
});

Deno.test("AuditQueryService.query: newest applies until before the load cap", async () => {
  const today = utcDay(0);
  const { store } = rawDayStore([{ date: today, count: 60_000, files: 6 }]);

  const result = await new AuditQueryService(store).query({
    since: `${today}T00:00:00.000Z`,
    until: new Date(Date.parse(`${today}T00:00:00.000Z`) + 4_999)
      .toISOString(),
    limit: 10,
    newest: true,
  });

  assertEquals(result.events.length, 10);
  assertEquals(result.events[9].action, `${today}-4999`);
  assertEquals(result.total, 5_000);
});

Deno.test("AuditQueryService.query: empty store returns empty", async () => {
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store);

  const result = await service.query({});
  assertEquals(result.events.length, 0);
});

Deno.test("AuditQueryService.verify: valid chain passes", async () => {
  const chain = new AuditChainState();
  const events = [];
  for (let i = 0; i < 5; i++) {
    events.push(await makeChainedEvent(`action-${i}`, chain));
  }
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.verify();
  assertEquals(result.valid, true);
  assertEquals(result.eventsChecked, 5);
});

Deno.test("AuditQueryService.verify: empty store is valid", async () => {
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store);

  const result = await service.verify();
  assertEquals(result.valid, true);
  assertEquals(result.eventsChecked, 0);
});

Deno.test("AuditQueryService.verify: detects tampering", async () => {
  const chain = new AuditChainState();
  const events = [];
  for (let i = 0; i < 3; i++) {
    events.push(await makeChainedEvent(`action-${i}`, chain));
  }
  events[1] = { ...events[1], action: "tampered" } as ChainedAuditEvent;
  const store = createInMemoryStore(events);
  const service = new AuditQueryService(store);

  const result = await service.verify();
  assertEquals(result.valid, false);
});

function createMultiDateStore(
  eventsByDate: Map<string, ChainedAuditEvent[]>,
): AuditStore {
  const storage = new Map<string, Uint8Array>();
  for (const [date, dateEvents] of eventsByDate) {
    const jsonl = dateEvents.map((e) => JSON.stringify(e)).join("\n") + "\n";
    storage.set(`events/${date}/batch.jsonl`, encoder.encode(jsonl));
  }
  return {
    put(key: string, data: Uint8Array): Promise<void> {
      storage.set(key, data);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(storage.get(key) ?? null);
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...storage.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
    delete(key: string): Promise<void> {
      storage.delete(key);
      return Promise.resolve();
    },
  };
}

Deno.test("AuditQueryService.queryStream: yields events per partition", async () => {
  const chain = new AuditChainState();
  const date1 = "2026-09-01";
  const date2 = "2026-09-02";
  const e1 = await makeChainedEvent("a", chain, {
    timestamp: `${date1}T10:00:00.000Z`,
  });
  const e2 = await makeChainedEvent("b", chain, {
    timestamp: `${date2}T10:00:00.000Z`,
  });
  const eventsByDate = new Map<string, ChainedAuditEvent[]>([
    [date1, [e1]],
    [date2, [e2]],
  ]);
  const store = createMultiDateStore(eventsByDate);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date1}T00:00:00.000Z`,
      until: `${date2}T23:59:59.999Z`,
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 2);
  assertEquals(batches[0].length, 1);
  assertEquals(batches[1].length, 1);
});

Deno.test("AuditQueryService.queryStream: applies filters", async () => {
  const chain = new AuditChainState();
  const date = "2026-09-01";
  const e1 = await makeChainedEvent("vault.get", chain, {
    category: "secrets",
    timestamp: `${date}T10:00:00.000Z`,
  });
  const e2 = await makeChainedEvent("model.run", chain, {
    category: "execution",
    timestamp: `${date}T11:00:00.000Z`,
  });
  const eventsByDate = new Map<string, ChainedAuditEvent[]>([
    [date, [e1, e2]],
  ]);
  const store = createMultiDateStore(eventsByDate);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date}T00:00:00.000Z`,
      until: `${date}T23:59:59.999Z`,
      category: "secrets",
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 1);
  assertEquals(batches[0].length, 1);
  assertEquals(batches[0][0].action, "vault.get");
});

Deno.test("AuditQueryService.queryStream: events span multiple date partitions and are yielded per-partition", async () => {
  const chain = new AuditChainState();
  const date1 = "2026-08-10";
  const date2 = "2026-08-11";
  const date3 = "2026-08-12";
  const e1 = await makeChainedEvent("a", chain, {
    timestamp: `${date1}T08:00:00.000Z`,
  });
  const e2 = await makeChainedEvent("b", chain, {
    timestamp: `${date2}T09:00:00.000Z`,
  });
  const e3 = await makeChainedEvent("c", chain, {
    timestamp: `${date2}T10:00:00.000Z`,
  });
  const e4 = await makeChainedEvent("d", chain, {
    timestamp: `${date3}T11:00:00.000Z`,
  });
  const eventsByDate = new Map<string, ChainedAuditEvent[]>([
    [date1, [e1]],
    [date2, [e2, e3]],
    [date3, [e4]],
  ]);
  const store = createMultiDateStore(eventsByDate);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date1}T00:00:00.000Z`,
      until: `${date3}T23:59:59.999Z`,
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 3);
  assertEquals(batches[0].length, 1);
  assertEquals(batches[0][0].action, "a");
  assertEquals(batches[1].length, 2);
  assertEquals(batches[2].length, 1);
  assertEquals(batches[2][0].action, "d");
});

Deno.test("AuditQueryService.queryStream: handles empty partitions gracefully", async () => {
  const chain = new AuditChainState();
  const date1 = "2026-08-10";
  const date3 = "2026-08-12";
  const e1 = await makeChainedEvent("a", chain, {
    timestamp: `${date1}T08:00:00.000Z`,
  });
  const e2 = await makeChainedEvent("b", chain, {
    timestamp: `${date3}T11:00:00.000Z`,
  });
  const eventsByDate = new Map<string, ChainedAuditEvent[]>([
    [date1, [e1]],
    [date3, [e2]],
  ]);
  const store = createMultiDateStore(eventsByDate);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date1}T00:00:00.000Z`,
      until: `${date3}T23:59:59.999Z`,
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 2);
  assertEquals(batches[0][0].action, "a");
  assertEquals(batches[1][0].action, "b");
});

Deno.test("AuditQueryService.queryStream: filters across partition boundaries", async () => {
  const chain = new AuditChainState();
  const date1 = "2026-08-10";
  const date2 = "2026-08-11";
  const e1 = await makeChainedEvent("vault.get", chain, {
    category: "secrets",
    timestamp: `${date1}T08:00:00.000Z`,
  });
  const e2 = await makeChainedEvent("model.run", chain, {
    category: "execution",
    timestamp: `${date1}T09:00:00.000Z`,
  });
  const e3 = await makeChainedEvent("vault.put", chain, {
    category: "secrets",
    timestamp: `${date2}T10:00:00.000Z`,
  });
  const e4 = await makeChainedEvent("workflow.run", chain, {
    category: "execution",
    timestamp: `${date2}T11:00:00.000Z`,
  });
  const eventsByDate = new Map<string, ChainedAuditEvent[]>([
    [date1, [e1, e2]],
    [date2, [e3, e4]],
  ]);
  const store = createMultiDateStore(eventsByDate);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date1}T00:00:00.000Z`,
      until: `${date2}T23:59:59.999Z`,
      category: "secrets",
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 2);
  assertEquals(batches[0].length, 1);
  assertEquals(batches[0][0].action, "vault.get");
  assertEquals(batches[1].length, 1);
  assertEquals(batches[1][0].action, "vault.put");
});

Deno.test("AuditQueryService.queryStream: rejects date range exceeding maximum", async () => {
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store);

  await assertRejects(
    async () => {
      for await (
        const _batch of service.queryStream({
          since: "2026-01-01T00:00:00.000Z",
          until: "2026-06-01T00:00:00.000Z",
        })
      ) {
        // consume stream
      }
    },
    Error,
    "Date range too wide",
  );
});

Deno.test("AuditQueryService.queryStream: handles malformed JSONL lines", async () => {
  const date = "2026-08-10";
  const chain = new AuditChainState();
  const validEvent = await makeChainedEvent("good", chain, {
    timestamp: `${date}T08:00:00.000Z`,
  });
  const jsonl = JSON.stringify(validEvent) + "\n" +
    "this is not valid json\n" +
    "{also broken\n";
  const storage = new Map<string, Uint8Array>();
  storage.set(`events/${date}/batch.jsonl`, encoder.encode(jsonl));
  const store: AuditStore = {
    put(key: string, data: Uint8Array): Promise<void> {
      storage.set(key, data);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(storage.get(key) ?? null);
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...storage.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
    delete(key: string): Promise<void> {
      storage.delete(key);
      return Promise.resolve();
    },
  };
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: `${date}T00:00:00.000Z`,
      until: `${date}T23:59:59.999Z`,
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 1);
  assertEquals(batches[0].length, 1);
  assertEquals(batches[0][0].action, "good");
});

Deno.test("AuditQueryService.queryStream: yields nothing for empty store", async () => {
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store);

  const batches: ChainedAuditEvent[][] = [];
  for await (
    const batch of service.queryStream({
      since: "2026-08-10T00:00:00.000Z",
      until: "2026-08-10T23:59:59.999Z",
    })
  ) {
    batches.push(batch);
  }
  assertEquals(batches.length, 0);
});

async function makeHmacKeyRegistry() {
  const raw = await generateHmacKeyBytes();
  const key = await importHmacKey(raw);
  return new HmacKeyRegistry([{ version: 1, key }]);
}

Deno.test("AuditQueryService.verifyHmac: no registry returns valid with 0 checked", () => {
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store);
  const result = service.verifyHmac([]);
  assertEquals(result, { valid: true, checked: 0, failed: 0 });
});

Deno.test("AuditQueryService.verifyHmac: valid events pass", async () => {
  const registry = await makeHmacKeyRegistry();
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store, registry);
  const validHex = "a".repeat(64);
  const event = {
    id: "e1",
    timestamp: "2026-09-01T00:00:00.000Z",
    instanceId: "inst-1",
    category: "secrets" as const,
    stage: "response" as const,
    outcome: "success" as const,
    action: "vault.get",
    resourceKind: "vault",
    resourceName: validHex,
    principalKind: "user",
    principalId: "user-1",
    initiatedBy: "user:user-1",
    sourceIp: "127.0.0.1",
    requestId: "req-1",
    hmacKeyVersion: 1,
    version: 1 as const,
    sequence: 1,
    digest: "abc",
  };
  const result = service.verifyHmac([event]);
  assertEquals(result, { valid: true, checked: 1, failed: 0 });
});

Deno.test("AuditQueryService.verifyHmac: unknown key version fails", async () => {
  const registry = await makeHmacKeyRegistry();
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store, registry);
  const validHex = "b".repeat(64);
  const event = {
    id: "e1",
    timestamp: "2026-09-01T00:00:00.000Z",
    instanceId: "inst-1",
    category: "secrets" as const,
    stage: "response" as const,
    outcome: "success" as const,
    action: "vault.get",
    resourceKind: "vault",
    resourceName: validHex,
    principalKind: "user",
    principalId: "user-1",
    initiatedBy: "user:user-1",
    sourceIp: "127.0.0.1",
    requestId: "req-1",
    hmacKeyVersion: 99,
    version: 1 as const,
    sequence: 1,
    digest: "abc",
  };
  const result = service.verifyHmac([event]);
  assertEquals(result, { valid: false, checked: 1, failed: 1 });
});

Deno.test("AuditQueryService.verifyHmac: malformed resourceName fails", async () => {
  const registry = await makeHmacKeyRegistry();
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store, registry);
  const event = {
    id: "e1",
    timestamp: "2026-09-01T00:00:00.000Z",
    instanceId: "inst-1",
    category: "secrets" as const,
    stage: "response" as const,
    outcome: "success" as const,
    action: "vault.get",
    resourceKind: "vault",
    resourceName: "not-a-hex-hash",
    principalKind: "user",
    principalId: "user-1",
    initiatedBy: "user:user-1",
    sourceIp: "127.0.0.1",
    requestId: "req-1",
    hmacKeyVersion: 1,
    version: 1 as const,
    sequence: 1,
    digest: "abc",
  };
  const result = service.verifyHmac([event]);
  assertEquals(result, { valid: false, checked: 1, failed: 1 });
});

Deno.test("AuditQueryService.verifyHmac: malformed detail fails", async () => {
  const registry = await makeHmacKeyRegistry();
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store, registry);
  const validHex = "c".repeat(64);
  const event = {
    id: "e1",
    timestamp: "2026-09-01T00:00:00.000Z",
    instanceId: "inst-1",
    category: "secrets" as const,
    stage: "response" as const,
    outcome: "success" as const,
    action: "vault.get",
    resourceKind: "vault",
    resourceName: validHex,
    detail: "not-hex",
    principalKind: "user",
    principalId: "user-1",
    initiatedBy: "user:user-1",
    sourceIp: "127.0.0.1",
    requestId: "req-1",
    hmacKeyVersion: 1,
    version: 1 as const,
    sequence: 1,
    digest: "abc",
  };
  const result = service.verifyHmac([event]);
  assertEquals(result, { valid: false, checked: 1, failed: 1 });
});

Deno.test("AuditQueryService.verifyHmac: events without hmacKeyVersion are skipped", async () => {
  const registry = await makeHmacKeyRegistry();
  const store = createInMemoryStore([]);
  const service = new AuditQueryService(store, registry);
  const event = {
    id: "e1",
    timestamp: "2026-09-01T00:00:00.000Z",
    instanceId: "inst-1",
    category: "secrets" as const,
    stage: "response" as const,
    outcome: "success" as const,
    action: "vault.get",
    resourceKind: "vault",
    resourceName: "plain-text-name",
    principalKind: "user",
    principalId: "user-1",
    initiatedBy: "user:user-1",
    sourceIp: "127.0.0.1",
    requestId: "req-1",
    version: 1 as const,
    sequence: 1,
    digest: "abc",
  };
  const result = service.verifyHmac([event]);
  assertEquals(result, { valid: true, checked: 0, failed: 0 });
});

const LOAD_CAP = 50_000;

function rawEvent(
  id: string,
  timestamp: string,
  action = "workspace.list",
): ChainedAuditEvent {
  return {
    id,
    timestamp,
    action,
    category: "admin",
    outcome: "success",
    resourceKind: "workspace",
    resourceName: "*",
    principalId: "alice",
  } as unknown as ChainedAuditEvent;
}

/** files listed in the order given, as a store whose batch keys are random UUIDs lists them */
function storeOfFiles(
  files: ReadonlyArray<readonly [string, readonly ChainedAuditEvent[]]>,
): AuditStore & { readonly files: Map<string, Uint8Array> } {
  const storage = new Map<string, Uint8Array>();
  for (const [key, events] of files) {
    storage.set(
      key,
      encoder.encode(events.map((e) => JSON.stringify(e)).join("\n") + "\n"),
    );
  }
  return {
    files: storage,
    put(key: string, data: Uint8Array): Promise<void> {
      storage.set(key, data);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(storage.get(key) ?? null);
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...storage.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
    delete(key: string): Promise<void> {
      storage.delete(key);
      return Promise.resolve();
    },
  };
}

function manyEvents(
  count: number,
  prefix: string,
  at: (i: number) => string,
  action?: string,
): ChainedAuditEvent[] {
  return Array.from(
    { length: count },
    (_, i) => rawEvent(`${prefix}${i}`, at(i), action),
  );
}

const secondOf = (day: string, base: number) => (i: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + (base + i) * 1000)
    .toISOString();

Deno.test("AuditQueryService.query: events the filters leave out on an earlier date do not hide a later match", async () => {
  const store = storeOfFiles([
    [
      "events/2026-03-01/a.jsonl",
      manyEvents(LOAD_CAP, "list", secondOf("2026-03-01", 3600)),
    ],
    [
      "events/2026-03-02/a.jsonl",
      [rawEvent("create", "2026-03-02T08:00:00.000Z", "workspace.create")],
    ],
  ]);
  const result = await new AuditQueryService(store).query({
    since: "2026-03-01T00:00:00.000Z",
    until: "2026-03-02T23:59:59.000Z",
    actions: ["workspace.create"],
  });
  assertEquals(result.events.map((e) => e.id), ["create"]);
  assertEquals(result.total, 1);
  assertEquals(result.truncated, undefined);
});

Deno.test("AuditQueryService.query: events before since on the first date do not count toward the cap", async () => {
  const store = storeOfFiles([
    [
      "events/2026-03-01/a.jsonl",
      manyEvents(LOAD_CAP, "early", secondOf("2026-03-01", 0)),
    ],
    [
      "events/2026-03-01/b.jsonl",
      [rawEvent("late", "2026-03-01T20:00:00.000Z")],
    ],
  ]);
  const result = await new AuditQueryService(store).query({
    since: "2026-03-01T18:00:00.000Z",
    until: "2026-03-01T23:59:59.000Z",
  });
  assertEquals(result.events.map((e) => e.id), ["late"]);
  assertEquals(result.truncated, undefined);
});

Deno.test("AuditQueryService.query: past the cap it keeps the oldest matching events, says it was cut, and pages on", async () => {
  const store = storeOfFiles([
    [
      "events/2026-03-01/a.jsonl",
      manyEvents(LOAD_CAP - 10, "d1-", secondOf("2026-03-01", 0)),
    ],
    [
      "events/2026-03-02/a.jsonl",
      manyEvents(20, "d2-", secondOf("2026-03-02", 0)),
    ],
    [
      "events/2026-03-03/a.jsonl",
      manyEvents(5, "d3-", secondOf("2026-03-03", 0)),
    ],
  ]);
  const service = new AuditQueryService(store);
  const filters = {
    since: "2026-03-01T00:00:00.000Z",
    until: "2026-03-03T23:59:59.000Z",
  };
  const first = await service.query({ ...filters, limit: 1000 });
  assertEquals(first.truncated, true);
  assertEquals(first.total, LOAD_CAP);
  assertEquals(first.events[0].id, "d1-0");
  assertEquals(first.cursor, "d1-999");

  const all = await service.query({
    ...filters,
    export: true,
    limit: LOAD_CAP,
  });
  assertEquals(all.events.length, LOAD_CAP);
  assertEquals(all.events[all.events.length - 1].id, "d2-9");
  assertEquals(all.events.some((e) => e.id.startsWith("d3-")), false);
});

Deno.test("AuditQueryService.query: a cut inside one date keeps the oldest events whatever order its files list in", async () => {
  const day = "2026-03-01";
  const newer = manyEvents(10, "new-", secondOf(day, 70_000));
  const older = manyEvents(LOAD_CAP, "old-", secondOf(day, 0));
  const store = storeOfFiles([
    [`events/${day}/f.jsonl`, newer],
    [`events/${day}/0.jsonl`, older],
  ]);
  const service = new AuditQueryService(store);
  const filters = {
    since: `${day}T00:00:00.000Z`,
    until: `${day}T23:59:59.000Z`,
  };
  const first = await service.query({ ...filters, limit: 1000 });
  assertEquals(first.truncated, true);
  assertEquals(first.events[0].id, "old-0");

  // a batch that arrives between pages, listed first, leaves the cut where it was
  const listed = [...store.files];
  store.files.clear();
  store.files.set(
    `events/${day}/a.jsonl`,
    encoder.encode(
      JSON.stringify(rawEvent("arrived", `${day}T23:00:00.000Z`)) + "\n",
    ),
  );
  for (const [key, data] of listed) store.files.set(key, data);
  const second = await service.query({
    ...filters,
    limit: 1000,
    cursor: first.cursor,
  });
  assertEquals(second.events[0].id, "old-1000");

  const all = await service.query({
    ...filters,
    export: true,
    limit: LOAD_CAP,
  });
  assertEquals(all.events.some((e) => e.id.startsWith("new-")), false);
  assertEquals(all.events[all.events.length - 1].id, `old-${LOAD_CAP - 1}`);
});

async function chainOf(count: number): Promise<ChainedAuditEvent[]> {
  const chain = new AuditChainState();
  const events: ChainedAuditEvent[] = [];
  for (let i = 0; i < count; i++) {
    events.push(
      await makeChainedEvent("workspace.list", chain, {
        timestamp: "2026-03-01T12:00:00.000Z",
      }),
    );
  }
  return events;
}

const VERIFY_DAY = [
  "2026-03-01T00:00:00.000Z",
  "2026-03-01T23:59:59.000Z",
] as const;

Deno.test("AuditQueryService.verify: a day past 50,000 events is checked whole, whatever order its files list in, and a tampered event past the 50,000th is found", async () => {
  const total = LOAD_CAP + 5_000;
  const events = await chainOf(total);
  const verifyListedOutOfOrder = (all: ChainedAuditEvent[]) =>
    new AuditQueryService(
      storeOfFiles([
        ["events/2026-03-01/f.jsonl", all.slice(LOAD_CAP)],
        ["events/2026-03-01/0.jsonl", all.slice(0, LOAD_CAP)],
      ]),
    ).verify(...VERIFY_DAY);

  const whole = await verifyListedOutOfOrder(events);
  assertEquals(whole.valid, true);
  assertEquals(whole.eventsChecked, total);
  assertEquals(
    whole.message,
    `Chain integrity verified: ${total} events, sequences 1-${total}`,
  );

  const forged = LOAD_CAP + 4_000;
  const tampered = await verifyListedOutOfOrder(
    events.map((e) =>
      e.sequence === forged ? { ...e, resourceName: "forged" } : e
    ),
  );
  assertEquals(tampered.valid, false);
  assertEquals(tampered.brokenAt, forged);
});

Deno.test("AuditQueryService.verify: a batch split across files out of sequence order still links", async () => {
  const events = await chainOf(6);
  const store = storeOfFiles([
    ["events/2026-03-01/b.jsonl", [events[2], events[5]]],
    ["events/2026-03-01/a.jsonl", [events[0], events[1], events[3], events[4]]],
  ]);
  const result = await new AuditQueryService(store).verify(...VERIFY_DAY);
  assertEquals(result.valid, true);
  assertEquals(result.eventsChecked, 6);
});

Deno.test("AuditQueryService.verify: a missing event breaks the chain at the one after it", async () => {
  const events = await chainOf(5);
  const store = storeOfFiles([
    ["events/2026-03-01/a.jsonl", [events[0], events[1], events[3], events[4]]],
  ]);
  const result = await new AuditQueryService(store).verify(...VERIFY_DAY);
  assertEquals(result.valid, false);
  assertEquals(result.brokenAt, 4);
});

function busyDates(
  days: number,
  matchOnDay: number,
): AuditStore & { readonly files: Map<string, Uint8Array> } {
  const busy = encoder.encode(
    manyEvents(LOAD_CAP, "list", secondOf("2026-03-01", 0))
      .map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  const store = storeOfFiles([]);
  const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}`;
  for (let n = 1; n <= days; n++) {
    store.files.set(`events/${day(n)}/a.jsonl`, busy);
  }
  store.files.set(
    `events/${day(matchOnDay)}/b.jsonl`,
    encoder.encode(
      JSON.stringify(
        rawEvent(
          "create",
          `${day(matchOnDay)}T08:00:00.000Z`,
          "workspace.create",
        ),
      ) + "\n",
    ),
  );
  return store;
}

Deno.test("AuditQueryService.query: a narrow filter reads every date while the window holds under 500,000 events", async () => {
  const result = await new AuditQueryService(busyDates(9, 10)).query({
    since: "2026-03-01T00:00:00.000Z",
    until: "2026-03-10T23:59:59.000Z",
    actions: ["workspace.create"],
  });
  assertEquals(result.events.map((e) => e.id), ["create"]);
  assertEquals(result.truncated, undefined);
});

Deno.test("AuditQueryService.query: past 500,000 events read it stops at the date boundary and says it was cut", async () => {
  const result = await new AuditQueryService(busyDates(10, 11)).query({
    since: "2026-03-01T00:00:00.000Z",
    until: "2026-03-11T23:59:59.000Z",
    actions: ["workspace.create"],
  });
  assertEquals(result.events, []);
  assertEquals(result.truncated, true);
});

async function serveWrites(
  chain: AuditChainState,
  instanceId: string,
  count: number,
  date = "2026-03-01",
): Promise<ChainedAuditEvent[]> {
  const events: ChainedAuditEvent[] = [];
  for (let i = 0; i < count; i++) {
    events.push(
      await makeChainedEvent("workspace.list", chain, {
        instanceId,
        timestamp: `${date}T12:00:00.000Z`,
      }),
    );
  }
  return events;
}

/** the chain a serve continues when it starts from this stored event */
function continuing(event: ChainedAuditEvent): AuditChainState {
  return new AuditChainState(event.sequence, event.digest);
}

/** each batch is one stored file, named as StoreSink names it */
function storeOfBatches(
  ...batches: ReadonlyArray<readonly ChainedAuditEvent[]>
): AuditStore {
  return storeOfFiles(
    batches.map((
      events,
    ) => [
      auditEventKey(
        events[0].timestamp.slice(0, 10),
        events.map((e) => e.sequence),
      ),
      events,
    ]),
  );
}

function verifyDays(store: AuditStore, first: string, last = first) {
  return new AuditQueryService(store).verify(
    `${first}T00:00:00.000Z`,
    `${last}T23:59:59.000Z`,
  );
}

const edited = (event: ChainedAuditEvent): ChainedAuditEvent => ({
  ...event,
  resourceName: "forged",
});

Deno.test("AuditQueryService.verify: serves that each start a chain of their own verify together", async () => {
  const a = await serveWrites(new AuditChainState(), "a", 3);
  const b = await serveWrites(new AuditChainState(), "b", 3);
  const result = await verifyDays(storeOfBatches(a, b), "2026-03-01");
  assertEquals(result, {
    valid: true,
    eventsChecked: 6,
    message: "Chain integrity verified: 6 events in 2 chains, sequences 1-3",
  });
});

Deno.test("AuditQueryService.verify: a serve that forks another's chain verifies, and an edit or a gap in either chain is found", async () => {
  const chain = new AuditChainState();
  const trunk = await serveWrites(chain, "a", 5);
  const a = await serveWrites(chain, "a", 4);
  const b = await serveWrites(continuing(trunk[4]), "b", 4);
  const whole = await verifyDays(storeOfBatches(trunk, a, b), "2026-03-01");
  assertEquals([whole.valid, whole.eventsChecked], [true, 13]);

  const damaged: [number, ChainedAuditEvent[][]][] = [
    [7, [trunk, a.with(1, edited(a[1])), b]],
    [7, [trunk, a, b.with(1, edited(b[1]))]],
    [8, [trunk, a.toSpliced(1, 1), b]],
    [8, [trunk, a, b.toSpliced(1, 1)]],
    [6, [trunk.slice(0, 4), a, b]],
  ];
  for (const [sequence, batches] of damaged) {
    const result = await verifyDays(storeOfBatches(...batches), "2026-03-01");
    assertEquals([result.valid, result.brokenAt], [false, sequence]);
  }
});

Deno.test("AuditQueryService.verify: with several chains a break names the instance that wrote the event", async () => {
  const a = await serveWrites(new AuditChainState(), "a", 3);
  const b = await serveWrites(new AuditChainState(), "b", 3);
  const result = await verifyDays(
    storeOfBatches(a, b.with(2, edited(b[2]))),
    "2026-03-01",
  );
  assertEquals(
    result.message,
    "Chain integrity broken at sequence 3, in an event of serve instance b",
  );
});

Deno.test("AuditQueryService.verify: a fork from the middle of another serve's file verifies", async () => {
  const a = await serveWrites(new AuditChainState(), "a", 8);
  const b = await serveWrites(continuing(a[3]), "b", 2);
  const whole = await verifyDays(storeOfBatches(a, b), "2026-03-01");
  assertEquals([whole.valid, whole.eventsChecked], [true, 10]);

  const forged = await verifyDays(
    storeOfBatches(a, b.with(0, edited(b[0]))),
    "2026-03-01",
  );
  assertEquals([forged.valid, forged.brokenAt], [false, 5]);
});

Deno.test("AuditQueryService.verify: one chain continued by a new instance is one chain, and an event lost before the handover is found", async () => {
  const a = await serveWrites(new AuditChainState(), "a", 4);
  const b = await serveWrites(continuing(a[3]), "b", 3);
  const whole = await verifyDays(storeOfBatches(a, b), "2026-03-01");
  assertEquals(
    whole.message,
    "Chain integrity verified: 7 events, sequences 1-7",
  );

  const lost = await verifyDays(
    storeOfBatches(a.slice(0, 3), b),
    "2026-03-01",
  );
  assertEquals([lost.valid, lost.brokenAt], [false, 5]);
});

Deno.test("AuditQueryService.verify: events delivered twice are not a break and not another chain", async () => {
  const events = await serveWrites(new AuditChainState(), "a", 6);
  const result = await verifyDays(
    storeOfBatches(events, events.slice(0, 2), events.slice(3, 5)),
    "2026-03-01",
  );
  assertEquals(
    result.message,
    "Chain integrity verified: 10 events, sequences 1-6",
  );

  const forgedCopy = await verifyDays(
    storeOfBatches(events, [edited(events[3])]),
    "2026-03-01",
  );
  assertEquals([forgedCopy.valid, forgedCopy.brokenAt], [false, 4]);
});

Deno.test("AuditQueryService.verify: chains that began before the range link to events of earlier days", async () => {
  const busy = new AuditChainState();
  const quiet = new AuditChainState();
  const quietStart = await serveWrites(quiet, "quiet", 2, "2026-03-01");
  const busyStart = await serveWrites(busy, "busy", 9, "2026-03-04");
  const quietLater = await serveWrites(quiet, "quiet", 3, "2026-03-05");
  const busyLater = await serveWrites(busy, "busy", 3, "2026-03-05");

  const whole = await verifyDays(
    storeOfBatches(quietStart, busyStart, quietLater, busyLater),
    "2026-03-05",
  );
  assertEquals([whole.valid, whole.eventsChecked], [true, 5]);

  const lost = await verifyDays(
    storeOfBatches(quietStart, busyStart.slice(0, 8), quietLater, busyLater),
    "2026-03-05",
  );
  assertEquals([lost.valid, lost.brokenAt], [false, 10]);
});

Deno.test("AuditQueryService.verify: earlier days in files without a sequence in the name are searched", async () => {
  const a = new AuditChainState();
  const b = new AuditChainState();
  const start = [
    ...await serveWrites(a, "a", 3),
    ...await serveWrites(b, "b", 5),
  ];
  const store = storeOfFiles([
    [`events/2026-03-01/${crypto.randomUUID()}.jsonl`, start],
    ["events/2026-03-02/a.jsonl", await serveWrites(a, "a", 2, "2026-03-02")],
    ["events/2026-03-02/b.jsonl", await serveWrites(b, "b", 2, "2026-03-02")],
  ]);
  const result = await verifyDays(store, "2026-03-02");
  assertEquals([result.valid, result.eventsChecked], [true, 3]);
});

Deno.test("AuditQueryService.verify: chains whose start retention removed verify from the oldest day, and say what was not checked", async () => {
  const a = new AuditChainState();
  const b = new AuditChainState();
  await serveWrites(a, "a", 3);
  await serveWrites(b, "b", 6);
  const bLater = await serveWrites(b, "b", 4, "2026-03-02");
  const aLater = (await serveWrites(a, "a", 2, "2026-03-02")).concat(
    await makeChainedEvent("workspace.list", a, {
      instanceId: "a",
      timestamp: "2026-03-02T18:00:00.000Z",
    }),
  );

  const whole = await verifyDays(
    storeOfBatches(aLater, bLater),
    "2026-03-01",
    "2026-03-02",
  );
  assertEquals(whole, {
    valid: true,
    eventsChecked: 5,
    message:
      "Chain integrity verified: 5 events in 2 chains, sequences 4-10; 2 events (sequences 4, 7) follow events that are not in the range or are no longer stored, and could not be checked",
  });

  const lost = await verifyDays(
    storeOfBatches(aLater, bLater.toSpliced(2, 1)),
    "2026-03-02",
  );
  assertEquals([lost.valid, lost.brokenAt], [false, 10]);
});

Deno.test("AuditQueryService.verify: a second copy of the lowest event of a partial range is not named as another unchecked event", async () => {
  const chain = new AuditChainState();
  await serveWrites(chain, "a", 3);
  const events = await serveWrites(chain, "a", 3, "2026-03-02");
  const result = await verifyDays(
    storeOfBatches(events, events.slice(0, 1)),
    "2026-03-02",
  );
  assertEquals(
    result.message,
    "Chain integrity verified: 2 events, sequences 4-6",
  );
});

Deno.test("AuditQueryService.verify: on the oldest day an event lost before a new instance continued the chain is found", async () => {
  const chain = new AuditChainState();
  await serveWrites(chain, "a", 3);
  const a = await serveWrites(chain, "a", 3, "2026-03-02");
  const b = await serveWrites(chain, "b", 3, "2026-03-02");
  const lost = await verifyDays(storeOfBatches(a.slice(0, 2), b), "2026-03-02");
  assertEquals([lost.valid, lost.brokenAt], [false, 7]);
});

Deno.test("AuditQueryService.verify: a chain that starts over on a later day does not turn a chain cut by retention into a break", async () => {
  const a = new AuditChainState();
  const b = new AuditChainState();
  await serveWrites(a, "a", 3);
  await serveWrites(b, "b", 6);
  const result = await verifyDays(
    storeOfBatches(
      await serveWrites(a, "a", 2, "2026-03-02"),
      await serveWrites(b, "b", 2, "2026-03-02"),
      await serveWrites(a, "a", 2, "2026-03-03"),
      await serveWrites(b, "b", 2, "2026-03-03"),
      await serveWrites(new AuditChainState(), "c", 2, "2026-03-03"),
    ),
    "2026-03-02",
    "2026-03-03",
  );
  assertEquals([result.valid, result.eventsChecked], [true, 8]);
});

Deno.test("AuditQueryService.verify: a range of one chain that starts mid-chain reads no earlier day", async () => {
  const chain = new AuditChainState();
  const before = await serveWrites(chain, "a", 3);
  const after = await serveWrites(chain, "a", 3, "2026-03-02");
  const store = storeOfBatches(before, after);
  const listed: string[] = [];
  const result = await verifyDays({
    put: (key, data) => store.put(key, data),
    get: (key) => store.get(key),
    list: (prefix) => {
      listed.push(prefix);
      return store.list(prefix);
    },
    delete: (key) => store.delete(key),
  }, "2026-03-02");
  assertEquals([result.valid, result.eventsChecked], [true, 2]);
  assertEquals(listed, ["events/2026-03-02/"]);
});
