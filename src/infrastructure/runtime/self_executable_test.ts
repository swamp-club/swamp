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
import { selfExecutable } from "./self_executable.ts";

const execPath = "/usr/local/bin/swamp";

Deno.test("selfExecutable: on Linux it is /proc/self/exe, which still runs after an update replaced the file", () => {
  assertEquals(selfExecutable({ execPath, os: "linux" }), "/proc/self/exe");
});

Deno.test("selfExecutable: elsewhere it is the executable's path", () => {
  for (const os of ["darwin", "windows"] as const) {
    assertEquals(selfExecutable({ execPath, os }), execPath);
  }
});
