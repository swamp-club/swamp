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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { checkDataQueries } from "./data_query_check.ts";

Deno.test("checkDataQueries: reports the first literal query that fails, also in a branch no run takes", () => {
  assertStringIncludes(
    checkDataQueries(
      "false ? data.query('size > 1') : data.query('name == 5')",
    ) ?? "",
    "Invalid query predicate: no such overload: string == int",
  );
  assertStringIncludes(
    checkDataQueries("data.query('model(\"m\")')") ?? "",
    "model() is only available in swamp data query",
  );
});

Deno.test("checkDataQueries: reports nothing for text that does not parse or an expression without a query", () => {
  for (const expression of ["data.query('name == 5'", "inputs.(", "1 + 1"]) {
    assertEquals(checkDataQueries(expression), undefined, expression);
  }
});
