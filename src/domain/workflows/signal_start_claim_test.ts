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
  clearRetiredSignalStart,
  clearVoidSignalStarts,
  currentSignalStart,
  decodeSignalStartRecord,
  encodeSignalStartRecord,
  endSignalStart,
  endSignalStartOfRun,
  endSignalStartsOfRuns,
  findSignalStart,
  findUnrecordedStarts,
  releaseUnrecordedSignalStart,
  removeSignalStartItem,
  sentBy,
  signalItemOf,
  type SignalStart,
  signalStartHead,
  type SignalStartRequest,
} from "./signal_start_claim.ts";
import {
  raiseSignalStartFloor,
  signalStartFloor,
} from "./signal_start_floor.ts";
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
  const list = store.listSignalStartItems.bind(store);
  store.listSignalStartItems = (...args) => {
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

Deno.test("countOpenSignalStarts: an item a run holds is counted for its workflow, one that has ended is not", async () => {
  const store = new InMemorySignalWaitStore();
  const open = await acquire(store, request({ scope: "A" }));
  const ended = await acquire(
    store,
    request({ workflowId: open.workflowId, scope: "B" }),
  );
  await endSignalStart(store, ended, NOW);
  await acquire(store, request({ scope: "C" }));
  assertEquals(await store.countOpenSignalStarts(open.workflowId), 1);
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

async function endedItem(
  store: InMemorySignalWaitStore,
  overrides: Partial<SignalStartRequest> = {},
) {
  const start = await acquire(store, request(overrides));
  await endSignalStart(store, start, NOW);
  const head = await signalStartHead(store, scopedWaitKey(start));
  assert(head.kind === "found" && head.record.kind === "end");
  return { start, end: head.record, at: scopedWaitKey(start) };
}

/** a claimant that read the item at one moment and creates its start later */
async function stalledClaim(
  store: InMemorySignalWaitStore,
  sent: SignalStartRequest,
  meanwhile: () => Promise<unknown>,
) {
  const create = store.createSignalStartRecord.bind(store);
  store.createSignalStartRecord = async (record) => {
    store.createSignalStartRecord = create;
    await meanwhile();
    return await create(record);
  };
  return await claimSignalStart(store, sent, NOW);
}

Deno.test("removeSignalStartItem: an ended item leaves no record, and its next run starts at generations never used before", async () => {
  const store = new InMemorySignalWaitStore();
  const { start, end, at } = await endedItem(store);
  assertEquals(await removeSignalStartItem(store, end, NOW), "removed");
  assertEquals(await store.listSignalStartGenerations(at), []);
  assertEquals((await currentSignalStart(store, start)).kind, "free");
  assertEquals(await signalStartFloor(store, start.workflowId), 4);

  const next = await acquire(store, request({ workflowId: start.workflowId }));
  assertEquals(next.generation, 5);
  assertEquals(await endSignalStart(store, next, NOW), "ended");
  const after = await acquire(store, request({ workflowId: start.workflowId }));
  assertEquals(after.generation, 7);
});

Deno.test("removeSignalStartItem: an item claimed since it was read is left as it is", async () => {
  const store = new InMemorySignalWaitStore();
  const { start, end, at } = await endedItem(store);
  const next = await acquire(store, request({ workflowId: start.workflowId }));
  assertEquals(await removeSignalStartItem(store, end, NOW), "taken");
  assertEquals(await store.listSignalStartGenerations(at), [1, 2, 3]);
  const current = await currentSignalStart(store, start);
  assert(current.kind === "held");
  assertEquals(current.start.runId, next.runId);
});

Deno.test("claimSignalStart: a claimant that read an item before it was removed does not hold it beside the item's next run", async () => {
  const store = new InMemorySignalWaitStore();
  const { start, end } = await endedItem(store);
  const next = request({ workflowId: start.workflowId });
  const late = await stalledClaim(
    store,
    request({ workflowId: start.workflowId }),
    async () => {
      await removeSignalStartItem(store, end, NOW);
      await acquire(store, next);
    },
  );
  assert(late.kind === "held", `expected held, got ${late.kind}`);
  assertEquals(late.start.runId, next.runId);
});

Deno.test("claimSignalStart: a claimant that read an empty item under an old floor does not hold it beside a run started since", async () => {
  const store = new InMemorySignalWaitStore();
  const workflowId = crypto.randomUUID();
  const next = request({ workflowId });
  const late = await stalledClaim(store, request({ workflowId }), async () => {
    const other = await endedItem(store, { workflowId, scope: "other" });
    await removeSignalStartItem(store, other.end, NOW);
    await acquire(store, next);
  });
  assert(late.kind === "held", `expected held, got ${late.kind}`);
  assertEquals(late.start.runId, next.runId);
});

Deno.test("signalStartHead: a start whose own end is gone holds nothing and is cleared, and one with no recorded end still counts", async () => {
  const store = new InMemorySignalWaitStore();
  const { start, at } = await endedItem(store);
  const next = await acquire(store, request({ workflowId: start.workflowId }));
  await store.removeSignalStartRecord({ ...at, generation: 1 });
  await store.removeSignalStartRecord({ ...at, generation: 2 });
  assertEquals((await signalStartHead(store, at)).kind, "none");
  await clearVoidSignalStarts(store, { at, generations: [3] });
  assertEquals(await store.listSignalStartGenerations(at), []);

  // written before starts recorded the end they were claimed over
  const { after: _after, ...older } = next;
  await store.createSignalStartRecord(older);
  await clearVoidSignalStarts(store, { at, generations: [3] });
  assertEquals((await currentSignalStart(store, start)).kind, "held");
});

Deno.test("clearRetiredSignalStart: a removal cut off part way blocks no claim, and is finished without touching the new run", async () => {
  const store = new InMemorySignalWaitStore();
  const { start, end, at } = await endedItem(store);
  const remove = store.removeSignalStartRecord.bind(store);
  store.removeSignalStartRecord = () => Promise.reject(new Error("cut off"));
  let failed = false;
  try {
    await removeSignalStartItem(store, end, NOW);
  } catch {
    failed = true;
  }
  assert(failed);
  store.removeSignalStartRecord = remove;
  assertEquals(await signalStartHead(store, at), { kind: "none", retired: 3 });

  const next = await acquire(store, request({ workflowId: start.workflowId }));
  await clearRetiredSignalStart(store, at, 3);
  assertEquals(await store.listSignalStartGenerations(at), [5]);
  const current = await currentSignalStart(store, start);
  assert(current.kind === "held");
  assertEquals(current.start.runId, next.runId);
});

Deno.test("claimSignalStart: a start costs the same store calls and listed names however many items have finished", async () => {
  const costOfStart = async (finished: number) => {
    const store = new InMemorySignalWaitStore();
    const workflowId = crypto.randomUUID();
    for (let each = 0; each < finished; each++) {
      await endedItem(store, { workflowId, scope: `done-${each}` });
    }
    let calls = 0;
    let listed = 0;
    const counting = new Proxy(store, {
      get(target, name) {
        const member = Reflect.get(target, name, target);
        if (typeof member !== "function") return member;
        return async (...args: unknown[]) => {
          calls++;
          const result = await member.apply(target, args);
          if (Array.isArray(result)) listed += result.length;
          if (name === "countOpenSignalStarts") listed += result;
          return result;
        };
      },
    });
    await counting.countOpenSignalStarts(workflowId);
    const claim = await claimSignalStart(
      counting,
      request({ workflowId }),
      NOW,
    );
    assertEquals(claim.kind, "acquired");
    return { calls, listed };
  };
  assertEquals(await costOfStart(1000), await costOfStart(10));
});

Deno.test("removeSignalStartItem: records go lowest first and the retired one last, so a cut-off removal never frees a generation over an end still there", async () => {
  const store = new InMemorySignalWaitStore();
  const { end } = await endedItem(store);
  const removed: number[] = [];
  const remove = store.removeSignalStartRecord.bind(store);
  store.removeSignalStartRecord = (at) => {
    removed.push(at.generation);
    return remove(at);
  };
  await removeSignalStartItem(store, end, NOW);
  assertEquals(removed, [1, 2, 3]);
});

Deno.test("signalStartHead: an end written for an unrecorded run after its item was removed does not count, nor does a start claimed over it", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  const at = scopedWaitKey(start);
  const late = {
    kind: "end" as const,
    workflowId: start.workflowId,
    key: start.key,
    scope: start.scope,
    generation: start.generation + 1,
    recordedAt: NOW.toISOString(),
    runId: start.runId,
    workflowName: start.workflowName,
    unrecorded: true as const,
  };
  await store.createSignalStartRecord(late);
  const over = {
    ...start,
    floor: undefined,
    generation: late.generation + 1,
    runId: crypto.randomUUID(),
    after: late.runId,
  };
  await store.createSignalStartRecord(over);
  const counted = await signalStartHead(store, at);
  assert(counted.kind === "found");
  assertEquals(counted.record.generation, over.generation);

  await store.removeSignalStartRecord({ ...at, generation: start.generation });
  assertEquals((await signalStartHead(store, at)).kind, "none");
  await store.removeSignalStartRecord({ ...at, generation: over.generation });
  assertEquals((await signalStartHead(store, at)).kind, "none");
});

Deno.test("releaseUnrecordedSignalStart: a start that held its item is ended, and one claimed over an old floor is removed unless that is not allowed", async () => {
  for (
    const { raised, allowed, left } of [
      { raised: false, allowed: true, left: 2 },
      { raised: true, allowed: true, left: 0 },
      { raised: true, allowed: false, left: 2 },
    ]
  ) {
    const store = new InMemorySignalWaitStore();
    const start = await acquire(store, request());
    if (raised) await raiseSignalStartFloor(store, start.workflowId, 8);
    assertEquals(
      await releaseUnrecordedSignalStart(store, start, NOW, {
        notStarted: true,
        mayRemove: () => Promise.resolve(allowed),
      }),
      "released",
    );
    assertEquals(store.signalStartRecords.size, left);
    assertEquals((await currentSignalStart(store, start)).kind, "free");
  }
});

Deno.test("endSignalStart: a retired record in the way is not taken for the end, and the item it frees reads as ended", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  const create = store.createSignalStartRecord.bind(store);
  store.createSignalStartRecord = async (record) => {
    store.createSignalStartRecord = create;
    assertEquals(await removeSignalStartItem(store, start, NOW), "removed");
    // cut off before it cleared the item
    await create(start);
    await create({
      kind: "retired",
      workflowId: start.workflowId,
      key: start.key,
      scope: start.scope,
      generation: start.generation + 1,
      recordedAt: NOW.toISOString(),
    });
    return await create(record);
  };
  assertEquals(await endSignalStart(store, start, NOW), "ended");
  const head = await signalStartHead(store, scopedWaitKey(start));
  assertEquals(head, { kind: "none", retired: start.generation + 1 });
});

Deno.test("releaseUnrecordedSignalStart: an item released meanwhile is left as it is, without raising the floor", async () => {
  const store = new InMemorySignalWaitStore();
  const start = await acquire(store, request());
  await raiseSignalStartFloor(store, start.workflowId, 8);
  await endSignalStart(store, start, NOW);
  const next = await acquire(
    store,
    request({ workflowId: start.workflowId, scope: start.scope }),
  );
  assertEquals(
    await releaseUnrecordedSignalStart(store, start, NOW, {
      notStarted: true,
      mayRemove: () => Promise.resolve(true),
    }),
    "released",
  );
  assertEquals(await signalStartFloor(store, start.workflowId), 8);
  const current = await currentSignalStart(store, next);
  assert(current.kind === "held");
  assertEquals(current.start.runId, next.runId);
});

Deno.test("endSignalStart: an end its claimant writes late for a run nobody recorded does not count once another serve has removed the item", async () => {
  for (const options of [{ notStarted: true }, { unrecorded: true }]) {
    const store = new InMemorySignalWaitStore();
    const start = await acquire(store, request());
    await raiseSignalStartFloor(store, start.workflowId, 8);
    const create = store.createSignalStartRecord.bind(store);
    store.createSignalStartRecord = async (record) => {
      store.createSignalStartRecord = create;
      await releaseUnrecordedSignalStart(store, start, NOW, {
        notStarted: true,
        mayRemove: () => Promise.resolve(true),
      });
      assertEquals(store.signalStartRecords.size, 0);
      return await create(record);
    };
    await endSignalStart(store, start, NOW, options);
    assertEquals(store.signalStartRecords.size, 1);
    assertEquals(
      await signalStartHead(store, scopedWaitKey(start)),
      { kind: "none" },
    );
  }
});

/** a claim over the floor from before the item was removed, as a crash left it */
function crashedClaim(workflowId: string): SignalStart {
  return {
    ...request({ workflowId }),
    kind: "start",
    chain: undefined,
    generation: 1,
    floor: 0,
    recordedAt: NOW.toISOString(),
  };
}

Deno.test("releaseUnrecordedSignalStart: a crashed claim under another run's end, which does not count, is released and the item claimed again", async () => {
  const store = new InMemorySignalWaitStore();
  const start = crashedClaim(crypto.randomUUID());
  await raiseSignalStartFloor(store, start.workflowId, 6);
  await store.createSignalStartRecord(start);
  await store.createSignalStartRecord({
    kind: "end",
    workflowId: start.workflowId,
    key: start.key,
    scope: start.scope,
    generation: 2,
    recordedAt: NOW.toISOString(),
    runId: crypto.randomUUID(),
    workflowName: start.workflowName,
    unrecorded: true,
  });
  assertEquals((await currentSignalStart(store, start)).kind, "held");
  assertEquals(
    await releaseUnrecordedSignalStart(store, start, NOW, {
      notStarted: true,
      mayRemove: () => Promise.resolve(true),
    }),
    "released",
  );
  assertEquals(store.signalStartRecords.size, 0);
  const next = await acquire(store, request({ workflowId: start.workflowId }));
  assertEquals(next.generation, 7);
});

Deno.test("endSignalStart: a claim that takes the generation while another run's start there is released is not left stuck", async () => {
  const store = new InMemorySignalWaitStore();
  const workflowId = crypto.randomUUID();
  const [first, second] = [crashedClaim(workflowId), crashedClaim(workflowId)];
  await raiseSignalStartFloor(store, workflowId, 6);
  await store.createSignalStartRecord(first);
  const create = store.createSignalStartRecord.bind(store);
  store.createSignalStartRecord = async (record) => {
    store.createSignalStartRecord = create;
    await store.removeSignalStartRecord({
      ...scopedWaitKey(first),
      generation: first.generation,
    });
    await create(second);
    return await create(record);
  };
  await endSignalStart(store, first, NOW, { notStarted: true });
  assertEquals(store.signalStartRecords.size, 2);
  await releaseUnrecordedSignalStart(store, second, NOW, {
    notStarted: true,
    mayRemove: () => Promise.resolve(true),
  });
  await acquire(store, request({ workflowId }));
});

Deno.test("endSignalStart: another run's start at the same generation is left as it is", async () => {
  const store = new InMemorySignalWaitStore();
  const workflowId = crypto.randomUUID();
  await store.createSignalStartRecord(crashedClaim(workflowId));
  assertEquals(
    await endSignalStart(store, crashedClaim(workflowId), NOW),
    "ended",
  );
  assertEquals(store.signalStartRecords.size, 1);
});

Deno.test("removeSignalStartItem: an ended item under a start that does not count is removed, and can be claimed again", async () => {
  const store = new InMemorySignalWaitStore();
  const { end } = await endedItem(store);
  await store.createSignalStartRecord({
    ...crashedClaim(end.workflowId),
    scope: end.scope,
    generation: end.generation + 1,
    floor: undefined,
    after: crypto.randomUUID(),
  });
  const again = request({ workflowId: end.workflowId, scope: end.scope });
  assertEquals((await claimSignalStart(store, again, NOW)).kind, "contended");
  assertEquals(await removeSignalStartItem(store, end, NOW), "removed");
  assertEquals(store.signalStartRecords.size, 0);
  await acquire(store, again);
});
