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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { z } from "zod";
import { UserError } from "../errors.ts";
import {
  allowedMethodsFrom,
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  type LifecycleTrigger,
  triggerStates,
  validateLifecycle,
} from "./lifecycle.ts";
import { type ModelDefinition, modelRegistry } from "./model.ts";
import { ModelType } from "./model_type.ts";

function release(triggers: unknown[]): LifecycleDefinition {
  return LifecycleDefinitionSchema.parse({
    states: ["draft", "review", "approved", "shipped"],
    transitions: {
      submit: { from: ["draft"], to: "review" },
      approve: { from: ["review"], to: "approved" },
      ship: { from: ["approved"], to: "shipped" },
      remind: { from: ["review"] },
      note: { from: "*" },
    },
    triggers,
  });
}

function codes(lifecycle: LifecycleDefinition): string[] {
  return validateLifecycle(lifecycle).map((i) => i.code);
}

const WEEKLY = { on: { schedule: "0 9 * * 1" }, in: ["review"], run: "remind" };
const ON_APPROVED = { on: { transition: { to: "approved" } }, run: "ship" };
const ON_OTHER = {
  on: {
    transition: {
      type: "@acme/release",
      to: "shipped",
      target: "${{ self.globalArguments.release }}",
    },
  },
  in: ["approved"],
  run: "ship",
};

Deno.test("validateLifecycle: each trigger form, with and without in, has no issues", () => {
  assertEquals(codes(release([WEEKLY])), []);
  assertEquals(codes(release([{ ...WEEKLY, in: undefined }])), []);
  assertEquals(codes(release([ON_APPROVED])), []);
  assertEquals(codes(release([ON_OTHER])), []);
  assertEquals(codes(release([{ ...ON_OTHER, in: undefined }])), []);
});

Deno.test("validateLifecycle: each trigger check reports its own code", () => {
  const otherWith = (target?: string) => ({
    ...ON_OTHER,
    on: { transition: { ...ON_OTHER.on.transition, target } },
  });
  const cases: [unknown, string[]][] = [
    [{ ...WEEKLY, in: ["missing"] }, ["trigger_state_unknown"]],
    [
      { on: { transition: { to: "missing" } }, run: "ship" },
      ["trigger_state_unknown"],
    ],
    [{ ...WEEKLY, run: "missing" }, ["trigger_method_unknown"]],
    [{ ...WEEKLY, in: ["draft"] }, ["trigger_not_from_state"]],
    [
      { on: { transition: { to: "draft" } }, run: "approve" },
      ["trigger_not_from_state"],
    ],
    [
      { on: { transition: { to: "review" } }, run: "remind" },
      ["trigger_keeps_state"],
    ],
    [{ ...WEEKLY, on: { schedule: "not cron" } }, ["trigger_schedule_invalid"]],
    [otherWith(undefined), ["trigger_target_missing"]],
    [otherWith("self.globalArguments.release"), ["trigger_target_invalid"]],
    [otherWith("${{ self. }}"), ["trigger_target_invalid"]],
    [otherWith("${{ a }} ${{ b }}"), ["trigger_target_invalid"]],
    [
      {
        on: { transition: { to: "approved", target: "${{ self.name }}" } },
        run: "ship",
      },
      ["trigger_target_unexpected"],
    ],
    [{ ...ON_APPROVED, in: ["approved"] }, ["trigger_in_unexpected"]],
  ];
  for (const [trigger, expected] of cases) {
    assertEquals(codes(release([trigger])), expected, JSON.stringify(trigger));
  }
  assertEquals(codes(release([WEEKLY, WEEKLY])), ["duplicate_trigger"]);
});

Deno.test("validateLifecycle: triggers on reaching a state that lead back to it are a cycle", () => {
  const lifecycle = LifecycleDefinitionSchema.parse({
    states: ["a", "b", "c"],
    transitions: {
      forward: { from: ["a"], to: "b" },
      back: { from: ["b"], to: "a" },
      finish: { from: ["b"], to: "c" },
    },
    triggers: [
      { on: { transition: { to: "a" } }, run: "forward" },
      { on: { transition: { to: "b" } }, run: "back" },
    ],
  });
  const issues = validateLifecycle(lifecycle);
  assertEquals(issues.map((i) => i.code), ["trigger_cycle"]);
  assertStringIncludes(issues[0].message, '"a" → "b" → "a"');
});

