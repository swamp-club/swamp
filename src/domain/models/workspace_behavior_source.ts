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

import type { BehaviorSummary, BehaviorWorkspace } from "./behavior_summary.ts";

export type WorkspaceSkipReason =
  | "missing"
  | "not_a_repo"
  | "managed_config"
  | "unreadable"
  | "too_large";

export type WorkspaceScanLimitName = "depth" | "files" | "entries" | "bytes";

export interface WorkspaceScanLimit {
  readonly name: WorkspaceScanLimitName;
  readonly value: number;
}

export type WorkspaceBehaviors =
  | {
    readonly kind: "scanned";
    /** the folder is the workspace's real path */
    readonly workspace: BehaviorWorkspace;
    readonly summaries: readonly BehaviorSummary[];
    /** files the scan could not read as a definition, never logged one by one */
    readonly brokenFiles: number;
  }
  | {
    readonly kind: "skipped";
    readonly workspace: BehaviorWorkspace;
    readonly reason: WorkspaceSkipReason;
    /** set only for too_large */
    readonly limit?: WorkspaceScanLimit;
  }
  | {
    /** the signal aborted first; says nothing about the workspace */
    readonly kind: "stopped";
    readonly workspace: BehaviorWorkspace;
  };

/** a workspace that cannot be read is a skip, never a thrown error */
export interface WorkspaceBehaviorSource {
  /** stopped only once signal aborts, which it checks between files */
  summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors>;
}
