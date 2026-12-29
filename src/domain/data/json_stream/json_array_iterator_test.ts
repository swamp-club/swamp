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

import { assertEquals, assertRejects } from "@std/assert";
import { UserError } from "../../errors.ts";
import { iterateJsonArray } from "./json_array_iterator.ts";
import { JsonSyntaxError } from "./json_tokenizer.ts";

const encoder = new TextEncoder();

function chunked(text: string, size: number) {
  const bytes = encoder.encode(text);
  const counter = { pulled: 0 };
  async function* gen() {
    for (let i = 0; i < bytes.length; i += size) {
      counter.pulled++;
      yield bytes.slice(i, i + size);
    }
  }
  return { chunks: gen(), counter };
}

async function collect(text: string, path: string, size = 3) {
  const out: unknown[] = [];
  for await (const item of iterateJsonArray(chunked(text, size).chunks, path)) {
    out.push(item);
  }
  return out;
}

Deno.test("iterateJsonArray: yields each element of the array at the path", async () => {
  const doc = { a: 1, outer: { list: [{ id: 1 }, [2, 3], "s", null] }, z: [9] };
  assertEquals(
    await collect(JSON.stringify(doc), "outer.list"),
    doc.outer.list,
  );
  assertEquals(await collect(JSON.stringify(doc), "z", 1), [9]);
});

Deno.test("iterateJsonArray: follows indexes into nested arrays", async () => {
  assertEquals(await collect('{"m":[[1],[2,3]]}', "m[1]"), [2, 3]);
});

Deno.test("iterateJsonArray: a missing path yields nothing", async () => {
  assertEquals(await collect('{"a":{"b":1}}', "a.c"), []);
  assertEquals(await collect('{"a":5}', "a.b"), []);
});

Deno.test("iterateJsonArray: refuses a path that holds something other than an array", async () => {
  await assertRejects(
    () => collect('{"a":{"b":1}}', "a"),
    UserError,
    "not an array",
  );
  await assertRejects(
    () => collect('{"a":null}', "a"),
    UserError,
    "not an array",
  );
});

Deno.test("iterateJsonArray: refuses a wildcard path and a duplicated target", async () => {
  await assertRejects(() => collect('{"a":[]}', "a[*]"), UserError);
  await assertRejects(
    () => collect('{"a":[1],"a":[2]}', "a"),
    UserError,
    "more than once",
  );
});

Deno.test("iterateJsonArray: yields an element before reading the rest of the input", async () => {
  const items = Array.from(
    { length: 100 },
    (_, i) => ({ id: i, pad: "x".repeat(50) }),
  );
  const text = JSON.stringify({ items });
  const { chunks, counter } = chunked(text, 16);
  const totalChunks = Math.ceil(encoder.encode(text).length / 16);
  const iterator = iterateJsonArray(chunks, "items");
  const first = await iterator.next();
  assertEquals(first.value, items[0]);
  assertEquals(counter.pulled < totalChunks / 10, true);
  await iterator.return(undefined);
});

Deno.test("iterateJsonArray: invalid JSON after the array still fails the iteration", async () => {
  await assertRejects(() => collect('{"a":[1,2],"b":}', "a"), JsonSyntaxError);
});

Deno.test("iterateJsonArray: a document given as one chunk is still built as it is consumed", async () => {
  const list = Array.from({ length: 5000 }, (_, id) => ({
    id,
    text: "x".repeat(100),
  }));
  const text = JSON.stringify({ list });
  const stats = { valuesBuilt: 0 };
  let seen = 0;
  for await (
    const item of iterateJsonArray(
      chunked(text, text.length).chunks,
      "list",
      { stats },
    )
  ) {
    if (seen === 0) assertEquals(stats.valuesBuilt < list.length, true);
    assertEquals(item, list[seen++]);
  }
  assertEquals(seen, list.length);
});

Deno.test("iterateJsonArray: long text at the path is checked before it is all read", async () => {
  const { chunks, counter } = chunked(
    JSON.stringify({ log: "x".repeat(10_000) }),
    100,
  );
  await assertRejects(
    async () => {
      const items = iterateJsonArray(chunks, "log", {
        watch: {
          stepBytes: 1000,
          onGrowth: () => {
            throw new Error("no room");
          },
        },
      });
      for await (const _ of items) {
        // drain
      }
    },
    Error,
    "no room",
  );
  assertEquals(counter.pulled < 50, true);
});
