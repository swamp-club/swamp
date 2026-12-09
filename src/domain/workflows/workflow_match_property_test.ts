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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import type { TagFilter } from "../models/query_tokens.ts";
import { matchWorkflow } from "./workflow_match.ts";
import type { WorkflowQuery } from "./workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowSummary,
} from "./workflow_summary.ts";

// A small alphabet, so random queries and summaries often overlap.
const word = fc.stringOf(fc.constantFrom("a", "b", "A", "/", "."), {
  minLength: 1,
  maxLength: 4,
});

const summary: fc.Arbitrary<WorkflowSummary> = fc.record({
  workspace: fc.record({ name: word, folder: word }),
  id: fc.uuid(),
  name: word,
  description: word,
  tags: fc.dictionary(word, word, { maxKeys: 3 }),
  references: fc.record({
    definitions: fc.array(word, { maxLength: 2 }),
    types: fc.array(word, { maxLength: 2 }),
    workflows: fc.array(word, { maxLength: 2 }),
  }),
}, { requiredKeys: ["id", "name"] }).map(createWorkflowSummary);

const tagFilter: fc.Arbitrary<TagFilter> = fc.record(
  { key: word, value: word },
  { requiredKeys: ["key"] },
);

const query: fc.Arbitrary<WorkflowQuery> = fc.record({
  terms: fc.array(word, { maxLength: 2 }),
  tags: fc.array(tagFilter, { maxLength: 2 }),
  workspaces: fc.array(word, { maxLength: 2 }),
  uses: fc.array(word, { maxLength: 2 }),
});

type Filter =
  | { kind: "term"; value: string }
  | { kind: "tag"; value: TagFilter }
  | { kind: "workspace"; value: string }
  | { kind: "uses"; value: string };

const filter: fc.Arbitrary<Filter> = fc.oneof(
  word.map((value) => ({ kind: "term" as const, value })),
  tagFilter.map((value) => ({ kind: "tag" as const, value })),
  word.map((value) => ({ kind: "workspace" as const, value })),
  word.map((value) => ({ kind: "uses" as const, value })),
);

function withFilter(q: WorkflowQuery, f: Filter): WorkflowQuery {
  switch (f.kind) {
    case "term":
      return { ...q, terms: [...q.terms, f.value] };
    case "tag":
      return { ...q, tags: [...q.tags, f.value] };
    case "workspace":
      return { ...q, workspaces: [...q.workspaces, f.value] };
    case "uses":
      return { ...q, uses: [...q.uses, f.value] };
  }
}

function filterAll(q: WorkflowQuery, summaries: readonly WorkflowSummary[]) {
  return summaries.filter((s) => matchWorkflow(q, s));
}

function ids(summaries: readonly WorkflowSummary[]): string[] {
  return summaries.map((s) => s.id).sort();
}

Deno.test("matchWorkflow: adding a filter never adds results", () => {
  fc.assert(
    fc.property(query, filter, fc.array(summary), (q, f, summaries) => {
      const before = new Set(ids(filterAll(q, summaries)));
      for (const id of ids(filterAll(withFilter(q, f), summaries))) {
        assert(before.has(id));
      }
    }),
    { numRuns: 500 },
  );
});

Deno.test("matchWorkflow: results do not depend on input order", () => {
  fc.assert(
    fc.property(
      query,
      fc.array(summary).chain((summaries) =>
        fc.tuple(
          fc.constant(summaries),
          fc.shuffledSubarray(summaries, {
            minLength: summaries.length,
            maxLength: summaries.length,
          }),
        )
      ),
      (q, [summaries, shuffled]) => {
        assertEquals(
          ids(filterAll(q, shuffled)),
          ids(filterAll(q, summaries)),
        );
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("matchWorkflow: filtering twice equals filtering once", () => {
  fc.assert(
    fc.property(query, fc.array(summary), (q, summaries) => {
      const once = filterAll(q, summaries);
      assertEquals(filterAll(q, once), once);
    }),
    { numRuns: 500 },
  );
});

Deno.test("matchWorkflow: types found through definitions only ever add results, and none changes nothing", () => {
  fc.assert(
    fc.property(
      query,
      summary,
      fc.array(word, { maxLength: 3 }),
      (q, s, resolved) => {
        const without = matchWorkflow(q, s);
        assertEquals(
          matchWorkflow(q, { ...s, typesFromDefinitions: [] }),
          without,
        );
        if (without) {
          assert(matchWorkflow(q, { ...s, typesFromDefinitions: resolved }));
        }
      },
    ),
    { numRuns: 500 },
  );
});
