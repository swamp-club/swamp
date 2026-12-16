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

import "../src/domain/models/models.ts";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import type { FilesystemDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ActiveRun } from "../src/domain/models/active_run.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { RunTrackerRepository } from "../src/domain/models/run_tracker_repository.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { settleDeadOwnerMethodRuns } from "../src/domain/workflows/orphaned_run_reaper.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import {
  acquireModelLocks,
  runUnderModelLocks,
} from "../src/cli/repo_context.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createModelMethodRunDeps,
  createStepLockHook,
} from "../src/serve/deps.ts";
import { withHarness } from "./concurrent_sync_harness.ts";

await initializeLogging({});

type Repo = ReturnType<typeof createRepositoryContext>;

interface Fixture {
  dir: string;
  repo: Repo;
  config: FilesystemDatastoreConfig;
  /** names a fresh type for this run, registered until the fixture ends */
  type: (name: string) => ModelType;
  define: (type: ModelType, name: string) => Promise<Definition>;
}

async function withFixture(fn: (fx: Fixture) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-run-model-lineage-" });
  const types: ModelType[] = [];
  try {
    await Deno.mkdir(join(dir, "models"), { recursive: true });
    await new RepoMarkerRepository().write(RepoPath.create(dir), {
      swampVersion: "0.1.0",
      initializedAt: "2026-12-16T00:00:00.000Z",
      repoId: crypto.randomUUID(),
      tools: [],
    });
    const repo = createRepositoryContext({ repoDir: dir });
    const config: FilesystemDatastoreConfig = {
      type: "filesystem",
      path: join(dir, ".swamp"),
    };
    try {
      await fn({
        dir,
        repo,
        config,
        type: (name) => {
          const type = ModelType.create(
            `test/${name}-${crypto.randomUUID()}`,
          );
          types.push(type);
          return type;
        },
        define: async (type, name) => {
          const definition = Definition.create({
            name,
            type: type.normalized,
          });
          await repo.definitionRepo.save(type, definition);
          return definition;
        },
      });
    } finally {
      repo.catalogStore.close();
    }
  } finally {
    for (const type of types) modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else await Deno.remove(dir, { recursive: true });
  }
}

/** a run as `swamp behavior run` makes it: the behavior's lock, then the method */
async function runLocked(
  fx: Fixture,
  type: ModelType,
  definition: Definition,
  methodName: string,
) {
  const locks = await acquireModelLocks(
    fx.config,
    [{ modelType: type.normalized, modelId: definition.id }],
    fx.dir,
    undefined,
    fx.repo.catalogStore,
    undefined,
    { repoContext: fx.repo },
  );
  try {
    const deps = await createModelMethodRunDeps(fx.dir, fx.repo, {});
    return await runUnderModelLocks(locks, () =>
      collect(
        modelMethodRun(
          createLibSwampContext(),
          {
            ...deps,
            nestedRunLock: createStepLockHook(
              fx.dir,
              fx.repo,
              fx.config,
              undefined,
              undefined,
            ),
          },
          {
            modelIdOrName: definition.name,
            methodName,
            inputs: {},
            lastEvaluated: false,
            initiatedBy: "user:tester",
          },
        ),
      ));
  } finally {
    await locks.release();
  }
}

function assertCompleted(events: ReadonlyArray<{ kind: string }>) {
  assertEquals(events.at(-1)?.kind, "completed", JSON.stringify(events.at(-1)));
}

const Report = z.object({ status: z.string() });

/** check writes a report resource; fail throws */
function registerTarget(type: ModelType) {
  modelRegistry.register({
    type,
    version: "2026.12.16.1",
    resources: {
      report: {
        description: "report",
        schema: Report,
        lifetime: "infinite",
        garbageCollection: 20,
      },
    },
    methods: {
      check: {
        description: "write a report",
        arguments: z.object({}),
        execute: async (_args, context) => ({
          dataHandles: [
            await context.writeResource!("report", "report", { status: "ok" }),
          ],
        }),
      },
      fail: {
        description: "throw",
        arguments: z.object({}),
        execute: () => Promise.reject(new Error("check failed")),
      },
    },
  });
}

/** go calls each target in turn and passes when every result matches okay */
function registerCaller(
  type: ModelType,
  calls: ReadonlyArray<{ definition: string; method: string; ok: boolean }>,
  extensionName?: string,
) {
  modelRegistry.register({
    type,
    version: "2026.12.16.1",
    ...(extensionName !== undefined && { extensionName }),
    methods: {
      go: {
        description: "call the targets",
        arguments: z.object({}),
        execute: async (_args: unknown, context: MethodContext) => {
          for (const call of calls) {
            const result = await context.runModel!({
              definition: call.definition,
              method: call.method,
            });
            if (result.ok !== call.ok) {
              throw new Error(
                `runModel ${call.definition} ${call.method}: ${
                  JSON.stringify(result)
                }`,
              );
            }
          }
          return { dataHandles: [] };
        },
      },
    },
  });
}

