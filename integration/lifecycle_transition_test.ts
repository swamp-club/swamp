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

import { assertEquals } from "@std/assert";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { MethodContext } from "../src/domain/models/model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const noop = () => Promise.resolve({});

interface Harness {
  dir: string;
  change: ModelType;
  caller: ModelType;
}

/** a lifecycle type @test/change, and a caller type that runs it with runModel */
async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lifecycle-transition-" });
  const id = crypto.randomUUID().slice(0, 8);
  const change = ModelType.create(`@test/change-${id}`);
  const caller = ModelType.create(`@test/caller-${id}`);
  withMockedEnv({ SWAMP_EXPERIMENTAL_LIFECYCLES: "1" }, () => {
    modelRegistry.register({
      type: change,
      version: "2026.12.12.1",
      methods: {
        submit: {
          description: "Submit",
          arguments: z.object({}),
          execute: noop,
        },
        approve: {
          description: "Approve",
          arguments: z.object({}),
          execute: noop,
        },
      },
      lifecycle: {
        states: ["draft", "in_review", "approved"],
        initial: "draft",
        final: ["approved"],
        transitions: {
          submit: { from: ["draft"], to: "in_review" },
          approve: { from: ["in_review"], to: "approved" },
        },
      },
    });
    modelRegistry.register({
      type: caller,
      version: "2026.12.12.1",
      methods: {
        drive: {
          description: "Submits then approves the change",
          arguments: z.object({}),
          execute: async (_args: unknown, context: MethodContext) => {
            for (const method of ["submit", "approve"]) {
              const result = await context.runModel!({
                definition: "change",
                method,
              });
              if (!result.ok) throw new Error(result.error.message);
            }
            return {};
          },
        },
      },
    });
  });
  try {
    await initializeTestRepo(dir);
    const repo = createRepositoryContext({ repoDir: dir });
    try {
      await repo.definitionRepo.save(
        change,
        Definition.create({ name: "change", type: change.normalized }),
      );
      await repo.definitionRepo.save(
        caller,
        Definition.create({ name: "caller", type: caller.normalized }),
      );
    } finally {
      repo.catalogStore.close();
    }
    await fn({ dir, change, caller });
  } finally {
    modelRegistry.invalidateType(change);
    modelRegistry.invalidateType(caller);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function withRepo<T>(
  dir: string,
  fn: (repo: RepositoryContext) => Promise<T>,
): Promise<T> {
  const repo = createRepositoryContext({ repoDir: dir });
  try {
    return await fn(repo);
  } finally {
    repo.catalogStore.close();
  }
}

/** every stored _lifecycle version of the change behavior, oldest first */
async function transitions(h: Harness): Promise<Array<[unknown, unknown]>> {
  return await withRepo(h.dir, async (repo) => {
    const found = await repo.definitionRepo.findByNameGlobal("change");
    const id = found!.definition.id;
    const versions = await repo.unifiedDataRepo.listVersions(
      h.change,
      id,
      "_lifecycle",
    );
    const out: Array<[unknown, unknown]> = [];
    for (const version of versions.sort((a, b) => a - b)) {
      const bytes = await repo.unifiedDataRepo.getContent(
        h.change,
        id,
        "_lifecycle",
        version,
      );
      const record = JSON.parse(new TextDecoder().decode(bytes!));
      out.push([record.previousState, record.state]);
    }
    return out;
  });
}

const EXPECTED: Array<[unknown, unknown]> = [
  ["draft", "in_review"],
  ["in_review", "approved"],
];

async function runWorkflow(h: Harness, steps: Step[]): Promise<void> {
  await withRepo(h.dir, async (repo) => {
    const workflow = Workflow.create({
      name: `flow-${crypto.randomUUID().slice(0, 8)}`,
      jobs: [Job.create({ name: "main", steps })],
    });
    await repo.workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      repo.workflowRepo,
      repo.workflowRunRepo,
      h.dir,
      undefined,
      undefined,
      repo.catalogStore,
    );
    await collect(service.run(workflow.name));
    const run = await repo.workflowRunRepo.findLatestByWorkflowId(workflow.id);
    for (const step of run!.getJob("main")!.steps) {
      assertEquals([step.stepName, step.status], [step.stepName, "succeeded"]);
    }
  });
}

Deno.test("lifecycle transitions: behavior run records each transition", async () => {
  await withHarness(async (h) => {
    for (const method of ["submit", "approve"]) {
      await withRepo(h.dir, async (repo) => {
        const deps = await createModelMethodRunDeps(h.dir, repo, {});
        const events = await collect(
          modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: "change",
            methodName: method,
            inputs: {},
            lastEvaluated: false,
          }),
        );
        assertEquals(events.filter((e) => e.kind === "error"), []);
      });
    }
    assertEquals(await transitions(h), EXPECTED);
  });
});

Deno.test("lifecycle transitions: workflow steps record each transition", async () => {
  await withHarness(async (h) => {
    await runWorkflow(h, [
      Step.create({ name: "submit", task: StepTask.model("change", "submit") }),
      Step.create({
        name: "approve",
        task: StepTask.model("change", "approve"),
        dependsOn: [{
          step: "submit",
          condition: TriggerCondition.succeeded(),
        }],
      }),
    ]);
    assertEquals(await transitions(h), EXPECTED);
  });
});

Deno.test("lifecycle transitions: a nested runModel records each transition", async () => {
  await withHarness(async (h) => {
    await runWorkflow(h, [
      Step.create({ name: "drive", task: StepTask.model("caller", "drive") }),
    ]);
    assertEquals(await transitions(h), EXPECTED);
  });
});
