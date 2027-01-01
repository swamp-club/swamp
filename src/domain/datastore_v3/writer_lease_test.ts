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
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  fenceKey,
  type FenceRecord,
  heartbeatKey,
  judgeWriterLease,
  LOCAL_QUEUE_CADENCE,
  parseWriterLeaseKey,
  readWriterLeaseRecords,
  releasedKey,
  SERVE_WRITER_LEASE_TTL_MS,
  UNKNOWN_HOLDER_LEASE_TTL_MS,
  WRITER_FENCED_CODE,
  WRITER_LEASE_CLOCK_SKEW_MS,
  WriterFencedError,
  WriterLease,
  WriterLeaseBusyError,
  type WriterLeaseInspection,
  type WriterLeaseJudgement,
  type WriterLeaseStore,
} from "./writer_lease.ts";

const NOW = Date.parse("2026-10-13T12:00:00.000Z");
const TTL = 30_000;

function record(overrides: Partial<FenceRecord> = {}): FenceRecord {
  return {
    fence: 3,
    holder: "test@host-a",
    hostname: "host-a",
    pid: 100,
    nonce: "nonce-3",
    ttlMs: TTL,
    acquiredAt: new Date(NOW - 5_000).toISOString(),
    ...overrides,
  };
}

function judgement(
  overrides: Partial<WriterLeaseJudgement> = {},
): WriterLeaseJudgement {
  return {
    now: NOW,
    judgeHolder: () => "unknown",
    ttlMs: TTL,
    ...overrides,
  };
}

Deno.test("judgeWriterLease: no fence ever taken is free", () => {
  assertEquals(judgeWriterLease({ released: false }, judgement()), {
    kind: "free",
  });
});

Deno.test("judgeWriterLease: a fence renewed within its TTL is held", () => {
  assertEquals(
    judgeWriterLease(
      { fence: 3, record: record(), released: false },
      judgement(),
    ),
    { kind: "held", holderUnknown: false },
  );
});

Deno.test("judgeWriterLease: a released fence is expired, whoever holds it", () => {
  assertEquals(
    judgeWriterLease(
      { fence: 3, record: record(), released: true },
      judgement(),
    ),
    { kind: "expired", reason: "released" },
  );
});

Deno.test("judgeWriterLease: a holder judged gone is expired at once", () => {
  const gone = judgement({ judgeHolder: () => "gone" });
  assertEquals(
    judgeWriterLease({ fence: 3, record: record(), released: false }, gone),
    { kind: "expired", reason: "process-gone" },
  );
});

Deno.test("judgeWriterLease: a holder judged alive or unknown is held until its TTL plus skew (swamp-club#3564)", () => {
  for (const verdict of ["alive", "unknown"] as const) {
    const judge = (now: number) =>
      judgeWriterLease(
        { fence: 3, record: record(), released: false },
        judgement({ now, judgeHolder: () => verdict }),
      );
    assertEquals(judge(NOW).kind, "held");
    const expiry = NOW - 5_000 + TTL + WRITER_LEASE_CLOCK_SKEW_MS;
    assertEquals(judge(expiry).kind, "held");
    assertEquals(judge(expiry + 1), { kind: "expired", reason: "ttl" });
  }
});

Deno.test("judgeWriterLease: the holder is judged by the record it took the fence with", () => {
  const seen: FenceRecord[] = [];
  const process = { host: "shared-host#pid:[4026532001]", bootId: "b" };
  judgeWriterLease(
    { fence: 3, record: record({ process }), released: false },
    judgement({
      judgeHolder: (r) => {
        seen.push(r);
        return "unknown";
      },
    }),
  );
  assertEquals(seen.map((r) => r.process), [process]);
});

Deno.test("judgeWriterLease: expiry is the TTL plus the clock-skew allowance after the last renewal", () => {
  const lastRenewal = NOW - 60_000;
  const records = {
    fence: 3,
    record: record({ acquiredAt: new Date(NOW - 600_000).toISOString() }),
    renewedAt: lastRenewal,
    released: false,
  };
  const at = (now: number) => judgeWriterLease(records, judgement({ now }));
  const expiresAfter = lastRenewal + TTL + WRITER_LEASE_CLOCK_SKEW_MS;
  assertEquals(at(expiresAfter).kind, "held");
  assertEquals(at(expiresAfter + 1), { kind: "expired", reason: "ttl" });
  assertEquals(
    judgeWriterLease(
      records,
      judgement({ now: lastRenewal + TTL + 1, clockSkewMs: 0 }),
    ).kind,
    "expired",
  );
});

