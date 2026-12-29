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
import {
  AuditChainState,
  AuditQueryService,
  type AuditStore,
  createAuditEvent,
} from "../domain/serve_audit/mod.ts";
import { auditEventKey } from "../domain/serve_audit/audit_event_key.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { recoverChainHead } from "./audit_chain_recovery.ts";
import { StoreSink } from "./audit_sinks/store_sink.ts";

await initializeLogging({});

const NOW = new Date("2026-09-04T12:00:00.000Z");
const TODAY = "2026-09-04";
const YESTERDAY = "2026-09-03";

class CountingStore implements AuditStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly gets: string[] = [];
  readonly lists: string[] = [];
  inFlight = 0;
  peak = 0;

  put(key: string, data: Uint8Array): Promise<void> {
    this.objects.set(key, data);
    return Promise.resolve();
  }
  async get(key: string): Promise<Uint8Array | null> {
    this.gets.push(key);
    this.peak = Math.max(this.peak, ++this.inFlight);
    await Promise.resolve();
    this.inFlight--;
    return this.objects.get(key) ?? null;
  }
  list(prefix: string): Promise<string[]> {
    this.lists.push(prefix);
    return Promise.resolve(
      [...this.objects.keys()].filter((key) => key.startsWith(prefix)),
    );
  }
  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

function line(sequence: number): string {
  return JSON.stringify({ version: 1, sequence, digest: `digest-${sequence}` });
}

function add(store: CountingStore, key: string, content: string): string {
  store.objects.set(key, new TextEncoder().encode(content));
  return key;
}

function addSequenced(store: CountingStore, day: string, seqs: number[]) {
  return add(store, auditEventKey(day, seqs), seqs.map(line).join("\n") + "\n");
}

function addUnsequenced(store: CountingStore, day: string, seqs: number[]) {
  return add(store, auditEventKey(day, null), seqs.map(line).join("\n") + "\n");
}

function headAt(sequence: number) {
  return { sequence, previousDigest: `digest-${sequence}` };
}

Deno.test("recoverChainHead: reads one object however many the day holds", async () => {
  const store = new CountingStore();
  let newest = "";
  for (let i = 0; i < 1000; i++) {
    const n = (i * 7) % 1000;
    const key = addSequenced(store, TODAY, [2 * n + 1, 2 * n + 2]);
    if (n === 999) newest = key;
  }

  assertEquals(await recoverChainHead(store, NOW), headAt(2000));
  assertEquals(store.gets, [newest]);
  assertEquals(store.lists, [`events/${TODAY}/`]);
});

Deno.test("recoverChainHead: finds the head in an object without a sequence in its name", async () => {
  const store = new CountingStore();
  addSequenced(store, TODAY, [1, 2]);
  addUnsequenced(store, TODAY, [5, 6]);
  addUnsequenced(store, TODAY, [3, 4]);

  assertEquals(await recoverChainHead(store, NOW), headAt(6));
  assertEquals(store.gets.length, 2);
});

Deno.test("recoverChainHead: finds the head in a sequenced object beside unsequenced ones", async () => {
  const store = new CountingStore();
  addUnsequenced(store, TODAY, [1, 2]);
  addSequenced(store, TODAY, [3]);
  addSequenced(store, TODAY, [4, 5]);

  assertEquals(await recoverChainHead(store, NOW), headAt(5));
  assertEquals(store.gets.length, 2);
});

Deno.test("recoverChainHead: reads every unsequenced object, at most 16 at a time", async () => {
  const store = new CountingStore();
  for (let n = 1; n <= 100; n++) addUnsequenced(store, TODAY, [(n * 7) % 101]);

  assertEquals(await recoverChainHead(store, NOW), headAt(100));
  assertEquals(store.gets.length, 100);
  assertEquals(store.peak, 16);
});

Deno.test("recoverChainHead: falls back to the next object when the newest holds no usable event", async () => {
  const otherVersion = JSON.stringify({ version: 2, sequence: 3, digest: "d" });
  for (const content of ["", "not json\n", "null\n", otherVersion]) {
    const store = new CountingStore();
    addSequenced(store, TODAY, [1]);
    addSequenced(store, TODAY, [2]);
    add(store, auditEventKey(TODAY, [3]), content);

    assertEquals(await recoverChainHead(store, NOW), headAt(2), content);
    assertEquals(store.gets.length, 2, content);
  }
});

Deno.test("recoverChainHead: falls back when the newest object is deleted after the listing", async () => {
  const store = new CountingStore();
  addSequenced(store, TODAY, [1]);
  const gone = addSequenced(store, TODAY, [2]);
  const list = store.list.bind(store);
  store.list = async (prefix) => {
    const keys = await list(prefix);
    store.objects.delete(gone);
    return keys;
  };

  assertEquals(await recoverChainHead(store, NOW), headAt(1));
});

Deno.test("recoverChainHead: takes the sequence from the event, not the name", async () => {
  const store = new CountingStore();
  add(store, auditEventKey(TODAY, [900]), line(4) + "\n");
  addSequenced(store, TODAY, [8]);

  assertEquals(await recoverChainHead(store, NOW), headAt(8));
});

Deno.test("recoverChainHead: goes back a day at a time, up to 14 days", async () => {
  const store = new CountingStore();
  addSequenced(store, YESTERDAY, [3]);
  addSequenced(store, "2026-09-02", [2]);
  assertEquals(await recoverChainHead(store, NOW), headAt(3));
  assertEquals(store.lists.length, 2);

  const oldest = new CountingStore();
  addSequenced(oldest, "2026-08-22", [1]);
  assertEquals(await recoverChainHead(oldest, NOW), headAt(1));

  const tooOld = new CountingStore();
  addSequenced(tooOld, "2026-08-21", [1]);
  assertEquals(await recoverChainHead(tooOld, NOW), null);
  assertEquals(tooOld.lists.length, 14);
});

Deno.test("recoverChainHead: returns null when a read fails", async () => {
  const store = new CountingStore();
  addSequenced(store, TODAY, [1]);
  store.get = () => Promise.reject(new Error("unavailable"));

  assertEquals(await recoverChainHead(store, NOW), null);
});

Deno.test("recoverChainHead: a chain continued from what StoreSink wrote verifies", async () => {
  const store = new CountingStore();
  const write = async (chain: AuditChainState, count: number) => {
    const sink = new StoreSink({ stores: [store], flushIntervalMs: 60_000 });
    try {
      for (let i = 0; i < count; i++) {
        const event = createAuditEvent({
          instanceId: "inst-1",
          category: "auth",
          stage: "response",
          outcome: "success",
          action: "test.action",
          resourceKind: "access",
          resourceName: "*",
          principalKind: "user",
          principalId: "test-user",
          initiatedBy: "user:test-user",
          sourceIp: "127.0.0.1",
          requestId: crypto.randomUUID(),
        });
        await sink.write([
          await chain.chain({ ...event, timestamp: NOW.toISOString() }),
        ]);
        await sink.flush();
      }
    } finally {
      await sink.close();
    }
  };
  await write(new AuditChainState(), 12);

  const head = await recoverChainHead(store, NOW);
  assertEquals(head?.sequence, 12);
  assertEquals(store.gets.length, 1);
  await write(new AuditChainState(head!.sequence, head!.previousDigest), 3);

  const result = await new AuditQueryService(store).verify(
    `${TODAY}T00:00:00.000Z`,
    `${TODAY}T23:59:59.999Z`,
  );
  assertEquals([result.valid, result.eventsChecked], [true, 15]);
});
