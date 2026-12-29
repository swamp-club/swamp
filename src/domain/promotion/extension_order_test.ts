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
import { extensionOrder } from "./extension_order.ts";

const CASES: [string, string[], Record<string, string[]>, string[]][] = [
  ["by name without dependencies", ["c", "a", "b"], {}, ["a", "b", "c"]],
  ["a dependency first", ["a", "b"], { a: ["b"] }, ["b", "a"]],
  [
    "a chain from its end",
    ["a", "b", "c"],
    { a: ["b"], b: ["c"] },
    ["c", "b", "a"],
  ],
  ["a cycle by name", ["b", "a"], { a: ["b"], b: ["a"] }, ["a", "b"]],
  [
    "what depends on a cycle after all of it",
    ["a", "b", "c"],
    { a: ["b"], b: ["c"], c: ["b"] },
    ["b", "c", "a"],
  ],
  [
    "what a cycle depends on before all of it",
    ["a", "b", "z"],
    { a: ["b"], b: ["a", "z"] },
    ["z", "a", "b"],
  ],
  ["one that depends on itself", ["a", "b"], { a: ["a"] }, ["a", "b"]],
  [
    "without a dependency that is not listed",
    ["a", "b"],
    { a: ["x"], x: ["b"] },
    ["a", "b"],
  ],
  ["each name once", ["a", "a"], {}, ["a"]],
  ["by code unit", ["@a/é", "@a/Z", "@a/b"], {}, ["@a/Z", "@a/b", "@a/é"]],
];

for (const [name, names, dependencies, expected] of CASES) {
  Deno.test(`extensionOrder: ${name}`, () => {
    assertEquals(
      extensionOrder(names, new Map(Object.entries(dependencies))),
      expected,
    );
  });
}

Deno.test("extensionOrder: a name like an object member is a name", () => {
  assertEquals(
    extensionOrder(["constructor", "a"], new Map([["a", ["constructor"]]])),
    ["constructor", "a"],
  );
});
