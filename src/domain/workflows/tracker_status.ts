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

import type { ActiveRunStatus } from "../models/active_run.ts";
import type { WorkflowRun } from "./workflow_run.ts";

/**
 * the row must report the outcome the aggregate derived; pending and running
 * map to completed only to keep the switch exhaustive; no default on purpose,
 * so a new status fails the type check
 */
export function trackerStatusForRun(
  status: WorkflowRun["status"],
): ActiveRunStatus {
  switch (status) {
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "suspended":
      return "suspended";
    case "pending":
    case "running":
    case "succeeded":
      return "completed";
  }
}
