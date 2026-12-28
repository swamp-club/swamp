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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { type Span, trace } from "@opentelemetry/api";
import { waitFor } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import { createAuditEvent } from "../../domain/serve_audit/audit_event.ts";
import { sequenceOfAuditKey } from "../../domain/serve_audit/audit_event_key.ts";
import type { AuditStore } from "../../domain/serve_audit/audit_store.ts";
import { withSpan } from "../../infrastructure/tracing/mod.ts";
import { withCapturedSpans } from "../../infrastructure/tracing/span_test_helpers.ts";
import { StoreSink } from "./store_sink.ts";
import { UnconfirmedEventsError } from "../../domain/serve_audit/audit_sink.ts";

await initializeLogging({});

const decoder = new TextDecoder();

function makeEvent(
  action: string,
  timestamp = "2026-09-04T10:00:00.000Z",
): AuditEvent {
  return {
    ...createAuditEvent({
      instanceId: "inst-1",
      category: "auth",
      stage: "response",
      outcome: "success",
      action,
      resourceKind: "access",
      resourceName: "*",
      principalKind: "user",
      principalId: "test-user",
      initiatedBy: "user:test-user",
      sourceIp: "127.0.0.1",
      requestId: crypto.randomUUID(),
    }),
    timestamp,
  };
}

function createMockStore(): AuditStore & {
  written: Map<string, Uint8Array>;
} {
  const written = new Map<string, Uint8Array>();
  return {
    written,
    put(key: string, data: Uint8Array): Promise<void> {
      written.set(key, data);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(written.get(key) ?? null);
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...written.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
    delete(key: string): Promise<void> {
      written.delete(key);
      return Promise.resolve();
    },
  };
}

Deno.test("StoreSink: writes batch when flushed", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test.action")]);
  await sink.flush();
  await sink.close();

  assertEquals(store.written.size, 1);
  const [key] = [...store.written.keys()];
  assertStringIncludes(key, "events/2026-09-04/");
  assertStringIncludes(key, ".jsonl");

  const content = decoder.decode(store.written.get(key)!);
  const parsed = JSON.parse(content.trim());
  assertEquals(parsed.action, "test.action");
});

Deno.test("StoreSink: auto-flushes when batch size reached", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 2,
    flushIntervalMs: 60_000,
  });

  await sink.write([
    makeEvent("a"),
    makeEvent("b"),
  ]);
  await sink.close();

  assertEquals(store.written.size, 1);
});

Deno.test("StoreSink: partitions by date", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([
    makeEvent("a", "2026-09-04T10:00:00.000Z"),
    makeEvent("b", "2026-09-05T10:00:00.000Z"),
  ]);
  await sink.flush();
  await sink.close();

  assertEquals(store.written.size, 2);
  const keys = [...store.written.keys()].sort();
  assertStringIncludes(keys[0], "events/2026-09-04/");
  assertStringIncludes(keys[1], "events/2026-09-05/");
});

Deno.test("StoreSink: names each date's object with the highest sequence it holds", async () => {
  const store = createMockStore();
  const sink = new StoreSink({ stores: [store], flushIntervalMs: 60_000 });
  const chained = (sequence: number, timestamp: string) => ({
    ...makeEvent("a", timestamp),
    version: 1,
    sequence,
    digest: "d",
  });

  await sink.write([
    chained(8, "2026-09-04T23:59:58.000Z"),
    chained(9, "2026-09-04T23:59:59.000Z"),
    chained(10, "2026-09-05T00:00:00.000Z"),
  ]);
  await sink.flush();
  await sink.write([makeEvent("unchained", "2026-09-06T00:00:00.000Z")]);
  await sink.close();

  assertEquals(
    [...store.written.keys()].map((key) => [
      key.split("/")[1],
      sequenceOfAuditKey(key),
    ]),
    [["2026-09-04", 9], ["2026-09-05", 10], ["2026-09-06", null]],
  );
});

