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

import { assert, assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { YamlEvaluatedWorkflowRepository } from "../src/infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createWorkflowEvaluateDeps,
  workflowEvaluate,
} from "../src/libswamp/workflows/evaluate.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

type RepositoryContext = ReturnType<typeof createRepositoryContext>;

interface Execution {
  since: string;
  stamp: string;
  label?: string;
}

const SINCE = "${{ (now() - duration('72h')).format('%Y-%m-%d') }}";
const STAMP = "${{ now() }}";

async function withRepo(
  fn: (
    repo: RepositoryContext,
    dir: string,
    type: ModelType,
    executions: Execution[],
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-clock-" });
  const repo = createRepositoryContext({ repoDir: dir });
  const type = ModelType.create(`test/clock-${crypto.randomUUID()}`);
  const executions: Execution[] = [];
  modelRegistry.register({
    type,
    version: "2026.12.08.1",
    methods: {
      run: {
        description: "Capture resolved clock arguments in process",
        arguments: z.object({
          since: z.string(),
          stamp: z.string(),
          label: z.string().optional(),
        }),
        execute: (args) => {
          executions.push(args as Execution);
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  });
  try {
    await fn(repo, dir, type, executions);
  } finally {
    repo.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function assertReadWithin(
  execution: Execution,
  before: number,
  after: number,
): void {
  const at = Date.parse(execution.stamp);
  assertEquals(new Date(at).toISOString(), execution.stamp);
  assert(
    at >= before && at <= after,
    `${execution.stamp} is outside the run`,
  );
  const threeDays = 72 * 3_600_000;
  assert(
    [utcDay(before - threeDays), utcDay(after - threeDays)].includes(
      execution.since,
    ),
    `since ${execution.since} is not three days before the run`,
  );
}

async function runWorkflow(
  repo: RepositoryContext,
  dir: string,
  name: string,
  lastEvaluated = false,
) {
  const deps = await createWorkflowRunDeps(dir, repo, {
    type: "filesystem",
    path: join(dir, ".swamp"),
  });
  const service = deps.createExecutionService(
    repo.workflowRepo,
    repo.workflowRunRepo,
    dir,
    repo.catalogStore,
  );
  return await service.execute(name, { lastEvaluated, inputs: {} });
}

async function runModel(dir: string, lastEvaluated = false): Promise<void> {
  const repo = createRepositoryContext({ repoDir: dir });
  try {
    const deps = await createModelMethodRunDeps(dir, repo);
    const events = await collect(modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "clock-consumer",
      methodName: "run",
      inputs: {},
      lastEvaluated,
    }));
    assertEquals(events.filter((e) => e.kind === "error"), []);
    assertEquals(events.at(-1)?.kind, "completed");
  } finally {
    repo.catalogStore.close();
  }
}

function clockWorkflow(type: ModelType): Workflow {
  return Workflow.create({
    name: `clock-${crypto.randomUUID()}`,
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "read",
          task: StepTask.directExecution(
            type.normalized,
            "clock-consumer",
            "run",
            { since: SINCE, stamp: STAMP, label: "nightly" },
          ),
        }),
        Step.create({
          name: "skipped-by-clock",
          guard: "${{ now().getFullYear() > 2000 }}",
          task: StepTask.directExecution(
            type.normalized,
            "clock-consumer",
            "run",
            { since: SINCE, stamp: STAMP, label: "guarded" },
          ),
        }),
      ],
    })],
  });
}

Deno.test("clock expressions: a workflow step reads the clock when it runs, and a --last-evaluated replay reads it again", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    const workflow = clockWorkflow(type);
    await repo.workflowRepo.save(workflow);

    const before = Date.now();
    const run = await runWorkflow(repo, dir, workflow.name);
    const after = Date.now();
    assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
    // the guard is true, so only the unguarded step ran
    assertEquals(executions.map((e) => e.label), ["nightly"]);
    assertReadWithin(executions[0], before, after);

    const cached = await new YamlEvaluatedWorkflowRepository(dir)
      .findByNameWithProvenance(workflow.name);
    assertExists(cached);
    const cachedInputs = cached.workflow.jobs[0].steps[0].task.data as {
      inputs: Record<string, unknown>;
    };
    assertEquals(cachedInputs.inputs, {
      since: SINCE,
      stamp: STAMP,
      label: "nightly",
    });
    assertEquals(
      cached.workflow.jobs[0].steps[1].guard,
      "${{ now().getFullYear() > 2000 }}",
    );

    const replayBefore = Date.now();
    const replay = await runWorkflow(repo, dir, workflow.name, true);
    const replayAfter = Date.now();
    assertEquals(replay.status, "succeeded", JSON.stringify(replay.toData()));
    assertEquals(executions.map((e) => e.label), ["nightly", "nightly"]);
    assertReadWithin(executions[1], replayBefore, replayAfter);
  });
});

