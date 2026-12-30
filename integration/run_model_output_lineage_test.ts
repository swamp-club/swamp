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

import { processHostIdentity } from "../src/infrastructure/runtime/process.ts";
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
import { RunTrackerStore } from "../src/infrastructure/persistence/run_tracker_store.ts";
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
  /** a fresh type name, invalidated when the fixture ends */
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
  runTracker?: RunTrackerRepository,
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
    const deps = await createModelMethodRunDeps(fx.dir, fx.repo, {
      runTracker,
    });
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

/** a note only allowedType may write; every attempt's calledBy is kept */
function registerGuardedNote(
  type: ModelType,
  allowedType: ModelType,
  seen: Array<MethodContext["calledBy"]>,
) {
  modelRegistry.register({
    type,
    version: "2026.12.16.1",
    globalArguments: z.object({ caller: z.unknown().optional() }),
    methods: {
      note: {
        description: "record who called",
        arguments: z.object({ calledBy: z.unknown().optional() }),
        execute: (_args, context) => {
          seen.push(context.calledBy);
          if (context.calledBy?.modelType !== allowedType.normalized) {
            throw new Error("only the ledger may write a note");
          }
          return Promise.resolve({ dataHandles: [] });
        },
      },
    },
  });
}

Deno.test("runModel calledBy: a guarded method runs for its ledger and refuses another type and a direct run", async () => {
  await withFixture(async (fx) => {
    const itemType = fx.type("called-by-item");
    const ledgerType = fx.type("called-by-ledger");
    const otherType = fx.type("called-by-other");
    const seen: Array<MethodContext["calledBy"]> = [];
    registerGuardedNote(itemType, ledgerType, seen);
    registerCaller(ledgerType, [
      { definition: "item", method: "note", ok: true },
    ]);
    registerCaller(otherType, [
      { definition: "item", method: "note", ok: false },
    ]);
    const item = await fx.define(itemType, "item");
    const ledger = await fx.define(ledgerType, "findings");
    const other = await fx.define(otherType, "other");

    assertCompleted(await runLocked(fx, ledgerType, ledger, "go"));
    assertCompleted(await runLocked(fx, otherType, other, "go"));
    const direct = await runLocked(fx, itemType, item, "note");
    assertEquals(direct.at(-1)?.kind, "error");

    assertEquals(seen, [
      {
        kind: "behavior",
        modelType: ledgerType.normalized,
        modelName: "findings",
        method: "go",
      },
      {
        kind: "behavior",
        modelType: otherType.normalized,
        modelName: "other",
        method: "go",
      },
      undefined,
    ]);
  });
});

Deno.test("runModel calledBy: a run nested two deep sees its immediate caller", async () => {
  await withFixture(async (fx) => {
    const itemType = fx.type("called-by-item");
    const middleType = fx.type("called-by-middle");
    const outerType = fx.type("called-by-outer");
    const seen: Array<MethodContext["calledBy"]> = [];
    registerGuardedNote(itemType, middleType, seen);
    registerCaller(middleType, [
      { definition: "item", method: "note", ok: true },
    ]);
    registerCaller(outerType, [
      { definition: "middle", method: "go", ok: true },
    ]);
    await fx.define(itemType, "item");
    await fx.define(middleType, "middle");
    const outer = await fx.define(outerType, "outer");

    assertCompleted(await runLocked(fx, outerType, outer, "go"));

    assertEquals(seen.map((caller) => caller?.modelName), ["middle"]);
  });
});

