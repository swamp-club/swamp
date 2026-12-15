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
import { runBounded } from "./bounded_pool.ts";

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => open = resolve);
  return { promise, open };
}

Deno.test("runBounded: runs every item once with at most the limit in flight", async () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  const seen: number[] = [];
  let inFlight = 0;
  let peak = 0;
  await runBounded(items, 7, async (item) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await Promise.resolve();
    await Promise.resolve();
    seen.push(item);
    inFlight--;
  });
  assertEquals(peak, 7);
  assertEquals(seen.sort((a, b) => a - b), items);
});

Deno.test("runBounded: an empty list resolves without calling the task", async () => {
  let calls = 0;
  await runBounded([], 4, () => {
    calls++;
    return Promise.resolve();
  });
  assertEquals(calls, 0);
});

Deno.test("runBounded: the first failure stops new tasks, and every started task settles before it is rethrown", async () => {
  const slow = gate();
  const started: number[] = [];
  const settled: number[] = [];
  const run = runBounded([0, 1, 2, 3, 4, 5], 2, async (item) => {
    started.push(item);
    try {
      if (item === 0) await slow.promise;
      if (item === 1) throw new Error("boom");
    } finally {
      settled.push(item);
    }
  });
  let rejected = false;
  const observed = run.catch(() => rejected = true);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(rejected, false);
  slow.open();
  await observed;
  await assertRejects(() => run, Error, "boom");
  assertEquals(started.sort(), [0, 1]);
  assertEquals(settled.sort(), [0, 1]);
});

Deno.test("runBounded: an aborted signal stops new tasks and rejects with its reason", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const run = runBounded([0, 1, 2, 3], 1, (item) => {
    started.push(item);
    if (item === 1) controller.abort(new Error("stopped"));
    return Promise.resolve();
  }, controller.signal);
  await assertRejects(() => run, Error, "stopped");
  assertEquals(started, [0, 1]);
});

Deno.test("runBounded: a concurrency that is not a positive number still runs every item, one at a time", async () => {
  for (const concurrency of [Number.NaN, 0, -2, Number.POSITIVE_INFINITY]) {
    const seen: number[] = [];
    let inFlight = 0;
    let peak = 0;
    await runBounded([1, 2, 3], concurrency, async (item) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      seen.push(item);
      inFlight--;
    });
    assertEquals(seen, [1, 2, 3], String(concurrency));
    assertEquals(peak, 1, String(concurrency));
  }
});