Deno.test("validateLifecycle: a chain of triggers that ends is not a cycle", () => {
  const lifecycle = LifecycleDefinitionSchema.parse({
    states: ["a", "b", "c"],
    transitions: {
      forward: { from: ["a"], to: "b" },
      finish: { from: ["b"], to: "c" },
    },
    triggers: [
      { on: { transition: { to: "a" } }, run: "forward" },
      { on: { transition: { to: "b" } }, run: "finish" },
    ],
  });
  assertEquals(codes(lifecycle), []);
});

function retrying(limit: Record<string, unknown>): LifecycleDefinition {
  return LifecycleDefinitionSchema.parse({
    states: ["deploying", "failed", "waiting", "done"],
    final: ["done"],
    transitions: {
      fail: { from: ["deploying"], to: "failed" },
      retry: { from: ["failed"], to: "deploying", limit },
      succeed: { from: "*", to: "done" },
    },
    triggers: [{ on: { transition: { to: "failed" } }, run: "retry" }],
  });
}

Deno.test("validateLifecycle: a trigger whose used-up limit moves back into its own state keeps the state", () => {
  const issues = validateLifecycle(retrying({ times: 3, then: "failed" }));
  assertEquals(issues.map((i) => i.code), ["trigger_keeps_state"]);
  assertEquals(
    issues[0].message,
    'Trigger on reaching "failed" running "retry": once its limit is used up, "retry" moves to "failed", so every run would fire it again; give the limit another then.',
  );
  assertEquals(codes(retrying({ times: 3, then: "waiting" })), []);
});

Deno.test("validateLifecycle: a limit that resets in the trigger's state is never used up there, so its then is no loop", () => {
  assertEquals(
    codes(retrying({ times: 3, then: "failed", resetOn: ["failed"] })),
    [],
  );
  assertEquals(
    codes(retrying({ times: 3, then: "failed", resetOn: ["waiting"] })),
    ["trigger_keeps_state"],
  );
});

function limitedLoop(
  limit: Record<string, unknown> | undefined,
  options: { back?: Record<string, unknown>; triggers?: unknown[] } = {},
): LifecycleDefinition {
  return LifecycleDefinitionSchema.parse({
    states: ["a", "b", "c", "d"],
    transitions: {
      go: { from: ["a"], to: "b", ...(limit === undefined ? {} : { limit }) },
      back: { from: ["b"], to: "a", ...options.back },
      again: { from: ["c"], to: "a" },
      finish: { from: "*", to: "d" },
    },
    final: ["d"],
    triggers: options.triggers ?? [
      { on: { transition: { to: "a" } }, run: "go" },
      { on: { transition: { to: "b" } }, run: "back" },
    ],
  });
}

const GO_AND_AGAIN = [
  { on: { transition: { to: "a" } }, run: "go" },
  { on: { transition: { to: "c" } }, run: "again" },
];

Deno.test("validateLifecycle: a loop through a limit's then is a cycle", () => {
  const issues = validateLifecycle(
    limitedLoop({ times: 2, then: "c" }, { triggers: GO_AND_AGAIN }),
  );
  assertEquals(issues.map((i) => i.code), ["trigger_cycle"]);
  assertStringIncludes(issues[0].message, '"a" → "c" → "a"');
});

Deno.test("validateLifecycle: a then loop that resets its own limit each time round ends in to", () => {
  assertEquals(
    codes(limitedLoop({ times: 2, then: "c", resetOn: ["c"] }, {
      triggers: GO_AND_AGAIN,
    })),
    [],
  );
});

Deno.test("validateLifecycle: a loop that a limit ends is not a cycle, unless the loop resets the limit", () => {
  assertEquals(codes(limitedLoop({ times: 3, then: "d" })), []);
  assertEquals(codes(limitedLoop({ times: 3, then: "d", resetOn: ["c"] })), []);
  assertEquals(
    codes(limitedLoop({ times: 3, then: "d", resetOn: ["a"] })),
    ["trigger_cycle"],
  );
  assertEquals(
    codes(limitedLoop({ times: 3, then: "d" }, {
      back: { limit: { times: 5, then: "c", resetOn: ["c"] } },
    })),
    [],
  );
});

