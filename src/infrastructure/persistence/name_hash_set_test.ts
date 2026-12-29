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
import { NameHashSet } from "./name_hash_set.ts";

Deno.test("NameHashSet: holds exactly the names added, however many", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.string(), { maxLength: 300 }),
      fc.uniqueArray(fc.string(), { maxLength: 50 }),
      (names, others) => {
        const set = new NameHashSet();
        for (const name of [...names, ...names]) set.add(name);
        assertEquals(set.size, names.length);
        assert(names.every((name) => set.has(name)));
        const added = new Set(names);
        for (const other of others) {
          assertEquals(set.has(other), added.has(other));
        }
      },
    ),
  );
});
