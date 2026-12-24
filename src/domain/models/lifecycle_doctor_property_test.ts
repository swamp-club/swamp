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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  decideTransition,
  type LifecycleDefinition,
  type LifecycleRecord,
  type LifecycleTransition,
  type LifecycleTrigger,
  nextLifecycleCounts,
  triggerStates,
  validateLifecycle,
} from "./lifecycle.ts";
import { lifecycleFindings, type LifecycleOfType } from "./lifecycle_doctor.ts";

const OWNER = "@acme/prop";
const TYPES = ["@acme/a", "@acme/b", "@acme/c"];
const STATES = ["s0", "s1", "s2"];
const METHODS = ["m0", "m1", "m2"];
const MAX_EVENTS = 300;

function reaching(to: string, run: string, type?: string): LifecycleTrigger {
  return {
    on: {
      transition: type === undefined
        ? { to }
        : { to, type, target: "${{ self.name }}" },
    },
    run,
  };
}

const arbState = fc.constantFrom(...STATES);

const arbTransition: fc.Arbitrary<LifecycleTransition> = fc.record({
  from: fc.oneof(
    fc.constant("*" as const),
    fc.uniqueArray(arbState, { minLength: 1 }),
  ),
  to: arbState,
  limit: fc.option(
    fc.record({
      times: fc.integer({ min: 1, max: 2 }),
      then: arbState,
      resetOn: fc.option(fc.uniqueArray(arbState, { minLength: 1 }), {
        nil: undefined,
      }),
    }),
    { nil: undefined, freq: 3 },
  ),
}).map(({ from, to, limit }) => ({
  from,
  to,
  ...(limit === undefined ? {} : { limit }),
}));

function arbLifecycle(
  type: string,
  types: readonly string[],
): fc.Arbitrary<LifecycleDefinition> {
  return fc.record({
    transitions: fc.tuple(arbTransition, arbTransition, arbTransition),
    triggers: fc.array(
      fc.record({
        watched: fc.constantFrom(...types),
        to: arbState,
        run: fc.constantFrom(...METHODS),
      }),
      { minLength: 1, maxLength: 3 },
    ),
  }).map(({ transitions, triggers }) => {
    // load does not refuse a loop within one type through a limit's then
    const ownRuns = new Set(
      triggers.filter((t) => t.watched === type).map((t) => t.run),
    );
    return {
      states: STATES,
      initial: STATES[0],
      final: [],
      transitions: Object.fromEntries(
        transitions.map(({ limit, ...transition }, i) => [
          METHODS[i],
          limit === undefined || ownRuns.has(METHODS[i])
            ? transition
            : { ...transition, limit },
        ]),
      ),
      triggers: triggers.map((t) =>
        reaching(t.to, t.run, t.watched === type ? undefined : t.watched)
      ),
    };
  }).filter((lifecycle) =>
    // a state with no way out is refused at load, but only ends chains sooner
    validateLifecycle(lifecycle, { ownTypes: [type] }).every((i) =>
      !i.code.startsWith("trigger_") && !i.code.startsWith("limit_")
    )
  );
}

const arbLifecycles: fc.Arbitrary<LifecycleOfType[]> = fc
  .constantFrom(TYPES.slice(0, 2), TYPES)
  .chain((types) =>
    fc.tuple(
      ...types.map((type) =>
        arbLifecycle(type, types).map((lifecycle) => ({ type, lifecycle }))
      ),
    )
  );

function recordAt(
  state: string,
  counts?: Record<string, number>,
): LifecycleRecord {
  return {
    state,
    previousState: null,
    method: null,
    lifecycleOwner: OWNER,
    transitionedAt: "2026-12-11T00:00:00.000Z",
    ...(counts === undefined ? {} : { counts }),
  };
}

function usedUp(lifecycle: LifecycleDefinition): Record<string, number> {
  return Object.fromEntries(
    Object.entries(lifecycle.transitions).flatMap(([method, { limit }]) =>
      limit === undefined ? [] : [[method, limit.times]]
    ),
  );
}

