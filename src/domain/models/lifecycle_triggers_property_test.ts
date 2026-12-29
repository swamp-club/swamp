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
  LifecycleDefinitionSchema,
  nextLifecycleCounts,
  validateLifecycle,
} from "./lifecycle.ts";

type Counts = Record<string, number>;

const OWNER = "@acme/prop";
const STATES = ["a", "b", "c", "d"];
const LOOP_CODES = ["trigger_cycle", "trigger_keeps_state"];

const arbTransition = fc.record({
  to: fc.constantFrom(...STATES),
  limit: fc.option(
    fc.record({
      times: fc.integer({ min: 1, max: 3 }),
      then: fc.constantFrom(...STATES, "end"),
      resetOn: fc.subarray(STATES),
    }),
    { nil: undefined },
  ),
});

/** no trigger's method moves to the state it fires in, which load always refuses */
const arbLifecycle: fc.Arbitrary<LifecycleDefinition> = fc.record({
  transitions: fc.array(arbTransition, { minLength: 1, maxLength: 4 }),
  triggers: fc.uniqueArray(
    fc.record({ on: fc.constantFrom(...STATES), run: fc.nat({ max: 3 }) }),
    {
      minLength: 1,
      maxLength: 6,
      selector: (t) => `${t.on}${t.run}`,
    },
  ),
}).map(({ transitions, triggers }) =>
  LifecycleDefinitionSchema.parse({
    states: [...STATES, "end"],
    final: ["end"],
    transitions: {
      close: { from: "*", to: "end" },
      ...Object.fromEntries(transitions.map(({ to, limit }, i) => {
        if (limit === undefined || limit.then === to) {
          return [`m${i}`, { from: "*", to }];
        }
        const resetOn = limit.resetOn.filter((state) => state !== to);
        return [`m${i}`, {
          from: "*",
          to,
          limit: {
            times: limit.times,
            then: limit.then,
            ...(resetOn.length > 0 ? { resetOn } : {}),
          },
        }];
      })),
    },
    triggers: triggers
      .filter(({ on, run }) =>
        run < transitions.length && transitions[run].to !== on
      )
      .map(({ on, run }) => ({
        on: { transition: { to: on } },
        run: `m${run}`,
      })),
  })
);

function possibleCounts(
  lifecycle: LifecycleDefinition,
  state: string,
): Counts[] {
  let all: Counts[] = [{}];
  for (const [method, { limit }] of Object.entries(lifecycle.transitions)) {
    if (limit === undefined || limit.resetOn?.includes(state)) continue;
    all = all.flatMap((counts) =>
      Array.from({ length: limit.times + 1 }, (_, n) => ({
        ...counts,
        ...(n > 0 ? { [method]: n } : {}),
      }))
    );
  }
  return all;
}

function runTrigger(
  lifecycle: LifecycleDefinition,
  method: string,
  state: string,
  counts: Counts | undefined,
): { state: string; counts: Counts | undefined } {
  const decision = decideTransition({
    resolved: { lifecycle, owner: OWNER },
    record: {
      state,
      previousState: null,
      method: null,
      lifecycleOwner: OWNER,
      transitionedAt: "2026-12-21T00:00:00.000Z",
      ...(counts === undefined ? {} : { counts }),
    },
    method,
    kind: "action",
  });
  if (decision.outcome !== "allowed" || decision.to === undefined) {
    throw new Error(`${method} did not move from ${state}`);
  }
  return {
    state: decision.to,
    counts: nextLifecycleCounts(
      lifecycle,
      counts,
      method,
      decision.to,
      decision.limited === true,
    ),
  };
}

function neverEnds(lifecycle: LifecycleDefinition): boolean {
  const ends = new Set<string>();
  const running = new Set<string>();
  const loops = (state: string, counts: Counts | undefined): boolean => {
    const key = JSON.stringify([state, Object.entries(counts ?? {}).sort()]);
    if (running.has(key)) return true;
    if (ends.has(key)) return false;
    running.add(key);
    for (const trigger of lifecycle.triggers ?? []) {
      if (!("transition" in trigger.on) || trigger.run === undefined) continue;
      if (trigger.on.transition.to !== state) continue;
      const next = runTrigger(lifecycle, trigger.run, state, counts);
      if (loops(next.state, next.counts)) return true;
    }
    running.delete(key);
    ends.add(key);
    return false;
  };
  return STATES.some((state) =>
    possibleCounts(lifecycle, state).some((counts) => loops(state, counts))
  );
}

function fixed(
  limit: { times: number; then: string; resetOn?: string[] },
): LifecycleDefinition {
  return LifecycleDefinitionSchema.parse({
    states: [...STATES, "end"],
    final: ["end"],
    transitions: {
      close: { from: "*", to: "end" },
      m0: { from: "*", to: "b", limit },
      m1: { from: "*", to: "a" },
    },
    triggers: [
      { on: { transition: { to: "a" } }, run: "m0" },
      { on: { transition: { to: "b" } }, run: "m1" },
    ],
  });
}

const ENDS = fixed({ times: 3, then: "end" });
const ENDLESS = fixed({ times: 3, then: "c", resetOn: ["a"] });
const ENDLESS_THEN = fixed({ times: 3, then: "a" });

Deno.test("validateLifecycle: a same-type trigger loop is reported exactly when the gate would never end it", () => {
  assertEquals([ENDS, ENDLESS, ENDLESS_THEN].map(neverEnds), [
    false,
    true,
    true,
  ]);
  fc.assert(
    fc.property(arbLifecycle, (lifecycle) => {
      const codes = validateLifecycle(lifecycle).map((issue) => issue.code);
      assertEquals(codes.filter((code) => !LOOP_CODES.includes(code)), []);
      assertEquals(codes.length > 0, neverEnds(lifecycle));
    }),
    { numRuns: 500, examples: [[ENDS], [ENDLESS], [ENDLESS_THEN]] },
  );
});

Deno.test("validateLifecycle: triggers naming their own type are reported for every loop the gate would never end, and for every loop of to", () => {
  const codes = (lifecycle: LifecycleDefinition) =>
    validateLifecycle(lifecycle, { ownTypes: [OWNER] })
      .map((issue) => issue.code);
  fc.assert(
    fc.property(
      arbLifecycle,
      fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
      (untyped, typed) => {
        const triggers = (untyped.triggers ?? []).map((trigger, i) =>
          typed[i] && "transition" in trigger.on
            ? {
              ...trigger,
              on: {
                transition: {
                  ...trigger.on.transition,
                  type: OWNER,
                  target: "${{ self.name }}",
                },
              },
            }
            : trigger
        );
        const lifecycle = { ...untyped, triggers };
        const reported = codes(lifecycle).length > 0;
        if (neverEnds(lifecycle)) assert(reported);
        if (!typed.slice(0, triggers.length).every(Boolean)) return;
        const transitions = Object.fromEntries(
          Object.entries(lifecycle.transitions).map((
            [method, { from, to }],
          ) => [method, { from, to }]),
        );
        assertEquals(
          reported,
          neverEnds(lifecycle) ||
            codes({ ...lifecycle, transitions }).length > 0,
        );
      },
    ),
    { numRuns: 1000 },
  );
});
