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

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import { UserError } from "../errors.ts";
import type { AdoptContext, LifecycleDefinition } from "./lifecycle.ts";
import { LifecycleDefinitionSchema } from "./lifecycle.ts";
import { adoptRefusal, adoptState } from "./lifecycle_adopt.ts";
import { ModelType } from "./model_type.ts";

const BASE: LifecycleDefinition = {
  states: ["draft", "active", "done"],
  initial: "draft",
  final: ["done"],
  transitions: {
    create: { from: ["draft"], to: "active" },
    finish: { from: ["active"], to: "done" },
  },
};

// adopt functions here never read, so the repository is never reached
const SUBJECT = {
  repo: {} as unknown as UnifiedDataRepository,
  type: ModelType.create("@test/adopt"),
  behavior: { id: "b-1", name: "legacy" },
};

function withAdopt(adopt: LifecycleDefinition["adopt"]): LifecycleDefinition {
  return { ...BASE, adopt };
}

Deno.test("adoptState: a lifecycle without adopt gives none", async () => {
  assertEquals(await adoptState(BASE, SUBJECT), { kind: "none" });
});

Deno.test("adoptState: undefined from adopt means initial (none)", async () => {
  assertEquals(await adoptState(withAdopt(() => undefined), SUBJECT), {
    kind: "none",
  });
});

Deno.test("adoptState: a declared state, sync or async, is adopted", async () => {
  assertEquals(await adoptState(withAdopt(() => "active"), SUBJECT), {
    kind: "adopted",
    state: "active",
  });
  assertEquals(
    await adoptState(withAdopt(() => Promise.resolve("done")), SUBJECT),
    { kind: "adopted", state: "done" },
  );
});

Deno.test("adoptState: an undeclared state is invalid and names the states", async () => {
  const result = await adoptState(withAdopt(() => "shipped"), SUBJECT);
  assertEquals(result.kind, "invalid");
  if (result.kind === "invalid") {
    assertStringIncludes(result.reason, '"shipped"');
    assertStringIncludes(result.reason, "draft, active, done");
  }
});

Deno.test("adoptState: a non-string result is invalid", async () => {
  const adopt = (() => 42) as unknown as LifecycleDefinition["adopt"];
  assertEquals((await adoptState(withAdopt(adopt), SUBJECT)).kind, "invalid");
});

Deno.test("adoptState: an adopt that throws is invalid, never initial", async () => {
  const result = await adoptState(
    withAdopt(() => {
      throw new Error("state resource is corrupt");
    }),
    SUBJECT,
  );
  assertEquals(result, {
    kind: "invalid",
    reason: "adopt threw: state resource is corrupt",
  });
});

Deno.test("adoptState: the context is read only; a write attempt fails closed", async () => {
  let seen: AdoptContext | undefined;
  const result = await adoptState(
    withAdopt((context) => {
      seen = context;
      const writable = context as unknown as Record<string, unknown>;
      writable.writeResource = () => Promise.resolve();
      return "active";
    }),
    SUBJECT,
  );
  assertEquals(result.kind, "invalid");
  assertEquals(Object.isFrozen(seen), true);
  assertEquals(Object.isFrozen(seen?.behavior), true);
  assertEquals(Object.keys(seen ?? {}).sort(), ["behavior", "readResource"]);
  assertEquals(seen?.behavior, { id: "b-1", name: "legacy" });
});

Deno.test("adoptRefusal: lifecycle_invalid names the behavior, the method, the reason and the repair", () => {
  const error = adoptRefusal(
    { behavior: "legacy", method: "create" },
    "adopt threw: boom",
  );
  assertEquals(error instanceof UserError, true);
  assertEquals(error.code, "lifecycle_invalid");
  assertStringIncludes(error.message, '"legacy"');
  assertStringIncludes(error.message, 'Method "create"');
  assertStringIncludes(error.message, "adopt threw: boom");
  assertStringIncludes(error.message, "swamp behavior lifecycle set legacy");
});

Deno.test("LifecycleDefinitionSchema: keeps adopt, so the extension loader registers it", () => {
  const adopt = () => "active";
  const parsed = LifecycleDefinitionSchema.parse({ ...BASE, adopt });
  assertEquals(parsed.adopt, adopt);
});

Deno.test("LifecycleDefinitionSchema: refuses an adopt that is not a function", () => {
  assertEquals(
    LifecycleDefinitionSchema.safeParse({ ...BASE, adopt: "active" }).success,
    false,
  );
});

Deno.test("adoptRefusal: says adopt once, and a reason ending in a period gets no second one", () => {
  const error = adoptRefusal(
    { behavior: "legacy", method: "create" },
    "adopt threw: the state resource is corrupt.",
  );
  assertStringIncludes(
    error.message,
    "its state cannot be adopted: adopt threw:",
  );
  assertEquals(error.message.includes("adopt cannot give"), false);
  assertEquals(error.message.includes(".."), false);
  assertStringIncludes(error.message, "the state resource is corrupt. Method");
});
