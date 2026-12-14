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
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";
import {
  claimTimerFire,
  reapTimerFires,
  TIMER_FIRES_PREFIX,
  timerFireKey,
} from "./lifecycle_timer_claims.ts";
import { timerFireAnchorOf } from "./lifecycle_timer_claims.ts";

function memoryStore() {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    putIfAbsent: (key: string, data: Uint8Array) => {
      if (records.has(key)) return Promise.resolve(false);
      records.set(key, data);
      return Promise.resolve(true);
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
}

Deno.test("timerFireKey: one key per behavior, timer and anchor version", () => {
  assertEquals(
    timerFireKey("b-1", "escalate", 3),
    `${TIMER_FIRES_PREFIX}b-1/escalate/3`,
  );
  assertEquals(
    timerFireKey("b-1", "a/b", 3),
    `${TIMER_FIRES_PREFIX}b-1/a%2Fb/3`,
  );
});

Deno.test("claimTimerFire: the first claim wins and a second for the same firing is refused", async () => {
  const store = memoryStore();
  const key = timerFireKey("b-1", "escalate", 3);
  assertEquals(await claimTimerFire(store, key, "i-1"), "claimed");
  assertEquals(await claimTimerFire(store, key, "i-2"), "lost");
  const claim = JSON.parse(new TextDecoder().decode(store.records.get(key)));
  assertEquals(claim.instanceId, "i-1");
  assertEquals(
    await claimTimerFire(store, timerFireKey("b-1", "escalate", 4), "i-2"),
    "claimed",
  );
});

Deno.test("claimTimerFire: a store without putIfAbsent is unsupported, never lost", async () => {
  assertEquals(
    await claimTimerFire({}, "timer-fires/b/t/1", "i-1"),
    "unsupported",
  );
});

Deno.test("reapTimerFires: removes claims past the fire-claim TTL and unreadable ones, keeps fresh ones", async () => {
  const store = memoryStore();
  const now = new Date("2026-12-14T12:00:00.000Z");
  const old = new Date(now.getTime() - FIRE_CLAIM_TTL_MS - 1000);
  const fresh = new Date(now.getTime() - FIRE_CLAIM_TTL_MS + 1000);
  await claimTimerFire(store, timerFireKey("b", "old", 1), "i", old);
  await claimTimerFire(store, timerFireKey("b", "fresh", 1), "i", fresh);
  store.records.set(
    timerFireKey("b", "garbled", 1),
    new TextEncoder().encode("not json"),
  );
  store.records.set("fire-records/wf/2026-12-14T00-00-00Z", new Uint8Array());

  assertEquals(await reapTimerFires(store, now), 2);
  assertEquals([...store.records.keys()].sort(), [
    "fire-records/wf/2026-12-14T00-00-00Z",
    timerFireKey("b", "fresh", 1),
  ]);
});

Deno.test("reapTimerFires: with superseded, an old claim is kept unless its anchor is known superseded, and a fresh one is kept regardless", async () => {
  const store = memoryStore();
  const now = new Date("2026-12-14T12:00:00.000Z");
  const old = new Date(now.getTime() - FIRE_CLAIM_TTL_MS - 1);
  const current = timerFireKey("b-current", "review:escalate", 3);
  const moved = timerFireKey("b-moved", "review:escalate", 3);
  const unknown = timerFireKey("b-unknown", "review:escalate", 3);
  const fresh = timerFireKey("b-moved", "review:escalate", 9);
  await claimTimerFire(store, current, "a", old);
  await claimTimerFire(store, moved, "a", old);
  await claimTimerFire(store, unknown, "a", old);
  await claimTimerFire(store, fresh, "a", now);
  const newer: Record<string, number> = { "b-current": 3, "b-moved": 5 };
  const reaped = await reapTimerFires(
    store,
    now,
    (behaviorId, version) =>
      newer[behaviorId] !== undefined && newer[behaviorId] > version,
  );
  assertEquals(reaped, 1);
  assertEquals(
    [...store.records.keys()].sort(),
    [current, fresh, unknown].sort(),
  );
});

Deno.test("timerFireAnchorOf: reads a claim key's behavior and version, and nothing else", () => {
  assertEquals(
    timerFireAnchorOf(timerFireKey("b-1", "a/b:c", 7)),
    { behaviorId: "b-1", version: 7 },
  );
  assertEquals(timerFireAnchorOf("fire-records/w/2026"), undefined);
  assertEquals(timerFireAnchorOf(`${TIMER_FIRES_PREFIX}b-1/x`), undefined);
  assertEquals(timerFireAnchorOf(`${TIMER_FIRES_PREFIX}b-1/x/nope`), undefined);
});

Deno.test("timer claims sit under a prefix the fire-record reaper never lists", () => {
  assertEquals(TIMER_FIRES_PREFIX.startsWith("fire-records/"), false);
  assertEquals("fire-records/".startsWith(TIMER_FIRES_PREFIX), false);
});
