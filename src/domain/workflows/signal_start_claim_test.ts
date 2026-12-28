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
import {
  claimSignalStart,
  countOpenItems,
  currentSignalStart,
  decodeSignalStartRecord,
  encodeSignalStartRecord,
  endSignalStart,
  endSignalStartOfRun,
  endSignalStartsOfRuns,
  findSignalStart,
  findUnrecordedStarts,
  sentBy,
  signalItemOf,
  type SignalStart,
  type SignalStartRequest,
} from "./signal_start_claim.ts";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";
import { scopedWaitKey } from "./wait_scope.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

function request(
  overrides: Partial<SignalStartRequest> = {},
): SignalStartRequest {
  return {
    workflowId: crypto.randomUUID(),
    workflowName: "deploy",
    key: "pr-opened",
    scope: "PR-1",
    runId: crypto.randomUUID(),
    receiptId: crypto.randomUUID(),
    receivedAt: NOW.toISOString(),
    submittedBy: "user:alice",
    ...overrides,
  };
}

async function acquire(
  store: InMemorySignalWaitStore,
  sent: SignalStartRequest,
): Promise<SignalStart> {
  const claim = await claimSignalStart(store, sent, NOW);
  assert(claim.kind === "acquired", `expected acquired, got ${claim.kind}`);
  return claim.start;
}

Deno.test("claimSignalStart: a free item is claimed for the run, and a second claim finds it held", async () => {
  const store = new InMemorySignalWaitStore();
  const first = request();
  const start = await acquire(store, first);
  assertEquals(start.generation, 1);
  assertEquals(start.runId, first.runId);

  const second = await claimSignalStart(
    store,
    request({ workflowId: first.workflowId, runId: crypto.randomUUID() }),
    NOW,
  );
  assertEquals(second.kind, "held");
  assert(second.kind === "held");
  assertEquals(second.start.runId, first.runId);
});

Deno.test("claimSignalStart: each scope of a key is an item of its own", async () => {
  const store = new InMemorySignalWaitStore();
  const one = request({ scope: "PR-1" });
  await acquire(store, one);
  const other = await claimSignalStart(
    store,
    request({ workflowId: one.workflowId, scope: "PR-2" }),
    NOW,
  );
  assertEquals(other.kind, "acquired");
});

Deno.test("claimSignalStart: an unscoped trigger holds the whole workflow as one item", async () => {
  const store = new InMemorySignalWaitStore();
  const first = request({ scope: undefined });
  await acquire(store, first);
  const second = await claimSignalStart(
    store,
    request({ workflowId: first.workflowId, scope: undefined }),
    NOW,
  );
  assertEquals(second.kind, "held");
});

Deno.test("endSignalStart: an ended start frees the item for the next run at the next generation", async () => {
  const store = new InMemorySignalWaitStore();
  const first = request();
  const start = await acquire(store, first);
  assertEquals(await endSignalStart(store, start, NOW), "ended");
  assertEquals((await currentSignalStart(store, first)).kind, "free");

  const next = await acquire(
    store,
    request({ workflowId: first.workflowId }),
  );
  assertEquals(next.generation, 3);
});

Deno.test("endSignalStart: ending a start twice answers ended and writes nothing more", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  assertEquals(await endSignalStart(store, start, NOW), "ended");
  const records = store.signalStartRecords.size;
  assertEquals(await endSignalStart(store, start, NOW), "ended");
  assertEquals(store.signalStartRecords.size, records);
});

Deno.test("endSignalStartsOfRuns: only the items of the named runs are released", async () => {
  const store = new InMemorySignalWaitStore();
  const ending = await acquire(store, request({ scope: "A" }));
  const staying = await acquire(
    store,
    request({ workflowId: ending.workflowId, scope: "B" }),
  );
  const ended = await endSignalStartsOfRuns(
    store,
    new Set([ending.runId]),
    NOW,
  );
  assertEquals(ended.map((start) => start.runId), [ending.runId]);
  assertEquals((await currentSignalStart(store, ending)).kind, "free");
  assertEquals((await currentSignalStart(store, staying)).kind, "held");
});

