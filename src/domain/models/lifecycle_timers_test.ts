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
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { UserError } from "../errors.ts";
import {
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  type LifecycleTimer,
  validateLifecycle,
} from "./lifecycle.ts";
import {
  isLifecycleTimersEnabled,
  LIFECYCLE_TIMERS_GATE_VARIABLE,
} from "./lifecycle_timers_gate.ts";
import { type ModelDefinition, modelRegistry } from "./model.ts";
import { ModelType } from "./model_type.ts";

function review(timers: LifecycleTimer[]): LifecycleDefinition {
  return LifecycleDefinitionSchema.parse({
    states: ["draft", "review", "escalated", "approved"],
    transitions: {
      submit: { from: ["draft"], to: "review" },
      escalate: { from: ["review"], to: "escalated" },
      approve: { from: ["review", "escalated"], to: "approved" },
      note: { from: "*" },
      restart: { from: ["approved"], to: "draft" },
    },
    timers,
  });
}

function codes(lifecycle: LifecycleDefinition): string[] {
  return validateLifecycle(lifecycle, { timersEnabled: true }).map((i) =>
    i.code
  );
}

const ESCALATE = { in: "review", after: "72h", run: "escalate" };

Deno.test("isLifecycleTimersEnabled: only 1 turns timers on", () => {
  for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
    assertEquals(isLifecycleTimersEnabled(() => value), false, String(value));
  }
  assertEquals(isLifecycleTimersEnabled(() => "1"), true);
});

Deno.test("validateLifecycle: a valid timer, with or without maxLate, has no issues", () => {
  assertEquals(codes(review([ESCALATE])), []);
  assertEquals(codes(review([{ ...ESCALATE, maxLate: "1d" }])), []);
});

Deno.test("validateLifecycle: with the flag off, declared timers are refused naming the flag", () => {
  const issues = validateLifecycle(review([ESCALATE]));
  assertEquals(issues.map((i) => i.code), ["timers_require_flag"]);
  assertStringIncludes(issues[0].message, LIFECYCLE_TIMERS_GATE_VARIABLE);
});

Deno.test("validateLifecycle: each timer check reports its own code", () => {
  const cases: [LifecycleTimer, string[]][] = [
    [{ ...ESCALATE, in: "missing" }, ["timer_state_unknown"]],
    [{ ...ESCALATE, run: "missing" }, ["timer_method_unknown"]],
    [{ ...ESCALATE, in: "draft" }, ["timer_not_from_state"]],
    [{ in: "review", after: "1h", run: "note" }, ["timer_keeps_state"]],
    [{ ...ESCALATE, after: "soon" }, ["timer_after_invalid"]],
    [{ ...ESCALATE, after: "0m" }, ["timer_after_invalid"]],
    [{ ...ESCALATE, maxLate: "never" }, ["timer_max_late_invalid"]],
  ];
  for (const [timer, expected] of cases) {
    assertEquals(codes(review([timer])), expected, JSON.stringify(timer));
  }
  assertEquals(codes(review([ESCALATE, ESCALATE])), ["duplicate_timer"]);
});

Deno.test("validateLifecycle: star runs a timer from every non-final state, and never from a derived final one", () => {
  const lifecycle = LifecycleDefinitionSchema.parse({
    states: ["open", "closed"],
    transitions: { close: { from: "*", to: "closed" } },
    timers: [{ in: "open", after: "1h", run: "close" }],
  });
  assertEquals(codes(lifecycle), []);
  const fromFinal = LifecycleDefinitionSchema.parse({
    states: ["open", "closed"],
    transitions: {
      close: { from: "*", to: "closed" },
      reopen: { from: "*", to: "open" },
    },
    final: ["closed"],
    timers: [{ in: "closed", after: "1h", run: "reopen" }],
  });
  assertEquals(codes(fromFinal), ["timer_not_from_state"]);
});

Deno.test("validateLifecycle: every timer issue is returned at once", () => {
  assertEquals(
    codes(review([{ in: "missing", after: "x", run: "missing" }])),
    ["timer_state_unknown", "timer_method_unknown", "timer_after_invalid"],
  );
});

function typeName(): string {
  return `@test/lifecycle-timers-${crypto.randomUUID().slice(0, 8)}`;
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

Deno.test("register: a type declaring timers is refused naming the flag unless the flag is 1, and registers with it", () => {
  for (const value of [undefined, "", "0", "true"]) {
    const type = typeName();
    try {
      const error = assertThrows(
        () =>
          withMockedEnv(
            { [LIFECYCLE_TIMERS_GATE_VARIABLE]: value },
            () => modelRegistry.register(model(type, review([ESCALATE]))),
          ),
        UserError,
      );
      assertEquals((error as UserError).code, "lifecycle_invalid");
      assertStringIncludes(error.message, LIFECYCLE_TIMERS_GATE_VARIABLE);
      assertEquals(modelRegistry.has(type), false, String(value));
    } finally {
      modelRegistry.invalidateType(type);
    }
  }
  const type = typeName();
  try {
    withMockedEnv(
      { [LIFECYCLE_TIMERS_GATE_VARIABLE]: "1" },
      () => modelRegistry.register(model(type, review([ESCALATE]))),
    );
    assertEquals(modelRegistry.get(type)?.lifecycle?.timers, [ESCALATE]);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: with the flag on, an invalid timer is refused listing its issue", () => {
  const type = typeName();
  try {
    const error = assertThrows(
      () =>
        withMockedEnv(
          { [LIFECYCLE_TIMERS_GATE_VARIABLE]: "1" },
          () =>
            modelRegistry.register(
              model(type, review([{ ...ESCALATE, after: "5s" }])),
            ),
        ),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, 'after "5s"');
  } finally {
    modelRegistry.invalidateType(type);
  }
});
