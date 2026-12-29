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
import { JsonStringAttributeExtractor } from "./json_string_extractor.ts";

const DECOYS = [
  '"stdout":',
  '"stdout": "fake"',
  "stdout",
  "\\",
  '\\"',
  "{",
  "}",
  "[",
  "]",
];

const unit = fc.oneof(
  { weight: 4, arbitrary: fc.fullUnicode() },
  { weight: 2, arbitrary: fc.char16bits() },
  {
    weight: 1,
    arbitrary: fc.integer({ min: 0, max: 0x1f }).map((c) =>
      String.fromCharCode(c)
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom('"', "\\", "/", "\u2028") },
);

const text = fc.oneof(
  fc.string({ unit, maxLength: 64 }),
  fc.constantFrom(...DECOYS),
);

// repeated blocks make a value many slices long without a slow generator
const longStdout = fc.tuple(
  fc.array(fc.string({ unit, maxLength: 200 }), { maxLength: 6 }),
  fc.integer({ min: 1, max: 40 }),
).map(([blocks, times]) => blocks.join("").repeat(times));

const otherValue = fc.oneof(
  fc.jsonValue({ maxDepth: 3 }),
  text,
  fc.dictionary(fc.constantFrom(...DECOYS, "stdout"), text, { maxKeys: 3 }),
  fc.array(text, { maxLength: 3 }),
);

const document = fc.record({
  others: fc.dictionary(
    fc.oneof(text, fc.constantFrom(...DECOYS)).filter((k) => k !== "stdout"),
    otherValue,
    { maxKeys: 6 },
  ),
  position: fc.nat(),
  stdout: longStdout,
  indent: fc.constantFrom(undefined, 0, 1, 2, "\t"),
  escapeNonAscii: fc.boolean(),
});

function serialize(
  doc: {
    others: Record<string, unknown>;
    position: number;
    stdout: string;
    indent: number | string | undefined;
    escapeNonAscii: boolean;
  },
): string {
  const entries = Object.entries(doc.others);
  entries.splice(doc.position % (entries.length + 1), 0, [
    "stdout",
    doc.stdout,
  ]);
  const json = JSON.stringify(Object.fromEntries(entries), null, doc.indent);
  // outside strings JSON.stringify writes only ASCII, so this escapes inside
  // strings alone, splitting surrogate pairs into two \u escapes
  return doc.escapeNonAscii
    ? json.replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
    : json;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function chunks(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))]
    .sort((a, b) => a - b);
  const out: Uint8Array[] = [];
  let start = 0;
  for (const point of [...points, bytes.length]) {
    out.push(bytes.subarray(start, point));
    start = point;
  }
  return out;
}

Deno.test("JsonStringAttributeExtractor: equals JSON.parse for any object, chunking and slice bound, within the bound", () => {
  fc.assert(
    fc.property(
      document,
      fc.array(fc.nat(), { maxLength: 40 }),
      fc.integer({ min: 2, max: 64 }),
      (doc, cuts, maxSliceUnits) => {
        const json = serialize(doc);
        const bytes = new TextEncoder().encode(json);
        const extractor = new JsonStringAttributeExtractor("stdout", {
          maxSliceUnits,
        });
        const slices: string[] = [];
        for (const chunk of chunks(bytes, cuts)) {
          slices.push(...extractor.push(chunk));
          assert(extractor.heldUnits <= maxSliceUnits);
        }
        slices.push(...extractor.finish());

        assertEquals(slices.join(""), JSON.parse(json).stdout);
        slices.forEach((slice, i) => {
          assert(slice.length > 0 && slice.length <= maxSliceUnits);
          if (i < slices.length - 1) {
            assert(
              !(isHighSurrogate(slice.charCodeAt(slice.length - 1)) &&
                isLowSurrogate(slices[i + 1].charCodeAt(0))),
              "a surrogate pair split across slices",
            );
          }
        });
      },
    ),
    { numRuns: 300 },
  );
});

Deno.test("JsonStringAttributeExtractor: a large value read in chunks is never held beyond one slice", () => {
  const stdout = "line of output é😀\n".repeat(200_000);
  const bytes = new TextEncoder().encode(
    JSON.stringify({ command: '"stdout":', stdout, stderr: "" }),
  );
  const maxSliceUnits = 64 * 1024;
  const extractor = new JsonStringAttributeExtractor("stdout", {
    maxSliceUnits,
  });
  let joinedLength = 0;
  let largestSlice = 0;
  let largestHeld = 0;
  let matches = true;
  const check = (slices: string[]) => {
    for (const slice of slices) {
      matches &&= stdout.startsWith(slice, joinedLength);
      joinedLength += slice.length;
      largestSlice = Math.max(largestSlice, slice.length);
    }
  };
  for (let i = 0; i < bytes.length; i += 65536) {
    check(extractor.push(bytes.subarray(i, i + 65536)));
    largestHeld = Math.max(largestHeld, extractor.heldUnits);
  }
  check(extractor.finish());
  assert(matches);
  assertEquals(joinedLength, stdout.length);
  assert(largestSlice <= maxSliceUnits);
  assert(largestHeld <= maxSliceUnits);
});
