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
  RUN_PARTLY_COMMITTED_CODE,
} from "../datastore_v3/commit_log_unit_of_work.ts";
import { WRITER_FENCED_CODE } from "../datastore_v3/writer_lease.ts";
import { UserError } from "../errors.ts";

/**
 * what became of a run a webhook, a scheduled fire or a signal started.
 * saved: a takeover finds its record, so it is never started again; over: it
 * failed or was cancelled before that, for good
 */
export type AcceptedRunOutcome = "saved" | "over";

export const ASSIGNED_RUN_ID_CODE = "workflow_run_id_unavailable";

/** starting under another id could do the work of the run that has this one again */
export class AssignedRunIdError extends UserError {
  constructor(runId: string, why: string, options?: { cause?: unknown }) {
    super(
      `Workflow run ${runId} was not started: ${why}`,
      ASSIGNED_RUN_ID_CODE,
    );
    this.name = "AssignedRunIdError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

const STARTED_LATER_CODES: ReadonlySet<string> = new Set([
  ASSIGNED_RUN_ID_CODE,
  COMMIT_UNREACHABLE_CODE,
  COMMIT_PARTLY_COMMITTED_CODE,
  COMMIT_STORAGE_UNREADABLE_CODE,
  RUN_PARTLY_COMMITTED_CODE,
  WRITER_FENCED_CODE,
]);

const MAX_CAUSES = 10;

/** the storage or the lead failed the run, not the run itself */
export function mayStartLater(error: unknown): boolean {
  let current = error;
  for (let at = 0; at < MAX_CAUSES && current instanceof Error; at++) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string" && STARTED_LATER_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}
