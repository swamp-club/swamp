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

import { assertEquals, assertThrows } from "@std/assert";
import { ContentProjection } from "./content_projection.ts";
import { projectJson } from "./json_projector.ts";
import {
  type JsonEventHandler,
  JsonSyntaxError,
  JsonTokenizer,
} from "./json_tokenizer.ts";

const encoder = new TextEncoder();

async function* bytesOf(input: Uint8Array, size = 1) {
  for (let i = 0; i < input.length; i += size) yield input.slice(i, i + size);
}

async function parse(text: string | Uint8Array, size = 1, maxDepth?: number) {
  const bytes = typeof text === "string" ? encoder.encode(text) : text;
  return (await projectJson(
    bytesOf(bytes, size),
    ContentProjection.everything(),
    { maxDepth },
  )).value;
}

Deno.test("JsonTokenizer: reads every JSON form a byte at a time", async () => {
  const text =
    '{"s":"a\\"b\\\\c\\/\\b\\f\\n\\r\\t\\u00e9\\ud83d\\ude00","n":[0,-0,1.5,-2e10,3E-2,1e+2],"l":[true,false,null],"o":{},"a":[]}';
  assertEquals(await parse(text), JSON.parse(text));
});

Deno.test("JsonTokenizer: decodes multi-byte UTF-8 split across chunks", async () => {
  const text = JSON.stringify({ k: "é😀中", "ключ": "значение" });
  for (const size of [1, 2, 3, 5]) {
    assertEquals(await parse(text, size), JSON.parse(text));
  }
});

Deno.test("JsonTokenizer: matches decode-then-parse for invalid UTF-8 inside a string", async () => {
  const bytes = new Uint8Array([0x22, 0x61, 0xff, 0xe2, 0x82, 0x62, 0x22]);
  assertEquals(
    await parse(bytes),
    JSON.parse(new TextDecoder().decode(bytes)),
  );
});

Deno.test("JsonTokenizer: skips a leading BOM, as TextDecoder does", async () => {
  const bytes = new Uint8Array([
    0xef,
    0xbb,
    0xbf,
    ...encoder.encode('{"a":1}'),
  ]);
  assertEquals(await parse(bytes), { a: 1 });
  await assertRejectsSyntax(new Uint8Array([0xef, 0xbb, 0x7b, 0x7d]));
});

Deno.test("JsonTokenizer: keeps a U+FEFF that starts a string, follows an escape or starts a key", async () => {
  const text = JSON.stringify({
    csv: "\uFEFFa,b",
    escaped: "\n\uFEFFx",
    "\uFEFFid": 1,
    id: 2,
  });
  for (const size of [1, 2, 3, 64]) {
    assertEquals(await parse(text, size), JSON.parse(text));
  }
  const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
  const withDocumentBom = new Uint8Array([...bom, ...encoder.encode(text)]);
  assertEquals(await parse(withDocumentBom), JSON.parse(text));
});

Deno.test("JsonTokenizer: a later duplicate key wins and __proto__ stays an own member", async () => {
  const text = '{"a":{"x":1},"__proto__":{"p":1},"a":2}';
  const value = await parse(text) as Record<string, unknown>;
  assertEquals(value, JSON.parse(text));
  assertEquals(Object.keys(value), ["a", "__proto__"]);
  assertEquals(Object.getPrototypeOf(value), Object.prototype);
});

async function assertRejectsSyntax(input: string | Uint8Array) {
  let error: unknown;
  try {
    await parse(input);
  } catch (e) {
    error = e;
  }
  if (!(error instanceof JsonSyntaxError)) {
    throw new Error(`expected a JsonSyntaxError for ${String(input)}`);
  }
  return error;
}

Deno.test("JsonTokenizer: refuses what JSON.parse refuses", async () => {
  for (
    const text of [
      " ",
      "{",
      "[1,]",
      '{"a":1,}',
      "{a:1}",
      "01",
      "1.",
      ".5",
      "-",
      "1e",
      "+1",
      "tru",
      "nul",
      "[1 2]",
      '"\u0001"',
      '"\\x"',
      '"\\u12g4"',
      '"unterminated',
      "{}{}",
      "[}",
      "NaN",
      "'a'",
    ]
  ) {
    await assertRejectsSyntax(text);
  }
});

Deno.test("JsonTokenizer: an error names the byte offset", async () => {
  const error = await assertRejectsSyntax('{"a": x}');
  assertEquals(error.offset, 6);
});

Deno.test("JsonTokenizer: refuses nesting past the depth limit", async () => {
  assertEquals(await parse("[[[1]]]", 1, 3), [[[1]]]);
  let error: unknown;
  try {
    await parse("[[[[1]]]]", 1, 3);
  } catch (e) {
    error = e;
  }
  assertEquals(error instanceof JsonSyntaxError, true);
});

Deno.test("JsonTokenizer: a skipped value is still checked and never reported", () => {
  const events: string[] = [];
  let depth = 0;
  const handler: JsonEventHandler = {
    keep: () => depth === 0,
    key: (k) => events.push(`key ${k}`),
    startObject: () => {
      depth++;
      events.push("{");
    },
    endObject: () => {
      depth--;
      events.push("}");
    },
    startArray: () => events.push("["),
    endArray: () => events.push("]"),
    scalar: (v) => events.push(`scalar ${v}`),
  };
  const tokenizer = new JsonTokenizer(handler);
  tokenizer.write(encoder.encode('{"a":{"deep":["x"]},"b":"\\u00e9"}'));
  tokenizer.end();
  assertEquals(events, ["{", "key a", "key b", "}"]);

  const bad = new JsonTokenizer(handler);
  depth = 0;
  assertThrows(
    () => bad.write(encoder.encode('{"a":[01]}')),
    JsonSyntaxError,
  );
});

Deno.test("JsonTokenizer: a string is decoded once however many escapes it holds, and its cost counts both copies", () => {
  const value = 'say "hi"\n'.repeat(500);
  const input = encoder.encode(JSON.stringify([value]));
  const costs: number[] = [];
  let held = 0;
  let seen: unknown;
  const tokenizer = new JsonTokenizer({
    keep: () => true,
    buffering: (bytes) => held = bytes,
    decoding: (bytes) => costs.push(bytes),
    key: () => {},
    startObject: () => {},
    endObject: () => {},
    startArray: () => {},
    endArray: () => {},
    scalar: (text) => seen = text,
  });
  for (let i = 0; i < input.length; i += 7) {
    tokenizer.write(input.subarray(i, i + 7));
  }
  tokenizer.end();
  assertEquals(seen, value);
  // the brackets and quotes are not part of the string
  assertEquals(costs, [2 * (input.length - 4)]);
  assertEquals(held > costs[0] - 20 && held <= costs[0], true);
});

Deno.test("JsonTokenizer: escapes split at any byte decode as JSON.parse does", async () => {
  const input =
    '{"k\\u0041\\n":"\\ud83d\\ude00 \\ud83d 漢\\"\\\\ é\\u2028\\/"}';
  for (let size = 1; size <= input.length; size++) {
    assertEquals(await parse(input, size), JSON.parse(input));
  }
});