Deno.test("judgeWriterLease: an unreadable fence record is held only while its heartbeat is fresh", () => {
  // A live holder that has not finished writing its record has renewed.
  assertEquals(
    judgeWriterLease(
      { fence: 3, renewedAt: NOW - 1_000, released: false },
      judgement(),
    ),
    { kind: "held", holderUnknown: true },
  );
  // A holder that crashed mid-write left no heartbeat.
  assertEquals(
    judgeWriterLease({ fence: 3, released: false }, judgement()),
    { kind: "expired", reason: "unreadable" },
  );
  // Or one too old, by the judging writer's TTL plus the allowance.
  assertEquals(
    judgeWriterLease(
      {
        fence: 3,
        renewedAt: NOW - TTL - WRITER_LEASE_CLOCK_SKEW_MS - 1,
        released: false,
      },
      judgement(),
    ),
    { kind: "expired", reason: "unreadable" },
  );
});

Deno.test("judgeWriterLease: a record is judged on the TTL it carries, not the judge's", () => {
  const lastRenewal = NOW - 60_000;
  const recordWith = (ttlMs: number) => ({
    fence: 3,
    record: record({
      ttlMs,
      acquiredAt: new Date(NOW - 600_000).toISOString(),
    }),
    renewedAt: lastRenewal,
    released: false,
  });
  const serveJudge = (now: number) =>
    judgement({ now, ttlMs: SERVE_WRITER_LEASE_TTL_MS });
  const longHeld = lastRenewal + TTL + WRITER_LEASE_CLOCK_SKEW_MS;
  assertEquals(
    judgeWriterLease(recordWith(TTL), serveJudge(longHeld)).kind,
    "held",
  );
  assertEquals(
    judgeWriterLease(recordWith(TTL), serveJudge(longHeld + 1)),
    { kind: "expired", reason: "ttl" },
  );
  const shortHeld = lastRenewal + SERVE_WRITER_LEASE_TTL_MS +
    WRITER_LEASE_CLOCK_SKEW_MS;
  for (const ttlMs of [SERVE_WRITER_LEASE_TTL_MS, TTL]) {
    const at = (now: number) =>
      judgeWriterLease(
        recordWith(SERVE_WRITER_LEASE_TTL_MS),
        judgement({ now, ttlMs }),
      );
    assertEquals(at(shortHeld).kind, "held");
    assertEquals(at(shortHeld + 1), { kind: "expired", reason: "ttl" });
  }
});

Deno.test("judgeWriterLease: an unreadable record is held for the longest TTL any holder records, whatever the judge's", () => {
  const renewedAt = NOW - 60_000;
  const at = (now: number) =>
    judgeWriterLease(
      { fence: 3, renewedAt, released: false },
      judgement({ now, ttlMs: SERVE_WRITER_LEASE_TTL_MS }),
    );
  const heldUntil = renewedAt + UNKNOWN_HOLDER_LEASE_TTL_MS +
    WRITER_LEASE_CLOCK_SKEW_MS;
  assertEquals(at(heldUntil), { kind: "held", holderUnknown: true });
  assertEquals(at(heldUntil + 1), { kind: "expired", reason: "unreadable" });
});

Deno.test("fenceKey: keys sort by fence and parse back", () => {
  const keys = [fenceKey(10), fenceKey(9), fenceKey(100)].sort();
  assertEquals(keys, [fenceKey(9), fenceKey(10), fenceKey(100)]);
  assertEquals(parseWriterLeaseKey(fenceKey(9)), { kind: "fence", fence: 9 });
  assertEquals(parseWriterLeaseKey(heartbeatKey(2)), {
    kind: "heartbeat",
    fence: 2,
  });
  assertEquals(parseWriterLeaseKey(releasedKey(4)), {
    kind: "released",
    fence: 4,
  });
  assertEquals(parseWriterLeaseKey("writer/fence-000000000000"), undefined);
  assertEquals(parseWriterLeaseKey("writer/other"), undefined);
  assertEquals(parseWriterLeaseKey("heartbeats/fence-1"), undefined);
});

Deno.test("parseWriterLeaseKey: ignores unpadded and out-of-range keys", () => {
  for (
    const key of [
      "writer/fence-1000000000000",
      "writer/fence-5",
      "writer/heartbeat-5",
      "writer/released-0000000000005",
      "writer/fence-+00000000005",
      "writer/fence-00000000000５",
    ]
  ) {
    assertEquals(parseWriterLeaseKey(key), undefined, key);
  }
  assertEquals(parseWriterLeaseKey("writer/fence-999999999999"), {
    kind: "fence",
    fence: 999_999_999_999,
  });
});

