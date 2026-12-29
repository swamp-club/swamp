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

import { CLEANUP_GRACE_TIMEOUT_MS } from "../models/cancel_cause.ts";
import { MAX_WORKFLOW_NESTING_DEPTH } from "./nested_run_ref.ts";
import type { WorkflowRun } from "./workflow_run.ts";

/**
 * an abort that interrupts a run rather than cancels it: the run will be
 * continued, so no cleanup step starts and unstarted work is left to the resume
 */
export class RunInterruption extends Error {
  constructor(readonly interruptReason: string) {
    super(interruptReason.replaceAll("_", " "));
    this.name = "RunInterruption";
  }
}

/** the reason every shutdown abort carries, which a user cancel never does */
export const SHUTDOWN_ABORT_MESSAGE = "server shutdown";

/**
 * cancelled only until shutdown saves it interrupted, so it has not ended: the
 * next serve may continue it
 */
export function cancelledByShutdown(
  run: {
    readonly status: string;
    readonly tags: Readonly<Record<string, string>>;
  },
): boolean {
  return run.status === "cancelled" &&
    run.tags["cancel_reason"] === SHUTDOWN_ABORT_MESSAGE;
}

export function isInterruption(signal: AbortSignal | undefined): boolean {
  return (signal?.aborted ?? false) &&
    signal?.reason instanceof RunInterruption;
}

/**
 * how long a stopping trigger source waits for its runs: a run a user cancelled
 * before the stop is running its cleanup, so the wait then extends by one
 * cleanup grace, which keeps shutdown bounded
 */
export function stopGraceFor(
  runs: Iterable<{ readonly controller: AbortController }>,
  abortGraceMs: number,
  cleanupGraceMs: number = CLEANUP_GRACE_TIMEOUT_MS,
): number {
  for (const run of runs) {
    if (run.controller.signal.aborted) return cleanupGraceMs + abortGraceMs;
  }
  return abortGraceMs;
}

/**
 * a suspended run whose own step was cut off, or that waits on one of `among`
 * that was: interrupted together, as only serve's continuation of an
 * interrupted parent follows a child it continued itself
 */
export function suspendedOverCutOff(
  run: WorkflowRun,
  among: readonly WorkflowRun[],
  cutOff: (nested: WorkflowRun) => boolean = (nested) =>
    nested.status === "running",
  depth = 0,
): boolean {
  if (run.status !== "suspended") return false;
  if (run.holdsCutOffStep) return true;
  if (depth >= MAX_WORKFLOW_NESTING_DEPTH) return false;
  return among.some((nested) =>
    run.awaitsNestedRun(nested) &&
    (cutOff(nested) || suspendedOverCutOff(nested, among, cutOff, depth + 1))
  );
}
