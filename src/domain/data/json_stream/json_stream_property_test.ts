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
import { ContentProjection, pruneValue } from "./content_projection.ts";
import { iterateJsonArray } from "./json_array_iterator.ts";
import { projectJson } from "./json_projector.ts";

const encoder = new TextEncoder();

function split(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((
    a,
    b,
  ) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const point of points) {
    chunks.push(bytes.slice(start, point));
    start = point;
  }
  chunks.push(bytes.slice(start));
  return chunks;
}

async function* from(chunks: Uint8Array[]) {
  yield* chunks;
}

const arbKey = fc.constantFrom(
  "a",
  "b",
  "c",
  "0",
  "1",
  "é",
  "__proto__",
  "\uFEFFa",
);
const arbJson = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string({ unit: "binary", maxLength: 6 }),
    fc.string({ unit: "binary", maxLength: 4 }).map((t) => `\uFEFF${t}`),
    fc.double(),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    tie("object"),
    tie("array"),
  ),
  object: fc.dictionary(arbKey, tie("value"), { maxKeys: 4 }),
  array: fc.array(tie("value"), { maxLength: 4 }),
}));
const arbPath = fc.array(
  fc.oneof(arbKey, fc.constant("*")),
  { minLength: 1, maxLength: 3 },
).map((keys) =>
  keys.map((k) => k === "*" ? "[*]" : `[${JSON.stringify(k)}]`).join("")
);
const arbCuts = fc.array(fc.nat(), { maxLength: 12 });

Deno.test("projectJson of everything: equals JSON.parse for any document split anywhere", async () => {
  await fc.assert(
    fc.asyncProperty(arbJson.value, arbCuts, async (value, cuts) => {
      const text = JSON.stringify(value);
      const { value: built } = await projectJson(
        from(split(encoder.encode(text), cuts)),
        ContentProjection.everything(),
      );
      assertEquals(built, JSON.parse(text));
    }),
  );
});

Deno.test("projectJson: equals pruning JSON.parse with the same paths", async () => {
  await fc.assert(
    fc.asyncProperty(
      arbJson.object,
      fc.array(arbPath, { minLength: 1, maxLength: 3 }),
      arbCuts,
      async (value, paths, cuts) => {
        const text = JSON.stringify(value);
        const projection = ContentProjection.of(paths);
        const { value: built } = await projectJson(
          from(split(encoder.encode(text), cuts)),
          projection,
        );
        assertEquals(built, pruneValue(JSON.parse(text), projection.root));
      },
    ),
  );
});

Deno.test("iterateJsonArray: yields exactly the array JSON.parse finds at the path", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbJson.value, { maxLength: 5 }),
      arbJson.object,
      arbCuts,
      async (items, rest, cuts) => {
        const text = JSON.stringify({ ...rest, target: items });
        const out: unknown[] = [];
        for await (
          const item of iterateJsonArray(
            from(split(encoder.encode(text), cuts)),
            "target",
          )
        ) out.push(item);
        assertEquals(out, JSON.parse(text).target);
      },
    ),
  );
});

Deno.test("projectJson of everything: refuses input exactly when JSON.parse does", async () => {
  await fc.assert(
    fc.asyncProperty(
      arbJson.value,
      fc.nat(),
      fc.constantFrom("", "x", ",", "]", "}", '"', "\\", "0", "-", " "),
      arbCuts,
      async (value, at, insert, cuts) => {
        const text = JSON.stringify(value);
        const i = at % (text.length + 1);
        const mutated = text.slice(0, i) + insert + text.slice(i + 1);
        const bytes = encoder.encode(mutated);
        let expected: unknown;
        let expectedError = false;
        try {
          expected = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          expectedError = true;
        }
        let built: unknown;
        let builtError = false;
        try {
          built = (await projectJson(
            from(split(bytes, cuts)),
            ContentProjection.everything(),
          )).value;
          if (bytes.length === 0) builtError = true;
        } catch {
          builtError = true;
        }
        assertEquals(builtError, expectedError, mutated);
        if (!expectedError) assertEquals(built, expected);
      },
    ),
  );
});