async function recordsOf(fx: Fixture, type: ModelType, definition: Definition) {
  return await fx.repo.outputRepo.findByDefinition(type, definition.id);
}

async function onlyRecordOf(
  fx: Fixture,
  type: ModelType,
  definition: Definition,
): Promise<ModelOutput> {
  const records = await recordsOf(fx, type, definition);
  assertEquals(records.length, 1, `records of ${definition.name}`);
  return records[0];
}

Deno.test("runModel lineage: a nested run saves its record, linked to the caller's", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-target");
    const callerType = fx.type("lineage-caller");
    registerTarget(targetType);
    registerCaller(
      callerType,
      [{ definition: "swamp-image", method: "check", ok: true }],
      "@test/lineage-ext",
    );
    const target = await fx.define(targetType, "swamp-image");
    const caller = await fx.define(callerType, "picture-audit");

    assertCompleted(await runLocked(fx, callerType, caller, "go"));

    const parent = await onlyRecordOf(fx, callerType, caller);
    assertEquals(parent.provenance.triggeredBy, "manual");
    const nested = await onlyRecordOf(fx, targetType, target);
    assertEquals(nested.status, "succeeded");
    assertEquals(nested.methodName, "check");
    assertEquals(nested.pid, Deno.pid);
    assertEquals(nested.provenance.triggeredBy, "model");
    assertEquals(nested.provenance.parentOutputId, parent.id);
    assertEquals(nested.provenance.callerExtension, "@test/lineage-ext");
    assertEquals(nested.provenance.initiatedBy, "user:tester");
    assertEquals(nested.artifacts.dataArtifacts.map((a) => a.name), [
      "report",
    ]);
  });
});

Deno.test("runModel lineage: a run nested two deep links to the run that called it", async () => {
  await withFixture(async (fx) => {
    const innerType = fx.type("lineage-inner");
    const middleType = fx.type("lineage-middle");
    const outerType = fx.type("lineage-outer");
    registerTarget(innerType);
    registerCaller(middleType, [
      { definition: "inner", method: "check", ok: true },
    ]);
    registerCaller(outerType, [
      { definition: "middle", method: "go", ok: true },
    ]);
    const inner = await fx.define(innerType, "inner");
    const middle = await fx.define(middleType, "middle");
    const outer = await fx.define(outerType, "outer");

    assertCompleted(await runLocked(fx, outerType, outer, "go"));

    const outerRecord = await onlyRecordOf(fx, outerType, outer);
    const middleRecord = await onlyRecordOf(fx, middleType, middle);
    const innerRecord = await onlyRecordOf(fx, innerType, inner);
    assertEquals(middleRecord.provenance.parentOutputId, outerRecord.id);
    assertEquals(innerRecord.provenance.parentOutputId, middleRecord.id);
    assertEquals(innerRecord.provenance.initiatedBy, "user:tester");
  });
});

Deno.test("runModel lineage: a failed nested run saves a failed record and the caller sees ok false", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-failing");
    const callerType = fx.type("lineage-fail-caller");
    registerTarget(targetType);
    registerCaller(callerType, [
      { definition: "failing", method: "fail", ok: false },
    ]);
    const target = await fx.define(targetType, "failing");
    const caller = await fx.define(callerType, "fail-caller");

    assertCompleted(await runLocked(fx, callerType, caller, "go"));

    const parent = await onlyRecordOf(fx, callerType, caller);
    assertEquals(parent.status, "succeeded");
    const nested = await onlyRecordOf(fx, targetType, target);
    assertEquals(nested.status, "failed");
    assertEquals(nested.provenance.parentOutputId, parent.id);
  });
});

Deno.test("runModel lineage: from a workflow step, the nested record and data carry the step's workflow run", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-wf-target");
    const callerType = fx.type("lineage-wf-caller");
    registerTarget(targetType);
    registerCaller(callerType, [
      { definition: "wf-target", method: "check", ok: true },
    ]);
    const target = await fx.define(targetType, "wf-target");
    const caller = await fx.define(callerType, "wf-caller");
    const workflow = Workflow.create({
      name: "audit-wf",
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "audit-step",
          task: StepTask.model("wf-caller", "go"),
        })],
      })],
    });
    await fx.repo.workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      fx.repo.workflowRepo,
      fx.repo.workflowRunRepo,
      fx.dir,
      undefined,
      undefined,
      fx.repo.catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");

    const step = await onlyRecordOf(fx, callerType, caller);
    assertEquals(step.provenance.triggeredBy, "workflow");
    const nested = await onlyRecordOf(fx, targetType, target);
    assertEquals(nested.provenance.triggeredBy, "model");
    assertEquals(nested.provenance.parentOutputId, step.id);
    assertEquals(nested.provenance.workflowId, workflow.id);
    assertEquals(nested.provenance.workflowRunId, run.id);
    assertEquals(nested.provenance.stepName, "audit-step");

    const [report] = await fx.repo.unifiedDataRepo.findAllForModel(
      targetType,
      target.id,
    );
    assertEquals(report.ownerDefinition.workflowName, "audit-wf");
    assertEquals(report.ownerDefinition.workflowRunId, run.id);
    assertEquals(report.ownerDefinition.jobName, "main");
    assertEquals(report.ownerDefinition.stepName, "audit-step");
    assertEquals(report.ownerDefinition.source, undefined);
  });
});

