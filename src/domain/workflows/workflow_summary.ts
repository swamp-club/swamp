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

import { containsExpression } from "../expressions/expression_parser.ts";
import type { BehaviorWorkspace } from "../models/behavior_summary.ts";
import { ModelType } from "../models/model_type.ts";
import { workflowStepTargets } from "./step_targets.ts";
// type-only: the cross-workspace scan must not load workflow.ts
import type { Workflow } from "./workflow.ts";

/** What a workflow's steps name directly, one level deep, as written. */
export interface WorkflowReferences {
  readonly definitions: readonly string[];
  /** normalized */
  readonly types: readonly string[];
  readonly workflows: readonly string[];
}

/** Never holds inputs, global arguments, expressions or step bodies. */
export interface WorkflowSummary {
  /** absent for a current repo that is not registered */
  readonly workspace?: BehaviorWorkspace;
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly jobCount: number;
  readonly stepCount: number;
  readonly references: WorkflowReferences;
  /** a reference held an expression, so it was left out */
  readonly dynamicReferences: boolean;
}

export interface WorkflowSummaryProps {
  workspace?: BehaviorWorkspace;
  id: string;
  name: string;
  description?: string;
  tags?: Readonly<Record<string, string>>;
  jobCount?: number;
  stepCount?: number;
  references?: Partial<WorkflowReferences>;
  dynamicReferences?: boolean;
}

export const emptyWorkflowReferences: WorkflowReferences = {
  definitions: [],
  types: [],
  workflows: [],
};

function sortedNames(names: readonly string[]): string[] {
  return [...new Set(names)].sort();
}

export function createWorkflowSummary(
  props: WorkflowSummaryProps,
): WorkflowSummary {
  const references = props.references ?? {};
  return {
    ...(props.workspace !== undefined
      ? {
        workspace: {
          name: props.workspace.name,
          folder: props.workspace.folder,
        },
      }
      : {}),
    id: props.id,
    name: props.name,
    ...(props.description !== undefined
      ? { description: props.description }
      : {}),
    // Object.fromEntries defines own keys, so a tag named __proto__ stays a tag.
    tags: Object.fromEntries(Object.entries(props.tags ?? {})),
    jobCount: props.jobCount ?? 0,
    stepCount: props.stepCount ?? 0,
    references: {
      definitions: sortedNames(references.definitions ?? []),
      types: sortedNames(
        (references.types ?? []).map(ModelType.normalize).filter((t) =>
          t.length > 0
        ),
      ),
      workflows: sortedNames(references.workflows ?? []),
    },
    dynamicReferences: props.dynamicReferences ?? false,
  };
}

export function workflowSummaryOf(
  workflow: Workflow,
  workspace?: BehaviorWorkspace,
): WorkflowSummary {
  const definitions: string[] = [];
  const types: string[] = [];
  const workflows: string[] = [];
  let dynamicReferences = false;
  const record = (into: string[], reference: string) => {
    if (containsExpression(reference)) dynamicReferences = true;
    else into.push(reference);
  };
  for (const target of workflowStepTargets(workflow)) {
    if (target.kind === "model") record(definitions, target.modelIdOrName);
    else if (target.kind === "direct") record(types, target.modelType);
    else record(workflows, target.workflowIdOrName);
  }
  return createWorkflowSummary({
    ...(workspace !== undefined ? { workspace } : {}),
    id: workflow.id,
    name: workflow.name,
    ...(workflow.description !== undefined
      ? { description: workflow.description }
      : {}),
    tags: workflow.tags,
    jobCount: workflow.jobs.length,
    stepCount: workflow.jobs.reduce((n, job) => n + job.steps.length, 0),
    references: { definitions, types, workflows },
    dynamicReferences,
  });
}