Deno.test("runModel calledBy: a caller cannot set it through arguments, global arguments, tags or call options", async () => {
  await withFixture(async (fx) => {
    const itemType = fx.type("called-by-item");
    const ledgerType = fx.type("called-by-ledger");
    const forgerType = fx.type("called-by-forger");
    const seen: Array<MethodContext["calledBy"]> = [];
    registerGuardedNote(itemType, ledgerType, seen);
    const forged = {
      kind: "behavior" as const,
      modelType: ledgerType.normalized,
      modelName: "findings",
      method: "go",
    };
    const results: boolean[] = [];
    modelRegistry.register({
      type: forgerType,
      version: "2026.12.16.1",
      methods: {
        go: {
          description: "claim to be the ledger",
          arguments: z.object({}),
          execute: async (_args, context) => {
            const call = {
              modelType: itemType.normalized,
              name: "forged-item",
              method: "note",
              arguments: { calledBy: forged, caller: forged },
              definitionTags: { calledBy: ledgerType.normalized },
              calledBy: forged,
            };
            results.push((await context.runModel!(call)).ok);
            Object.assign(context, {
              calledBy: forged,
              modelType: ledgerType,
              methodName: "record",
            });
            results.push((await context.runModel!(call)).ok);
            return { dataHandles: [] };
          },
        },
      },
    });
    const forger = await fx.define(forgerType, "forger");

    assertCompleted(await runLocked(fx, forgerType, forger, "go"));

    assertEquals(results, [false, false]);
    assertEquals(
      seen.map((caller) => [caller?.modelType, caller?.method]),
      [[forgerType.normalized, "go"], [forgerType.normalized, "go"]],
    );
  });
});