Deno.test("runModel lineage: in a custom datastore the nested record reaches the remote", async () => {
  await withHarness(async (h) => {
    const targetType = ModelType.create(`test/lin-tgt-${crypto.randomUUID()}`);
    const callerType = ModelType.create(`test/lin-clr-${crypto.randomUUID()}`);
    const repo = h.context.repoContext;
    const target = Definition.create({
      name: "lin-tgt",
      type: targetType.normalized,
    });
    const caller = Definition.create({
      name: "lin-clr",
      type: callerType.normalized,
    });
    registerTarget(targetType);
    registerCaller(callerType, [
      { definition: "lin-tgt", method: "check", ok: true },
    ]);
    try {
      await repo.definitionRepo.save(targetType, target);
      await repo.definitionRepo.save(callerType, caller);
      const locks = await acquireModelLocks(
        h.context.datastoreConfig,
        [{ modelType: callerType.normalized, modelId: caller.id }],
        h.repoDir,
        h.context.syncService,
        repo.catalogStore,
        () => {},
        { repoContext: repo },
      );
      try {
        const deps = await createModelMethodRunDeps(h.repoDir, repo, {});
        assertCompleted(
          await runUnderModelLocks(locks, () =>
            collect(
              modelMethodRun(createLibSwampContext(), {
                ...deps,
                nestedRunLock: createStepLockHook(
                  h.repoDir,
                  repo,
                  h.context.datastoreConfig,
                  h.context.syncService,
                  undefined,
                ),
              }, {
                modelIdOrName: "lin-clr",
                methodName: "go",
                inputs: {},
                lastEvaluated: false,
              }),
            )),
        );
      } finally {
        await locks.release();
      }
      const prefix = `outputs/${targetType.normalized}/check/${target.id}-`;
      const pushed = [...h.remote.files().keys()].filter((path) =>
        path.startsWith(prefix)
      );
      assertEquals(pushed.length, 1, [...h.remote.files().keys()].join("\n"));
    } finally {
      modelRegistry.invalidateType(targetType);
      modelRegistry.invalidateType(callerType);
    }
  });
});

Deno.test("runModel lineage: a dead run's cleanup cancels its running nested chain, never one under a live pid", async () => {
  await withFixture(async (fx) => {
    const callerType = fx.type("lineage-dead-caller");
    const targetType = fx.type("lineage-dead-target");
    // the global scan walks registered types, as a real run's are
    registerTarget(targetType);
    registerCaller(callerType, []);
    const deadPid = 999_999_001;
    const livePid = 999_999_002;
    const row = ActiveRun.createModelMethodRun({
      id: crypto.randomUUID(),
      modelType: callerType.normalized,
      definitionId: crypto.randomUUID(),
      methodName: "go",
      pid: deadPid,
      hostname: "lineage-host",
    });
    const running = (
      id: string | undefined,
      parentOutputId: string | undefined,
      pid: number,
    ) => {
      const output = ModelOutput.create({
        ...(id !== undefined && { id }),
        definitionId: createDefinitionId(crypto.randomUUID()),
        methodName: parentOutputId === undefined ? "go" : "check",
        provenance: {
          definitionHash: "abc",
          modelVersion: "1",
          triggeredBy: parentOutputId === undefined ? "manual" : "model",
          ...(parentOutputId !== undefined && { parentOutputId }),
        },
      });
      output.markRunning(pid);
      return output;
    };
    const parent = running(row.id, undefined, deadPid);
    const child = running(undefined, parent.id, deadPid);
    const grandchild = running(undefined, child.id, deadPid);
    const live = running(undefined, parent.id, livePid);
    await fx.repo.outputRepo.save(callerType, "go", parent);
    for (const output of [child, grandchild, live]) {
      await fx.repo.outputRepo.save(targetType, "check", output);
    }
    const tracker = {
      findAll: () => [row],
      complete: () => {},
      markSettled: () => {},
    } as unknown as RunTrackerRepository;

    await settleDeadOwnerMethodRuns(fx.repo.outputRepo, tracker, {
      hostname: "lineage-host",
      isDead: (pid) => pid === deadPid,
    });

    const statusOf = async (type: ModelType, method: string, id: string) =>
      (await fx.repo.outputRepo.findByIds(type, method, new Set([id]))).get(
        id,
      )?.status;
    assertEquals(await statusOf(callerType, "go", parent.id), "cancelled");
    assertEquals(await statusOf(targetType, "check", child.id), "cancelled");
    assertEquals(
      await statusOf(targetType, "check", grandchild.id),
      "cancelled",
    );
    assertEquals(await statusOf(targetType, "check", live.id), "running");
  });
});
