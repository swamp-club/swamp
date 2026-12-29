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

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { z } from "zod";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { UserError } from "../errors.ts";
import {
  type AdoptContext,
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
} from "./lifecycle.ts";
import { type ModelDefinition, modelRegistry } from "./model.ts";
import { ModelType } from "./model_type.ts";

function validLifecycle(): LifecycleDefinition {
  return {
    states: ["draft", "done"],
    initial: "draft",
    final: ["done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
  };
}

function typeName(): string {
  return `@test/lifecycle-${crypto.randomUUID().slice(0, 8)}`;
}

function model(type: string, lifecycle?: LifecycleDefinition): ModelDefinition {
  return {
    type: ModelType.create(type),
    version: "2026.12.12.1",
    methods: {
      finish: {
        description: "Finish",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
    ...(lifecycle ? { lifecycle } : {}),
  };
}

function registerIn(
  env: Record<string, string | undefined>,
  def: ModelDefinition,
): void {
  withMockedEnv(env, () => modelRegistry.register(def));
}

Deno.test("register: a lifecycle built in code with an unknown key registers with the key dropped", () => {
  const type = typeName();
  try {
    const lifecycle = {
      ...validLifecycle(),
      transitions: {
        finish: { from: ["draft"], to: "done", retries: { times: 3 } },
      },
    } as LifecycleDefinition;
    registerIn({}, model(type, lifecycle));
    assertEquals(modelRegistry.get(type)?.lifecycle, validLifecycle());
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: a valid lifecycle registers", () => {
  const type = typeName();
  try {
    registerIn({}, model(type, validLifecycle()));
    assertEquals(modelRegistry.get(type)?.lifecycle, validLifecycle());
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: an invalid lifecycle is refused listing every issue", () => {
  const type = typeName();
  try {
    const error = assertThrows(
      () =>
        registerIn(
          {},
          model(type, {
            states: ["a", "a"],
            initial: "z",
            final: [],
            transitions: { go: { from: ["q"], to: "r" } },
          }),
        ),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    for (
      const text of [
        'State "a" is listed more than once',
        'Initial state "z" is not in states',
        'from state "q"',
        'moves to "r"',
        'State "a" is not final',
      ]
    ) {
      assertStringIncludes(error.message, text);
    }
    assertEquals(modelRegistry.has(type), false);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: a trigger loop through a limit's then is refused with the way to fix it", () => {
  const type = typeName();
  try {
    const error = assertThrows(
      () =>
        registerIn(
          {},
          model(type, {
            states: ["draft", "failed", "done"],
            initial: "draft",
            final: ["done"],
            transitions: {
              finish: {
                from: ["failed"],
                to: "done",
                limit: { times: 3, then: "failed" },
              },
              fail: { from: ["draft"], to: "failed" },
            },
            triggers: [{
              on: { transition: { to: "failed" } },
              run: "finish",
            }],
          }),
        ),
      UserError,
    );
    assertEquals(error.code, "lifecycle_invalid");
    assertStringIncludes(error.message, "once its limit is used up");
    assertStringIncludes(error.message, "give the limit another then");
    assertEquals(modelRegistry.has(type), false);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: a type without a lifecycle registers as before", () => {
  for (const env of [{}]) {
    const type = typeName();
    try {
      registerIn(env, model(type));
      assert(modelRegistry.get(type) !== undefined);
      assertEquals(modelRegistry.get(type)?.lifecycle, undefined);
    } finally {
      modelRegistry.invalidateType(type);
    }
  }
});

Deno.test("promoteFromLazy: a refused lifecycle keeps the lazy entry and repeats the reason", () => {
  const type = typeName();
  try {
    modelRegistry.registerLazy({
      type: ModelType.create(type),
      bundlePath: "/bundles/lifecycle.js",
      sourcePath: "/ext/lifecycle.ts",
      version: "2026.12.12.1",
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const invalid = { ...validLifecycle(), initial: "missing" };
      const error = assertThrows(
        () => modelRegistry.promoteFromLazy(model(type, invalid)),
        UserError,
      );
      assertStringIncludes(error.message, "invalid lifecycle");
      assertEquals(modelRegistry.has(type), true);
      assertEquals(modelRegistry.get(type), undefined);
    }

    modelRegistry.promoteFromLazy(model(type, validLifecycle()));
    assertEquals(modelRegistry.get(type)?.lifecycle, validLifecycle());
  } finally {
    modelRegistry.invalidateType(type);
  }
});

const ADOPT_CONTEXT: AdoptContext = {
  behavior: { id: "id-1", name: "one" },
  readResource: () => Promise.resolve(null),
};

Deno.test("register: an in-process lifecycle with a malformed trigger is refused as lifecycle_invalid", () => {
  const type = typeName();
  const lifecycle = {
    ...validLifecycle(),
    triggers: [{ run: "finish" }],
  } as unknown as LifecycleDefinition;
  try {
    const error = assertThrows(
      () => registerIn({}, model(type, lifecycle)),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, "triggers.0.on");
    assertEquals(modelRegistry.get(type), undefined);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: an in-process lifecycle with a malformed timer is refused as lifecycle_invalid", () => {
  const type = typeName();
  const lifecycle = {
    ...validLifecycle(),
    timers: [{ in: "draft", run: "finish" }],
  } as unknown as LifecycleDefinition;
  try {
    const error = assertThrows(
      () => registerIn({}, model(type, lifecycle)),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_invalid");
    assertStringIncludes(error.message, "timers.0.after");
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: an in-process lifecycle without initial or final gets the defaults", () => {
  const type = typeName();
  const lifecycle = {
    states: ["draft", "done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
  } as unknown as LifecycleDefinition;
  try {
    registerIn({}, model(type, lifecycle));
    const stored = modelRegistry.get(type)?.lifecycle;
    assertEquals(stored?.initial, "draft");
    assertEquals(stored?.final, ["done"]);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("register: adopt survives the parse, in-process and when the loader already parsed it", async () => {
  for (const reparsed of [false, true]) {
    const type = typeName();
    const declared: LifecycleDefinition = {
      ...validLifecycle(),
      adopt: (context) => context.behavior.name === "one" ? "done" : undefined,
    };
    const lifecycle = reparsed
      ? LifecycleDefinitionSchema.parse(declared)
      : declared;
    try {
      registerIn({}, model(type, lifecycle));
      const adopt = modelRegistry.get(type)?.lifecycle?.adopt;
      assert(typeof adopt === "function", `reparsed=${reparsed}`);
      assertEquals(await adopt(ADOPT_CONTEXT), "done");
      assertEquals(
        await adopt({ ...ADOPT_CONTEXT, behavior: { id: "2", name: "two" } }),
        undefined,
      );
    } finally {
      modelRegistry.invalidateType(type);
    }
  }
});

Deno.test("register: a definition without a lifecycle is stored as the same object", () => {
  const type = typeName();
  const def = model(type);
  try {
    registerIn({}, def);
    assert(modelRegistry.get(type) === def);
  } finally {
    modelRegistry.invalidateType(type);
  }
});
