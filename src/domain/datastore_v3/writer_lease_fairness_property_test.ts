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
import fc from "fast-check";
import {
  BUCKET_QUEUE_CADENCE,
  LOCAL_QUEUE_CADENCE,
  WRITER_LEASE_QUEUE_PREFIX,
  WriterLease,
  WriterLeaseBusyError,
  type WriterLeaseHold,
  type WriterLeaseQueue,
  type WriterLeaseStore,
} from "./writer_lease.ts";
import type { ProcessVerdict } from "./process_liveness.ts";

/** time that moves only when every contender waits, so a run is exact */
class VirtualClock {
  now = Date.parse("2026-12-01T00:00:00Z");
  readonly #timers: { at: number; seq: number; fire: () => void }[] = [];
  #seq = 0;

  sleep(ms: number): Promise<void> {
    return new Promise((fire) => {
      this.#timers.push({
        at: this.now + Math.max(0, ms),
        seq: this.#seq++,
        fire,
      });
    });
  }

  async run(untilMs: number): Promise<void> {
    const end = this.now + untilMs;
    for (;;) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (this.#timers.length === 0) return;
      this.#timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.#timers.shift()!;
      if (next.at > end) return;
      this.now = next.at;
      next.fire();
    }
  }
}

/** each op takes its own small latency, so contenders' ops interleave */
function storeOn(clock: VirtualClock, latency: () => number) {
  const records = new Map<string, Uint8Array>();
  const store: WriterLeaseStore = {
    async get(key) {
      await clock.sleep(latency());
      return records.get(key) ?? null;
    },
    async put(key, data) {
      await clock.sleep(latency());
      records.set(key, data);
    },
    async putIfAbsent(key, data) {
      await clock.sleep(latency());
      if (records.has(key)) return false;
      records.set(key, data);
      return true;
    },
    async delete(key) {
      await clock.sleep(latency());
      records.delete(key);
    },
    async list(prefix) {
      await clock.sleep(latency());
      return [...records.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
  };
  return { store };
}

function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const scenario = fc.record({
  contenders: fc.integer({ min: 2, max: 5 }),
  seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
  holdMs: fc.integer({ min: 20, max: 600 }),
  thinkMs: fc.integer({ min: 0, max: 300 }),
  crash: fc.constantFrom("none", "holder", "waiter"),
});

Deno.test("WriterLease queue: never two holders, a live waiter is never passed by a later one, and none times out while the queue moves", async () => {
  await fc.assert(
    fc.asyncProperty(
      scenario,
      async ({ contenders, seed, holdMs, thinkMs, crash }) => {
        const clock = new VirtualClock();
        const random = rng(seed);
        const { store } = storeOn(clock, () => 1 + Math.floor(random() * 4));
        let holders = 0;
        let maxHolders = 0;
        const granted: { who: number; arrival: number; at: number }[] = [];
        const busy: number[] = [];
        const queue: WriterLeaseQueue = {
          cadence: LOCAL_QUEUE_CADENCE,
          stallMs: 60_000,
          ceilingMs: 600_000,
        };
        let stop = false;
        let crashed = -1;
        let waiterCrashed = false;
        const contender = async (who: number) => {
          const lease = new WriterLease({
            store,
            holder: { holder: `cmd-${who}`, hostname: "h", pid: 100 + who },
            ttlMs: 30_000,
            now: () => clock.now,
            // a waiter killed in line never polls or refreshes again
            delay: (ms) => {
              if (crash === "waiter" && who === 0 && granted.length > 3) {
                waiterCrashed = true;
                return new Promise<void>(() => {});
              }
              return clock.sleep(ms);
            },
            judgeHolder: () => "alive",
            nonce: () => `${who}-${crypto.randomUUID().slice(0, 8)}`,
          });
          await clock.sleep(Math.floor(random() * 200));
          while (!stop) {
            const arrival = clock.now;
            let hold: WriterLeaseHold;
            try {
              hold = await lease.acquire({ maxWaitMs: 60_000, queue });
            } catch (error) {
              if (error instanceof WriterLeaseBusyError) {
                busy.push(who);
                continue;
              }
              throw error;
            }
            holders++;
            maxHolders = Math.max(maxHolders, holders);
            granted.push({ who, arrival, at: clock.now });
            if (
              crash === "holder" && crashed < 0 && who === 0 &&
              granted.length > 3
            ) {
              // a process killed while holding: its lease ends at its TTL
              crashed = who;
              holders--;
              return;
            }
            await clock.sleep(holdMs);
            holders--;
            await hold.release({ clean: true });
            await clock.sleep(thinkMs);
          }
        };
        const running = Array.from(
          { length: contenders },
          (_, i) => contender(i),
        );
        await clock.run(120_000);
        stop = true;
        void running;
        assertEquals(maxHolders, 1, "two contenders held the lease at once");
        assertEquals(busy, [], "a waiter timed out while the queue moved");
        // in line, a waiter waits for the holds ahead of it and their
        // handoffs; a crashed holder's lease ends only at its TTL and skew
        // a waiter behind the head learns it is head at its next poll
        const handoffMs = LOCAL_QUEUE_CADENCE.pollMs +
          LOCAL_QUEUE_CADENCE.headPollMs + 150;
        const bound = (contenders - 1) * (holdMs + handoffMs) + 500 +
          (crashed >= 0 ? 41_000 : 0) +
          (waiterCrashed ? LOCAL_QUEUE_CADENCE.ticketTtlMs + 1_000 : 0);
        for (const grant of granted) {
          assert(
            grant.at - grant.arrival <= bound,
            `contender ${grant.who} waited ${
              grant.at - grant.arrival
            } ms, over ${bound} ms`,
          );
        }
      },
    ),
    { numRuns: 40 },
  );
});

Deno.test("WriterLease queue: an acquire that may not wait, beside a queue, takes a free lease or is busy at once as before", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 1);
  const leaseOf = (who: number) =>
    new WriterLease({
      store,
      holder: { holder: `cmd-${who}`, hostname: "h", pid: 100 + who },
      ttlMs: 30_000,
      now: () => clock.now,
      delay: (ms) => clock.sleep(ms),
      judgeHolder: () => "alive",
      nonce: () => `${who}-${crypto.randomUUID().slice(0, 8)}`,
    });
  const outcomes: string[] = [];
  const holding = (async () => {
    const hold = await leaseOf(0).acquire({ maxWaitMs: 60_000 });
    await clock.sleep(2_000);
    await hold.release({ clean: true });
  })();
  const queued = (async () => {
    await clock.sleep(10);
    const hold = await leaseOf(1).acquire({
      maxWaitMs: 60_000,
      queue: {
        cadence: LOCAL_QUEUE_CADENCE,
        stallMs: 60_000,
        ceilingMs: 600_000,
      },
    });
    outcomes.push("queued took");
    await hold.release({ clean: true });
  })();
  const zeroWait = (async () => {
    await clock.sleep(500);
    try {
      await leaseOf(2).acquire({ maxWaitMs: 0 });
      outcomes.push("zero-wait took");
    } catch (error) {
      outcomes.push(
        error instanceof WriterLeaseBusyError
          ? "zero-wait busy"
          : String(error),
      );
    }
  })();
  await clock.run(30_000);
  void holding;
  void queued;
  void zeroWait;
  assertEquals(outcomes, ["zero-wait busy", "queued took"]);
});

