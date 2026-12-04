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

import { assertEquals, assertStrictEquals } from "@std/assert";
import { createLibSwampContext } from "../context.ts";
import { datastoreMigrateV3, type MigrateV3Deps } from "./migrate_v3.ts";

const COUNTS = { moved: {}, excluded: {} };

function deps(seen: AbortSignal[]): MigrateV3Deps {
  return {
    rehearse: (signal) => {
      seen.push(signal);
      return Promise.resolve({
        runId: "r",
        targetPath: "/t",
        counts: COUNTS,
        excluded: [],
        droppedFloors: [],
        emptySetAside: [],
        refusals: [],
        versions: 1,
        records: 0,
        filesRead: 2,
        bytesRead: 3,
        walkMs: 1,
        buildMs: 1,
        verifyMs: 1,
      });
    },
    cutover: (signal) => {
      seen.push(signal);
      return Promise.resolve({
        runId: "r",
        targetPath: "/t",
        counts: COUNTS,
        excluded: [],
        versions: 1,
        records: 0,
        changedSinceRehearsal: 0,
        freezeMs: 1,
      });
    },
    revert: () => Promise.resolve({ runId: "r", restored: 2 }),
    verify: (signal) => {
      seen.push(signal);
      return Promise.resolve({
        runId: "r",
        targetPath: "/t",
        ok: true,
        mismatches: [],
        unlisted: 0,
        notes: [],
        checked: {},
        durationsMs: {},
        commitsAfterSwitch: 0,
      });
    },
  } as MigrateV3Deps;
}

Deno.test("datastoreMigrateV3: each action starts, then completes with its own tag and the caller's signal", async () => {
  for (const action of ["rehearse", "cutover", "revert", "verify"] as const) {
    const seen: AbortSignal[] = [];
    const abort = new AbortController();
    const ctx = createLibSwampContext({ signal: abort.signal });
    const events = await Array.fromAsync(
      datastoreMigrateV3(ctx, deps(seen), {
        action,
        runId: "r",
        v2Root: "/repo/.swamp",
        ...(action === "revert" ? {} : { targetPath: "/t" }),
      }),
    );
    assertEquals(events.map((e) => e.kind), ["started", "completed"]);
    const started = events[0] as { targetPath?: string; external?: boolean };
    assertEquals("targetPath" in started, action !== "revert");
    assertEquals("external" in started, false);
    const completed = events[1] as { data: { action: string } };
    assertEquals(completed.data.action, action);
    if (action !== "revert") assertStrictEquals(seen[0], abort.signal);
  }
});

Deno.test("datastoreMigrateV3: an external v2 path is marked on the start", async () => {
  const events = await Array.fromAsync(
    datastoreMigrateV3(createLibSwampContext({}), deps([]), {
      action: "cutover",
      runId: "r",
      v2Root: "/elsewhere",
      targetPath: "/t",
      external: true,
    }),
  );
  assertEquals((events[0] as { external?: boolean }).external, true);
});
