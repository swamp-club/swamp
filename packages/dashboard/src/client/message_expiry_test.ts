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
import { createMessageExpiry, DONE_SHOWN_MS } from "./message_expiry.ts";
import type { ActionMessage } from "./workspace_progress.ts";

/** a clock moved by hand */
function clock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const api: Timers = {
    setTimer: (run, ms) => {
      timers.set(next, { at: now + ms, run });
      return next++;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  };
  return {
    api,
    pass(ms: number) {
      now += ms;
      for (const [id, { at, run }] of [...timers]) {
        if (at > now) continue;
        timers.delete(id);
        run();
      }
    },
    waiting: () => timers.size,
  };
}

const done = (name: string): ActionMessage => ({
  name,
  tone: "done",
  text: "suspended",
});

function start() {
  const time = clock();
  const gone: string[] = [];
  const expiry = createMessageExpiry(time.api, (m) => gone.push(m.name));
  return { time, gone, expiry };
}

Deno.test("createMessageExpiry: showing a message again at every read does not start its time again", () => {
  const { time, gone, expiry } = start();
  const lab = done("lab");
  for (let second = 0; second < 10; second++) {
    assertEquals(gone, [], `${second} s`);
    expiry.show([lab]);
    time.pass(1_000);
  }
  assertEquals(gone, ["lab"]);
});

Deno.test("createMessageExpiry: each message has its own time, and a problem has none", () => {
  const { time, gone, expiry } = start();
  const first = done("first");
  const second = done("second");
  const problem: ActionMessage = {
    name: "stuck",
    tone: "problem",
    text: "failed",
  };
  expiry.show([problem, first]);
  time.pass(6_000);
  expiry.show([problem, first, second]);
  time.pass(4_000);
  assertEquals(gone, ["first"]);
  time.pass(6_000);
  assertEquals(gone, ["first", "second"]);
  time.pass(DONE_SHOWN_MS * 10);
  assertEquals(gone, ["first", "second"]);
});

Deno.test("createMessageExpiry: a held message stays, through any number of reads, and has its whole time once released", () => {
  const { time, gone, expiry } = start();
  const lab = done("lab");
  expiry.show([lab]);
  time.pass(9_000);
  expiry.hold(lab, "pointer");
  expiry.show([lab]);
  time.pass(DONE_SHOWN_MS * 3);
  assertEquals(gone, []);
  expiry.release(lab, "pointer");
  expiry.release(lab, "pointer");
  time.pass(DONE_SHOWN_MS - 1);
  assertEquals(gone, []);
  time.pass(1);
  assertEquals(gone, ["lab"]);
});

Deno.test("createMessageExpiry: a message taken away, and stop, leave no timer behind", () => {
  const { time, gone, expiry } = start();
  const lab = done("lab");
  expiry.show([lab, done("other")]);
  expiry.show([lab]);
  assertEquals(time.waiting(), 1);
  expiry.hold(lab, "pointer");
  expiry.show([]);
  expiry.release(lab, "pointer");
  assertEquals(time.waiting(), 0);
  expiry.show([lab]);
  expiry.stop();
  assertEquals(time.waiting(), 0);
  time.pass(DONE_SHOWN_MS);
  assertEquals(gone, []);
});

Deno.test("createMessageExpiry: a message pointed at and focused stays until both have gone", () => {
  const { time, gone, expiry } = start();
  const lab = done("lab");
  expiry.show([lab]);
  expiry.hold(lab, "focus");
  expiry.hold(lab, "pointer");
  expiry.release(lab, "pointer");
  time.pass(DONE_SHOWN_MS * 2);
  assertEquals(gone, []);
  expiry.release(lab, "focus");
  time.pass(DONE_SHOWN_MS);
  assertEquals(gone, ["lab"]);
});
