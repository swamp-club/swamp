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

import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceWorkflows,
  WorkspaceWorkflowSource,
} from "../../domain/workflows/workspace_workflow_source.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  liveFileReader,
  liveWorkflowReader,
  scanWorkspace,
} from "./definition_scan_source.ts";

/**
 * reads another workspace's marker and workflow YAML and nothing else: no
 * extension, expression or datastore resolver is ever run for it. Keeps no
 * state between calls.
 */
export class WorkflowScanSource implements WorkspaceWorkflowSource {
  readonly #limits: DefinitionScanLimits;

  constructor(limits: DefinitionScanLimits = DEFAULT_DEFINITION_SCAN_LIMITS) {
    this.#limits = limits;
  }

  async summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorkflows> {
    const limits = this.#limits;
    const scan = await scanWorkspace(
      workspace,
      limits,
      (scanned) => liveFileReader(scanned, limits.maxFileBytes),
      signal,
      {
        behaviors: false,
        workflowReaderFor: (scanned) =>
          liveWorkflowReader(scanned, limits.maxFileBytes),
      },
    );
    // scanWorkspace sets workflows whenever workflowReaderFor is given
    return scan.workflows!;
  }
}
