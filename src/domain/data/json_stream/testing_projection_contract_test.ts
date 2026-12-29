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
import {
  arrayAtPath,
  isWildcard,
  parseResourcePath,
  pruneToPaths,
} from "../../../../packages/testing/_resource_paths.ts";
import { ContentProjection, pruneValue } from "./content_projection.ts";
import { ResourcePath, WILDCARD } from "./resource_path.ts";

const arbPathText = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.array(
    fc.oneof(
      fc.constantFrom("a", "b", "0", "1"),
      fc.constantFrom("[*]", "[0]", "[1]", '["x.y"]', "[01]", "[]"),
    ),
    { minLength: 1, maxLength: 4 },
  ).map((parts) =>
    parts.map((p, i) => p.startsWith("[") || i === 0 ? p : `.${p}`).join("")
  ),
);

function outcome<T>(fn: () => T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false };
  }
}

Deno.test("swamp-testing resource paths: parse the same texts as ResourcePath, to the same keys", () => {
  fc.assert(
    fc.property(arbPathText, (text) => {
      const ours = outcome(() =>
        ResourcePath.parse(text).memberKeys().map((k) =>
          k === WILDCARD ? "*wildcard*" : k
        )
      );
      const theirs = outcome(() =>
        parseResourcePath(text).map((k) => isWildcard(k) ? "*wildcard*" : k)
      );
      assertEquals(theirs.ok, ours.ok, text);
      if (ours.ok && theirs.ok) assertEquals(theirs.value, ours.value, text);
    }),
  );
});

const arbDoc = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string({ maxLength: 3 }),
    fc.integer(),
    fc.constant(null),
    tie("object"),
    tie("array"),
  ),
  object: fc.dictionary(
    fc.constantFrom("a", "b", "0", "1", "x.y"),
    tie("value"),
    {
      maxKeys: 4,
    },
  ),
  array: fc.array(tie("value"), { maxLength: 3 }),
})).object;

const arbValidPath = fc.array(
  fc.constantFrom("a", "b", "[0]", "[1]", "[*]", '["x.y"]'),
  { minLength: 1, maxLength: 3 },
).map((parts) =>
  parts.map((p, i) => p.startsWith("[") || i === 0 ? p : `.${p}`).join("")
);

Deno.test("swamp-testing resource paths: prune to the same value as ContentProjection", () => {
  fc.assert(
    fc.property(
      arbDoc,
      fc.array(arbValidPath, { minLength: 1, maxLength: 3 }),
      (doc, paths) => {
        assertEquals(
          pruneToPaths(doc, paths),
          pruneValue(doc, ContentProjection.of(paths).root),
        );
      },
    ),
  );
});

Deno.test("swamp-testing resource paths: arrayAtPath finds the array iteration yields", () => {
  const doc = { a: { "x.y": [1, 2] }, b: 5 };
  assertEquals(arrayAtPath(doc, 'a["x.y"]'), [1, 2]);
  assertEquals(arrayAtPath(doc, "a.missing"), undefined);
  assertEquals(outcome(() => arrayAtPath(doc, "b")).ok, false);
  assertEquals(outcome(() => arrayAtPath(doc, "a[*]")).ok, false);
});

Deno.test("swamp-testing resource paths: refuse the same malformed paths lists as ContentProjection", () => {
  for (const paths of ["status", null, [5], [null], [["a"]], []]) {
    const ours = outcome(() =>
      ContentProjection.of(paths as unknown as string[])
    );
    const theirs = outcome(() =>
      pruneToPaths({}, paths as unknown as string[])
    );
    assertEquals(ours.ok, false, JSON.stringify(paths));
    assertEquals(theirs.ok, false, JSON.stringify(paths));
  }
});

Deno.test("swamp-testing resource paths: a quoted key is never the wildcard", () => {
  const doc = { "\u0000*": { a: 1 }, other: { a: 2 } };
  assertEquals(
    pruneToPaths(doc, ['["\\u0000*"].a']),
    pruneValue(doc, ContentProjection.of(['["\\u0000*"].a']).root),
  );
  assertEquals(pruneToPaths(doc, ['["\\u0000*"].a']), { "\u0000*": { a: 1 } });
});
