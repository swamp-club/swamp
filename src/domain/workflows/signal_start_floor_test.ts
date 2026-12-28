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

import { assertEquals, assertThrows } from "@std/assert";
import {
  raiseSignalStartFloor,
  SIGNAL_START_FLOOR_PREFIX,
  signalStartFloor,
  signalStartFloorFromKey,
  signalStartFloorKey,
  signalStartFloorPrefix,
} from "./signal_start_floor.ts";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";

const WORKFLOW = "0b0f6d0e-6d0c-4c55-9d3f-0f3a6f0f5a11";

Deno.test("signalStartFloorKey: a floor is read back from its key", () => {
  for (const floor of [2, 10, Number.MAX_SAFE_INTEGER - 1]) {
    const key = signalStartFloorKey(WORKFLOW, floor);
    assertEquals(key.startsWith(signalStartFloorPrefix(WORKFLOW)), true);
    assertEquals(signalStartFloorFromKey(key), floor);
  }
});

Deno.test("signalStartFloorKey: refuses a floor that is odd, below 2 or not a safe integer, and a workflow id that is no path segment", () => {
  for (const floor of [3, 0, -2, 2.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assertThrows(() => signalStartFloorKey(WORKFLOW, floor), Error, "floor");
  }
  for (const id of ["", ".", "..", "a/b", "a\\b"]) {
    assertThrows(() => signalStartFloorKey(id, 2), Error, "workflow id");
  }
});

Deno.test("signalStartFloorFromKey: an odd number, another family and a name that is no number are not floors", () => {
  for (
    const key of [
      `${SIGNAL_START_FLOOR_PREFIX}${WORKFLOW}/3`,
      `${SIGNAL_START_FLOOR_PREFIX}${WORKFLOW}/x`,
      `signal-starts/${WORKFLOW}/2`,
    ]
  ) assertEquals(signalStartFloorFromKey(key), undefined, key);
});

Deno.test("signalStartFloor: is the highest floor of the workflow, and 0 when it has none", async () => {
  const store = new InMemorySignalWaitStore();
  assertEquals(await signalStartFloor(store, WORKFLOW), 0);
  for (const floor of [4, 12, 8]) {
    await store.createSignalStartFloor(WORKFLOW, floor);
  }
  await store.createSignalStartFloor(crypto.randomUUID(), 20);
  assertEquals(await signalStartFloor(store, WORKFLOW), 12);
});

Deno.test("raiseSignalStartFloor: rounds up to an even floor and never lowers it", async () => {
  const store = new InMemorySignalWaitStore();
  await raiseSignalStartFloor(store, WORKFLOW, 7);
  assertEquals(await store.listSignalStartFloors(WORKFLOW), [8]);
  for (const lower of [8, 7, 2]) {
    await raiseSignalStartFloor(store, WORKFLOW, lower);
  }
  assertEquals(await store.listSignalStartFloors(WORKFLOW), [8]);
});

Deno.test("raiseSignalStartFloor: keeps the four highest floors and creates the new one before it removes any", async () => {
  const store = new InMemorySignalWaitStore();
  const calls: string[] = [];
  const create = store.createSignalStartFloor.bind(store);
  store.createSignalStartFloor = (id, floor) => {
    calls.push(`create ${floor}`);
    return create(id, floor);
  };
  const remove = store.removeSignalStartFloor.bind(store);
  store.removeSignalStartFloor = (id, floor) => {
    calls.push(`remove ${floor}`);
    return remove(id, floor);
  };
  for (const floor of [2, 4, 6, 8, 10, 12]) {
    await raiseSignalStartFloor(store, WORKFLOW, floor);
  }
  assertEquals(
    (await store.listSignalStartFloors(WORKFLOW)).sort((a, b) => a - b),
    [6, 8, 10, 12],
  );
  assertEquals(calls.slice(-4), [
    "create 10",
    "remove 2",
    "create 12",
    "remove 4",
  ]);
});
