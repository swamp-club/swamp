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

import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import type { RunRetentionSource } from "../../domain/retention/run_retention.ts";
import { effectiveRunRetentionOf } from "../retention/run_overrides.ts";
import type { InputsSchema } from "../../domain/definitions/definition.ts";
import type { ReportSelection } from "../../domain/reports/report_selection.ts";
import type { TriggerConditionData } from "../../domain/workflows/trigger_condition.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowGuidance } from "../../domain/workflows/workflow_guidance.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import {
  findWorkflowById,
  findWorkflowByIdOrName,
} from "../../domain/workflows/workflow_lookup.ts";
import { asStored } from "../../domain/promotion/promotion_item.ts";
import { isUuid } from "../../domain/models/model_lookup.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { notFound } from "../errors.ts";
import { type LookupOptions, selectLookup } from "../lookup_by_id.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface WorkflowGetJobDependency {
  job: string;
  condition: TriggerConditionData;
}

export interface WorkflowGetStepDependency {
  step: string;
  condition: TriggerConditionData;
}

export interface WorkflowGetData {
  id: string;
  name: string;
  description?: string;
  guidance?: WorkflowGuidance;
  version: number;
  inputs?: InputsSchema;
  trigger?: {
    schedule?: string;
    inputs?: Record<string, unknown>;
    signal?: { key: string; scope?: string; inputs?: Record<string, unknown> };
  };
  tags: Record<string, string>;
  reports?: ReportSelection;
  jobs: {
    name: string;
    description?: string;
    dependsOn: WorkflowGetJobDependency[];
    steps: {
      name: string;
      description?: string;
      dependsOn: WorkflowGetStepDependency[];
      task: {
        type: string;
        [key: string]: unknown;
      };
    }[];
  }[];
  /** absent when a serve caller asks for a file outside the serve's repo */
  path?: string;
  /** stored, whole */
  definition?: Record<string, unknown>;
  runRetention?: WorkflowRunRetention;
}

export interface WorkflowRunRetention {
  duration: string;
  source: RunRetentionSource;
  /** false when only swamp run gc applies it */
  enforced: boolean;
}

export interface WorkflowGetOptions extends LookupOptions {
  withDefinition?: boolean;
  /** derived, so left out by default: get output is edited and sent back */
  withRunRetention?: boolean;
}

export type WorkflowGetEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowGetData }
  | { kind: "error"; error: SwampError };

export interface WorkflowGetDeps {
  findWorkflow: (idOrName: string) => Promise<Workflow | null>;
  findWorkflowById?: (
    id: string,
    expectedName?: string,
  ) => Promise<Workflow | null>;
  getWorkflowPath: (id: WorkflowId) => string | undefined;
  /** absent, the reply carries no run retention */
  runRetention?: (workflow: Workflow) => Promise<WorkflowRunRetention>;
}

export function createWorkflowGetDeps(
  workflowRepo: WorkflowRepository,
  repoDir?: string,
): WorkflowGetDeps {
  return {
    findWorkflow: (idOrName) => findWorkflowByIdOrName(workflowRepo, idOrName),
    findWorkflowById: (id, expectedName) =>
      findWorkflowById(workflowRepo, id, expectedName),
    getWorkflowPath: (id) => workflowRepo.getPath(id),
    ...(repoDir === undefined ? {} : {
      runRetention: async (workflow) => {
        const marker = await new RepoMarkerRepository().read(
          RepoPath.create(repoDir),
        );
        const { duration, source, enforced } = await effectiveRunRetentionOf(
          workflowRepo,
          workflow,
          RetentionPolicy.fromConfig(marker?.garbageCollection),
        );
        return { duration, source, enforced };
      },
    }),
  };
}

/** a hint beside the definition: failing to read it never fails the get */
async function runRetentionOf(
  deps: WorkflowGetDeps,
  workflow: Workflow,
): Promise<WorkflowRunRetention | undefined> {
  if (!deps.runRetention) return undefined;
  try {
    return await deps.runRetention(workflow);
  } catch {
    return undefined;
  }
}

export async function* workflowGet(
  _ctx: LibSwampContext,
  deps: WorkflowGetDeps,
  workflowIdOrName: string,
  options: WorkflowGetOptions = {},
): AsyncIterable<WorkflowGetEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.get",
    { "workflow.id_or_name": workflowIdOrName },
    (async function* () {
      yield { kind: "resolving" };

      const findWorkflow = selectLookup(
        "workflow get",
        options.byId,
        deps.findWorkflow,
        deps.findWorkflowById,
        options.expectedName,
      );
      const workflow = await findWorkflow(workflowIdOrName);

      if (!workflow) {
        yield { kind: "error", error: notFound("Workflow", workflowIdOrName) };
        return;
      }

      const path = deps.getWorkflowPath(workflow.id);
      const runRetention = options.withRunRetention
        ? await runRetentionOf(deps, workflow)
        : undefined;
      const data: WorkflowGetData = {
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        ...(workflow.guidance !== undefined &&
          { guidance: { ...workflow.guidance } }),
        version: workflow.version,
        inputs: workflow.inputs,
        trigger: workflow.trigger,
        tags: workflow.tags,
        reports: workflow.reports,
        jobs: workflow.jobs.map((job) => ({
          name: job.name,
          description: job.description,
          dependsOn: job.dependsOn.map((d) => ({
            job: d.job,
            condition: d.condition.toData(),
          })),
          steps: job.steps.map((step) => ({
            name: step.name,
            description: step.description,
            dependsOn: step.dependsOn.map((d) => ({
              step: d.step,
              condition: d.condition.toData(),
            })),
            task: step.task.toData(),
          })),
        })),
        ...(path !== undefined ? { path } : {}),
        ...(options.withDefinition
          ? { definition: asStored(workflow.toData()) }
          : {}),
        ...(runRetention === undefined ? {} : { runRetention }),
      };

      yield { kind: "completed", data };
    })(),
  );
}

export { isUuid };
