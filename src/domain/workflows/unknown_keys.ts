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

/**
 * Zod strips unknown keys silently, so a typo'd key would pass and its field be
 * ignored; runs in a z.preprocess so the raw keys are seen before stripping
 */

import type { z } from "zod";
import { findClosestMatch } from "../string_distance.ts";
import { STEP_TASK_KEYS } from "./step_task.ts";

export type WorkflowEntity = "workflow" | "job" | "step";

/**
 * owned by addRemovedDriverFieldIssues, which runs first and gives its own
 * migration message
 */
const REMOVED_DRIVER_FIELDS = ["driver", "driverConfig"];

export function unknownKeyMessage(
  field: string,
  entity: WorkflowEntity,
  entityName: string | undefined,
  knownKeys: readonly string[],
): string {
  const where = entityName ? `${entity} '${entityName}'` : `${entity}`;
  const suggestion = findClosestMatch(field, [...knownKeys]);
  const didYouMean = suggestion ? ` Did you mean '${suggestion}'?` : "";
  return `Unknown key '${field}' on ${where}.${didYouMean} ` +
    `Valid ${entity} keys: ${knownKeys.join(", ")}`;
}

/**
 * chain after addRemovedDriverFieldIssues so driver and driverConfig keep their
 * specific migration message; issues fail like any schema error instead of
 * throwing
 */
export function rejectUnknownKeys(
  entity: WorkflowEntity,
  knownKeys: readonly string[],
): (data: unknown, ctx: z.RefinementCtx) => unknown {
  const known = new Set(knownKeys);
  return (data: unknown, ctx: z.RefinementCtx): unknown => {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return data;
    }
    const record = data as Record<string, unknown>;
    const entityName = typeof record.name === "string"
      ? record.name
      : undefined;
    for (const field of Object.keys(record)) {
      if (known.has(field) || REMOVED_DRIVER_FIELDS.includes(field)) {
        continue;
      }
      ctx.addIssue({
        code: "custom",
        message: unknownKeyMessage(field, entity, entityName, knownKeys),
        path: [field],
        input: data,
      });
    }
    return data;
  };
}

export interface IgnoredTaskKey {
  readonly jobName: string;
  readonly stepName: string;
  readonly taskType: string;
  readonly key: string;
  readonly path: string;
  readonly suggestion: string | undefined;
  readonly validKeys: readonly string[];
}

export function ignoredTaskKeyMessage(ignored: IgnoredTaskKey): string {
  const didYouMean = ignored.suggestion
    ? ` Did you mean '${ignored.suggestion}'?`
    : "";
  return `Unknown key '${ignored.key}' in the task of step '${ignored.stepName}' ` +
    `in job '${ignored.jobName}' (${ignored.path}) is ignored, so the step runs ` +
    `without it.${didYouMean} Valid ${ignored.taskType} task keys: ` +
    ignored.validKeys.join(", ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * read from the raw document because the task schema strips these keys; only
 * warned, since refusing would stop a workflow that loads today from loading
 */
export function ignoredStepTaskKeys(raw: unknown): IgnoredTaskKey[] {
  if (!isRecord(raw) || !Array.isArray(raw.jobs)) return [];
  const found: IgnoredTaskKey[] = [];
  raw.jobs.forEach((job, jobIndex) => {
    if (!isRecord(job) || !Array.isArray(job.steps)) return;
    job.steps.forEach((step, stepIndex) => {
      if (!isRecord(step) || !isRecord(step.task)) return;
      const task = step.task;
      if (
        typeof task.type !== "string" ||
        !Object.hasOwn(STEP_TASK_KEYS, task.type)
      ) {
        return;
      }
      const validKeys = STEP_TASK_KEYS[task.type];
      for (const key of Object.keys(task)) {
        // a key left undefined holds nothing, as the task refusals also read it
        if (validKeys.includes(key) || task[key] === undefined) continue;
        found.push(Object.freeze({
          jobName: String(job.name),
          stepName: String(step.name),
          taskType: task.type,
          key,
          path: `jobs[${jobIndex}].steps[${stepIndex}].task.${key}`,
          suggestion: findClosestMatch(key, [...validKeys]),
          validKeys,
        }));
      }
    });
  });
  return found;
}
