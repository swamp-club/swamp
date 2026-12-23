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
import { SecretMask } from "./secret_mask.ts";

function rowAfter(output: string): { row: string; cursor: number } {
  const cells: string[] = [];
  let cursor = 0;
  for (const character of output) {
    if (character === "\b") cursor--;
    else cells[cursor++] = character;
  }
  return { row: cells.join("").trimEnd(), cursor };
}

Deno.test("SecretMask: shows one asterisk per character", () => {
  const mask = new SecretMask("Value: ", 80);
  assertEquals(mask.separator, "");
  assertEquals([1, 2, 8].map((n) => mask.resize(n)), ["*", "*", "******"]);
  assertEquals(mask.resize(8), "");
});

Deno.test("SecretMask: a long value stops at the end of the row", () => {
  const mask = new SecretMask("Value: ", 40);
  assertEquals(mask.resize(500), "*".repeat(32));
  assertEquals(mask.resize(33), "");
  assertEquals(mask.resize(31), "\b \b");
});

Deno.test("SecretMask: starts its own row when the prompt leaves too little room", () => {
  const mask = new SecretMask("x".repeat(75), 80);
  assertEquals(mask.separator, "\n");
  assertEquals(mask.resize(500), "*".repeat(79));
});

Deno.test("SecretMask: a prompt that wrapped leaves the rest of its last row", () => {
  const mask = new SecretMask("x".repeat(50), 40);
  assertEquals(mask.separator, "");
  assertEquals(mask.resize(500), "*".repeat(29));
});

Deno.test("SecretMask: the row matches the last length after any edits", () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat({ max: 200 }), { minLength: 1 }),
      fc.integer({ min: 20, max: 120 }),
      (lengths, columns) => {
        const prompt = "Value: ";
        const mask = new SecretMask(prompt, columns);
        const output = lengths.map((length) => mask.resize(length)).join("");
        const expected = Math.min(
          lengths[lengths.length - 1],
          columns - 1 - prompt.length,
        );
        assertEquals(rowAfter(output), {
          row: "*".repeat(expected),
          cursor: expected,
        });
      },
    ),
  );
});