Deno.test("WriterLease queue: a waiter is told its place in line and who holds the lease while it waits", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 1);
  const leaseOf = (who: number) =>
    new WriterLease({
      store,
      holder: { holder: `cmd-${who}`, hostname: "h", pid: 100 + who },
      ttlMs: 30_000,
      now: () => clock.now,
      delay: (ms) => clock.sleep(ms),
      judgeHolder: () => "alive",
      nonce: () => `${who}-${crypto.randomUUID().slice(0, 8)}`,
    });
  const told: { position: number; queued: number; holder?: string }[] = [];
  const holding = (async () => {
    const hold = await leaseOf(0).acquire({ maxWaitMs: 60_000 });
    await clock.sleep(25_000);
    await hold.release({ clean: true });
  })();
  const waiting = (async () => {
    await clock.sleep(10);
    const hold = await leaseOf(1).acquire({
      maxWaitMs: 60_000,
      queue: {
        cadence: LOCAL_QUEUE_CADENCE,
        stallMs: 60_000,
        ceilingMs: 600_000,
        onWaiting: (waiting) =>
          told.push({
            position: waiting.position,
            queued: waiting.queued,
            ...(waiting.holder !== undefined ? { holder: waiting.holder } : {}),
          }),
      },
    });
    await hold.release({ clean: true });
  })();
  await clock.run(60_000);
  void holding;
  void waiting;
  assertEquals(told.length >= 2, true, JSON.stringify(told));
  assertEquals(told[0], { position: 1, queued: 1, holder: "cmd-0" });
});

