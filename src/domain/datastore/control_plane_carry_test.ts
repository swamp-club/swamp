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
import { isCarriedControlKey } from "./control_plane_carry.ts";

Deno.test("isCarriedControlKey: a bridged v3 replica's identity and file records stay with the datastore that holds its bytes", () => {
  for (
    const key of [
      "replica/identity",
      "replica/lineages/000000000001/ltx/0/0000000000000001-0000000000000001.ltx",
    ]
  ) {
    assertEquals(isCarriedControlKey(key), false, key);
  }
});

Deno.test("isCarriedControlKey: a serve's ordinary records are carried", () => {
  assertEquals(isCarriedControlKey("token-secrets.json"), true);
  assertEquals(isCarriedControlKey("replicas.json"), true);
});

Deno.test("isCarriedControlKey: whose turn it was to restart stays behind", () => {
  assertEquals(isCarriedControlKey("restart-turns/5949720"), false);
});
