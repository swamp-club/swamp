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
import { isNewerCalVer } from "./calver.ts";

Deno.test("isNewerCalVer: orders CalVer versions by date, time and patch, and never orders a version that is not CalVer or two builds of one patch", () => {
  const older = "20261201.100000.0-sha.aaa";
  const newer = "20261214.202158.0-sha.bbb";
  assertEquals(isNewerCalVer(newer, older), true);
  assertEquals(isNewerCalVer(older, newer), false);
  assertEquals(isNewerCalVer(newer, newer), false);
  assertEquals(
    isNewerCalVer("20261214.202158.10-sha.a", "20261214.202158.9-sha.b"),
    true,
  );
  assertEquals(
    isNewerCalVer("20261214.202158.0-sha.fff", "20261214.202158.0-sha.aaa"),
    false,
  );
  for (
    const other of ["dev", "1.0.0", "", "2026.12.01", "20991231.000000.0-sha."]
  ) {
    assertEquals(isNewerCalVer(other, older), false);
    assertEquals(isNewerCalVer(newer, other), false);
  }
});
