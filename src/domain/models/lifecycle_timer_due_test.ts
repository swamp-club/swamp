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
import fc from "fast-check";
import { LifecycleDefinitionSchema } from "./lifecycle.ts";
import { armedTimers, isTooLate, timerName } from "./lifecycle_timer_due.ts";

const LIFECYCLE = LifecycleDefinitionSchema.parse({
  states: ["draft", "review", "escalated", "approved"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    escalate: { from: ["review"], to: "escalated" },
    approve: { from: ["review", "escalated"], to: "approved" },
  },
  timers: [
    { in: "review", after: "72h", run: "escalate", maxLate: "1d" },
    { in: "review", after: "7d", run: "approve" },
    { in: "escalated", after: "1d", run: "approve" },
  ],
});

const T0 = "2026-12-01T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;

Deno.test("armedTimers: a record arms the timers of its state, earliest first, each due after its duration", () => {
  const armed = armedTimers(LIFECYCLE, {
    state: "review",
    version: 3,
    transitionedAt: T0,
  });
  assertEquals(armed.map((a) => [a.name, a.dueAt.toISOString()]), [
    ["review:escalate", new Date(Date.parse(T0) + 72 * HOUR).toISOString()],
    ["review:approve", new Date(Date.parse(T0) + 7 * 24 * HOUR).toISOString()],
  ]);
});

Deno.test("armedTimers: nothing is armed without a record, in a state without timers, for a lifecycle without timers, or for an unreadable time", () => {
  assertEquals(armedTimers(LIFECYCLE, undefined), []);
  assertEquals(
    armedTimers(LIFECYCLE, { state: "draft", version: 1, transitionedAt: T0 }),
    [],
  );
  const { timers: _, ...plain } = LIFECYCLE;
  assertEquals(
    armedTimers(plain, { state: "review", version: 1, transitionedAt: T0 }),
    [],
  );
  assertEquals(
    armedTimers(LIFECYCLE, {
      state: "review",
      version: 1,
      transitionedAt: "not a time",
    }),
    [],
  );
});

Deno.test("isTooLate: only a timer with maxLate is ever too late, and only past it", () => {
  const [escalate, approve] = armedTimers(LIFECYCLE, {
    state: "review",
    version: 1,
    transitionedAt: T0,
  });
  const due = escalate.dueAt.getTime();
  assertEquals(isTooLate(escalate, new Date(due + 24 * HOUR)), false);
  assertEquals(isTooLate(escalate, new Date(due + 24 * HOUR + 1)), true);
  assertEquals(isTooLate(approve, new Date(due + 365 * 24 * HOUR)), false);
});

Deno.test("armedTimers property: every armed timer is one of the record's state, named by in and run, due its after past the record", () => {
  const states = LIFECYCLE.states;
  fc.assert(
    fc.property(
      fc.constantFrom(...states),
      fc.integer({ min: 0, max: 4_000_000_000_000 }),
      fc.nat(),
      (state, millis, version) => {
        const transitionedAt = new Date(millis).toISOString();
        const armed = armedTimers(LIFECYCLE, {
          state,
          version,
          transitionedAt,
        });
        const expected = (LIFECYCLE.timers ?? []).filter((t) => t.in === state);
        assertEquals(armed.length, expected.length);
        for (const a of armed) {
          assertEquals(a.timer.in, state);
          assertEquals(a.name, timerName(a.timer));
          assertEquals(a.dueAt.getTime() >= millis, true);
        }
        for (let i = 1; i < armed.length; i++) {
          assertEquals(armed[i - 1].dueAt <= armed[i].dueAt, true);
        }
      },
    ),
  );
});
