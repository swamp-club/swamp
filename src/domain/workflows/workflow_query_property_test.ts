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
import { parseBehaviorQuery, TYPE_PREFIX } from "../models/behavior_query.ts";
import { splitQueryTokens } from "../models/query_tokens.ts";
import {
  parseWorkflowQuery,
  printWorkflowQuery,
  USES_PREFIX,
  type WorkflowQuery,
  workflowQueryTextOf,
} from "./workflow_query.ts";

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
      "uses:",
      "USES:",
      "Tag:",
      "uses",
      '"',
    ),
    fc.stringOf(awkwardChar, { maxLength: 6 }),
  ).map(([prefix, rest]) => prefix + rest),
);

const workflowQueryArbitrary: fc.Arbitrary<WorkflowQuery> = fc.record({
  terms: fc.array(awkwardText, { maxLength: 4 }),
  tags: fc.array(
    fc.record(
      { key: awkwardText, value: awkwardText },
      { requiredKeys: ["key"] },
    ),
    { maxLength: 3 },
  ),
  workspaces: fc.array(awkwardText, { maxLength: 3 }),
  uses: fc.array(awkwardText, { maxLength: 3 }),
});

const queryText = fc.oneof(
  fc.stringOf(awkwardChar, { maxLength: 40 }),
  fc.array(awkwardText, { maxLength: 6 }).map((parts) => parts.join(" ")),
);

Deno.test("printWorkflowQuery: parses back to the query it printed", () => {
  fc.assert(
    fc.property(workflowQueryArbitrary, (query) => {
      assertEquals(parseWorkflowQuery(printWorkflowQuery(query)), query);
    }),
    { numRuns: 1000 },
  );
});

Deno.test("parseWorkflowQuery: any text parses, and its printed form parses the same", () => {
  fc.assert(
    fc.property(queryText, (text) => {
      const parsed = parseWorkflowQuery(text);
      assertEquals(parseWorkflowQuery(printWorkflowQuery(parsed)), parsed);
    }),
    { numRuns: 1000 },
  );
});

Deno.test("parseWorkflowQuery: splits any text into the same tokens as parseBehaviorQuery", () => {
  fc.assert(
    fc.property(queryText, (text) => {
      const workflow = parseWorkflowQuery(text);
      const behavior = parseBehaviorQuery(text);
      assertEquals(workflow.tags, behavior.tags);
      assertEquals(workflow.workspaces, behavior.workspaces);
      assertEquals(
        workflow.terms.length + workflow.uses.length,
        behavior.terms.length + behavior.types.length,
      );
      // asks the tokenizer, not the raw text: quotes can split a prefix
      const ownFilters = splitQueryTokens(text, [TYPE_PREFIX, USES_PREFIX]);
      if (ownFilters.every((token) => token.kind === "term")) {
        assertEquals(workflow.terms, behavior.terms);
        assertEquals(workflow.uses, []);
      }
    }),
    { numRuns: 1000, examples: [['uses"":é'], ['type"":x']] },
  );
});

// A value as a user types it: words and spaces, no quotes or backslashes.
const spacedValue = fc.tuple(
  fc.stringOf(fc.constantFrom("a", "b", "-", "/", "@", "."), {
    minLength: 1,
    maxLength: 4,
  }),
  fc.array(
    fc.stringOf(fc.constantFrom("a", "b", "-", "/", "@", ".", "="), {
      minLength: 1,
      maxLength: 4,
    }),
    { maxLength: 2 },
  ),
).map(([first, rest]) => [first, ...rest].join(" "));

type Component =
  | { kind: "term"; value: string }
  | { kind: "tag"; key: string; value: string }
  | { kind: "workspace"; value: string }
  | { kind: "uses"; value: string };

const tagKey = fc.stringOf(fc.constantFrom("a", "b", "-"), {
  minLength: 1,
  maxLength: 4,
});

const component: fc.Arbitrary<Component> = fc.oneof(
  spacedValue.filter((v) =>
    !["tag:", "workspace:", "uses:"].some((p) => v.startsWith(p))
  ).map((value) => ({ kind: "term" as const, value })),
  fc.tuple(tagKey, spacedValue).map(([key, value]) => ({
    kind: "tag" as const,
    key,
    value,
  })),
  spacedValue.map((value) => ({ kind: "workspace" as const, value })),
  spacedValue.map((value) => ({ kind: "uses" as const, value })),
);

function queryOf(c: Component): WorkflowQuery {
  switch (c.kind) {
    case "term":
      return { terms: [c.value], tags: [], workspaces: [], uses: [] };
    case "tag":
      return {
        terms: [],
        tags: [{ key: c.key, value: c.value }],
        workspaces: [],
        uses: [],
      };
    case "workspace":
      return { terms: [], tags: [], workspaces: [c.value], uses: [] };
    case "uses":
      return { terms: [], tags: [], workspaces: [], uses: [c.value] };
  }
}

// what the shell hands over for the component typed with its value quoted
function shellArgument(c: Component): string {
  switch (c.kind) {
    case "term":
      return c.value;
    case "tag":
      return `tag:${c.key}=${c.value}`;
    case "workspace":
      return `workspace:${c.value}`;
    case "uses":
      return `uses:${c.value}`;
  }
}

function merged(components: readonly Component[]): WorkflowQuery {
  const parts = components.map(queryOf);
  return {
    terms: parts.flatMap((q) => q.terms),
    tags: parts.flatMap((q) => q.tags),
    workspaces: parts.flatMap((q) => q.workspaces),
    uses: parts.flatMap((q) => q.uses),
  };
}

Deno.test("workflowQueryTextOf: several arguments mean what they meant typed, quoted or as the shell split them", () => {
  fc.assert(
    fc.property(
      fc.array(component, { minLength: 2, maxLength: 5 }),
      fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
      (components, quotedByUser) => {
        const args = components.map((c, i) =>
          quotedByUser[i] ? printWorkflowQuery(queryOf(c)) : shellArgument(c)
        );
        assertEquals(
          parseWorkflowQuery(workflowQueryTextOf(args)),
          merged(components),
        );
      },
    ),
    { numRuns: 1000 },
  );
});

function tokenCount(query: WorkflowQuery): number {
  return query.terms.length + query.tags.length + query.workspaces.length +
    query.uses.length;
}

Deno.test("workflowQueryTextOf: no argument, however its quotes fall, swallows the arguments after it", () => {
  fc.assert(
    fc.property(
      fc.array(fc.stringOf(awkwardChar, { minLength: 1, maxLength: 8 }), {
        minLength: 2,
        maxLength: 5,
      }),
      (args) => {
        // paired with a word because a single argument is taken verbatim
        const alone = args.map((a) =>
          tokenCount(parseWorkflowQuery(workflowQueryTextOf([a, "z"]))) - 1
        );
        const together = parseWorkflowQuery(workflowQueryTextOf(args));
        assertEquals(tokenCount(together), alone.reduce((n, c) => n + c, 0));
      },
    ),
    { numRuns: 2000 },
  );
});
