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
import {
  type MembershipSource,
  resolveMemberMemberships,
} from "./member_memberships.ts";

function source(
  kind: MembershipSource["kind"],
  live: boolean,
  atMs: number,
  collectives: string[],
  groups: string[] = [],
): MembershipSource {
  return { kind, live, atMs, memberships: { collectives, groups } };
}

Deno.test("resolveMemberMemberships: no sources gives neither live nor remembered", () => {
  assertEquals(resolveMemberMemberships([]), {});
});

Deno.test("resolveMemberMemberships: a standing link wins over a newer login", () => {
  const result = resolveMemberMemberships([
    source("login", true, 200, ["login-c"], ["login-g"]),
    source("link", true, 100, ["acme"], ["approvers"]),
  ]);
  assertEquals(result, {
    live: { collectives: ["acme"], groups: ["approvers"], source: "link" },
  });
});

Deno.test("resolveMemberMemberships: the newest live login is used, never a union", () => {
  const result = resolveMemberMemberships([
    source("login", true, 100, ["old"]),
    source("login", true, 300, ["new"]),
    source("login", true, 200, ["middle"]),
  ]);
  assertEquals(result.live?.collectives, ["new"]);
  assertEquals(result.remembered, undefined);
});

Deno.test("resolveMemberMemberships: a live source hides every ended one", () => {
  const result = resolveMemberMemberships([
    source("link", false, 900, ["left"]),
    source("login", true, 100, ["acme"]),
  ]);
  assertEquals(result, {
    live: { collectives: ["acme"], groups: [], source: "login" },
  });
});

Deno.test("resolveMemberMemberships: with no live source the latest ended one is remembered", () => {
  const result = resolveMemberMemberships([
    source("login", false, 100, ["older"]),
    source("link", false, 300, ["latest"], ["g"]),
    source("login", false, 200, ["middle"]),
  ]);
  assertEquals(result, {
    remembered: { collectives: ["latest"], groups: ["g"] },
  });
});

Deno.test("resolveMemberMemberships: the result does not share arrays with its input", () => {
  const collectives = ["acme"];
  const result = resolveMemberMemberships([
    source("link", true, 1, collectives),
  ]);
  collectives.push("later");
  assertEquals(result.live?.collectives, ["acme"]);
});

Deno.test("resolveMemberMemberships: ended sources that ended together are merged, in any order", () => {
  const sources = [
    source("link", false, 100, [], ["0"]),
    source("login", false, 100, ["b"], []),
    source("login", false, 100, ["a"], ["0", "z"]),
  ];
  const expected = {
    remembered: { collectives: ["a", "b"], groups: ["0", "z"] },
  };
  assertEquals(resolveMemberMemberships(sources), expected);
  assertEquals(resolveMemberMemberships([...sources].reverse()), expected);
});

Deno.test("resolveMemberMemberships: a single latest ended source is returned as it holds them", () => {
  assertEquals(
    resolveMemberMemberships([
      source("login", false, 100, ["older"]),
      source("login", false, 200, ["z", "a"], ["g"]),
    ]),
    { remembered: { collectives: ["z", "a"], groups: ["g"] } },
  );
});

Deno.test("resolveMemberMemberships: a later ended source wins over earlier ones that tied", () => {
  assertEquals(
    resolveMemberMemberships([
      source("link", false, 100, ["tied-a"]),
      source("login", false, 100, ["tied-b"]),
      source("login", false, 200, ["latest"]),
    ]).remembered,
    { collectives: ["latest"], groups: [] },
  );
});

Deno.test("resolveMemberMemberships: ended sources with an unreadable time, all at 0, are merged", () => {
  assertEquals(
    resolveMemberMemberships([
      source("link", false, 0, ["c1"]),
      source("login", false, 0, ["c2"]),
    ]).remembered,
    { collectives: ["c1", "c2"], groups: [] },
  );
});