Deno.test("endSignalStartOfRun: a run that recorded its item reads that item alone and releases it", async () => {
  const store = new InMemorySignalWaitStore();
  const ending = await acquire(store, request({ scope: "A" }));
  const staying = await acquire(
    store,
    request({ workflowId: ending.workflowId, scope: "B" }),
  );
  let listed = 0;
  const list = store.listSignalStartHeads.bind(store);
  store.listSignalStartHeads = (...args) => {
    listed++;
    return list(...args);
  };

  await endSignalStartOfRun(store, {
    id: ending.runId,
    workflowId: ending.workflowId,
    signalItem: signalItemOf(ending),
  }, NOW);

  assertEquals(listed, 0);
  assertEquals((await currentSignalStart(store, ending)).kind, "free");
  assertEquals((await currentSignalStart(store, staying)).kind, "held");
});

Deno.test("endSignalStartOfRun: another run's start on the recorded item is kept, and a run with no recorded item lists its workflow", async () => {
  const store = new InMemorySignalWaitStore();
  const holder = await acquire(store, request({ scope: "A" }));
  await endSignalStartOfRun(store, {
    id: crypto.randomUUID(),
    workflowId: holder.workflowId,
    signalItem: signalItemOf(holder),
  }, NOW);
  assertEquals((await currentSignalStart(store, holder)).kind, "held");

  await endSignalStartOfRun(store, {
    id: holder.runId,
    workflowId: holder.workflowId,
  }, NOW);
  assertEquals((await currentSignalStart(store, holder)).kind, "free");
});

Deno.test("signalItemOf: an unscoped item records no scope hash", () => {
  assertEquals(signalItemOf({ workflowId: "w", key: "k" }), { key: "k" });
  assertEquals(
    signalItemOf({ workflowId: "w", key: "k", scope: "A" }).scopeHash,
    scopedWaitKey({ workflowId: "w", key: "k", scope: "A" }).scopeHash,
  );
});

Deno.test("findSignalStart: an idempotency key names only its own sender's start", async () => {
  const store = new InMemorySignalWaitStore();
  const sent = request({ idempotencyKey: "k-1" });
  await acquire(store, sent);
  assertEquals(
    (await findSignalStart(
      store,
      sent,
      sentBy({ idempotencyKey: "k-1", submittedBy: "user:alice" }),
    ))?.runId,
    sent.runId,
  );
  assertEquals(
    await findSignalStart(
      store,
      sent,
      sentBy({ idempotencyKey: "k-1", submittedBy: "user:mallory" }),
    ),
    undefined,
  );
});

Deno.test("findSignalStart: a start of the same item stays found after its run ended", async () => {
  const store = new InMemorySignalWaitStore();
  const sent = request({ idempotencyKey: "k-2" });
  const start = await acquire(store, sent);
  await endSignalStart(store, start, NOW);
  const found = await findSignalStart(
    store,
    sent,
    sentBy({ idempotencyKey: "k-2", submittedBy: "user:alice" }),
  );
  assertEquals(found?.runId, sent.runId);
});

Deno.test("decodeSignalStartRecord: a record stored at another item's address reads as unreadable", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  const encoded = encodeSignalStartRecord(start);
  const elsewhere = decodeSignalStartRecord(encoded, {
    workflowId: start.workflowId,
    key: "other-key",
    scopeHash: undefined,
    generation: start.generation,
  });
  assertEquals(elsewhere, { kind: "unreadable" });
  assertEquals(
    decodeSignalStartRecord(encoded, {
      workflowId: start.workflowId,
      key: start.key,
      scopeHash: scopedWaitKey(start).scopeHash,
      generation: start.generation,
    }),
    { kind: "found", record: start },
  );
});

