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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  extractJsonStringAttribute,
  JsonStringAttributeExtractor,
  JsonStringExtractionError,
} from "./json_string_extractor.ts";

const encoder = new TextEncoder();

function extractAll(
  bytes: Uint8Array,
  chunkSize = bytes.length || 1,
  maxSliceUnits?: number,
): string[] {
  const extractor = new JsonStringAttributeExtractor("stdout", {
    maxSliceUnits,
  });
  const slices: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    slices.push(...extractor.push(bytes.subarray(i, i + chunkSize)));
  }
  slices.push(...extractor.finish());
  return slices;
}

function extract(text: string, chunkSize?: number): string {
  return extractAll(encoder.encode(text), chunkSize).join("");
}

function failure(text: string): string {
  const error = assertThrows(
    () => extract(text),
    JsonStringExtractionError,
  );
  return error.reason;
}

Deno.test("JsonStringAttributeExtractor: reads the attribute past decoys in other keys and strings", () => {
  const text = JSON.stringify({
    command: 'echo "stdout": "fake"',
    'x"stdout":': "y",
    nested: { stdout: "inner", list: ["stdout", { stdout: 1 }] },
    stdout: "the real one",
    stderr: "\"stdout\": 'no'",
  });
  assertEquals(extract(text), "the real one");
  assertEquals(extract(text, 1), "the real one");
});

Deno.test("JsonStringAttributeExtractor: unescapes every JSON escape, a key spelled with escapes included", () => {
  const text =
    '{"st\\u0064out": "a\\"b\\\\c\\/d\\be\\ff\\ng\\rh\\ti\\u00e9\\ud83d\\ude00"}';
  assertEquals(extract(text), JSON.parse(text).stdout);
  for (let size = 1; size < 8; size++) {
    assertEquals(extract(text, size), JSON.parse(text).stdout);
  }
});

Deno.test("JsonStringAttributeExtractor: a multi-byte character split across chunks decodes whole", () => {
  const text = JSON.stringify({ stdout: "é😀中" });
  assertEquals(extract(text, 1), "é😀中");
});

Deno.test("JsonStringAttributeExtractor: slices stay within the bound and never split a surrogate pair", () => {
  const value = "😀".repeat(50) + "a" + "😀".repeat(50);
  const bytes = encoder.encode(JSON.stringify({ stdout: value }));
  for (const max of [2, 3, 5, 16]) {
    const slices = extractAll(bytes, 7, max);
    assertEquals(slices.join(""), value);
    for (const slice of slices) {
      assertEquals(slice.length <= max, true);
      const last = slice.charCodeAt(slice.length - 1);
      assertEquals(last >= 0xd800 && last <= 0xdbff, false);
    }
  }
});

Deno.test("JsonStringAttributeExtractor: an empty string is found and yields nothing", () => {
  assertEquals(extract('{"stdout":""}'), "");
});

Deno.test("JsonStringAttributeExtractor: refuses a missing, non-string or repeated attribute", () => {
  assertEquals(failure('{"stderr":"x"}'), "missing");
  assertEquals(failure('{"nested":{"stdout":"x"}}'), "missing");
  assertEquals(failure('{"stdout":1}'), "not-a-string");
  assertEquals(failure('{"stdout":null}'), "not-a-string");
  assertEquals(failure('{"stdout":["x"]}'), "not-a-string");
  assertEquals(failure('{"stdout":"a","stdout":"b"}'), "duplicate");
});

Deno.test("JsonStringAttributeExtractor: refuses malformed JSON", () => {
  const cases = [
    "",
    "[]",
    '"stdout"',
    '{"stdout":"x"',
    '{"stdout":"x"}}',
    '{"stdout":"x"} 1',
    '{"stdout":"x",}',
    '{"stdout" "x"}',
    '{"stdout":"x" "a":1}',
    '{"stdout":"a\nb"}',
    '{"stdout":"\\x"}',
    '{"stdout":"\\u12g4"}',
    '{"a":01,"stdout":"x"}',
    '{"a":-,"stdout":"x"}',
    '{"a":1.,"stdout":"x"}',
    '{"a":1e,"stdout":"x"}',
    '{"a":tru,"stdout":"x"}',
    '{"a":[1,],"stdout":"x"}',
    '{"a":[1}],"stdout":"x"}',
    '{"a":{"b":1],"stdout":"x"}',
    '\ufeff{"stdout":"x"}',
  ];
  for (const text of cases) {
    assertEquals(failure(text), "malformed", text);
  }
});

Deno.test("JsonStringAttributeExtractor: accepts every JSON value shape around the attribute", () => {
  const text =
    ' {"a":-0.5e+10,"b":[true,false,null,{},[],0,12,1.25E-3],"c":{"d":"e"},"stdout":"ok"}\n';
  assertEquals(extract(text), "ok");
});

Deno.test("JsonStringAttributeExtractor: invalid UTF-8 is malformed", () => {
  const bytes = new Uint8Array([
    ...encoder.encode('{"stdout":"'),
    0xff,
    ...encoder.encode('"}'),
  ]);
  const error = assertThrows(
    () => extractAll(bytes),
    JsonStringExtractionError,
  );
  assertEquals(error.reason, "malformed");
});

Deno.test("extractJsonStringAttribute: yields from a stream and fails a malformed tail after the value", async () => {
  const good = ReadableStream.from([
    encoder.encode('{"stdout":"he'),
    encoder.encode('llo","x":1}'),
  ]);
  const slices: string[] = [];
  for await (const slice of extractJsonStringAttribute(good, "stdout")) {
    slices.push(slice);
  }
  assertEquals(slices.join(""), "hello");

  const bad = ReadableStream.from([encoder.encode('{"stdout":"hello","x":')]);
  const seen: string[] = [];
  await assertRejects(async () => {
    for await (const slice of extractJsonStringAttribute(bad, "stdout")) {
      seen.push(slice);
    }
  }, JsonStringExtractionError);
  assertEquals(seen.join(""), "hello");
});
