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

import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import {
  isPrimaryWorkflowFileName,
  YamlWorkflowRepository,
} from "./yaml_workflow_repository.ts";
import { workflowDefinitionCacheStatsForTesting } from "./workflow_definition_cache.ts";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import { registerManagedConfig } from "./paths.ts";
import { assertPathEquals } from "./path_test_helpers.ts";
import {
  pathExists,
  recordingUnitOfWork,
} from "./test_helpers/staged_change_helpers.ts";
import { runInUnitOfWork } from "./unit_of_work_scope.ts";
import { captureUnreadableWarnings } from "./unreadable_records_test_helpers.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { WorkflowNameTakenError } from "../../domain/workflows/workflow_name_taken.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import { WorkflowSchemaError } from "../../domain/workflows/workflow_schema_error.ts";
import { errorPaths, UserError } from "../../domain/errors.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

function inFreshProcess<T>(fn: () => Promise<T>): Promise<T> {
  return new ProcessRuntime(crypto.randomUUID()).run(fn);
}

function createTestWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("YamlWorkflowRepository.save and findById roundtrip", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("test-workflow");

    await repo.save(workflow);
    const loaded = await repo.findById(workflow.id);

    assertNotEquals(loaded, null);
    assertEquals(loaded!.id, workflow.id);
    assertEquals(loaded!.name, workflow.name);
    assertEquals(loaded!.jobs.length, 1);
  });
});

Deno.test("YamlWorkflowRepository.findById never returns a workflow named with the requested id", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const target = createTestWorkflow("target");
    // Named with target's id, so its file sits at target's id-named path.
    const impostor = createTestWorkflow(target.id);
    await repo.save(target);
    await repo.save(impostor);

    const fresh = new YamlWorkflowRepository(dir);
    assertEquals((await fresh.findById(target.id))?.id, target.id);
    assertEquals((await repo.findById(target.id))?.id, target.id);
  });
});

Deno.test("YamlWorkflowRepository.delete leaves a workflow named with the deleted id alone", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const target = createTestWorkflow("target");
    const impostor = createTestWorkflow(target.id);
    await repo.save(target);
    await repo.save(impostor);

    await new YamlWorkflowRepository(dir).delete(target.id);

    const fresh = new YamlWorkflowRepository(dir);
    assertEquals(await fresh.findByName("target"), null);
    assertEquals((await fresh.findByName(target.id))?.id, impostor.id);
  });
});

Deno.test("YamlWorkflowRepository.delete with a name leaves another workflow sharing the id", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const prod = createTestWorkflow("prod-flow");
    await repo.save(prod);
    const path = repo.getPath(prod.id);
    await Deno.writeTextFile(
      join(dirname(path), "workflow-safe-flow.yaml"),
      (await Deno.readTextFile(path)).replace(
        "name: prod-flow",
        "name: safe-flow",
      ),
    );
    await repo.findByName("safe-flow");
    await repo.findByName("prod-flow");

    await repo.delete(prod.id, "safe-flow");

    const fresh = new YamlWorkflowRepository(dir);
    assertEquals(await fresh.findByName("safe-flow"), null);
    assertEquals((await fresh.findByName("prod-flow"))?.id, prod.id);
  });
});

Deno.test("YamlWorkflowRepository.findById returns null for nonexistent", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const id = createWorkflowId("550e8400-e29b-41d4-a716-446655440000");

    const result = await repo.findById(id);
    assertEquals(result, null);
  });
});

Deno.test("YamlWorkflowRepository.findByName finds workflow", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("unique-name");

    await repo.save(workflow);
    const loaded = await repo.findByName("unique-name");

    assertNotEquals(loaded, null);
    assertEquals(loaded!.name, "unique-name");
  });
});

Deno.test("YamlWorkflowRepository.findByName returns null for nonexistent", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);

    const result = await repo.findByName("nonexistent");
    assertEquals(result, null);
  });
});

Deno.test("YamlWorkflowRepository.findAll returns all workflows", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow1 = createTestWorkflow("workflow-1");
    const workflow2 = createTestWorkflow("workflow-2");

    await repo.save(workflow1);
    await repo.save(workflow2);

    const all = await repo.findAll();
    assertEquals(all.length, 2);

    const names = all.map((w) => w.name).sort();
    assertEquals(names, ["workflow-1", "workflow-2"]);
  });
});

Deno.test("YamlWorkflowRepository.findAll returns empty for no workflows", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);

    const all = await repo.findAll();
    assertEquals(all, []);
  });
});

Deno.test("YamlWorkflowRepository.delete removes workflow", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("to-delete");

    await repo.save(workflow);
    assertEquals((await repo.findById(workflow.id)) !== null, true);

    await repo.delete(workflow.id);
    assertEquals(await repo.findById(workflow.id), null);
  });
});

Deno.test("YamlWorkflowRepository.delete does not throw for nonexistent", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const id = createWorkflowId("550e8400-e29b-41d4-a716-446655440000");

    await repo.delete(id);
  });
});