function leaseOn(
  clock: VirtualClock,
  store: WriterLeaseStore,
  who: number,
): WriterLease {
  return new WriterLease({
    store,
    holder: { holder: `cmd-${who}`, hostname: "h", pid: 100 + who },
    ttlMs: 30_000,
    now: () => clock.now,
    delay: (ms) => clock.sleep(ms),
    judgeHolder: () => "alive",
    nonce: () => `${who}-${crypto.randomUUID().slice(0, 8)}`,
  });
}

Deno.test("WriterLease queue: on a bucket, live waiters behind many dead tickets skip them, although reading them takes longer than half a TTL", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 150);
  // a batch of waiters killed in line before these queued; the store's ops
  // take virtual time, so the tickets are planted while the clock runs
  const planted = (async () => {
    for (let i = 1; i <= 35; i++) {
      await store.putIfAbsent(
        `${WRITER_LEASE_QUEUE_PREFIX}${String(i).padStart(16, "0")}-dead`,
        new TextEncoder().encode(JSON.stringify({ holder: "dead", n: 0 })),
      );
    }
  })();
  const queue: WriterLeaseQueue = {
    cadence: BUCKET_QUEUE_CADENCE,
    stallMs: 60_000,
    ceilingMs: 600_000,
  };
  const granted: number[] = [];
  const busy: number[] = [];
  const start = clock.now;
  const holding = (async () => {
    const hold = await leaseOn(clock, store, 0).acquire({ maxWaitMs: 0 });
    await clock.sleep(5_000);
    await hold.release({ clean: true });
  })();
  const waiters = Array.from({ length: 3 }, (_, i) =>
    (async () => {
      const who = i + 1;
      await planted;
      await clock.sleep(10 + i);
      try {
        const hold = await leaseOn(clock, store, who).acquire({
          maxWaitMs: 60_000,
          queue,
        });
        granted.push(clock.now);
        await hold.release({ clean: true });
      } catch (error) {
        if (!(error instanceof WriterLeaseBusyError)) throw error;
        busy.push(who);
      }
    })());
  await clock.run(90_000);
  await planted;
  void holding;
  void waiters;
  assertEquals(busy, [], "a live waiter gave up behind dead tickets");
  assertEquals(granted.length, 3);
  assert(
    granted[0] - start < 60_000,
    `the first grant came ${granted[0] - start} ms in`,
  );
});

