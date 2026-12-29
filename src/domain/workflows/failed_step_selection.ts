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

/** the step fields the choice reads: StepRun's getters and its persisted data share these names */
export interface FailedStepCandidate {
  readonly status: string;
  readonly allowedFailure?: boolean;
  readonly settledByAbort?: boolean;
  readonly detachedNestedRun?: boolean;
}

/**
 * a step settled by the run's end without running reports the end, not why it
 * ended, so it is named only when no other step failed
 */
export function selectFailedStep<T extends FailedStepCandidate>(
  steps: Iterable<T>,
): T | undefined {
  let settled: T | undefined;
  for (const step of steps) {
    // a step detached when the run ended reports the run's end, not why it
    // ended
    if (
      step.status !== "failed" || step.allowedFailure ||
      step.detachedNestedRun
    ) {
      continue;
    }
    if (!step.settledByAbort) return step;
    settled ??= step;
  }
  return settled;
}