Deno.test("YamlWorkflowRepository.nextId returns unique IDs", () => {
  const repo = new YamlWorkflowRepository("/tmp/test-workflow-repo");

  const id1 = repo.nextId();
  const id2 = repo.nextId();

  assertNotEquals(id1, id2);
  assertEquals(id1.length, 36);
});

Deno.test("YamlWorkflowRepository.getPath returns correct path", () => {
  const repo = new YamlWorkflowRepository("/tmp/test-workflow-repo");
  const id = createWorkflowId("550e8400-e29b-41d4-a716-446655440000");

  const path = repo.getPath(id);
  assertEquals(path.includes("workflows"), true);
  assertEquals(
    path.includes("workflow-550e8400-e29b-41d4-a716-446655440000.yaml"),
    true,
  );
});

Deno.test("YamlWorkflowRepository preserves complex workflow data", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = Workflow.create({
      name: "complex-workflow",
      description: "A complex test workflow",
      jobs: [
        Job.create({
          name: "build",
          description: "Build job",
          steps: [
            Step.create({
              name: "compile",
              description: "Compile step",
              task: StepTask.model("test-model", "run"),
              weight: 10,
            }),
          ],
          weight: 5,
        }),
      ],
      version: 2,
    });

    await repo.save(workflow);
    const loaded = await repo.findById(workflow.id);

    assertNotEquals(loaded, null);
    assertEquals(loaded!.name, "complex-workflow");
    assertEquals(loaded!.description, "A complex test workflow");
    assertEquals(loaded!.version, 2);
    assertEquals(loaded!.jobs[0].name, "build");
    assertEquals(loaded!.jobs[0].description, "Build job");
    assertEquals(loaded!.jobs[0].weight, 5);
    assertEquals(loaded!.jobs[0].steps[0].name, "compile");
    assertEquals(loaded!.jobs[0].steps[0].weight, 10);
  });
});

Deno.test("YamlWorkflowRepository.findAll skips broken YAML files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const goodWorkflow = createTestWorkflow("good-workflow");

    await repo.save(goodWorkflow);

    const workflowsDir = join(dir, "workflows");
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-00000000-0000-4000-8000-000000000000.yaml"),
      "this: is: not: valid: yaml: [",
    );

    const results = await repo.findAll();

    assertEquals(results.length, 1);
    assertEquals(results[0].name, "good-workflow");
  });
});

Deno.test("YamlWorkflowRepository.findAll skips schema-invalid YAML files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const goodWorkflow = createTestWorkflow("good-workflow");

    await repo.save(goodWorkflow);

    const workflowsDir = join(dir, "workflows");
    const invalidData = { description: "no name or id field" };
    await Deno.writeTextFile(
      join(
        workflowsDir,
        "workflow-00000000-0000-4000-8000-000000000001.yaml",
      ),
      stringifyYaml(invalidData),
    );

    const results = await repo.findAll();

    assertEquals(results.length, 1);
    assertEquals(results[0].name, "good-workflow");
  });
});

Deno.test("YamlWorkflowRepository.findByName skips broken YAML files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const goodWorkflow = createTestWorkflow("good-workflow");

    await repo.save(goodWorkflow);

    const workflowsDir = join(dir, "workflows");
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-00000000-0000-4000-8000-000000000000.yaml"),
      "not valid yaml content {{{",
    );

    const result = await repo.findByName("good-workflow");
    assertNotEquals(result, null);
    assertEquals(result!.name, "good-workflow");
  });
});

Deno.test("YamlWorkflowRepository.save writes name-based filename", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("deploy-pipeline");

    await repo.save(workflow);

    const workflowsDir = join(dir, "workflows");
    const files: string[] = [];
    for await (const entry of Deno.readDir(workflowsDir)) {
      files.push(entry.name);
    }
    assertEquals(files.length, 1);
    assertEquals(files[0], "workflow-deploy-pipeline.yaml");
  });
});

Deno.test("YamlWorkflowRepository.getPath returns name-based path after save", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("deploy-pipeline");

    await repo.save(workflow);

    const path = repo.getPath(workflow.id);
    assertStringIncludes(path, "workflow-deploy-pipeline.yaml");
  });
});

Deno.test("YamlWorkflowRepository.findById reads legacy UUID-based files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("legacy-workflow");
    const id = workflow.id;

    const workflowsDir = join(dir, "workflows");
    await Deno.mkdir(workflowsDir, { recursive: true });
    const { stringify } = await import("@std/yaml");
    const data = workflow.toData();
    await Deno.writeTextFile(
      join(workflowsDir, `workflow-${id}.yaml`),
      stringify(JSON.parse(JSON.stringify(data)) as Record<string, unknown>),
    );

    const found = await repo.findById(id);
    assertNotEquals(found, null);
    assertEquals(found!.name, "legacy-workflow");
    assertEquals(found!.id, id);
  });
});

