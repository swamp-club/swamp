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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import {
  HOSTED_WORKSPACE_STARTS,
  HOSTED_WORKSPACE_WANTED,
} from "./hosted_workspace.ts";
import { heldByOf, NO_OWNER_REASON } from "./workspace_held_by.ts";

const arbStart = fc.constantFrom(null, ...HOSTED_WORKSPACE_STARTS);
const arbWanted = fc.constantFrom(...HOSTED_WORKSPACE_WANTED);
const arbReason = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.constant(NO_OWNER_REASON),
  fc.string(),
);

Deno.test("heldByOf: a record with no start is background exactly when it is wanted active", () => {
  fc.assert(
    fc.property(arbWanted, arbReason, (wanted, statusReason) => {
      assertEquals(
        heldByOf({ start: null, wanted, statusReason }),
        wanted === "active" ? "background" : "not_running",
      );
    }),
  );
});

Deno.test("heldByOf: a record wanted deleted is never held", () => {
  fc.assert(
    fc.property(arbStart, arbReason, (start, statusReason) => {
      assertEquals(
        heldByOf({ start, wanted: "deleted", statusReason }),
        "not_running",
      );
    }),
  );
});

Deno.test("heldByOf: an attached start wanted suspended with a status is stopped by its terminal", () => {
  fc.assert(
    fc.property(
      arbReason.filter((reason) => reason !== undefined),
      (statusReason) => {
        assertEquals(
          heldByOf({ start: "attached", wanted: "suspended", statusReason }),
          "stopped_by_terminal",
        );
      },
    ),
  );
});

Deno.test("heldByOf: terminal_closed only ever comes from the exact no-owner reason", () => {
  fc.assert(
    fc.property(arbStart, arbWanted, arbReason, (start, wanted, reason) => {
      if (
        heldByOf({ start, wanted, statusReason: reason }) === "terminal_closed"
      ) {
        assert(reason === NO_OWNER_REASON);
      }
    }),
  );
});
