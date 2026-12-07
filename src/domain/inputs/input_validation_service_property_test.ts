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
import { InputValidationService } from "./input_validation_service.ts";

const service = new InputValidationService();

Deno.test("InputValidationService: a string passes its length bounds exactly when its code-point count is within them", () => {
  fc.assert(
    fc.property(
      fc.string({ unit: "grapheme", maxLength: 20 }),
      fc.nat(20),
      fc.nat(20),
      (value, a, b) => {
        const [minLength, maxLength] = a <= b ? [a, b] : [b, a];
        const length = Array.from(value).length;
        const result = service.validate({ s: value }, {
          properties: { s: { type: "string", minLength, maxLength } },
        });
        assertEquals(
          result.valid,
          length >= minLength && length <= maxLength,
        );
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("InputValidationService: a refused value never appears in its error message", () => {
  fc.assert(
    fc.property(
      // characters no message template uses, so a match can only be the value
      fc.string({
        unit: fc.constantFrom("A", "Q", "Z", "!", "#", "%", "~", "🦆"),
        minLength: 6,
        maxLength: 40,
      }),
      (value) => {
        const result = service.validate({ s: value, t: value }, {
          properties: {
            s: { type: "string", pattern: "^[0-9]+$" },
            t: { type: "string", maxLength: 5 },
          },
        });
        assertEquals(result.errors.length, 2);
        for (const error of result.errors) {
          assertEquals(error.message.includes(value), false);
        }
      },
    ),
    { numRuns: 300 },
  );
});
