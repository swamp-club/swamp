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
import fc from "fast-check";
import { SwampVersion } from "../repo/swamp_version.ts";
import {
  checkSwampSupports,
  isValidMinimumSwampVersion,
} from "./minimum_swamp_version.ts";

const arbRelease = fc
  .tuple(
    fc.integer({ min: 20200101, max: 20991231 }),
    fc.integer({ min: 0, max: 235959 }),
    fc.integer({ min: 0, max: 999 }),
  )
  .map(([date, time, patch]) =>
    `${date}.${String(time).padStart(6, "0")}.${patch}`
  );

const arbSha = fc.stringMatching(/^[0-9a-f]{8}$/);

function refuses(running: string, minimum: string): boolean {
  try {
    checkSwampSupports({
      extensionName: "@acme/ext",
      extensionVersion: "2026.12.11.1",
      minSwampVersion: minimum,
      runningSwampVersion: running,
    });
    return false;
  } catch {
    return true;
  }
}

Deno.test("checkSwampSupports: a stamped release is refused exactly when SwampVersion orders it below the minimum", () => {
  fc.assert(
    fc.property(arbRelease, arbRelease, arbSha, (running, minimum, sha) => {
      assertEquals(isValidMinimumSwampVersion(minimum), true);
      const older = SwampVersion.create(running).isOlderThan(
        SwampVersion.create(minimum),
      );
      assertEquals(refuses(`${running}-sha.${sha}`, minimum), older);
    }),
  );
});

Deno.test("checkSwampSupports: an unstamped build is accepted against any minimum", () => {
  fc.assert(
    fc.property(arbRelease, arbRelease, (running, minimum) => {
      assertEquals(refuses(running, minimum), false);
      assertEquals(refuses(`${running}-sha.`, minimum), false);
    }),
  );
});