Deno.test("fenceKey: refuses a fence that is not a positive integer", () => {
  for (const fence of [0, -1, 1.5, Number.NaN, 10 ** 12]) {
    assertThrows(() => fenceKey(fence), Error, "writer fence");
  }
});

Deno.test("WriterFencedError: names both fences and carries the fenced code", () => {
  const error = new WriterFencedError(3, 4);
  assertEquals(error.code, WRITER_FENCED_CODE);
  assertEquals(error.code, "datastore_v3_writer_fenced");
  assertEquals(
    error.message.includes("(fence 4) while this one held fence 3"),
    true,
  );
  const released = new WriterFencedError(3, undefined, "released");
  assertEquals(
    released.message.includes("swamp datastore lock release --force"),
    true,
  );
});

Deno.test("WriterFencedError: a replicating writer fenced after publishing says its changes appear only if the next writer restored after them", () => {
  const published = new WriterFencedError(6, 7, "published");
  assertEquals(published.code, WRITER_FENCED_CODE);
  assertEquals(
    published.message,
    "Another swamp process took over the writer lease of the v3 datastore " +
      "(fence 7) while this one held fence 6, after this command had " +
      "published its changes to the datastore's replica. They appear only " +
      "if the writer that took over restored after they were published, " +
      "which it may not have. Check whether they did before running the " +
      "command again.",
  );
  assertEquals(
    new WriterFencedError(6, 7).message,
    "Another swamp process took over the writer lease of the v3 datastore " +
      "(fence 7) while this one held fence 6. A v3 datastore takes one " +
      "writer at a time, so nothing more from this command was committed. " +
      "Run the command again.",
  );
});

Deno.test("WriterFencedError: a retaken lease on a copy not yet current says this process holds it again (swamp-club#3491)", () => {
  const error = new WriterFencedError(9, undefined, "copy-restoring");
  assertEquals(error.code, WRITER_FENCED_CODE);
  assertStringIncludes(error.message, "This swamp process took over");
  assertStringIncludes(error.message, "at fence 9");
  assertStringIncludes(error.message, "still being brought up to date");
  assertEquals(error.message.includes("Another swamp process"), false);
});

interface LeaseStoreHooks {
  afterList?: () => void;
  get?: (key: string, signal: AbortSignal | undefined) => Promise<void>;
}

/** an in-memory lease store recording each request as "op key" */
class RecordingLeaseStore implements WriterLeaseStore {
  readonly records = new Map<string, Uint8Array>();
  readonly requests: string[] = [];
  #inFlight = 0;
  maxInFlight = 0;
  constructor(readonly hooks: LeaseStoreHooks = {}) {}

  async #track<T>(request: string, work: () => Promise<T>): Promise<T> {
    this.requests.push(request);
    this.#inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.#inFlight);
    try {
      // every request yields, so requests made together overlap
      await Promise.resolve();
      return await work();
    } finally {
      this.#inFlight--;
    }
  }

  seed(key: string, value: unknown): void {
    this.records.set(key, new TextEncoder().encode(JSON.stringify(value)));
  }

  get(
    key: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    return this.#track(`get ${key}`, async () => {
      await this.hooks.get?.(key, options?.signal);
      return this.records.get(key) ?? null;
    });
  }

  put(key: string, data: Uint8Array): Promise<void> {
    return this.#track(`put ${key}`, () => {
      this.records.set(key, data);
      return Promise.resolve();
    });
  }

  putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    return this.#track(`putIfAbsent ${key}`, () => {
      if (this.records.has(key)) return Promise.resolve(false);
      this.records.set(key, data);
      return Promise.resolve(true);
    });
  }

  delete(key: string): Promise<void> {
    return this.#track(`delete ${key}`, () => {
      this.records.delete(key);
      return Promise.resolve();
    });
  }

  list(prefix: string): Promise<string[]> {
    return this.#track(`list ${prefix}`, () => {
      const keys = [...this.records.keys()].filter((key) =>
        key.startsWith(prefix)
      ).sort();
      this.hooks.afterList?.();
      return Promise.resolve(keys);
    });
  }
}

