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
  countChainDepth,
  reapTriggerChains,
  TRIGGER_CHAINS_PREFIX,
  triggerChainKey,
} from "./lifecycle_trigger_chains.ts";

function store() {
  const records = new Map<string, Uint8Array>();
  let writes = 0;
  return {
    records,
    writes: () => writes,
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    put: (key: string, data: Uint8Array) => {
      writes++;
      records.set(key, data);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
  };
}

Deno.test("countChainDepth: ten distinct depths are allowed, an eleventh is refused, and a depth already counted is allowed without a write", async () => {
  const s = store();
  const key = triggerChainKey("b1:v2", "b1", "t1");
  for (let depth = 1; depth <= 10; depth++) {
    assertEquals(await countChainDepth(s, key, depth), "allowed");
  }
  assertEquals(s.writes(), 10);
  assertEquals(await countChainDepth(s, key, 11), "repeated");
  assertEquals(await countChainDepth(s, key, 4), "allowed");
  assertEquals(s.writes(), 10);
  assertEquals(
    await countChainDepth(s, triggerChainKey("b1:v2", "b1", "t2"), 11),
    "allowed",
  );
});

Deno.test("countChainDepth: an unreadable record counts as empty", async () => {
  const s = store();
  const key = triggerChainKey("c", "b1", "t1");
  s.records.set(key, new TextEncoder().encode("not json"));
  assertEquals(await countChainDepth(s, key, 1), "allowed");
});

Deno.test("triggerChainKey: encodes the chain id so a slot's colons and slashes stay one key part", () => {
  assertEquals(
    triggerChainKey("b1:2026-12-17T09:00:00.000Z/x", "b1", "t1"),
    `${TRIGGER_CHAINS_PREFIX}b1%3A2026-12-17T09%3A00%3A00.000Z%2Fx/b1/t1`,
  );
});

Deno.test("reapTriggerChains: deletes records idle past the claim TTL and unreadable ones, and keeps recent ones", async () => {
  const s = store();
  const now = new Date("2026-12-17T12:00:00.000Z");
  const old = new Date(now.getTime() - FIRE_CLAIM_TTL_MS - 1);
  await countChainDepth(s, triggerChainKey("old", "b1", "t"), 1, old);
  await countChainDepth(s, triggerChainKey("new", "b1", "t"), 1, now);
  s.records.set(
    triggerChainKey("bad", "b1", "t"),
    new TextEncoder().encode("{"),
  );
  assertEquals(await reapTriggerChains(s, now), 2);
  assertEquals([...s.records.keys()], [triggerChainKey("new", "b1", "t")]);
});
