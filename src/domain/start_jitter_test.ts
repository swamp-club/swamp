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
  jitterOffsetMs,
  JitterSecondsSchema,
  type JitterTimer,
  MAX_JITTER_SECONDS,
  sleepUntil,
} from "./start_jitter.ts";

function fakeTimer(start = 0) {
  let now = start;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  const timer: JitterTimer = {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = next++;
      pending.set(id, { at: now + ms, fn });
      return () => pending.delete(id);
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, entry] of [...pending]) {
      if (entry.at <= now) {
        pending.delete(id);
        entry.fn();
      }
    }
  };
  return { timer, advance, pending };
}

Deno.test("JitterSecondsSchema: accepts whole seconds up to the bound", () => {
  assert(JitterSecondsSchema.safeParse(15).success);
  assert(JitterSecondsSchema.safeParse(MAX_JITTER_SECONDS).success);
});

Deno.test("JitterSecondsSchema: refuses zero, fractions and values above the bound", () => {
  assert(!JitterSecondsSchema.safeParse(0).success);
  assert(!JitterSecondsSchema.safeParse(1.5).success);
  const over = JitterSecondsSchema.safeParse(MAX_JITTER_SECONDS + 1);
  assert(!over.success);
  assertEquals(
    over.error.issues[0].message,
    `jitter is at most ${MAX_JITTER_SECONDS} seconds`,
  );
});

Deno.test("jitterOffsetMs: is zero for an empty window", () => {
  assertEquals(jitterOffsetMs(0, () => 0.5), 0);
  assertEquals(jitterOffsetMs(-5, () => 0.5), 0);
});

Deno.test("jitterOffsetMs: scales the draw over the window", () => {
  assertEquals(jitterOffsetMs(15_000, () => 0), 0);
  assertEquals(jitterOffsetMs(15_000, () => 0.5), 7_500);
  assertEquals(jitterOffsetMs(15_000, () => 0.9999999), 14_999);
});

Deno.test("sleepUntil: resolves at the deadline and leaves no timer", async () => {
  const { timer, advance, pending } = fakeTimer(1_000);
  let done = false;
  const sleep = sleepUntil(6_000, [], timer).then(() => {
    done = true;
  });
  advance(4_999);
  await Promise.resolve();
  assertEquals(done, false);
  advance(1);
  await sleep;
  assertEquals(done, true);
  assertEquals(pending.size, 0);
});

Deno.test("sleepUntil: resolves at once for a past deadline", async () => {
  const { timer, pending } = fakeTimer(10_000);
  await sleepUntil(5_000, [], timer);
  assertEquals(pending.size, 0);
});

Deno.test("sleepUntil: an abort wakes it early and clears the timer", async () => {
  const { timer, pending } = fakeTimer();
  const first = new AbortController();
  const second = new AbortController();
  const sleep = sleepUntil(
    60_000,
    [first.signal, undefined, second.signal],
    timer,
  );
  assertEquals(pending.size, 1);
  second.abort();
  await sleep;
  assertEquals(pending.size, 0);
});

Deno.test("sleepUntil: an already aborted signal never arms a timer", async () => {
  const { timer, pending } = fakeTimer();
  await sleepUntil(60_000, [AbortSignal.abort()], timer);
  assertEquals(pending.size, 0);
});
