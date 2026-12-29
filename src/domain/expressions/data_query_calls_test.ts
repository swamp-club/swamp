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
import { dataQueryCalls } from "./data_query_calls.ts";
import { analyzeVaultCalls } from "./vault_call_syntax.ts";

function callsIn(expression: string) {
  return dataQueryCalls(analyzeVaultCalls(expression).ast);
}

Deno.test("dataQueryCalls: finds each call wherever it is written, with its literal arguments", () => {
  assertEquals(callsIn('data.query("a", "b")'), [
    { predicate: "a", select: "b" },
  ]);
  for (
    const expression of [
      'size(data.query("a")) > 0',
      'data.query("a").map(r, r.name)',
      '[1].map(x, data.query("a"))',
      'inputs.f ? data.query("a") : []',
      '{"k": [data.query("a")]}',
      'cel.bind(rows, data.query("a"), rows.size())',
      '!has(data.query("a")[0].name)',
      '[1].map(data, data).size() + data.query("a").size()',
    ]
  ) {
    assertEquals(callsIn(expression).map((call) => call.predicate), ["a"]);
  }
  assertEquals(
    callsIn('data.query("a") == data.query("b")').map((c) => c.predicate),
    ["a", "b"],
  );
});

Deno.test("dataQueryCalls: leaves out an argument built at run time", () => {
  for (
    const argument of ['"a" + inputs.x', "inputs.x", "string(1)", "b'a'"]
  ) {
    assertEquals(callsIn(`data.query(${argument}, "b")`), [
      { predicate: undefined, select: "b" },
    ]);
    assertEquals(callsIn(`data.query("a", ${argument})`), [
      { predicate: "a", select: undefined },
    ]);
  }
});

Deno.test("dataQueryCalls: skips other accessors, text and a data that is a local name", () => {
  for (
    const expression of [
      'data.latest("a", "b")',
      'self.data.query("a")',
      "'data.query(\"a\")'",
      '[self].map(data, data.query("a"))',
      'cel.bind(data, self, data.query("a"))',
    ]
  ) {
    assertEquals(callsIn(expression), [], expression);
  }
});