Deno.test("validateLifecycle: a loop that needs both a limit's to and its then is a cycle, naming each state once", () => {
  const issues = validateLifecycle(
    limitedLoop({ times: 2, then: "c", resetOn: ["c"] }, {
      triggers: [
        ...GO_AND_AGAIN,
        { on: { transition: { to: "b" } }, run: "back" },
      ],
    }),
  );
  assertEquals(issues.map((i) => i.code), ["trigger_cycle"]);
  assertStringIncludes(issues[0].message, 'a cycle through "a", "b", "c"');
});

Deno.test("validateLifecycle: a loop through then is found however large times is, and a large times alone is not a loop", () => {
  const times = Number.MAX_SAFE_INTEGER;
  assertEquals(
    codes(limitedLoop({ times, then: "c" }, { triggers: GO_AND_AGAIN })),
    ["trigger_cycle"],
  );
  assertEquals(codes(limitedLoop({ times, then: "d" })), []);
});

Deno.test("validateLifecycle: every trigger issue is returned at once", () => {
  assertEquals(
    codes(
      release([{ on: { schedule: "x" }, in: ["missing"], run: "missing" }]),
    ),
    [
      "trigger_method_unknown",
      "trigger_schedule_invalid",
      "trigger_state_unknown",
    ],
  );
});

Deno.test("LifecycleDefinitionSchema: an on naming both a schedule and a transition is refused", () => {
  assertThrows(() =>
    release([{
      on: { schedule: "0 9 * * 1", transition: { to: "approved" } },
      run: "ship",
    }])
  );
});

Deno.test("triggerStates: an omitted in is exactly where the gate allows run, never a final state", () => {
  const lifecycle = release([]);
  for (const run of ["note", "remind", "approve"]) {
    const trigger: LifecycleTrigger = { on: { schedule: "0 9 * * 1" }, run };
    const gateAllows = lifecycle.states.filter((state) =>
      allowedMethodsFrom(lifecycle, state).some((m) => m.method === run)
    );
    assertEquals(triggerStates(lifecycle, trigger), gateAllows, run);
  }
  assertEquals(
    triggerStates(lifecycle, { on: { schedule: "0 9 * * 1" }, run: "note" })
      .includes("shipped"),
    false,
  );
  assertEquals(
    triggerStates(lifecycle, ON_APPROVED as LifecycleTrigger),
    ["approved"],
  );
  assertEquals(
    triggerStates(lifecycle, ON_OTHER as LifecycleTrigger),
    ["approved"],
  );
});

function typeName(): string {
  return `@test/lifecycle-triggers-${crypto.randomUUID().slice(0, 8)}`;
}

function model(type: string, lifecycle: LifecycleDefinition): ModelDefinition {
  return {
    type: ModelType.create(type),
    version: "2026.12.14.1",
    methods: Object.fromEntries(
      Object.keys(lifecycle.transitions).map((name) => [name, {
        description: name,
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      }]),
    ),
    lifecycle,
  };
}

