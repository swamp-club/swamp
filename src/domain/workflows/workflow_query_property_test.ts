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
import { parseBehaviorQuery } from "../models/behavior_query.ts";
import {
  parseWorkflowQuery,
  printWorkflowQuery,
  type WorkflowQuery,
} from "./workflow_query.ts";

// Biased toward the characters the quoting rules exist for.
const awkwardChar = fc.oneof(
  fc.constantFrom(" ", "\t", "\n", '"', "\\", "=", ":", "a", "Z", "é", "/"),
  fc.char(),
);

const awkwardText = fc.oneof(
  fc.stringOf(awkwardChar, { minLength: 1, maxLength: 12 }),
  fc.tuple(
    fc.constantFrom("type:", "tag:", "workspace:", "uses:", "uses", '"'),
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
      if (!text.includes("type:") && !text.includes("uses:")) {
        assertEquals(workflow.terms, behavior.terms);
        assertEquals(workflow.uses, []);
      }
    }),
    { numRuns: 1000 },
  );
});
