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

import { assertEquals, assertNotEquals } from "@std/assert";
import fc from "fast-check";
import { ArchivePathAliases } from "./archive_path_aliases.ts";
import { foldArchiveSegment } from "./archive_segment_fold.ts";

const segment = fc.stringMatching(/^[a-zà-ö]{2,8}$/u);

Deno.test("ArchivePathAliases property: a path beside a changed spelling of itself is always refused", () => {
  fc.assert(
    fc.property(
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.nat(),
      fc.constantFrom<(s: string) => string>(
        (s) => s.toUpperCase(),
        (s) => s[0].toUpperCase() + s.slice(1),
        (s) => s.normalize("NFD").toUpperCase(),
        (s) => `${s}.`,
        (s) => `${s}:x`,
      ),
      (segments, at, change) => {
        const i = at % segments.length;
        const changed = segments.with(i, change(segments[i]));
        const aliases = new ArchivePathAliases();
        const path = (s: string[]) => ["extension", "files", ...s].join("/");
        assertEquals(aliases.refusal(path(segments)), undefined);
        assertNotEquals(aliases.refusal(path(changed)), undefined);
      },
    ),
  );
});

Deno.test("ArchivePathAliases property: names that differ after folding are never refused", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(segment, { selector: foldArchiveSegment, maxLength: 20 }),
      (names) => {
        const aliases = new ArchivePathAliases();
        for (const name of names) {
          assertEquals(aliases.refusal(`extension/files/${name}`), undefined);
        }
      },
    ),
  );
});

Deno.test("foldArchiveSegment property: folding a folded name changes nothing", () => {
  const text = fc.array(
    fc.constantFrom(
      ..."aA.: ~\u00df\u1e9e\u017f\u0130\u0131\u00e9\u0301\u0323\u0345\u0390\u03a3\u03c2\u212a\ufb06\u200d\u034f\u{1f40a}",
    ),
    { maxLength: 8 },
  ).map((chars) => chars.join(""));
  fc.assert(
    fc.property(text, (s) => {
      const fold = foldArchiveSegment(s);
      assertEquals(foldArchiveSegment(fold), fold);
      assertEquals(foldArchiveSegment(s.normalize("NFD")), fold);
      assertEquals(foldArchiveSegment(s.normalize("NFC")), fold);
      assertEquals(foldArchiveSegment(`${s}:x`), foldArchiveSegment(`${s}:`));
    }),
    { numRuns: 5000 },
  );
});

Deno.test("ArchivePathAliases property: no name in the 8.3 form is accepted", () => {
  const base = fc.stringMatching(/^[A-Z0-9~$_!#-]{1,6}$/);
  const ext = fc.stringMatching(/^(\.[A-Z0-9]{1,3})?$/);
  fc.assert(
    fc.property(base, fc.integer({ min: 1, max: 999999 }), ext, (b, n, e) => {
      assertNotEquals(
        new ArchivePathAliases().refusal(`extension/files/${b}~${n}${e}`),
        undefined,
      );
    }),
  );
});