Deno.test("clock expressions: swamp workflow evaluate keeps clock reads raw, and the run replayed from it reads the clock", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    const workflow = clockWorkflow(type);
    await repo.workflowRepo.save(workflow);

    const events = await collect(workflowEvaluate(
      createLibSwampContext(),
      createWorkflowEvaluateDeps(dir, repo.workflowRepo),
      { workflowIdOrName: workflow.name, inputs: {} },
    ));
    assertEquals(events.at(-1)?.kind, "completed");
    const cached = await new YamlEvaluatedWorkflowRepository(dir)
      .findByNameWithProvenance(workflow.name);
    assertExists(cached);
    const inputs = (cached.workflow.jobs[0].steps[0].task.data as {
      inputs: Record<string, unknown>;
    }).inputs;
    assertEquals(inputs.since, SINCE);
    assertEquals(inputs.stamp, STAMP);
    assertEquals(cached.authoredExpressions.has(STAMP), true);

    const before = Date.now();
    const run = await runWorkflow(repo, dir, workflow.name, true);
    const after = Date.now();
    assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
    assertEquals(executions.length, 1);
    assertReadWithin(executions[0], before, after);
  });
});

Deno.test("clock expressions: forEach items that read the clock are read again on a --last-evaluated replay of workflow evaluate's cache", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    const workflow = Workflow.create({
      name: `clock-each-${crypto.randomUUID()}`,
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "each-${{ self.label }}",
          forEach: { item: "label", in: "${{ ['a', now().format('%Y')] }}" },
          task: StepTask.directExecution(
            type.normalized,
            "clock-consumer",
            "run",
            { since: SINCE, stamp: STAMP, label: "${{ self.label }}" },
          ),
        })],
      })],
    });
    await repo.workflowRepo.save(workflow);
    const events = await collect(workflowEvaluate(
      createLibSwampContext(),
      createWorkflowEvaluateDeps(dir, repo.workflowRepo),
      { workflowIdOrName: workflow.name, inputs: {} },
    ));
    assertEquals(events.at(-1)?.kind, "completed");
    const cached = await new YamlEvaluatedWorkflowRepository(dir)
      .findByNameWithProvenance(workflow.name);
    assertExists(cached);
    assertEquals(cached.workflow.jobs[0].steps.length, 1);
    assertEquals(
      cached.workflow.jobs[0].steps[0].forEach?.in,
      "${{ ['a', now().format('%Y')] }}",
    );

    const before = Date.now();
    const run = await runWorkflow(repo, dir, workflow.name, true);
    const after = Date.now();
    assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
    assertEquals(executions.length, 2);
    const years = [before, after].map((ms) =>
      String(new Date(ms).getUTCFullYear())
    );
    assertEquals(executions[0].label, "a");
    assert(years.includes(executions[1].label!), executions[1].label);
    for (const execution of executions) {
      assertReadWithin(execution, before, after);
    }
  });
});

Deno.test("clock expressions: a behavior run reads the clock in its definition, and a --last-evaluated replay reads it again", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    await repo.definitionRepo.save(
      type,
      Definition.create({
        name: "clock-consumer",
        methods: {
          run: {
            arguments: {
              since: SINCE,
              stamp: STAMP,
              label: "${{ 'def-' + now().format('%Y') }}",
            },
          },
        },
      }),
    );

    const before = Date.now();
    await runModel(dir);
    const after = Date.now();
    assertEquals(executions.length, 1);
    assertReadWithin(executions[0], before, after);
    assert(
      [
        `def-${new Date(before).getUTCFullYear()}`,
        `def-${new Date(after).getUTCFullYear()}`,
      ].includes(executions[0].label!),
    );

    const cached = await repo.evaluatedDefinitionRepo.findByNameWithProvenance(
      type,
      "clock-consumer",
    );
    assertExists(cached);
    assertEquals(cached.definition.getMethodArguments("run").stamp, STAMP);
    assertEquals(cached.definition.getMethodArguments("run").since, SINCE);

    const replayBefore = Date.now();
    await runModel(dir, true);
    const replayAfter = Date.now();
    assertEquals(executions.length, 2);
    assertReadWithin(executions[1], replayBefore, replayAfter);
  });
});

Deno.test("clock expressions: a guard that reads the clock decides at step time", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    const workflow = Workflow.create({
      name: `clock-guard-${crypto.randomUUID()}`,
      jobs: [Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "runs",
            guard: "${{ now() < timestamp('2000-01-01T00:00:00Z') }}",
            task: StepTask.directExecution(
              type.normalized,
              "clock-consumer",
              "run",
              { since: SINCE, stamp: STAMP, label: "ran" },
            ),
          }),
          Step.create({
            name: "skipped",
            guard: "${{ now().format('%Y') != '1999' }}",
            task: StepTask.directExecution(
              type.normalized,
              "clock-consumer",
              "run",
              { since: SINCE, stamp: STAMP, label: "skipped" },
            ),
          }),
        ],
      })],
    });
    await repo.workflowRepo.save(workflow);
    const run = await runWorkflow(repo, dir, workflow.name);
    assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
    assertEquals(executions.map((e) => e.label), ["ran"]);
  });
});

Deno.test("clock expressions: an unsupported directive fails the step and names it", async () => {
  await withRepo(async (repo, dir, type, executions) => {
    const workflow = Workflow.create({
      name: `clock-bad-${crypto.randomUUID()}`,
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "bad",
          task: StepTask.directExecution(
            type.normalized,
            "clock-consumer",
            "run",
            { since: "${{ now().format('%Y-%Q') }}", stamp: STAMP },
          ),
        })],
      })],
    });
    await repo.workflowRepo.save(workflow);
    const run = await runWorkflow(repo, dir, workflow.name);
    assertEquals(run.status, "failed");
    const text = JSON.stringify(run.toData());
    assert(text.includes("unsupported directive %Q"), text);
    assertEquals(executions, []);
  });
});
