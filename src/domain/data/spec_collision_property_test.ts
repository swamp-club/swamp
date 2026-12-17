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
import { findSpecCollisions } from "./spec_collision.ts";

const arbRecord = fc.record({
  name: fc.constantFrom("a", "b", "c"),
  specName: fc.constantFrom("run", "host", "log"),
  modelName: fc.constantFrom("m1", "m2", "m3"),
});

Deno.test("findSpecCollisions: reports exactly the names held under two or more specs", () => {
  fc.assert(
    fc.property(fc.array(arbRecord, { maxLength: 30 }), (records) => {
      const expected = [...new Set(records.map((r) => r.name))].filter(
        (name) =>
          new Set(
            records.filter((r) => r.name === name).map((r) => r.specName),
          ).size > 1,
      ).sort();
      const collisions = findSpecCollisions(records);
      assertEquals(collisions.map((c) => c.name), expected);
      for (const collision of collisions) {
        assert(collision.specs.length > 1);
        for (const spec of collision.specs) {
          assertEquals(
            spec.modelNames,
            [
              ...new Set(
                records.filter((r) =>
                  r.name === collision.name && r.specName === spec.specName
                ).map((r) => r.modelName),
              ),
            ].sort(),
          );
        }
      }
    }),
    { numRuns: 300 },
  );
});

Deno.test("findSpecCollisions: the result does not depend on record order", () => {
  fc.assert(
    fc.property(
      fc.array(arbRecord, { maxLength: 30 }).chain((records) =>
        fc.tuple(
          fc.constant(records),
          fc.shuffledSubarray(records, {
            minLength: records.length,
            maxLength: records.length,
          }),
        )
      ),
      ([records, shuffled]) => {
        assertEquals(findSpecCollisions(shuffled), findSpecCollisions(records));
      },
    ),
    { numRuns: 300 },
  );
});
