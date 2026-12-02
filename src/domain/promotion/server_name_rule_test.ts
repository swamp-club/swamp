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
import { serverNameViolation } from "./server_name_rule.ts";

Deno.test("serverNameViolation: refuses what each create refuses, and checks no extension", () => {
  const refused = (
    kind: Parameters<typeof serverNameViolation>[0],
    name: string,
  ) => serverNameViolation(kind, name) !== undefined;
  for (
    const name of ["UPPER_case-1", "a:b", "dns.v2", "with space", "ünïcødé"]
  ) {
    assertEquals(refused("behavior", name), true, name);
    assertEquals(refused("workflow", name), true, name);
    assertEquals(refused("vault", name), true, name);
  }
  assertEquals(refused("behavior", "dns_v2"), false);
  assertEquals(refused("workflow", "dns_v2"), true);
  assertEquals(refused("vault", "dns_v2"), true);
  assertEquals(refused("behavior", "@acme/dns"), false);
  assertEquals(refused("workflow", "@acme/deploy"), false);
  for (const kind of ["behavior", "workflow", "vault"] as const) {
    assertEquals(refused(kind, "dns-v2"), false, kind);
  }
  assertEquals(refused("extension", "@acme/Anything at all"), false);
});
