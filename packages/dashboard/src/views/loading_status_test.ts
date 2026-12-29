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
import { LOADING_GRACE_MS, loadingStatus } from "./loading_status.ts";

Deno.test("loadingStatus: a read inside the grace period shows nothing extra", () => {
  assertEquals(loadingStatus(1_000, 1_000 + LOADING_GRACE_MS - 1, true), {
    kind: "quiet",
  });
});

Deno.test("loadingStatus: a slow read shows whole seconds elapsed", () => {
  assertEquals(loadingStatus(1_000, 1_000 + 12_400, true), {
    kind: "slow",
    seconds: 12,
  });
});

Deno.test("loadingStatus: a dropped socket says so once the grace period is over", () => {
  assertEquals(loadingStatus(1_000, 1_000 + LOADING_GRACE_MS, false), {
    kind: "waiting-connection",
  });
});

Deno.test("loadingStatus: a socket still opening on page load shows nothing extra", () => {
  assertEquals(loadingStatus(1_000, 1_500, false), { kind: "quiet" });
});

Deno.test("loadingStatus: a clock that steps backwards reads as no time elapsed", () => {
  assertEquals(loadingStatus(5_000, 1_000, true), { kind: "quiet" });
});
