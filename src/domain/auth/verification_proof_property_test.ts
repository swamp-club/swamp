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
import { parsePostQuantumField } from "./verification_proof.ts";

Deno.test("parsePostQuantumField: never throws, whatever it is given", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.jsonValue()), (value) => {
      parsePostQuantumField(value);
    }),
  );
});

Deno.test("parsePostQuantumField: kid.signature splits back into its parts", () => {
  fc.assert(
    fc.property(
      fc.string({ minLength: 1 }).filter((s) => !s.includes(".")),
      fc.string({ minLength: 1 }),
      (kid, signature) => {
        assertEquals(parsePostQuantumField(`${kid}.${signature}`), {
          kid,
          signature,
        });
      },
    ),
  );
});
