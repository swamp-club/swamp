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

import type { StepRunLike, WorkflowDefinitionLike } from "./run_graph_model.ts";

/** What the run panel says a step is and does. */
export interface StepFacts {
  description?: string;
  taskType?: string;
  /** The behavior that ran, by the name its page is found under. */
  behavior?: string;
  method?: string;
  /** Input names only: the values are expressions that may carry secrets. */
  inputs: string[];
}

export interface JobFacts {
  description?: string;
  steps: ReadonlyMap<string, StepFacts>;
}

export type DefinitionIndex = ReadonlyMap<string, JobFacts>;

/** A literal name; an expression is resolved only at run time, so it names nothing yet. */
function literal(value: unknown): string | undefined {
  const t = text(value);
  return t === undefined || t.includes("${{") ? undefined : t;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

/** The definition's jobs and steps by name; steps per job, since names repeat across jobs. */
export function indexDefinition(
  definition: WorkflowDefinitionLike | null | undefined,
): DefinitionIndex {
  const jobs = new Map<string, JobFacts>();
  for (const job of definition?.jobs ?? []) {
    const steps = new Map<string, StepFacts>();
    for (const step of job.steps ?? []) {
      const task = step.task ?? {};
      const isMethod = task.type === "model_method";
      const inputs = isMethod && task.inputs && typeof task.inputs === "object"
        ? Object.keys(task.inputs)
        : [];
      steps.set(step.name, {
        description: text(step.description),
        taskType: text(task.type),
        behavior: isMethod
          ? literal(task.modelIdOrName) ?? literal(task.modelName)
          : undefined,
        method: isMethod ? literal(task.methodName) : undefined,
        inputs,
      });
    }
    jobs.set(job.name, { description: text(job.description), steps });
  }
  return jobs;
}

const DEFINITION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A method only beside the behavior it belongs to: a report's with the tags'
 * behavior, the definition's unless the tags name a different behavior.
 */
function pairedMethod(
  tagBehavior: string | undefined,
  reportMethod: string | undefined,
  definition: StepFacts | undefined,
): string | undefined {
  if (tagBehavior === undefined) return definition?.method;
  if (reportMethod !== undefined) return reportMethod;
  const named = definition?.behavior;
  // an id cannot be compared with a name, so it is taken to agree
  const agrees = named === undefined || named === tagBehavior ||
    DEFINITION_ID.test(named);
  return agrees ? definition?.method : undefined;
}

/** The one value every candidate agrees on, or undefined when none or several. */
function sole(values: Iterable<string>): string | undefined {
  const set = new Set(values);
  return set.size === 1 ? [...set][0] : undefined;
}

/**
 * A step's facts, the run's own record first: runs do not record their workflow
 * version, so tags on what the step saved win over a definition that may have changed.
 */
export function stepFacts(
  index: DefinitionIndex | undefined,
  jobName: string,
  step: Pick<StepRunLike, "name" | "dataArtifacts">,
): StepFacts | undefined {
  const fromDefinition = index?.get(jobName)?.steps.get(step.name);
  const refs = step.dataArtifacts ?? [];
  const behavior = sole(
    refs.flatMap((r) =>
      r.tags?.modelName && r.tags.reportScope !== "workflow"
        ? [r.tags.modelName]
        : []
    ),
  );
  const reportMethod = sole(
    refs.flatMap((r) =>
      r.tags?.type === "report" && r.tags.reportScope === "method" &&
        r.tags.methodName
        ? [r.tags.methodName]
        : []
    ),
  );
  if (!fromDefinition && behavior === undefined) return undefined;
  return {
    description: fromDefinition?.description,
    taskType: fromDefinition?.taskType,
    behavior: behavior ?? fromDefinition?.behavior,
    method: pairedMethod(behavior, reportMethod, fromDefinition),
    inputs: fromDefinition?.inputs ?? [],
  };
}
