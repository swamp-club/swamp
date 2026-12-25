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
import { unlistedMethods } from "./method_listing_gap.ts";

function model(prelude: string[], methods: string[]): string {
  return [
    ...prelude,
    "export const model = {",
    '  type: "@acme/thing",',
    '  version: "2026.12.02.1",',
    "  methods: {",
    ...methods.map((line) => `    ${line}`),
    "  },",
    "};",
  ].join("\n");
}

Deno.test("unlistedMethods: inline and same-file methods leave no gap", () => {
  assertEquals(
    unlistedMethods(model(
      ['const SHARED = { description: "Shared" };'],
      ['run: { description: "Run" },', "shared: SHARED,"],
    )),
    null,
  );
});

Deno.test("unlistedMethods: names imported methods as bare and unread spreads as omitted", () => {
  assertEquals(
    unlistedMethods(model(
      ['import { remote, more } from "./_lib/shared.ts";'],
      [
        "remote,",
        "aliased: remote,",
        "...more,",
        'run: { description: "Run" },',
      ],
    )),
    {
      bare: ["remote", "aliased"],
      omitted: ["...more"],
      arguments: [],
      overLimit: [],
    },
  );
});

Deno.test("unlistedMethods: an unread key redefined later in the block is not reported", () => {
  assertEquals(
    unlistedMethods(model(
      ['import { remote } from "./_lib/shared.ts";'],
      ["status: remote,", 'status: { description: "Status" },'],
    )),
    null,
  );
});

Deno.test("unlistedMethods: reads a model extension's methods array", () => {
  assertEquals(
    unlistedMethods([
      'import { remote } from "./_lib/shared.ts";',
      "export const extension = {",
      '  type: "@acme/base",',
      '  methods: [{ remote, local: { description: "Local" } }],',
      "};",
    ].join("\n")),
    { bare: ["remote"], omitted: [], arguments: [], overLimit: [] },
  );
});

Deno.test("unlistedMethods: an argument push cannot read is a gap of its method", () => {
  assertEquals(
    unlistedMethods(model(
      ['import { Name } from "./_lib/shared.ts";'],
      ['run: { description: "Run", arguments: z.object({ name: Name }) },'],
    )),
    {
      bare: [],
      omitted: [],
      arguments: [{
        method: "run",
        untyped: ["name"],
        undescribed: [],
        unread: [],
        approximate: [],
        overLimit: [],
      }],
      overLimit: [],
    },
  );
});

Deno.test("unlistedMethods: a file the catalog does not list has no gap", () => {
  assertEquals(
    unlistedMethods(
      'import { remote } from "./x.ts";\nexport const helper = { methods: { remote } };',
    ),
    null,
  );
});
