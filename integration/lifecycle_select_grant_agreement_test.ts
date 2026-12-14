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
import { lifecycleSelectMatches } from "../src/domain/models/lifecycle.ts";
import { resourceSelectorMatches } from "../src/domain/access/resource_selector.ts";

// a select's name follows the grant pattern rules; the two implementations
// live in contexts that cannot import each other, so this table keeps them one
const CASES: Array<[pattern: string, name: string]> = [
  ["prod-db", "prod-db"],
  ["prod-db", "prod-db2"],
  ["prod-db", "prod"],
  ["prod-*", "prod-db"],
  ["prod-*", "prod-"],
  ["prod-*", "prod"],
  ["prod-*", "dev-db"],
  ["*", "anything"],
  ["*", ""],
  ["*-db", "prod-db"],
  ["*-db", "*-db"],
  ["p*d", "prod"],
  ["p*d", "p*d"],
  ["a**", "a*b"],
  ["a**", "ab"],
  ["web.prod", "web.prod"],
  ["web.*", "web.prod"],
  ["@acme/*", "@acme/x"],
];

Deno.test("lifecycle select names and grant patterns agree on every case of a shared table", () => {
  for (const [pattern, name] of CASES) {
    assertEquals(
      lifecycleSelectMatches({ name: pattern }, { name, tags: {} }),
      resourceSelectorMatches({ kind: "model", pattern }, name),
      `${pattern} against ${name}`,
    );
  }
});
