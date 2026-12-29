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
  type LifecycleRecord,
  type LifecycleTransition,
  nextLifecycleCounts,
  statesWithNoWayOut,
  unknownLifecycleFields,
  validateLifecycle,
} from "./lifecycle.ts";

const OWNER = "@acme/prop";
const KINDS = [
  "create",
  "read",
  "update",
  "delete",
  "list",
  "action",
  undefined,
] as const;

/** built by construction: every non-final state gets a transition that leaves it */
const arbLifecycle: fc.Arbitrary<LifecycleDefinition> = fc
  .record({
    stateCount: fc.integer({ min: 2, max: 8 }),
    finalCount: fc.integer({ min: 1, max: 3 }),
    extras: fc.array(
      fc.record({
        star: fc.boolean(),
        from: fc.array(fc.nat(), { maxLength: 4 }),
        to: fc.option(fc.nat(), { nil: undefined }),
      }),
      { maxLength: 8 },
    ),
    exits: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
  })
  .map(({ stateCount, finalCount, extras, exits }) => {
    const states = Array.from({ length: stateCount }, (_, i) => `s${i}`);
    const finals = states.slice(
      stateCount - Math.min(finalCount, stateCount - 1),
    );
    const nonFinals = states.filter((s) => !finals.includes(s));
    const transitions: Record<string, LifecycleTransition> = {};
    nonFinals.forEach((state, i) => {
      const others = states.filter((s) => s !== state);
      transitions[`leave_${state}`] = {
        from: [state],
        to: others[exits[i] % others.length],
      };
    });
    extras.forEach((e, i) => {
      const to = e.to === undefined ? undefined : states[e.to % states.length];
      transitions[`m${i}`] = {
        from: e.star ? "*" : e.from.map((n) => states[n % states.length]),
        ...(to === undefined ? {} : { to }),
      };
    });
    return { states, initial: states[0], final: finals, transitions };
  });

const arbCase = arbLifecycle.chain((lifecycle) =>
  fc.record({
    lifecycle: fc.constant(lifecycle),
    state: fc.option(fc.constantFrom(...lifecycle.states), { nil: undefined }),
    method: fc.oneof(
      fc.constantFrom(...Object.keys(lifecycle.transitions)),
      fc.string(),
    ),
    kind: fc.constantFrom(...KINDS),
  })
);

function recordAt(state: string | undefined): LifecycleRecord | undefined {
  return state === undefined ? undefined : {
    state,
    previousState: null,
    method: null,
    lifecycleOwner: OWNER,
    transitionedAt: "2026-12-11T00:00:00.000Z",
  };
}

