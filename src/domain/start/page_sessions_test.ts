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
import { PageSessions } from "./page_sessions.ts";

const ADA = { id: "user-1", username: "ada" };

function sessions(max = 64) {
  let clock = 0;
  let n = 0;
  const store = new PageSessions(() => clock, () => `s${++n}`, 1_000, max);
  return { store, advance: (ms: number) => clock += ms };
}

Deno.test("PageSessions: an open session names its account", () => {
  const { store } = sessions();
  const id = store.open(ADA);
  assertEquals(store.accountFor(id), ADA);
  assertEquals(store.accountFor("unknown"), null);
  assertEquals(store.accountFor(null), null);
});

Deno.test("PageSessions: a session idle past the limit is gone, and use keeps it alive", () => {
  const { store, advance } = sessions();
  const id = store.open(ADA);
  advance(900);
  assertEquals(store.accountFor(id), ADA);
  advance(900);
  assertEquals(store.accountFor(id), ADA);
  advance(1_000);
  assertEquals(store.accountFor(id), null);
  assertEquals(store.size, 0);
});

Deno.test("PageSessions: ending a session forgets it", () => {
  const { store } = sessions();
  const id = store.open(ADA);
  store.end(id);
  assertEquals(store.accountFor(id), null);
});

Deno.test("PageSessions: at the limit the least recently used session gives way", () => {
  const { store, advance } = sessions(2);
  const first = store.open(ADA);
  advance(10);
  const second = store.open(ADA);
  advance(10);
  store.accountFor(first);
  const third = store.open(ADA);
  assertEquals(store.size, 2);
  assertEquals(store.accountFor(second), null);
  assertEquals(store.accountFor(first), ADA);
  assertEquals(store.accountFor(third), ADA);
});

Deno.test("PageSessions: isLive and peek look without counting as use", () => {
  const { store, advance } = sessions();
  const id = store.open(ADA);
  advance(600);
  assertEquals(store.isLive(id), true);
  assertEquals(store.peek(id), ADA);
  advance(600);
  // looking did not keep it alive
  assertEquals(store.isLive(id), false);
  assertEquals(store.peek(id), null);
  assertEquals(store.isLive("unknown"), false);
});
