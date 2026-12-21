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
import { OutputMask } from "./output_mask.ts";

const encode = (text: string) => new TextEncoder().encode(text);

function feedSplit(
  mask: OutputMask,
  text: string,
  cuts: readonly number[],
): boolean {
  const bytes = encode(text);
  const matcher = mask.matcher();
  let start = 0;
  for (const cut of [...cuts].sort((a, b) => a - b)) {
    const end = Math.min(cut, bytes.length);
    if (end > start) {
      matcher.feed(bytes.subarray(start, end));
      start = end;
    }
  }
  matcher.feed(bytes.subarray(start));
  return matcher.matched;
}

const base64url = fc.stringMatching(/^[A-Za-z0-9_-]{3,40}$/);
const filler = fc.stringMatching(/^[ .=a-z\n]{0,200}$/);
const cuts = fc.array(fc.nat({ max: 500 }), { maxLength: 20 });

Deno.test("OutputMaskMatcher: finds a value however the stream is cut", () => {
  fc.assert(
    fc.property(base64url, filler, filler, cuts, (value, before, after, at) => {
      const mask = OutputMask.of([value])!;
      assertEquals(feedSplit(mask, before + value + after, at), true);
    }),
  );
});

Deno.test("OutputMaskMatcher: matches exactly when the text contains the value", () => {
  fc.assert(
    fc.property(
      base64url,
      fc.stringMatching(/^[A-Za-z0-9_\- ]{0,300}$/),
      cuts,
      (value, text, at) => {
        const mask = OutputMask.of([value])!;
        assertEquals(feedSplit(mask, text, at), text.includes(value));
      },
    ),
  );
});

Deno.test("OutputMask.mask: leaves no value in the masked text", () => {
  fc.assert(
    fc.property(
      fc.array(base64url, { minLength: 1, maxLength: 3 }),
      filler,
      (values, text) => {
        const masked = OutputMask.of(values)!.mask(
          values.join(text) + text + values[0],
        );
        for (const value of values) {
          if (!"***".includes(value)) {
            assertEquals(masked.includes(value), false, value);
          }
        }
      },
    ),
  );
});
