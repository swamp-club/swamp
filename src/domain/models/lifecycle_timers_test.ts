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
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  type LifecycleTimer,
  validateLifecycle,
} from "./lifecycle.ts";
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
  return validateLifecycle(lifecycle).map((i) => i.code);
}

const ESCALATE = { in: "review", after: "72h", run: "escalate" };

Deno.test("validateLifecycle: a valid timer, with or without maxLate, has no issues", () => {
  assertEquals(codes(review([ESCALATE])), []);
  assertEquals(codes(review([{ ...ESCALATE, maxLate: "1d" }])), []);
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

Deno.test("validateLifecycle: a timer whose used-up limit moves back into its own state keeps the state, unless the limit resets there", () => {
  const escalating = (limit: Record<string, unknown>) =>
    LifecycleDefinitionSchema.parse({
      states: ["review", "escalated", "approved"],
      transitions: {
        escalate: { from: ["review"], to: "escalated", limit },
        approve: { from: "*", to: "approved" },
      },
      final: ["approved"],
      timers: [ESCALATE],
    });
  const issues = validateLifecycle(escalating({ times: 2, then: "review" }));
  assertEquals(issues.map((i) => i.code), ["timer_keeps_state"]);
  assertStringIncludes(issues[0].message, "once its limit is used up");
  assertEquals(
    codes(escalating({ times: 2, then: "review", resetOn: ["review"] })),
    [],
  );
  assertEquals(codes(escalating({ times: 2, then: "approved" })), []);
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

Deno.test("register: a type declaring timers registers with no environment flag set", () => {
  const type = typeName();
  try {
    modelRegistry.register(model(type, review([ESCALATE])));
    assertEquals(modelRegistry.get(type)?.lifecycle?.timers, [ESCALATE]);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: an invalid timer is refused listing its issue", () => {
  const type = typeName();
  try {
    const error = assertThrows(
      () =>
        modelRegistry.register(
          model(type, review([{ ...ESCALATE, after: "5s" }])),
        ),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, 'after "5s"');
  } finally {
    modelRegistry.invalidateType(type);
  }
});
