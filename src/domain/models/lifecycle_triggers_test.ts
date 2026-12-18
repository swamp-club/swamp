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

Deno.test("LifecycleDefinitionSchema: no definition can declare a signal trigger; beside run it is dropped, alone it is refused", () => {
  const on = { transition: { to: "approved" } };
  assertThrows(() => release([{ on, signal: SIGNAL }]));
  assertEquals(release([{ on, run: "ship", signal: SIGNAL }]).triggers, [
    { on, run: "ship" },
  ]);
});

Deno.test("validateLifecycle: a signal trigger built in code is refused", () => {
  const trigger: LifecycleTrigger = {
    on: { transition: { to: "approved" } },
    signal: SIGNAL,
  };
  assertEquals(codes({ ...release([]), triggers: [trigger] }), [
    "trigger_method_unknown",
  ]);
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