Deno.test("YamlWorkflowRepository.save migrates legacy UUID file to name-based", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("migrating-workflow");
    const id = workflow.id;

    const workflowsDir = join(dir, "workflows");
    await Deno.mkdir(workflowsDir, { recursive: true });
    const { stringify } = await import("@std/yaml");
    const data = workflow.toData();
    await Deno.writeTextFile(
      join(workflowsDir, `workflow-${id}.yaml`),
      stringify(JSON.parse(JSON.stringify(data)) as Record<string, unknown>),
    );

    await repo.save(workflow);

    const files: string[] = [];
    for await (const entry of Deno.readDir(workflowsDir)) {
      files.push(entry.name);
    }
    assertEquals(files.length, 1);
    assertEquals(files[0], "workflow-migrating-workflow.yaml");
  });
});

Deno.test("YamlWorkflowRepository.findByName uses fast path for filename-safe names", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("fast-lookup");

    await repo.save(workflow);

    const found = await repo.findByName("fast-lookup");
    assertNotEquals(found, null);
    assertEquals(found!.name, "fast-lookup");
  });
});

Deno.test("YamlWorkflowRepository.findByName falls through when file name diverges from content", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("deploy");

    await repo.save(workflow);

    const workflowsDir = join(dir, "workflows");
    const filePath = join(workflowsDir, "workflow-deploy.yaml");
    const content = await Deno.readTextFile(filePath);
    await Deno.writeTextFile(
      filePath,
      content.replace("name: deploy", "name: staging"),
    );

    const result = await repo.findByName("deploy");
    assertEquals(result, null);

    const staging = await repo.findByName("staging");
    assertNotEquals(staging, null);
    assertEquals(staging!.name, "staging");
  });
});

Deno.test("YamlWorkflowRepository.delete removes name-based file", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("to-delete");

    await repo.save(workflow);

    const found = await repo.findById(workflow.id);
    assertNotEquals(found, null);

    await repo.delete(workflow.id);

    const deleted = await repo.findById(workflow.id);
    assertEquals(deleted, null);
  });
});

Deno.test("YamlWorkflowRepository.getPath returns UUID path for legacy files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("legacy-path-test");
    const id = workflow.id;

    const workflowsDir = join(dir, "workflows");
    await Deno.mkdir(workflowsDir, { recursive: true });
    const { stringify } = await import("@std/yaml");
    const data = workflow.toData();
    const legacyFilename = `workflow-${id}.yaml`;
    await Deno.writeTextFile(
      join(workflowsDir, legacyFilename),
      stringify(JSON.parse(JSON.stringify(data)) as Record<string, unknown>),
    );

    await repo.findById(id);

    const path = repo.getPath(id);
    assertStringIncludes(path, legacyFilename);

    const stat = await Deno.stat(path);
    assertEquals(stat.isFile, true);
  });
});

async function countingReads<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const original = Deno.readTextFile;
  let count = 0;
  Deno.readTextFile = ((...args: Parameters<typeof original>) => {
    count++;
    return original(...args);
  }) as typeof original;
  try {
    return [await fn(), count];
  } finally {
    Deno.readTextFile = original;
  }
}

async function writeLegacyWorkflowFile(
  dir: string,
  workflow: Workflow,
): Promise<string> {
  const workflowsDir = join(dir, "workflows");
  await Deno.mkdir(workflowsDir, { recursive: true });
  const path = join(workflowsDir, `workflow-${workflow.id}.yaml`);
  await Deno.writeTextFile(
    path,
    stringifyYaml(JSON.parse(JSON.stringify(workflow.toData()))),
  );
  return path;
}

Deno.test("YamlWorkflowRepository.findByName reuses a hint for legacy-filename workflows", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const target = createTestWorkflow("hinted-workflow");
    await writeLegacyWorkflowFile(dir, target);
    for (let i = 0; i < 5; i++) {
      await writeLegacyWorkflowFile(dir, createTestWorkflow(`noise-${i}`));
    }

    const [first, firstReads] = await countingReads(() =>
      repo.findByName("hinted-workflow")
    );
    assertEquals(first?.id, target.id);

    const [second, secondReads] = await countingReads(() =>
      repo.findByName("hinted-workflow")
    );
    assertEquals(second?.id, target.id);
    // Two reads: the name-derived fast path's ENOENT probe plus the hinted file.
    // Constant regardless of how many workflows exist, where the scan parsed all.
    assertEquals(secondReads, 2);
    assertEquals(firstReads > secondReads, true);
  });
});

Deno.test("YamlWorkflowRepository hints do not hide an external rename", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const target = createTestWorkflow("before-rename");
    const path = await writeLegacyWorkflowFile(dir, target);

    assertEquals((await repo.findByName("before-rename"))?.id, target.id);

    const data = target.toData();
    data.name = "after-rename";
    await Deno.writeTextFile(
      path,
      stringifyYaml(JSON.parse(JSON.stringify(data))),
    );

    assertEquals(await repo.findByName("before-rename"), null);
    assertEquals((await repo.findByName("after-rename"))?.id, target.id);
  });
});