Deno.test("WriterLease queue: a holder that keeps retaking its own lease grants nobody, so a waiter gives up at the stall time, not the ceiling", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 1);
  let stop = false;
  // the same process takes fence after fence, so the lease is never free
  const retaking = (async () => {
    for (let fence = 1; !stop; fence++) {
      await store.putIfAbsent(
        `writer/fence-${String(fence).padStart(12, "0")}`,
        new TextEncoder().encode(JSON.stringify({
          fence,
          holder: "cmd-0",
          hostname: "h",
          pid: 100,
          nonce: crypto.randomUUID(),
          ttlMs: 30_000,
          acquiredAt: new Date(clock.now).toISOString(),
        })),
      );
      await clock.sleep(1_000);
    }
  })();
  let gaveUpAt: number | undefined;
  const start = clock.now;
  const waiting = (async () => {
    await clock.sleep(10);
    try {
      const hold = await leaseOn(clock, store, 1).acquire({
        maxWaitMs: 5_000,
        queue: {
          cadence: LOCAL_QUEUE_CADENCE,
          stallMs: 5_000,
          ceilingMs: 600_000,
        },
      });
      await hold.release({ clean: true });
    } catch (error) {
      if (!(error instanceof WriterLeaseBusyError)) throw error;
      gaveUpAt = clock.now;
    }
  })();
  await clock.run(30_000);
  stop = true;
  void retaking;
  void waiting;
  assert(gaveUpAt !== undefined, "the waiter was still waiting");
  assert(gaveUpAt - start <= 7_000, `gave up after ${gaveUpAt - start} ms`);
});

function plantTicket(
  store: WriterLeaseStore,
  at: number,
  pid: number,
): Promise<boolean> {
  return store.putIfAbsent(
    `${WRITER_LEASE_QUEUE_PREFIX}${String(at).padStart(16, "0")}-killed`,
    new TextEncoder().encode(JSON.stringify({
      holder: "killed",
      hostname: "h",
      pid,
      process: { host: "h", startTime: "1" },
      n: 3,
    })),
  );
}

function loneLease(
  clock: VirtualClock,
  store: WriterLeaseStore,
  goneSaid: (pid: number) => ProcessVerdict,
): WriterLease {
  return new WriterLease({
    store,
    holder: {
      holder: "lone",
      hostname: "h",
      pid: 1,
      process: { host: "h", startTime: "2" },
    },
    ttlMs: 30_000,
    now: () => clock.now,
    delay: (ms) => clock.sleep(ms),
    judgeHolder: (record) => goneSaid(record.pid),
    nonce: () => crypto.randomUUID().slice(0, 8),
  });
}

const LONE_QUEUE: WriterLeaseQueue = {
  cadence: LOCAL_QUEUE_CADENCE,
  stallMs: 60_000,
  ceilingMs: 600_000,
};

Deno.test("WriterLease queue: a lone command takes a free lease at once past the ticket of a waiter whose process is gone, and deletes it", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 1);
  const took: number[] = [];
  const running = (async () => {
    await plantTicket(store, 1, 999);
    const start = clock.now;
    const hold = await loneLease(
      clock,
      store,
      (pid) => pid === 999 ? "gone" : "alive",
    ).acquire({ maxWaitMs: 60_000, queue: LONE_QUEUE });
    took.push(clock.now - start);
    await hold.release({ clean: true });
  })();
  await clock.run(60_000);
  void running;
  assertEquals(took.length, 1);
  assert(took[0] < 1_000, `took ${took[0]} ms`);
  const left = await (async () => {
    const listing = store.list(WRITER_LEASE_QUEUE_PREFIX);
    await clock.run(1_000);
    return await listing;
  })();
  assertEquals(left, []);
});

Deno.test("WriterLease queue: a dead ticket whose process cannot be judged costs one lone command a TTL, and the next nothing", async () => {
  const clock = new VirtualClock();
  const { store } = storeOn(clock, () => 1);
  const took: number[] = [];
  const running = (async () => {
    await plantTicket(store, 1, 999);
    for (let i = 0; i < 2; i++) {
      const start = clock.now;
      const hold = await loneLease(clock, store, () => "unknown").acquire({
        maxWaitMs: 60_000,
        queue: LONE_QUEUE,
      });
      took.push(clock.now - start);
      await hold.release({ clean: true });
    }
  })();
  await clock.run(120_000);
  void running;
  assertEquals(took.length, 2);
  assert(took[0] <= LOCAL_QUEUE_CADENCE.ticketTtlMs + 2_000, `${took[0]} ms`);
  assert(took[1] < 1_000, `the second waited ${took[1]} ms`);
});
