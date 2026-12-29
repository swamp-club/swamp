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

import "../src/domain/models/models.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import {
  Definition,
  type InputsSchema,
} from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import { workflowRun } from "../src/libswamp/workflows/run.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";

await initializeLogging({});

const BRANCH: InputsSchema = {
  properties: { branch: { type: "string", pattern: "^[a-z]+$" } },
  required: ["branch"],
};

type Repo = ReturnType<typeof createRepositoryContext>;

async function withRepo(
  fn: (dir: string, repo: Repo, executions: string[]) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-input-keywords-" });
  const type = ModelType.create(`test/input-keywords-${crypto.randomUUID()}`);
  const executions: string[] = [];
  modelRegistry.register({
    type,
    version: "2026.12.07.1",
    methods: {
      run: {
        description: "Record the value it is given",
        arguments: z.object({ value: z.string() }),
        execute: (args) => {
          executions.push((args as { value: string }).value);
          return Promise.resolve({});
        },
      },
    },
  });
  try {
    await Deno.mkdir(join(dir, "models"), { recursive: true });
    await new RepoMarkerRepository().write(RepoPath.create(dir), {
      swampVersion: "0.1.0",
      initializedAt: "2026-12-07T00:00:00.000Z",
      repoId: crypto.randomUUID(),
      tools: [],
    });
    const repo = createRepositoryContext({ repoDir: dir });
    try {
      await repo.definitionRepo.save(
        type,
        Definition.create({ name: "plain", type: type.normalized }),
      );
      await repo.definitionRepo.save(
        type,
        Definition.create({
          name: "guarded",
          type: type.normalized,
          inputs: BRANCH,
          methods: {
            run: { arguments: { value: "${{ inputs.branch }}" } },
          },
        }),
      );
      // declares branch but its run method never reads it
      await repo.definitionRepo.save(
        type,
        Definition.create({
          name: "multi",
          type: type.normalized,
          inputs: BRANCH,
          methods: { run: { arguments: { value: "fixed" } } },
        }),
      );
      await fn(dir, repo, executions);
    } finally {
      repo.catalogStore.close();
    }
  } finally {
    modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else await Deno.remove(dir, { recursive: true });
  }
}

function childWorkflow(): Workflow {
  return Workflow.create({
    name: `child-${crypto.randomUUID()}`,
    inputs: BRANCH,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "record",
        task: StepTask.model("plain", "run", {
          value: "${{ inputs.branch }}",
        }),
      })],
    })],
  });
}

Deno.test("input schema keywords: workflow run refuses an input that breaks its pattern before any step runs", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const workflow = childWorkflow();
    await repo.workflowRepo.save(workflow);

    const refused = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: workflow.name,
        inputs: { branch: "x$(id)" },
      }),
    );
    const last = refused.at(-1);
    assertEquals(last?.kind, "error");
    assertStringIncludes(
      last?.kind === "error" ? last.error.message : "",
      "branch must match the pattern ^[a-z]+$",
    );
    assertEquals(executions, []);

    const accepted = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: workflow.name,
        inputs: { branch: "main" },
      }),
    );
    assertEquals(accepted.at(-1)?.kind, "completed", JSON.stringify(accepted));
    assertEquals(executions, ["main"]);
  });
});

Deno.test("input schema keywords: a nested step forwarding a value that breaks the child's pattern never starts the child", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const child = childWorkflow();
    await repo.workflowRepo.save(child);
    const parent = Workflow.create({
      name: `parent-${crypto.randomUUID()}`,
      inputs: { properties: { raw: { type: "string" } } },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-child",
          task: StepTask.workflow(child.name, {
            branch: "${{ inputs.raw }}",
          }),
        })],
      })],
    });
    await repo.workflowRepo.save(parent);

    const events = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: parent.name,
        inputs: { raw: "a;b" },
      }),
    );
    assertStringIncludes(
      JSON.stringify(events),
      "branch must match the pattern ^[a-z]+$",
    );
    assertEquals(executions, []);
  });
});

Deno.test("input schema keywords: behavior run refuses an input that breaks the definition's pattern", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createModelMethodRunDeps(dir, repo, {
      directExecution: true,
    });
    const refused = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "guarded",
        methodName: "run",
        inputs: { branch: "../etc" },
        lastEvaluated: false,
      }),
    );
    const last = refused.at(-1);
    assertEquals(last?.kind, "error");
    assertStringIncludes(
      last?.kind === "error" ? last.error.message : "",
      "branch must match the pattern ^[a-z]+$",
    );
    assertEquals(executions, []);

    const accepted = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "guarded",
        methodName: "run",
        inputs: { branch: "main" },
        lastEvaluated: false,
      }),
    );
    assertEquals(accepted.at(-1)?.kind, "completed", JSON.stringify(accepted));
    assertEquals(executions, ["main"]);
  });
});

