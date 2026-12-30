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
import * as core from "../src/infrastructure/http/connection_liveness.ts";
import * as client from "../packages/client/connection_liveness.ts";

function clock() {
  let time = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const fire = (id: number) => {
    const timer = timers.get(id)!;
    timers.delete(id);
    timer.fn();
  };
  return {
    now: () => time,
    pending: () => timers.size,
    timers: {
      setTimer(fn: () => void, ms: number) {
        timers.set(nextId, { at: time + ms, fn });
        return nextId++;
      },
      clearTimer(id: number) {
        timers.delete(id);
      },
    },
    /** runs each timer at the moment it is due */
    advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (due === undefined) break;
        time = Math.max(time, due[1].at);
        fire(due[0]);
      }
      time = end;
    },
    /** moves the clock with no timer running, then runs what is overdue */
    sleep(ms: number) {
      time += ms;
      for (const [id, t] of [...timers]) if (t.at <= time) fire(id);
    },
    setBack(ms: number) {
      time -= ms;
    },
    fireAll() {
      for (const id of [...timers.keys()]) fire(id);
    },
  };
}

for (
  const [name, { watchConnection }] of [
    ["src", core],
    ["packages/client", client],
  ] as const
) {
  const watched = (answers = false) => {
    const time = clock();
    const events: string[] = [];
    const watch: core.ConnectionLiveness = watchConnection({
      ping: () => {
        events.push("ping");
        if (answers) watch.received();
      },
      onSilent: () => events.push("silent"),
      onAnswered: () => events.push("answered"),
      timers: time.timers,
      now: time.now,
    });
    return { time, events, watch };
  };

  Deno.test(`watchConnection (${name}): a connection that brings nothing is pinged once, then reported silent once`, () => {
    const { time, events } = watched();
    time.advance(14_999);
    assertEquals(events, []);
    time.advance(1);
    assertEquals(events, ["ping"]);
    time.advance(29_999);
    assertEquals(events, ["ping"]);
    time.advance(1);
    assertEquals(events, ["ping", "silent"]);
    time.advance(600_000);
    assertEquals(events, ["ping", "silent"]);
    assertEquals(time.pending(), 0);
  });

  Deno.test(`watchConnection (${name}): a busy connection is never pinged`, () => {
    const { time, events, watch } = watched();
    for (let i = 0; i < 100; i++) {
      time.advance(10_000);
      watch.received();
    }
    assertEquals(events, []);
    assertEquals(time.pending(), 1);
  });

  Deno.test(`watchConnection (${name}): a quiet connection that answers is kept, and pinged again`, () => {
    const { time, events } = watched(true);
    time.advance(60_000);
    assertEquals(
      events,
      Array.from({ length: 4 }, () => ["ping", "answered"]).flat(),
    );
    assertEquals(time.pending(), 1);
  });

  Deno.test(`watchConnection (${name}): a frame just inside the limit counts as the answer`, () => {
    const { time, events, watch } = watched();
    time.advance(44_999);
    watch.received();
    time.advance(14_999);
    assertEquals(events, ["ping", "answered"]);
  });

  Deno.test(`watchConnection (${name}): stop leaves no timer and reports nothing`, () => {
    const { time, events, watch } = watched();
    time.advance(20_000);
    watch.stop();
    watch.received();
    assertEquals(time.pending(), 0);
    time.advance(600_000);
    assertEquals(events, ["ping"]);
  });

  Deno.test(`watchConnection (${name}): after a sleep an unanswered ping is sent again rather than reported`, () => {
    const { time, events } = watched();
    time.advance(20_000);
    time.sleep(3_600_000);
    assertEquals(events, ["ping", "ping"]);
    time.advance(30_000);
    assertEquals(events, ["ping", "ping", "silent"]);
  });

  Deno.test(`watchConnection (${name}): a clock set back does not postpone the ping`, () => {
    const { time, events, watch } = watched();
    watch.received();
    time.setBack(3_600_000);
    time.fireAll();
    assertEquals(events, ["ping"]);
  });

  Deno.test(`watchConnection (${name}): a ping that cannot be sent is judged by the missing answer`, () => {
    const time = clock();
    let silent = 0;
    watchConnection({
      ping: () => {
        throw new Error("socket is closing");
      },
      onSilent: () => silent++,
      timers: time.timers,
      now: time.now,
    });
    time.advance(45_000);
    assertEquals(silent, 1);
  });
}
