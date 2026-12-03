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
import { filterModelSearchItems, type ModelSearchItem } from "./search.ts";

// A small alphabet, so random queries and items often overlap.
const word = fc.stringOf(fc.constantFrom("a", "b", "A", "/", "."), {
  minLength: 1,
  maxLength: 4,
});

const item: fc.Arbitrary<ModelSearchItem> = fc.record({
  id: word,
  name: word,
  type: word,
  description: word,
  tags: fc.dictionary(word, word, { maxKeys: 3 }),
  workspace: word,
}, { requiredKeys: ["id", "name", "type"] });

const token = fc.oneof(
  word,
  word.map((w) => `type:${w}`),
  word.map((w) => `tag:${w}`),
  fc.tuple(word, word).map(([k, v]) => `tag:${k}=${v}`),
  word.map((w) => `workspace:${w}`),
  word.map((w) => `"${w} ${w}"`),
);

const queryText = fc.array(token, { maxLength: 4 }).map((t) => t.join(" "));

Deno.test("filterModelSearchItems: filtering its own output changes nothing", () => {
  fc.assert(
    fc.property(fc.array(item, { maxLength: 8 }), queryText, (items, q) => {
      const once = filterModelSearchItems(items, q);
      assertEquals(filterModelSearchItems(once, q), once);
    }),
  );
});

Deno.test("filterModelSearchItems: keeps a subset of its input, in input order", () => {
  fc.assert(
    fc.property(fc.array(item, { maxLength: 8 }), queryText, (items, q) => {
      const kept = filterModelSearchItems(items, q);
      let at = 0;
      for (const k of kept) {
        while (at < items.length && items[at] !== k) at++;
        assert(at < items.length, "kept an item not in the input order");
        at++;
      }
    }),
  );
});
