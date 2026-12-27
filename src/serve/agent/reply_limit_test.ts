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
import { fitJson, jsonBytes } from "./reply_limit.ts";

Deno.test("fitJson: a value within the limit is returned as it is", () => {
  const value = { results: [1, 2], total: 2 };
  assertEquals(fitJson(value, 1000, "start"), value);
});

Deno.test("fitJson: a long list loses whole entries and keeps the fields beside it", () => {
  const value = {
    results: Array.from({ length: 100 }, (_, id) => ({ id })),
    total: 100,
  };
  const cut = fitJson(value, 200, "start") as typeof value;
  assertEquals(cut.total, 100);
  assert(cut.results.length > 5 && cut.results.length < 100);
  assertEquals(cut.results, value.results.slice(0, cut.results.length));
});

Deno.test("fitJson: a log keeps its end", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
  const cut = fitJson(lines, 100, "end") as string[];
  assertEquals(cut.at(-1), "line 49");
  assertEquals(cut, lines.slice(-cut.length));
  assertEquals(fitJson("abcdef", 5, "end"), "def");
});

Deno.test("fitJson: an entry over the limit alone is cut, not dropped", () => {
  const cut = fitJson([{ id: 7, text: "x".repeat(500) }], 100, "start") as {
    id: number;
    text: string;
  }[];
  assertEquals(cut[0].id, 7);
  assert(cut[0].text.length > 20);
});

Deno.test("fitJson: whatever the value, the result is within the limit and invents no field", () => {
  fc.assert(
    fc.property(
      fc.jsonValue({ maxDepth: 4 }),
      fc.integer({ min: 0, max: 400 }),
      fc.constantFrom("start" as const, "end" as const),
      (value, limit, keep) => {
        const cut = fitJson(value, limit, keep);
        if (cut === undefined) return;
        assert(jsonBytes(cut) <= limit, `${jsonBytes(cut)} > ${limit}`);
        assertEquals(JSON.parse(JSON.stringify(cut)), cut);
        if (cut !== null && typeof cut === "object" && !Array.isArray(cut)) {
          for (const key of Object.keys(cut)) {
            assert(Object.hasOwn(value as object, key));
          }
        }
      },
    ),
    { numRuns: 2000 },
  );
});
