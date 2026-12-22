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
import fc from "fast-check";
import {
  type BehaviorQuery,
  behaviorQueryTextOf,
  parseBehaviorQuery,
  printBehaviorQuery,
} from "./behavior_query.ts";

// Biased toward the characters the quoting rules exist for.
const awkwardChar = fc.oneof(
  fc.constantFrom(" ", "\t", "\n", '"', "\\", "=", ":", "a", "Z", "é", "/"),
  fc.char(),
);

const awkwardText = fc.oneof(
  fc.stringOf(awkwardChar, { minLength: 1, maxLength: 12 }),
  fc.tuple(
    fc.constantFrom(
      "type:",
      "tag:",
      "workspace:",
      "TYPE:",
      "Tag:",
      "WorkSpace:",
      "type",
      '"',
    ),
    fc.stringOf(awkwardChar, { maxLength: 6 }),
  ).map(([prefix, rest]) => prefix + rest),
);

const behaviorQueryArbitrary: fc.Arbitrary<BehaviorQuery> = fc.record({
  terms: fc.array(awkwardText, { maxLength: 4 }),
  types: fc.array(awkwardText, { maxLength: 3 }),
  tags: fc.array(
    fc.record(
      { key: awkwardText, value: awkwardText },
      { requiredKeys: ["key"] },
    ),
    { maxLength: 3 },
  ),
  workspaces: fc.array(awkwardText, { maxLength: 3 }),
});

Deno.test("printBehaviorQuery: parses back to the query it printed", () => {
  fc.assert(
    fc.property(behaviorQueryArbitrary, (query) => {
      assertEquals(parseBehaviorQuery(printBehaviorQuery(query)), query);
    }),
    { numRuns: 1000 },
  );
});

Deno.test("parseBehaviorQuery: any text parses, and its printed form parses the same", () => {
  fc.assert(
    fc.property(fc.stringOf(awkwardChar, { maxLength: 40 }), (text) => {
      const parsed = parseBehaviorQuery(text);
      assertEquals(parseBehaviorQuery(printBehaviorQuery(parsed)), parsed);
    }),
    { numRuns: 1000 },
  );
});

type Component =
  | { readonly kind: "term"; readonly value: string }
  | { readonly kind: "type"; readonly value: string }
  | { readonly kind: "tag"; readonly key: string; readonly value: string }
  | { readonly kind: "workspace"; readonly value: string };

const word = fc.stringOf(fc.constantFrom("a", "b", "Z", "1", "-", "/"), {
  minLength: 1,
  maxLength: 5,
});
const spacedValue = fc.array(word, { minLength: 1, maxLength: 3 })
  .map((words) => words.join(" "));

const component: fc.Arbitrary<Component> = fc.oneof(
  spacedValue.map((value) => ({ kind: "term" as const, value })),
  spacedValue.map((value) => ({ kind: "type" as const, value })),
  fc.record({ key: word, value: spacedValue })
    .map(({ key, value }) => ({ kind: "tag" as const, key, value })),
  spacedValue.map((value) => ({ kind: "workspace" as const, value })),
);

function merged(components: readonly Component[]): BehaviorQuery {
  return {
    terms: components.flatMap((c) => c.kind === "term" ? [c.value] : []),
    types: components.flatMap((c) => c.kind === "type" ? [c.value] : []),
    tags: components.flatMap((c) =>
      c.kind === "tag" ? [{ key: c.key, value: c.value }] : []
    ),
    workspaces: components.flatMap((c) =>
      c.kind === "workspace" ? [c.value] : []
    ),
  };
}

// what the shell hands over for the component typed with its value quoted
function shellArgument(c: Component): string {
  if (c.kind === "term") return c.value;
  if (c.kind === "tag") return `tag:${c.key}=${c.value}`;
  return `${c.kind}:${c.value}`;
}

Deno.test("behaviorQueryTextOf: several arguments mean what they meant typed, quoted or as the shell split them", () => {
  fc.assert(
    fc.property(
      fc.array(component, { minLength: 2, maxLength: 5 }),
      fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
      (components, quotedByUser) => {
        const args = components.map((c, i) =>
          quotedByUser[i] ? printBehaviorQuery(merged([c])) : shellArgument(c)
        );
        assertEquals(
          parseBehaviorQuery(behaviorQueryTextOf(args)),
          merged(components),
        );
      },
    ),
    { numRuns: 1000 },
  );
});

function tokenCount(query: BehaviorQuery): number {
  return query.terms.length + query.types.length + query.tags.length +
    query.workspaces.length;
}

Deno.test("behaviorQueryTextOf: no argument, however its quotes fall, swallows the arguments after it", () => {
  fc.assert(
    fc.property(
      fc.array(fc.stringOf(awkwardChar, { minLength: 1, maxLength: 8 }), {
        minLength: 2,
        maxLength: 5,
      }),
      (args) => {
        // paired with a word because a single argument is taken verbatim
        const alone = args.map((a) =>
          tokenCount(parseBehaviorQuery(behaviorQueryTextOf([a, "z"]))) - 1
        );
        const together = parseBehaviorQuery(behaviorQueryTextOf(args));
        assertEquals(tokenCount(together), alone.reduce((n, c) => n + c, 0));
      },
    ),
    { numRuns: 2000 },
  );
});
