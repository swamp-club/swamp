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

import { assert } from "@std/assert";
import fc from "fast-check";
import type { HostVerdict } from "./attached_start.ts";
import { DETACHED_START_WAIT_MS, launchWaitVerdict } from "./detached_host.ts";

const arbHost: fc.Arbitrary<
  Exclude<HostVerdict, { kind: "probe-lock" | "restart" }>
> = fc
  .oneof(
    fc.constant({ kind: "start" } as const),
    fc.constantFrom(
      "starting" as const,
      "no-record-yet" as const,
      "restarting" as const,
    ).map((
      why,
    ) => ({ kind: "wait", why }) as const),
    fc.constantFrom(
      "pid-one" as const,
      "old" as const,
      "stopping" as const,
      "still-starting" as const,
      "unreadable" as const,
    ).map((why) => ({ kind: "refuse", why, detail: null }) as const),
    fc.constant(
      {
        kind: "attach",
        address: "http://127.0.0.1:8080",
        otherVersion: null,
      } as const,
    ),
  );

Deno.test("launchWaitVerdict: attaches only to a host hostVerdict attaches to, and never waits past 30 s", () => {
  fc.assert(
    fc.property(
      arbHost,
      fc.boolean(),
      fc.integer({ min: 0, max: 3 * DETACHED_START_WAIT_MS }),
      (host, launchedExited, elapsedMs) => {
        const verdict = launchWaitVerdict({ host, launchedExited, elapsedMs });
        if (verdict.kind === "attach") assert(host.kind === "attach");
        if (elapsedMs >= DETACHED_START_WAIT_MS) {
          assert(verdict.kind !== "wait");
        }
      },
    ),
  );
});
