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

import { assertEquals, assertMatch } from "@std/assert";
import fc from "fast-check";
import { UserError } from "../errors.ts";
import { parseExtraHeaders } from "./extra_headers.ts";

const REFUSAL_RE = new RegExp(
  "^(?:" + [
    'Invalid header format on line \\d+ of SWAMP_SERVE_EXTRA_HEADERS: expected "Name: value"',
    "Invalid header name on line \\d+ of SWAMP_SERVE_EXTRA_HEADERS: a name may hold only letters, digits and !#\\$%&'\\*\\+-\\.\\^_`\\|~",
    "Header value on line \\d+ of SWAMP_SERVE_EXTRA_HEADERS contains control characters",
    'Header name "(?:authorization|host|upgrade|connection)" on line \\d+ of SWAMP_SERVE_EXTRA_HEADERS is reserved and cannot be overridden',
  ].join("|") + ")$",
  "i",
);

const arbName = fc.constantFrom("X-Token", "Host", "x_y", "a'b", "");
const arbSeparator = fc.constantFrom(":", ": ", " ", "=", "\t", " : ", "\n");
const arbSecret = fc.oneof(
  fc.string(),
  fc.string({ unit: "binary" }),
  fc.constantFrom("abc:def", "abc def", "abc\x01", '"abc:def"'),
);
const arbRaw = fc.oneof(
  fc.string({ unit: "binary" }),
  fc.array(
    fc.tuple(arbName, arbSeparator, arbSecret).map((parts) => parts.join("")),
    { maxLength: 4 },
  ).map((lines) => lines.join("\n")),
);

Deno.test("parseExtraHeaders: a refusal is a fixed message and an accepted name is one fetch accepts", () => {
  fc.assert(
    fc.property(arbRaw, (raw) => {
      let headers: Record<string, string>;
      try {
        headers = parseExtraHeaders(raw);
      } catch (error) {
        assertEquals(error instanceof UserError, true);
        assertMatch((error as UserError).message, REFUSAL_RE);
        return;
      }
      for (const name of Object.keys(headers)) {
        new Headers([[name, "v"]]);
      }
    }),
    { numRuns: 1000 },
  );
});
