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
import {
  commandLeaseTtlKeyOf,
  serializeCommandLeaseTtl,
} from "../../domain/datastore_v3/takeover_grace.ts";
import { ControlPlaneCommandLeaseTtlStore } from "./control_plane_lease_store.ts";

function memoryControlPlane() {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve(
        [...records.keys()].filter((key) => key.startsWith(prefix)).sort(),
      ),
  };
}

const mark = new TextEncoder().encode("2026-11-30T00:00:00.000Z");

Deno.test("ControlPlaneCommandLeaseTtlStore.earlierTerms: records at or below the fence, and serve leads without one", async () => {
  const shared = memoryControlPlane();
  const store = new ControlPlaneCommandLeaseTtlStore(shared);
  await store.record({ leaderFence: 2, ttlMs: 30_000, address: "https://a" });
  await store.record({ leaderFence: 9, ttlMs: 60_000 });
  shared.records.set("leases/1/complete", mark);
  shared.records.set("leases/2/complete", mark);
  shared.records.set("leases/3/abcd", mark);
  shared.records.set("leases/9/complete", mark);
  assertEquals(await store.earlierTerms(5), {
    records: [{ leaderFence: 2, ttlMs: 30_000, address: "https://a" }],
    unrecorded: [1],
  });
});

Deno.test("ControlPlaneCommandLeaseTtlStore.earlierTerms: an unreadable record, or one filed under another fence, counts as unrecorded", async () => {
  const shared = memoryControlPlane();
  const store = new ControlPlaneCommandLeaseTtlStore(shared);
  shared.records.set(commandLeaseTtlKeyOf(3), new TextEncoder().encode("{"));
  shared.records.set(
    commandLeaseTtlKeyOf(4),
    serializeCommandLeaseTtl({ leaderFence: 1, ttlMs: 5_000 }),
  );
  shared.records.set("command-lease-ttls/04", mark);
  const terms = await store.earlierTerms(5);
  assertEquals(terms.records, []);
  assertEquals([...terms.unrecorded].sort(), [3, 4]);
});

Deno.test("ControlPlaneCommandLeaseTtlStore.removeBelow: removes only the records of earlier fences", async () => {
  const shared = memoryControlPlane();
  const store = new ControlPlaneCommandLeaseTtlStore(shared);
  for (const leaderFence of [1, 2, 3]) {
    await store.record({ leaderFence, ttlMs: 0 });
  }
  shared.records.set("leases/1/complete", mark);
  await store.removeBelow(3);
  assertEquals([...shared.records.keys()].sort(), [
    commandLeaseTtlKeyOf(3),
    "leases/1/complete",
  ]);
});
