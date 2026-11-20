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
  ContentProjection,
  pruneValue,
  type SensitivePlace,
} from "./content_projection.ts";

const arbKey = fc.constantFrom("a", "b", "c", "0", "1");
const arbKeys = fc.array(arbKey, { minLength: 1, maxLength: 4 });
const arbPath = fc.array(
  fc.oneof(arbKey.map((k) => ({ k })), fc.constant({ k: "*" })),
  { minLength: 1, maxLength: 4 },
).map((segments) =>
  segments.map((s, i) => s.k === "*" ? "[*]" : i === 0 ? s.k : `.${s.k}`).join(
    "",
  )
);

const arbDoc = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string({ maxLength: 3 }),
    fc.integer(),
    tie("object"),
    tie("array"),
  ),
  object: fc.dictionary(arbKey, tie("value"), { maxKeys: 4 }),
  array: fc.array(tie("value"), { maxLength: 3 }),
})).object;

function valueAt(value: unknown, keys: readonly string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

Deno.test("ContentProjection.widenFor: a place the pruned value reaches into is kept whole", () => {
  fc.assert(
    fc.property(
      arbDoc,
      fc.array(arbPath, { minLength: 1, maxLength: 3 }),
      fc.array(arbKeys, { maxLength: 3 }),
      (doc, paths, places) => {
        const widened = ContentProjection.of(paths).widenFor(
          places as SensitivePlace[],
        );
        const pruned = pruneValue(doc, widened.root);
        for (const place of places) {
          const original = valueAt(doc, place);
          const kept = valueAt(pruned, place);
          if (kept === undefined || original === undefined) continue;
          assertEquals(kept, original);
        }
      },
    ),
  );
});

Deno.test("ContentProjection: pruning is idempotent and a projection of everything is identity", () => {
  fc.assert(
    fc.property(
      arbDoc,
      fc.array(arbPath, { minLength: 1, maxLength: 3 }),
      (doc, paths) => {
        const p = ContentProjection.of(paths);
        const once = pruneValue(doc, p.root);
        assertEquals(pruneValue(once, p.root), once);
        assertEquals(pruneValue(doc, ContentProjection.everything().root), doc);
        assert(typeof once === "object" && once !== null);
      },
    ),
  );
});
