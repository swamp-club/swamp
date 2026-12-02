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
  type BehaviorSummary,
  behaviorSummaryFromData,
  behaviorSummaryToData,
  createBehaviorSummary,
} from "./behavior_summary.ts";

const text = fc.string({ minLength: 1, maxLength: 12 });
const tagKey = fc.oneof(
  text,
  fc.constantFrom("__proto__", "constructor", "toString"),
);

const behaviorSummaryArbitrary: fc.Arbitrary<BehaviorSummary> = fc
  .record({
    workspace: fc.record({ name: text, folder: text }),
    id: text,
    name: text,
    type: text,
    typeVersion: fc.string({ maxLength: 4 }),
    description: fc.string({ maxLength: 20 }),
    tags: fc.array(fc.tuple(tagKey, fc.string({ maxLength: 8 })), {
      maxLength: 4,
    }).map((entries) => Object.fromEntries(entries)),
    methods: fc.array(text, { maxLength: 4 }),
    methodOverrides: fc.array(text, { maxLength: 4 }),
  }, {
    requiredKeys: ["id", "name", "type", "tags", "methodOverrides"],
  })
  .map(createBehaviorSummary);

Deno.test("behaviorSummaryFromData: reads back every summary behaviorSummaryToData stores", () => {
  fc.assert(
    fc.property(behaviorSummaryArbitrary, (summary) => {
      const stored = JSON.parse(JSON.stringify(behaviorSummaryToData(summary)));
      assertEquals(behaviorSummaryFromData(stored), summary);
    }),
    { numRuns: 500 },
  );
});

Deno.test("behaviorSummaryFromData: never throws on arbitrary JSON", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (value) => {
      behaviorSummaryFromData(value);
    }),
    { numRuns: 500 },
  );
});
