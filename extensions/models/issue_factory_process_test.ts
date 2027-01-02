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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { z } from "zod";
import { assertProcessConformance } from "./_lib/factory_kit/testing/process_conformance.ts";
import { Phase, TRANSITIONS } from "./_lib/schemas.ts";
import { methods } from "./issue_factory_methods.ts";
import { extension, steps } from "./issue_factory_process.ts";
import { model } from "./issue_lifecycle.ts";

const { lifecycle } = extension;
const transitions: Record<
  string,
  { from: string[]; to?: string; requires?: { when: string } }
> = lifecycle.transitions;

Deno.test("issue factory: it has today's phases, in today's order", () => {
  assertEquals(lifecycle.states, Phase.options);
});

Deno.test("issue factory: every method runs from the phases it runs from today", () => {
  assertEquals(
    Object.fromEntries(
      Object.entries(steps).map(([method, { from }]) => [method, from]),
    ),
    TRANSITIONS,
  );
  assertEquals(lifecycle.transitions.open, {
    from: ["created"],
    to: "triaging",
  });
});

Deno.test("issue factory: it has every method of today's", () => {
  const names = Object.keys(methods);
  assertEquals(names.toSorted(), Object.keys(model.methods).toSorted());
  // The one that only reads runs in every phase, so the process leaves it out.
  assertEquals(
    names.filter((name) => name !== "review").toSorted(),
    Object.keys(steps).toSorted(),
  );
  assertEquals("kind" in methods.review && methods.review.kind, "read");
});

Deno.test("issue factory: a failed step is undone exactly where it is undone today", () => {
  const undone = (all: Record<string, unknown>) =>
    Object.entries(all).filter(([, method]) =>
      (method as { rollbackOnFailure?: true }).rollbackOnFailure
    ).map(([name]) => name).toSorted();
  assertEquals(undone(methods), undone(model.methods));
});

Deno.test("issue factory: every method leads to the phase it leads to today", () => {
  const today = Object.fromEntries(
    Object.keys(steps).map((name) => {
      const { execute } = model.methods[name as keyof typeof methods];
      const written = [...execute.toString().matchAll(/\bphase: "(\w+)"/g)]
        .map(([, phase]) => phase);
      assert(written.length <= 1, `${name} writes one phase: ${written}`);
      return [name, written[0]];
    }),
  );
  const factory: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(steps).map(([name, { from, to }]) => [
      name,
      // Today's writes the phase it is in. Here a step that stays has no target.
      to ?? (name === "verification_passed" ? from[0] : undefined),
    ]),
  );
  assertEquals(factory, today);
  for (const [name, { to }] of Object.entries(steps)) {
    assertEquals(transitions[`swamp_${name}`].to, to, name);
  }
});

Deno.test("issue factory: every method that is gated today has a gate", () => {
  // The phases cover the first, and the methods themselves wait for CI.
  const elsewhere = ["valid-transition", "pr-cooldown"];
  const today = Object.entries(model.checks)
    .filter(([name]) => !elsewhere.includes(name))
    .flatMap(([, check]) => "appliesTo" in check ? check.appliesTo : []);
  const gated = Object.keys(steps).filter((name) =>
    transitions[`swamp_${name}`].requires
  );
  assertEquals(gated.toSorted(), [...new Set(today)].toSorted());
});

Deno.test("issue factory: every gate reads the records it is about", () => {
  const plan = ["note-findings-plan", "note-plan-plan"];
  const approval = ["subject-plan", "swampApproval"];
  const pullRequest = [
    "note-findings-conformance",
    "subject-conformance",
    "subject-plan",
    "swampApproval",
    "swampCommit",
    "swampVerificationResult",
  ];
  const expected = {
    approve: plan,
    implement: approval,
    post_attestation: pullRequest,
    link_pr: pullRequest,
    complete: pullRequest,
  };
  for (const [name, records] of Object.entries(expected)) {
    const when = transitions[`swamp_${name}`].requires?.when ?? "";
    const read = [...when.matchAll(/self\.data\["([^"]+)"\]/g)]
      .map(([, record]) => record);
    assertEquals([...new Set(read)].toSorted(), records, name);
  }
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

Deno.test("issue factory: no step runs without an address and a key for the Lab", async () => {
  const named = {
    ISSUE_FACTORY_LAB_URL: "http://127.0.0.1:2",
    ISSUE_FACTORY_LAB_KEY: "fake",
  };
  const real = Object.getOwnPropertyDescriptor(Deno.env, "get");
  const touched: string[] = [];
  // Anything a step uses of this is a step that did not refuse first.
  const context = new Proxy({}, {
    get: (_, name) => {
      touched.push(String(name));
      throw new Error("reached");
    },
  });
  try {
    for (const missing of ["ISSUE_FACTORY_LAB_URL", "ISSUE_FACTORY_LAB_KEY"]) {
      Object.defineProperty(Deno.env, "get", {
        configurable: true,
        value: (key: string) =>
          key === missing ? undefined : named[key as keyof typeof named],
      });
      for (const [name, { execute }] of Object.entries(methods)) {
        if (name === "review") continue;
        await assertRejects(
          () =>
            (execute as (a: unknown, c: unknown) => Promise<unknown>)(
              {},
              context,
            ),
          Error,
          "Set ISSUE_FACTORY_LAB_URL and ISSUE_FACTORY_LAB_KEY",
          name,
        );
      }
    }
  } finally {
    if (real) Object.defineProperty(Deno.env, "get", real);
    else delete (Deno.env as Partial<Deno.Env>).get;
  }
  assertEquals(touched, []);
});
