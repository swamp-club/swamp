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
import { evaluateInstallTree } from "./extension_install_policy.ts";

const arbSegment = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/);

const arbNode = fc.record({
  collective: arbSegment,
  rest: arbSegment,
  requiredBy: fc.option(arbSegment.map((s) => `@p/${s}`), { nil: null }),
}).map(({ collective, rest, requiredBy }) => ({
  name: `@${collective}/${rest}`,
  version: null,
  requiredBy,
}));

Deno.test("evaluateInstallTree: refuses exactly the nodes whose collective is not allowed", () => {
  fc.assert(
    fc.property(
      fc.array(arbNode, { maxLength: 20 }),
      fc.array(arbSegment, { maxLength: 5 }),
      (nodes, allowed) => {
        const refused = evaluateInstallTree(
          { mode: "trusted", allowedCollectives: allowed },
          nodes,
        );
        const expected = nodes.filter((n) =>
          !allowed.includes(n.name.slice(1, n.name.indexOf("/")))
        );
        assertEquals(refused.map((r) => r.name), expected.map((n) => n.name));
        for (const r of refused) {
          assertEquals(r.reason, "untrusted-collective");
          assertEquals(allowed.includes(r.collective as string), false);
        }
      },
    ),
  );
});

Deno.test("evaluateInstallTree: allowing every collective in the tree refuses nothing", () => {
  fc.assert(
    fc.property(fc.array(arbNode, { maxLength: 20 }), (nodes) => {
      const allowed = nodes.map((n) => n.name.slice(1, n.name.indexOf("/")));
      assertEquals(
        evaluateInstallTree(
          { mode: "trusted", allowedCollectives: allowed },
          nodes,
        ),
        [],
      );
    }),
  );
});
