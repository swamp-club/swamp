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
import { createDirectTypeResolver } from "../src/cli/direct_type_resolver.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";

import "../src/domain/models/models.ts";

await initializeLogging({});

type Globals = Record<string, unknown>;

const NAME = "deploy";

async function withFixture(
  fn: (f: {
    repo: ReturnType<typeof createRepositoryContext>;
    type: ModelType;
    ranWith: Globals[];
    runStep: (
      inputs: Globals,
      globalArgs?: Globals,
      method?: string,
    ) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-left-out-globals-" });
  const repo = createRepositoryContext({ repoDir: dir });
  const type = ModelType.create(`test/left-out-${crypto.randomUUID()}`);
  const ranWith: Globals[] = [];
  modelRegistry.register({
    type,
    version: "2026.12.29.1",
    globalArguments: z.object({
      region: z.string().optional(),
      force: z.boolean().optional(),
      host: z.string().optional(),
    }),
    methods: {
      record: {
        description: "Records the global arguments it ran with",
        arguments: z.object({}),
        execute: (_args, context) => {
          ranWith.push({ ...context.globalArgs });
          return Promise.resolve({ dataHandles: [] });
        },
      },
      connect: {
        description: "Has its own host, which hides the global one",
        arguments: z.object({ host: z.string() }),
        execute: (args, context) => {
          const { host } = args as { host: string };
          ranWith.push({ ...context.globalArgs, connectedTo: host });
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  });
  try {
    await fn({
      repo,
      type,
      ranWith,
      runStep: async (inputs, globalArgs, method = "record") => {
        const workflow = Workflow.create({
          name: `w-${crypto.randomUUID()}`,
          jobs: [Job.create({
            name: "main",
            steps: [Step.create({
              name: "record",
              task: StepTask.directExecution(
                type.normalized,
                NAME,
                method,
                inputs,
                globalArgs,
              ),
            })],
          })],
        });
        await repo.workflowRepo.save(workflow);
        const run = await new WorkflowExecutionService(
          repo.workflowRepo,
          repo.workflowRunRepo,
          dir,
          undefined,
          undefined,
          repo.catalogStore,
          createDirectTypeResolver(dir, repo),
        ).execute(workflow.name, {});
        assertEquals(run.status, "succeeded");
      },
    });
  } finally {
    modelRegistry.invalidateType(type);
    repo.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

for (const form of ["inputs", "globalArgs"] as const) {
  Deno.test(`workflow run: a direct step leaving a global argument out of ${form} runs without the value an earlier run gave`, async () => {
    await withFixture(async ({ repo, ranWith, runStep }) => {
      const run = (globals: Globals) =>
        form === "inputs" ? runStep(globals) : runStep({}, globals);
      await run({ region: "us", force: true });
      await run({ region: "us" });
      await run({});

      assertEquals(ranWith, [
        { region: "us", force: true },
        { region: "us" },
        { region: "us" },
      ]);
      const stored = await repo.definitionRepo.findByNameGlobal(NAME);
      assertEquals(stored?.definition.globalArguments, { region: "us" });
    });
  });
}

Deno.test("workflow run: a direct step dropping one global argument keeps the one its method's own argument hides", async () => {
  await withFixture(async ({ repo, ranWith, runStep }) => {
    await runStep({ region: "us", force: true, host: "a" });
    await runStep({ region: "us", host: "b" }, undefined, "connect");
    await runStep({ region: "us" }, undefined, "connect");

    assertEquals(ranWith.slice(1), [
      { region: "us", host: "a", connectedTo: "b" },
      { region: "us", host: "a", connectedTo: "a" },
    ]);
    const stored = await repo.definitionRepo.findByNameGlobal(NAME);
    assertEquals(stored?.definition.globalArguments, {
      region: "us",
      host: "a",
    });
  });
});

Deno.test("workflow run: a direct step still gets a global argument it leaves out from a definition in models/", async () => {
  await withFixture(async ({ repo, type, ranWith, runStep }) => {
    await repo.definitionRepo.save(
      type,
      Definition.create({
        name: NAME,
        type: type.normalized,
        globalArguments: { region: "us", force: true },
      }),
    );
    await runStep({ region: "us" });
    assertEquals(ranWith, [{ region: "us", force: true }]);
  });
});
