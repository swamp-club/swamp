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
  type GuardHistory,
  HISTORY_INDEX_KEY,
  holdUnload,
  LeaveGuard,
} from "./leave_guard.ts";

interface Entry {
  state: unknown;
  url: string;
}

/** A session history: go moves at once and leaves a popstate for the test to deliver. */
class FakeHistory implements GuardHistory {
  entries: Entry[];
  at: number;
  pops = 0;

  constructor(entries: Entry[], at = entries.length - 1) {
    this.entries = entries;
    this.at = at;
  }

  get state(): unknown {
    return this.entries[this.at]!.state;
  }

  get url(): string {
    return this.entries[this.at]!.url;
  }

  pushState(state: unknown, _unused: string, url: string): void {
    this.entries = [...this.entries.slice(0, this.at + 1), { state, url }];
    this.at = this.entries.length - 1;
  }

  replaceState(state: unknown, _unused: string, url?: string): void {
    this.entries[this.at] = { state, url: url ?? this.url };
  }

  go(delta: number): void {
    const to = this.at + delta;
    if (to < 0 || to >= this.entries.length) return;
    this.at = to;
    this.pops++;
  }

  /** The user's Back or Forward: moves and needs a popstate. */
  traverse(delta: number): void {
    this.go(delta);
  }
}

function fresh(): { history: FakeHistory; guard: LeaveGuard } {
  const history = new FakeHistory([{ state: null, url: "/apps/x" }]);
  return { history, guard: new LeaveGuard(history) };
}

Deno.test("LeaveGuard: stamps the first entry without moving it", () => {
  const history = new FakeHistory([{ state: { kept: 1 }, url: "/apps/x/a" }]);
  new LeaveGuard(history);
  assertEquals(history.entries, [
    { state: { kept: 1, [HISTORY_INDEX_KEY]: 0 }, url: "/apps/x/a" },
  ]);
});

Deno.test("LeaveGuard: a reloaded entry keeps its index", () => {
  const history = new FakeHistory([
    { state: { [HISTORY_INDEX_KEY]: 0 }, url: "/apps/x" },
    { state: { [HISTORY_INDEX_KEY]: 1 }, url: "/apps/x/a" },
  ]);
  const guard = new LeaveGuard(history);
  guard.move("/apps/x/b", false);
  assertEquals(history.state, { [HISTORY_INDEX_KEY]: 2 });
});

Deno.test("LeaveGuard: moves push by default and replace on request", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  guard.move("/apps/x/a/overview", true);
  guard.move("/apps/x/b", false);
  assertEquals(history.entries.map((entry) => entry.url), [
    "/apps/x",
    "/apps/x/a/overview",
    "/apps/x/b",
  ]);
  assertEquals(history.state, { [HISTORY_INDEX_KEY]: 2 });
});

Deno.test("LeaveGuard: a move after Back drops the entries ahead", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  guard.move("/apps/x/b", false);
  history.traverse(-1);
  assertEquals(guard.popped(), "follow");
  guard.move("/apps/x/c", false);
  assertEquals(history.entries.map((entry) => entry.url), [
    "/apps/x",
    "/apps/x/a",
    "/apps/x/c",
  ]);
  assertEquals(history.state, { [HISTORY_INDEX_KEY]: 2 });
});

Deno.test("LeaveGuard: a clean app follows Back and Forward", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  history.traverse(-1);
  assertEquals(guard.popped(), "follow");
  history.traverse(1);
  assertEquals(guard.popped(), "follow");
  assertEquals(history.url, "/apps/x/a");
});

Deno.test("LeaveGuard: Back with unsaved changes steps back and asks; Stay keeps the entry", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/edit", false);
  guard.setUnsaved(true);
  history.traverse(-1);
  assertEquals(guard.popped(), "ask");
  assertEquals(history.url, "/apps/x/edit");
  assertEquals(guard.popped(), "ignore");
  guard.stay();
  assertEquals(history.url, "/apps/x/edit");
});

Deno.test("LeaveGuard: Leave completes the move without asking again", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  guard.move("/apps/x/edit", false);
  guard.setUnsaved(true);
  history.traverse(-2);
  assertEquals(guard.popped(), "ask");
  assertEquals(guard.popped(), "ignore");
  guard.leave();
  assertEquals(history.url, "/apps/x");
  assertEquals(guard.popped(), "follow");
  assertEquals(guard.unsaved, true);
});

Deno.test("LeaveGuard: Forward with unsaved changes asks too", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  history.traverse(-1);
  guard.popped();
  guard.setUnsaved(true);
  history.traverse(1);
  assertEquals(guard.popped(), "ask");
  assertEquals(history.url, "/apps/x");
});

Deno.test("LeaveGuard: a second Back before the restore lands is asked about, not swallowed", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  guard.move("/apps/x/edit", false);
  guard.setUnsaved(true);
  history.traverse(-1);
  assertEquals(guard.popped(), "ask");
  // the user's second Back lands on another entry before the restore's popstate
  history.traverse(-2);
  assertEquals(guard.popped(), "ask");
  assertEquals(guard.popped(), "ignore");
  guard.leave();
  assertEquals(history.url, "/apps/x");
  assertEquals(guard.popped(), "follow");
});

Deno.test("LeaveGuard: the app moving while the person is asked cancels the held Leave", () => {
  const { history, guard } = fresh();
  guard.move("/apps/x/a", false);
  guard.move("/apps/x/edit", false);
  guard.setUnsaved(true);
  history.traverse(-1);
  assertEquals(guard.popped(), "ask");
  assertEquals(guard.popped(), "ignore");
  guard.move("/apps/x/edit2", false);
  const pops = history.pops;
  guard.leave();
  assertEquals(history.pops, pops);
  assertEquals(history.url, "/apps/x/edit2");
});

Deno.test("LeaveGuard: an entry it did not write is followed", () => {
  const history = new FakeHistory([
    { state: null, url: "/elsewhere" },
    { state: null, url: "/apps/x" },
  ]);
  const guard = new LeaveGuard(history);
  guard.setUnsaved(true);
  history.traverse(-1);
  assertEquals(guard.popped(), "follow");
});

Deno.test("LeaveGuard: Leave and Stay with nothing held do nothing", () => {
  const { history, guard } = fresh();
  guard.leave();
  guard.stay();
  assertEquals(history.pops, 0);
});

Deno.test("holdUnload: prevents the unload and sets returnValue", () => {
  let prevented = false;
  const event = {
    preventDefault: () => {
      prevented = true;
    },
    returnValue: undefined as unknown,
  };
  holdUnload(event);
  assertEquals(prevented, true);
  assertEquals(event.returnValue, "");
});
