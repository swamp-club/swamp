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

import type { ModelType } from "./model_type.ts";
import type { ExecutionStatus } from "./model_output.ts";

/** shared by every run of one behavior's method, so it is judged once */
export interface DirectRunGroup {
  readonly type: ModelType;
  readonly definitionId: string;
  readonly methodName: string;
}

export interface DirectRun {
  readonly id: string;
  readonly group: DirectRunGroup;
  readonly status: ExecutionStatus;
  readonly startedMs: number;
  readonly durationMs?: number;
}

/**
 * loading: only the newest runs are here, and older ones asked for are not;
 * refreshing: all that was asked for has been read, but a change may be missing
 */
export type DirectRunsState = "current" | "refreshing" | "loading";

export interface DirectRuns {
  /** newest first; shared and replaced on change, never edited */
  readonly runs: readonly DirectRun[];
  readonly state: DirectRunsState;
}