function leaseOn(store: WriterLeaseStore): WriterLease {
  return new WriterLease({
    store,
    holder: { holder: "test@host-b", hostname: "host-b", pid: 200 },
    ttlMs: TTL,
    now: () => NOW,
    delay: () => Promise.resolve(),
    judgeHolder: () => "unknown",
    nonce: () => crypto.randomUUID(),
  });
}

function seedReleased(store: RecordingLeaseStore, fence: number): void {
  store.seed(fenceKey(fence), record({ fence, nonce: `nonce-${fence}` }));
  store.seed(releasedKey(fence), {
    fence,
    releasedAt: new Date(NOW - 1_000).toISOString(),
    by: "holder",
    clean: true,
  });
}

/** a holder that took fence 4 a second ago and has not yet renewed */
function seedUnrenewed(store: RecordingLeaseStore): void {
  store.seed(
    fenceKey(4),
    record({
      fence: 4,
      nonce: "nonce-4",
      acquiredAt: new Date(NOW - 1_000).toISOString(),
    }),
  );
}

/** the holder's first heartbeat lands just after the first listing */
function heartbeatAfterFirstList(store: RecordingLeaseStore): () => boolean {
  let raced = false;
  store.hooks.afterList = () => {
    if (raced) return;
    raced = true;
    store.seed(heartbeatKey(4), {
      fence: 4,
      nonce: "nonce-4",
      renewedAt: new Date(NOW).toISOString(),
    });
  };
  return () => raced;
}

Deno.test("WriterLease.acquire: a take after a released fence reads only the records listed, and prunes from its lease check's listing (swamp-club#5213)", async () => {
  const store = new RecordingLeaseStore();
  seedReleased(store, 1);
  seedReleased(store, 2);
  const hold = await leaseOn(store).acquire({ maxWaitMs: 0 });
  assertEquals(hold.fence, 3);
  assertEquals(hold.predecessorClean, true);
  assertEquals(store.requests, [
    "list writer/",
    "get writer/fence-000000000002",
    "get writer/released-000000000002",
    "putIfAbsent writer/fence-000000000003",
    "list writer/",
    "put writer/heartbeat-000000000003",
    "delete writer/fence-000000000001",
    "delete writer/released-000000000001",
  ]);
  assertEquals(
    [...store.records.keys()].sort(),
    [
      "writer/fence-000000000002",
      "writer/fence-000000000003",
      "writer/heartbeat-000000000003",
      "writer/released-000000000002",
    ],
  );
});

Deno.test("WriterLease.acquire: the records it reads, and the records its prune deletes, are each requested at once (swamp-club#5213)", async () => {
  const store = new RecordingLeaseStore();
  seedReleased(store, 1);
  seedReleased(store, 2);
  await leaseOn(store).acquire({ maxWaitMs: 0 });
  assertEquals(store.maxInFlight, 2);
  const reads = new RecordingLeaseStore();
  seedReleased(reads, 2);
  reads.seed(heartbeatKey(2), {
    fence: 2,
    nonce: "nonce-2",
    renewedAt: new Date(NOW - 2_000).toISOString(),
  });
  const records = await readWriterLeaseRecords(reads);
  assertEquals(reads.requests.slice(1).sort(), [
    "get writer/fence-000000000002",
    "get writer/released-000000000002",
  ]);
  assertEquals(reads.maxInFlight, 2);
  assertEquals(records.released, true);
  assertEquals(records.releasedClean, true);
  assertEquals(judgeWriterLease(records, judgement()), {
    kind: "expired",
    reason: "released",
  });
});

Deno.test("readWriterLeaseRecords: a fence not released has its heartbeat read, listed or not, alongside its record (swamp-club#5213)", async () => {
  const store = new RecordingLeaseStore();
  seedUnrenewed(store);
  const records = await readWriterLeaseRecords(store);
  assertEquals(store.requests, [
    "list writer/",
    "get writer/fence-000000000004",
    "get writer/heartbeat-000000000004",
  ]);
  assertEquals(store.maxInFlight, 2);
  assertEquals(records.renewedAt, undefined);
});

/** a leader that took fence 4 long ago and has renewed ever since */
function seedRenewingLeader(
  store: RecordingLeaseStore,
  readable: boolean,
): void {
  store.seed(
    fenceKey(4),
    readable
      ? record({
        fence: 4,
        nonce: "nonce-4",
        acquiredAt: new Date(NOW - 600_000).toISOString(),
      })
      : "half-written",
  );
}