Deno.test("YamlWorkflowRepository hints do not hide external delete or addition", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const target = createTestWorkflow("doomed-workflow");
    const path = await writeLegacyWorkflowFile(dir, target);

    assertEquals((await repo.findByName("doomed-workflow"))?.id, target.id);
    assertEquals(await repo.findByName("newcomer-workflow"), null);

    await Deno.remove(path);
    assertEquals(await repo.findByName("doomed-workflow"), null);

    const added = createTestWorkflow("newcomer-workflow");
    await writeLegacyWorkflowFile(dir, added);
    assertEquals((await repo.findByName("newcomer-workflow"))?.id, added.id);
  });
});

Deno.test("YamlWorkflowRepository hint rejects a path swapped for a symlink", async () => {
  await withTempDir(async (dir) => {
    await withTempDir(async (outside) => {
      const repo = new YamlWorkflowRepository(dir);
      const target = createTestWorkflow("swap-target");
      const path = await writeLegacyWorkflowFile(dir, target);

      assertEquals((await repo.findByName("swap-target"))?.id, target.id);

      // Replace it with a symlink. findAll discovers regular files only, so the
      // hinted read must not resolve something the scan would have ignored.
      const escaped = join(outside, "escaped.yaml");
      await Deno.writeTextFile(
        escaped,
        stringifyYaml(JSON.parse(JSON.stringify(target.toData()))),
      );
      await Deno.remove(path);
      await Deno.symlink(escaped, path, { type: "file" });

      assertEquals(await repo.findByName("swap-target"), null);
    });
  });
});

Deno.test("isPrimaryWorkflowFileName: matches only workflow-*.yaml", () => {
  assertEquals(isPrimaryWorkflowFileName("workflow-deploy.yaml"), true);
  assertEquals(
    isPrimaryWorkflowFileName(
      "workflow-550e8400-e29b-41d4-a716-446655440000.yaml",
    ),
    true,
  );
  assertEquals(isPrimaryWorkflowFileName("deploy.yaml"), false);
  assertEquals(isPrimaryWorkflowFileName("workflow-deploy.yml"), false);
  assertEquals(isPrimaryWorkflowFileName("my-workflow-deploy.yaml"), false);
});

Deno.test("YamlWorkflowRepository.getWorkflowsDir: defaults to the repo workflows dir", () => {
  // getWorkflowsDir reads no files, so the repo dir need not exist.
  const dir = join(Deno.cwd(), `repo-${crypto.randomUUID()}`);
  const repo = new YamlWorkflowRepository(dir);
  assertPathEquals(repo.getWorkflowsDir(), join(dir, "workflows"));
});

Deno.test("YamlWorkflowRepository.getWorkflowsDir: follows a managed config base", () => {
  // A per-run repo dir keys the registry entry, so it cannot leak into
  // another test.
  const dir = join(Deno.cwd(), `repo-${crypto.randomUUID()}`);
  registerManagedConfig(dir, true, join(dir, "config-base"));
  const repo = new YamlWorkflowRepository(dir);
  assertPathEquals(
    repo.getWorkflowsDir(),
    join(dir, "config-base", "workflows"),
  );
});

Deno.test("YamlWorkflowRepository.delete: stages a remove of the deleted file", async () => {
  await withTempDir(async (dir) => {
    const workflow = createTestWorkflow("probe");
    const seed = new YamlWorkflowRepository(dir);
    await seed.save(workflow);
    const path = seed.getPath(workflow.id);
    const { markDirty, marks, uow } = recordingUnitOfWork();
    const repo = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );

    await runInUnitOfWork(uow, () => repo.delete(workflow.id));

    assertEquals(uow.staged(), [{ kind: "remove", path }, {
      kind: "remove",
      path,
    }]);
    assertEquals(marks, [path, path]);
    assertEquals(await pathExists(path), false);
  });
});

Deno.test("YamlWorkflowRepository.delete: stages a write when the file holds another workflow and is kept", async () => {
  await withTempDir(async (dir) => {
    // Never saved: the id-named path it resolves to holds a workflow named
    // with that id, which delete leaves alone.
    const ghost = createTestWorkflow("ghost");
    const impostor = createTestWorkflow(ghost.id);
    const seed = new YamlWorkflowRepository(dir);
    await seed.save(impostor);
    const path = seed.getPath(impostor.id);
    const { markDirty, marks, uow } = recordingUnitOfWork();
    const repo = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      markDirty,
    );

    await runInUnitOfWork(uow, () => repo.delete(ghost.id));

    assertEquals(uow.staged(), [{ kind: "write", path }, {
      kind: "write",
      path,
    }]);
    assertEquals(marks, [path, path]);
    assertEquals(await pathExists(path), true);
  });
});

async function writeSchemaBrokenWorkflow(
  dir: string,
  fileName: string,
  workflow: Workflow,
): Promise<string> {
  const data = workflow.toData();
  const workflowsDir = join(dir, "workflows");
  await Deno.mkdir(workflowsDir, { recursive: true });
  const path = join(workflowsDir, fileName);
  await Deno.writeTextFile(
    path,
    stringifyYaml(
      JSON.parse(JSON.stringify({
        ...data,
        jobs: [{ ...data.jobs[0], weight: "heavy" }],
      })),
    ),
  );
  return path;
}