/** one behavior per type, through the real gate; true once a whole configuration repeats */
function repeats(
  lifecycles: readonly LifecycleOfType[],
  start: ReadonlyMap<string, LifecycleRecord>,
  first: string,
): boolean {
  const records = new Map(start);
  const events = [{ type: first, state: records.get(first)!.state }];
  const seen = new Set<string>();
  for (let i = 0; i < MAX_EVENTS && events.length > 0; i++) {
    const configuration = JSON.stringify([
      [...records.values()].map((r) => [r.state, r.counts]),
      events,
    ]);
    if (seen.has(configuration)) return true;
    seen.add(configuration);
    const event = events.shift()!;
    for (const { type, lifecycle } of lifecycles) {
      for (const trigger of lifecycle.triggers ?? []) {
        if (!("transition" in trigger.on) || trigger.run === undefined) {
          continue;
        }
        const on = trigger.on.transition;
        if ((on.type ?? type) !== event.type || on.to !== event.state) continue;
        const record = records.get(type)!;
        if (!triggerStates(lifecycle, trigger).includes(record.state)) continue;
        const decision = decideTransition({
          resolved: { lifecycle, owner: OWNER },
          record,
          method: trigger.run,
          kind: "action",
        });
        if (decision.outcome !== "allowed" || decision.to === undefined) {
          continue;
        }
        records.set(
          type,
          recordAt(
            decision.to,
            nextLifecycleCounts(
              lifecycle,
              record.counts,
              trigger.run,
              decision.to,
              decision.limited === true,
            ),
          ),
        );
        events.push({ type, state: decision.to });
      }
    }
  }
  return false;
}

function loops(lifecycles: readonly LifecycleOfType[]): boolean {
  let starts: Array<Map<string, LifecycleRecord>> = [new Map()];
  for (const { type, lifecycle } of lifecycles) {
    starts = starts.flatMap((start) =>
      lifecycle.states.flatMap((state) =>
        [recordAt(state), recordAt(state, usedUp(lifecycle))].map((record) =>
          new Map(start).set(type, record)
        )
      )
    );
  }
  return starts.some((start) =>
    lifecycles.some(({ type }) => repeats(lifecycles, start, type))
  );
}

function reported(lifecycles: readonly LifecycleOfType[]): boolean {
  return lifecycleFindings(lifecycles).some((f) => f.kind === "trigger_cycle");
}

function restarting(watched: string): LifecycleDefinition {
  return {
    states: STATES,
    initial: "s0",
    final: [],
    transitions: {
      start: { from: ["s0"], to: "s1" },
      reset: { from: ["s1"], to: "s0" },
    },
    triggers: [reaching("s1", "reset"), reaching("s1", "start", watched)],
  };
}

const RESTARTING: LifecycleOfType[] = [
  { type: "@acme/a", lifecycle: restarting("@acme/b") },
  { type: "@acme/b", lifecycle: restarting("@acme/a") },
];

Deno.test("lifecycleFindings: the simulation the next test relies on sees a loop, and sees a chain stop", () => {
  assertEquals(loops(RESTARTING), true);
  assertEquals(
    loops(RESTARTING.map(({ type, lifecycle }) => ({
      type,
      lifecycle: { ...lifecycle, triggers: lifecycle.triggers!.slice(1) },
    }))),
    false,
  );
});

Deno.test("lifecycleFindings: every trigger loop a run of the lifecycles repeats is reported", () => {
  fc.assert(
    fc.property(arbLifecycles, (lifecycles) => {
      if (loops(lifecycles)) assert(reported(lifecycles));
    }),
    { numRuns: 1000, examples: [[RESTARTING]] },
  );
});

