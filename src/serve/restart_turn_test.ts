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
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  RESTART_TURNS_PREFIX,
  restartWindowMs,
  takeRestartTurn,
} from "./restart_turn.ts";

const WINDOW = 300_000;

function memoryStore() {
  const records = new Map<string, Uint8Array>();
  const store: ControlPlaneStore = {
    put: (key, data) => {
      records.set(key, data);
      return Promise.resolve();
    },
    putIfAbsent: (key, data) => {
      if (records.has(key)) return Promise.resolve(false);
      records.set(key, data);
      return Promise.resolve(true);
    },
    get: (key) => Promise.resolve(records.get(key) ?? null),
    delete: (key) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
  return { store, records };
}

const take = (store: ControlPlaneStore, instanceId: string, now: number) =>
  takeRestartTurn({ store, instanceId, windowMs: WINDOW, now: () => now });

Deno.test("restartWindowMs: covers the drain and the next boot", () => {
  assertEquals(restartWindowMs(30_000), 300_000);
  assertEquals(restartWindowMs(600_000), 780_000);
});

Deno.test("takeRestartTurn: one node per window", async () => {
  const { store } = memoryStore();
  assertEquals(await take(store, "a", 10 * WINDOW), true);
  assertEquals(await take(store, "b", 10 * WINDOW + 1), false);
});

Deno.test("takeRestartTurn: a node that already holds the window keeps its turn", async () => {
  const { store } = memoryStore();
  assertEquals(await take(store, "a", 10 * WINDOW), true);
  assertEquals(await take(store, "a", 10 * WINDOW + 5_000), true);
});

Deno.test("takeRestartTurn: a claim late in one window holds the next back for a full window", async () => {
  const { store } = memoryStore();
  const claimedAt = 11 * WINDOW - 1_000;
  assertEquals(await take(store, "a", claimedAt), true);
  assertEquals(await take(store, "b", 11 * WINDOW), false);
  assertEquals(await take(store, "b", claimedAt + WINDOW), true);
});

Deno.test("takeRestartTurn: of two nodes claiming across a boundary at most one goes", async () => {
  const { store, records } = memoryStore();
  // a's claim for the earlier window lands after b's first look at it
  let looks = 0;
  const racing: ControlPlaneStore = {
    ...store,
    get: async (key) => {
      const seen = await store.get(key);
      if (looks++ === 0) {
        assertEquals(await take(store, "a", 11 * WINDOW - 1), true);
      }
      return seen;
    },
  };
  assertEquals(await take(racing, "b", 11 * WINDOW), false);
  assertEquals([...records.keys()], [`${RESTART_TURNS_PREFIX}10`]);
});

Deno.test("takeRestartTurn: a store that cannot claim holds nobody back", async () => {
  const { store } = memoryStore();
  const { putIfAbsent: _, ...plain } = store;
  assertEquals(await take(plain, "a", 0), true);
  assertEquals(await take(plain, "b", 0), true);
});

Deno.test("takeRestartTurn: an unreadable claim of the last window holds nobody back", async () => {
  const { store } = memoryStore();
  await store.put(
    `${RESTART_TURNS_PREFIX}9`,
    new TextEncoder().encode("not json"),
  );
  assertEquals(await take(store, "a", 10 * WINDOW), true);
});

Deno.test("takeRestartTurn: a winner clears turns older than the last window", async () => {
  const { store, records } = memoryStore();
  for (const window of ["7", "8", "9", "odd"]) {
    await store.put(`${RESTART_TURNS_PREFIX}${window}`, new Uint8Array());
  }
  assertEquals(await take(store, "a", 10 * WINDOW), true);
  assertEquals([...records.keys()], [
    `${RESTART_TURNS_PREFIX}9`,
    `${RESTART_TURNS_PREFIX}10`,
  ]);
});

Deno.test("takeRestartTurn: a turn won stays won when old ones cannot be cleared", async () => {
  const { store } = memoryStore();
  const listless: ControlPlaneStore = {
    ...store,
    list: () => Promise.reject(new Error("no listing")),
  };
  assertEquals(await take(listless, "a", 10 * WINDOW), true);
});