Deno.test("YamlWorkflowRepository.findByName: a schema-broken file at the name path fails naming the file", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const path = await writeSchemaBrokenWorkflow(
      dir,
      "workflow-deploy.yaml",
      createTestWorkflow("deploy"),
    );

    const error = await assertRejects(
      () => repo.findByName("deploy"),
      WorkflowSchemaError,
    );
    assertEquals(error instanceof UserError, true);
    assertEquals(
      error.message,
      "workflow-deploy.yaml: jobs[0].weight: Invalid input: expected number, received string",
    );
    assertEquals(error.message.includes(dir), false);
    assertEquals(errorPaths(error), [path]);
  });
});

Deno.test("YamlWorkflowRepository.findByName: a string-form dependsOn at the name path fails naming the file (swamp-club#3832)", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const data = createTestWorkflow("deploy").toData();
    const job = data.jobs[0];
    const workflowsDir = join(dir, "workflows");
    await Deno.mkdir(workflowsDir, { recursive: true });
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-deploy.yaml"),
      stringifyYaml(JSON.parse(JSON.stringify({
        ...data,
        jobs: [{
          ...job,
          steps: [{ ...job.steps[0], dependsOn: ["host"] }],
        }],
      }))),
    );

    const error = await assertRejects(
      () => repo.findByName("deploy"),
      WorkflowSchemaError,
    );
    assertEquals(
      error.message,
      `workflow-deploy.yaml: jobs[0].steps[0].dependsOn[0]: Step "${
        job.steps[0].name
      }": dependsOn entries must be objects, not strings. Replace "- host" ` +
        `with "- step: host" plus "condition: { type: succeeded }".`,
    );
  });
});

Deno.test("YamlWorkflowRepository.findById: a schema-broken file at the id path fails naming the file", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("deploy");
    const fileName = `workflow-${workflow.id}.yaml`;
    const path = await writeSchemaBrokenWorkflow(dir, fileName, workflow);

    const error = await assertRejects(
      () => repo.findById(createWorkflowId(workflow.id)),
      WorkflowSchemaError,
    );
    assertEquals(
      error.message,
      `${fileName}: jobs[0].weight: Invalid input: expected number, received string`,
    );
    assertEquals(errorPaths(error), [path]);
  });
});

Deno.test("YamlWorkflowRepository.findAll: still skips a schema-broken file", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    await repo.save(createTestWorkflow("good-workflow"));
    await writeSchemaBrokenWorkflow(
      dir,
      "workflow-deploy.yaml",
      createTestWorkflow("deploy"),
    );

    const results = await repo.findAll();
    assertEquals(results.map((w) => w.name), ["good-workflow"]);
  });
});

Deno.test("YamlWorkflowRepository.findAll: returns workflows in file-name order", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    for (const name of ["mango", "zebra", "apple", "kiwi", "banana"]) {
      await repo.save(createTestWorkflow(name));
    }

    const fresh = new YamlWorkflowRepository(dir);
    assertEquals(
      (await fresh.findAll()).map((w) => w.name),
      ["apple", "banana", "kiwi", "mango", "zebra"],
    );
  });
});

// a rebuild from the definition cache counts too: each one is a file read
async function countingBuilds<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const original = Workflow.fromData;
  const originalSnapshot = Workflow.fromSnapshot;
  let count = 0;
  Workflow.fromData = ((...args: Parameters<typeof original>) => {
    count++;
    return original(...args);
  }) as typeof original;
  Workflow.fromSnapshot = ((...args: Parameters<typeof originalSnapshot>) => {
    count++;
    return originalSnapshot(...args);
  }) as typeof originalSnapshot;
  try {
    return [await fn(), count];
  } finally {
    Workflow.fromData = original;
    Workflow.fromSnapshot = originalSnapshot;
  }
}

Deno.test("YamlWorkflowRepository.findAllById: returns every workflow sharing the ID and builds only the files that can declare it", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const original = createTestWorkflow("original");
    await repo.save(original);
    const copy = original.toData();
    copy.name = "copy";
    await Deno.writeTextFile(
      join(dir, "workflows", "workflow-copy.yaml"),
      stringifyYaml(JSON.parse(JSON.stringify(copy))),
    );
    for (let i = 0; i < 4; i++) {
      await repo.save(createTestWorkflow(`other-${i}`));
    }

    const [found, builds] = await countingBuilds(() =>
      repo.findAllById(original.id)
    );
    assertEquals(found.map((w) => w.name).sort(), ["copy", "original"]);
    assertEquals(builds, 2);
    assertEquals(
      found.map((w) => w.name).sort(),
      (await repo.findAll()).filter((w) => w.id === original.id)
        .map((w) => w.name).sort(),
    );
    assertEquals(await repo.findAllById(repo.nextId()), []);
  });
});

