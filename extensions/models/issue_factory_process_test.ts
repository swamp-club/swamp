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
import { z } from "zod";
import { assertProcessConformance } from "./_lib/factory_kit/testing/process_conformance.ts";
import { Phase, TRANSITIONS } from "./_lib/schemas.ts";
import { methods } from "./issue_factory_methods.ts";
import { extension, steps } from "./issue_factory_process.ts";
import { model } from "./issue_lifecycle.ts";

const { lifecycle } = extension;

Deno.test("issue factory: it has today's phases, in today's order", () => {
  assertEquals(lifecycle.states, Phase.options);
});

Deno.test("issue factory: every method runs from the phases it runs from today", () => {
  const today = Object.fromEntries(
    Object.entries(TRANSITIONS).map(([method, from]) => [
      method,
      // `open` begins a new item, so `start` is for the later phases.
      method === "start" ? from.filter((phase) => phase !== "created") : from,
    ]),
  );
  assertEquals(
    Object.fromEntries(
      Object.entries(steps).map(([method, { from }]) => [method, from]),
    ),
    today,
  );
  assertEquals(lifecycle.transitions.open, {
    from: ["created"],
    to: "triaging",
  });
});

Deno.test("issue factory: it has every method of today's but the one that only reads", () => {
  assertEquals(
    Object.keys(methods).toSorted(),
    Object.keys(model.methods).filter((name) => name !== "review").toSorted(),
  );
  assertEquals(Object.keys(methods).toSorted(), Object.keys(steps).toSorted());
});

/** The shape alone: the wording of a description may differ. */
function shapeOf(schema: z.ZodType): unknown {
  return JSON.parse(
    JSON.stringify(z.toJSONSchema(schema, { io: "input" })),
    (key, value) => {
      if (key === "description" && typeof value === "string") return undefined;
      return key === "required" ? value.toSorted() : value;
    },
  );
}

for (const [name, { arguments: given }] of Object.entries(methods)) {
  Deno.test(`issue factory: ${name} takes the arguments it takes today`, () => {
    const today = model.methods[name as keyof typeof methods].arguments;
    assertEquals(shapeOf(given), shapeOf(today));
  });
}

Deno.test("issue factory: the process passes the kit's process@1", () => {
  assertProcessConformance(
    { lifecycle, workingStates: [], drivenBy: "person" },
    "swamp",
  );
});
