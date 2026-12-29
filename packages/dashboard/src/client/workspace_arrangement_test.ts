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
import type { HostWorkspaceState } from "./host_workspace_list.ts";
import {
  arrangeWorkspaces,
  type ConsoleWorkspace,
  filterWorkspaces,
  type WorkspaceArrangement,
} from "./host_console_workspaces.ts";
import { holdArrangement, rowsNear } from "./workspace_arrangement.ts";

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

function shown(arrangement: WorkspaceArrangement): string[][] {
  return [arrangement.attention, arrangement.rest].map((group) =>
    group.map((w) => `${w.name}:${w.state}`)
  );
}

Deno.test("holdArrangement: a row keeps its place and group while its own state moves on", () => {
  const before = arrangeWorkspaces([
    workspaceIn("a", "ready"),
    workspaceIn("b", "failed"),
    workspaceIn("c", "ready"),
  ]);
  const list = [
    workspaceIn("a", "ready"),
    workspaceIn("b", "ready"),
    workspaceIn("c", "failed"),
  ];
  assertEquals(shown(holdArrangement(before, arrangeWorkspaces(list), list)), [
    ["b:ready"],
    ["a:ready", "c:failed"],
  ]);
});

Deno.test("holdArrangement: a removed workspace goes, and a new one ends its group", () => {
  const before = arrangeWorkspaces([
    workspaceIn("b", "failed"),
    workspaceIn("m", "ready"),
    workspaceIn("n", "ready"),
  ]);
  const list = [
    workspaceIn("a", "failed"),
    workspaceIn("b", "failed"),
    workspaceIn("c", "ready"),
    workspaceIn("n", "ready"),
  ];
  assertEquals(shown(holdArrangement(before, arrangeWorkspaces(list), list)), [
    ["b:failed", "a:failed"],
    ["n:ready", "c:ready"],
  ]);
});

Deno.test("holdArrangement: a row the filter no longer matches stays until the hold ends", () => {
  const failed = { query: "", state: "failed" } as const;
  const before = arrangeWorkspaces([workspaceIn("a", "failed")]);
  const list = [workspaceIn("a", "starting"), workspaceIn("b", "ready")];
  const next = arrangeWorkspaces(filterWorkspaces(list, failed));
  assertEquals(shown(next), [[], []]);
  assertEquals(shown(holdArrangement(before, next, list)), [
    ["a:starting"],
    [],
  ]);
});

Deno.test("rowsNear: the rows after a name across both groups, then those before it, nearest first", () => {
  const arrangement = arrangeWorkspaces([
    workspaceIn("a", "ready"),
    workspaceIn("b", "failed"),
    workspaceIn("c", "ready"),
    workspaceIn("d", "failed"),
  ]);
  // shown as b, d, a, c
  assertEquals(rowsNear(arrangement, "d"), ["a", "c", "b"]);
  assertEquals(rowsNear(arrangement, "c"), ["a", "d", "b"]);
  assertEquals(rowsNear(arrangement, "gone"), []);
  assertEquals(rowsNear(arrangeWorkspaces([]), "a"), []);
});
