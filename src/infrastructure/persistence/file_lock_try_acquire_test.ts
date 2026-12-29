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
import { waitFor } from "@swamp-club/swamp-testing";
import { FileLock } from "./file_lock.ts";
import { LockQueue, lockQueueDir } from "./lock_queue.ts";

const KEY = "test.lock";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-try-acquire-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function fairLock(dir: string, maxWaitMs = 10_000): FileLock {
  return new FileLock(dir, {
    lockKey: KEY,
    maxWaitMs,
    retryIntervalMs: 10,
    fairQueue: true,
  });
}

async function queued(dir: string): Promise<number> {
  const entries: string[] = [];
  try {
    for await (
      const entry of Deno.readDir(await lockQueueDir(dir, undefined, KEY))
    ) {
      entries.push(entry.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return entries.length;
}

Deno.test("FileLock.tryAcquire: with yieldToQueue, a free lock a waiter is queued for is left to it; without, it is taken as before", async () => {
  await withTempDir(async (dir) => {
    const waiter = new LockQueue(await lockQueueDir(dir, undefined, KEY));
    await waiter.enqueue();
    try {
      const polite = fairLock(dir);
      assertEquals(await polite.tryAcquire({ yieldToQueue: true }), false);
      assertEquals(await queued(dir), 1);
      const plain = fairLock(dir);
      assertEquals(await plain.tryAcquire(), true);
      await plain.release();
    } finally {
      await waiter.leave();
    }
  });
});

Deno.test("FileLock.tryAcquire: a single attempt on a held lock returns at once without joining the queue, and the queued waiter takes it next", async () => {
  await withTempDir(async (dir) => {
    const holder = fairLock(dir);
    await holder.acquire();
    const waiter = fairLock(dir);
    const waiting = waiter.acquire();
    await waitFor(async () => (await queued(dir)) === 1, "the waiter to queue");
    const retention = fairLock(dir);
    assertEquals(await retention.tryAcquire({ yieldToQueue: true }), false);
    assertEquals(await queued(dir), 1);
    await holder.release();
    await waiting;
    assertEquals(await retention.tryAcquire({ yieldToQueue: true }), false);
    await waiter.release();
    assertEquals(await retention.tryAcquire({ yieldToQueue: true }), true);
    await retention.release();
  });
});