Deno.test("YamlWorkflowRepository.findAllById: finds an ID written with an escape sequence", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("escaped");
    const text = stringifyYaml(JSON.parse(JSON.stringify(workflow.toData())));
    // The first hyphen of the ID as \x2d: the ID is not in the text.
    const escaped = `"${workflow.id.replace("-", "\\x2d")}"`;
    const rewritten = text.replace(
      /^id: .*$/m,
      `id: ${escaped}`,
    );
    assertEquals(rewritten.includes(workflow.id), false);
    await Deno.mkdir(join(dir, "workflows"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "workflows", "workflow-escaped.yaml"),
      rewritten,
    );

    assertEquals(
      (await repo.findAllById(workflow.id)).map((w) => w.name),
      ["escaped"],
    );
  });
});

/** a clock past the racy window, so a file written by the test is trusted */
const settledClock = () => Date.now() + 60_000;

async function settleWorkflowFiles(dir: string): Promise<void> {
  const when = new Date(Date.now() - 60_000);
  for await (const entry of Deno.readDir(join(dir, "workflows"))) {
    await Deno.utime(join(dir, "workflows", entry.name), when, when);
  }
}

Deno.test("YamlWorkflowRepository.findAllListings: lists what findAll returns, in its order, skipping broken files", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const withInputs = Workflow.fromData({
      ...createTestWorkflow("with-inputs").toData(),
      inputs: { type: "object", properties: { env: { type: "string" } } },
    });
    await repo.save(createTestWorkflow("plain"));
    await repo.save(withInputs);
    await writeLegacyWorkflowFile(dir, createTestWorkflow("legacy"));
    await writeSchemaBrokenWorkflow(
      dir,
      "workflow-broken.yaml",
      createTestWorkflow("broken"),
    );

    const all = await repo.findAll();
    const listings = await repo.findAllListings();
    assertEquals(
      listings.map((l) => [l.id, l.name]),
      all.map((w) => [w.id, w.name]),
    );
    assertEquals(
      listings.map((l) => l.name).sort(),
      ["legacy", "plain", "with-inputs"],
    );
    assertEquals(
      listings.find((l) => l.name === "with-inputs")?.declaresInputs,
      true,
    );
    assertEquals(
      listings.find((l) => l.name === "plain")?.declaresInputs,
      false,
    );
  });
});

Deno.test("YamlWorkflowRepository.findAllListings: reads again only the files that changed", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    for (let i = 0; i < 4; i++) await repo.save(createTestWorkflow(`wf-${i}`));
    await settleWorkflowFiles(dir);

    const [first, firstBuilds] = await countingBuilds(() =>
      repo.findAllListings()
    );
    assertEquals(first.length, 4);
    assertEquals(firstBuilds, 4);
    const [, keptBuilds] = await countingBuilds(() => repo.findAllListings());
    assertEquals(keptBuilds, 0);

    const path = join(dir, "workflows", "workflow-wf-2.yaml");
    const data = (await repo.findByName("wf-2"))!.toData();
    data.name = "renamed";
    await Deno.writeTextFile(
      path,
      stringifyYaml(JSON.parse(JSON.stringify(data))),
    );
    const [edited, editedBuilds] = await countingBuilds(() =>
      repo.findAllListings()
    );
    assertEquals(editedBuilds, 1);
    assertEquals(edited.map((l) => l.name).sort(), [
      "renamed",
      "wf-0",
      "wf-1",
      "wf-3",
    ]);

    await Deno.remove(join(dir, "workflows", "workflow-wf-0.yaml"));
    assertEquals(
      (await repo.findAllListings()).map((l) => l.name).sort(),
      ["renamed", "wf-1", "wf-3"],
    );
  });
});

Deno.test("YamlWorkflowRepository.findAllListings: a broken file is skipped with a warning on every listing", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    await repo.save(createTestWorkflow("ok"));
    await writeSchemaBrokenWorkflow(
      dir,
      "workflow-broken.yaml",
      createTestWorkflow("broken"),
    );
    await settleWorkflowFiles(dir);

    await repo.findAllListings();
    const [listings, builds] = await countingBuilds(() =>
      repo.findAllListings()
    );
    assertEquals(listings.map((l) => l.name), ["ok"]);
    // The broken file is never kept, so it is tried again.
    assertEquals(builds, 1);
  });
});

Deno.test("YamlWorkflowRepository.findByName: with listings kept, a name no workflow declares builds nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    for (let i = 0; i < 5; i++) {
      await writeLegacyWorkflowFile(dir, createTestWorkflow(`noise-${i}`));
    }
    await settleWorkflowFiles(dir);

    assertEquals(await repo.findByName("deleted-workflow"), null);
    const [missing, builds] = await countingBuilds(() =>
      repo.findByName("deleted-workflow")
    );
    assertEquals(missing, null);
    assertEquals(builds, 0);
  });
});

