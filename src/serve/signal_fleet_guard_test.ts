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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { SERVE_INSTANCE_CAPABILITIES } from "./instance_heartbeat.ts";
import type { PeerCapability } from "./peer_capability_check.ts";
import {
  createSignalFleetGuard,
  LIFECYCLE_SIGNALS_CAPABILITY,
} from "./signal_fleet_guard.ts";

const OLD: PeerCapability = { ok: false, instances: ["old (host-old)"] };

function guardOf(answers: Array<PeerCapability | Error>) {
  const state = {
    now: 0,
    checks: 0,
    reports: [] as Array<string | undefined>,
  };
  const guard = createSignalFleetGuard({
    now: () => state.now,
    report: (hold) => state.reports.push(hold?.code),
    check: () => {
      state.checks++;
      const next = answers.shift() ?? { ok: true };
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next);
    },
  });
  return { state, guard };
}

Deno.test("SERVE_INSTANCE_CAPABILITIES: this build advertises that it carries a signal's chain", () => {
  assert(SERVE_INSTANCE_CAPABILITIES.includes(LIFECYCLE_SIGNALS_CAPABILITY));
});

Deno.test("createSignalFleetGuard: holds while an outdated instance is live, naming it, and lets signals go once it is gone", async () => {
  const { state, guard } = guardOf([OLD, { ok: true }]);
  const hold = await guard();
  assertEquals(hold?.code, "instance_outdated");
  assertStringIncludes(hold!.message, "old (host-old)");
  state.now += 30_000;
  assertEquals(await guard(), undefined);
});

Deno.test("createSignalFleetGuard: a burst reads the fleet once, and the next tick reads it again", async () => {
  const { state, guard } = guardOf([]);
  for (let i = 0; i < 5; i++) await guard();
  assertEquals(state.checks, 1);
  state.now += 30_000;
  await guard();
  assertEquals(state.checks, 2);
});

Deno.test("createSignalFleetGuard: a hold is reported once as it begins and once as it ends", async () => {
  const { state, guard } = guardOf([{ ok: true }, OLD, OLD, OLD, { ok: true }]);
  for (let i = 0; i < 6; i++) {
    await guard();
    state.now += 30_000;
  }
  assertEquals(state.reports, ["instance_outdated", undefined]);
});

Deno.test("createSignalFleetGuard: a fleet that cannot be read holds the signal", async () => {
  const { guard } = guardOf([new Error("store down")]);
  const hold = await guard();
  assertEquals(hold?.code, "instance_check_failed");
  assertStringIncludes(hold!.message, "store down");
});

Deno.test("createSignalFleetGuard: a fleet that stays unreadable is reported once, whatever each error says", async () => {
  const { state, guard } = guardOf([
    new Error("request 1 failed"),
    new Error("request 2 failed"),
  ]);
  await guard();
  state.now += 30_000;
  await guard();
  assertEquals(state.checks, 2);
  assertEquals(state.reports, ["instance_check_failed"]);
});
