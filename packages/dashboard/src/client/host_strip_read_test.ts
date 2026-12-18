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
import type { Timers } from "./connection.ts";
import type { HostRecordView } from "./host_record.ts";
import { type HostRead, startHostStripReader } from "./host_strip_read.ts";
import { CONSOLE_LIST_INTERVAL_MS } from "./root_workspace_reader.ts";

const FOUND = {
  kind: "found",
  address: "https://host.example",
  version: "20261217.0.0",
  startedBy: "detached",
  state: "listening",
  live: true,
  uptimeMs: 60_000,
};
const FOUND_VIEW: HostRecordView = {
  kind: "found",
  address: "https://host.example",
  version: "20261217.0.0",
  startedBy: "detached",
  state: "listening",
  live: true,
  uptimeMs: 60_000,
  capabilities: null,
};

function fakeTimers() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const api: Timers = {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
  };
  return {
    api,
    pending: () => [...timers.values()].map((t) => t.ms),
    fire() {
      const [[id, timer]] = timers;
      timers.delete(id);
      timer.fn();
    },
  };
}

interface Pending {
  resolve(payload: unknown): void;
  reject(error: unknown): void;
  /** settles after the reader's own handlers, which were attached first */
  done: Promise<void>;
}

/** a reader whose reads the test answers by hand */
function harness() {
  const timers = fakeTimers();
  const reads: Pending[] = [];
  const shown: HostRead[] = [];
  let clock = 1_000;
  const reader = startHostStripReader({
    read: () => {
      let resolve: (payload: unknown) => void = () => {};
      let reject: (error: unknown) => void = () => {};
      const sent = new Promise<unknown>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      reads.push({ resolve, reject, done: sent.then(() => {}, () => {}) });
      return sent;
    },
    timers: timers.api,
    onRead: (read) => shown.push(read),
    now: () => clock,
  });
  return {
    reader,
    timers,
    reads,
    shown,
    setClock: (ms: number) => {
      clock = ms;
    },
  };
}

Deno.test("startHostStripReader: the first tick shows loading and reads", () => {
  const h = harness();
  h.reader.tick();
  assertEquals(h.reads.length, 1);
  assertEquals(h.shown, [{ kind: "loading" }]);
  assertEquals(h.timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  h.reader.stop();
});

Deno.test("startHostStripReader: a reply shows the parsed record with the time it arrived", async () => {
  const h = harness();
  h.reader.tick();
  h.setClock(5_000);
  h.reads[0].resolve({ data: FOUND });
  await h.reads[0].done;
  assertEquals(h.shown.at(-1), {
    kind: "read",
    record: FOUND_VIEW,
    receivedAt: 5_000,
  });
  assertEquals(h.timers.pending(), []);
  h.reader.stop();
});

Deno.test("startHostStripReader: a malformed reply reads as a null record", async () => {
  const h = harness();
  h.reader.tick();
  h.reads[0].resolve({ data: { kind: "found" } });
  await h.reads[0].done;
  assertEquals(h.shown.at(-1), {
    kind: "read",
    record: null,
    receivedAt: 1_000,
  });
  h.reader.stop();
});

Deno.test("startHostStripReader: a tick while a read is out sends nothing", () => {
  const h = harness();
  h.reader.tick();
  h.reader.tick();
  h.reader.tick();
  assertEquals(h.reads.length, 1);
  assertEquals(h.timers.pending(), [CONSOLE_LIST_INTERVAL_MS]);
  h.reader.stop();
});

Deno.test("startHostStripReader: a later read keeps the last read on screen until it answers", async () => {
  const h = harness();
  h.reader.tick();
  h.reads[0].resolve({ data: FOUND });
  await h.reads[0].done;
  const before = h.shown.length;
  h.reader.tick();
  assertEquals(h.reads.length, 2);
  assertEquals(h.shown.length, before);
  h.reads[1].resolve({ data: { kind: "absent" } });
  await h.reads[1].done;
  assertEquals(h.shown.at(-1), {
    kind: "read",
    record: { kind: "absent" },
    receivedAt: 1_000,
  });
  h.reader.stop();
});

Deno.test("startHostStripReader: a read past its patience shows failed, still blocks reads, and its late reply shows", async () => {
  const h = harness();
  h.reader.tick();
  h.timers.fire();
  assertEquals(h.shown.at(-1), { kind: "failed" });
  h.reader.tick();
  assertEquals(h.reads.length, 1);
  h.reads[0].resolve({ data: FOUND });
  await h.reads[0].done;
  assertEquals(h.shown.at(-1), {
    kind: "read",
    record: FOUND_VIEW,
    receivedAt: 1_000,
  });
  h.reader.tick();
  assertEquals(h.reads.length, 2);
  h.reader.stop();
});

Deno.test("startHostStripReader: a rejected read shows failed and the next tick reads again", async () => {
  const h = harness();
  h.reader.tick();
  h.reads[0].reject(new Error("closed"));
  await h.reads[0].done;
  assertEquals(h.shown.at(-1), { kind: "failed" });
  assertEquals(h.timers.pending(), []);
  h.reader.tick();
  assertEquals(h.reads.length, 2);
  h.reader.stop();
});

Deno.test("startHostStripReader: a read that throws shows failed", () => {
  const timers = fakeTimers();
  const shown: HostRead[] = [];
  const reader = startHostStripReader({
    read: () => {
      throw new Error("no socket");
    },
    timers: timers.api,
    onRead: (read) => shown.push(read),
  });
  reader.tick();
  assertEquals(shown, [{ kind: "loading" }, { kind: "failed" }]);
  assertEquals(timers.pending(), []);
  reader.stop();
});

Deno.test("startHostStripReader: stop clears the patience timer and drops a reply still out", async () => {
  const h = harness();
  h.reader.tick();
  h.reader.stop();
  assertEquals(h.timers.pending(), []);
  h.reads[0].resolve({ data: FOUND });
  await h.reads[0].done;
  assertEquals(h.shown, [{ kind: "loading" }]);
  h.reader.tick();
  assertEquals(h.reads.length, 1);
});
