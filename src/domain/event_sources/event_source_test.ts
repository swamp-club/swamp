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
import { isStopSourceError } from "./event_source.ts";

Deno.test("isStopSourceError: only the exact mark counts, on any thrown value", () => {
  class GaveUp extends Error {
    readonly stopSource = true;
  }
  const marked = (stopSource: unknown) =>
    Object.assign(new Error("x"), { stopSource });
  for (const error of [marked(true), new GaveUp("x"), { stopSource: true }]) {
    assertEquals(isStopSourceError(error), true);
  }
  for (
    const error of [
      new Error("stopSource"),
      marked(false),
      marked(1),
      marked("true"),
      new Error("wrapped", { cause: marked(true) }),
      undefined,
      null,
      "stopSource",
    ]
  ) {
    assertEquals(isStopSourceError(error), false);
  }
});
