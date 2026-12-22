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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { renderWelcome, shouldShowWelcome } from "./welcome.ts";

Deno.test("shouldShowWelcome: only for bare swamp in an interactive terminal", () => {
  assertEquals(shouldShowWelcome([], true), true);
  assertEquals(shouldShowWelcome([], false), false);
  assertEquals(shouldShowWelcome(["--help"], true), false);
  assertEquals(shouldShowWelcome(["--json"], true), false);
});

Deno.test("renderWelcome: names swamp start as the one way in, without colour", () => {
  const text = renderWelcome(false);
  assertStringIncludes(text, "swamp start");
  assertStringIncludes(text, "swamp --help");
  assertEquals(text.includes("\x1b["), false);
  assertEquals(text.includes("repo init"), false);
});
