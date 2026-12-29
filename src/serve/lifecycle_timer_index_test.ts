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
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
} from "../domain/models/lifecycle.ts";
import {
  LifecycleTimerIndex,
  type LifecycleTimerIndexDeps,
  type TimerBehavior,
  type VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";

const TIMED: LifecycleDefinition = LifecycleDefinitionSchema.parse({
  states: ["review", "escalated"],
  transitions: { escalate: { from: ["review"], to: "escalated" } },
  timers: [{ in: "review", after: "1h", run: "escalate" }],
});

const T0 = "2026-12-01T00:00:00.000Z";

function record(state: string, version: number): VersionedLifecycleRead {
  return {
    kind: "read",
    version,
    value: {
      state,
      previousState: null,
      method: null,
      lifecycleOwner: "@test/change",
      transitionedAt: T0,
    },
  };
}

function harness(
  types: string[],
  behaviors: TimerBehavior[],
  reads: Record<string, VersionedLifecycleRead | Error>,
) {
  const calls = { behaviorsOf: 0, readRecord: 0 };
  const deps: LifecycleTimerIndexDeps = {
    timerTypes: () => Promise.resolve(types),
    behaviorsOf: (type) => {
      calls.behaviorsOf++;
      return Promise.resolve(behaviors.filter((b) => b.type === type));
    },
    lifecycleOf: () => TIMED,
    readRecord: (behavior) => {
      calls.readRecord++;
      const read = reads[behavior.id];
      return read instanceof Error
        ? Promise.reject(read)
        : Promise.resolve(read ?? { kind: "absent" });
    },
  };
  return { index: new LifecycleTimerIndex(deps), calls };
}

const B1 = { id: "b1", name: "change-1", type: "@test/change" };
const B2 = { id: "b2", name: "change-2", type: "@test/change" };
const B3 = { id: "b3", name: "change-3", type: "@test/change" };

Deno.test("LifecycleTimerIndex: with no timer types a rebuild lists and reads nothing", async () => {
  const { index, calls } = harness([], [B1], { b1: record("review", 1) });
  await index.rebuild();
  assertEquals(calls, { behaviorsOf: 0, readRecord: 0 });
  assertEquals(index.size, 0);
  assertEquals(index.due(new Date("2030-01-01")), []);
});

Deno.test("LifecycleTimerIndex: a record in a timer's state arms it, due its after past the record", async () => {
  const { index } = harness(["@test/change"], [B1, B2], {
    b1: record("review", 3),
    b2: record("escalated", 5),
  });
  await index.rebuild();
  assertEquals(index.due(new Date(Date.parse(T0) + 3_599_999)), []);
  const due = index.due(new Date(Date.parse(T0) + 3_600_000));
  assertEquals(due.map((d) => [d.entry.behavior.id, d.armed.name]), [
    ["b1", "review:escalate"],
  ]);
});

Deno.test("LifecycleTimerIndex: an unreadable record or a failed read leaves the behavior out, so nothing is known newer for it", async () => {
  const { index } = harness(["@test/change"], [B1, B2, B3], {
    b1: { kind: "unreadable" },
    b2: new Error("disk"),
    b3: record("review", 2),
  });
  await index.rebuild();
  assertEquals(index.size, 1);
  assertEquals(index.knowsNewerThan("b1", 0), false);
  assertEquals(index.knowsNewerThan("b2", 0), false);
});

Deno.test("LifecycleTimerIndex: knowsNewerThan is true only for a version the index read past the one asked", async () => {
  const { index } = harness(["@test/change"], [B1, B2], {
    b1: record("escalated", 4),
  });
  await index.rebuild();
  assertEquals(index.knowsNewerThan("b1", 3), true);
  assertEquals(index.knowsNewerThan("b1", 4), false);
  assertEquals(index.knowsNewerThan("b2", 0), false, "no record yet");
  assertEquals(index.knowsNewerThan("missing", 0), false);
});

Deno.test("LifecycleTimerIndex: refresh replaces one behavior's entry", async () => {
  const reads: Record<string, VersionedLifecycleRead> = {
    b1: record("review", 1),
  };
  const { index } = harness(["@test/change"], [B1], reads);
  await index.rebuild();
  assertEquals(index.due(new Date("2030-01-01")).length, 1);
  reads.b1 = record("escalated", 2);
  await index.refresh(B1);
  assertEquals(index.due(new Date("2030-01-01")), []);
  assertEquals(index.knowsNewerThan("b1", 1), true);
});