Deno.test("StoreSink: writes to multiple stores", async () => {
  const storeA = createMockStore();
  const storeB = createMockStore();
  const sink = new StoreSink({
    stores: [storeA, storeB],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test")]);
  await sink.flush();
  await sink.close();

  assertEquals(storeA.written.size, 1);
  assertEquals(storeB.written.size, 1);
});

Deno.test("StoreSink: store failure does not crash", async () => {
  const failingStore: AuditStore = {
    put(): Promise<void> {
      return Promise.reject(new Error("store down"));
    },
    get(): Promise<Uint8Array | null> {
      return Promise.resolve(null);
    },
    list(): Promise<string[]> {
      return Promise.resolve([]);
    },
    delete(): Promise<void> {
      return Promise.resolve();
    },
  };
  const goodStore = createMockStore();
  const sink = new StoreSink({
    stores: [failingStore, goodStore],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test")]);
  await sink.flush();
  await sink.close();

  assertEquals(goodStore.written.size, 1);
});

Deno.test("StoreSink: a batch one store missed is retried there under the same key", async () => {
  const keys: string[] = [];
  let down = true;
  const flakyStore: AuditStore = {
    put(key: string): Promise<void> {
      keys.push(key);
      return down ? Promise.reject(new Error("store down")) : Promise.resolve();
    },
    get: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    delete: () => Promise.resolve(),
  };
  const goodStore = createMockStore();
  const sink = new StoreSink({
    stores: [goodStore, flakyStore],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test")]);
  await sink.flush();
  await sink.flush();
  down = false;
  await sink.flush();
  await sink.flush();

  assertEquals(keys.length, 4);
  assertEquals(new Set(keys).size, 1);
  assertEquals([...goodStore.written.keys()], [keys[0]]);
  await sink.close();
});

Deno.test("StoreSink: flush rejects when a batch reached no store", async () => {
  const failingStore: AuditStore = {
    put: () => Promise.reject(new Error("store down")),
    get: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    delete: () => Promise.resolve(),
  };
  const sink = new StoreSink({
    stores: [failingStore],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test")]);
  await assertRejects(() => sink.flush(), Error, "not yet in any store");
  // Reported once; the WAL holds the batch, so it is not retried here.
  await sink.flush();
  await sink.close();
});

Deno.test("StoreSink: flush reports a batch the interval timer failed to store", async () => {
  let puts = 0;
  const failingStore: AuditStore = {
    put(): Promise<void> {
      puts++;
      return Promise.reject(new Error("store down"));
    },
    get: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    delete: () => Promise.resolve(),
  };
  const sink = new StoreSink({
    stores: [failingStore],
    batchSize: 100,
    flushIntervalMs: 10,
  });

  await sink.write([makeEvent("test")]);
  await waitFor(() => puts === 1, "timer flush");
  await assertRejects(() => sink.flush(), Error, "not yet in any store");
  await sink.close();
});

Deno.test("StoreSink: flush waits for a batch write already running", async () => {
  let finishPut: (() => void) | null = null;
  const slowStore = createMockStore();
  const put = slowStore.put.bind(slowStore);
  slowStore.put = (key: string, data: Uint8Array) =>
    new Promise<void>((resolve) => {
      finishPut = () => put(key, data).then(resolve);
    });
  const sink = new StoreSink({
    stores: [slowStore],
    batchSize: 1,
    flushIntervalMs: 60_000,
  });

  const writing = sink.write([makeEvent("slow")]);
  let flushed = false;
  const flushing = sink.flush().then(() => {
    flushed = true;
  });
  await waitFor(() => finishPut !== null, "put started");
  assertEquals(flushed, false);
  finishPut!();
  await writing;
  await flushing;
  assertEquals(slowStore.written.size, 1);
  await sink.close();
});

Deno.test("StoreSink: flush is no-op when batch is empty", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.flush();
  await sink.close();

  assertEquals(store.written.size, 0);
});

Deno.test("StoreSink: close flushes pending events", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("pending")]);
  await sink.close();

  assertEquals(store.written.size, 1);
});

Deno.test("StoreSink: abort signal triggers close", async () => {
  const store = createMockStore();
  const ac = new AbortController();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
    signal: ac.signal,
  });

  await sink.write([makeEvent("before-abort")]);
  ac.abort();

  await waitFor(() => store.written.size >= 1, "abort signal flush");

  assertEquals(store.written.size, 1);
  await sink.close();
});

Deno.test("StoreSink: close is idempotent", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("test")]);
  await sink.close();
  await sink.close();
  await sink.close();

  assertEquals(store.written.size, 1);
});

