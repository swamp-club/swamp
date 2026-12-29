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

import { UserError } from "../errors.ts";
import type { WorkflowRunRepository } from "./repositories.ts";
import { createWorkflowId, createWorkflowRunId } from "./workflow_id.ts";

/**
 * what became of a run a webhook, a scheduled fire or a signal started.
 * saved: a takeover finds its record, so it is never started again; over: it
 * failed or was cancelled for good before that; over-after-work: the same, but
 * a step may have done its work, so starting it again could repeat that
 */
export type AcceptedRunOutcome = "saved" | "over" | "over-after-work";

/**
 * asked before what started a run is removed because the run has a record: a
 * record whose commit failed is a file only, which a restart removes
 */
export async function assertRunCommitted(
  runs: Pick<WorkflowRunRepository, "isRunCommitted">,
  run: { readonly workflowId: string; readonly runId: string },
): Promise<void> {
  const committed = await runs.isRunCommitted?.(
    createWorkflowId(run.workflowId),
    createWorkflowRunId(run.runId),
  );
  if (committed === false) {
    throw new Error(`the record of run ${run.runId} is not committed yet`);
  }
}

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
