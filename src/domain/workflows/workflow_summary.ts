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
import type { Workflow } from "./workflow.ts";

/** What a workflow's steps name directly, one level deep. */
export interface WorkflowReferences {
  readonly definitions: readonly string[];
  /** normalized */
  readonly types: readonly string[];
  readonly workflows: readonly string[];
}

/** Never holds inputs, global arguments or step bodies. */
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

/** a summary as plain JSON-safe data, for a cache to store */
export interface WorkflowSummaryData {
  workspace?: { name: string; folder: string };
  id: string;
  name: string;
  description?: string;
  tags: Record<string, string>;
  jobCount: number;
  stepCount: number;
  references: { definitions: string[]; types: string[]; workflows: string[] };
  dynamicReferences: boolean;
}

export function workflowSummaryToData(
  summary: WorkflowSummary,
): WorkflowSummaryData {
  return {
    ...(summary.workspace !== undefined
      ? {
        workspace: {
          name: summary.workspace.name,
          folder: summary.workspace.folder,
        },
      }
      : {}),
    id: summary.id,
    name: summary.name,
    ...(summary.description !== undefined
      ? { description: summary.description }
      : {}),
    tags: Object.fromEntries(Object.entries(summary.tags)),
    jobCount: summary.jobCount,
    stepCount: summary.stepCount,
    references: {
      definitions: [...summary.references.definitions],
      types: [...summary.references.types],
      workflows: [...summary.references.workflows],
    },
    dynamicReferences: summary.dynamicReferences,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * The summary stored as `data`, or undefined when it is not one. Stored
 * summaries are not trusted, and are checked by hand like behavior summaries.
 */
export function workflowSummaryFromData(
  data: unknown,
): WorkflowSummary | undefined {
  if (!isRecord(data)) return undefined;
  const { id, name, description, tags, jobCount, stepCount } = data;
  const { references, dynamicReferences, workspace } = data;
  if (
    typeof id !== "string" || typeof name !== "string" ||
    (description !== undefined && typeof description !== "string") ||
    !isRecord(tags) ||
    !Object.values(tags).every((v) => typeof v === "string") ||
    !isCount(jobCount) || !isCount(stepCount) ||
    typeof dynamicReferences !== "boolean" || !isRecord(references) ||
    !isStringArray(references.definitions) ||
    !isStringArray(references.types) ||
    !isStringArray(references.workflows)
  ) {
    return undefined;
  }
  if (
    workspace !== undefined &&
    (!isRecord(workspace) || typeof workspace.name !== "string" ||
      typeof workspace.folder !== "string")
  ) {
    return undefined;
  }
  return createWorkflowSummary({
    ...(workspace !== undefined
      ? {
        workspace: {
          name: workspace.name as string,
          folder: workspace.folder as string,
        },
      }
      : {}),
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    tags: tags as Record<string, string>,
    jobCount,
    stepCount,
    references: {
      definitions: references.definitions,
      types: references.types,
      workflows: references.workflows,
    },
    dynamicReferences,
  });
}
