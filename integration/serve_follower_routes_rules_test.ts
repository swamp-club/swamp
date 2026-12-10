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

import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { EXACT_ROUTES } from "../src/serve/http_request_span.ts";
import { ROUTE_LEADER_HANDLING } from "../src/serve/route_leader_handling.ts";

const ROOT = fromFileUrl(new URL("..", import.meta.url));

Deno.test("serve follower routes: every route serve answers says how a team follower handles it", () => {
  assertEquals(
    [...EXACT_ROUTES].filter((route) => !(route in ROUTE_LEADER_HANDLING))
      .sort(),
    [],
    "classify these in src/serve/route_leader_handling.ts: a follower must " +
      "forward or refuse a route that writes what only the leader writes",
  );
});

Deno.test("serve follower routes: an entry that is not a fixed route is a route pattern", () => {
  assertEquals(
    Object.keys(ROUTE_LEADER_HANDLING).filter((route) =>
      !EXACT_ROUTES.has(route) && !route.includes("*") && !route.includes("{")
    ).sort(),
    [],
    "these entries name no route serve answers",
  );
});

Deno.test("serve follower routes: a forwarded or refusing route carries its forward or refusal in code", async () => {
  for (const [route, entry] of Object.entries(ROUTE_LEADER_HANDLING)) {
    if (entry.handling !== "forwarded" && entry.handling !== "refuses") {
      continue;
    }
    assert(entry.evidence, `${route} names no file holding its handling`);
    const source = await Deno.readTextFile(join(ROOT, entry.evidence.file));
    assert(
      source.includes(entry.evidence.contains),
      `${route}: ${entry.evidence.file} no longer contains ` +
        `${entry.evidence.contains}`,
    );
  }
});