Deno.test("input schema keywords: a workflow step forwarding a value that breaks the behavior's pattern never runs the method", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const workflow = Workflow.create({
      name: `forward-${crypto.randomUUID()}`,
      inputs: { properties: { b: { type: "string" } } },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-guarded",
          task: StepTask.model("guarded", "run", {
            branch: "${{ inputs.b }}",
          }),
        })],
      })],
    });
    await repo.workflowRepo.save(workflow);

    const refused = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: workflow.name,
        inputs: { b: "UPPER;id" },
      }),
    );
    assertStringIncludes(
      JSON.stringify(refused),
      'Inputs for behavior \\"guarded\\" do not match its input schema',
    );
    assertEquals(executions, []);

    const accepted = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: workflow.name,
        inputs: { b: "main" },
      }),
    );
    assertEquals(accepted.at(-1)?.kind, "completed", JSON.stringify(accepted));
    assertEquals(executions, ["main"]);
  });
});

Deno.test("input schema keywords: authored expression text embedded in a caller's value does not skip the behavior's pattern", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const forward = Workflow.create({
      name: `forward-${crypto.randomUUID()}`,
      inputs: { properties: { b: { type: "string" } } },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-guarded",
          task: StepTask.model("guarded", "run", {
            branch: "${{ inputs.b }}",
          }),
        })],
      })],
    });
    // the definition reads inputs.branch straight from the workflow's inputs
    const direct = Workflow.create({
      name: `direct-${crypto.randomUUID()}`,
      inputs: { properties: { branch: { type: "string" } } },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-guarded",
          task: StepTask.model("guarded", "run", {}),
        })],
      })],
    });
    await repo.workflowRepo.save(forward);
    await repo.workflowRepo.save(direct);

    for (
      const [workflow, inputs] of [
        [forward, { b: "UPPER;id ${{ inputs.branch }}" }],
        [forward, { b: "UPPER;id ${{ inputs.b }}" }],
        [direct, { branch: "UPPER;id ${{ inputs.branch }}" }],
      ] as const
    ) {
      const events = await collect(
        workflowRun(createLibSwampContext(), deps, {
          workflowIdOrName: workflow.name,
          inputs,
        }),
      );
      assertStringIncludes(
        JSON.stringify(events),
        "branch must match the pattern ^[a-z]+$",
        JSON.stringify(inputs),
      );
    }
    assertEquals(executions, []);
  });
});

Deno.test("input schema keywords: a workflow input sharing a name with a behavior input the method never reads does not fail the step", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const workflow = Workflow.create({
      name: `collide-${crypto.randomUUID()}`,
      inputs: { properties: { branch: { type: "string" } } },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-plain",
          task: StepTask.model("multi", "run", {}),
        })],
      })],
    });
    await repo.workflowRepo.save(workflow);
    const events = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: workflow.name,
        inputs: { branch: "us-east-1" },
      }),
    );
    assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events));
    assertEquals(executions, ["fixed"]);
  });
});

const AUTHORED_DEFAULT: InputsSchema = {
  properties: {
    branch: {
      type: "string",
      pattern: "^[a-z]+$",
      maxLength: 8,
      default: "${{ 'main' }}",
    },
  },
};

function defaultedWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    inputs: AUTHORED_DEFAULT,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "record",
        task: StepTask.model("plain", "run", {
          value: "${{ inputs.branch }}",
        }),
      })],
    })],
  });
}

Deno.test("input schema keywords: an expression default is resolved before its pattern applies, at workflow run and a nested handoff", async () => {
  await withRepo(async (dir, repo, executions) => {
    const deps = await createWorkflowRunDeps(dir, repo, {
      type: "filesystem",
      path: join(dir, ".swamp"),
    });
    const child = defaultedWorkflow(`child-${crypto.randomUUID()}`);
    await repo.workflowRepo.save(child);
    const direct = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: child.name,
      }),
    );
    assertEquals(direct.at(-1)?.kind, "completed", JSON.stringify(direct));
    assertEquals(executions, ["main"]);

    const parent = Workflow.create({
      name: `parent-${crypto.randomUUID()}`,
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call-child",
          task: StepTask.workflow(child.name, {}),
        })],
      })],
    });
    await repo.workflowRepo.save(parent);
    const nested = await collect(
      workflowRun(createLibSwampContext(), deps, {
        workflowIdOrName: parent.name,
      }),
    );
    assertEquals(nested.at(-1)?.kind, "completed", JSON.stringify(nested));
    assertEquals(executions, ["main", "main"]);
  });
});

Deno.test("input schema keywords: an expression default is not refused as its text at behavior run", async () => {
  await withRepo(async (dir, repo, executions) => {
    const type = (await repo.definitionRepo.findByNameGlobal("plain"))!.type;
    await repo.definitionRepo.save(
      type,
      Definition.create({
        name: "defaulted",
        type: type.normalized,
        inputs: AUTHORED_DEFAULT,
        methods: { run: { arguments: { value: "${{ inputs.branch }}" } } },
      }),
    );
    const deps = await createModelMethodRunDeps(dir, repo, {
      directExecution: true,
    });
    const events = await collect(
      modelMethodRun(createLibSwampContext(), deps, {
        modelIdOrName: "defaulted",
        methodName: "run",
        inputs: {},
        lastEvaluated: false,
      }),
    );
    assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events));
    assertEquals(executions.length, 1);
  });
});