Deno.test("register: a type declaring triggers registers with no environment flag set", () => {
  const type = typeName();
  try {
    modelRegistry.register(model(type, release([WEEKLY])));
    assertEquals(modelRegistry.get(type)?.lifecycle?.triggers?.length, 1);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

const SELF = "@acme/release";

function selfTrigger(to: string, run: string) {
  return {
    on: {
      transition: {
        type: SELF,
        to,
        target: "${{ self.globalArguments.next }}",
      },
    },
    run,
  };
}

Deno.test("validateLifecycle: a trigger on a type the lifecycle applies to is checked for the loops a same-type trigger is", () => {
  const options = { ownTypes: [SELF] };
  const keeps = release([selfTrigger("approved", "approve")]);
  assertEquals(
    validateLifecycle(keeps, options).map((i) => i.code),
    ["trigger_keeps_state"],
  );
  // without ownTypes it is another type's trigger, so the loop is not visible
  assertEquals(codes(keeps), []);
  assertEquals(
    validateLifecycle(release([selfTrigger("approved", "ship")]), options),
    [],
  );
  assertEquals(
    validateLifecycle(release([selfTrigger("missing", "ship")]), options)
      .map((i) => i.code),
    ["trigger_state_unknown"],
  );
  const cycle = LifecycleDefinitionSchema.parse({
    states: ["a", "b", "c"],
    transitions: {
      forward: { from: ["a"], to: "b" },
      back: { from: ["b"], to: "a" },
      finish: { from: ["b"], to: "c" },
    },
    triggers: [selfTrigger("a", "forward"), selfTrigger("b", "back")],
  });
  assertEquals(
    validateLifecycle(cycle, options).map((i) => i.code),
    ["trigger_cycle"],
  );
});

Deno.test("validateLifecycle: a limit does not end a loop through a trigger naming its own type, whose targets count on their own", () => {
  const loop = limitedLoop({ times: 3, then: "d" }, {
    triggers: [selfTrigger("a", "go"), selfTrigger("b", "back")],
  });
  assertEquals(
    validateLifecycle(loop, { ownTypes: [SELF] }).map((i) => i.code),
    ["trigger_cycle"],
  );
});

Deno.test("validateLifecycle: a trigger naming its own type may target the behavior that fired it, so a loop through then counts there too", () => {
  const own = (lifecycle: LifecycleDefinition) =>
    validateLifecycle(lifecycle, { ownTypes: [SELF] }).map((i) => i.code);
  const keeps = (resetOn?: string[]) =>
    limitedLoop({ times: 3, then: "a", resetOn }, {
      triggers: [selfTrigger("a", "go")],
    });
  assertEquals(own(keeps()), ["trigger_keeps_state"]);
  assertEquals(own(keeps(["a"])), []);
  const mixed = (resetOn?: string[]) =>
    limitedLoop({ times: 2, then: "c", resetOn }, {
      triggers: [
        { on: { transition: { to: "a" } }, run: "go" },
        selfTrigger("c", "again"),
      ],
    });
  assertEquals(own(mixed()), ["trigger_cycle"]);
  assertEquals(own(mixed(["c"])), []);
  // its targets wait in b, so none is the behavior that reached a
  const elsewhere = limitedLoop({ times: 3, then: "d" }, {
    back: { limit: { times: 3, then: "a" }, to: "c" },
    triggers: [selfTrigger("a", "back")],
  });
  assertEquals(own(elsewhere), []);
});

Deno.test("validateLifecycle: a loop with one step through a trigger naming its own type is a cycle, whatever limits the other steps", () => {
  for (const resetOn of [undefined, ["b"]]) {
    const loop = LifecycleDefinitionSchema.parse({
      states: ["a", "b", "c", "d"],
      final: ["d"],
      transitions: {
        next: { from: "*", to: "b" },
        go: { from: ["b"], to: "a", limit: { times: 2, then: "c", resetOn } },
        finish: { from: "*", to: "d" },
      },
      triggers: [
        selfTrigger("a", "next"),
        { on: { transition: { to: "b" } }, run: "go" },
      ],
    });
    assertEquals(
      validateLifecycle(loop, { ownTypes: [SELF] }).map((i) => i.code),
      ["trigger_cycle"],
    );
  }
});

Deno.test("validateLifecycle: a limited loop too long to follow does not hide another loop", () => {
  const withOther = (q: Record<string, unknown>) =>
    LifecycleDefinitionSchema.parse({
      states: ["a0", "a1", "a2", "p", "q", "z"],
      final: ["z"],
      transitions: {
        enter: { from: ["a0"], to: "a1" },
        go: {
          from: ["a1"],
          to: "a2",
          limit: { times: 1_000_000, then: "z", resetOn: ["a0"] },
        },
        back: { from: ["a2"], to: "a1" },
        toQ: { from: ["p"], to: "q", ...q },
        toP: { from: ["q"], to: "p" },
        finish: { from: "*", to: "z" },
      },
      triggers: [["a0", "enter"], ["a1", "go"], ["a2", "back"], ["p", "toQ"], [
        "q",
        "toP",
      ]].map(([to, run]) => ({ on: { transition: { to } }, run })),
    });
  assertEquals(codes(withOther({})), ["trigger_cycle"]);
  assertEquals(
    codes(withOther({ limit: { times: 2, then: "z", resetOn: ["p"] } })),
    ["trigger_cycle"],
  );
  assertEquals(codes(withOther({ limit: { times: 2, then: "z" } })), []);
});

Deno.test("validateLifecycle: triggers that differ only in the order of in or of their keys are duplicates", () => {
  const scheduled = {
    on: { schedule: "0 9 * * 1" },
    in: ["review", "approved"],
    run: "note",
  };
  assertEquals(
    codes(release([scheduled, { ...scheduled, in: ["approved", "review"] }])),
    ["duplicate_trigger"],
  );
  const lifecycle = release([]);
  const a: LifecycleTrigger = {
    on: {
      transition: {
        to: "shipped",
        type: "@acme/release",
        target: "${{ self.name }}",
      },
    },
    run: "ship",
  };
  const b: LifecycleTrigger = {
    on: {
      transition: {
        target: "${{ self.name }}",
        type: "@acme/release",
        to: "shipped",
      },
    },
    run: "ship",
  };
  assertEquals(
    validateLifecycle({ ...lifecycle, triggers: [a, b] }).map((i) => i.code),
    ["duplicate_trigger"],
  );
});

Deno.test("register: an own lifecycle's trigger on its own type is refused when it loops", () => {
  const type = typeName();
  try {
    const error = assertThrows(
      () =>
        modelRegistry.register(model(
          type,
          release([{
            on: {
              transition: {
                type,
                to: "approved",
                target: "${{ self.name }}",
              },
            },
            run: "approve",
          }]),
        )),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, "would fire it again");
  } finally {
    modelRegistry.invalidateType(type);
  }
});

const SIGNAL = { workflow: "deploy", key: "ready" };

const APPROVED = { transition: { to: "approved" } };
const ON_APPROVED_SIGNAL = { on: APPROVED, signal: SIGNAL };

Deno.test("LifecycleDefinitionSchema: a trigger takes exactly one of run and signal", () => {
  assertEquals(release([ON_APPROVED_SIGNAL]).triggers, [ON_APPROVED_SIGNAL]);
  const message = (trigger: unknown) =>
    assertThrows(() => release([trigger]), z.ZodError).issues
      .map((issue) => issue.message).join();
  assertStringIncludes(message({ on: APPROVED }), "trigger_action_missing");
  assertStringIncludes(
    message({ ...ON_APPROVED_SIGNAL, run: "ship" }),
    "trigger_action_both",
  );
});

Deno.test("LifecycleDefinitionSchema: a misspelt field in a signal is refused", () => {
  assertThrows(() =>
    release([{ on: APPROVED, signal: { ...SIGNAL, scop: "x" } }])
  );
});

Deno.test("validateLifecycle: a signal trigger on its own transition or a schedule has no issues", () => {
  const full = {
    ...SIGNAL,
    scope: '${{ self["name"] }}',
    payload: {
      text: "plain",
      count: 2,
      none: null,
      owner: "${{ self.globalArguments.owner }}",
      deep: { list: ["${{ lifecycle.counts.retry }}", true] },
    },
  };
  for (
    const trigger of [
      ON_APPROVED_SIGNAL,
      { on: APPROVED, signal: full },
      { on: WEEKLY.on, signal: full },
      { on: WEEKLY.on, in: ["draft"], signal: full },
      // no method runs, so nothing must leave the state or run from it
      { on: { transition: { to: "shipped" } }, signal: SIGNAL },
    ]
  ) {
    assertEquals(codes(release([trigger])), [], JSON.stringify(trigger));
  }
});

Deno.test("validateLifecycle: each signal trigger check reports its own code", () => {
  const signal = (fields: Record<string, unknown>) => ({
    on: APPROVED,
    signal: { ...SIGNAL, ...fields },
  });
  const nested = (levels: number): unknown =>
    levels === 0 ? {} : { a: nested(levels - 1) };
  const cases: [unknown, string][] = [
    [
      { on: ON_OTHER.on, signal: SIGNAL },
      "trigger_signal_cross_type",
    ],
    [signal({ key: "" }), "trigger_signal_key_invalid"],
    [signal({ key: "Ready" }), "trigger_signal_key_invalid"],
    [signal({ key: "nul" }), "trigger_signal_key_invalid"],
    [signal({ key: "${{ self.name }}" }), "trigger_signal_key_invalid"],
    ...[
      "",
      "literal",
      "change ${{ self.name }}",
      "${{ self. }}",
      "${{ self.data.x }}",
      '${{ self.data["x"].attributes.y }}',
      "${{ self.data[self.name] }}",
      "${{ env.HOME }}",
      "${{ args.x }}",
    ].map((scope): [unknown, string] => [
      signal({ scope }),
      "trigger_signal_scope_invalid",
    ]),
    ...[
      { v: "change ${{ self.name }}" },
      { v: "${{ self. }}" },
      { v: { list: ["${{ self.data.x }}"] } },
      { v: "${{ vault.get('a', 'b') }}" },
      { "${{ self.name }}": 1 },
      { constructor: 1 },
      { v: [{ prototype: 1 }] },
      { v: Number.NaN },
      { v: () => 1 },
      { v: new Date(0) },
      nested(16),
    ].map((payload): [unknown, string] => [
      signal({ payload }),
      "trigger_signal_payload_invalid",
    ]),
    [
      { on: { transition: { to: "missing" } }, signal: SIGNAL },
      "trigger_state_unknown",
    ],
    [{ ...ON_APPROVED_SIGNAL, in: ["approved"] }, "trigger_in_unexpected"],
    [
      { on: WEEKLY.on, in: ["missing"], signal: SIGNAL },
      "trigger_state_unknown",
    ],
    [
      { on: { schedule: "not cron" }, signal: SIGNAL },
      "trigger_schedule_invalid",
    ],
  ];
  for (const [trigger, expected] of cases) {
    assertEquals(
      codes(release([trigger])),
      [expected],
      JSON.stringify(trigger),
    );
  }
  assertEquals(codes(release([signal({ payload: nested(15) })])), []);
  assertEquals(codes(release([ON_APPROVED_SIGNAL, ON_APPROVED_SIGNAL])), [
    "duplicate_trigger",
  ]);
});

Deno.test("validateLifecycle: a payload that holds itself is refused rather than walked for ever", () => {
  const payload: Record<string, unknown> = {};
  payload.self = payload;
  assertEquals(
    codes({
      ...release([]),
      triggers: [{ on: APPROVED, signal: { ...SIGNAL, payload } }],
    }),
    ["trigger_signal_payload_invalid"],
  );
});

Deno.test("register: a type declaring a signal trigger registers, and one with an invalid signal is refused", () => {
  const model = (key: string) => {
    const type = ModelType.create(
      `@test/signals-${crypto.randomUUID().slice(0, 8)}`,
    );
    return {
      type,
      version: "2026.12.21.1",
      methods: {},
      lifecycle: release([{ on: APPROVED, signal: { ...SIGNAL, key } }]),
    } as ModelDefinition;
  };
  const valid = model("ready");
  try {
    modelRegistry.register(valid);
    assertEquals(
      modelRegistry.get(valid.type)?.lifecycle?.triggers?.length,
      1,
    );
  } finally {
    modelRegistry.invalidateType(valid.type);
  }
  assertThrows(() => modelRegistry.register(model("Not A Key")), UserError);
});

Deno.test("triggerStates: a scheduled signal fires from its in, or every state that is not final", () => {
  const lifecycle = release([]);
  const on = { schedule: "0 9 * * 1" };
  assertEquals(
    triggerStates(lifecycle, { on, signal: SIGNAL }),
    lifecycle.states.filter((s) => !lifecycle.final.includes(s)),
  );
  assertEquals(
    triggerStates(lifecycle, { on, in: ["review"], signal: SIGNAL }),
    ["review"],
  );
});