Deno.test("YamlWorkflowRepository.findByName and findById: with listings kept, only the workflow's own file is read", async () => {
  await withTempDir(async (dir) => {
    const writer = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    const target = createTestWorkflow("legacy-target");
    await writeLegacyWorkflowFile(dir, target);
    for (let i = 0; i < 5; i++) {
      await writeLegacyWorkflowFile(dir, createTestWorkflow(`noise-${i}`));
    }
    await settleWorkflowFiles(dir);
    assertEquals((await writer.findByName("legacy-target"))?.id, target.id);

    const reader = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    await reader.findAllListings();
    const [byName, nameBuilds] = await countingBuilds(() =>
      reader.findByName("legacy-target")
    );
    assertEquals(byName?.id, target.id);
    assertEquals(nameBuilds, 1);

    const nameBased = createTestWorkflow("name-based");
    await writer.save(nameBased);
    await settleWorkflowFiles(dir);
    const fresh = new YamlWorkflowRepository(
      dir,
      undefined,
      undefined,
      undefined,
      settledClock,
    );
    await fresh.findAllListings();
    const [byId, idBuilds] = await countingBuilds(() =>
      fresh.findById(nameBased.id)
    );
    assertEquals(byId?.name, "name-based");
    assertEquals(idBuilds, 1);
  });
});

Deno.test("YamlWorkflowRepository.findAllListings: a file rewritten in place at the same size with its mtime set back, in the second its listing was kept, is read again (swamp-club#5016)", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    await repo.save(createTestWorkflow("wf-a"));
    await settleWorkflowFiles(dir);
    const path = join(dir, "workflows", "workflow-wf-a.yaml");
    const original = await Deno.stat(path);
    if (original.mtime === null) return;
    assertEquals((await repo.findAllListings()).map((l) => l.name), ["wf-a"]);

    const content = await Deno.readTextFile(path);
    const renamed = content.replace(/^name: wf-a$/m, "name: wf-b");
    // Through the same inode, as cp -p or rsync --inplace -t would.
    const file = await Deno.open(path, { write: true, truncate: true });
    try {
      await file.write(new TextEncoder().encode(renamed));
    } finally {
      file.close();
    }
    await Deno.utime(path, original.mtime, original.mtime);
    assertEquals((await Deno.stat(path)).size, original.size);

    assertEquals((await repo.findAllListings()).map((l) => l.name), ["wf-b"]);
  });
});

Deno.test("YamlWorkflowRepository: unchanged files are built once across findAll, findById, findByName, scanOwned and findAllById", async () => {
  await inFreshProcess(() =>
    withTempDir(async (dir) => {
      const repo = new YamlWorkflowRepository(dir);
      const a = createTestWorkflow("wf-a");
      const b = createTestWorkflow("wf-b");
      await repo.save(a);
      await repo.save(b);

      assertEquals((await repo.findAll()).length, 2);
      const afterFirst = workflowDefinitionCacheStatsForTesting();
      assertEquals(afterFirst.kept, 2);

      assertEquals((await repo.findAll()).map((w) => w.name).sort(), [
        "wf-a",
        "wf-b",
      ]);
      assertEquals((await repo.findById(a.id))?.name, "wf-a");
      assertEquals((await repo.findByName("wf-b"))?.id, b.id);
      assertEquals((await repo.scanOwned()).workflows.length, 2);
      assertEquals((await repo.findAllById(b.id)).length, 1);
      const after = workflowDefinitionCacheStatsForTesting();
      assertEquals(after.kept, 2);
      assertEquals(after.hits - afterFirst.hits, 7);
    })
  );
});

Deno.test("YamlWorkflowRepository: an outside edit keeping the size and mtime is seen on the next read, and rebuilds only that file", async () => {
  await inFreshProcess(() =>
    withTempDir(async (dir) => {
      const repo = new YamlWorkflowRepository(dir);
      const a = createTestWorkflow("wf-a");
      await repo.save(a);
      await repo.save(createTestWorkflow("wf-b"));
      await repo.findAll();
      const before = workflowDefinitionCacheStatsForTesting();

      const path = repo.getPath(a.id);
      const original = await Deno.stat(path);
      const text = await Deno.readTextFile(path);
      const edited = text.replace("step1", "stepX");
      assertEquals(edited.length, text.length);
      await Deno.writeTextFile(path, edited);
      await Deno.utime(path, original.mtime!, original.mtime!);

      const found = await repo.findById(a.id);
      assertEquals(found?.jobs[0].steps[0].name, "stepX");
      const all = await repo.findAll();
      assertEquals(
        all.find((w) => w.name === "wf-a")?.jobs[0].steps[0].name,
        "stepX",
      );
      assertEquals(
        workflowDefinitionCacheStatsForTesting().kept,
        before.kept + 1,
      );
    })
  );
});

Deno.test("YamlWorkflowRepository: a deleted file is no longer returned, and a broken file is never kept", async () => {
  await inFreshProcess(() =>
    withTempDir(async (dir) => {
      const repo = new YamlWorkflowRepository(dir);
      const a = createTestWorkflow("wf-a");
      await repo.save(a);
      const broken = join(repo.getWorkflowsDir(), "workflow-broken.yaml");
      await Deno.writeTextFile(broken, "id: not-a-uuid\nname: broken\n");
      assertEquals((await repo.findAll()).map((w) => w.name), ["wf-a"]);
      assertEquals((await repo.findAll()).map((w) => w.name), ["wf-a"]);
      assertEquals(workflowDefinitionCacheStatsForTesting().kept, 1);

      await Deno.remove(repo.getPath(a.id));
      assertEquals(await repo.findAll(), []);
      assertEquals(await repo.findById(a.id), null);
    })
  );
});