Deno.test("findSignalStart: a start whose run the server refused is not found, so a retry is not answered with it", async () => {
  const store = new InMemorySignalWaitStore();
  const sent = request({ idempotencyKey: "k-3" });
  const start = await acquire(store, sent);
  await endSignalStart(store, start, NOW, { notStarted: true });
  assertEquals(
    await findSignalStart(
      store,
      sent,
      sentBy({ idempotencyKey: "k-3", submittedBy: "user:alice" }),
    ),
    undefined,
  );
});

Deno.test("countOpenItems: an item whose highest record is a start is open, one that has ended is not", async () => {
  const store = new InMemorySignalWaitStore();
  const open = await acquire(store, request({ scope: "A" }));
  const ended = await acquire(
    store,
    request({ workflowId: open.workflowId, scope: "B" }),
  );
  await endSignalStart(store, ended, NOW);
  await acquire(store, request({ scope: "C" }));
  assertEquals(await store.countOpenSignalStarts(open.workflowId), 1);
  assertEquals(
    countOpenItems(store.signalStartRecords.keys()),
    2,
  );
});

Deno.test("endSignalStart: an item keeps only the records a repeated idempotency key is looked for in, and never loses its highest", async () => {
  const store = new InMemorySignalWaitStore();
  const first = await acquire(store, request({ scope: "A" }));
  const at = scopedWaitKey(first);
  await endSignalStart(store, first, NOW);
  let last = first;
  for (let each = 0; each < 5; each++) {
    last = await acquire(
      store,
      request({
        workflowId: first.workflowId,
        scope: "A",
        idempotencyKey: `k-${each}`,
      }),
    );
    await endSignalStart(store, last, NOW);
  }
  const generations = (await store.listSignalStartGenerations(at)).sort((
    a,
    b,
  ) => a - b);
  assertEquals(generations, [9, 10, 11, 12]);
  assertEquals(
    (await findSignalStart(
      store,
      last,
      sentBy({
        idempotencyKey: "k-4",
        submittedBy: last.submittedBy,
      }),
    ))?.runId,
    last.runId,
  );
  const next = await acquire(
    store,
    request({ workflowId: first.workflowId, scope: "A" }),
  );
  assertEquals(next.generation, 13);
});

Deno.test("claimSignalStart: two serves starting one lost run again under its run id do not both win", async () => {
  const store = new InMemorySignalWaitStore();
  const lost = request();
  const owner = (instanceId: string) => ({ instanceId, pid: 1 });
  const claims = await Promise.all(
    ["one", "two"].map((id) =>
      claimSignalStart(store, { ...lost, owner: owner(id), restarts: 1 }, NOW)
    ),
  );
  assertEquals(claims.map((claim) => claim.kind).sort(), ["acquired", "held"]);
});

Deno.test("decodeSignalStartRecord: a malformed owner reads as none, so the record stays readable", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  const read = decodeSignalStartRecord(
    new TextEncoder().encode(JSON.stringify({ ...start, owner: { pid: "x" } })),
    { ...scopedWaitKey(start), generation: start.generation },
  );
  assert(read.kind === "found" && read.record.kind === "start");
  assertEquals(read.record.owner, undefined);
});

Deno.test("findUnrecordedStarts: names the sender's starts that name no run, and no start that ran or is held", async () => {
  const store = new InMemorySignalWaitStore();
  const sent = request({ idempotencyKey: "k-1" });
  const mine = sentBy({ idempotencyKey: "k-1", submittedBy: "user:alice" });
  const lost = await acquire(store, sent);
  assertEquals(await findUnrecordedStarts(store, sent, mine), []);
  await endSignalStart(store, lost, NOW, { notStarted: true });
  assertEquals(await findUnrecordedStarts(store, sent, mine), [lost]);
  assertEquals(
    await findUnrecordedStarts(
      store,
      sent,
      sentBy({ idempotencyKey: "k-1", submittedBy: "user:mallory" }),
    ),
    [],
  );

  const ran = await acquire(store, { ...sent, runId: crypto.randomUUID() });
  await endSignalStart(store, ran, NOW);
  assertEquals(await findUnrecordedStarts(store, sent, mine), [lost]);
});
