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

import { parse as parseYaml } from "@std/yaml";
import {
  Workflow,
  type WorkflowData,
} from "../../domain/workflows/workflow.ts";
import { isWorkflowDocument } from "../../domain/workflows/workflow_document.ts";

export type WorkflowFileParse =
  | { kind: "workflow"; workflow: Workflow }
  | { kind: "empty" }
  | { kind: "broken"; error: unknown };

// the scan lists by this rule too, so it never reports a file the repository skips
export function isPrimaryWorkflowFileName(name: string): boolean {
  return name.startsWith("workflow-") && name.endsWith(".yaml");
}

/**
 * requireJobs reads a document without a top-level jobs key as empty, as the
 * extension workflow repository skips manifests and data files it ships
 */
export function parseWorkflowText(
  text: string,
  options: { readonly requireJobs?: boolean } = {},
): WorkflowFileParse {
  try {
    const data = parseYaml(text) as WorkflowData | null;
    if (!data) return { kind: "empty" };
    if (options.requireJobs && !isWorkflowDocument(data)) {
      return { kind: "empty" };
    }
    return { kind: "workflow", workflow: Workflow.fromData(data) };
  } catch (error) {
    return { kind: "broken", error };
  }
}