Deno.test("StoreSink: slow store does not block subsequent batches", async () => {
  let writeCount = 0;
  const slowStore: AuditStore = {
    put(_key: string, _data: Uint8Array): Promise<void> {
      writeCount++;
      return new Promise((resolve) => setTimeout(resolve, 100));
    },
    get(): Promise<Uint8Array | null> {
      return Promise.resolve(null);
    },
    list(): Promise<string[]> {
      return Promise.resolve([]);
    },
    delete(): Promise<void> {
      return Promise.resolve();
    },
  };
  const sink = new StoreSink({
    stores: [slowStore],
    batchSize: 1,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("batch-1")]);
  await sink.write([makeEvent("batch-2")]);
  await sink.close();

  assertEquals(writeCount, 2);
});

Deno.test("StoreSink: timer flush during close does not duplicate events", async () => {
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 10,
  });

  await sink.write([makeEvent("event-1")]);

  await waitFor(() => store.written.size >= 1, "timer flush");

  await sink.close();

  assertEquals(store.written.size, 1);
  const content = decoder.decode([...store.written.values()][0]);
  const parsed = JSON.parse(content.trim());
  assertEquals(parsed.action, "event-1");
});

Deno.test("StoreSink: write accepts more events than fit in a spread call", async () => {
  // spreading a very large event list into push throws RangeError
  const count = 150_000;
  const store = createMockStore();
  const sink = new StoreSink({
    stores: [store],
    batchSize: count + 1,
    flushIntervalMs: 60_000,
  });
  const event = makeEvent("bulk");

  await sink.write(Array.from({ length: count }, () => event));
  await sink.close();

  let lines = 0;
  for (const data of store.written.values()) {
    lines += decoder.decode(data).trim().split("\n").length;
  }
  assertEquals(lines, count);
});

Deno.test("StoreSink: a tick runs with no active span when started under one", async () => {
  await withCapturedSpans(async () => {
    const flushSeen: (Span | undefined)[] = [];
    const gcSeen: (Span | undefined)[] = [];
    let recording = true;
    const store = createMockStore();
    const put = store.put.bind(store);
    const list = store.list.bind(store);
    store.put = (key, data) => {
      if (recording) flushSeen.push(trace.getActiveSpan());
      return put(key, data);
    };
    store.list = (prefix) => {
      if (recording) gcSeen.push(trace.getActiveSpan());
      return list(prefix);
    };
    await withSpan("swamp.cli", {}, async () => {
      // The constructor arms both the flush and the GC timer under the
      // caller's span.
      const sink = new StoreSink({
        stores: [{ store, retentionDays: 30 }],
        batchSize: 100,
        flushIntervalMs: 10,
        gcIntervalMs: 10,
      });
      try {
        // A periodic flush only writes when events are queued.
        await sink.write([makeEvent("first")]);
        await waitFor(() => flushSeen.length >= 1, "the first timed flush");
        await sink.write([makeEvent("second")]);
        await waitFor(() => flushSeen.length >= 2, "the second timed flush");
        await waitFor(() => gcSeen.length >= 2, "two GC ticks");
      } finally {
        recording = false;
        await sink.close();
      }
    });
    assert(flushSeen.length >= 2);
    assert(gcSeen.length >= 2);
    for (const span of [...flushSeen, ...gcSeen]) {
      assertEquals(span, undefined);
    }
  });
});

Deno.test("StoreSink: a date object no store took is retried under its key and reported pending until it lands", async () => {
  let failDate: string | null = "2026-10-07";
  const keys: string[] = [];
  const store = createMockStore();
  const put = store.put.bind(store);
  store.put = (key: string, data: Uint8Array) => {
    keys.push(key);
    if (failDate !== null && key.includes(failDate)) {
      return Promise.reject(new Error("store down"));
    }
    return put(key, data);
  };
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([
    {
      ...makeEvent("before"),
      timestamp: "2026-10-06T23:59:59.000Z",
      sequence: 1,
    } as AuditEvent,
    {
      ...makeEvent("after"),
      timestamp: "2026-10-07T00:00:01.000Z",
      sequence: 2,
    } as AuditEvent,
  ]);
  // The landed date is not sent again; the missed one is reported pending,
  // so the caller keeps it until the retry lands.
  const error = await assertRejects(
    () => sink.flush(),
    UnconfirmedEventsError,
  );
  assertEquals([...error.sequences ?? []], []);
  assertEquals([...error.pending ?? []], [2]);
  failDate = null;
  await sink.flush();

  const lateKeys = keys.filter((k) => k.includes("2026-10-07"));
  assertEquals(lateKeys.length, 3);
  assertEquals(new Set(lateKeys).size, 1);
  assertEquals(store.written.size, 2);
  await sink.close();
});