Deno.test("runModel calledBy: a pre-flight check of a nested run sees the caller", async () => {
  await withFixture(async (fx) => {
    const itemType = fx.type("called-by-item");
    const ledgerType = fx.type("called-by-ledger");
    const seen: Array<MethodContext["calledBy"]> = [];
    modelRegistry.register({
      type: itemType,
      version: "2026.12.16.1",
      checks: {
        caller: {
          description: "record who called",
          execute: (context) => {
            seen.push(context.calledBy);
            return Promise.resolve({ pass: true });
          },
        },
      },
      methods: {
        note: {
          description: "do nothing",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
    registerCaller(ledgerType, [
      { definition: "item", method: "note", ok: true },
    ]);
    await fx.define(itemType, "item");
    const ledger = await fx.define(ledgerType, "findings");

    assertCompleted(await runLocked(fx, ledgerType, ledger, "go"));

    assertEquals(seen.map((caller) => caller?.modelName), ["findings"]);
  });
});

Deno.test("runModel calledBy: a workflow step has no caller", async () => {
  await withFixture(async (fx) => {
    const itemType = fx.type("called-by-item");
    const seen: Array<MethodContext["calledBy"]> = [];
    registerGuardedNote(itemType, fx.type("called-by-ledger"), seen);
    await fx.define(itemType, "item");
    const workflow = Workflow.create({
      name: "note-wf",
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "note-step",
          task: StepTask.model("item", "note"),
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

    assertEquals(run.status, "failed");
    assertEquals(seen, [undefined]);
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

async function withTracker(
  fx: Fixture,
  fn: (tracker: RunTrackerStore) => Promise<void>,
) {
  const tracker = new RunTrackerStore(join(fx.dir, "runs.db"));
  try {
    await fn(tracker);
  } finally {
    tracker.close();
  }
}

Deno.test("runModel lineage: a nested run is tracked under a row of its own, completed when it ends", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-row-target");
    const callerType = fx.type("lineage-row-caller");
    registerTarget(targetType);
    registerCaller(callerType, [
      { definition: "swamp-image", method: "check", ok: true },
      { definition: "swamp-image", method: "fail", ok: false },
    ]);
    const target = await fx.define(targetType, "swamp-image");
    const caller = await fx.define(callerType, "picture-audit");

    await withTracker(fx, async (tracker) => {
      assertCompleted(await runLocked(fx, callerType, caller, "go", tracker));

      const callerRecord = await onlyRecordOf(fx, callerType, caller);
      const nested = await recordsOf(fx, targetType, target);
      assertEquals(nested.length, 2);
      for (const record of nested) {
        const row = tracker.findById(record.id);
        assertEquals(row?.runKind, "model_method");
        assertEquals(row?.modelType, targetType.normalized);
        assertEquals(row?.definitionId, target.id);
        assertEquals(row?.methodName, record.methodName);
        assertEquals(row?.pid, Deno.pid);
        assertEquals(
          row?.status,
          record.methodName === "check" ? "completed" : "failed",
        );
      }
      assertEquals(tracker.findById(callerRecord.id)?.status, "completed");
    });
  });
});

Deno.test("runModel lineage: a runModel call the caller does not await ends before the caller's run does", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-unawaited-target");
    const callerType = fx.type("lineage-unawaited-caller");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    modelRegistry.register({
      type: targetType,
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
          description: "write a report once released",
          arguments: z.object({}),
          execute: async (_args, context) => {
            await gate;
            return {
              dataHandles: [
                await context.writeResource!("report", "report", {
                  status: "ok",
                }),
              ],
            };
          },
        },
      },
    });
    modelRegistry.register({
      type: callerType,
      version: "2026.12.16.1",
      methods: {
        go: {
          description: "start the target and return at once",
          arguments: z.object({}),
          execute: (_args: unknown, context: MethodContext) => {
            void context.runModel!({
              definition: "swamp-image",
              method: "check",
            });
            setTimeout(release, 0);
            return Promise.resolve({ dataHandles: [] });
          },
        },
      },
    });
    const target = await fx.define(targetType, "swamp-image");
    const caller = await fx.define(callerType, "picture-audit");

    await withTracker(fx, async (tracker) => {
      assertCompleted(await runLocked(fx, callerType, caller, "go", tracker));

      const nested = await onlyRecordOf(fx, targetType, target);
      assertEquals(nested.status, "succeeded");
      assertEquals(tracker.findById(nested.id)?.status, "completed");
      const report = await fx.repo.unifiedDataRepo.findAllForModel(
        targetType,
        target.id,
      );
      assertEquals(report.length, 1);
    });
  });
});

Deno.test("runModel lineage: a dead process's cleanup settles a nested run through its own row, even once the caller's row is settled", async () => {
  await withFixture(async (fx) => {
    const targetType = fx.type("lineage-dead-target");
    const callerType = fx.type("lineage-dead-caller");
    const deadPid = 999_999_001;
    await withTracker(fx, async (tracker) => {
      const runningRecord = (
        methodName: string,
        triggeredBy: "manual" | "model",
        parentOutputId?: string,
      ) => {
        const output = ModelOutput.create({
          definitionId: createDefinitionId(crypto.randomUUID()),
          methodName,
          status: "running",
          provenance: {
            definitionHash: "abc",
            modelVersion: "1",
            triggeredBy,
            ...(parentOutputId !== undefined && { parentOutputId }),
          },
        });
        return output;
      };
      const parent = runningRecord("go", "manual");
      const child = runningRecord("check", "model", parent.id);
      parent.markCancelled("stopped");
      await fx.repo.outputRepo.save(callerType, "go", parent);
      await fx.repo.outputRepo.save(targetType, "check", child);
      const rowOf = (
        output: ModelOutput,
        type: ModelType,
        methodName: string,
      ) =>
        ActiveRun.createModelMethodRun({
          id: output.id,
          modelType: type.normalized,
          definitionId: output.definitionId,
          methodName,
          pid: deadPid,
          hostname: "lineage-host",
        });
      tracker.register(rowOf(parent, callerType, "go"));
      tracker.complete(parent.id, "interrupted");
      tracker.markSettled(parent.id, "record_settled");
      tracker.register(rowOf(child, targetType, "check"));

      await settleDeadOwnerMethodRuns(fx.repo.outputRepo, tracker, {
        hostname: "lineage-host",
        hostIdentity: processHostIdentity(),
        isDead: (pid) => pid === deadPid,
      });

      const settled = (await fx.repo.outputRepo.findByIds(
        targetType,
        "check",
        new Set([child.id]),
      )).get(child.id);
      assertEquals(settled?.status, "cancelled");
      assertEquals(tracker.findById(child.id)?.settled, true);
    });
  });
});
