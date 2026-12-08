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

import type { BehaviorWorkspace } from "../models/behavior_summary.ts";
import type {
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../models/workspace_behavior_source.ts";
import type { WorkflowSummary } from "./workflow_summary.ts";

/** a folder that may hold the workspace's workflows and was not searched */
export type UnsearchedWorkflowFolder =
  | {
    readonly kind: "workflows_dir";
    /** as the marker names it, else the default; a placeholder when not a string */
    readonly folder: string;
    readonly reason: "outside_workspace" | "unreadable";
  }
  | {
    readonly kind: "workflows_dir";
    readonly folder: string;
    readonly reason: "too_large";
    readonly limit: WorkspaceScanLimit;
  }
  /** source extensions are resolved only by loading them */
  | { readonly kind: "extension_sources" }
  /** a pulled extension's workflows folder has an entry, or one could not be ruled out */
  | { readonly kind: "pulled_extensions" };

export type WorkspaceWorkflows =
  | {
    readonly kind: "scanned";
    /** the folder is the workspace's real path */
    readonly workspace: BehaviorWorkspace;
    readonly summaries: readonly WorkflowSummary[];
    /** files the scan could not read as a workflow, never logged one by one */
    readonly brokenFiles: number;
    /** absent when every folder that may hold workflows was searched */
    readonly unsearched?: readonly UnsearchedWorkflowFolder[];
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
export interface WorkspaceWorkflowSource {
  /** stopped only once signal aborts, which it checks between files */
  summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorkflows>;
}
