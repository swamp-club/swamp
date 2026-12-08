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
import {
  SIMILAR_LIMIT,
  similarDividerIndex,
  splitPickerMatches,
} from "./picker_match.ts";

const label = (item: string) => item;

Deno.test("splitPickerMatches: no terms means the word matches and nothing similar", () => {
  const items = ["alpha", "bravo"];
  assertEquals(splitPickerMatches(items, items, label, []), {
    matches: items,
    similar: [],
  });
});

Deno.test("splitPickerMatches: word matches keep their order and never repeat as similar", () => {
  const candidates = ["web-b", "wexb", "web-a"];
  const words = ["web-b", "web-a"];
  assertEquals(splitPickerMatches(candidates, words, label, ["web"]), {
    matches: ["web-b", "web-a"],
    similar: ["wexb"],
  });
});

Deno.test("splitPickerMatches: only candidates can be similar", () => {
  const result = splitPickerMatches(["wexb"], [], label, ["web"]);
  assertEquals(result.similar, ["wexb"]);
  assertEquals(splitPickerMatches([], [], label, ["web"]).similar, []);
});

Deno.test("splitPickerMatches: similar is capped, best match first", () => {
  const candidates = Array.from(
    { length: SIMILAR_LIMIT + 10 },
    (_, i) => `w${"x".repeat(i)}eb`,
  ).reverse();
  const { similar } = splitPickerMatches(candidates, [], label, ["web"]);
  assertEquals(similar.length, SIMILAR_LIMIT);
  // listed last, the contiguous candidate still scores best
  assertEquals(similar[0], "web");
});

Deno.test("splitPickerMatches: the label decides what fuzzy matching reads", () => {
  const items = [{ name: "cache", id: "0d0b0000-0000-4000-8000-000000000000" }];
  const byName = splitPickerMatches(items, [], (i) => i.name, ["db"]);
  assertEquals(byName.similar, []);
  const byId = splitPickerMatches(items, [], (i) => `${i.name} ${i.id}`, [
    "db",
  ]);
  assertEquals(byId.similar, items);
});

Deno.test("similarDividerIndex: precedes the first similar row", () => {
  assertEquals(similarDividerIndex(3, 2, 10), 3);
  assertEquals(similarDividerIndex(0, 2, 10), 0);
});

Deno.test("similarDividerIndex: none without similar rows or room for one", () => {
  assertEquals(similarDividerIndex(3, 0, 10), undefined);
  assertEquals(similarDividerIndex(3, 2, 1), undefined);
});
