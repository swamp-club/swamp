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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join, SEPARATOR } from "@std/path";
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
import { DefinitionIdIndex } from "../src/infrastructure/persistence/definition_id_index.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";

import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

type RepositoryContext = ReturnType<typeof createRepositoryContext>;

const FILLERS = 150;
const STORED = 60;

interface Fixture {
  dir: string;
  repo: RepositoryContext;
  type: string;
  autoNames: string[];
  primaryNames: string[];
  // definition files read by one run with a fresh index, as one CLI command
  reads: (workflow: Workflow, stepNames: string[]) => Promise<number>;
  run: (
    workflow: Workflow,
    stepNames: string[],
  ) => Promise<Awaited<ReturnType<WorkflowExecutionService["execute"]>>>;
}

function names(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `${prefix}-${String(i).padStart(3, "0")}`,
  );
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-step-lookup-" });
  const repo = createRepositoryContext({ repoDir: dir });
  const type = `test/lookup-${crypto.randomUUID()}`;
  const modelType = ModelType.create(type);
  modelRegistry.register({
    type: modelType,
    version: "2026.12.09.1",
    globalArguments: z.object({}),
    methods: {
      touch: {
        description: "Does nothing",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  });
  const primary = new YamlDefinitionRepository(
    dir,
    undefined,
    join(dir, "models"),
    false,
  );
  const auto = new YamlDefinitionRepository(
    dir,
    undefined,
    repo.autoDefinitionsDir,
    false,
  );
  // another type that sorts first, so every walk crosses it
  const filler = ModelType.create("command/shell");
  for (const name of names("aaa-filler", FILLERS)) {
    await primary.save(
      filler,
      Definition.create({ name, globalArguments: {} }),
    );
  }
  const autoNames = names("item-auto", STORED);
  const primaryNames = names("item-primary", STORED);
  for (const name of autoNames) {
    await auto.save(modelType, Definition.create({ name, type }));
  }
  for (const name of primaryNames) {
    await primary.save(modelType, Definition.create({ name, type }));
  }

  const roots = [join(dir, "models"), repo.autoDefinitionsDir].map((root) =>
    root + SEPARATOR
  );
  let reads = 0;
  const readTextFile = Deno.readTextFile;
  Deno.readTextFile = (path, options) => {
    const text = String(path);
    if (
      text.endsWith(".yaml") && roots.some((root) => text.startsWith(root))
    ) {
      reads++;
    }
    return readTextFile(path, options);
  };

  // as the CLI's workflow run wires it: one index for the command, attached
  // to the context's repository and handed to the service
  const run = async (workflow: Workflow, stepNames: string[]) => {
    await repo.workflowRepo.save(workflow);
    const definitionRepo = new YamlDefinitionRepository(
      dir,
      undefined,
      undefined,
      repo.autoDefinitionsDir,
    );
    // files just written are trusted at once, so the reads do not depend on timing
    const index = new DefinitionIdIndex(definitionRepo, { racyWindowMs: 0 });
    definitionRepo.useNameIndex(index);
    definitionRepo.observeSaves((path) => index.noteWritten(path));
    try {
      const service = new WorkflowExecutionService(
        repo.workflowRepo,
        repo.workflowRunRepo,
        dir,
        undefined,
        undefined,
        repo.catalogStore,
        createDirectTypeResolver(dir, { ...repo, definitionRepo }),
      );
      service.useDefinitionNameIndex(index);
      return await service.execute(workflow.name, {
        inputs: { names: stepNames },
      });
    } finally {
      await index.close();
    }
  };
  try {
    await fn({
      dir,
      repo,
      type,
      autoNames,
      primaryNames,
      run,
      reads: async (workflow, stepNames) => {
        const before = reads;
        const result = await run(workflow, stepNames);
        assertEquals(result.status, "succeeded");
        return reads - before;
      },
    });
  } finally {
    Deno.readTextFile = readTextFile;
    modelRegistry.invalidateType(modelType);
    repo.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function workflowOver(name: string, task: StepTask): Workflow {
  return Workflow.create({
    name,
    inputs: {
      properties: { names: { type: "array", items: { type: "string" } } },
      required: ["names"],
    },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "touch-${{ self.n }}",
        forEach: { item: "n", in: "${{ inputs.names }}" },
        task,
      })],
    })],
  });
}

