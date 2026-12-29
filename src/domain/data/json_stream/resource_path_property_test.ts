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

import { assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import { UserError } from "../../errors.ts";
import { ResourcePath, type ResourcePathSegment } from "./resource_path.ts";

const arbSegment: fc.Arbitrary<ResourcePathSegment> = fc.oneof(
  fc.string({ unit: "binary", maxLength: 8 }).map((key) => ({
    kind: "key" as const,
    key,
  })),
  fc.nat({ max: 1_000_000 }).map((index) => ({
    kind: "index" as const,
    index,
  })),
  fc.constant({ kind: "wildcard" as const }),
);

Deno.test("ResourcePath: toString then parse round-trips any path", () => {
  fc.assert(
    fc.property(
      fc.array(arbSegment, { minLength: 1, maxLength: 6 }),
      (segments) => {
        const path = ResourcePath.fromSegments(segments);
        const reparsed = ResourcePath.parse(path.toString());
        assertEquals(reparsed.segments, path.segments);
        assertEquals(reparsed.equals(path), true);
      },
    ),
  );
});

Deno.test("ResourcePath.parse: any text either parses to a canonical form or is refused", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 16 }), (text) => {
      let path: ResourcePath;
      try {
        path = ResourcePath.parse(text);
      } catch (error) {
        assertThrows(() => {
          throw error;
        }, UserError);
        return;
      }
      assertEquals(ResourcePath.parse(path.toString()).equals(path), true);
    }),
  );
});