function enteredByRuns(lifecycle: LifecycleDefinition): Set<string> {
  const entered = new Set<string>();
  const seen = new Set<string>();
  const queue = [recordAt(lifecycle.initial)];
  for (const record of queue) {
    const key = JSON.stringify([
      record.state,
      METHODS.map((method) => record.counts?.[method] ?? 0),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const method of METHODS) {
      const decision = decideTransition({
        resolved: { lifecycle, owner: OWNER },
        record,
        method,
        kind: "action",
      });
      if (decision.outcome !== "allowed" || decision.to === undefined) continue;
      entered.add(decision.to);
      const limited = decision.limited === true;
      queue.push(recordAt(
        decision.to,
        nextLifecycleCounts(
          lifecycle,
          record.counts,
          method,
          decision.to,
          limited,
        ),
      ));
    }
  }
  return entered;
}

const ENTERED_THROUGH_THEN: LifecycleDefinition = {
  states: STATES,
  initial: "s0",
  final: [],
  transitions: {
    m0: { from: ["s0"], to: "s0", limit: { times: 2, then: "s1" } },
    m1: { from: ["s1"], to: "s0" },
  },
};

const arbLimitedLifecycle: fc.Arbitrary<LifecycleDefinition> = fc
  .tuple(arbTransition, arbTransition, arbTransition)
  .map((transitions) => ({
    states: STATES,
    initial: STATES[0],
    final: [],
    transitions: Object.fromEntries(
      transitions.map((transition, i) => [METHODS[i], transition]),
    ),
  }))
  .filter((lifecycle) =>
    validateLifecycle(lifecycle).every((i) => !i.code.startsWith("limit_"))
  );

Deno.test("lifecycleFindings: a timer on a state a run can enter is never reported as never arming", () => {
  assertEquals(enteredByRuns(ENTERED_THROUGH_THEN), new Set(["s0", "s1"]));
  fc.assert(
    fc.property(arbLimitedLifecycle, (lifecycle) => {
      for (const state of enteredByRuns(lifecycle)) {
        const timers = [{ in: state, after: "1h", run: METHODS[0] }];
        const findings = lifecycleFindings([
          { type: TYPES[0], lifecycle: { ...lifecycle, timers } },
        ]);
        assertEquals(
          findings.filter((f) => f.kind === "timer_never_armed"),
          [],
        );
      }
    }),
    { numRuns: 1000, examples: [[ENTERED_THROUGH_THEN]] },
  );
});

const arbTimedLifecycle: fc.Arbitrary<LifecycleDefinition> = fc
  .tuple(
    arbLimitedLifecycle,
    fc.uniqueArray(
      fc.record({ in: arbState, run: fc.constantFrom(...METHODS) }),
      { minLength: 1, maxLength: 5, selector: (t) => `${t.in} ${t.run}` },
    ),
  )
  .map(([lifecycle, timers]) => ({
    ...lifecycle,
    timers: timers.map((timer) => ({ ...timer, after: "1h" })),
  }))
  .filter((lifecycle) =>
    validateLifecycle(lifecycle).every((i) => !i.code.startsWith("timer_"))
  );

/** every state, with each mix of limits used up that the state can hold */
function timerStarts(lifecycle: LifecycleDefinition): LifecycleRecord[] {
  return lifecycle.states.flatMap((state) => {
    let mixes: Array<Record<string, number>> = [{}];
    for (const [method, times] of Object.entries(usedUp(lifecycle))) {
      const { limit } = lifecycle.transitions[method];
      if (limit?.resetOn?.includes(state)) continue;
      mixes = mixes.flatMap((mix) => [mix, { ...mix, [method]: times }]);
    }
    return mixes.map((mix) => recordAt(state, mix));
  });
}

/** through the real gate, any timer of a state may fire; true once a record repeats */
function timersLoop(lifecycle: LifecycleDefinition): boolean {
  const keyOf = (record: LifecycleRecord): string =>
    JSON.stringify([
      record.state,
      METHODS.map((method) => record.counts?.[method] ?? 0),
    ]);
  const path = new Set<string>();
  const ended = new Set<string>();
  const repeatsFrom = (record: LifecycleRecord): boolean => {
    const key = keyOf(record);
    if (path.has(key)) return true;
    if (ended.has(key)) return false;
    path.add(key);
    for (const timer of lifecycle.timers ?? []) {
      if (timer.in !== record.state) continue;
      const decision = decideTransition({
        resolved: { lifecycle, owner: OWNER },
        record,
        method: timer.run,
        kind: "action",
      });
      if (decision.outcome !== "allowed" || decision.to === undefined) continue;
      const counts = nextLifecycleCounts(
        lifecycle,
        record.counts,
        timer.run,
        decision.to,
        decision.limited === true,
      );
      if (repeatsFrom(recordAt(decision.to, counts))) return true;
    }
    path.delete(key);
    ended.add(key);
    return false;
  };
  return timerStarts(lifecycle).some(repeatsFrom);
}

function timerCycleReported(lifecycle: LifecycleDefinition): boolean {
  return lifecycleFindings([{ type: TYPES[0], lifecycle }])
    .some((f) => f.kind === "timer_cycle");
}

const LIMIT_ENDS_TIMERS: LifecycleDefinition = {
  states: STATES,
  initial: "s0",
  final: [],
  transitions: {
    m0: { from: ["s0"], to: "s1", limit: { times: 2, then: "s2" } },
    m1: { from: ["s1", "s2"], to: "s0" },
  },
  timers: [
    { in: "s0", after: "1h", run: "m0" },
    { in: "s1", after: "1h", run: "m1" },
  ],
};

const TIMERS_THROUGH_THEN: LifecycleDefinition = {
  ...LIMIT_ENDS_TIMERS,
  timers: [
    { in: "s0", after: "1h", run: "m0" },
    { in: "s2", after: "1h", run: "m1" },
  ],
};

Deno.test("lifecycleFindings: every timer loop a run repeats is reported, and without resetOn nothing else is", () => {
  assertEquals(timersLoop(LIMIT_ENDS_TIMERS), false);
  assertEquals(timersLoop(TIMERS_THROUGH_THEN), true);
  fc.assert(
    fc.property(arbTimedLifecycle, (lifecycle) => {
      const looping = timersLoop(lifecycle);
      if (looping) assert(timerCycleReported(lifecycle));
      const resets = Object.values(lifecycle.transitions)
        .some(({ limit }) => limit?.resetOn !== undefined);
      if (!resets) assertEquals(timerCycleReported(lifecycle), looping);
    }),
    {
      numRuns: 1000,
      examples: [[LIMIT_ENDS_TIMERS], [TIMERS_THROUGH_THEN]],
    },
  );
});
