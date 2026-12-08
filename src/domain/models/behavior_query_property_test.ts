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
