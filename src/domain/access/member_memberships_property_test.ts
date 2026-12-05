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
      // the live set is one source's, so live sources stay unique by kind and
      // time; ended sources may tie, as they are merged
      fc.tuple(
        fc.uniqueArray(sourceArb.map((s) => ({ ...s, live: true })), {
          maxLength: 4,
          selector: (s) => `${s.kind}:${s.atMs}`,
        }),
        fc.array(sourceArb.map((s) => ({ ...s, live: false })), {
          maxLength: 4,
        }),
      ).chain(([live, ended]) => {
        const all = [...live, ...ended];
        return fc.shuffledSubarray(all, {
          minLength: all.length,
          maxLength: all.length,
        });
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

Deno.test("resolveMemberMemberships: remembered holds every list of the latest ended sources and nothing older", () => {
  fc.assert(
    fc.property(fc.array(sourceArb, { maxLength: 8 }), (raw) => {
      const sources = raw.map((s) => ({ ...s, live: false }));
      const remembered = resolveMemberMemberships(sources).remembered;
      if (sources.length === 0) {
        assertEquals(remembered, undefined);
        return;
      }
      assert(remembered !== undefined);
      const latest = sources.reduce((max, s) => Math.max(max, s.atMs), 0);
      const expected = (pick: (s: MembershipSource) => readonly string[]) =>
        [...new Set(sources.filter((s) => s.atMs === latest).flatMap(pick))]
          .sort();
      assertEquals(
        [...new Set(remembered.collectives)].sort(),
        expected((s) => s.memberships.collectives),
      );
      assertEquals(
        [...new Set(remembered.groups)].sort(),
        expected((s) => s.memberships.groups),
      );
    }),
  );
});
