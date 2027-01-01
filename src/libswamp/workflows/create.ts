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

import { basename } from "@std/path";
import {
  Workflow,
  workflowNameViolation,
} from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { WorkflowNameTakenError } from "../../domain/workflows/workflow_name_taken.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { listBrokenWorkflows, workflowsDirFor } from "./broken_workflow.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { alreadyExists, forbidden, validationFailed } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface WorkflowCreateStepData {
  name: string;
  description: string;
  taskType: string;
}

export interface WorkflowCreateJobData {
  name: string;
  description: string;
  steps: WorkflowCreateStepData[];
}

export interface WorkflowCreateData {
  id: string;
  name: string;
  path: string;
  jobs: WorkflowCreateJobData[];
}

export type WorkflowCreateEvent =
  | { kind: "creating" }
  | { kind: "completed"; data: WorkflowCreateData }
  | { kind: "error"; error: SwampError };

export interface WorkflowCreateInput {
  name: string;
  /** saved as it is, in place of the example; from workflowOfDraft */
  drafted?: Workflow;
  /** asked once the name is known to be free; false saves nothing */
  authorizeDrafted?: (workflow: Workflow) => Promise<boolean>;
  /**
   * The principal that sent the request, as `kind:id`. It is recorded on the
   * span as `auth.principal.id` and is never used to authorize the create.
   */
  principalId?: string;
}

export interface WorkflowCreateDeps {
  findByName: (name: string) => Promise<Workflow | null>;
  /** a file that can't be loaded holds or declares this name */
  isBroken?: (name: string) => Promise<boolean>;
  /** never replaces: throws WorkflowNameTakenError when the file exists */
  save: (workflow: Workflow) => Promise<void>;
  getPath: (id: WorkflowId) => string;
}

export function createWorkflowCreateDeps(
  repoDir: string,
  injectedWorkflowRepo?: WorkflowRepository,
): WorkflowCreateDeps {
  const repo = injectedWorkflowRepo ?? new YamlWorkflowRepository(repoDir);
  return {
    findByName: (name) => repo.findByName(name),
    isBroken: async (name) =>
      (await listBrokenWorkflows(workflowsDirFor(repoDir))).some((broken) =>
        broken.name === name ||
        basename(broken.file) === `workflow-${name}.yaml`
      ),
    save: (workflow) => repo.create(workflow),
    getPath: (id) => repo.getPath(id),
  };
}

function exampleWorkflow(name: string): Workflow {
  // Create workflow with a default job (schema requires at least one job)
  const defaultJob = Job.create({
    name: "main",
    description: "Main job (edit or replace)",
    steps: [
      Step.create({
        name: "example",
        description: "Example step (edit or replace)",
        task: StepTask.model("example-behavior", "run"),
      }),
    ],
  });
  return Workflow.create({ name, jobs: [defaultJob] });
}

function nameTaken(name: string): SwampError {
  return {
    ...alreadyExists("Workflow", name),
    message: new WorkflowNameTakenError(name).message,
  };
}

export async function* workflowCreate(
  ctx: LibSwampContext,
  deps: WorkflowCreateDeps,
  input: WorkflowCreateInput,
): AsyncIterable<WorkflowCreateEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.workflow.create",
      {
        "workflow.name": input.name,
        ...(input.principalId
          ? { "auth.principal.id": input.principalId }
          : {}),
      },
      (async function* () {
        yield { kind: "creating" };

        ctx.logger.debug`Creating workflow: name=${input.name}`;

        const { drafted } = input;
        if (drafted !== undefined && drafted.name !== input.name) {
          yield {
            kind: "error",
            error: validationFailed(
              `The drafted workflow is named '${drafted.name}', not '${input.name}'`,
            ),
          };
          return;
        }

        const nameViolation = workflowNameViolation(input.name);
        if (nameViolation) {
          yield {
            kind: "error",
            error: validationFailed(
              `Invalid workflow name: ${input.name}. ${nameViolation}`,
            ),
          };
          return;
        }

        // first, since the lookup throws on a broken file under this name
        if (await deps.isBroken?.(input.name)) {
          yield { kind: "error", error: nameTaken(input.name) };
          return;
        }

        const existing = await deps.findByName(input.name);
        if (existing) {
          yield {
            kind: "error",
            error: alreadyExists("Workflow", input.name),
          };
          return;
        }

        if (
          drafted !== undefined && input.authorizeDrafted !== undefined &&
          !await input.authorizeDrafted(drafted)
        ) {
          yield {
            kind: "error",
            error: forbidden(`Not allowed to create workflow '${input.name}'`),
          };
          return;
        }

        const workflow = drafted ?? exampleWorkflow(input.name);

        try {
          await deps.save(workflow);
        } catch (error) {
          if (!(error instanceof WorkflowNameTakenError)) throw error;
          yield { kind: "error", error: nameTaken(input.name) };
          return;
        }

        ctx.logger.debug`Created workflow with ID: ${workflow.id}`;

        const jobs: WorkflowCreateJobData[] = workflow.jobs.map((job) => ({
          name: job.name,
          description: job.description ?? "",
          steps: job.steps.map((step) => ({
            name: step.name,
            description: step.description ?? "",
            taskType: step.task.data.type,
          })),
        }));

        const data: WorkflowCreateData = {
          id: workflow.id,
          name: workflow.name,
          path: deps.getPath(workflow.id),
          jobs,
        };

        yield { kind: "completed", data };
      })(),
    ));
}