Deno.test("StoreSink: a retried date object no store has is handed back when the retry queue evicts it", async () => {
  const store = createMockStore();
  const put = store.put.bind(store);
  store.put = (key: string, data: Uint8Array) =>
    key.includes("2026-10-07")
      ? Promise.reject(new Error("store down"))
      : put(key, data);
  const sink = new StoreSink({
    stores: [store],
    batchSize: 100,
    flushIntervalMs: 60_000,
    maxRetryBytes: 1,
  });
  const event = (sequence: number, timestamp: string) =>
    ({ ...makeEvent(`e${sequence}`), timestamp, sequence }) as AuditEvent;

  await sink.write([
    event(1, "2026-10-06T23:59:58.000Z"),
    event(2, "2026-10-07T00:00:01.000Z"),
  ]);
  await assertRejects(() => sink.flush(), UnconfirmedEventsError);
  await sink.write([
    event(3, "2026-10-06T23:59:59.000Z"),
    event(4, "2026-10-07T00:00:02.000Z"),
  ]);
  const error = await assertRejects(
    () => sink.flush(),
    UnconfirmedEventsError,
  );
  // Event 2's object was evicted to make room and is now to be sent again;
  // event 4's is still being retried.
  assertEquals([...error.sequences ?? []], [2]);
  assertEquals([...error.pending ?? []], [4]);
  await sink.close().catch(() => {});
});

Deno.test("StoreSink: close reports unconfirmed events instead of rejecting", async () => {
  const sink = new StoreSink({
    stores: [{
      put: () => Promise.reject(new Error("store down")),
      get: () => Promise.resolve(null),
      list: () => Promise.resolve([]),
      delete: () => Promise.resolve(),
    }],
    batchSize: 100,
    flushIntervalMs: 60_000,
  });

  await sink.write([makeEvent("unstored")]);
  await sink.close();
});

Deno.test("StoreSink: evicting one store's retry does not report an object lost while another store's retry of it is in flight", async () => {
  let lateKey: string | null = null;
  let lateAttempts = 0;
  let landLate: () => void = () => {};
  const storeA: AuditStore = {
    put: (key: string) =>
      key.includes("2026-10-07")
        ? Promise.reject(new Error("A down"))
        : Promise.resolve(),
    get: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    delete: () => Promise.resolve(),
  };
  const storeB: AuditStore = {
    put(key: string): Promise<void> {
      if (!key.includes("2026-10-07")) return Promise.resolve();
      lateKey ??= key;
      if (key !== lateKey) return Promise.resolve();
      lateAttempts++;
      if (lateAttempts === 1) return Promise.reject(new Error("B down"));
      return new Promise((resolve) => {
        landLate = resolve;
      });
    },
    get: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    delete: () => Promise.resolve(),
  };
  const event = (sequence: number, timestamp: string) =>
    ({ ...makeEvent(`e${sequence}`), timestamp, sequence }) as AuditEvent;
  // Room for two one-event objects: both stores' retries of event 2 fit,
  // and a later two-event object evicts the older of them.
  const oneEvent = new TextEncoder().encode(
    JSON.stringify(event(2, "2026-10-07T00:00:01.000Z")) + "\n",
  ).byteLength;
  const sink = new StoreSink({
    stores: [storeA, storeB],
    batchSize: 2,
    flushIntervalMs: 60_000,
    maxRetryBytes: 2 * oneEvent,
  });

  await sink.write([
    event(1, "2026-10-06T23:59:58.000Z"),
    event(2, "2026-10-07T00:00:01.000Z"),
  ]);
  const flushing = sink.flush();
  await waitFor(() => lateAttempts === 2, "store B's retry in flight");
  await sink.write([
    event(3, "2026-10-07T00:00:02.000Z"),
    event(4, "2026-10-07T00:00:03.000Z"),
  ]);
  landLate();
  await flushing;
  await sink.close();
});
