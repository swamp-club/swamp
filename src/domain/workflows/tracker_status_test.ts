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
import type { ActiveRunStatus } from "../models/active_run.ts";
import { trackerStatusForRun } from "./tracker_status.ts";
import type { WorkflowRun } from "./workflow_run.ts";

Deno.test("trackerStatusForRun: maps every aggregate status to the tracker vocabulary", () => {
  const cases: [WorkflowRun["status"], ActiveRunStatus][] = [
    ["pending", "completed"],
    ["running", "completed"],
    ["succeeded", "completed"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["interrupted", "interrupted"],
    ["suspended", "suspended"],
  ];

  for (const [aggregate, expected] of cases) {
    assertEquals(trackerStatusForRun(aggregate), expected);
  }
});
