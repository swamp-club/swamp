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
  LOCAL_QUEUE_CADENCE,
  WriterLease,
  WriterLeaseBusyError,
  type WriterLeaseHold,
  type WriterLeaseQueue,
  type WriterLeaseStore,
} from "./writer_lease.ts";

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
