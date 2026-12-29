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
import { heldByOf, NO_OWNER_REASON } from "./workspace_held_by.ts";

Deno.test("heldByOf: a record with no start wanted active runs in the background", () => {
  for (const statusReason of [undefined, null, NO_OWNER_REASON, "exited 1"]) {
    assertEquals(
      heldByOf({ start: null, wanted: "active", statusReason }),
      "background",
    );
  }
});

Deno.test("heldByOf: a record with no start wanted suspended is not running", () => {
  for (const statusReason of [undefined, null, "exited 1"]) {
    assertEquals(
      heldByOf({ start: null, wanted: "suspended", statusReason }),
      "not_running",
    );
  }
});

Deno.test("heldByOf: an attached start the host has not written a status for is not running", () => {
  assertEquals(
    heldByOf({ start: "attached", wanted: "active", statusReason: undefined }),
    "not_running",
  );
  assertEquals(
    heldByOf({
      start: "attached",
      wanted: "suspended",
      statusReason: undefined,
    }),
    "not_running",
  );
});

Deno.test("heldByOf: an attached start wanted suspended was stopped by its terminal, whatever the reason", () => {
  for (const statusReason of [null, NO_OWNER_REASON, "exited 1"]) {
    assertEquals(
      heldByOf({ start: "attached", wanted: "suspended", statusReason }),
      "stopped_by_terminal",
    );
  }
});

Deno.test("heldByOf: an attached start the host stopped for no owner had its terminal closed", () => {
  assertEquals(
    heldByOf({
      start: "attached",
      wanted: "active",
      statusReason: NO_OWNER_REASON,
    }),
    "terminal_closed",
  );
});

Deno.test("heldByOf: any other attached start is held by its terminal", () => {
  for (const statusReason of [null, "exited 1", "No owner", "no owner "]) {
    assertEquals(
      heldByOf({ start: "attached", wanted: "active", statusReason }),
      "terminal",
    );
  }
});

Deno.test("heldByOf: a record wanted deleted is not running, with or without a start", () => {
  for (const start of [null, "attached"] as const) {
    for (const statusReason of [undefined, null, NO_OWNER_REASON, "exited 1"]) {
      assertEquals(
        heldByOf({ start, wanted: "deleted", statusReason }),
        "not_running",
      );
    }
  }
});
