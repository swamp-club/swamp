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
import {
  DOC_FILE_DIRS,
  docFileLookup,
  LICENSE_FILENAMES,
  README_FILENAMES,
} from "./layout.ts";

const segmentArb = fc.oneof(
  fc.constantFrom("", ".", "..", "docs", "a b", "C:", "~"),
  fc.constantFrom(...README_FILENAMES, ...LICENSE_FILENAMES),
  fc.string({ maxLength: 6 }),
);

const entryArb = fc.oneof(
  fc.tuple(
    fc.array(segmentArb, { minLength: 1, maxLength: 5 }),
    fc.constantFrom("/", "\\"),
    fc.boolean(),
  ).map(([segments, sep, rooted]) => (rooted ? sep : "") + segments.join(sep)),
  fc.anything(),
);

Deno.test("docFileLookup: every lookup stays under the root, outside files/ only for DOC_FILE_DIRS", () => {
  fc.assert(
    fc.property(
      fc.array(entryArb, { maxLength: 8 }),
      fc.constantFrom(README_FILENAMES, LICENSE_FILENAMES),
      (entries, accepted) => {
        const lookup = docFileLookup({ additionalFiles: entries }, accepted);
        assertEquals(
          lookup.slice(0, DOC_FILE_DIRS.length).map((l) => l.dir),
          [...DOC_FILE_DIRS],
        );
        const keys = new Set<string>();
        for (const { dir, names } of lookup.slice(DOC_FILE_DIRS.length)) {
          assert(dir.startsWith("files/"), dir);
          for (const segment of dir.split("/")) {
            assert(![".", "..", ""].includes(segment), dir);
            assert(!segment.includes("\\"), dir);
          }
          assertEquals(names.length, 1);
          assert(accepted.includes(names[0]), names[0]);
          const key = `${dir}/${names[0]}`;
          assert(!keys.has(key), key);
          keys.add(key);
        }
      },
    ),
  );
});