function byType(type: string): Workflow {
  return workflowOver(
    "touch-by-type",
    StepTask.directExecution(type, "${{ self.n }}", "touch"),
  );
}

function byName(): Workflow {
  return workflowOver(
    "touch-by-name",
    StepTask.model("${{ self.n }}", "touch"),
  );
}

// a run's fixed reads cancel out. A walk reads every filler for each extra
// step; the index reads far fewer, so the bound sits between the two.
function assertPerStepReadsBounded(
  short: { steps: number; reads: number },
  long: { steps: number; reads: number },
) {
  const perStep = (long.reads - short.reads) / (long.steps - short.steps);
  assert(
    perStep <= FILLERS / 2,
    `each extra step read ${perStep} definition files (${short.reads} for ${short.steps} steps, ${long.reads} for ${long.steps})`,
  );
}

Deno.test("workflow step lookups: steps by type read far fewer definition files each than a walk, for existing and new names", async () => {
  await withFixture(async (f) => {
    const workflow = byType(f.type);
    const shortNames = [...f.autoNames.slice(-5), ...f.primaryNames.slice(-5)];
    const longNames = [
      ...f.autoNames.slice(-30),
      ...f.primaryNames.slice(-30),
    ];
    const short = await f.reads(workflow, shortNames);
    const long = await f.reads(workflow, longNames);
    assertPerStepReadsBounded(
      { steps: shortNames.length, reads: short },
      { steps: longNames.length, reads: long },
    );

    const fewNew = names("item-new-a", 5);
    const manyNew = names("item-new-b", 40);
    assertPerStepReadsBounded(
      { steps: fewNew.length, reads: await f.reads(workflow, fewNew) },
      { steps: manyNew.length, reads: await f.reads(workflow, manyNew) },
    );
    const stored = await new YamlDefinitionRepository(f.dir)
      .findByNameGlobal(manyNew.at(-1)!);
    assertEquals(stored?.type.normalized, f.type);
  });
});

Deno.test("workflow step lookups: steps by name over models/ and auto-definitions read far fewer definition files each than a walk", async () => {
  await withFixture(async (f) => {
    const workflow = byName();
    const shortNames = [...f.autoNames.slice(-5), ...f.primaryNames.slice(-5)];
    const longNames = [
      ...f.autoNames.slice(-30),
      ...f.primaryNames.slice(-30),
    ];
    assertPerStepReadsBounded(
      { steps: shortNames.length, reads: await f.reads(workflow, shortNames) },
      { steps: longNames.length, reads: await f.reads(workflow, longNames) },
    );
  });
});

Deno.test("workflow step lookups: a nested workflow's steps read the same index", async () => {
  await withFixture(async (f) => {
    const child = byName();
    await f.repo.workflowRepo.save(child);
    const parent = Workflow.create({
      name: "parent",
      inputs: {
        properties: { names: { type: "array", items: { type: "string" } } },
        required: ["names"],
      },
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call",
          task: StepTask.workflow(child.name, {
            names: "${{ inputs.names }}",
          }),
        })],
      })],
    });
    const shortNames = f.autoNames.slice(-5);
    const longNames = f.autoNames.slice(-50);
    assertPerStepReadsBounded(
      { steps: shortNames.length, reads: await f.reads(parent, shortNames) },
      { steps: longNames.length, reads: await f.reads(parent, longNames) },
    );
  });
});

Deno.test("workflow step lookups: a step by type naming a definition of another type still fails with the type mismatch", async () => {
  await withFixture(async (f) => {
    const run = await f.run(byType(f.type), ["aaa-filler-000"]);

    assertEquals(run.status, "failed");
    const [step] = run.jobs.flatMap((job) => job.steps);
    assertStringIncludes(step.error ?? "", "Type mismatch");
  });
});
