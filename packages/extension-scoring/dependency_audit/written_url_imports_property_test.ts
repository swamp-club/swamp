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
import type { UnauditedDependency } from "./audit_record.ts";
import { withWrittenUrlImports } from "./evaluate.ts";

const urlArb = fc.tuple(
  fc.constantFrom("http", "https", "HTTPS"),
  fc.constantFrom("example.com", "EXAMPLE.com", "deno.land"),
  fc.constantFrom("a.ts", "x/../a.ts", "b/c.ts", "b/./c.ts"),
  fc.constantFrom("", "#f", "?v=1"),
).map(([scheme, host, path, tail]) => `${scheme}://${host}/${path}${tail}`);

const specifierArb = fc.oneof(
  urlArb,
  fc.constantFrom("npm:ms@2.1.3", "jsr:@std/path@1.0.0", "./a.ts", "ms"),
);

const entryArb: fc.Arbitrary<UnauditedDependency> = fc.oneof(
  urlArb.map((origin) => ({ kind: "url" as const, origin, modules: {} })),
  fc.constantFrom("file:../x", "git+https://github.com/o/r.git").map((
    origin,
  ) => ({ kind: "package-json" as const, origin, modules: {} })),
);

function canonical(text: string): string | undefined {
  if (!/^https?:/i.test(text)) return undefined;
  const url = new URL(text);
  url.hash = "";
  return url.href;
}

Deno.test("withWrittenUrlImports: keeps every record entry and names every written URL import", () => {
  fc.assert(
    fc.property(
      fc.array(entryArb, { maxLength: 6 }),
      fc.array(specifierArb, { maxLength: 8 }),
      (recorded, written) => {
        const result = withWrittenUrlImports(recorded, written);
        assertEquals(result.slice(0, recorded.length), recorded);
        const named = new Set(result.map((u) => canonical(u.origin)));
        for (const s of written) {
          const url = canonical(s);
          if (url !== undefined) assert(named.has(url), s);
        }
        const added = result.slice(recorded.length).map((u) => u.origin);
        assertEquals(new Set(added).size, added.length);
      },
    ),
  );
});
