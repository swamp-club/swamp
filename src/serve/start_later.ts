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

import {
  COMMIT_PARTLY_COMMITTED_CODE,
  COMMIT_STORAGE_UNREADABLE_CODE,
  COMMIT_UNREACHABLE_CODE,
} from "../domain/datastore_v3/commit_log_unit_of_work.ts";
import { WRITER_FENCED_CODE } from "../domain/datastore_v3/writer_lease.ts";
import { RUN_TRACKED_ELSEWHERE_CODE } from "../domain/models/run_tracker_repository.ts";
import { ASSIGNED_RUN_ID_CODE } from "../domain/workflows/accepted_run.ts";
import {
  causeChainHoldsDatastoreOutage,
  MAX_OUTAGE_CAUSE_DEPTH,
} from "../infrastructure/datastore_v3/datastore_outage.ts";

const STARTED_LATER_CODES: ReadonlySet<string> = new Set([
  ASSIGNED_RUN_ID_CODE,
  RUN_TRACKED_ELSEWHERE_CODE,
  // a refused step start carries its cause's code
  COMMIT_UNREACHABLE_CODE,
  COMMIT_PARTLY_COMMITTED_CODE,
  COMMIT_STORAGE_UNREADABLE_CODE,
  WRITER_FENCED_CODE,
]);

/** the storage, the lead or a launch still running failed it, not the run itself */
export function mayStartLater(error: unknown): boolean {
  if (causeChainHoldsDatastoreOutage(error)) return true;
  let current = error;
  for (
    let depth = 0;
    depth < MAX_OUTAGE_CAUSE_DEPTH && current instanceof Error;
    depth++
  ) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && STARTED_LATER_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}
