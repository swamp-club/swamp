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
import { parseShardSelection, shardFiles } from "./test_shard_files.ts";

const FILES = [
  "integration/big_test.ts",
  "integration/mid_test.ts",
  "src/a_test.ts",
  "src/b_test.ts",
  "src/c_test.ts",
  "src/d_test.ts",
  "src/e_test.ts",
];
const WEIGHTS = { "integration/big_test.ts": 90, "integration/mid_test.ts": 40 };

Deno.test("parseShardSelection: reads <index>/<count>", () => {
  assertEquals(parseShardSelection(["2/3"]), { index: 2, count: 3 });
  assertEquals(parseShardSelection(["1/1"]), { index: 1, count: 1 });
});

Deno.test("parseShardSelection: refuses an index outside 1..count or a malformed argument", () => {
  for (
    const args of [
      [],
      ["0/3"],
      ["4/3"],
      ["1/0"],
      ["2"],
      ["1.5/3"],
      ["-1/3"],
      ["1/3", "2/3"],
      ["a/b"],
    ]
  ) {
    assertThrows(() => parseShardSelection(args), Error, "<index>/<count>");
  }
});

Deno.test("shardFiles: the shards are disjoint and together hold every file", () => {
  const count = 3;
  const shards = Array.from(
    { length: count },
    (_, i) => shardFiles(FILES, WEIGHTS, { index: i + 1, count }),
  );
  const all = shards.flat();
  assertEquals(all.length, new Set(all).size, "no file is in two shards");
  assertEquals([...all].sort(), [...FILES].sort());
});

Deno.test("shardFiles: the same inputs give the same shard in any order", () => {
  const selection = { index: 2, count: 3 };
  assertEquals(
    shardFiles(FILES, WEIGHTS, selection),
    shardFiles([...FILES].reverse(), WEIGHTS, selection),
  );
});

Deno.test("shardFiles: refuses a shard left with no files", () => {
  assertThrows(
    () => shardFiles(["src/a_test.ts"], {}, { index: 2, count: 2 }),
    Error,
    "shard 2/2 has no test files",
  );
});
