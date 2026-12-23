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
import type { HostWorkspaceState } from "./host_workspace_list.ts";
import {
  arrangeWorkspaces,
  type ConsoleWorkspace,
} from "./host_console_workspaces.ts";
import { holdArrangement } from "./workspace_arrangement.ts";

function workspaceIn(
  name: string,
  state: HostWorkspaceState,
): ConsoleWorkspace {
  return {
    name,
    address: null,
    wanted: "active",
    state,
    restarts: 0,
    reason: null,
    whose: "host",
    heldBy: "background",
    changedAt: null,
    observedAt: null,
    retryAt: null,
    authMode: null,
    approvalExpiresAt: null,
    allowed: null,
  };
}

const stateArb = fc.constantFrom<HostWorkspaceState>(
  "failed",
  "backoff",
  "starting",
  "ready",
  "stopped",
  null,
);

const listArb = fc.dictionary(
  fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h"),
  stateArb,
).map((states) =>
  Object.keys(states).sort().map((name) => workspaceIn(name, states[name]))
);

const names = (workspaces: readonly ConsoleWorkspace[]) =>
  workspaces.map((w) => w.name);

Deno.test("holdArrangement: shows each listed workspace once, as last read, and never reorders the rows it had", () => {
  fc.assert(
    fc.property(listArb, listArb, (was, list) => {
      const before = arrangeWorkspaces(was);
      const held = holdArrangement(before, arrangeWorkspaces(list), list);
      const rows = [...held.attention, ...held.rest];
      assertEquals(
        rows.toSorted((a, b) => a.name < b.name ? -1 : 1),
        list,
      );
      const listed = new Set(names(list));
      for (const group of ["attention", "rest"] as const) {
        const kept = names(before[group]).filter((name) => listed.has(name));
        assertEquals(names(held[group]).slice(0, kept.length), kept);
      }
    }),
  );
});

Deno.test("holdArrangement: holding again with the same list changes nothing", () => {
  fc.assert(
    fc.property(listArb, listArb, (was, list) => {
      const next = arrangeWorkspaces(list);
      const held = holdArrangement(arrangeWorkspaces(was), next, list);
      assertEquals(holdArrangement(held, next, list), held);
    }),
  );
});
