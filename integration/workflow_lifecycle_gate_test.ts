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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import type { WorkflowExecutionEvent } from "../src/domain/workflows/execution_events.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { collect } from "../src/libswamp/testing.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

Deno.test("workflow lifecycle gate: a step running a method from the wrong state fails with wrong_state on step_failed and in the run record", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lifecycle-gate-" });
  const type = ModelType.create(`@test/lifecycle-gate-${crypto.randomUUID()}`);
  let ran = false;
  withMockedEnv(
    { SWAMP_EXPERIMENTAL_LIFECYCLES: "1" },
    () =>
      modelRegistry.register({
        type,
        version: "2026.12.12.1",
        methods: {
          approve: {
            description: "Approve",
            arguments: z.object({}),
            execute: () => {
              ran = true;
              return Promise.resolve({});
            },
          },
        },
        lifecycle: {
          states: ["draft", "approved"],
          initial: "draft",
          final: ["approved"],
          transitions: {
            submit: { from: ["draft"], to: "approved" },
            approve: { from: ["approved"] },
          },
        },
      }),
  );
  try {
    await initializeTestRepo(dir);
    const repo = createRepositoryContext({ repoDir: dir });
    try {
      await repo.definitionRepo.save(
        type,
        Definition.create({ name: "change", type: type.normalized }),
      );
      const workflow = Workflow.create({
        name: "approve-flow",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "approve",
                task: StepTask.model("change", "approve"),
              }),
            ],
          }),
        ],
      });
      await repo.workflowRepo.save(workflow);
      const service = new WorkflowExecutionService(
        repo.workflowRepo,
        repo.workflowRunRepo,
        dir,
        undefined,
        undefined,
        repo.catalogStore,
      );

      const events: WorkflowExecutionEvent[] = await collect(
        service.run(workflow.name),
      );

      const failed = events.find((event) =>
        event.kind === "step_failed" && event.stepId === "approve"
      );
      assertEquals(
        failed?.kind === "step_failed" ? failed.errorCode : undefined,
        "wrong_state",
      );
      const saved = await repo.workflowRunRepo.findLatestByWorkflowId(
        workflow.id,
      );
      const step = saved?.getJob("main")?.getStep("approve");
      assertEquals(step?.status, "failed");
      assertEquals(step?.errorCode, "wrong_state");
      assertStringIncludes(step?.error ?? "", 'in state "draft"');
      assertEquals(ran, false);
    } finally {
      repo.catalogStore.close();
    }
  } finally {
    modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
