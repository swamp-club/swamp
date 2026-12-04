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

import fc from "fast-check";
import { assert, assertEquals } from "@std/assert";
import {
  type MembershipSource,
  resolveMemberMemberships,
} from "./member_memberships.ts";

const name = fc.stringMatching(/^[a-z0-9-]{1,8}$/);

const sourceArb: fc.Arbitrary<MembershipSource> = fc.record({
  kind: fc.constantFrom("link" as const, "login" as const),
  live: fc.boolean(),
  atMs: fc.integer({ min: 0, max: 1_000_000 }),
  memberships: fc.record({
    collectives: fc.array(name, { maxLength: 4 }),
    groups: fc.array(name, { maxLength: 4 }),
  }),
});

Deno.test("resolveMemberMemberships: live and remembered are never both set", () => {
  fc.assert(
    fc.property(fc.array(sourceArb, { maxLength: 8 }), (sources) => {
      const result = resolveMemberMemberships(sources);
      assert(result.live === undefined || result.remembered === undefined);
      assertEquals(
        result.live !== undefined,
        sources.some((s) => s.live),
      );
    }),
  );
});

Deno.test("resolveMemberMemberships: the live set is exactly one live source's set", () => {
  fc.assert(
    fc.property(fc.array(sourceArb, { maxLength: 8 }), (sources) => {
      const live = resolveMemberMemberships(sources).live;
      if (live === undefined) return;
      assert(
        sources.some((s) =>
          s.live && s.kind === live.source &&
          JSON.stringify(s.memberships.collectives) ===
            JSON.stringify(live.collectives) &&
          JSON.stringify(s.memberships.groups) ===
            JSON.stringify(live.groups)
        ),
      );
      if (live.source === "login") {
        assert(!sources.some((s) => s.live && s.kind === "link"));
      }
    }),
  );
});

Deno.test("resolveMemberMemberships: the answer does not depend on source order", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(sourceArb, {
        maxLength: 8,
        selector: (s) => `${s.live}:${s.kind}:${s.atMs}`,
      }),
      (sources) => {
        assertEquals(
          resolveMemberMemberships([...sources].reverse()),
          resolveMemberMemberships(sources),
        );
      },
    ),
  );
});
