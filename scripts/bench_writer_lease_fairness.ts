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

// Writer-lease waits of commands on one checkout, with and without the
// waiter queue, in virtual time with the real WriterLease.

import {
  LOCAL_QUEUE_CADENCE,
  WriterLease,
  WriterLeaseBusyError,
  type WriterLeaseStore,
} from "../src/domain/datastore_v3/writer_lease.ts";

const HOLD_MS = 1_000;
const THINK_MS = 200;
const MINUTES = 30;
const STORE_OP_MS = 2;

interface Result {
  readonly acquired: number;
  readonly busy: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly opsPerAcquire: number;
}

async function simulate(contenders: number, queued: boolean): Promise<Result> {
  let now = Date.parse("2026-12-01T00:00:00Z");
  const timers: { at: number; seq: number; fire: () => void }[] = [];
  let seq = 0;
  const sleep = (ms: number) =>
    new Promise<void>((fire) => {
      timers.push({ at: now + Math.max(0, ms), seq: seq++, fire });
    });
  const records = new Map<string, Uint8Array>();
  let ops = 0;
  const op = async () => {
    ops++;
    await sleep(STORE_OP_MS);
  };
  const store: WriterLeaseStore = {
    async get(key) {
      await op();
      return records.get(key) ?? null;
    },
    async put(key, data) {
      await op();
      records.set(key, data);
    },
    async putIfAbsent(key, data) {
      await op();
      if (records.has(key)) return false;
      records.set(key, data);
      return true;
    },
    async delete(key) {
      await op();
      records.delete(key);
    },
    async list(prefix) {
      await op();
      return [...records.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
  };
  const waits: number[] = [];
  let busy = 0;
  let stop = false;
  const contender = async (who: number) => {
    const lease = new WriterLease({
      store,
      holder: { holder: `cmd-${who}`, hostname: "h", pid: 100 + who },
      ttlMs: 30_000,
      now: () => now,
      delay: sleep,
      judgeHolder: () => "alive",
      nonce: () => `${who}-${crypto.randomUUID().slice(0, 8)}`,
    });
    await sleep(who * 37);
    while (!stop) {
      const asked = now;
      try {
        const hold = await lease.acquire({
          maxWaitMs: 60_000,
          ...(queued
            ? {
              queue: {
                cadence: LOCAL_QUEUE_CADENCE,
                stallMs: 60_000,
                ceilingMs: 600_000,
              },
            }
            : {}),
        });
        waits.push(now - asked);
        await sleep(HOLD_MS);
        await hold.release({ clean: true });
      } catch (error) {
        if (!(error instanceof WriterLeaseBusyError)) throw error;
        busy++;
      }
      await sleep(THINK_MS);
    }
  };
  const running = Array.from({ length: contenders }, (_, i) => contender(i));
  const end = now + MINUTES * 60_000;
  for (;;) {
    for (let i = 0; i < 50; i++) await Promise.resolve();
    if (timers.length === 0) break;
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const next = timers.shift()!;
    if (next.at > end) break;
    now = next.at;
    next.fire();
  }
  stop = true;
  void running;
  const sorted = [...waits].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted.length === 0
      ? 0
      : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return {
    acquired: waits.length,
    busy,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1) ?? 0,
    opsPerAcquire: Math.round(ops / Math.max(1, waits.length)),
  };
}

console.log(
  `writer lease: hold ${HOLD_MS} ms, think ${THINK_MS} ms, ${MINUTES} min simulated`,
);
console.log(
  "contenders | queue | acquired | busy | wait p50 | p95 | max | store ops/acquire",
);
for (const contenders of [1, 3, 4, 16]) {
  for (const queued of [false, true]) {
    const r = await simulate(contenders, queued);
    console.log(
      `${contenders} | ${queued ? "yes" : "no"} | ${r.acquired} | ${r.busy} | ${r.p50} ms | ${r.p95} ms | ${r.max} ms | ${r.opsPerAcquire}`,
    );
  }
}
Deno.exit(0);
