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
import { runTriggerDisplay } from "./run_trigger_display.ts";

Deno.test("runTriggerDisplay: a run the timer service initiated reads as timer; any other keeps its stored trigger", () => {
  assertEquals(
    runTriggerDisplay({
      triggeredBy: "manual",
      initiatedBy: "service:lifecycle-timer",
    }),
    "timer",
  );
  assertEquals(
    runTriggerDisplay({ triggeredBy: "manual", initiatedBy: "user:alice" }),
    "manual",
  );
  assertEquals(runTriggerDisplay({ triggeredBy: "workflow" }), "workflow");
});

Deno.test("runTriggerDisplay: a run the trigger service initiated reads as trigger", () => {
  assertEquals(
    runTriggerDisplay({
      triggeredBy: "manual",
      initiatedBy: "service:lifecycle-trigger",
    }),
    "trigger",
  );
});
