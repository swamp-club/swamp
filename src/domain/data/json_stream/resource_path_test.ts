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
import { UserError } from "../../errors.ts";
import { ResourcePath, WILDCARD } from "./resource_path.ts";

Deno.test("ResourcePath.parse: reads keys, indexes, wildcards and quoted keys", () => {
  const path = ResourcePath.parse('a.b[0][*]["dotted.key"].c');
  assertEquals(path.segments, [
    { kind: "key", key: "a" },
    { kind: "key", key: "b" },
    { kind: "index", index: 0 },
    { kind: "wildcard" },
    { kind: "key", key: "dotted.key" },
    { kind: "key", key: "c" },
  ]);
  assertEquals(path.memberKeys(), ["a", "b", "0", WILDCARD, "dotted.key", "c"]);
  assertEquals(path.hasWildcard, true);
});

Deno.test("ResourcePath.parse: a path may start with a bracket", () => {
  assertEquals(ResourcePath.parse('["a b"].c').memberKeys(), ["a b", "c"]);
  assertEquals(ResourcePath.parse("[2]").memberKeys(), ["2"]);
});

Deno.test("ResourcePath.parse: refuses malformed paths", () => {
  for (
    const text of [
      "",
      ".a",
      "a.",
      "a..b",
      "a[",
      "a[]",
      "a[01]",
      "a[-1]",
      "a[x]",
      "a b",
      'a["unterminated]',
      "a]",
      "a[*",
      'a["\\q"]',
    ]
  ) {
    assertThrows(() => ResourcePath.parse(text), UserError, undefined, text);
  }
});

Deno.test("ResourcePath.toString: quotes keys a bare key cannot spell", () => {
  assertEquals(
    ResourcePath.fromSegments([
      { kind: "key", key: "a.b" },
      { kind: "key", key: "" },
      { kind: "index", index: 3 },
      { kind: "wildcard" },
      { kind: "key", key: "plain" },
    ]).toString(),
    '["a.b"][""][3][*].plain',
  );
});

Deno.test("ResourcePath.fromSegments: refuses an empty path and a bad index", () => {
  assertThrows(() => ResourcePath.fromSegments([]), UserError);
  assertThrows(
    () => ResourcePath.fromSegments([{ kind: "index", index: -1 }]),
    UserError,
  );
  assertThrows(
    () => ResourcePath.fromSegments([{ kind: "index", index: 1.5 }]),
    UserError,
  );
});

Deno.test("ResourcePath.equals: compares by value", () => {
  assertEquals(
    ResourcePath.parse('a["b"]').equals(ResourcePath.parse("a.b")),
    true,
  );
  assertEquals(
    ResourcePath.parse("a[0]").equals(ResourcePath.parse("a[1]")),
    false,
  );
});

Deno.test("ResourcePath.parse: refuses a value that is not a string", () => {
  assertThrows(
    () => ResourcePath.parse(5 as unknown as string),
    UserError,
    "must be a string",
  );
});
