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
import { isUuid } from "../models/model_lookup.ts";
import type { WorkflowData } from "../workflows/workflow.ts";

export interface NamedItem {
  readonly id: string;
  readonly name: string;
}

export interface ReferenceTargets {
  readonly behaviors: readonly NamedItem[];
  readonly workflows: readonly NamedItem[];
}

export interface StepReference {
  readonly job: string;
  readonly step: string;
  readonly field: "modelIdOrName" | "modelName" | "workflowIdOrName";
  readonly value: string;
}

export interface UnresolvedStepReference extends StepReference {
  readonly reason: "not_found" | "ambiguous" | "unusable_name";
}

export type NamedStepReferences =
  | {
    readonly ok: true;
    readonly workflow: WorkflowData;
    readonly computed: readonly StepReference[];
  }
  | {
    readonly ok: false;
    readonly unresolved: readonly UnresolvedStepReference[];
  };

type Resolution =
  | { name: string }
  | { reason: UnresolvedStepReference["reason"] };

// a run looks a reference up by name before id, so a name shaped like an id stays
function resolveReference(
  value: string,
  items: readonly NamedItem[],
): Resolution {
  if (items.some((item) => item.name === value)) return { name: value };
  const matches = items.filter((item) => item.id === value);
  if (matches.length === 0) {
    return isUuid(value) ? { reason: "not_found" } : { name: value };
  }
  const { name } = matches[0];
  if (
    matches.length > 1 || items.filter((item) => item.name === name).length > 1
  ) {
    return { reason: "ambiguous" };
  }
  return containsExpression(name) ? { reason: "unusable_name" } : { name };
}

export function namedStepReferences(
  workflow: WorkflowData,
  targets: ReferenceTargets,
): NamedStepReferences {
  const named = structuredClone(workflow);
  const computed: StepReference[] = [];
  const unresolved: UnresolvedStepReference[] = [];

  for (const job of named.jobs) {
    for (const step of job.steps) {
      const resolve = (
        field: StepReference["field"],
        value: string,
        items: readonly NamedItem[],
      ): string => {
        const reference = { job: job.name, step: step.name, field, value };
        if (containsExpression(value)) {
          computed.push(reference);
          return value;
        }
        const resolution = resolveReference(value, items);
        if ("name" in resolution) return resolution.name;
        unresolved.push({ ...reference, reason: resolution.reason });
        return value;
      };

      const task = step.task;
      if (task.type === "workflow") {
        task.workflowIdOrName = resolve(
          "workflowIdOrName",
          task.workflowIdOrName,
          targets.workflows,
        );
      } else if (task.type === "model_method") {
        if (task.modelIdOrName) {
          task.modelIdOrName = resolve(
            "modelIdOrName",
            task.modelIdOrName,
            targets.behaviors,
          );
        } else if (task.modelName) {
          // direct execution adopts a stored behavior by id as well as by name
          task.modelName = resolve(
            "modelName",
            task.modelName,
            targets.behaviors,
          );
        }
      }
    }
  }

  return unresolved.length > 0
    ? { ok: false, unresolved }
    : { ok: true, workflow: named, computed };
}