Deno.test("YamlWorkflowRepository.findById reads an edited definition at once, and a changed result never reaches the next caller (swamp-club#5118)", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const workflow = createTestWorkflow("cached-workflow");
    await repo.save(workflow);
    const first = await repo.findById(workflow.id);
    first!.addJob(
      Job.create({ name: "extra", steps: [...first!.jobs[0].steps] }),
    );
    const second = await repo.findById(workflow.id);
    assertEquals(second!.jobs.length, 1);
    const renamed = Workflow.fromData({
      ...workflow.toData(),
      description: "edited",
    });
    await repo.save(renamed);
    assertEquals((await repo.findById(workflow.id))!.description, "edited");
  });
});

Deno.test("YamlWorkflowRepository.scanOwned: names each unreadable file that may declare a retention, with the ID its text gives", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const good = createTestWorkflow("good");
    await repo.save(good);
    const workflowsDir = dirname(repo.getPath(good.id));
    const brokenId = crypto.randomUUID().toUpperCase();
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-broken.yaml"),
      `id: ${brokenId}\nname: broken\ngarbageCollection: 365d\njobs: oops\n`,
    );
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-garbled.yaml"),
      "{ not: [valid yaml, garbageCollection\n",
    );
    await Deno.writeTextFile(
      join(workflowsDir, "workflow-unrelated.yaml"),
      `id: ${crypto.randomUUID()}\nname: unrelated\njobs: oops\n`,
    );

    const scan = await repo.scanOwned();

    assertEquals(scan.workflows.map((w) => w.name), ["good"]);
    assertEquals(
      scan.unreadable.map(({ id }) => id ?? null).sort(),
      [brokenId.toLowerCase(), null].sort(),
    );
  });
});

Deno.test("YamlWorkflowRepository: an empty workflow file is warned about and listed as unreadable, but declares no retention", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    const good = createTestWorkflow("good");
    await repo.save(good);
    const workflowsDir = dirname(repo.getPath(good.id));
    const empty = join(workflowsDir, "workflow-empty.yaml");
    const broken = join(workflowsDir, "workflow-broken.yaml");
    await Deno.writeTextFile(empty, "# garbageCollection: 365d\n");
    await Deno.writeTextFile(broken, "name: [open\n");

    assertEquals(await repo.findUnreadableWorkflows(), [
      { path: broken, root: workflowsDir, reason: "broken" },
      { path: empty, root: workflowsDir, reason: "empty" },
    ]);
    assertEquals((await repo.scanOwned()).unreadable, []);
    for (const list of [() => repo.findAll(), () => repo.findAllListings()]) {
      const warnings = await captureUnreadableWarnings(async () => {
        assertEquals((await list()).map((w) => w.name), ["good"]);
      }, ["workflow-repo"]);
      assertEquals(
        warnings.filter((w) => w.includes("Skipping empty workflow file"))
          .length,
        1,
      );
    }
  });
});

function oneStepWorkflow(name: string, description: string): Workflow {
  return Workflow.create({
    name,
    description,
    jobs: [
      Job.create({
        name: "main",
        steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
      }),
    ],
  });
}

Deno.test("YamlWorkflowRepository.create: two at once give one success and one refusal (swamp-club#6735)", async () => {
  await withTempDir(async (dir) => {
    const results = await Promise.allSettled(
      ["first", "second"].map((by) =>
        new YamlWorkflowRepository(dir).create(oneStepWorkflow("deploy", by))
      ),
    );
    const refused = results.flatMap((r) =>
      r.status === "rejected" ? [r.reason] : []
    );
    assertEquals(refused.length, 1);
    assertEquals(refused[0] instanceof WorkflowNameTakenError, true);
    const won = results[0].status === "fulfilled" ? "first" : "second";
    const stored = await new YamlWorkflowRepository(dir).findByName("deploy");
    assertEquals(stored?.description, won);
  });
});

Deno.test("YamlWorkflowRepository.create: a file that declares another name is not replaced (swamp-club#6735)", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlWorkflowRepository(dir);
    await repo.create(oneStepWorkflow("foo", "renamed by hand"));
    const path = join(dir, "workflows", "workflow-foo.yaml");
    const byHand = (await Deno.readTextFile(path)).replace(
      "name: foo",
      "name: bar",
    );
    await Deno.writeTextFile(path, byHand);

    const fresh = new YamlWorkflowRepository(dir);
    assertEquals(await fresh.findByName("foo"), null);
    await assertRejects(
      () => fresh.create(oneStepWorkflow("foo", "new")),
      WorkflowNameTakenError,
    );
    assertEquals(await Deno.readTextFile(path), byHand);
  });
});