Deno.test("readWriterLeaseRecords: a renewing leader whose heartbeat lands between the listing and the reads is judged held, its record readable or not (swamp-club#5213)", async () => {
  for (const readable of [true, false]) {
    const store = new RecordingLeaseStore();
    seedRenewingLeader(store, readable);
    const raced = heartbeatAfterFirstList(store);
    const records = await readWriterLeaseRecords(store);
    assertEquals(raced(), true);
    assertEquals(records.renewedAt, NOW, `readable: ${readable}`);
    assertEquals(
      judgeWriterLease(records, judgement()),
      { kind: "held", holderUnknown: !readable },
      `readable: ${readable}`,
    );
    const taker = new RecordingLeaseStore();
    seedRenewingLeader(taker, readable);
    heartbeatAfterFirstList(taker);
    await assertRejects(
      () => leaseOn(taker).acquire({ maxWaitMs: 0 }),
      WriterLeaseBusyError,
    );
    assertEquals(
      taker.requests.filter((request) => request.startsWith("putIfAbsent")),
      [],
      `readable: ${readable}`,
    );
  }
});

Deno.test("WriterLease.acquire: work it waits for that fails aborts the lease read, takes no fence and is the error thrown (swamp-club#5213)", async () => {
  const marker = new Error("the datastore's format marker is missing");
  let failMarker: () => void = () => {};
  const before = new Promise<void>((_, reject) => {
    failMarker = () => reject(marker);
  });
  let aborted = 0;
  const store = new RecordingLeaseStore({
    get: (_key, signal) =>
      new Promise<void>((_, reject) => {
        if (signal?.aborted) {
          aborted++;
          reject(signal.reason);
          return;
        }
        signal?.addEventListener("abort", () => {
          aborted++;
          reject(signal.reason);
        }, { once: true });
        failMarker();
      }),
  });
  seedReleased(store, 1);
  const error = await assertRejects(() =>
    leaseOn(store).acquire({ maxWaitMs: 0, before })
  );
  assertEquals(error, marker);
  assertEquals(aborted, 2);
  assertEquals(
    store.requests.filter((request) => !request.startsWith("get ")),
    ["list writer/"],
  );
});

Deno.test("WriterLease.acquire: takes no fence until the work it waits for is done, though the lease is read alongside it (swamp-club#5213)", async () => {
  let ready = false;
  let markReady: () => void = () => {};
  const before = new Promise<void>((done) => {
    markReady = () => {
      ready = true;
      done();
    };
  });
  const seen: boolean[] = [];
  const store = new RecordingLeaseStore({
    get: () => {
      seen.push(ready);
      return Promise.resolve();
    },
  });
  seedReleased(store, 1);
  const taking = leaseOn(store).acquire({ maxWaitMs: 0, before });
  const takes = () =>
    store.requests.filter((request) => request.startsWith("putIfAbsent"));
  for (let i = 0; i < 50; i++) await Promise.resolve();
  assertEquals(seen, [false, false]);
  assertEquals(takes(), []);
  markReady();
  const hold = await taking;
  assertEquals(hold.fence, 2);
  assertEquals(takes(), ["putIfAbsent writer/fence-000000000002"]);
});

const SERVE_TTL = SERVE_WRITER_LEASE_TTL_MS;
const GRACE = 2_000;

/** a taker waiting on fence 4, whose holder acts as each delay passes */
function waitingOn(
  holder: Partial<FenceRecord>,
  during: (store: RecordingLeaseStore, elapsed: number) => void,
) {
  const store = new RecordingLeaseStore();
  store.seed(
    fenceKey(4),
    record({
      fence: 4,
      nonce: "nonce-4",
      ttlMs: SERVE_TTL,
      acquiredAt: new Date(NOW).toISOString(),
      ...holder,
    }),
  );
  renewAt(store, 0);
  let elapsed = 0;
  const lease = new WriterLease({
    store,
    holder: { holder: "test@host-b", hostname: "host-b", pid: 200 },
    ttlMs: TTL,
    now: () => NOW + elapsed,
    delay: (ms) => {
      elapsed += ms;
      during(store, elapsed);
      return Promise.resolve();
    },
    judgeHolder: () => "unknown",
    nonce: () => crypto.randomUUID(),
    retryMs: 100,
    maxRetryMs: 100,
  });
  return { lease, elapsed: () => elapsed };
}

function renewAt(store: RecordingLeaseStore, elapsed: number): void {
  store.seed(heartbeatKey(4), {
    fence: 4,
    nonce: "nonce-4",
    renewedAt: new Date(NOW + elapsed).toISOString(),
  });
}

