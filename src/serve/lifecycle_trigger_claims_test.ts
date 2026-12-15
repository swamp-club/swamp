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
  reapTriggerFires,
  triggerFireKey,
} from "./lifecycle_trigger_claims.ts";

const NOW = new Date("2026-12-15T12:00:00.000Z");

function store(entries: Record<string, string | undefined>) {
  const records = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(entries)) {
    records.set(key, new TextEncoder().encode(value ?? ""));
  }
  return {
    records,
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
  };
}

const claim = (at: number) =>
  JSON.stringify({ instanceId: "s", claimedAt: new Date(at).toISOString() });

Deno.test("reapTriggerFires: keeps a fresh claim, reaps an expired or unreadable one, and leaves other prefixes alone", async () => {
  const fresh = triggerFireKey("b1", "t1", "v1");
  const expired = triggerFireKey("b1", "t1", "v2");
  const garbled = triggerFireKey("b1", "t1", "v3");
  const noTime = triggerFireKey("b1", "t1", "v4");
  const timer = "timer-fires/b1/t/1";
  const s = store({
    [fresh]: claim(NOW.getTime() - 1000),
    [expired]: claim(NOW.getTime() - FIRE_CLAIM_TTL_MS - 1),
    [garbled]: "{not json",
    [noTime]: JSON.stringify({ instanceId: "s", claimedAt: 5 }),
    [timer]: claim(0),
  });
  assertEquals(await reapTriggerFires(s, NOW), 3);
  assertEquals([...s.records.keys()].sort(), [fresh, timer].sort());
});

Deno.test("triggerFireKey: an event with a slash or a colon stays one key segment", () => {
  assertEquals(
    triggerFireKey("b1", "t1", "2026-12-15T09:00:00.000Z"),
    "trigger-fires/b1/t1/2026-12-15T09%3A00%3A00.000Z",
  );
  assertEquals(
    triggerFireKey("b1", "t1", "a/b").split("/").length,
    4,
  );
});
