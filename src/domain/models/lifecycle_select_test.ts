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
import fc from "fast-check";
import { lifecycleSelectMatches } from "./lifecycle.ts";

const def = (name: string, tags: Record<string, string> = {}) => ({
  name,
  tags,
});

Deno.test("lifecycleSelectMatches: no select matches every definition", () => {
  assertEquals(lifecycleSelectMatches(undefined, def("anything")), true);
  assertEquals(lifecycleSelectMatches({}, def("anything", { a: "b" })), true);
});

Deno.test("lifecycleSelectMatches: a name matches exactly, by a trailing * prefix, or * for all", () => {
  assertEquals(
    lifecycleSelectMatches({ name: "prod-db" }, def("prod-db")),
    true,
  );
  assertEquals(
    lifecycleSelectMatches({ name: "prod-db" }, def("prod-db2")),
    false,
  );
  assertEquals(
    lifecycleSelectMatches({ name: "prod-*" }, def("prod-db")),
    true,
  );
  assertEquals(lifecycleSelectMatches({ name: "prod-*" }, def("prod-")), true);
  assertEquals(
    lifecycleSelectMatches({ name: "prod-*" }, def("dev-db")),
    false,
  );
  assertEquals(lifecycleSelectMatches({ name: "*" }, def("x")), true);
  // only a trailing * is a pattern, as in grants
  assertEquals(lifecycleSelectMatches({ name: "*-db" }, def("prod-db")), false);
  assertEquals(lifecycleSelectMatches({ name: "p*d" }, def("prod")), false);
});

Deno.test("lifecycleSelectMatches: every listed tag must be present with its value; others are ignored", () => {
  const tagged = def("x", { env: "prod", team: "a" });
  assertEquals(lifecycleSelectMatches({ tags: { env: "prod" } }, tagged), true);
  assertEquals(
    lifecycleSelectMatches({ tags: { env: "prod", team: "a" } }, tagged),
    true,
  );
  assertEquals(lifecycleSelectMatches({ tags: { env: "dev" } }, tagged), false);
  assertEquals(
    lifecycleSelectMatches({ tags: { region: "eu" } }, tagged),
    false,
  );
  // an inherited name is not a tag the definition has
  assertEquals(
    lifecycleSelectMatches({ tags: { constructor: "x" } }, def("x")),
    false,
  );
});

Deno.test("lifecycleSelectMatches: with a name and tags, both must match", () => {
  const select = { name: "prod-*", tags: { env: "prod" } };
  assertEquals(
    lifecycleSelectMatches(select, def("prod-a", { env: "prod" })),
    true,
  );
  assertEquals(
    lifecycleSelectMatches(select, def("prod-a", { env: "dev" })),
    false,
  );
  assertEquals(
    lifecycleSelectMatches(select, def("dev-a", { env: "prod" })),
    false,
  );
});

const arbName = fc.stringMatching(/^[a-z0-9-]{0,8}$/);
const arbTags = fc.dictionary(
  fc.stringMatching(/^[a-z]{1,4}$/),
  fc.stringMatching(/^[a-z]{0,4}$/),
  { maxKeys: 4 },
);

Deno.test("lifecycleSelectMatches property: a select of tags matches exactly when they are a subset of the definition's", () => {
  fc.assert(
    fc.property(arbName, arbTags, arbTags, (name, mine, wanted) => {
      const expected = Object.entries(wanted).every(([k, v]) =>
        Object.hasOwn(mine, k) && mine[k] === v
      );
      assertEquals(
        lifecycleSelectMatches({ tags: wanted }, def(name, mine)),
        expected,
      );
    }),
    { numRuns: 500 },
  );
});

Deno.test("lifecycleSelectMatches property: a name select is exact, or a prefix when it ends in *", () => {
  fc.assert(
    fc.property(arbName, arbName, fc.boolean(), (pattern, name, star) => {
      const select = { name: star ? `${pattern}*` : pattern || "x" };
      const expected = star
        ? name.startsWith(pattern)
        : (pattern || "x") === name;
      assertEquals(lifecycleSelectMatches(select, def(name)), expected);
    }),
    { numRuns: 500 },
  );
});

Deno.test("lifecycleSelectMatches property: both parts given is the and of each alone", () => {
  fc.assert(
    fc.property(
      arbName,
      arbName,
      arbTags,
      arbTags,
      (pattern, name, mine, wanted) => {
        const d = def(name, mine);
        const both = { name: `${pattern}*`, tags: wanted };
        assertEquals(
          lifecycleSelectMatches(both, d),
          lifecycleSelectMatches({ name: both.name }, d) &&
            lifecycleSelectMatches({ tags: wanted }, d),
        );
      },
    ),
    { numRuns: 500 },
  );
});