function renewEvery(ms: number) {
  return (store: RecordingLeaseStore, elapsed: number) => {
    if (elapsed % ms === 0) renewAt(store, elapsed);
  };
}

Deno.test("WriterLease.acquire: a serve seen renewing is given up on at its renewal, not at the whole wait", async () => {
  const { lease } = waitingOn({ role: "serve" }, renewEvery(5_000));
  const error = await assertRejects(
    () => lease.acquire({ maxWaitMs: 60_000, serveGraceMs: GRACE }),
    WriterLeaseBusyError,
  );
  assertEquals(error.waitedMs, 5_000);
  assertEquals(error.inspection.record?.role, "serve");
});

Deno.test("WriterLease.acquire: a serve that renews at once is still given the grace, and one that releases within it is followed", async () => {
  const staying = waitingOn({ role: "serve" }, renewEvery(500));
  const error = await assertRejects(
    () => staying.lease.acquire({ maxWaitMs: 60_000, serveGraceMs: GRACE }),
    WriterLeaseBusyError,
  );
  assertEquals(error.waitedMs, GRACE);

  const stopping = waitingOn({ role: "serve" }, (store, elapsed) => {
    renewEvery(500)(store, elapsed);
    if (elapsed === 1_500) store.seed(releasedKey(4), { fence: 4 });
  });
  const hold = await stopping.lease.acquire({
    maxWaitMs: 60_000,
    serveGraceMs: GRACE,
  });
  assertEquals(hold.fence, 5);
  assertEquals(stopping.elapsed(), 1_500);
});

Deno.test("WriterLease.acquire: a serve that never renews is waited for and taken over once its lease lapses", async () => {
  const { lease, elapsed } = waitingOn({ role: "serve" }, () => {});
  const hold = await lease.acquire({ maxWaitMs: 60_000, serveGraceMs: GRACE });
  assertEquals(hold.fence, 5);
  assertEquals(elapsed(), SERVE_TTL + WRITER_LEASE_CLOCK_SKEW_MS + 100);
});

Deno.test("WriterLease.acquire: a renewing holder that is not serve, or a caller without a grace, keeps the whole wait", async () => {
  for (
    const [holder, options] of [
      [{}, { serveGraceMs: GRACE }],
      [{ role: "serve" as const }, {}],
    ] as const
  ) {
    const { lease } = waitingOn(holder, renewEvery(5_000));
    const error = await assertRejects(
      () => lease.acquire({ maxWaitMs: 60_000, ...options }),
      WriterLeaseBusyError,
    );
    assertEquals(error.waitedMs, 60_000);
  }
});

Deno.test("WriterLease.acquire: a wait tells who holds the lease after a second, then every ten", async () => {
  const { lease } = waitingOn({}, renewEvery(5_000));
  const told: [WriterLeaseInspection, number][] = [];
  await assertRejects(
    () =>
      lease.acquire({
        maxWaitMs: 25_000,
        onBusy: (inspection, waited) => told.push([inspection, waited]),
      }),
    WriterLeaseBusyError,
  );
  assertEquals(told.map(([, waited]) => waited), [1_000, 11_000, 21_000]);
  assertEquals(told[0][0].record?.holder, "test@host-a");
});

Deno.test("WriterLease queue: a serve seen renewing ends the wait, and one that never renews is waited for", async () => {
  const queue = {
    cadence: LOCAL_QUEUE_CADENCE,
    stallMs: 60_000,
    ceilingMs: 600_000,
  };
  const options = { maxWaitMs: 60_000, serveGraceMs: GRACE, queue };
  const staying = waitingOn({ role: "serve" }, renewEvery(5_000));
  const error = await assertRejects(
    () => staying.lease.acquire(options),
    WriterLeaseBusyError,
  );
  assertEquals(error.waitedMs, 5_000);

  const gone = waitingOn({ role: "serve" }, () => {});
  assertEquals((await gone.lease.acquire(options)).fence, 5);

  // seen renewing first, and already free at the read that could refuse
  const stopping = waitingOn({ role: "serve" }, (store, elapsed) => {
    if (elapsed < GRACE) renewEvery(500)(store, elapsed);
    else store.seed(releasedKey(4), { fence: 4 });
  });
  assertEquals((await stopping.lease.acquire(options)).fence, 5);

  // a command that renews its lease ends, so its waiters keep their place
  const command = waitingOn({}, renewEvery(5_000));
  const waited = await assertRejects(
    () => command.lease.acquire(options),
    WriterLeaseBusyError,
  );
  assertEquals(waited.waitedMs, 60_000);
});