Deno.test("validateLifecycle: generated valid graphs have no issues", () => {
  fc.assert(
    fc.property(arbLifecycle, (l) => {
      assertEquals(validateLifecycle(l), []);
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: a valid graph survives a JSON round trip", () => {
  fc.assert(
    fc.property(arbLifecycle, (l) => {
      const parsed = LifecycleDefinitionSchema.parse(
        JSON.parse(JSON.stringify(l)),
      );
      assertEquals<LifecycleDefinition>(parsed, l);
      assertEquals(validateLifecycle(parsed), []);
    }),
  );
});

Deno.test("decideTransition: an allowed target is always in states", () => {
  fc.assert(
    fc.property(arbCase, ({ lifecycle, state, method, kind }) => {
      const d = decideTransition({
        resolved: { lifecycle, owner: OWNER },
        record: recordAt(state),
        method,
        kind,
      });
      if (d.outcome === "allowed" && d.to !== undefined) {
        assert(lifecycle.states.includes(d.to));
      }
      assert(d.outcome !== "lifecycle_changed");
    }),
  );
});

Deno.test("decideTransition: star never allows a mutating run from a final state", () => {
  fc.assert(
    fc.property(arbCase, ({ lifecycle, method }) => {
      for (const finalState of lifecycle.final) {
        const d = decideTransition({
          resolved: { lifecycle, owner: OWNER },
          record: recordAt(finalState),
          method,
          kind: "action",
        });
        if (Object.hasOwn(lifecycle.transitions, method)) {
          const t = lifecycle.transitions[method];
          if (t.from === "*") assertEquals(d.outcome, "wrong_state");
        }
      }
    }),
  );
});

/** any graph, valid or not, with no initial or final written */
const arbAnyGraph = fc
  .record({
    stateCount: fc.integer({ min: 1, max: 8 }),
    transitions: fc.array(
      fc.record({
        star: fc.boolean(),
        from: fc.array(fc.nat(), { maxLength: 4 }),
        to: fc.option(fc.nat(), { nil: undefined }),
      }),
      { maxLength: 10 },
    ),
  })
  .map(({ stateCount, transitions }) => {
    const states = Array.from({ length: stateCount }, (_, i) => `s${i}`);
    const graph: Record<string, LifecycleTransition> = {};
    transitions.forEach((t, i) => {
      const to = t.to === undefined ? undefined : states[t.to % states.length];
      graph[`m${i}`] = {
        from: t.star ? "*" : t.from.map((n) => states[n % states.length]),
        ...(to === undefined ? {} : { to }),
      };
    });
    return { states, transitions: graph };
  });

const arbAnyExplicit = fc
  .tuple(
    arbAnyGraph,
    fc.nat(),
    fc.array(fc.nat(), { maxLength: 4 }),
  )
  .map(([graph, initial, final]) => ({
    ...graph,
    initial: graph.states[initial % graph.states.length],
    final: final.map((n) => graph.states[n % graph.states.length]),
  }));

Deno.test("LifecycleDefinitionSchema: a lifecycle that writes initial and final parses to itself, valid or not", () => {
  fc.assert(
    fc.property(fc.oneof(arbLifecycle, arbAnyExplicit), (l) => {
      const parsed = LifecycleDefinitionSchema.parse(
        JSON.parse(JSON.stringify(l)),
      );
      assertEquals(parsed, l);
      assertEquals(validateLifecycle(parsed), validateLifecycle(l));
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: omitting initial is the same as writing the first state", () => {
  fc.assert(
    fc.property(arbAnyExplicit, ({ initial: _, ...omitted }) => {
      assertEquals(
        LifecycleDefinitionSchema.parse(omitted),
        LifecycleDefinitionSchema.parse({
          ...omitted,
          initial: omitted.states[0],
        }),
      );
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: omitting final is the same as writing the states with no way out", () => {
  fc.assert(
    fc.property(arbAnyExplicit, ({ final: _, ...omitted }) => {
      assertEquals(
        LifecycleDefinitionSchema.parse(omitted),
        LifecycleDefinitionSchema.parse({
          ...omitted,
          final: statesWithNoWayOut(omitted.states, omitted.transitions),
        }),
      );
    }),
  );
});

Deno.test("validateLifecycle: a lifecycle without final never meets no_way_out", () => {
  fc.assert(
    fc.property(arbAnyGraph, (graph) => {
      const issues = validateLifecycle(LifecycleDefinitionSchema.parse(graph));
      assertEquals(issues.filter((i) => i.code === "no_way_out"), []);
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: an omitted final holds exactly the states no method leaves, a star method leaving every state", () => {
  fc.assert(
    fc.property(arbAnyGraph, (graph) => {
      const parsed = LifecycleDefinitionSchema.parse(graph);
      for (const state of graph.states) {
        const leaves = Object.values(graph.transitions).some((t) =>
          t.to !== undefined && t.to !== state &&
          (t.from === "*" || t.from.includes(state))
        );
        assertEquals(parsed.final.includes(state), !leaves, state);
      }
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: a lifecycle without timers gains no timers key and no timer issue", () => {
  fc.assert(
    fc.property(fc.oneof(arbLifecycle, arbAnyExplicit, arbAnyGraph), (l) => {
      const parsed = LifecycleDefinitionSchema.parse(l);
      assertEquals(Object.hasOwn(parsed, "timers"), false);
      assertEquals(
        validateLifecycle(parsed).filter((i) => i.code.startsWith("timer")),
        [],
      );
    }),
  );
});

Deno.test("LifecycleDefinitionSchema: a lifecycle without triggers gains no triggers key and no trigger issue", () => {
  fc.assert(
    fc.property(fc.oneof(arbLifecycle, arbAnyExplicit, arbAnyGraph), (l) => {
      const parsed = LifecycleDefinitionSchema.parse(l);
      assertEquals(Object.hasOwn(parsed, "triggers"), false);
      assertEquals(
        validateLifecycle(parsed).filter((i) => i.code.startsWith("trigger")),
        [],
      );
    }),
  );
});

const arbInjection = fc.record({
  level: fc.constantFrom("top", "transition", "timer", "trigger"),
  key: fc.stringMatching(/^[a-z]{1,8}$/).map((k) => `x_${k}`),
  pick: fc.nat(),
});

Deno.test("unknownLifecycleFields: injected keys are reported by path and never change the parse", () => {
  fc.assert(
    fc.property(
      arbLifecycle,
      fc.array(arbInjection, { maxLength: 6 }),
      (lifecycle, injections) => {
        const method = Object.keys(lifecycle.transitions)[0];
        const clean = {
          ...lifecycle,
          transitions: Object.fromEntries(
            Object.entries(lifecycle.transitions).map((
              [m, t],
            ) => [m, { ...t }]),
          ),
          timers: [{ in: lifecycle.states[0], after: "1h", run: method }],
          triggers: [{ on: { schedule: "0 * * * *" }, run: method }],
        };
        const raw = structuredClone(clean) as Record<string, unknown>;
        const expected = new Set<string>();
        for (const { level, key, pick } of injections) {
          if (level === "top") {
            raw[key] = pick;
            expected.add(key);
          } else if (level === "transition") {
            const names = Object.keys(clean.transitions);
            const name = names[pick % names.length];
            const transitions = raw.transitions as Record<
              string,
              Record<string, unknown>
            >;
            transitions[name][key] = pick;
            expected.add(`transitions.${name}.${key}`);
          } else {
            const list =
              raw[level === "timer" ? "timers" : "triggers"] as Array<
                Record<string, unknown>
              >;
            list[0][key] = pick;
            expected.add(
              `${level === "timer" ? "timers" : "triggers"}.0.${key}`,
            );
          }
        }
        const reported = unknownLifecycleFields(raw).map((issue) =>
          /^Lifecycle field "(.+?)"/.exec(issue.message)?.[1]
        );
        assertEquals(new Set(reported), expected);
        assertEquals(reported.length, expected.size);
        assertEquals(
          LifecycleDefinitionSchema.parse(raw),
          LifecycleDefinitionSchema.parse(clean),
        );
      },
    ),
  );
});

const LIMITED: LifecycleDefinition = {
  states: ["deploying", "failed", "deployed", "needs_attention"],
  initial: "deploying",
  final: ["deployed"],
  transitions: {
    fail: { from: ["deploying"], to: "failed" },
    succeed: { from: ["deploying"], to: "deployed" },
    retry: {
      from: ["failed"],
      to: "deploying",
      limit: { times: 3, then: "needs_attention", resetOn: ["deployed"] },
    },
    resume: { from: ["needs_attention"], to: "deploying" },
    redeploy: { from: ["deployed"], to: "deploying" },
  },
};

Deno.test("limits: over any run sequence a count never exceeds times, a used-up method never reaches to, and resetOn clears the count", () => {
  let redirected = 0;
  fc.assert(
    fc.property(
      fc.array(
        // weighted toward the fail and retry loop, so sequences use the limit up
        fc.constantFrom(
          ...["fail", "retry"].flatMap((m) => [m, m, m, m]),
          "succeed",
          "resume",
          "redeploy",
        ),
        { minLength: 20, maxLength: 60 },
      ),
      (methods) => {
        let record: LifecycleRecord | undefined;
        for (const method of methods) {
          const decision = decideTransition({
            resolved: { lifecycle: LIMITED, owner: OWNER },
            record,
            method,
            kind: "action",
          });
          if (decision.outcome !== "allowed" || decision.to === undefined) {
            continue;
          }
          const before = record?.counts?.retry ?? 0;
          if (method === "retry" && before >= 3) {
            assertEquals(decision.to, "needs_attention");
            redirected++;
          }
          const counts = nextLifecycleCounts(
            LIMITED,
            record?.counts,
            method,
            decision.to,
            decision.limited === true,
          );
          const next: LifecycleRecord = {
            state: decision.to,
            previousState: decision.from ?? null,
            method,
            lifecycleOwner: OWNER,
            transitionedAt: "2026-12-17T00:00:00.000Z",
            ...(counts === undefined ? {} : { counts }),
          };
          record = next;
          const count = next.counts?.retry ?? 0;
          assert(count <= 3, `count ${count} exceeds times`);
          if (next.state === "deployed") assertEquals(count, 0);
        }
      },
    ),
    { numRuns: 300 },
  );
  // the sequences must reach the limit, or the redirect is never checked
  assert(redirected > 0, "no sequence used the limit up");
});
