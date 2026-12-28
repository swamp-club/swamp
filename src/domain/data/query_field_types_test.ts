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
import { Environment } from "cel-js";
import { typedQueryEnvironment } from "./query_field_types.ts";

function queryEnvironment(): Environment {
  return new Environment({
    unlistedVariablesAreDyn: true,
    homogeneousAggregateLiterals: false,
  });
}

Deno.test("typedQueryEnvironment: accepts the null and number comparisons that evaluate on a record", () => {
  const typed = typedQueryEnvironment(queryEnvironment());
  for (
    const expression of [
      "name == null",
      "null != name",
      "size == null",
      "isLatest != null",
      "tags != null",
      "size == 5",
      "5 != size",
      "size == 5u",
      "size == 5.0",
      "size > 1 && size + 1.0 > 2.0",
      "version in [1, 2]",
      "int(size) % 2 == 1",
      "garbageCollection == 10 || garbageCollection == '30d'",
      "dyn(name) == 5",
    ]
  ) {
    assertEquals(typed.check(expression).valid, true, expression);
  }
});

Deno.test("typedQueryEnvironment: rejects a comparison across types", () => {
  const typed = typedQueryEnvironment(queryEnvironment());
  for (
    const expression of [
      "name == 5",
      "name != 5",
      "name in [1, 2]",
      "size == 'a'",
      "size > 'a'",
      "size in [5u]",
      "size % 2 == 1",
      "isLatest == 'true'",
      "tags.env == 5",
      "createdAt > timestamp('2020-01-01T00:00:00Z')",
    ]
  ) {
    assertEquals(typed.check(expression).valid, false, expression);
  }
});

Deno.test("typedQueryEnvironment: leaves the given environment as it was and refuses to evaluate", () => {
  const env = queryEnvironment();
  const typed = typedQueryEnvironment(env);
  assertEquals(typedQueryEnvironment(env), typed);
  assertEquals(env.check("name == 5").valid, true);
  assertEquals(env.parse("size == 5")({ size: 5 }), true);
  assertThrows(
    () => typed.parse("size == 5")({ size: 5 }),
    Error,
    "only checks expressions",
  );
});
