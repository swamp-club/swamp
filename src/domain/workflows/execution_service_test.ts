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

import { setRefusedDefinitions } from "../../infrastructure/persistence/refused_definitions.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { EventBus } from "../events/event_bus.ts";
import type { ModelDataWritten } from "../events/types.ts";
import { modelWording } from "../behavior_wording.ts";
import type { RunCheckpointer } from "./run_checkpointer.ts";
import { StepStartUnrecordedError } from "./step_start.ts";
import {
  AppendUnrecordedError,
  COMMIT_UNREACHABLE_CODE,
} from "../datastore_v3/commit_log_unit_of_work.ts";
import type { StepStart } from "./step_start.ts";
import { SENSITIVE_FORMAT_VERSION } from "../secrets/persisted_sensitive_form.ts";
import type { RunWriteFence } from "./run_write_fence.ts";
import { runProgressSnapshots } from "../remote/run_progress.ts";
import {
  getWorkerPoolReader,
  type PoolWorker,
  setWorkerPoolReader,
} from "../remote/worker_pool.ts";
import { FAN_OUT_NEEDS_SERVE } from "./fan_out_job.ts";
import {
  type ObservationOutcome,
  setExecutionObserver,
} from "../remote/observability.ts";
import type { ModelDefinition } from "../models/model.ts";
import {
  ModelLockLostError,
  StepWritesRefusedError,
  UnpublishedDataVersionError,
  type WrittenVersion,
} from "../datastore/datastore_sync_service.ts";
import {
  acceptedOutcomeFor,
  inMemorySignalWaits,
  InMemorySignalWaitStore,
} from "./signal_wait_store_test_helpers.ts";
import type { WaitRegistration } from "./signal_wait_records.ts";
import { WAIT_KEY_HELD_STEP_ERROR } from "./signal_wait.ts";
import { type WaitKeyRecord, waitKeyRecordKey } from "./wait_key_claim.ts";
import { scopedWaitKey } from "./wait_scope.ts";
import { RunSensitiveValues } from "../secrets/mod.ts";
import { stepOutputSourcesOf } from "../expressions/step_output_sources.ts";
import type { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { VaultService } from "../vaults/vault_service.ts";
import { VaultConfig } from "../vaults/vault_config.ts";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import { currentVaultAccess } from "../vaults/run_vault_access.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertNotEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { AssignedRunIdError } from "./accepted_run.ts";
import { dirname, join, relative } from "@std/path";
import { walk } from "@std/fs/walk";
import { hostname } from "node:os";
import {
  DefaultStepExecutor,
  type DirectTypeResolver,
  mergeDataOutputOverrides,
  type StepExecutionContext,
  type StepExecutor,
  type StepLockHook,
  stepNameFromCompositeKey,
  templateScanGlobalArguments,
  WorkflowExecutionService,
  WorkflowSuspendedError,
} from "./execution_service.ts";
import { computeStepsToReset } from "./resume_reset.ts";
import type { RunHandover } from "./run_handover.ts";
import { StepWithdrawnError } from "../remote/remote_dispatch.ts";
import { NestedRunPendingError } from "./nested_run_link.ts";
import {
  acquireContinuation,
  ContinuationHeldError,
  type HolderLiveness,
  localHolder,
  RunRecordStaleError,
  serveHolder,
  suspensionKeyOf,
} from "./continuation_claim.ts";
import { RunNotSuspendedError } from "./suspended_run_resolver.ts";
import { completeAndSettle } from "./abort_settlement.ts";
import { RunInterruption } from "./run_interruption.ts";
import { extractExpressions } from "../expressions/expression_parser.ts";
import {
  claimsFor,
  InMemoryContinuationClaimStore,
} from "./continuation_claim_test_helpers.ts";
import { markErrorPaths, UserError } from "../errors.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { RunTrackerStore } from "../../infrastructure/persistence/run_tracker_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import {
  Definition,
  type DefinitionId,
  type InputsSchema,
} from "../definitions/definition.ts";
import { ModelType } from "../models/model_type.ts";
import { SOLO_NAMESPACE } from "../data/namespace.ts";
import "../models/models.ts";
import { runFileSink } from "../../infrastructure/logging/logger.ts";
import { reportRegistry } from "../reports/report_registry.ts";
import { processLockHolderMarker } from "../datastore/lock_holder_marker.ts";
import { Workflow, type WorkflowInput } from "./workflow.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { TriggerCondition } from "./trigger_condition.ts";
import { WorkflowReportRunner } from "./workflow_report_runner.ts";
import type { WorkflowReportContext } from "../reports/report_context.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
  type WorkflowRunId,
} from "./workflow_id.ts";
import type {
  RunSaveOptions,
  WorkflowRepository,
  WorkflowRunRepository,
} from "./repositories.ts";
import {
  CANCELLED_STEP_ERROR,
  STRANDED_STEP_ERROR,
  WorkflowRun,
  type WorkflowRunData,
} from "./workflow_run.ts";
import type { WorkflowExecutionEvent } from "./execution_events.ts";
import type { MethodExecutionService } from "../models/method_execution_service.ts";
import { assessRecoveryForRun } from "./recovery_assessment.ts";
import { computeWorkflowFingerprint } from "./workflow_fingerprint.ts";
import type { RunTrackerRepository } from "../models/run_tracker_repository.ts";
import { ActiveRun, type ActiveRunStatus } from "../models/active_run.ts";
import {
  asCleanupGrace,
  isCleanupGraceSignal,
} from "../models/cancel_cause.ts";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { ExportResult } from "@opentelemetry/core";
import { waitFor } from "@swamp-club/swamp-testing";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { getTracer } from "../../infrastructure/tracing/mod.ts";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  type SpanRecorder,
  withRecordedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

class MockStepExecutor implements StepExecutor {
  executedSteps: string[] = [];
  shouldFail: Set<string> = new Set();
  authoredByStep = new Map<string, ReadonlySet<string>>();

  execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
    this.authoredByStep.set(ctx.stepName, ctx.authoredExpressions);

    if (this.shouldFail.has(step.name)) {
      return Promise.reject(new Error(`Step ${step.name} failed`));
    }

    return Promise.resolve({ executed: true, step: step.name });
  }
}

class InMemoryWorkflowRepository implements WorkflowRepository {
  private workflows = new Map<string, Workflow>();

  findById(id: WorkflowId): Promise<Workflow | null> {
    return Promise.resolve(this.workflows.get(id) ?? null);
  }

  findByName(name: string): Promise<Workflow | null> {
    for (const workflow of this.workflows.values()) {
      if (workflow.name === name) {
        return Promise.resolve(workflow);
      }
    }
    return Promise.resolve(null);
  }

  findAll(): Promise<Workflow[]> {
    return Promise.resolve(Array.from(this.workflows.values()));
  }

  create(workflow: Workflow): Promise<void> {
    return this.save(workflow);
  }

  save(workflow: Workflow): Promise<void> {
    this.workflows.set(workflow.id, workflow);
    return Promise.resolve();
  }

  delete(id: WorkflowId): Promise<void> {
    this.workflows.delete(id);
    return Promise.resolve();
  }

  nextId(): WorkflowId {
    return createWorkflowId(crypto.randomUUID());
  }

  getPath(id: WorkflowId): string {
    return `workflows/workflow-${id}.yaml`;
  }
}

class InMemoryWorkflowRunRepository implements WorkflowRunRepository {
  recordsAreForwarded = false;
  private runs = new Map<string, WorkflowRun[]>();

  findStepStarts(): Promise<StepStart[]> {
    return Promise.resolve([]);
  }

  findById(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<WorkflowRun | null> {
    const workflowRuns = this.runs.get(workflowId) ?? [];
    return Promise.resolve(workflowRuns.find((r) => r.id === runId) ?? null);
  }

  findAllByWorkflowId(workflowId: WorkflowId): Promise<WorkflowRun[]> {
    return Promise.resolve(this.runs.get(workflowId) ?? []);
  }

  findLatestByWorkflowId(
    workflowId: WorkflowId,
  ): Promise<WorkflowRun | null> {
    const workflowRuns = this.runs.get(workflowId) ?? [];
    return Promise.resolve(workflowRuns[workflowRuns.length - 1] ?? null);
  }

  findAllGlobal(): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const results: { run: WorkflowRun; workflowId: WorkflowId }[] = [];
    for (const [workflowId, runs] of this.runs.entries()) {
      for (const run of runs) {
        results.push({ run, workflowId: workflowId as WorkflowId });
      }
    }
    return Promise.resolve(results);
  }

  async findAllGlobalSince(
    cutoff: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const all = await this.findAllGlobal();
    return all.filter(({ run }) =>
      run.startedAt !== undefined && run.startedAt >= cutoff
    );
  }

  async findGlobalByStatus(
    status: string | string[],
    since?: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const statuses = new Set(Array.isArray(status) ? status : [status]);
    const all = await this.findAllGlobal();
    return all.filter(({ run }) => {
      if (!statuses.has(run.status)) return false;
      if (since !== undefined) {
        if (run.startedAt === undefined || run.startedAt < since) return false;
      }
      return true;
    });
  }

  save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    const existing = this.runs.get(workflowId) ?? [];
    const idx = existing.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      existing[idx] = run;
    } else {
      existing.push(run);
    }
    this.runs.set(workflowId, existing);
    return Promise.resolve();
  }

  nextId(): WorkflowRunId {
    return createWorkflowRunId(crypto.randomUUID());
  }

  getPath(workflowId: WorkflowId, runId: WorkflowRunId): string {
    return `workflows/workflow-${workflowId}/workflow-run-${runId}.yaml`;
  }

  deleteAllByWorkflowId(workflowId: WorkflowId): Promise<number> {
    const runs = this.runs.get(workflowId) ?? [];
    const count = runs.length;
    this.runs.delete(workflowId);
    return Promise.resolve(count);
  }

  deleteByIds(
    _workflowId: WorkflowId,
    _runIds: readonly string[],
  ): Promise<string[]> {
    return Promise.resolve([]);
  }

  deleteOlderThan(
    _cutoff: Date,
    _options?: { dryRun?: boolean },
  ): Promise<{ deleted: number; bytesReclaimed: number }> {
    return Promise.resolve({ deleted: 0, bytesReclaimed: 0 });
  }
}

function createSimpleWorkflow(): Workflow {
  return Workflow.create({
    name: "simple-workflow",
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

Deno.test("WorkflowExecutionService: observes dependency and scheduler waits before execution and closes abandoned waits", async () => {
  for (const abandon of [false, true]) {
    await withTempDir(async (tempDir) => {
      const waits: Array<{
        operation: string;
        step: string;
        outcomes: ObservationOutcome[];
      }> = [];
      setExecutionObserver({
        start(operation, attributes) {
          const wait = {
            operation,
            step: String(attributes["step.name"]),
            outcomes: [] as ObservationOutcome[],
          };
          waits.push(wait);
          return {
            carrier: undefined,
            run: (fn) => fn(),
            attributes: () => {},
            end: (outcome) => {
              wait.outcomes.push(outcome);
            },
          };
        },
      });
      const catalog = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const workflowRepo = new InMemoryWorkflowRepository();
        const workflow = Workflow.create({
          name: "admission",
          jobs: [Job.create({
            name: "job",
            concurrency: 1,
            steps: [
              Step.create({
                name: "first",
                task: StepTask.model("test", "run"),
              }),
              Step.create({
                name: "sibling",
                task: StepTask.model("test", "run"),
              }),
              Step.create({
                name: "dependent",
                task: StepTask.model("test", "run"),
                dependsOn: [{
                  step: "first",
                  condition: TriggerCondition.succeeded(),
                }],
              }),
            ],
          })],
        });
        await workflowRepo.save(workflow);
        const executor: StepExecutor = {
          execute(_step, ctx) {
            if (ctx.stepName === "first") {
              assertEquals(
                waits.find((w) =>
                  w.step === "dependent" && w.operation === "step.dependency"
                )?.outcomes,
                [],
              );
              assertEquals(
                waits.find((w) =>
                  w.step === "sibling" && w.operation === "step.scheduler"
                )?.outcomes,
                [],
              );
            }
            return Promise.resolve({});
          },
        };
        const service = new WorkflowExecutionService(
          workflowRepo,
          new InMemoryWorkflowRunRepository(),
          tempDir,
          executor,
          undefined,
          catalog,
        );
        for await (const event of service.run(workflow.name)) {
          if (abandon && event.kind === "step_started") break;
        }
        const dependency = waits.filter((w) =>
          w.operation === "step.dependency"
        );
        assertEquals(dependency.length, 3);
        for (const wait of waits) assertEquals(wait.outcomes.length, 1);
        assertEquals(
          dependency.find((w) => w.step === "dependent")?.outcomes,
          [abandon ? "closed" : "ok"],
        );
      } finally {
        setExecutionObserver(undefined);
        catalog.close();
      }
    });
  }
});

Deno.test("executes simple workflow with one job and one step", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("job1")?.status, "succeeded");
    assertEquals(run.getJob("job1")?.getStep("step1")?.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/step1"]);
  });
});

Deno.test("executes workflow with multiple jobs", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "multi-job",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "compile",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "test",
          steps: [
            Step.create({
              name: "unit",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "build", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["build/compile", "test/unit"]);
  });
});

Deno.test("executes workflow with step dependencies", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "step-deps",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "setup",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "compile",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                {
                  step: "setup",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    const setupIdx = executor.executedSteps.indexOf("build/setup");
    const compileIdx = executor.executedSteps.indexOf("build/compile");
    assertEquals(setupIdx < compileIdx, true);
  });
});

Deno.test("marks workflow as failed when step fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("step1");

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "failed");
    assertEquals(run.getJob("job1")?.status, "failed");
    assertEquals(run.getJob("job1")?.getStep("step1")?.status, "failed");
    assertNotEquals(run.getJob("job1")?.getStep("step1")?.error, undefined);
  });
});

Deno.test("step_failed carries the paths the model-method error marked (swamp-club#2830)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const path = "/srv/acme/final report";
    const executor: StepExecutor = {
      execute: () =>
        Promise.reject(
          markErrorPaths(new Error(`cannot read ${path}`), [path]),
        ),
    };

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const failed: (string[] | undefined)[] = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "step_failed") failed.push(event.errorPaths);
    }

    assertEquals(failed, [[path]]);
  });
});

Deno.test("step_failed and the run record carry the code a model-method UserError supplied (swamp-club#3748)", async () => {
  for (const code of ["deployment_refused", undefined]) {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor: StepExecutor = {
        execute: () => Promise.reject(new UserError("deploy refused", code)),
      };

      const workflow = createSimpleWorkflow();
      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const failed: WorkflowExecutionEvent[] = [];
      for await (const event of service.run(workflow.name)) {
        if (event.kind === "step_failed") failed.push(event);
      }

      assertEquals(failed.length, 1);
      const event = failed[0];
      assert(event.kind === "step_failed");
      assertEquals(event.error, "deploy refused");
      assertEquals(event.errorCode, code);
      assertEquals(Object.hasOwn(event, "errorCode"), code !== undefined);

      const saved = await runRepo.findLatestByWorkflowId(workflow.id);
      assert(saved !== null);
      assertEquals(saved.getJob("job1")?.getStep("step1")?.errorCode, code);
      const restored = WorkflowRun.fromData(saved.toData());
      assertEquals(restored.getJob("job1")?.getStep("step1")?.errorCode, code);
    });
  }
});

Deno.test("skips job when trigger condition not met", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("compile");

    const workflow = Workflow.create({
      name: "conditional",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "compile",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "test",
          steps: [
            Step.create({
              name: "unit",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "build", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "failed");
    assertEquals(run.getJob("build")?.status, "failed");
    assertEquals(run.getJob("test")?.status, "skipped");
  });
});

Deno.test("runs job on failure condition", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("compile");

    const workflow = Workflow.create({
      name: "on-failure",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "compile",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "notify",
          steps: [
            Step.create({
              name: "alert",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "build", condition: TriggerCondition.failed() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.getJob("build")?.status, "failed");
    assertEquals(run.getJob("notify")?.status, "succeeded");
    assertEquals(executor.executedSteps.includes("notify/alert"), true);
  });
});

Deno.test("throws error for nonexistent workflow", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      catalogStore,
    );

    try {
      await service.execute("nonexistent");
      throw new Error("Expected error");
    } catch (error) {
      assertEquals((error as Error).message.includes("not found"), true);
    }
  });
});

Deno.test("saves workflow run to repository", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    const savedRuns = await runRepo.findAllByWorkflowId(workflow.id);
    assertEquals(savedRuns.length >= 1, true);
    assertEquals(savedRuns[savedRuns.length - 1].id, run.id);
  });
});

Deno.test("run() yields lifecycle events during execution", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: string[] = [];
    for await (const event of service.run(workflow.name)) {
      events.push(event.kind);
    }

    assertEquals(events.includes("started"), true);
    assertEquals(events.includes("job_started"), true);
    assertEquals(events.includes("step_started"), true);
    assertEquals(events.includes("step_completed"), true);
    assertEquals(events.includes("job_completed"), true);
    assertEquals(events.includes("completed"), true);
  });
});

class ConcurrencyTrackingExecutor implements StepExecutor {
  executedSteps: string[] = [];
  concurrentExecutions: number[] = [];
  private currentConcurrency = 0;
  private maxConcurrency = 0;
  private delay: number;

  constructor(delayMs: number = 50) {
    this.delay = delayMs;
  }

  async execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.currentConcurrency++;
    this.concurrentExecutions.push(this.currentConcurrency);
    if (this.currentConcurrency > this.maxConcurrency) {
      this.maxConcurrency = this.currentConcurrency;
    }

    await new Promise((resolve) => setTimeout(resolve, this.delay));

    this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);

    this.currentConcurrency--;

    return { executed: true, step: step.name };
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency;
  }
}

Deno.test("executes independent jobs in parallel", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ConcurrencyTrackingExecutor(50);

    const workflow = Workflow.create({
      name: "parallel-jobs",
      jobs: [
        Job.create({
          name: "job-a",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "job-b",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "job-c",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 3);

    // `getMaxConcurrency() === 3` is the actual proof of parallelism —
    // the executor saw 3 simultaneous in-flight invocations. A sequential
    // run would never exceed 1.
    assertEquals(executor.getMaxConcurrency(), 3);
  });
});

Deno.test("executes dependent jobs sequentially across levels", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ConcurrencyTrackingExecutor(30);

    const workflow = Workflow.create({
      name: "diamond-deps",
      jobs: [
        Job.create({
          name: "job-a",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "job-b",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "job-c",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "job-a", condition: TriggerCondition.succeeded() },
          ],
        }),
        Job.create({
          name: "job-d",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "job-a", condition: TriggerCondition.succeeded() },
            { job: "job-b", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: string[] = [];
    let run: WorkflowRun | undefined;
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "job_started") {
        events.push(`start:${event.jobId}`);
      } else if (event.kind === "job_completed") {
        events.push(`complete:${event.jobId}`);
      } else if (event.kind === "completed") {
        run = event.run;
      }
    }
    if (!run) throw new Error("Expected run");

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 4);

    const aStartIdx = events.indexOf("start:job-a");
    const bStartIdx = events.indexOf("start:job-b");
    const aCompleteIdx = events.indexOf("complete:job-a");
    const bCompleteIdx = events.indexOf("complete:job-b");

    assertEquals(aStartIdx < aCompleteIdx, true);
    assertEquals(bStartIdx < bCompleteIdx, true);
    assertEquals(aStartIdx < bCompleteIdx, true);
    assertEquals(bStartIdx < aCompleteIdx, true);

    const cStartIdx = events.indexOf("start:job-c");
    assertEquals(cStartIdx > aCompleteIdx, true);

    const dStartIdx = events.indexOf("start:job-d");
    assertEquals(dStartIdx > aCompleteIdx, true);
    assertEquals(dStartIdx > bCompleteIdx, true);
  });
});

Deno.test("executes independent steps within a job in parallel", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ConcurrencyTrackingExecutor(50);

    const workflow = Workflow.create({
      name: "parallel-steps",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step-a",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "step-b",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "step-c",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 3);

    // `getMaxConcurrency() === 3` is the actual proof of parallelism —
    // the executor saw 3 simultaneous in-flight invocations. A sequential
    // run would never exceed 1.
    assertEquals(executor.getMaxConcurrency(), 3);
  });
});

class ContextCapturingExecutor implements StepExecutor {
  executedSteps: string[] = [];
  capturedContexts = new Map<string, {
    selfName: string | undefined;
    inputs: Record<string, unknown> | undefined;
  }>();

  async execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    const stepName = ctx.stepName;
    const exprCtx = ctx.expressionContext;

    if (exprCtx) {
      exprCtx.self = {
        id: `id-${stepName}`,
        name: `model-for-${stepName}`,
        version: 1,
        tags: {},
        globalArguments: {},
      };
    }

    await new Promise((resolve) => setTimeout(resolve, 50));

    if (exprCtx) {
      exprCtx.inputs = {
        ...(exprCtx.inputs ?? {}),
        [`private-${stepName}`]: `secret-${stepName}`,
      };
    }

    // Capture what this step sees AFTER the yield — if contexts are shared,
    // self may have been overwritten by a sibling step during the await.
    this.capturedContexts.set(stepName, {
      selfName: exprCtx?.self?.name as string | undefined,
      inputs: exprCtx?.inputs ? { ...exprCtx.inputs } : undefined,
    });

    this.executedSteps.push(`${ctx.jobName}/${stepName}`);
    return { executed: true, step: step.name };
  }
}

Deno.test("parallel steps get isolated expression contexts", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "context-isolation",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step-a",
              task: StepTask.model("test-model-a", "run", {
                label: "from-a",
              }),
            }),
            Step.create({
              name: "step-b",
              task: StepTask.model("test-model-b", "run", {
                label: "from-b",
              }),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 2);

    const ctxA = executor.capturedContexts.get("step-a");
    const ctxB = executor.capturedContexts.get("step-b");

    assertEquals(ctxA?.selfName, "model-for-step-a");
    assertEquals(ctxB?.selfName, "model-for-step-b");

    assertEquals(ctxA?.inputs?.["private-step-a"], "secret-step-a");
    assertEquals(ctxA?.inputs?.["private-step-b"], undefined);
    assertEquals(ctxB?.inputs?.["private-step-b"], "secret-step-b");
    assertEquals(ctxB?.inputs?.["private-step-a"], undefined);
  });
});

class ModelMethodMockExecutor implements StepExecutor {
  executedSteps: string[] = [];
  stepOutputs: Map<string, {
    model: string;
    resources?: Record<string, {
      id: string;
      name: string;
      version: number;
      createdAt: string;
      attributes: Record<string, unknown>;
      tags: Record<string, string>;
    }>;
    files?: Record<string, {
      id: string;
      version: number;
      createdAt: string;
      path: string;
      size: number;
      contentType: string;
    }>;
  }> = new Map();
  capturedContexts: Map<string, Record<string, unknown>> = new Map();

  execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);

    if (ctx.expressionContext) {
      this.capturedContexts.set(
        ctx.stepName,
        JSON.parse(JSON.stringify(ctx.expressionContext.model)),
      );
    }

    const output = this.stepOutputs.get(step.name);
    if (output) {
      return Promise.resolve({
        type: "model_method",
        method: "test",
        ...output,
      });
    }

    return Promise.resolve({ executed: true, step: step.name });
  }
}

Deno.test("updates data context between workflow steps", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ModelMethodMockExecutor();

    executor.stepOutputs.set("step1", {
      model: "auth-model",
      resources: {
        "auth": {
          id: "auth-data-123",
          name: "auth",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: { token: "secret-token", expiresAt: "2024-01-01" },
          tags: { type: "resource" },
        },
      },
    });

    executor.stepOutputs.set("step2", {
      model: "list-model",
      resources: {
        "list": {
          id: "list-resource-456",
          name: "list",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: { items: ["a", "b", "c"] },
          tags: { type: "resource" },
        },
      },
    });

    const workflow = Workflow.create({
      name: "data-context-refresh",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("auth-model", "authenticate"),
            }),
            Step.create({
              name: "step2",
              task: StepTask.model("list-model", "list"),
              dependsOn: [
                {
                  step: "step1",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/step1", "job1/step2"]);

    const step2Context = executor.capturedContexts.get("step2");
    const authModelData = step2Context?.["auth-model"] as {
      resource?: Record<
        string,
        { id: string; attributes: Record<string, unknown> }
      >;
    };

    assertEquals(authModelData?.resource?.["auth"]?.id, "auth-data-123");
    assertEquals(
      authModelData?.resource?.["auth"]?.attributes?.token,
      "secret-token",
    );
    assertEquals(
      authModelData?.resource?.["auth"]?.attributes?.expiresAt,
      "2024-01-01",
    );
  });
});

Deno.test("updates both resource and file context when step produces both", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ModelMethodMockExecutor();

    executor.stepOutputs.set("step1", {
      model: "sync-model",
      resources: {
        "sync-status": {
          id: "resource-123",
          name: "sync-status",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: {
            status: "synced",
            lastSyncTime: "2024-01-01T00:00:00Z",
          },
          tags: { type: "resource" },
        },
      },
      files: {
        "sync-log": {
          id: "file-456",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          path: "/tmp/sync.log",
          size: 1024,
          contentType: "text/plain",
        },
      },
    });

    executor.stepOutputs.set("step2", {
      model: "report-model",
    });

    const workflow = Workflow.create({
      name: "resource-and-file-context",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("sync-model", "sync"),
            }),
            Step.create({
              name: "step2",
              task: StepTask.model("report-model", "generate"),
              dependsOn: [
                {
                  step: "step1",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");

    const step2Context = executor.capturedContexts.get("step2");
    const syncModelData = step2Context?.["sync-model"] as {
      resource?: Record<
        string,
        { id: string; attributes: Record<string, unknown> }
      >;
      file?: Record<
        string,
        { id: string; path: string; size: number; contentType: string }
      >;
    };

    assertEquals(syncModelData?.resource?.["sync-status"]?.id, "resource-123");
    assertEquals(
      syncModelData?.resource?.["sync-status"]?.attributes?.status,
      "synced",
    );

    assertEquals(syncModelData?.file?.["sync-log"]?.id, "file-456");
    assertEquals(syncModelData?.file?.["sync-log"]?.path, "/tmp/sync.log");
    assertEquals(syncModelData?.file?.["sync-log"]?.size, 1024);
    assertEquals(syncModelData?.file?.["sync-log"]?.contentType, "text/plain");
  });
});

Deno.test("executes linear chain where multiple steps reference same model", async () => {
  // with explicit-only deps, a linear chain where several steps reference the
  // same model must execute without false cycles
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "linear-chain",
      jobs: [
        Job.create({
          name: "shutdown",
          steps: [
            Step.create({
              name: "auth",
              task: StepTask.model("proxmox-auth", "run"),
            }),
            Step.create({
              name: "lookup",
              task: StepTask.model("fleet", "read"),
              dependsOn: [
                { step: "auth", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "warn-players",
              task: StepTask.model("minecraft", "warn"),
              dependsOn: [
                { step: "lookup", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "stop-minecraft",
              task: StepTask.model("minecraft", "stop"),
              dependsOn: [
                {
                  step: "warn-players",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
            Step.create({
              name: "stop-vm",
              task: StepTask.model("fleet", "stop"),
              dependsOn: [
                {
                  step: "stop-minecraft",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, [
      "shutdown/auth",
      "shutdown/lookup",
      "shutdown/warn-players",
      "shutdown/stop-minecraft",
      "shutdown/stop-vm",
    ]);
  });
});

Deno.test("run() event stream includes all expected event types", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const eventTypes: string[] = [];
    for await (const event of service.run(workflow.name)) {
      eventTypes.push(event.kind);
    }

    assertEquals(eventTypes[0], "started");
    assertEquals(eventTypes[eventTypes.length - 1], "completed");
    assertEquals(eventTypes.includes("job_started"), true);
    assertEquals(eventTypes.includes("step_started"), true);
    assertEquals(eventTypes.includes("step_completed"), true);
    assertEquals(eventTypes.includes("job_completed"), true);
  });
});

Deno.test("workflow step fails when nesting depth exceeded", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const workflow = Workflow.create({
      name: "parent-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "nested-step",
              task: StepTask.workflow("child-workflow"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      catalogStore,
    );

    const events: { kind: string; error?: string }[] = [];
    for await (
      const event of service.run(workflow.name, {
        workflowNestingDepth: 10,
      })
    ) {
      if (event.kind === "step_failed") {
        events.push({ kind: event.kind, error: event.error });
      }
    }

    assertEquals(events.length, 1);
    assertEquals(
      events[0].error?.includes("Maximum workflow nesting depth (10) exceeded"),
      true,
    );
  });
});

Deno.test("workflow step fails on direct cycle detection", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const workflow = Workflow.create({
      name: "self-calling",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "recursive-step",
              task: StepTask.workflow("self-calling"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      catalogStore,
    );

    const events: { kind: string; error?: string }[] = [];
    for await (
      const event of service.run(workflow.name, {
        ancestorWorkflowIds: new Set(["self-calling"]),
      })
    ) {
      if (event.kind === "step_failed") {
        events.push({ kind: event.kind, error: event.error });
      }
    }

    assertEquals(events.length, 1);
    assertEquals(
      events[0].error?.includes("Workflow cycle detected"),
      true,
    );
  });
});

Deno.test("workflow step propagates cycle error from mutually recursive workflows", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const cycleA = Workflow.create({
      name: "cycle-a",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-b",
              task: StepTask.workflow("cycle-b"),
            }),
          ],
        }),
      ],
    });

    const cycleB = Workflow.create({
      name: "cycle-b",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-a",
              task: StepTask.workflow("cycle-a"),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(cycleA);
    await workflowRepo.save(cycleB);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      catalogStore,
    );

    let completedRun: import("./workflow_run.ts").WorkflowRun | undefined;
    for await (const event of service.run("cycle-a")) {
      if (event.kind === "completed") {
        completedRun = event.run;
      }
    }

    assert(completedRun, "expected a completed run");
    assertEquals(completedRun.status, "failed");
    const stepError = completedRun.jobs[0].steps[0].error ?? "";
    assertStringIncludes(
      stepError.toLowerCase(),
      "workflow cycle detected",
    );
  });
});

Deno.test("DefaultStepExecutor rejects workflow task type", async () => {
  const executor = new DefaultStepExecutor();

  const step = Step.create({
    name: "nested-step",
    task: StepTask.workflow("child-workflow"),
  });

  await withTempDir(async (tempDir) => {
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const ctx: StepExecutionContext = {
      sensitiveValues: new RunSensitiveValues(),
      workflowId: createWorkflowId("parent-id"),
      workflowRunId: "run-123",
      workflowName: "parent-workflow",
      jobName: "job1",
      stepName: "nested-step",
      repoDir: tempDir,
      signal: new AbortController().signal,
      catalogStore,
      authoredExpressions: new Set(),
    };

    try {
      await assertRejects(
        () => executor.execute(step, ctx),
        Error,
        "Unsupported task type for step executor",
      );
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("workflow step applies child workflow's input defaults", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const childWorkflow = Workflow.create({
      name: "child-workflow",
      inputs: {
        properties: {
          name: { type: "string" },
          verbose: { type: "boolean", default: false },
        },
        required: ["name"],
      },
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.modelMethod("some-model", "run", {
                name: "${{ inputs.name }}",
                verbose: "${{ inputs.verbose }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child-workflow", {
                name: "test-value",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: { kind: string; error?: string }[] = [];
    for await (const event of service.run(parentWorkflow.name)) {
      if (event.kind === "step_failed") {
        events.push({ kind: event.kind, error: event.error });
      }
    }

    const failures = events.filter((e) => e.kind === "step_failed");
    assertEquals(
      failures.length,
      0,
      `Child step should not fail — input defaults should be applied. Failures: ${
        JSON.stringify(failures)
      }`,
    );
    assertEquals(executor.executedSteps.includes("job1/child-step"), true);
  });
});

async function runNestedHandoff(
  childInputs: Record<string, unknown>,
  inputs: Record<string, unknown>,
  allowFailure = false,
  parentRun?: { inputs: InputsSchema; values: Record<string, unknown> },
) {
  const failures: { error?: string; allowedFailure?: boolean }[] = [];
  let childRan = false;
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    await workflowRepo.save(Workflow.create({
      name: "handoff-child",
      inputs: childInputs,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.modelMethod("some-model", "run", {}),
            }),
          ],
        }),
      ],
    }));
    const parent = Workflow.create({
      name: "handoff-parent",
      inputs: parentRun?.inputs,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("handoff-child", inputs),
              allowFailure,
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parent);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );
      for await (
        const event of service.run(parent.name, { inputs: parentRun?.values })
      ) {
        if (event.kind === "step_failed" && event.stepId === "call-child") {
          failures.push({
            error: event.error,
            allowedFailure: event.allowedFailure,
          });
        }
      }
      childRan = executor.executedSteps.includes("job1/child-step");
    } finally {
      catalogStore.close();
    }
  });
  return { failures, childRan };
}

const handoffChildInputs = {
  properties: {
    operation: { type: "string" },
    args: { type: "object", default: {} },
  },
  required: ["operation"],
};

Deno.test("workflow step: a :json input key fails the step at the handoff with a hint, before the child runs", async () => {
  const { failures, childRan } = await runNestedHandoff(handoffChildInputs, {
    operation: "manageService",
    "args:json": '{"unit":"some-unit","secret":"hunter2"}',
  });
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    'Inputs for workflow "handoff-child"',
  );
  assertStringIncludes(failures[0].error!, "args:json is not an input");
  assertStringIncludes(failures[0].error!, "give args its value directly");
  assertEquals(failures[0].error!.includes("hunter2"), false);
  assertEquals(childRan, false);
});

Deno.test("workflow step: an undeclared input key fails the step at the handoff when the child is strict", async () => {
  const { failures, childRan } = await runNestedHandoff(
    { ...handoffChildInputs, additionalProperties: false },
    { operation: "x", extra: "y" },
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    "extra is not a valid input property",
  );
  assertEquals(childRan, false);
});

const patternChildInputs = {
  properties: {
    branch: { type: "string", pattern: "^[a-z]+$" },
    mode: { type: "string", enum: ["fast", "safe"] },
  },
};

Deno.test("workflow step: a value that breaks the child's pattern fails the step at the handoff, before the child runs", async () => {
  const { failures, childRan } = await runNestedHandoff(patternChildInputs, {
    branch: "x;rm -rf",
  });
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    'Inputs for workflow "handoff-child" do not match its input schema: ' +
      "branch must match the pattern ^[a-z]+$",
  );
  assertEquals(failures[0].error!.includes("rm -rf"), false);
  assertEquals(childRan, false);
});

Deno.test("workflow step: a value outside the child's enum fails the step at the handoff", async () => {
  const { failures, childRan } = await runNestedHandoff(patternChildInputs, {
    mode: "reckless",
  });
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0].error!, "mode must be one of");
  assertEquals(childRan, false);
});

Deno.test("workflow step: a value matching the child's pattern reaches the child", async () => {
  const { failures, childRan } = await runNestedHandoff(patternChildInputs, {
    branch: "main",
    mode: "safe",
  });
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

const typedChildInputs = {
  properties: {
    count: { type: "integer", minimum: 1 },
    flag: { type: "boolean" },
  },
};

Deno.test("workflow step: string values are coerced to the child's types before the handoff check, as at the top level", async () => {
  const { failures, childRan } = await runNestedHandoff(typedChildInputs, {
    count: "3",
    flag: "true",
  });
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: a string parent input forwarded to an integer child input passes the handoff check", async () => {
  const { failures, childRan } = await runNestedHandoff(
    typedChildInputs,
    { count: "${{ inputs.n }}" },
    false,
    { inputs: { properties: { n: { type: "string" } } }, values: { n: "7" } },
  );
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: a fractional string forwarded to an integer child input fails the handoff rather than pass as a truncated number", async () => {
  const { failures, childRan } = await runNestedHandoff(typedChildInputs, {
    count: "3.9",
  });
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0].error!, "count must be an integer");
  assertEquals(childRan, false);
});

Deno.test("workflow step: NaN forwarded to a bounded number child input fails the handoff", async () => {
  const { failures, childRan } = await runNestedHandoff(
    { properties: { rate: { type: "number", minimum: 1, maximum: 5 } } },
    { rate: "NaN" },
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0].error!, "rate must be a number");
  assertEquals(childRan, false);
});

Deno.test("workflow step: a coerced value that breaks the child's bound still fails the handoff", async () => {
  const { failures, childRan } = await runNestedHandoff(typedChildInputs, {
    count: "0",
  });
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0].error!, "count must be at least 1");
  assertEquals(childRan, false);
});

Deno.test("workflow step: an expression the parent wrote is left for the child to resolve, not checked as text", async () => {
  const { failures, childRan } = await runNestedHandoff(patternChildInputs, {
    branch: "${{ env.HOME }}",
  });
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: text from data shaped like an expression is checked as text against the child's pattern", async () => {
  const { failures, childRan } = await runNestedHandoff(
    patternChildInputs,
    { branch: "${{ inputs.raw }}" },
    false,
    {
      inputs: { properties: { raw: { type: "string" } } },
      values: { raw: "${{ env.HOME }}" },
    },
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    "branch must match the pattern ^[a-z]+$",
  );
  assertEquals(childRan, false);
});

Deno.test("workflow step: data carrying the text of an expression the parent authored elsewhere is still checked", async () => {
  const { failures, childRan } = await runNestedHandoff(
    {
      properties: {
        ...patternChildInputs.properties,
        home: { type: "string" },
      },
    },
    { home: "${{ env.HOME }}", branch: "${{ inputs.raw }}" },
    false,
    {
      inputs: { properties: { raw: { type: "string" } } },
      values: { raw: "x;${{ env.HOME }}" },
    },
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    "branch must match the pattern ^[a-z]+$",
  );
  assertEquals(childRan, false);
});

Deno.test("workflow step: data beside a parent-authored expression in the same object is still checked", async () => {
  const childInputs: InputsSchema = {
    properties: {
      target: {
        type: "object",
        properties: {
          branch: { type: "string", pattern: "^[a-z]+$" },
          home: { type: "string" },
        },
      },
    },
  };
  const parentRun = {
    inputs: { properties: { raw: { type: "string" as const } } },
    values: { raw: "x;rm" },
  };
  const { failures, childRan } = await runNestedHandoff(
    childInputs,
    { target: { home: "${{ env.HOME }}", branch: "${{ inputs.raw }}" } },
    false,
    parentRun,
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(
    failures[0].error!,
    "target.branch must match the pattern ^[a-z]+$",
  );
  assertEquals(childRan, false);
  const listed = await runNestedHandoff(
    {
      properties: {
        names: {
          type: "array",
          items: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    },
    { names: ["${{ env.HOME }}", "${{ inputs.raw }}"] },
    false,
    parentRun,
  );
  assertEquals(listed.failures.length, 1);
  assertEquals(listed.childRan, false);
});

Deno.test("workflow step: a string joining data to a parent-authored expression fails a string constraint it cannot check", async () => {
  const parentRun = {
    inputs: { properties: { sub: { type: "string" as const } } },
    values: { sub: "../etc" },
  };
  const step = { path: "${{ env.HOME }}/${{ inputs.sub }}" };
  const guarded = await runNestedHandoff(
    { properties: { path: { type: "string", pattern: "^/home/" } } },
    step,
    false,
    parentRun,
  );
  assertEquals(guarded.failures.length, 1);
  assertStringIncludes(
    guarded.failures[0].error!,
    "path cannot be checked here: it joins supplied data with text that is resolved later",
  );
  assertEquals(guarded.childRan, false);
  const plain = await runNestedHandoff(
    { properties: { path: { type: "string" } } },
    step,
    false,
    parentRun,
  );
  assertEquals(plain.failures, []);
  assertEquals(plain.childRan, true);
});

Deno.test("workflow step: parent-authored items pass the child's uniqueItems, which cannot see their resolved values", async () => {
  const { failures, childRan } = await runNestedHandoff(
    {
      properties: {
        homes: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", pattern: "^/" },
        },
      },
    },
    { homes: ["${{ env.HOME }}", "${{ env.TMPDIR }}"] },
  );
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: a child default written as an expression is left for the child to resolve, not checked as text", async () => {
  const { failures, childRan } = await runNestedHandoff(
    {
      properties: {
        branch: {
          type: "string",
          pattern: "^[a-z]+$",
          default: "${{ env.BRANCH }}",
        },
      },
    },
    {},
  );
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: a JSON string for an array child input is not parsed for the check, since the child receives the string", async () => {
  const { failures, childRan } = await runNestedHandoff(
    {
      properties: {
        names: { type: "array", items: { type: "string" } },
      },
    },
    { names: '["a"]' },
  );
  assertEquals(failures.length, 1);
  assertStringIncludes(failures[0].error!, "names must be a array");
  assertEquals(childRan, false);
});

Deno.test("workflow step: an undeclared input key still reaches a child that is not strict", async () => {
  const { failures, childRan } = await runNestedHandoff(handoffChildInputs, {
    operation: "x",
    extra: "y",
    args: { unit: "some-unit" },
  });
  assertEquals(failures, []);
  assertEquals(childRan, true);
});

Deno.test("workflow step: a handoff refusal under allowFailure is marked allowed", async () => {
  const { failures, childRan } = await runNestedHandoff(
    handoffChildInputs,
    { operation: "x", "args:json": "{}" },
    true,
  );
  assertEquals(failures.length, 1);
  assertEquals(failures[0].allowedFailure, true);
  assertEquals(childRan, false);
});

Deno.test("WorkflowExecutionService: every run save is checkpointed after it is saved, a nested child run's included (swamp-club#3587)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const childWorkflow = Workflow.create({
      name: "child-workflow",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "child-step",
          task: StepTask.modelMethod("some-model", "run", {}),
        })],
      })],
    });
    await workflowRepo.save(childWorkflow);
    const parentWorkflow = Workflow.create({
      name: "parent-workflow",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "call-child",
          task: StepTask.workflow("child-workflow", {}),
        })],
      })],
    });
    await workflowRepo.save(parentWorkflow);

    const checkpoints: { runId: string; status: string; saved: boolean }[] = [];
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );
    service.runCheckpointer = {
      async checkpoint(run) {
        const stored = await runRepo.findById(
          createWorkflowId(run.workflowId),
          run.id,
        );
        checkpoints.push({
          runId: run.id,
          status: run.status,
          saved: stored?.status === run.status,
        });
      },
    };

    let parentRunId: string | undefined;
    for await (const event of service.run(parentWorkflow.name)) {
      if (event.kind === "started" && parentRunId === undefined) {
        parentRunId = event.runId;
      }
    }

    assert(parentRunId !== undefined);
    const childRunIds = new Set(
      checkpoints.map((c) => c.runId).filter((id) => id !== parentRunId),
    );
    assertEquals(childRunIds.size, 1, "the child run is checkpointed");
    assert(checkpoints.every((c) => c.saved), "each save lands first");
    const last = (runId: string) =>
      checkpoints.filter((c) => c.runId === runId).at(-1)?.status;
    assertEquals(last(parentRunId), "succeeded");
    assertEquals(last([...childRunIds][0]), "succeeded");
  });
});

Deno.test("workflow step carries parent-authored runtime expressions into the child's provenance", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const childWorkflow = Workflow.create({
      name: "child-workflow",
      inputs: { properties: { home: { type: "string" } } },
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.modelMethod("some-model", "run", {
                home: "${{ inputs.home }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    // The parent author writes a runtime expression as a child input. It
    // survives the parent's evaluation unresolved and must be admitted in
    // the child, while data content shaped like an expression must not be.
    const parentWorkflow = Workflow.create({
      name: "parent-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child-workflow", {
                home: "${{ env.HOME }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const failures: string[] = [];
    for await (const event of service.run(parentWorkflow.name)) {
      if (event.kind === "step_failed") failures.push(event.error);
    }
    assertEquals(failures, []);

    const childAuthored = executor.authoredByStep.get("child-step");
    const childRun = (await runRepo.findAllByWorkflowId(childWorkflow.id))[0];
    assertEquals(childRun.deferredExpressions[0].expression, "${{ env.HOME }}");
    assertEquals(childAuthored?.has(String(childRun.inputs.home)), true);
    assertEquals(childAuthored?.has("${{ inputs.home }}"), true);
    assertEquals(childAuthored?.has("${{ vault.get('injected') }}"), false);
  });
});

Deno.test("resuming a child run directly keeps the parent-authored expression provenance", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    // The child gates on approval so the parent's run leaves it suspended
    // with `${{ env.HOME }}` still unresolved in its captured inputs.
    const childWorkflow = Workflow.create({
      name: "child-workflow",
      inputs: { properties: { home: { type: "string" } } },
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "child-step",
              task: StepTask.modelMethod("some-model", "run", {
                home: "${{ inputs.home }}",
              }),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child-workflow", {
                home: "${{ env.HOME }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (const _ of service.run(parentWorkflow.name)) { /* drain */ }

    const childRuns = await runRepo.findAllByWorkflowId(childWorkflow.id);
    assertEquals(childRuns.length, 1);
    const suspended = childRuns[0];
    assertEquals(suspended.status, "suspended");
    assertEquals(
      suspended.deferredExpressions[0].expression,
      "${{ env.HOME }}",
    );
    assertEquals(
      suspended.inheritedExpressions.includes(String(suspended.inputs.home)),
      true,
    );
    // Only what the parent passed in is persisted; the child's own source
    // is re-collected on resume.
    assertEquals(
      suspended.inheritedExpressions.includes("${{ inputs.home }}"),
      false,
    );
    const parentRun = (await runRepo.findAllByWorkflowId(parentWorkflow.id))[0];
    assertEquals(parentRun.inheritedExpressions, []);

    const waiting = suspended.findWaitingApprovalStep()!;
    suspended.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(childWorkflow.id, suspended);

    for await (
      const _ of service.resume(childWorkflow.name, suspended.id)
    ) { /* drain */ }

    const childAuthored = executor.authoredByStep.get("child-step");
    const childRun = (await runRepo.findAllByWorkflowId(childWorkflow.id))[0];
    assertEquals(childRun.deferredExpressions[0].expression, "${{ env.HOME }}");
    assertEquals(childAuthored?.has(String(childRun.inputs.home)), true);
    assertEquals(childAuthored?.has("${{ inputs.home }}"), true);
  });
});

Deno.test("workflow step applies child defaults when parent passes no inputs", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const childWorkflow = Workflow.create({
      name: "child-workflow",
      inputs: {
        properties: {
          verbose: { type: "boolean", default: false },
        },
        required: [],
      },
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.modelMethod("some-model", "run", {
                verbose: "${{ inputs.verbose }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child-workflow"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: { kind: string; error?: string }[] = [];
    for await (const event of service.run(parentWorkflow.name)) {
      if (event.kind === "step_failed") {
        events.push({ kind: event.kind, error: event.error });
      }
    }

    const failures = events.filter((e) => e.kind === "step_failed");
    assertEquals(
      failures.length,
      0,
      `Child step should not fail when parent passes no inputs — defaults should apply. Failures: ${
        JSON.stringify(failures)
      }`,
    );
    assertEquals(executor.executedSteps.includes("job1/child-step"), true);
  });
});

Deno.test("evaluateWorkflow skips task.inputs with step-output dependencies", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ModelMethodMockExecutor();

    executor.stepOutputs.set("create-vpc", {
      model: "vpc-model",
      resources: {
        "vpc": {
          id: "vpc-123",
          name: "vpc",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: { vpc_id: "vpc-abc123" },
          tags: { type: "resource" },
        },
      },
    });

    executor.stepOutputs.set("create-subnet", {
      model: "subnet-model",
    });

    const workflow = Workflow.create({
      name: "resource-in-task-inputs",
      jobs: [
        Job.create({
          name: "infra",
          steps: [
            Step.create({
              name: "create-vpc",
              task: StepTask.model("vpc-model", "create"),
            }),
            Step.create({
              name: "create-subnet",
              task: StepTask.model("subnet-model", "create", {
                vpc_id: "${{ model.vpc-model.resource.vpc.attributes.vpc_id }}",
              }),
              dependsOn: [
                {
                  step: "create-vpc",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    // This should NOT crash during evaluateWorkflow - the resource expression
    // in task.inputs should be skipped and evaluated at step execution time
    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, [
      "infra/create-vpc",
      "infra/create-subnet",
    ]);
  });
});

Deno.test("step executor receives correct workflow context", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class ContextCapturingExecutor implements StepExecutor {
      capturedContexts: StepExecutionContext[] = [];
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "parent-workflow",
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
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    await service.execute(workflow.name);

    assertEquals(executor.capturedContexts.length, 1);
    assertEquals(executor.capturedContexts[0].workflowName, "parent-workflow");
    assertEquals(executor.capturedContexts[0].jobName, "job1");
    assertEquals(executor.capturedContexts[0].stepName, "step1");
  });
});

Deno.test("task.inputs matching definition input keys are forwarded to step executor", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class InputCapturingExecutor implements StepExecutor {
      capturedSteps: Array<{ step: Step; ctx: StepExecutionContext }> = [];
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedSteps.push({ step, ctx });
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new InputCapturingExecutor();

    const workflow = Workflow.create({
      name: "input-forwarding-test",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "run-deploy",
              task: StepTask.model("my-model", "deploy", {
                region: "us-east-1",
                instance_type: "t3.micro",
                count: 3,
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.capturedSteps.length, 1);

    const captured = executor.capturedSteps[0];
    const taskData = captured.step.task.data;
    assertEquals(taskData.type, "model_method");
    if (taskData.type === "model_method") {
      assertEquals(taskData.inputs, {
        region: "us-east-1",
        instance_type: "t3.micro",
        count: 3,
      });
    }

    // Verify the inputs are also available in the expression context
    // (WorkflowExecutionService merges workflow-level inputs; step-level
    // inputs are merged by DefaultStepExecutor at execution time)
    const exprCtx = captured.ctx.expressionContext;
    assertEquals(exprCtx !== undefined, true);
  });
});

Deno.test("workflow expressions are evaluated before step execution (Bug A)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class TaskCapturingExecutor implements StepExecutor {
      capturedSteps: Array<{ step: Step; ctx: StepExecutionContext }> = [];
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedSteps.push({ step, ctx });
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new TaskCapturingExecutor();

    const workflow = Workflow.create({
      name: "expression-eval-test",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "run-model",
              task: StepTask.model(
                "${{ inputs.deviceModel }}",
                "create",
              ),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { deviceModel: "my-device" },
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.capturedSteps.length, 1);

    const captured = executor.capturedSteps[0];
    const taskData = captured.step.task.data;
    assertEquals(taskData.type, "model_method");
    if (taskData.type === "model_method") {
      assertEquals(taskData.modelIdOrName, "my-device");
      assertNotEquals(taskData.modelIdOrName, "${{ inputs.deviceModel }}");
    }
  });
});

Deno.test("lastEvaluated mode carries task.inputs and expressionContext (Bug B)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class ContextCapturingExecutor implements StepExecutor {
      capturedSteps: Array<{ step: Step; ctx: StepExecutionContext }> = [];
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedSteps.push({ step, ctx });
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "last-evaluated-inputs-test",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "run-model",
              task: StepTask.model("my-model", "create", {
                region: "us-west-2",
                instance_type: "t3.large",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const { YamlEvaluatedWorkflowRepository } = await import(
      "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts"
    );
    const evalWorkflowRepo = new YamlEvaluatedWorkflowRepository(tempDir);
    await evalWorkflowRepo.save(workflow, undefined, undefined, undefined, [], {
      inputs: {},
    });

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      lastEvaluated: true,
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.capturedSteps.length, 1);

    const captured = executor.capturedSteps[0];

    assertEquals(captured.ctx.expressionContext !== undefined, true);
    assertEquals(
      typeof captured.ctx.expressionContext?.model,
      "object",
    );
    assertEquals(
      typeof captured.ctx.expressionContext?.env,
      "object",
    );

    const taskData = captured.step.task.data;
    assertEquals(taskData.type, "model_method");
    if (taskData.type === "model_method") {
      assertEquals(taskData.inputs, {
        region: "us-west-2",
        instance_type: "t3.large",
      });
    }
  });
});

Deno.test("step with allowFailure true fails but job still succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("optional-step");

    const workflow = Workflow.create({
      name: "allow-failure-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-step",
              task: StepTask.model("test-model", "run"),
              allowFailure: true,
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("job1")?.status, "succeeded");
    const stepRun = run.getJob("job1")?.getStep("optional-step");
    assertEquals(stepRun?.status, "failed");
    assertEquals(stepRun?.allowedFailure, true);
  });
});

Deno.test("step with allowFailure true fails but workflow still succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("optional-step");

    const workflow = Workflow.create({
      name: "allow-failure-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-step",
              task: StepTask.model("test-model", "run"),
              allowFailure: true,
            }),
            Step.create({
              name: "normal-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(
      run.getJob("job1")?.getStep("optional-step")?.status,
      "failed",
    );
    assertEquals(
      run.getJob("job1")?.getStep("optional-step")?.allowedFailure,
      true,
    );
    assertEquals(
      run.getJob("job1")?.getStep("normal-step")?.status,
      "succeeded",
    );
  });
});

Deno.test("downstream step with dependsOn succeeded skips when allowFailure step fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("optional-step");

    const workflow = Workflow.create({
      name: "allow-failure-skip-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-step",
              task: StepTask.model("test-model", "run"),
              allowFailure: true,
            }),
            Step.create({
              name: "depends-on-success",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                {
                  step: "optional-step",
                  condition: TriggerCondition.succeeded(),
                },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(
      run.getJob("job1")?.getStep("optional-step")?.status,
      "failed",
    );
    assertEquals(
      run.getJob("job1")?.getStep("depends-on-success")?.status,
      "skipped",
    );
  });
});

Deno.test("downstream step with dependsOn completed runs when allowFailure step fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("optional-step");

    const workflow = Workflow.create({
      name: "allow-failure-completed-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-step",
              task: StepTask.model("test-model", "run"),
              allowFailure: true,
            }),
            Step.create({
              name: "depends-on-completed",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                {
                  step: "optional-step",
                  condition: TriggerCondition.completed(),
                },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(
      run.getJob("job1")?.getStep("optional-step")?.status,
      "failed",
    );
    assertEquals(
      run.getJob("job1")?.getStep("depends-on-completed")?.status,
      "succeeded",
    );
  });
});

Deno.test("mix of allowFailure and regular failing steps causes job failure", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("optional-step");
    executor.shouldFail.add("required-step");

    const workflow = Workflow.create({
      name: "mixed-failure-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-step",
              task: StepTask.model("test-model", "run"),
              allowFailure: true,
            }),
            Step.create({
              name: "required-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "failed");
    assertEquals(run.getJob("job1")?.status, "failed");
    assertEquals(
      run.getJob("job1")?.getStep("optional-step")?.allowedFailure,
      true,
    );
    assertEquals(
      run.getJob("job1")?.getStep("required-step")?.status,
      "failed",
    );
    assertEquals(
      run.getJob("job1")?.getStep("required-step")?.allowedFailure,
      false,
    );
  });
});

Deno.test("workflow-task step with allowFailure true: child fails, step marked allowedFailure, job succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("child-step");

    const childWorkflow = Workflow.create({
      name: "child-that-fails",
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-allow-failure",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "optional-workflow-step",
              task: StepTask.workflow("child-that-fails"),
              allowFailure: true,
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(parentWorkflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("job1")?.status, "succeeded");
    const stepRun = run.getJob("job1")?.getStep("optional-workflow-step");
    assertEquals(stepRun?.status, "failed");
    assertEquals(stepRun?.allowedFailure, true);
  });
});

Deno.test("workflow-task step with allowFailure true: downstream completed dep runs after child fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("child-step");

    const childWorkflow = Workflow.create({
      name: "child-that-fails",
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-completed-dep",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "first",
              task: StepTask.workflow("child-that-fails"),
              allowFailure: true,
            }),
            Step.create({
              name: "second",
              task: StepTask.model("test-model", "run"),
              dependsOn: [{
                step: "first",
                condition: TriggerCondition.completed(),
              }],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(parentWorkflow.name);

    assertEquals(run.status, "succeeded");
    const firstStep = run.getJob("job1")?.getStep("first");
    assertEquals(firstStep?.status, "failed");
    assertEquals(firstStep?.allowedFailure, true);
    const secondStep = run.getJob("job1")?.getStep("second");
    assertEquals(secondStep?.status, "succeeded");
  });
});

Deno.test("workflow-task step without allowFailure: child fails, job fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("child-step");

    const childWorkflow = Workflow.create({
      name: "child-that-fails",
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "child-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(childWorkflow);

    const parentWorkflow = Workflow.create({
      name: "parent-no-allow-failure",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "workflow-step",
              task: StepTask.workflow("child-that-fails"),
            }),
            Step.create({
              name: "second",
              task: StepTask.model("test-model", "run"),
              dependsOn: [{
                step: "workflow-step",
                condition: TriggerCondition.completed(),
              }],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parentWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(parentWorkflow.name);

    assertEquals(run.status, "failed");
    assertEquals(run.getJob("job1")?.status, "failed");
    const stepRun = run.getJob("job1")?.getStep("workflow-step");
    assertEquals(stepRun?.status, "failed");
    assertEquals(stepRun?.allowedFailure, false);
    assertEquals(run.getJob("job1")?.getStep("second")?.status, "succeeded");
  });
});

Deno.test("check skip options and swampSha are threaded to step context", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class ContextCapturingExecutor implements StepExecutor {
      capturedContexts: StepExecutionContext[] = [];
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "skip-options-test",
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
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (
      const _event of service.run(workflow.name, {
        skipCheckNames: ["policy-check"],
        skipCheckLabels: ["live"],
        skipAllChecks: false,
        swampSha: "abc123",
      })
    ) {
      // Drain events
    }

    assertEquals(executor.capturedContexts.length, 1);
    const ctx = executor.capturedContexts[0];
    assertEquals(ctx.skipCheckNames, ["policy-check"]);
    assertEquals(ctx.skipCheckLabels, ["live"]);
    assertEquals(ctx.skipAllChecks, false);
    assertEquals(ctx.swampSha, "abc123");
  });
});

Deno.test("run() executes workflow-scope required reports when reportFilterOptions is not supplied", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const reportName = "@test640/wf-required";
    if (!reportRegistry.get(reportName)) {
      reportRegistry.register(reportName, {
        description: "issue 640 regression report",
        scope: "workflow",
        execute: () =>
          Promise.resolve({ markdown: "# 640", json: { ok: true } }),
      });
    }

    const workflow = Workflow.create({
      name: "issue-640-require-test",
      reports: { require: [reportName] },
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
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const completedReports: string[] = [];
    for await (const event of service.run(workflow.name, {})) {
      if (event.kind === "report_completed") {
        completedReports.push(event.reportName);
      }
    }

    assertEquals(completedReports.includes(reportName), true);
  });
});

Deno.test("run() defaults reportFilterOptions in step context when not supplied", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class ContextCapturingExecutor implements StepExecutor {
      capturedContexts: StepExecutionContext[] = [];
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "issue-640-default-filter-test",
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
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (const _event of service.run(workflow.name, {})) {
      // Drain events
    }

    assertEquals(executor.capturedContexts.length, 1);
    assertEquals(executor.capturedContexts[0].reportFilterOptions, {});
  });
});

Deno.test("expandForEachSteps: multi-expression step name produces unique names for items sharing a field", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "multi-expr-foreach",
      jobs: [
        Job.create({
          name: "process",
          steps: [
            Step.create({
              name: "${{ self.ep.show }}-${{ self.ep.title }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "ep",
                in: "${{ inputs.episodes }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: {
        episodes: [
          { show: "Trek", title: "Pilot" },
          { show: "Trek", title: "Finale" },
          { show: "Wars", title: "Pilot" },
        ],
      },
    });

    assertEquals(run.status, "succeeded");

    const stepNames = executor.executedSteps.map((s) => s.split("/")[1]);
    assertEquals(stepNames.length, 3);
    assertEquals(stepNames.includes("Trek-Pilot"), true);
    assertEquals(stepNames.includes("Trek-Finale"), true);
    assertEquals(stepNames.includes("Wars-Pilot"), true);

    assertEquals(new Set(stepNames).size, stepNames.length);
  });
});

async function forEachRunOrder(
  stepName: string,
  items: unknown[],
): Promise<string[]> {
  let order: string[] = [];
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "foreach-list-order",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: stepName,
              task: StepTask.model("test-model", "run"),
              forEach: { item: "op", in: "${{ inputs.ops }}" },
              concurrency: 1,
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const run = await service.execute(workflow.name, {
      inputs: { ops: items },
    });
    assertEquals(run.status, "succeeded");
    order = executor.executedSteps.map((s) => s.split("/")[1]);
  });
  return order;
}

Deno.test("execute: forEach iterations run in list order past ten items", async () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: i }));
  assertEquals(
    await forEachRunOrder("operate", items),
    items.map((_, i) => `operate-${i}`),
  );
});

Deno.test("execute: named forEach iterations run in list order, not name order", async () => {
  assertEquals(
    await forEachRunOrder("deploy-${{ self.op }}", ["prod", "dev", "staging"]),
    ["deploy-prod", "deploy-dev", "deploy-staging"],
  );
});

function approvalGateWorkflow(
  name: string,
  expanded: boolean,
  timeout?: number,
): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: expanded ? "approve-${{ self.env }}" : "approve-prod",
            task: StepTask.manualApproval("Deploy?", timeout),
            ...(expanded
              ? { forEach: { item: "env", in: "${{ inputs.envs }}" } }
              : {}),
          }),
        ],
      }),
    ],
  });
}

type SuspendedEvent = Extract<WorkflowExecutionEvent, { kind: "suspended" }>;

async function suspendedEventOf(
  events: AsyncIterable<WorkflowExecutionEvent>,
): Promise<SuspendedEvent | undefined> {
  let suspended: SuspendedEvent | undefined;
  for await (const event of events) {
    if (event.kind === "suspended") suspended = event;
  }
  return suspended;
}

Deno.test("suspend: a forEach-expanded approval gate suspends with its prompt", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = approvalGateWorkflow("foreach-gate", true);
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await suspendedEventOf(
      service.run(workflow.name, { inputs: { envs: ["prod"] } }),
    );

    assertEquals(suspended?.jobId, "main");
    assertEquals(suspended?.stepId, "approve-prod");
    assertEquals(suspended?.prompt, "Deploy?");
    assertEquals(suspended?.nested, undefined);
  });
});

Deno.test("resume: a forEach-expanded approval gate reached after resume suspends with its prompt", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "foreach-gate-resume",
      jobs: [
        Job.create({
          name: "first",
          steps: [
            Step.create({
              name: "confirm",
              task: StepTask.manualApproval("Start?"),
            }),
          ],
        }),
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "approve-${{ self.env }}",
              task: StepTask.manualApproval("Deploy?"),
              forEach: { item: "env", in: "${{ inputs.envs }}" },
            }),
          ],
          dependsOn: [
            { job: "first", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const first = await suspendedEventOf(
      service.run(workflow.name, { inputs: { envs: ["prod"] } }),
    );
    assertEquals(first?.stepId, "confirm");

    const toApprove = await runRepo.findById(workflow.id, first!.run.id);
    toApprove!.getJob("first")!.getStep("confirm")!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    const second = await suspendedEventOf(
      service.resume(workflow.name, first!.run.id),
    );

    assertEquals(second?.jobId, "main");
    assertEquals(second?.stepId, "approve-prod");
    assertEquals(second?.prompt, "Deploy?");
  });
});

Deno.test("suspend: an approval gate without forEach suspends with its prompt", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = approvalGateWorkflow("plain-gate", false);
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await suspendedEventOf(service.run(workflow.name));

    assertEquals(suspended?.stepId, "approve-prod");
    assertEquals(suspended?.prompt, "Deploy?");
  });
});

for (const expanded of [true, false]) {
  const kind = expanded ? "a forEach-expanded approval gate" : "a plain gate";
  Deno.test(`suspend: ${kind} records its timeout on the step run and suspends with it`, async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const workflow = approvalGateWorkflow("timed-gate", expanded, 3600);
      await workflowRepo.save(workflow);

      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new MockStepExecutor(),
        undefined,
        new CatalogStore(join(tempDir, "_catalog.db")),
      );

      const suspended = await suspendedEventOf(
        service.run(workflow.name, { inputs: { envs: ["prod"] } }),
      );

      assertEquals(suspended?.stepId, "approve-prod");
      assertEquals(suspended?.timeout, 3600);
      const saved = await runRepo.findById(workflow.id, suspended!.run.id);
      assertEquals(
        saved!.getJob("main")!.getStep("approve-prod")!.approvalTimeout,
        3600,
      );
    });
  });
}

Deno.test("suspend: a forEach-expanded approval gate without a timeout suspends with none", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = approvalGateWorkflow("untimed-gate", true);
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await suspendedEventOf(
      service.run(workflow.name, { inputs: { envs: ["prod"] } }),
    );

    assertEquals(suspended?.stepId, "approve-prod");
    assertEquals(suspended?.timeout, undefined);
  });
});

Deno.test("resume: a forEach-expanded approval gate reached after resume suspends with its timeout", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "foreach-timed-gate-resume",
      jobs: [
        Job.create({
          name: "first",
          steps: [
            Step.create({
              name: "confirm",
              task: StepTask.manualApproval("Start?"),
            }),
          ],
        }),
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "approve-${{ self.env }}",
              task: StepTask.manualApproval("Deploy?", 3600),
              forEach: { item: "env", in: "${{ inputs.envs }}" },
            }),
          ],
          dependsOn: [
            { job: "first", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const first = await suspendedEventOf(
      service.run(workflow.name, { inputs: { envs: ["prod"] } }),
    );
    assertEquals(first?.stepId, "confirm");
    assertEquals(first?.timeout, undefined);

    const toApprove = await runRepo.findById(workflow.id, first!.run.id);
    toApprove!.getJob("first")!.getStep("confirm")!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    const second = await suspendedEventOf(
      service.resume(workflow.name, first!.run.id),
    );

    assertEquals(second?.stepId, "approve-prod");
    assertEquals(second?.timeout, 3600);
  });
});

Deno.test("expandForEachSteps: single-expression step name resolves correctly", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "single-expr-foreach",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "deploy-${{ self.env }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "env",
                in: "${{ inputs.environments }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: {
        environments: ["dev", "staging", "prod"],
      },
    });

    assertEquals(run.status, "succeeded");

    const stepNames = executor.executedSteps.map((s) => s.split("/")[1]);
    assertEquals(stepNames.length, 3);
    assertEquals(stepNames.includes("deploy-dev"), true);
    assertEquals(stepNames.includes("deploy-staging"), true);
    assertEquals(stepNames.includes("deploy-prod"), true);
  });
});

Deno.test("expandForEachSteps: step name without expressions appends item value", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "no-expr-foreach",
      jobs: [
        Job.create({
          name: "process",
          steps: [
            Step.create({
              name: "step",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "val",
                in: "${{ inputs.items }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: {
        items: ["alpha", "beta"],
      },
    });

    assertEquals(run.status, "succeeded");

    const stepNames = executor.executedSteps.map((s) => s.split("/")[1]);
    assertEquals(stepNames.length, 2);
    assertEquals(stepNames.includes("step-alpha"), true);
    assertEquals(stepNames.includes("step-beta"), true);
  });
});

Deno.test("expandForEachSteps: object iteration with multi-expression step name", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "obj-foreach",
      jobs: [
        Job.create({
          name: "configure",
          steps: [
            Step.create({
              name: "${{ self.svc.key }}-${{ self.svc.value }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "svc",
                in: "${{ inputs.services }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: {
        services: { web: 8080, api: 3000, db: 5432 },
      },
    });

    assertEquals(run.status, "succeeded");

    const stepNames = executor.executedSteps.map((s) => s.split("/")[1]);
    assertEquals(stepNames.length, 3);
    assertEquals(stepNames.includes("web-8080"), true);
    assertEquals(stepNames.includes("api-3000"), true);
    assertEquals(stepNames.includes("db-5432"), true);

    assertEquals(new Set(stepNames).size, stepNames.length);
  });
});

Deno.test("expandForEachSteps: appends index when array item expression evaluation fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "foreach-eval-fail-array",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "process-${{ self.item.missingField }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "item",
                in: "${{ inputs.items }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { items: [{ a: 1 }, { a: 2 }] },
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 2);
    assertEquals(
      executor.executedSteps.includes(
        "job1/process-${{ self.item.missingField }}-0",
      ),
      true,
    );
    assertEquals(
      executor.executedSteps.includes(
        "job1/process-${{ self.item.missingField }}-1",
      ),
      true,
    );
  });
});

Deno.test("expandForEachSteps: appends key when object item expression evaluation fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "foreach-eval-fail-object",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "process-${{ self.entry.missingField }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "entry",
                in: "${{ inputs.items }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { items: { alpha: "one", beta: "two" } },
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 2);
    assertEquals(
      executor.executedSteps.includes(
        "job1/process-${{ self.entry.missingField }}-alpha",
      ),
      true,
    );
    assertEquals(
      executor.executedSteps.includes(
        "job1/process-${{ self.entry.missingField }}-beta",
      ),
      true,
    );
  });
});

Deno.test("expandForEachSteps: does not append index when expression evaluates successfully", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "foreach-eval-success",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "process-${{ self.item.name }}",
              task: StepTask.model("test-model", "run"),
              forEach: {
                item: "item",
                in: "${{ inputs.items }}",
              },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { items: [{ name: "foo" }, { name: "bar" }] },
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.length, 2);
    assertEquals(
      executor.executedSteps.includes("job1/process-foo"),
      true,
    );
    assertEquals(
      executor.executedSteps.includes("job1/process-bar"),
      true,
    );
  });
});

Deno.test("DefaultStepExecutor wires dataQueryService into MethodContext", async () => {
  const { z } = await import("zod");
  const { ModelType } = await import("../models/model_type.ts");
  const { modelRegistry } = await import("../models/model.ts");
  const { Definition } = await import("../definitions/definition.ts");
  const { YamlDefinitionRepository } = await import(
    "../../infrastructure/persistence/yaml_definition_repository.ts"
  );
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});

  await withTempDir(async (tempDir) => {
    const typeName = `@test-issue35/capture-${crypto.randomUUID().slice(0, 8)}`;
    const modelType = ModelType.create(typeName);
    let capturedDataQueryService: unknown;
    let capturedQueryData: unknown;

    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      resources: {},
      methods: {
        run: {
          description: "captures context for regression assertions",
          arguments: z.object({}),
          execute: (_args, context) => {
            capturedDataQueryService = context.dataQueryService;
            capturedQueryData = context.queryData;
            return Promise.resolve({});
          },
        },
      },
    });

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const definitionRepo = new YamlDefinitionRepository(tempDir);
      const instance = Definition.create({
        name: "capture-instance",
        type: modelType.normalized,
      });
      await definitionRepo.save(modelType, instance);

      const step = Step.create({
        name: "capture-step",
        task: StepTask.model("capture-instance", "run"),
      });
      const ctx: StepExecutionContext = {
        sensitiveValues: new RunSensitiveValues(),
        workflowId: createWorkflowId("00000000-0000-0000-0000-000000000000"),
        workflowRunId: "00000000-0000-0000-0000-000000000000",
        workflowName: "regression",
        jobName: "job1",
        stepName: "capture-step",
        repoDir: tempDir,
        signal: new AbortController().signal,
        step,
        catalogStore,
        authoredExpressions: new Set(),
      };

      const executor = new DefaultStepExecutor();
      await executor.execute(step, ctx);

      assertNotEquals(capturedDataQueryService, undefined);
      assertNotEquals(capturedQueryData, undefined);
      assertEquals(typeof capturedQueryData, "function");
    } finally {
      catalogStore.close();
    }
  });
});

async function runDefinitionStep(
  definitionProps: Parameters<typeof Definition.create>[0],
  methodName: string,
  stepInputs: Record<string, unknown> | undefined,
  inputs: Record<string, unknown>,
): Promise<Record<string, unknown>[]> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});

  const received: Record<string, unknown>[] = [];
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `@test-2397/capture-${crypto.randomUUID().slice(0, 8)}`,
    );
    const method = {
      description: "records its arguments",
      arguments: z.object({ value: z.string() }),
      execute: (args: { value: string }) => {
        received.push(args);
        return Promise.resolve({});
      },
    };
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({
        cidr: z.string().optional(),
        target: z.string().optional(),
        value: z.string().optional(),
      }),
      resources: {},
      methods: { execute: method, delete: method },
    });

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const definition = Definition.create({
        ...definitionProps,
        type: modelType.normalized,
      });
      await new YamlDefinitionRepository(tempDir).save(modelType, definition);

      const step = Step.create({
        name: "step",
        task: StepTask.model(definition.name, methodName, stepInputs),
      });
      await new DefaultStepExecutor().execute(step, {
        sensitiveValues: new RunSensitiveValues(),
        workflowId: createWorkflowId(crypto.randomUUID()),
        workflowRunId: crypto.randomUUID(),
        workflowName: "wf",
        jobName: "job",
        stepName: "step",
        repoDir: tempDir,
        signal: new AbortController().signal,
        step,
        catalogStore,
        authoredExpressions: new Set(),
        expressionContext: { model: {}, env: {}, inputs },
      });
    } finally {
      catalogStore.close();
    }
  });
  return received;
}

Deno.test({
  name:
    "DefaultStepExecutor: fails the step with the CEL error when the method's own argument failed to evaluate (swamp-club#2397)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "consumer",
          inputs: { properties: { cfg: { type: "object" } } },
          methods: {
            execute: { arguments: { value: "${{ inputs.cfg.nope }}" } },
          },
        },
        "execute",
        undefined,
        { cfg: {} },
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "Expression in methods.execute.arguments.value could not be evaluated",
    );
    assertStringIncludes((error as Error).message, "No such key: nope");
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a step input replacing the failed argument lets the method run",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "consumer",
        inputs: { properties: { cfg: { type: "object" } } },
        methods: {
          execute: { arguments: { value: "${{ inputs.cfg.nope }}" } },
        },
      },
      "execute",
      { value: "overridden" },
      { cfg: {} },
    );
    assertEquals(received, [{ value: "overridden" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a delete step still runs when create-time inputs are absent (#653)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "subnet",
        globalArguments: { cidr: "${{ inputs.cidrBlock }}" },
        methods: {
          execute: { arguments: { value: "${{ inputs.cidrBlock }}" } },
          delete: { arguments: { value: "${{ inputs.instanceName }}" } },
        },
      },
      "delete",
      undefined,
      { instanceName: "public-a" },
    );
    assertEquals(received, [{ value: "public-a" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: the step's runtime pass leaves another method's vault and env expressions as authored, so they neither fail the step nor are read",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const unset = `SWAMP_UNSET_${crypto.randomUUID().replaceAll("-", "")}`;
    const received = await runDefinitionStep(
      {
        name: "two-methods",
        methods: {
          execute: { arguments: { value: "ok" } },
          delete: { arguments: { value: `\${{ env.${unset} }}` } },
        },
      },
      "execute",
      undefined,
      {},
    );
    assertEquals(received, [{ value: "ok" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: self.globalArguments in a method argument sees the evaluated global argument (swamp-club#2455)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "web",
        globalArguments: { target: "${{ 'web-' + inputs.host }}" },
        methods: {
          execute: {
            arguments: { value: "${{ self.globalArguments.target }}" },
          },
        },
      },
      "execute",
      undefined,
      { host: "a" },
    );
    assertEquals(received, [{ value: "web-a" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: another service's template syntax reaches the method unchanged (swamp-club#2424)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "dd-monitor",
        globalArguments: { target: "bitbison crashed on {{host.name}}" },
        methods: {
          execute: {
            arguments: {
              value: "{{#is_alert}}crashed on {{host.name}}{{/is_alert}}",
            },
          },
        },
      },
      "execute",
      undefined,
      {},
    );
    assertEquals(received, [{
      value: "{{#is_alert}}crashed on {{host.name}}{{/is_alert}}",
    }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a dropped $ on a swamp expression still fails the step",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "dd-monitor",
          methods: { execute: { arguments: { value: "{{self.name}}" } } },
        },
        "execute",
        undefined,
        {},
      )
    );
    assertStringIncludes(
      (error as Error).message,
      'Behavior validation failed for "dd-monitor"',
    );
    assertStringIncludes((error as Error).message, "{{self.name}}");
    assertStringIncludes(
      (error as Error).message,
      "  Expression paths:\n    - {{self.name}}\n" +
        '      Expression uses {{...}} instead of ${{...}} at "methods.execute.arguments.value"\n' +
        '      Add "$" prefix: ${{...}}.\n' +
        "    If this is another service's template syntax",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: another method's static problems do not fail the step, as they do not fail behavior run (swamp-club#3726)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const otherMethodArguments: Record<string, unknown>[] = [
      { value: "${{ dyn(vault).get('default', 'token') }}" },
      { value: "${{ model.nonexistent.resource.x }}" },
      { value: "{{self.name}}" },
      { value: 42 },
    ];
    for (const deleteArguments of otherMethodArguments) {
      const received = await runDefinitionStep(
        {
          name: "two-methods",
          methods: {
            execute: { arguments: { value: "ok" } },
            delete: { arguments: deleteArguments },
          },
        },
        "execute",
        undefined,
        {},
      );
      assertEquals(received, [{ value: "ok" }], String(deleteArguments.value));
    }
  },
});

const guardedDefinition = {
  name: "guarded",
  inputs: {
    properties: {
      branch: { type: "string" as const, pattern: "^[a-z]+$" },
      count: { type: "integer" as const, maximum: 5 },
    },
  },
  methods: { execute: { arguments: { value: "${{ inputs.branch }}" } } },
};

Deno.test({
  name:
    "DefaultStepExecutor: a step input that breaks the behavior's input pattern fails the step before the method runs",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(guardedDefinition, "execute", {
        branch: "UPPER;id",
      }, {})
    );
    assertStringIncludes(
      (error as Error).message,
      'Inputs for behavior "guarded" do not match its input schema: ' +
        "branch must match the pattern ^[a-z]+$",
    );
    assertEquals((error as Error).message.includes("UPPER;id"), false);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a workflow input the behavior reads as inputs.* is checked against the behavior's schema",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(guardedDefinition, "execute", undefined, {
        branch: "a;b",
      })
    );
    assertStringIncludes(
      (error as Error).message,
      "branch must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: step inputs are coerced before the behavior's bounds are checked",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const counted = {
      name: "counted",
      inputs: {
        properties: { count: { type: "integer" as const, maximum: 5 } },
      },
      methods: {
        execute: { arguments: { value: "${{ string(inputs.count) }}" } },
      },
    };
    const received = await runDefinitionStep(counted, "execute", {
      count: "3",
    }, {});
    assertEquals(received, [{ value: "3" }]);
    const error = await assertRejects(() =>
      runDefinitionStep(counted, "execute", { count: "99" }, {})
    );
    assertStringIncludes((error as Error).message, "count must be at most 5");
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: an input read only by the definition's tags is checked, since the evaluator resolves tags for the run",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "tagged",
          tags: { branch: "${{ inputs.branch }}" },
          inputs: {
            properties: { branch: { type: "string", pattern: "^[a-z]+$" } },
          },
          methods: { execute: { arguments: { value: "fixed" } } },
        },
        "execute",
        undefined,
        { branch: "../etc" },
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "branch must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a dynamic inputs read checks every declared input the step supplies",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "dynamic",
          inputs: {
            properties: {
              key: { type: "string" },
              branch: { type: "string", pattern: "^[a-z]+$" },
            },
          },
          methods: {
            execute: {
              arguments: { value: "${{ string(inputs[inputs.key]) }}" },
            },
          },
        },
        "execute",
        undefined,
        { key: "branch", branch: "../etc" },
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "branch must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: data beside an authored expression in one object input is still checked",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "configured",
          inputs: {
            properties: {
              config: {
                type: "object",
                properties: {
                  home: { type: "string" },
                  name: { type: "string", pattern: "^[a-z]+$" },
                },
              },
            },
          },
          methods: {
            execute: { arguments: { value: "${{ inputs.config.name }}" } },
          },
        },
        "execute",
        { config: { home: "${{ env.HOME }}", name: "${{ inputs.raw }}" } },
        { raw: "x;rm" },
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "config.name must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a number from a workflow input meets the behavior's string input as its text",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const definition = (pattern: string) => ({
      name: "replicated",
      inputs: {
        properties: { replicas: { type: "string" as const, pattern } },
      },
      methods: {
        execute: { arguments: { value: "${{ string(inputs.replicas) }}" } },
      },
    });
    const received = await runDefinitionStep(
      definition("^[0-9]+$"),
      "execute",
      undefined,
      { replicas: 3 },
    );
    assertEquals(received, [{ value: "3" }]);
    const error = await assertRejects(() =>
      runDefinitionStep(definition("^[a-z]+$"), "execute", undefined, {
        replicas: 3,
      })
    );
    assertStringIncludes(
      (error as Error).message,
      "replicas must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a numeric string that is not exactly its number fails the behavior's integer input, since the string is what is delivered",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const counted = {
      name: "counted",
      inputs: {
        properties: {
          count: { type: "integer" as const, minimum: 1, maximum: 5 },
        },
      },
      methods: {
        execute: { arguments: { value: "${{ string(inputs.count) }}" } },
      },
    };
    const messages: Record<string, string> = {
      "3.9": "count must be an integer",
      "1e0": "count must be an integer",
      " 4": "count must be an integer",
      "0x5": "count must be an integer",
    };
    for (const [count, message] of Object.entries(messages)) {
      const error = await assertRejects(() =>
        runDefinitionStep(counted, "execute", { count }, {})
      );
      assertStringIncludes((error as Error).message, message, count);
    }
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: text shaped like a secret sentinel is checked, not skipped as a secret",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(guardedDefinition, "execute", {
        branch: `__SWAMP_VSEC_${"0".repeat(32)}_1__`,
      }, {})
    );
    assertStringIncludes(
      (error as Error).message,
      "branch must match the pattern ^[a-z]+$",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: an authoring problem in an input the step does not read does not fail the step",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "echo",
        inputs: {
          properties: {
            region: { type: "string", enum: ["us", "eu"], default: "asia" },
            phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" },
          },
        },
        methods: { execute: { arguments: { value: "ok" } } },
      },
      "execute",
      undefined,
      {},
    );
    assertEquals(received, [{ value: "ok" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a method argument supplied as a global argument passes validation beside an authored arguments block",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDefinitionStep(
      {
        name: "g-run",
        globalArguments: { value: "from-global" },
        methods: { execute: { arguments: {} } },
      },
      "execute",
      undefined,
      {},
    );
    assertEquals(received, [{ value: "from-global" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: the step's own method holding a vault alias still fails validation",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDefinitionStep(
        {
          name: "two-methods",
          methods: {
            execute: {
              arguments: {
                value: "${{ dyn(vault).get('default', 'token') }}",
              },
            },
            delete: { arguments: { value: "ok" } },
          },
        },
        "execute",
        undefined,
        {},
      )
    );
    assertStringIncludes(
      (error as Error).message,
      'Behavior validation failed for "two-methods"',
    );
    assertStringIncludes(
      (error as Error).message,
      'at "methods.execute.arguments.value"',
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a step refuses a stored definition holding a literal sensitive global argument (swamp-club#3555)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    let executed = false;
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-3555/sensitive-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({
          token: z.string().meta({ sensitive: true }).optional(),
        }),
        resources: {},
        methods: {
          execute: {
            description: "runs",
            arguments: z.object({}),
            execute: () => {
              executed = true;
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const repo = new YamlDefinitionRepository(tempDir);
        const definition = Definition.create({
          name: "hand-edited",
          type: modelType.normalized,
        });
        await repo.save(modelType, definition);
        // Edited by hand after the save, so the save-time refusal never ran.
        const path = repo.getPath(modelType, definition.id);
        const yaml = await Deno.readTextFile(path);
        await Deno.writeTextFile(
          path,
          yaml.replace(
            /^globalArguments: \{\}$/m,
            "globalArguments:\n  token: GLOBAL-CANARY",
          ),
        );

        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "execute"),
        });
        const error = await assertRejects(() =>
          new DefaultStepExecutor().execute(step, {
            sensitiveValues: new RunSensitiveValues(),
            workflowId: createWorkflowId(crypto.randomUUID()),
            workflowRunId: crypto.randomUUID(),
            workflowName: "wf",
            jobName: "job",
            stepName: "step",
            repoDir: tempDir,
            signal: new AbortController().signal,
            step,
            catalogStore,
            authoredExpressions: new Set(),
            expressionContext: { model: {}, env: {}, inputs: {} },
          })
        );
        assertStringIncludes(
          (error as Error).message,
          'Behavior validation failed for "hand-edited"',
        );
        assertStringIncludes((error as Error).message, "'token'");
        assertEquals((error as Error).message.includes("GLOBAL-CANARY"), false);
      } finally {
        catalogStore.close();
      }
    });
    assertEquals(executed, false);
  },
});

Deno.test({
  name: "expandForEachSteps: awaits async data helpers like data.findBySpec",
  // CatalogStore opens WAL files internally; these are still held by the
  // time the test returns so resource sanitization is disabled.
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();

      const workflow = Workflow.create({
        name: "async-foreach",
        jobs: [
          Job.create({
            name: "download",
            steps: [
              Step.create({
                name: "process-${{ self.ep.name }}",
                task: StepTask.model("test-model", "run"),
                forEach: {
                  item: "ep",
                  in: '${{ data.findBySpec("producer", "result") }}',
                },
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const service = new WorkflowExecutionService(
          workflowRepo,
          runRepo,
          tempDir,
          executor,
          undefined,
          catalogStore,
        );

        // data.findBySpec returns a Promise that expandForEachSteps awaits;
        // with no seeded data the forEach expands to zero steps and the job
        // completes
        await service.execute(workflow.name);
      } finally {
        catalogStore.close();
      }
    });
  },
});

class TrackingRunRepository implements WorkflowRunRepository {
  recordsAreForwarded = false;
  private readonly inner = new InMemoryWorkflowRunRepository();
  readonly saves: Array<{ runId: string; status: string }> = [];

  findStepStarts(): Promise<StepStart[]> {
    return Promise.resolve([]);
  }

  findById(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<WorkflowRun | null> {
    return this.inner.findById(workflowId, runId);
  }

  findAllByWorkflowId(workflowId: WorkflowId): Promise<WorkflowRun[]> {
    return this.inner.findAllByWorkflowId(workflowId);
  }

  findLatestByWorkflowId(
    workflowId: WorkflowId,
  ): Promise<WorkflowRun | null> {
    return this.inner.findLatestByWorkflowId(workflowId);
  }

  findAllGlobal(): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    return this.inner.findAllGlobal();
  }

  findAllGlobalSince(
    cutoff: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    return this.inner.findAllGlobalSince(cutoff);
  }

  findGlobalByStatus(
    status: string | string[],
    since?: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    return this.inner.findGlobalByStatus(status, since);
  }

  save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    this.saves.push({ runId: run.id, status: run.status });
    return this.inner.save(workflowId, run);
  }

  nextId(): WorkflowRunId {
    return this.inner.nextId();
  }

  getPath(workflowId: WorkflowId, runId: WorkflowRunId): string {
    return this.inner.getPath(workflowId, runId);
  }

  deleteAllByWorkflowId(workflowId: WorkflowId): Promise<number> {
    return this.inner.deleteAllByWorkflowId(workflowId);
  }

  deleteByIds(
    workflowId: WorkflowId,
    runIds: readonly string[],
  ): Promise<string[]> {
    return this.inner.deleteByIds(workflowId, runIds);
  }

  deleteOlderThan(
    cutoff: Date,
    options?: { dryRun?: boolean },
  ): Promise<{ deleted: number; bytesReclaimed: number }> {
    return this.inner.deleteOlderThan(cutoff, options);
  }
}

/**
 * holds the save of a step start until the iterations behind it have started:
 * each waits for its own start before its method, so none can finish first
 */
class BacklogRunRepository extends InMemoryWorkflowRunRepository {
  readonly landed: Map<string, string>[] = [];
  holdUntilStarted = 0;

  override async save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    const steps = () => run.jobs.flatMap((job) => job.steps);
    const expected = this.holdUntilStarted;
    if (expected > 0 && steps().some((step) => step.status === "running")) {
      this.holdUntilStarted = 0;
      await waitFor(
        () =>
          steps().filter((step) =>
            step.status === "running" || step.status === "succeeded"
          ).length >= expected,
        "every iteration to start behind the held save",
      );
    }
    this.landed.push(
      new Map(steps().map((step) => [step.stepName, step.status])),
    );
    return super.save(workflowId, run);
  }
}

const BACKLOG_ITEMS = 200;

function backlogWorkflow(): Workflow {
  return Workflow.create({
    name: "foreach-save-backlog",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "item-${{ self._index }}",
            task: StepTask.model("test-model", "run"),
            forEach: { item: "id", in: "${{ inputs.ids }}" },
          }),
        ],
      }),
    ],
  });
}

const backlogIds = Array.from({ length: BACKLOG_ITEMS }, (_, i) => `${i}`);

function assertEventsFollowTheirSave(
  event: WorkflowExecutionEvent,
  runRepo: BacklogRunRepository,
): void {
  if (event.kind !== "step_started" && event.kind !== "step_completed") return;
  const status = runRepo.landed.at(-1)?.get(event.stepId);
  const allowed = event.kind === "step_started"
    ? ["running", "succeeded"]
    : ["succeeded"];
  assert(
    status !== undefined && allowed.includes(status),
    `${event.kind} of ${event.stepId} read before a save holding it landed (saved as ${status})`,
  );
}

Deno.test("execute: a parallel forEach whose iterations all start behind one save makes a handful of saves, and each step event follows a save holding it (swamp-club#4470)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new BacklogRunRepository();
    const workflow = backlogWorkflow();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    runRepo.holdUntilStarted = BACKLOG_ITEMS;

    let stepEvents = 0;
    let completed: WorkflowRun | undefined;
    for await (
      const event of service.run(workflow.name, { inputs: { ids: backlogIds } })
    ) {
      assertEventsFollowTheirSave(event, runRepo);
      if (event.kind === "step_started" || event.kind === "step_completed") {
        stepEvents++;
      }
      if (event.kind === "completed") completed = event.run;
    }

    assertEquals(completed?.status, "succeeded");
    assertEquals(stepEvents, BACKLOG_ITEMS * 2);
    assert(
      runRepo.landed.length < 10,
      `expected a handful of saves for ${stepEvents} step events, got ${runRepo.landed.length}`,
    );
  });
});

Deno.test("resume: a failed parallel forEach whose retried iterations all start behind one save makes a handful of saves, and each step event follows a save holding it (swamp-club#4470)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new BacklogRunRepository();
    const executor = new CountingStepExecutor();
    const workflow = backlogWorkflow();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    for (let i = 0; i < BACKLOG_ITEMS; i++) executor.failing.add(`item-${i}`);
    const failed = await service.execute(workflow.name, {
      inputs: { ids: backlogIds },
    });
    assertEquals(failed.status, "failed");

    executor.failing.clear();
    runRepo.holdUntilStarted = BACKLOG_ITEMS;
    const savesBefore = runRepo.landed.length;
    let stepEvents = 0;
    let completed: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, failed.id)) {
      assertEventsFollowTheirSave(event, runRepo);
      if (event.kind === "step_started" || event.kind === "step_completed") {
        stepEvents++;
      }
      if (event.kind === "completed") completed = event.run;
    }

    assertEquals(completed?.status, "succeeded");
    assertEquals(stepEvents, BACKLOG_ITEMS * 2);
    const saves = runRepo.landed.length - savesBefore;
    assert(
      saves < 10,
      `expected a handful of saves for ${stepEvents} step events, got ${saves}`,
    );
  });
});

Deno.test("CONTRACT: success run emits events in exact order", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: string[] = [];
    for await (const event of service.run(workflow.name)) {
      events.push(event.kind);
    }

    assertEquals(events, [
      "started",
      "job_started",
      "step_started",
      "step_completed",
      "job_completed",
      "report_started",
      "report_completed",
      "completed",
    ]);
  });
});

Deno.test("CONTRACT: step failure emits events in exact order", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("step1");

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: string[] = [];
    let finalRun: WorkflowRun | undefined;
    for await (const event of service.run(workflow.name)) {
      events.push(event.kind);
      if (event.kind === "completed") finalRun = event.run;
    }

    assertEquals(events, [
      "started",
      "job_started",
      "step_started",
      "step_failed",
      "job_completed",
      "report_started",
      "report_completed",
      "completed",
    ]);
    // The workflow itself must reflect failure even though the lifecycle
    // emits "completed" rather than a separate "failed" terminal event.
    assertEquals(finalRun?.status, "failed");
  });
});

Deno.test("CONTRACT: run is persisted at start, after each level, and at completion", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new TrackingRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "two-level-pin",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "compile",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "test",
          steps: [
            Step.create({
              name: "unit",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "build", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    await service.execute(workflow.name);

    // 8 saves: run start, each step start and completion, each level end, and
    // run completion; saving at step start means a killed owner leaves it
    // running
    assertEquals(
      runRepo.saves.length,
      8,
      `expected 8 saves, got ${runRepo.saves.length}: ${
        JSON.stringify(runRepo.saves)
      }`,
    );
    assertEquals(runRepo.saves[0].status, "running");
    assertEquals(runRepo.saves[runRepo.saves.length - 1].status, "succeeded");
    const ids = new Set(runRepo.saves.map((s) => s.runId));
    assertEquals(ids.size, 1);
  });
});

Deno.test("CONTRACT: dataArtifacts attached to thrown error are preserved on the failed step run", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    // Custom executor that throws an error carrying dataArtifacts, mimicking
    // DefaultStepExecutor's behaviour when a model writes data then fails
    // (e.g. verdict=FAIL after data persistence).
    const partialArtifacts = [
      {
        dataId: crypto.randomUUID(),
        name: "partial-result",
        version: 1,
        tags: { source: "test" },
      },
    ];
    const failingExecutor: StepExecutor = {
      execute(_step: Step, _ctx: StepExecutionContext): Promise<unknown> {
        const err = new Error("step failed after writing partial data") as
          & Error
          & { dataArtifacts?: typeof partialArtifacts };
        err.dataArtifacts = partialArtifacts;
        return Promise.reject(err);
      },
    };

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      failingExecutor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    const stepRun = run.getJob("job1")?.getStep("step1");
    assertEquals(stepRun?.status, "failed");
    // The whole point: artifacts written before the throw must survive on
    // the StepRun so they appear in `swamp data get --workflow` later.
    assertEquals(stepRun?.dataArtifacts.length, 1);
    assertEquals(stepRun?.dataArtifacts[0].name, "partial-result");
    assertEquals(stepRun?.dataArtifacts[0].dataId, partialArtifacts[0].dataId);
  });
});

Deno.test({
  name:
    "DefaultStepExecutor resolves self.* expressions in modelIdOrName before model lookup",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { ModelType } = await import("../models/model_type.ts");
    const { modelRegistry } = await import("../models/model.ts");
    const { Definition } = await import("../definitions/definition.ts");
    const { YamlDefinitionRepository } = await import(
      "../../infrastructure/persistence/yaml_definition_repository.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    const { buildEnvContext } = await import(
      "../expressions/model_resolver.ts"
    );
    await initializeLogging({});

    await withTempDir(async (tempDir) => {
      const typeName = `@test-issue294/foreach-${
        crypto.randomUUID().slice(0, 8)
      }`;
      const modelType = ModelType.create(typeName);
      let methodExecuted = false;

      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({}),
        resources: {},
        methods: {
          run: {
            description: "confirms model was found and method executed",
            arguments: z.object({}),
            execute: () => {
              methodExecuted = true;
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definitionRepo = new YamlDefinitionRepository(tempDir);
        const instance = Definition.create({
          name: "test-us-east-1",
          type: modelType.normalized,
        });
        await definitionRepo.save(modelType, instance);

        const step = Step.create({
          name: "run-us-east-1",
          task: StepTask.model(
            "test-${{ self.region }}",
            "run",
          ),
        });
        const ctx: StepExecutionContext = {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(
            "00000000-0000-0000-0000-000000000000",
          ),
          workflowRunId: "00000000-0000-0000-0000-000000000000",
          workflowName: "foreach-test",
          jobName: "job1",
          stepName: "run-us-east-1",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          expressionContext: {
            model: {},
            env: buildEnvContext(),
            self: {
              id: "",
              name: "",
              version: 1,
              tags: {},
              globalArguments: {},
              region: "us-east-1",
            },
          },
          authoredExpressions: new Set(["${{ self.region }}"]),
          forEachVariable: { name: "region", value: "us-east-1" },
          catalogStore,
        };

        const executor = new DefaultStepExecutor();
        await executor.execute(step, ctx);

        assertEquals(methodExecuted, true);
      } finally {
        catalogStore.close();
      }
    });
  },
});

Deno.test("run.id expression in step inputs resolves to the workflow run UUID", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: StepExecutionContext[] = [];
    const capturingExecutor: StepExecutor = {
      execute(
        _step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "run-id-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "s",
              task: StepTask.model("test-model", "run", {
                scopedKey: "result-${{ run.id }}",
                wfName: "${{ run.workflowName }}",
              }),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      capturingExecutor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(capturedContexts.length, 1);

    const ctx = capturedContexts[0];
    assertNotEquals(ctx.expressionContext?.run, undefined);
    assertEquals(ctx.expressionContext?.run?.id, run.id);
    assertEquals(ctx.expressionContext?.run?.workflowName, "run-id-test");
    assertNotEquals(ctx.expressionContext?.run?.startedAt, undefined);
  });
});

Deno.test("resume: run.id expression in step inputs resolves after suspend+resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: StepExecutionContext[] = [];
    const capturingExecutor: StepExecutor = {
      execute(
        _step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "run-id-resume-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "s",
              task: StepTask.model("test-model", "run", {
                scopedKey: "result-${{ run.id }}",
                wfName: "${{ run.workflowName }}",
              }),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      capturingExecutor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    assertEquals(capturedContexts.length, 0);

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumedRun: WorkflowRun | undefined;
    for await (
      const event of service.resume(workflow.name, suspended.id)
    ) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "succeeded");
    assertEquals(capturedContexts.length, 1);

    const ctx = capturedContexts[0];
    assertNotEquals(ctx.expressionContext?.run, undefined);
    assertEquals(ctx.expressionContext?.run?.id, suspended.id);
    assertEquals(
      ctx.expressionContext?.run?.workflowName,
      "run-id-resume-test",
    );
    assertNotEquals(ctx.expressionContext?.run?.startedAt, undefined);
  });
});

Deno.test("resume: workflowRunId expression resolves after suspend+resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: StepExecutionContext[] = [];
    const capturingExecutor: StepExecutor = {
      execute(
        _step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "wfrunid-resume-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "s",
              task: StepTask.model("test-model", "run", {
                runRef: "${{ workflowRunId }}",
              }),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      capturingExecutor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumedRun: WorkflowRun | undefined;
    for await (
      const event of service.resume(workflow.name, suspended.id)
    ) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "succeeded");
    assertEquals(capturedContexts.length, 1);

    const ctx = capturedContexts[0];
    assertEquals(
      ctx.expressionContext?.workflowRunId,
      suspended.id,
    );
  });
});

Deno.test(
  "stepNameFromCompositeKey: preserves colons in the step name segment",
  () => {
    const cases: Array<[string, string]> = [
      ["job1:step1", "step1"],
      ["job1:docker:build", "docker:build"],
      ["job1:a:b:c", "a:b:c"],
      ["jobOnly", ""],
      ["", ""],
    ];
    for (const [key, expected] of cases) {
      assertEquals(stepNameFromCompositeKey(key), expected, `key=${key}`);
    }
  },
);

Deno.test("resume merges override inputs over the suspended run's inputs", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class ContextCapturingExecutor implements StepExecutor {
      captured: Array<{ step: Step; ctx: StepExecutionContext }> = [];
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.captured.push({ step, ctx });
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new ContextCapturingExecutor();

    const workflow = Workflow.create({
      name: "deploy-with-gate",
      jobs: [
        Job.create({
          name: "rollout",
          steps: [
            Step.create({
              name: "verify",
              task: StepTask.manualApproval("Verify SSH before harden"),
            }),
            Step.create({
              name: "harden",
              task: StepTask.model("harden-model", "run", {
                // the whole workflow is evaluated at run start, so a late input
                // is read in a form that tolerates its absence; the resume
                // supplies it and the merge applies
                region: "${{ inputs.region }}",
                authKey: "${{ inputs.?authKey.orValue('') }}",
              }),
              dependsOn: [
                { step: "verify", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name, {
      inputs: { region: "us-east", env: "prod" },
    });

    assertEquals(suspended.status, "suspended");
    assertEquals(suspended.inputs, { region: "us-east", env: "prod" });
    assertEquals(suspended.resumeInputs, []);
    assertEquals(executor.captured.length, 0);

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumedRun: WorkflowRun | undefined;
    for await (
      const event of service.resume(workflow.name, suspended.id, {
        inputs: { region: "us-east", authKey: "tskey-abc123" },
      })
    ) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "succeeded");

    assertEquals(executor.captured.length, 1);
    assertEquals(executor.captured[0].step.name, "harden");
    assertEquals(executor.captured[0].ctx.expressionContext?.inputs, {
      region: "us-east",
      env: "prod",
      authKey: "tskey-abc123",
    });

    const hardenTask = executor.captured[0].step.task.data;
    if (hardenTask.type === "model_method") {
      const inputs = hardenTask.inputs as Record<string, unknown> | undefined;
      assertEquals(inputs?.region, "us-east");
      assertEquals(inputs?.authKey, "tskey-abc123");
    }

    // Audit records only the resume-time KEY NAMES, never the secret values.
    const persisted = await runRepo.findById(workflow.id, suspended.id);
    assertEquals([...persisted!.resumeInputs].sort(), ["authKey", "region"]);
    assertEquals(
      JSON.stringify(persisted!.resumeInputs).includes("tskey-abc123"),
      false,
    );
  });
});

function gatedDestroyWorkflow(): Workflow {
  return Workflow.create({
    name: "gated-destroy",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.model("sh", "execute", {
              run: 'test "${{ inputs.target }}" != "protected"',
            }),
          }),
          Step.create({
            name: "approve",
            task: StepTask.manualApproval("Destroy ${{ inputs.target }}?"),
            dependsOn: [
              { step: "gate", condition: TriggerCondition.succeeded() },
            ],
          }),
          Step.create({
            name: "destroy",
            task: StepTask.model("sh", "execute", {
              run: "echo DESTROYED ${{ inputs.target }}",
              token: "${{ inputs.authKey }}",
            }),
            dependsOn: [
              { step: "approve", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
      }),
    ],
  });
}

class TaskInputsRecorder implements StepExecutor {
  ran: Array<{ step: string; inputs: Record<string, unknown> | undefined }> =
    [];
  execute(step: Step): Promise<unknown> {
    const task = step.task.data;
    this.ran.push({
      step: step.name,
      inputs: task.type === "model_method"
        ? task.inputs as Record<string, unknown> | undefined
        : undefined,
    });
    return Promise.resolve({ executed: true });
  }
}

async function saveShellDefinition(
  tempDir: string,
  name: string,
  methods: Record<string, { arguments: Record<string, unknown> }> = {},
): Promise<void> {
  const type = ModelType.create("command/shell");
  await new YamlDefinitionRepository(tempDir).save(
    type,
    Definition.create({ name, type: type.normalized, methods }),
  );
}

async function approveWaitingGate(
  runRepo: InMemoryWorkflowRunRepository,
  workflow: Workflow,
  runId: WorkflowRun["id"],
  approved: boolean,
): Promise<void> {
  const run = await runRepo.findById(workflow.id, runId);
  const waiting = run!.findWaitingApprovalStep()!;
  const gate = run!.getJob(waiting.jobName)!.getStep(waiting.stepName)!;
  gate.recordApprovalDecision({
    approved,
    decidedBy: "user:test",
    decidedAt: new Date().toISOString(),
  });
  if (approved) {
    gate.succeed();
  } else {
    gate.fail("Approval rejected");
    completeAndSettle(run!, workflow);
  }
  await runRepo.save(workflow.id, run!);
}

async function resumeToEnd(
  service: WorkflowExecutionService,
  workflow: Workflow,
  runId: string,
  options: { inputs?: Record<string, unknown>; fromStep?: string } = {},
): Promise<WorkflowRun | undefined> {
  let last: WorkflowRun | undefined;
  for await (const event of service.resume(workflow.name, runId, options)) {
    if (event.kind === "completed" || event.kind === "suspended") {
      last = event.run;
    }
  }
  return last;
}

Deno.test("resume: --input cannot change an input the gate and approval already read (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    const workflow = gatedDestroyWorkflow();
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name, {
      inputs: { target: "scratch3", authKey: "PENDING" },
    });
    assertEquals(suspended.status, "suspended");
    await approveWaitingGate(runRepo, workflow, suspended.id, true);
    const before = JSON.stringify(
      (await runRepo.findById(workflow.id, suspended.id))!.toData(),
    );

    const error = await assertRejects(
      () =>
        resumeToEnd(service, workflow, suspended.id, {
          inputs: { target: "protected" },
        }),
      UserError,
    );
    assertEquals(error.code, "resume_input_immutable");
    assertStringIncludes(
      error.message,
      'input "target" already has a value, and a value a run has cannot change',
    );
    assertEquals(error.message.includes("protected"), false);
    assertEquals(executor.ran.map((r) => r.step), ["gate"]);
    assertEquals(
      JSON.stringify(
        (await runRepo.findById(workflow.id, suspended.id))!.toData(),
      ),
      before,
    );

    const finished = await resumeToEnd(service, workflow, suspended.id);
    assertEquals(finished?.status, "succeeded");
    assertEquals(executor.ran.at(-1), {
      step: "destroy",
      inputs: { run: "echo DESTROYED scratch3", token: "PENDING" },
    });
  });
});

Deno.test("resume: --from the rejected approval cannot change an input the gate read (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    const workflow = gatedDestroyWorkflow();
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name, {
      inputs: { target: "scratch", authKey: "PENDING" },
    });
    await approveWaitingGate(runRepo, workflow, suspended.id, false);

    const error = await assertRejects(
      () =>
        resumeToEnd(service, workflow, suspended.id, {
          inputs: { target: "protected" },
          fromStep: "approve",
        }),
      UserError,
    );
    assertEquals(error.code, "resume_input_immutable");
    assertStringIncludes(error.message, "a new run with all its inputs");
    assertEquals(error.message.includes("--from"), false);
    assertEquals(executor.ran.map((r) => r.step), ["gate"]);

    // A retry from the gate makes no difference: the value the run has
    // cannot change from any step. Another value needs a new run.
    const fromGate = await assertRejects(
      () =>
        resumeToEnd(service, workflow, suspended.id, {
          inputs: { target: "other" },
          fromStep: "gate",
        }),
      UserError,
    );
    assertEquals(fromGate.code, "resume_input_immutable");
    assertEquals(executor.ran.map((r) => r.step), ["gate"]);

    const regated = await resumeToEnd(service, workflow, suspended.id, {
      inputs: { target: "scratch" },
      fromStep: "gate",
    });
    assertEquals(regated?.status, "suspended");
    assertEquals(executor.ran.map((r) => r.step), ["gate", "gate"]);
    assertEquals(executor.ran[1].inputs?.run, 'test "scratch" != "protected"');
  });
});

Deno.test("resume: an accepted --input is recorded as the run's inputs (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    // authKey is a late input: absent at start, read after the gate in a
    // form that tolerates its absence, supplied at resume.
    const workflow = Workflow.create({
      name: "late-key",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "approve",
              task: StepTask.manualApproval("Destroy ${{ inputs.target }}?"),
            }),
            Step.create({
              name: "destroy",
              task: StepTask.model("sh", "execute", {
                run: "echo DESTROYED ${{ inputs.target }}",
                token: "${{ inputs.?authKey.orValue('') }}",
              }),
              dependsOn: [
                { step: "approve", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name, {
      inputs: { target: "scratch" },
    });
    await approveWaitingGate(runRepo, workflow, suspended.id, true);

    const finished = await resumeToEnd(service, workflow, suspended.id, {
      inputs: { authKey: "minted-key-name", target: "scratch" },
    });
    assertEquals(finished?.status, "succeeded");
    assertEquals(executor.ran.at(-1)?.inputs?.token, "minted-key-name");
    const effective = { target: "scratch", authKey: "minted-key-name" };
    assertEquals(finished?.inputs, effective);
    const persisted = await runRepo.findById(workflow.id, suspended.id);
    assertEquals(persisted!.inputs, effective);
    assertEquals([...persisted!.resumeInputs].sort(), ["authKey", "target"]);
  });
});

Deno.test("resume: a late input checked and approved after it arrives is pinned by the second gate (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    // late inputs: first resume supplies target, a step checks it, a second
    // gate shows it, the second resume cannot change it; every read tolerates
    // absence because the whole workflow is evaluated at start
    const workflow = Workflow.create({
      name: "late-target",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "supply",
              task: StepTask.manualApproval("Supply the target at resume"),
            }),
            Step.create({
              name: "check",
              task: StepTask.model("sh", "execute", {
                run:
                  'test "${{ inputs.?target.orValue(\'\') }}" != "protected"',
              }),
              dependsOn: [
                { step: "supply", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "approve",
              task: StepTask.manualApproval(
                "Destroy ${{ inputs.?target.orValue('?') }}?",
              ),
              dependsOn: [
                { step: "check", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "destroy",
              task: StepTask.model("sh", "execute", {
                run: "echo DESTROYED ${{ inputs.?target.orValue('') }}",
              }),
              dependsOn: [
                { step: "approve", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const started = await service.execute(workflow.name, { inputs: {} });
    assertEquals(started.status, "suspended");
    assertEquals(executor.ran, []);
    await approveWaitingGate(runRepo, workflow, started.id, true);

    const checked = await resumeToEnd(service, workflow, started.id, {
      inputs: { target: "scratch" },
    });
    assertEquals(checked?.status, "suspended");
    assertEquals(checked?.inputs, { target: "scratch" });
    assertEquals(executor.ran, [
      { step: "check", inputs: { run: 'test "scratch" != "protected"' } },
    ]);
    await approveWaitingGate(runRepo, workflow, started.id, true);

    const error = await assertRejects(
      () =>
        resumeToEnd(service, workflow, started.id, {
          inputs: { target: "protected" },
        }),
      UserError,
    );
    assertEquals(error.code, "resume_input_immutable");
    assertEquals(executor.ran.map((r) => r.step), ["check"]);

    const finished = await resumeToEnd(service, workflow, started.id);
    assertEquals(finished?.status, "succeeded");
    assertEquals(executor.ran.at(-1), {
      step: "destroy",
      inputs: { run: "echo DESTROYED scratch" },
    });
  });
});

Deno.test("resume: a key the run did not have is added even when a finished step tested for it (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    // known limit: the check saw force absent and the resume still adds it;
    // what a check read is not inferred, so a check that must bind a late input
    // runs after it arrives
    const workflow = Workflow.create({
      name: "absent-key",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "check",
              task: StepTask.model("sh", "execute", {
                run: "echo ${{ has(inputs.force) }}",
              }),
            }),
            Step.create({
              name: "approve",
              task: StepTask.manualApproval("Proceed?"),
              dependsOn: [
                { step: "check", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "act",
              task: StepTask.model("sh", "execute", {
                run: "echo ${{ inputs.?force.orValue(false) }}",
              }),
              dependsOn: [
                { step: "approve", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name, { inputs: {} });
    assertEquals(suspended.status, "suspended");
    assertEquals(executor.ran, [{
      step: "check",
      inputs: { run: "echo false" },
    }]);
    await approveWaitingGate(runRepo, workflow, suspended.id, true);

    const finished = await resumeToEnd(service, workflow, suspended.id, {
      inputs: { force: true },
    });
    assertEquals(finished?.status, "succeeded");
    assertEquals(finished?.inputs, { force: true });
    assertEquals(executor.ran.at(-1), {
      step: "act",
      inputs: { run: "echo true" },
    });
  });
});

async function saveEvaluatedGatedDestroy(
  tempDir: string,
  workflow: Workflow,
  recorded: boolean,
): Promise<void> {
  const evaluated = Workflow.fromData(
    JSON.parse(
      JSON.stringify(workflow.toData()).replaceAll(
        "${{ inputs.target }}",
        "scratch",
      ),
    ),
  );
  await new YamlEvaluatedWorkflowRepository(tempDir).save(
    evaluated,
    undefined,
    new Set(extractExpressions(workflow.toData()).map((e) => e.raw)),
    undefined,
    [],
    recorded
      ? { inputs: { target: "scratch", authKey: "PENDING" } }
      : undefined,
  );
}

Deno.test("resume: a --last-evaluated run resumes with the inputs its cache was evaluated with (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    const workflow = gatedDestroyWorkflow();
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    await saveEvaluatedGatedDestroy(tempDir, workflow, true);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const approvedLastEvaluatedRun = async () => {
      const run = await service.execute(workflow.name, { lastEvaluated: true });
      assertEquals(run.status, "suspended");
      assertEquals(run.inputs, { target: "scratch", authKey: "PENDING" });
      await approveWaitingGate(runRepo, workflow, run.id, true);
      return run;
    };

    const plain = await approvedLastEvaluatedRun();
    assertEquals(
      (await resumeToEnd(service, workflow, plain.id))?.status,
      "succeeded",
    );
    assertEquals(executor.ran.at(-1)?.inputs?.run, "echo DESTROYED scratch");

    const same = await approvedLastEvaluatedRun();
    assertEquals(
      (await resumeToEnd(service, workflow, same.id, {
        inputs: { target: "scratch" },
      }))?.status,
      "succeeded",
    );

    const other = await approvedLastEvaluatedRun();
    const error = await assertRejects(
      () =>
        resumeToEnd(service, workflow, other.id, {
          inputs: { target: "protected" },
        }),
      UserError,
    );
    assertEquals(error.code, "resume_input_immutable");
  });
});

Deno.test("run: --last-evaluated from a cache written before its inputs were recorded is refused before any run exists (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    const workflow = gatedDestroyWorkflow();
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    await saveEvaluatedGatedDestroy(tempDir, workflow, false);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    // What the cached steps were resolved with is not known, so the run
    // would record inputs its steps never saw. With or without --input.
    for (const inputs of [undefined, { target: "scratch" }]) {
      const error = await assertRejects(
        () => service.execute(workflow.name, { lastEvaluated: true, inputs }),
        UserError,
      );
      assertStringIncludes(
        error.message,
        "before the inputs it was evaluated with were recorded",
      );
      assertStringIncludes(
        error.message,
        "Run the workflow once without --last-evaluated",
      );
    }
    assertEquals(executor.ran, []);
    assertEquals(await runRepo.findAllByWorkflowId(workflow.id), []);
  });
});

Deno.test("resume: a step still to run sees one value through inputs and run.inputs (swamp-club#3583)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const seen: Array<{ step: string; inputs: unknown; runInputs: unknown }> =
      [];
    const executor: StepExecutor = {
      execute(step, ctx) {
        seen.push({
          step: step.name,
          inputs: ctx.expressionContext?.inputs?.target,
          runInputs: (ctx.expressionContext?.run as
            | { inputs?: Record<string, unknown> }
            | undefined)?.inputs?.target,
        });
        return Promise.resolve({ executed: true });
      },
    };
    // the check reads run.inputs, the destroy reads inputs; were run.inputs the
    // stored set during resume, the check would see no target while the destroy
    // acted on the supplied one
    const workflow = Workflow.create({
      name: "run-inputs-check",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "start",
              task: StepTask.manualApproval("Proceed?"),
            }),
            Step.create({
              name: "check",
              task: StepTask.model("sh", "execute", {
                run: "check ${{ run.inputs.?target.orValue('none') }}",
              }),
              dependsOn: [
                { step: "start", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "destroy",
              task: StepTask.model("sh", "execute", {
                run: "echo DESTROYED ${{ inputs.?target.orValue('none') }}",
              }),
              dependsOn: [
                { step: "check", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await saveShellDefinition(tempDir, "sh");
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name, { inputs: {} });
    await approveWaitingGate(runRepo, workflow, suspended.id, true);

    const finished = await resumeToEnd(service, workflow, suspended.id, {
      inputs: { target: "protected" },
    });
    assertEquals(finished?.status, "succeeded");
    assertEquals(seen, [
      { step: "check", inputs: "protected", runInputs: "protected" },
      { step: "destroy", inputs: "protected", runInputs: "protected" },
    ]);
  });
});

Deno.test("run: --last-evaluated refuses an --input its cache was not evaluated with (swamp-club#3583)", async () => {
  for (const recorded of [true, false]) {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const workflow = gatedDestroyWorkflow();
      await workflowRepo.save(workflow);
      await saveShellDefinition(tempDir, "sh");
      await saveEvaluatedGatedDestroy(tempDir, workflow, recorded);
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new TaskInputsRecorder(),
        undefined,
        new CatalogStore(join(tempDir, "_catalog.db")),
      );

      // the cached gate checks scratch; recording protected would hand a resume
      // a value no step saw, so it is refused before any run exists, naming the
      // key and never the value
      const error = await assertRejects(
        () =>
          service.execute(workflow.name, {
            lastEvaluated: true,
            inputs: { target: "protected" },
          }),
        UserError,
      );
      assertStringIncludes(
        error.message,
        recorded
          ? 'was evaluated with other values for --input "target"'
          : "before the inputs it was evaluated with were recorded",
      );
      assertEquals(error.message.includes("protected"), false);
      assertEquals(await runRepo.findAllByWorkflowId(workflow.id), []);

      if (recorded) {
        for (const inputs of [{ target: "scratch" }, undefined]) {
          const run = await service.execute(workflow.name, {
            lastEvaluated: true,
            inputs,
          });
          assertEquals(run.status, "suspended");
          assertEquals(run.inputs, { target: "scratch", authKey: "PENDING" });
          assertEquals(run.replayedEvaluatedCache, true);
          const stored = await runRepo.findById(workflow.id, run.id);
          assertEquals(stored?.replayedEvaluatedCache, true);
        }
      }
    });
  }
});

// the log sink is released even when a consumer abandons the generator early;
// asserting a before/after delta of activeCount tolerates handles from other
// tests sharing the singleton
Deno.test("run() releases the log file sink when the consumer abandons the stream early", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const baseline = runFileSink.activeCount;
    let sinkOpenAtStarted = false;
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "started") {
        // register() runs before the "started" event, so the log sink is open.
        sinkOpenAtStarted = runFileSink.activeCount === baseline + 1;
        break;
      }
    }

    assertEquals(sinkOpenAtStarted, true);
    // The finally must have unregistered the handle despite the early break.
    assertEquals(runFileSink.activeCount, baseline);
  });
});

// resume() has the same log-sink lifecycle as run(): its try/finally must open
// before the started yield so a consumer that disconnects right after started
// still releases the sink
Deno.test("resume() releases the log file sink when the consumer abandons the stream early", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class NoopExecutor implements StepExecutor {
      execute(_step: Step, _ctx: StepExecutionContext): Promise<unknown> {
        return Promise.resolve({ executed: true });
      }
    }

    const workflow = Workflow.create({
      name: "gated-workflow",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve before continuing"),
            }),
            Step.create({
              name: "after",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new NoopExecutor(),
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    const baseline = runFileSink.activeCount;
    let sinkOpenAtStarted = false;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "started") {
        sinkOpenAtStarted = runFileSink.activeCount === baseline + 1;
        break;
      }
    }

    assertEquals(sinkOpenAtStarted, true);
    assertEquals(runFileSink.activeCount, baseline);
  });
});

Deno.test("manual_approval suspension does not mark job span as ERROR", async () => {
  const {
    BasicTracerProvider,
    SimpleSpanProcessor,
  } = await import("@opentelemetry/sdk-trace-base");
  const { ExportResultCode } = await import("@opentelemetry/core");
  const otelApi = await import("@opentelemetry/api");

  // OTel's InMemorySpanExporter defers its callback via setTimeout(0) and never
  // clears it, leaking a timer per span that fails Deno's sanitizer; this
  // exporter resolves the callback inline
  class SyncInMemorySpanExporter implements SpanExporter {
    readonly finishedSpans: ReadableSpan[] = [];
    export(
      spans: ReadableSpan[],
      resultCallback: (result: ExportResult) => void,
    ): void {
      this.finishedSpans.push(...spans);
      resultCallback({ code: ExportResultCode.SUCCESS });
    }
    shutdown(): Promise<void> {
      return Promise.resolve();
    }
    forceFlush(): Promise<void> {
      return Promise.resolve();
    }
  }

  const exporter = new SyncInMemorySpanExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  provider.register();

  try {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();

      const workflow = Workflow.create({
        name: "approval-span-test",
        jobs: [
          Job.create({
            name: "gated-job",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("Approve deployment"),
              }),
              Step.create({
                name: "deploy",
                task: StepTask.model("deploy-model", "run"),
                dependsOn: [
                  { step: "gate", condition: TriggerCondition.succeeded() },
                ],
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const run = await service.execute(workflow.name);
      assertEquals(run.status, "suspended");

      const jobSpans = exporter.finishedSpans.filter((s) =>
        s.name === "swamp.workflow.job"
      );
      assertEquals(jobSpans.length, 1);
      assertNotEquals(
        jobSpans[0].status.code,
        otelApi.SpanStatusCode.ERROR,
        "Job span should not be ERROR when workflow suspends at manual_approval",
      );
    });
  } finally {
    await provider.shutdown();
    otelApi.trace.disable();
  }
});

function spanIdOf(span: ReadableSpan): string {
  return span.spanContext().spanId;
}

class MethodSpanStepExecutor implements StepExecutor {
  private readonly gate = Promise.withResolvers<void>();
  constructor(private readonly gated = false) {}

  release(): void {
    this.gate.resolve();
  }

  async execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    const span = getTracer().startSpan("test.method", {
      attributes: { "job.name": ctx.jobName, "step.name": ctx.stepName },
    });
    try {
      if (this.gated) await this.gate.promise;
      return { executed: true, step: step.name };
    } finally {
      span.end();
    }
  }
}

async function newTracedService(
  tempDir: string,
  workflows: Workflow[],
  executor: StepExecutor,
  runRepo = new InMemoryWorkflowRunRepository(),
) {
  const workflowRepo = new InMemoryWorkflowRepository();
  for (const workflow of workflows) await workflowRepo.save(workflow);
  const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    catalogStore,
  );
  return { service, runRepo };
}

function assertStepsAndMethodsNest(
  recorder: SpanRecorder,
  jobSpan: ReadableSpan,
  jobName: string,
  stepNames: string[],
): void {
  for (const stepName of stepNames) {
    const stepSpan = recorder.find(
      "swamp.workflow.step",
      "step.name",
      stepName,
    );
    assertEquals(stepSpan.attributes["job.name"], jobName);
    assertEquals(stepSpan.parentSpanId, spanIdOf(jobSpan), stepName);
    const method = recorder.find("test.method", "step.name", stepName);
    assertEquals(method.parentSpanId, spanIdOf(stepSpan), stepName);
  }
}

Deno.test("run(): job, step and method spans nest under the run span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "nested-spans",
        jobs: [
          Job.create({
            name: "build",
            steps: [modelStep("compile"), modelStep("lint")],
          }),
          Job.create({
            name: "deploy",
            dependsOn: [{
              job: "build",
              condition: TriggerCondition.succeeded(),
            }],
            steps: [modelStep("push")],
          }),
        ],
      });
      const { service } = await newTracedService(
        tempDir,
        [workflow],
        new MethodSpanStepExecutor(),
      );

      const run = await service.execute(workflow.name);
      assertEquals(run.status, "succeeded");

      const [runSpan] = recorder.named("swamp.workflow.run");
      assertEquals(recorder.named("swamp.workflow.run").length, 1);
      const build = recorder.find("swamp.workflow.job", "job.name", "build");
      const deploy = recorder.find("swamp.workflow.job", "job.name", "deploy");
      assertEquals(build.parentSpanId, spanIdOf(runSpan));
      assertEquals(deploy.parentSpanId, spanIdOf(runSpan));
      assertStepsAndMethodsNest(recorder, build, "build", ["compile", "lint"]);
      assertStepsAndMethodsNest(recorder, deploy, "deploy", ["push"]);
      const [evaluate] = recorder.named("swamp.workflow.evaluate");
      assertEquals(evaluate.parentSpanId, spanIdOf(runSpan));
      assertEquals(evaluate.attributes["workflow.expression_occurrences"], 0);
      assertEquals(evaluate.attributes["workflow.expressions_distinct"], 0);
      assertEquals(evaluate.attributes["workflow.cel_evaluations"], 0);
      assertEquals(evaluate.attributes["workflow.model_keys"], 0);
      assertEquals(evaluate.attributes["workflow.cel_duration_ms"], 0);
      assertEquals(evaluate.attributes["workflow.provenance_duration_ms"], 0);

      const traceIds = new Set(
        recorder.ended.map((s) => s.spanContext().traceId),
      );
      assertEquals(traceIds.size, 1);
      assert(recorder.allEnded(), "every started span was ended");
    });
  });
});

Deno.test("run(): evaluation span distinguishes occurrences, attempts and distinct expressions", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "evaluation-counts",
        description: "${{ inputs.value }}",
        inputs: {
          type: "object",
          properties: { value: { type: "string", default: "ok" } },
        },
        jobs: [Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "first",
              description: "${{ inputs.value }}",
              task: StepTask.model("m", "run"),
            }),
            Step.create({
              name: "second",
              description: "${{ inputs.value }}",
              task: StepTask.model("m", "run"),
            }),
          ],
        })],
      });
      const { service } = await newTracedService(
        tempDir,
        [workflow],
        new MethodSpanStepExecutor(),
      );
      assertEquals(
        (await service.execute(workflow.name, { inputs: { value: "ok" } }))
          .status,
        "succeeded",
      );
      const [span] = recorder.named("swamp.workflow.evaluate");
      assertEquals(span.attributes["workflow.expression_occurrences"], 3);
      assertEquals(span.attributes["workflow.expressions_distinct"], 1);
      assertEquals(span.attributes["workflow.cel_evaluations"], 3);
      assertEquals(span.attributes["workflow.expressions_evaluated"], 1);
      assertEquals(span.attributes["workflow.model_keys"], 0);
      assertEquals(
        typeof span.attributes["workflow.cel_duration_ms"],
        "number",
      );
      assertEquals(
        typeof span.attributes["workflow.provenance_duration_ms"],
        "number",
      );
      assertEquals(recorder.allEnded(), true);
    });
  });
});

Deno.test("run(): a fatal evaluation error still closes its error span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "evaluation-error",
        description: "${{ nonexistent.value }}",
        jobs: [Job.create({ name: "main", steps: [modelStep("first")] })],
      });
      const { service } = await newTracedService(
        tempDir,
        [workflow],
        new MethodSpanStepExecutor(),
      );
      await assertRejects(() => service.execute(workflow.name));
      const [span] = recorder.named("swamp.workflow.evaluate");
      assertEquals(span.status.code, SpanStatusCode.ERROR);
      assertEquals(recorder.allEnded(), true);
    });
  });
});

Deno.test("run(): each forEach iteration's method span nests under its own step span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "each-spans",
        jobs: [
          Job.create({
            name: "main",
            steps: [modelStep("build", { forEach: EACH_TARGET })],
          }),
        ],
      });
      const { service } = await newTracedService(
        tempDir,
        [workflow],
        new MethodSpanStepExecutor(),
      );

      const run = await service.execute(workflow.name, {
        inputs: { targets: ["a", "b"] },
      });
      assertEquals(run.status, "succeeded");

      const main = recorder.find("swamp.workflow.job", "job.name", "main");
      assertStepsAndMethodsNest(recorder, main, "main", ["build-a", "build-b"]);
      assert(recorder.allEnded(), "every started span was ended");
    });
  });
});

Deno.test("run(): a nested workflow's run span nests under the calling step span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const child = Workflow.create({
        name: "child-spans",
        jobs: [
          Job.create({ name: "child-job", steps: [modelStep("child-step")] }),
        ],
      });
      const parent = Workflow.create({
        name: "parent-spans",
        jobs: [
          Job.create({
            name: "parent-job",
            steps: [
              Step.create({
                name: "call-child",
                task: StepTask.workflow("child-spans"),
              }),
            ],
          }),
        ],
      });
      const { service } = await newTracedService(
        tempDir,
        [child, parent],
        new MethodSpanStepExecutor(),
      );

      const run = await service.execute(parent.name);
      assertEquals(run.status, "succeeded");

      const callChild = recorder.find(
        "swamp.workflow.step",
        "step.name",
        "call-child",
      );
      const childRun = recorder.find(
        "swamp.workflow.run",
        "workflow.name",
        "child-spans",
      );
      assertEquals(childRun.parentSpanId, spanIdOf(callChild));
      const childJob = recorder.find(
        "swamp.workflow.job",
        "job.name",
        "child-job",
      );
      assertEquals(childJob.parentSpanId, spanIdOf(childRun));
      assertStepsAndMethodsNest(recorder, childJob, "child-job", [
        "child-step",
      ]);
      const traceIds = new Set(
        recorder.ended.map((s) => s.spanContext().traceId),
      );
      assertEquals(traceIds.size, 1);
      assert(recorder.allEnded(), "every started span was ended");
    });
  });
});

// a consumer break returns only run(), and the job merge waits for its jobs;
// these check the run wrapper still reaches run()'s finally, while the abort
// test returns the job and step wrappers

Deno.test("run(): abandoning the stream mid-step with tracing on releases the log sink and ends every span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "abandon-spans",
        jobs: [
          Job.create({
            name: "main",
            steps: [modelStep("first"), modelStep("second")],
          }),
        ],
      });
      const executor = new MethodSpanStepExecutor(true);
      const { service } = await newTracedService(tempDir, [workflow], executor);

      const baseline = runFileSink.activeCount;
      let started = 0;
      for await (const event of service.run(workflow.name)) {
        if (event.kind === "step_started" && ++started === 2) {
          // Both steps are in flight. Let them finish so the job merge that
          // run()'s return() waits on can drain, then disconnect.
          executor.release();
          break;
        }
      }

      assertEquals(started, 2);
      assertEquals(runFileSink.activeCount, baseline);
      assertEquals(recorder.named("swamp.workflow.run").length, 1);
      assertEquals(recorder.named("swamp.workflow.step").length, 2);
      assert(recorder.allEnded(), "every started span was ended");
    });
  });
});

Deno.test("resume(): abandoning the stream mid-step with tracing on releases the log sink and ends every span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "abandon-resume-spans",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("Approve before continuing"),
              }),
              modelStep("after", onStep("gate", TriggerCondition.succeeded())),
            ],
          }),
        ],
      });
      const executor = new MethodSpanStepExecutor(true);
      const { service, runRepo } = await newTracedService(
        tempDir,
        [workflow],
        executor,
      );

      const suspended = await service.execute(workflow.name);
      assertEquals(suspended.status, "suspended");
      const toApprove = await runRepo.findById(workflow.id, suspended.id);
      toApprove!.getJob("main")!.getStep("gate")!.succeed();
      await runRepo.save(workflow.id, toApprove!);

      const baseline = runFileSink.activeCount;
      const spansBeforeResume = recorder.started.length;
      let stepStarted = false;
      for await (const event of service.resume(workflow.name, suspended.id)) {
        if (event.kind === "step_started" && event.stepId === "after") {
          stepStarted = true;
          executor.release();
          break;
        }
      }

      assertEquals(stepStarted, true);
      assertEquals(runFileSink.activeCount, baseline);
      const resumedSteps = recorder.started.slice(spansBeforeResume).filter(
        (s) =>
          s.name === "swamp.workflow.step" &&
          s.attributes["step.name"] === "after",
      );
      assertEquals(resumedSteps.length, 1);
      assert(recorder.allEnded(), "every started span was ended");
    });
  });
});

Deno.test("run(): an abort mid-step with tracing on ends the in-flight step and job spans", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "abort-spans",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              modelStep("build", { forEach: EACH_TARGET, concurrency: 1 }),
              modelStep("rollback", onStep("build", TriggerCondition.failed())),
            ],
          }),
        ],
      });
      const executor = new AbortingStepExecutor("build-a");
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        executor,
      );

      const baseline = runFileSink.activeCount;
      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
        { targets: ["a", "b", "c"] },
      );

      assertEquals(run.status, "cancelled");
      assertCancelledBeforeStart(run, "main", ["build-b", "build-c"]);
      assertEquals(
        run.getJob("main")!.getStep("rollback")!.status,
        "succeeded",
      );
      assertEquals(runFileSink.activeCount, baseline);

      // The aborted merge does not wait for its drain tasks, so the in-flight
      // step's generator can finish unwinding after run() returns.
      await waitFor(
        () => recorder.allEnded(),
        "every started span to be ended",
      );
      const buildA = recorder.find(
        "swamp.workflow.step",
        "step.name",
        "build-a",
      );
      const mainJobIds = recorder.named("swamp.workflow.job")
        .filter((s) => s.attributes["job.name"] === "main")
        .map(spanIdOf);
      assert(mainJobIds.includes(buildA.parentSpanId!), "build-a under main");
      for (const queued of ["build-b", "build-c"]) {
        assertEquals(
          recorder.started.some((s) =>
            s.name === "swamp.workflow.step" &&
            s.attributes["step.name"] === queued
          ),
          false,
          `${queued} never started a step span`,
        );
      }
    });
  });
});

Deno.test("guard: step without guard executes normally", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "no-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "unguarded",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/unguarded"]);
  });
});

Deno.test("guard: step with falsy guard expression executes", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "falsy-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "guarded-falsy",
              task: StepTask.model("test-model", "run"),
              guard: "${{ false }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/guarded-falsy"]);
  });
});

Deno.test("guard: step with truthy guard expression is skipped", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "truthy-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "guarded-truthy",
              task: StepTask.model("test-model", "run"),
              guard: "${{ true }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: Array<{ kind: string; reason?: string }> = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "step_skipped") {
        events.push({ kind: event.kind, reason: event.reason });
      }
    }

    assertEquals(executor.executedSteps, []);
    assertEquals(events.length, 1);
    assertEquals(events[0].reason, "guarded");
  });
});

for (const apply of [false, true]) {
  Deno.test(`guard: a guard whose expression is also evaluated in a task input decides its step (apply ${apply})`, async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();
      const inputsByStep = new Map<string, unknown>();
      const execute = executor.execute.bind(executor);
      executor.execute = (step, ctx) => {
        inputsByStep.set(
          step.name,
          (step.task.data as { inputs?: unknown }).inputs,
        );
        return execute(step, ctx);
      };

      const shared = "${{ !inputs.apply }}";
      const workflow = Workflow.create({
        name: "shared-guard-wf",
        inputs: {
          type: "object",
          properties: { apply: { type: "boolean", default: false } },
        },
        jobs: [
          Job.create({
            name: "job1",
            steps: [
              Step.create({
                name: "deploy",
                task: StepTask.model("test-model", "run"),
                guard: shared,
              }),
              Step.create({
                name: "report",
                task: StepTask.model("test-model", "run", { dryRun: shared }),
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const run = await service.execute(workflow.name, { inputs: { apply } });
      assertEquals(run.status, "succeeded");
      assertEquals(
        executor.executedSteps.toSorted(),
        apply ? ["job1/deploy", "job1/report"] : ["job1/report"],
      );
      assertEquals(inputsByStep.get("report"), { dryRun: !apply });
    });
  });
}

Deno.test("guard: a guarded skip persists its reason and expression on the run", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "guard-reason-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "guarded-truthy",
              task: StepTask.model("test-model", "run"),
              guard: "${{ true }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (const _ of service.run(workflow.name)) { /* drain */ }

    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    const step = runs[0].getJob("job1")?.getStep("guarded-truthy");
    assertEquals(step?.status, "skipped");
    const reason = step?.skipReason;
    assertEquals(reason?.kind, "guarded");
    // The recorded expression is the evaluated CEL, so an attestation can
    // name which guard excluded the step rather than only that one did.
    assertEquals(
      reason?.kind === "guarded" ? reason.expression : undefined,
      "true",
    );
    assertEquals(reason?.kind === "guarded" ? reason.result : undefined, true);
  });
});

Deno.test("guard: a guarded skip records no result when the guard returned a number", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "guard-number-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "guarded-number",
              task: StepTask.model("test-model", "run"),
              guard: "${{ 38 }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (const _ of service.run(workflow.name)) { /* drain */ }

    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    const step = runs[0].getJob("job1")?.getStep("guarded-number");
    assertEquals(step?.status, "skipped");
    assertEquals(step?.skipReason, { kind: "guarded", expression: "38" });
  });
});

Deno.test("guard: guarded-skip triggers downstream with skipped condition", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "guard-downstream-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "guarded-step",
              task: StepTask.model("test-model", "run"),
              guard: "${{ true }}",
            }),
            Step.create({
              name: "downstream-on-skip",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                {
                  step: "guarded-step",
                  condition: TriggerCondition.skipped(),
                },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/downstream-on-skip"]);
  });
});

Deno.test("guard: invalid guard expression (not wrapped in ${{ }}) fails the step", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "invalid-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "bad-guard",
              task: StepTask.model("test-model", "run"),
              guard: "not a cel expression",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    await assertRejects(
      () => service.execute(workflow.name),
      Error,
      "guard must be a ${{ }} expression",
    );
  });
});

Deno.test("guard: CEL runtime error in guard fails the step", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "runtime-error-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "error-guard",
              task: StepTask.model("test-model", "run"),
              guard: "${{ undefined_var.field }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: Array<{ kind: string; error?: string }> = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "step_failed") {
        events.push({ kind: event.kind, error: event.error });
      }
    }

    assertEquals(executor.executedSteps, []);
    assertEquals(events.length, 1);
    assertStringIncludes(events[0].error!, "Guard expression failed");
  });
});

Deno.test("guard: value comparison guard expression", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "comparison-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "matching",
              task: StepTask.model("test-model", "run"),
              guard: "${{ 1 == 1 }}",
            }),
            Step.create({
              name: "not-matching",
              task: StepTask.model("test-model", "run"),
              guard: "${{ 1 == 2 }}",
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["job1/not-matching"]);
  });
});

Deno.test("guard: model.method() guard skips step when method returns truthy", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class TruthyMethodExecutor implements StepExecutor {
      executedSteps: string[] = [];
      guardAuthored: ReadonlySet<string> | undefined;

      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.stepName.startsWith("__guard_")) {
          this.guardAuthored = ctx.authoredExpressions;
          return Promise.resolve({ exists: true });
        }
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new TruthyMethodExecutor();

    const workflow = Workflow.create({
      name: "model-method-guard-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "check-infra",
              task: StepTask.model("infra", "create"),
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: Array<{ kind: string; reason?: string }> = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "step_skipped") {
        events.push({ kind: event.kind, reason: event.reason });
      }
    }

    assertEquals(
      executor.executedSteps,
      ["job1/__guard_check-infra"],
    );
    assertEquals(events.length, 1);
    assertEquals(events[0].reason, "guarded");
    // The guard's model.method() call runs with the workflow's provenance, so
    // authored expressions in its inputs resolve instead of arriving literal.
    assertEquals(
      executor.guardAuthored?.has('${{ model.method("infra", "exists") }}'),
      true,
    );
  });
});

Deno.test("guard: model.method() guard executes step when method returns falsy", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class FalsyMethodExecutor implements StepExecutor {
      executedSteps: string[] = [];

      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.stepName.startsWith("__guard_")) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new FalsyMethodExecutor();

    const workflow = Workflow.create({
      name: "model-method-guard-falsy-wf",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "create-infra",
              task: StepTask.model("infra", "create"),
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");
    assertEquals(
      executor.executedSteps,
      ["job1/__guard_create-infra", "job1/create-infra"],
    );
  });
});

Deno.test("assert: model.method() in expr passes when method returns truthy", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class TruthyAssertMethodExecutor implements StepExecutor {
      executedSteps: string[] = [];

      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.stepName.startsWith("__assert_")) {
          return Promise.resolve({ running: true });
        }
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new TruthyAssertMethodExecutor();

    const workflow = Workflow.create({
      name: "assert-model-method-pass",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "verify-status",
              task: StepTask.assert(
                'model.method("infra", "check-status").running',
                "Instance is not running",
                "high",
              ),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: Array<{
      kind: string;
      passed?: boolean;
      message?: string;
    }> = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "assert_result") {
        const e = event as { kind: string; passed: boolean; message: string };
        events.push({ kind: e.kind, passed: e.passed, message: e.message });
      }
    }

    assertEquals(
      executor.executedSteps,
      ["job1/__assert_verify-status"],
    );
    assertEquals(events.length, 1);
    assertEquals(events[0].passed, true);
  });
});

Deno.test("assert: model.method() in expr fails when method returns falsy", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class FalsyAssertMethodExecutor implements StepExecutor {
      executedSteps: string[] = [];

      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.stepName.startsWith("__assert_")) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new FalsyAssertMethodExecutor();

    const workflow = Workflow.create({
      name: "assert-model-method-fail",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "verify-status",
              task: StepTask.assert(
                'model.method("infra", "check-status")',
                "Instance check failed",
                "high",
              ),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const events: Array<{
      kind: string;
      passed?: boolean;
      message?: string;
    }> = [];
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "assert_result") {
        const e = event as { kind: string; passed: boolean; message: string };
        events.push({ kind: e.kind, passed: e.passed, message: e.message });
      }
    }

    assertEquals(
      executor.executedSteps,
      ["job1/__assert_verify-status"],
    );
    assertEquals(events.length, 1);
    assertEquals(events[0].passed, false);
    assertEquals(events[0].message, "Instance check failed");
  });
});

// a guard or assert calling model.method with ints runs the method on the real
// executor; ints must arrive as numbers, not bigints, or saving the evaluated
// definition fails to serialize
async function runModelMethodWithIntInputs(
  step: (expression: string) => Step,
): Promise<{ run: WorkflowRun; received: Record<string, unknown>[] }> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-3708/int-inputs-${crypto.randomUUID().slice(0, 8)}`,
  );
  const received: Record<string, unknown>[] = [];
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      run: {
        description: "records its arguments",
        arguments: z.object({ n: z.number(), l: z.array(z.number()) }),
        execute: (args: Record<string, unknown>) => {
          received.push(args);
          return Promise.resolve({});
        },
      },
    },
  });

  let run: WorkflowRun | undefined;
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "counter",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, definition);

    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = Workflow.create({
      name: "int-inputs",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            step("model.method('counter', 'run', {'n': 1, 'l': [1]}) != null"),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );
      ({ run } = await runToCompletion(service, workflow.name));
    } finally {
      catalogStore.close();
    }
  });
  assert(run, "expected a completed run");
  return { run, received };
}

Deno.test("guard: model.method() with int inputs runs the method and skips the step", async () => {
  const { run, received } = await runModelMethodWithIntInputs((expression) =>
    Step.create({
      name: "count",
      task: StepTask.model("counter", "run", { n: 2, l: [] }),
      guard: `\${{ ${expression} }}`,
    })
  );
  assertEquals(run.status, "succeeded");
  assertEquals(run.getJob("job1")?.getStep("count")?.status, "skipped");
  assertEquals(received, [{ n: 1, l: [1] }]);
});

Deno.test("assert: model.method() with int inputs runs the method and passes", async () => {
  const { run, received } = await runModelMethodWithIntInputs((expression) =>
    Step.create({
      name: "check",
      task: StepTask.assert(expression, "count check failed", "high"),
    })
  );
  assertEquals(run.status, "succeeded");
  assertEquals(run.getJob("job1")?.getStep("check")?.status, "succeeded");
  assertEquals(received, [{ n: 1, l: [1] }]);
});

interface ProbeGuardResult {
  run: WorkflowRun;
  storedInputs: Record<string, unknown>;
  received: { name: string; seen: string }[];
}

// a false model.method() guard runs on the real executor, which assigns the
// called behavior's self and inputs on the context it is given
async function runWithProbeGuard(
  steps: (modelType: string) => Step[],
  options: { approveGate?: boolean } = {},
): Promise<ProbeGuardResult> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-6501/recorder-${crypto.randomUUID().slice(0, 8)}`,
  );
  const received: { name: string; seen: string }[] = [];
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      run: {
        description: "records its behavior name and argument",
        arguments: z.object({ seen: z.string() }),
        execute: (args: { seen: string }, context) => {
          received.push({ name: context.definition.name, seen: args.seen });
          return Promise.resolve({});
        },
      },
    },
  });

  const resolver: DirectTypeResolver = (_type, name, _method, inputs) =>
    Promise.resolve({
      definition: Definition.create({ name, type: modelType.normalized }),
      modelType,
      created: true,
      routedMethodInputs: inputs,
    });

  let result: ProbeGuardResult | undefined;
  await withTempDir(async (tempDir) => {
    const definitionRepo = new YamlDefinitionRepository(tempDir);
    for (const name of ["probe", "second-probe", "deploy"]) {
      await definitionRepo.save(
        modelType,
        Definition.create({
          name,
          type: modelType.normalized,
          inputs: {
            type: "object",
            properties: { target: { type: "string" } },
          },
          methods: { run: { arguments: { seen: "${{ inputs.target }}" } } },
        }),
      );
    }

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "probe-guard",
      inputs: { type: "object", properties: { target: { type: "string" } } },
      jobs: [Job.create({ name: "main", steps: steps(modelType.normalized) })],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new DefaultStepExecutor(undefined, resolver),
        undefined,
        catalogStore,
      );
      let run = await service.execute(workflow.name, {
        inputs: { target: "staging" },
      });
      const storedInputs = { ...run.inputs };
      if (options.approveGate) {
        assertEquals(run.status, "suspended");
        await approveWaitingGate(runRepo, workflow, run.id, true);
        const resumed = await resumeToEnd(service, workflow, run.id);
        assert(resumed, "expected the resumed run to end");
        run = resumed;
      }
      result = { run, storedInputs, received };
    } finally {
      catalogStore.close();
    }
  });
  assert(result, "expected a completed run");
  return result;
}

const PROD_PROBE_GUARD =
  "${{ model.method('probe', 'run', {'target': 'prod'}) == null }}";

Deno.test("guard: model.method() arguments do not replace the run's inputs for the guarded step", async () => {
  const { run, received } = await runWithProbeGuard(() => [
    Step.create({
      name: "deploy",
      task: StepTask.model("deploy", "run"),
      guard: PROD_PROBE_GUARD,
    }),
  ]);
  assertEquals(run.status, "succeeded");
  assertEquals(received, [
    { name: "probe", seen: "prod" },
    { name: "deploy", seen: "staging" },
  ]);
});

Deno.test("guard: model.method() arguments are not stored with a run suspended at the guarded approval gate", async () => {
  const { run, storedInputs, received } = await runWithProbeGuard(() => [
    Step.create({
      name: "ok",
      task: StepTask.manualApproval("Deploy to ${{ inputs.target }}?"),
      guard:
        "${{ model.method('probe', 'run', {'target': 'prod', 'extra': 'x'}) == null }}",
    }),
    Step.create({
      name: "deploy",
      task: StepTask.model("deploy", "run"),
      dependsOn: [{ step: "ok", condition: TriggerCondition.succeeded() }],
    }),
  ], { approveGate: true });
  assertEquals(storedInputs, { target: "staging" });
  assertEquals(run.status, "succeeded");
  assertEquals(received, [
    { name: "probe", seen: "prod" },
    { name: "deploy", seen: "staging" },
  ]);
});

Deno.test("guard: a false model.method() guard leaves the forEach item readable in the step's behaviorName", async () => {
  const { run, received } = await runWithProbeGuard((modelType) => [
    Step.create({
      name: "deploy-${{ self.region }}",
      forEach: { item: "region", in: '${{ ["a", "b"] }}' },
      concurrency: 1,
      task: StepTask.directExecution(
        modelType,
        "deploy-${{ self.region }}",
        "run",
        { seen: "${{ self.region }}" },
      ),
      guard: PROD_PROBE_GUARD,
    }),
  ]);
  assertEquals(run.status, "succeeded");
  assertEquals(received.filter(({ name }) => name !== "probe"), [
    { name: "deploy-a", seen: "a" },
    { name: "deploy-b", seen: "b" },
  ]);
});

Deno.test("guard: a second model.method() call does not see the first call's arguments", async () => {
  const { run, received } = await runWithProbeGuard(() => [
    Step.create({
      name: "deploy",
      task: StepTask.model("deploy", "run"),
      guard:
        "${{ model.method('probe', 'run', {'target': 'prod'}) == null || model.method('second-probe', 'run') == null }}",
    }),
  ]);
  assertEquals(run.status, "succeeded");
  assertEquals(received, [
    { name: "probe", seen: "prod" },
    { name: "second-probe", seen: "staging" },
    { name: "deploy", seen: "staging" },
  ]);
});

Deno.test("suspend: parallel sibling steps complete before suspension is persisted", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ConcurrencyTrackingExecutor(50);

    const workflow = Workflow.create({
      name: "drain-suspend",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "build",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "gate",
          steps: [
            Step.create({
              name: "production-gate",
              task: StepTask.manualApproval("Approve?"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.succeeded() },
          ],
        }),
        Job.create({
          name: "cleanup",
          steps: [
            Step.create({
              name: "gc",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.completed() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);

    assertEquals(suspended.status, "suspended");

    const cleanupJob = suspended.getJob("cleanup")!;
    assertEquals(cleanupJob.status, "succeeded");
    assertEquals(cleanupJob.getStep("gc")!.status, "succeeded");

    const gateJob = suspended.getJob("gate")!;
    assertEquals(gateJob.status, "running");
    assertEquals(
      gateJob.getStep("production-gate")!.status,
      "waiting_approval",
    );

    assertEquals(suspended.getJob("deploy")!.status, "succeeded");

    assert(executor.executedSteps.includes("deploy/build"));
    assert(executor.executedSteps.includes("cleanup/gc"));
  });
});

Deno.test("suspend: resumed run skips completed sibling steps", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "resume-skip",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "build",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "gate",
          steps: [
            Step.create({
              name: "approval",
              task: StepTask.manualApproval("Go?"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.succeeded() },
          ],
        }),
        Job.create({
          name: "cleanup",
          steps: [
            Step.create({
              name: "gc",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.completed() },
          ],
        }),
        Job.create({
          name: "post-gate",
          steps: [
            Step.create({
              name: "release",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "gate", condition: TriggerCondition.succeeded() },
            { job: "cleanup", condition: TriggerCondition.succeeded() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    toApprove!.getJob("gate")!.getStep("approval")!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    executor.executedSteps = [];

    let resumedRun: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "succeeded");

    // Only post-gate/release should execute on resume — cleanup/gc was
    // already completed during the initial run and must NOT re-execute.
    assertEquals(executor.executedSteps, ["post-gate/release"]);
  });
});

/**
 * job_started yields before any I/O and a concurrency-limited merge pulls a job
 * only once it holds a permit, so the open count is the job-level parallelism
 * the merge allowed
 */
function maxOpenJobs(events: WorkflowExecutionEvent[]): number {
  let open = 0;
  let max = 0;
  for (const event of events) {
    if (event.kind === "job_started") {
      open++;
      max = Math.max(max, open);
    } else if (event.kind === "job_completed") {
      open--;
    }
  }
  return max;
}

const FAN_OUT_JOBS = ["job-a", "job-b", "job-c"];

function fanOutJobs(dependsOnGate: boolean): Job[] {
  return FAN_OUT_JOBS.map((name) =>
    Job.create({
      name,
      steps: [
        Step.create({
          name: `${name}-work`,
          task: StepTask.model("test-model", "run"),
        }),
      ],
      dependsOn: dependsOnGate
        ? [{ job: "gate", condition: TriggerCondition.succeeded() }]
        : [],
    })
  );
}

async function resumeGatedFanOut(
  tempDir: string,
  concurrency?: number,
): Promise<{
  events: WorkflowExecutionEvent[];
  run: WorkflowRun | undefined;
  executedSteps: string[];
}> {
  const workflowRepo = new InMemoryWorkflowRepository();
  const runRepo = new InMemoryWorkflowRunRepository();
  const executor = new MockStepExecutor();

  const workflow = Workflow.create({
    name: "gated-fan-out",
    concurrency,
    jobs: [
      Job.create({
        name: "gate",
        steps: [
          Step.create({
            name: "approval",
            task: StepTask.manualApproval("Go?"),
          }),
        ],
      }),
      ...fanOutJobs(true),
    ],
  });
  await workflowRepo.save(workflow);

  const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    catalogStore,
  );

  const suspended = await service.execute(workflow.name);
  assertEquals(suspended.status, "suspended");

  const toApprove = await runRepo.findById(workflow.id, suspended.id);
  toApprove!.getJob("gate")!.getStep("approval")!.succeed();
  await runRepo.save(workflow.id, toApprove!);

  executor.executedSteps = [];
  const events: WorkflowExecutionEvent[] = [];
  let run: WorkflowRun | undefined;
  for await (const event of service.resume(workflow.name, suspended.id)) {
    events.push(event);
    if (event.kind === "completed") run = event.run;
  }
  return { events, run, executedSteps: executor.executedSteps };
}

Deno.test("resume: caps parallel jobs at SWAMP_MAX_CONCURRENT_STEPS", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: "1" },
    () =>
      withTempDir(async (tempDir) => {
        const { events, run, executedSteps } = await resumeGatedFanOut(tempDir);

        assertEquals(run?.status, "succeeded");
        assertEquals(
          executedSteps.toSorted(),
          FAN_OUT_JOBS.map((name) => `${name}/${name}-work`),
        );
        assertEquals(maxOpenJobs(events), 1);
      }),
  );
});

Deno.test("resume: runs a level's jobs in parallel without a concurrency cap", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const { events, run } = await resumeGatedFanOut(tempDir);

        assertEquals(run?.status, "succeeded");
        assertEquals(maxOpenJobs(events), FAN_OUT_JOBS.length);
      }),
  );
});

Deno.test("resume: caps a workflow's concurrency at SWAMP_MAX_CONCURRENT_STEPS", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: "2" },
    () =>
      withTempDir(async (tempDir) => {
        const { events, run } = await resumeGatedFanOut(tempDir, 3);

        assertEquals(run?.status, "succeeded");
        assertEquals(maxOpenJobs(events), 2);
      }),
  );
});

Deno.test("run: caps parallel jobs at SWAMP_MAX_CONCURRENT_STEPS", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: "1" },
    () =>
      withTempDir(async (tempDir) => {
        const workflowRepo = new InMemoryWorkflowRepository();
        const runRepo = new InMemoryWorkflowRunRepository();
        const workflow = Workflow.create({
          name: "fan-out",
          jobs: fanOutJobs(false),
        });
        await workflowRepo.save(workflow);

        const service = new WorkflowExecutionService(
          workflowRepo,
          runRepo,
          tempDir,
          new MockStepExecutor(),
          undefined,
          new CatalogStore(join(tempDir, "_catalog.db")),
        );

        const events: WorkflowExecutionEvent[] = [];
        let run: WorkflowRun | undefined;
        for await (const event of service.run(workflow.name)) {
          events.push(event);
          if (event.kind === "completed") run = event.run;
        }

        assertEquals(run?.status, "succeeded");
        assertEquals(maxOpenJobs(events), 1);
      }),
  );
});

Deno.test("suspend: sibling step failure is recorded during drain", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("gc");

    const workflow = Workflow.create({
      name: "drain-fail",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            Step.create({
              name: "build",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
        Job.create({
          name: "gate",
          steps: [
            Step.create({
              name: "approval",
              task: StepTask.manualApproval("Ready?"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.succeeded() },
          ],
        }),
        Job.create({
          name: "cleanup",
          steps: [
            Step.create({
              name: "gc",
              task: StepTask.model("test-model", "run"),
            }),
          ],
          dependsOn: [
            { job: "deploy", condition: TriggerCondition.completed() },
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const cleanupJob = suspended.getJob("cleanup")!;
    assertEquals(cleanupJob.status, "failed");
    assertEquals(cleanupJob.getStep("gc")!.status, "failed");
  });
});

Deno.test("step output stored on WorkflowRun has stripped content and attributes (swamp-club#1673)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new ModelMethodMockExecutor();

    // Use the real nested structure: specName → instanceName → DataRecord
    // The executor spreads output into the returned object, so we bypass
    // the mock's type constraint with a direct set on the execute method.
    const largePayload = "x".repeat(10000);
    const originalExecute = executor.execute.bind(executor);
    executor.execute = (step: Step, ctx: StepExecutionContext) => {
      if (step.name === "step1") {
        executor.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.expressionContext) {
          executor.capturedContexts.set(
            ctx.stepName,
            JSON.parse(JSON.stringify(ctx.expressionContext.model)),
          );
        }
        return Promise.resolve({
          type: "model_method",
          method: "generate",
          model: "data-model",
          resources: {
            result: {
              "default": {
                id: "data-123",
                name: "result",
                version: 1,
                createdAt: "2024-01-01T00:00:00Z",
                attributes: { largePayload },
                content: { largePayload },
                tags: { type: "resource" },
                modelName: "data-model",
                modelId: "model-id-1",
                modelType: "data-generator",
                specName: "result",
                dataType: "resource",
                contentType: "application/json",
                lifetime: "infinite",
                ownerType: "model-method",
                streaming: false,
                size: 10000,
                isLatest: true,
                namespace: "",
                ownerRef: "",
                workflowRunId: "",
                workflowName: "",
                jobName: "",
                stepName: "",
                source: "",
              },
            },
          },
          dataHandles: [
            {
              name: "default",
              specName: "result",
              kind: "resource",
              dataId: "data-123",
              version: 1,
              size: 10000,
              tags: { type: "resource" },
              metadata: {},
              attributes: { largePayload },
            },
          ],
        });
      }
      if (step.name === "step2") {
        executor.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.expressionContext) {
          executor.capturedContexts.set(
            ctx.stepName,
            JSON.parse(JSON.stringify(ctx.expressionContext.model)),
          );
        }
        return Promise.resolve({ executed: true, step: step.name });
      }
      return originalExecute(step, ctx);
    };

    const workflow = Workflow.create({
      name: "strip-content-test",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("data-model", "generate"),
            }),
            Step.create({
              name: "step2",
              task: StepTask.model("consumer-model", "consume"),
              dependsOn: [
                { step: "step1", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");

    const step2Context = executor.capturedContexts.get("step2");
    const dataModel = step2Context?.["data-model"] as {
      resource?: Record<
        string,
        Record<string, { attributes: Record<string, unknown> }>
      >;
    };
    assertEquals(
      dataModel?.resource?.["result"]?.["default"]?.attributes?.largePayload,
      "x".repeat(10000),
    );

    const step1Run = run.getJob("job1")!.getStep("step1")!;
    const step1Output = step1Run.toData().output as {
      resources?: Record<
        string,
        Record<
          string,
          {
            content: unknown;
            attributes: unknown;
            id: string;
            name: string;
            version: number;
          }
        >
      >;
    };
    assertEquals(
      step1Output?.resources?.["result"]?.["default"]?.content,
      null,
    );
    assertEquals(
      step1Output?.resources?.["result"]?.["default"]?.attributes,
      null,
    );

    const record = step1Output?.resources?.["result"]?.["default"];
    assertEquals(record?.id, "data-123");
    assertEquals(record?.name, "result");
    assertEquals(record?.version, 1);

    const step1Handles = (step1Run.toData().output as {
      dataHandles?: Array<{ attributes: unknown; name: string }>;
    })?.dataHandles;
    assert(step1Handles);
    assertEquals(step1Handles.length, 1);
    assertEquals(step1Handles[0].name, "default");
    assertEquals(step1Handles[0].attributes, null);
  });
});

function makeWorkflowWithForEach(
  templateName: string,
  opts?: { extraSteps?: Step[] },
): Workflow {
  const forEachStep = Step.create({
    name: templateName,
    task: StepTask.model("m", "run"),
    forEach: { item: "env", in: '${{ ["dev", "qa"] }}' },
  });
  return Workflow.create({
    name: "test-wf",
    jobs: [
      Job.create({
        name: "deploy",
        steps: [
          ...(opts?.extraSteps ?? []),
          forEachStep,
        ],
      }),
    ],
  });
}

function makeRunWithExpandedSteps(
  workflow: Workflow,
  expandedSteps: { name: string; forEachTemplate?: string }[],
): WorkflowRun {
  const wfId = workflow.id;
  return WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: wfId,
    workflowName: workflow.name,
    status: "failed",
    jobs: [{
      jobName: "deploy",
      status: "failed",
      steps: expandedSteps.map((s) => ({
        stepName: s.name,
        status: s.name.endsWith("-qa") ? "failed" : "succeeded",
        forEachTemplate: s.forEachTemplate,
      })),
    }],
  });
}

Deno.test("computeStepsToReset: matches expression-containing template via forEachTemplate", () => {
  const tmpl = "deploy-${{ self.env }}";
  const workflow = makeWorkflowWithForEach(tmpl);
  const run = makeRunWithExpandedSteps(workflow, [
    { name: "deploy-dev", forEachTemplate: tmpl },
    { name: "deploy-qa", forEachTemplate: tmpl },
  ]);

  const result = computeStepsToReset(workflow, run, { step: tmpl });
  assertEquals(result, [
    { jobName: "deploy", stepName: "deploy-dev" },
    { jobName: "deploy", stepName: "deploy-qa" },
  ]);
});

Deno.test("computeStepsToReset: matches plain template via prefix (non-regression)", () => {
  const tmpl = "deploy";
  const workflow = makeWorkflowWithForEach(tmpl);
  const run = makeRunWithExpandedSteps(workflow, [
    { name: "deploy-dev", forEachTemplate: tmpl },
    { name: "deploy-qa", forEachTemplate: tmpl },
  ]);

  const result = computeStepsToReset(workflow, run, { step: tmpl });
  assertEquals(result, [
    { jobName: "deploy", stepName: "deploy-dev" },
    { jobName: "deploy", stepName: "deploy-qa" },
  ]);
});

Deno.test("computeStepsToReset: falls back to prefix when forEachTemplate absent (backward compat)", () => {
  const tmpl = "deploy";
  const workflow = makeWorkflowWithForEach(tmpl);
  const run = makeRunWithExpandedSteps(workflow, [
    { name: "deploy-dev" },
    { name: "deploy-qa" },
  ]);

  const result = computeStepsToReset(workflow, run, { step: tmpl });
  assertEquals(result, [
    { jobName: "deploy", stepName: "deploy-dev" },
    { jobName: "deploy", stepName: "deploy-qa" },
  ]);
});

Deno.test("computeStepsToReset: throws when --from resolves to zero steps", () => {
  const tmpl = "deploy-${{ self.env }}";
  const workflow = makeWorkflowWithForEach(tmpl);
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: "failed",
    jobs: [{
      jobName: "deploy",
      status: "failed",
      steps: [],
    }],
  });

  assertThrows(
    () => computeStepsToReset(workflow, run, { step: tmpl }),
    Error,
    "matched zero persisted steps",
  );
});

Deno.test("computeStepsToReset: throws for unknown step name", () => {
  const workflow = makeWorkflowWithForEach("deploy");
  const run = makeRunWithExpandedSteps(workflow, [
    { name: "deploy-dev", forEachTemplate: "deploy" },
  ]);

  assertThrows(
    () => computeStepsToReset(workflow, run, { step: "nonexistent" }),
    Error,
    'Step "nonexistent" not found',
  );
});

Deno.test(
  "step with always condition runs after dependency failure (swamp-club#1785)",
  async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();
      executor.shouldFail.add("build");

      const workflow = Workflow.create({
        name: "always-after-failure",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "build",
                task: StepTask.model("test-model", "run"),
              }),
              Step.create({
                name: "cleanup",
                task: StepTask.model("test-model", "run"),
                dependsOn: [
                  { step: "build", condition: TriggerCondition.always() },
                ],
              }),
            ],
          }),
        ],
      });

      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const run = await service.execute(workflow.name);

      assertEquals(run.getJob("main")?.getStep("build")?.status, "failed");
      assertEquals(run.getJob("main")?.getStep("cleanup")?.status, "succeeded");
      assert(
        executor.executedSteps.includes("main/cleanup"),
        "cleanup step should have been executed",
      );
    });
  },
);

Deno.test(
  "step with completed condition runs after dependency failure (swamp-club#1785)",
  async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();
      executor.shouldFail.add("build");

      const workflow = Workflow.create({
        name: "completed-after-failure",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "build",
                task: StepTask.model("test-model", "run"),
              }),
              Step.create({
                name: "notify",
                task: StepTask.model("test-model", "run"),
                dependsOn: [
                  { step: "build", condition: TriggerCondition.completed() },
                ],
              }),
            ],
          }),
        ],
      });

      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const run = await service.execute(workflow.name);

      assertEquals(run.getJob("main")?.getStep("build")?.status, "failed");
      assertEquals(run.getJob("main")?.getStep("notify")?.status, "succeeded");
      assert(
        executor.executedSteps.includes("main/notify"),
        "notify step should have been executed",
      );
    });
  },
);

Deno.test(
  "step with succeeded condition is skipped after dependency failure (swamp-club#1785)",
  async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();
      executor.shouldFail.add("build");

      const workflow = Workflow.create({
        name: "succeeded-after-failure",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "build",
                task: StepTask.model("test-model", "run"),
              }),
              Step.create({
                name: "deploy",
                task: StepTask.model("test-model", "run"),
                dependsOn: [
                  { step: "build", condition: TriggerCondition.succeeded() },
                ],
              }),
              Step.create({
                name: "cleanup",
                task: StepTask.model("test-model", "run"),
                dependsOn: [
                  { step: "build", condition: TriggerCondition.always() },
                ],
              }),
            ],
          }),
        ],
      });

      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const run = await service.execute(workflow.name);

      assertEquals(run.getJob("main")?.getStep("build")?.status, "failed");
      assertEquals(run.getJob("main")?.getStep("deploy")?.status, "skipped");
      assertEquals(
        run.getJob("main")?.getStep("cleanup")?.status,
        "succeeded",
      );
      assertEquals(
        executor.executedSteps.includes("main/deploy"),
        false,
        "deploy should NOT have been executed",
      );
      assert(
        executor.executedSteps.includes("main/cleanup"),
        "cleanup should have been executed",
      );
    });
  },
);

Deno.test({
  name:
    "cancellation runs cleanup steps with always condition (swamp-club#1785)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();

      const controller = new AbortController();
      // Cancel only once the first step is executing.
      const originalExecute = executor.execute.bind(executor);
      executor.execute = async (step: Step, ctx: StepExecutionContext) => {
        if (step.name === "slow") {
          controller.abort();
          if (ctx.signal?.aborted) {
            throw new DOMException("The operation was aborted.", "AbortError");
          }
        }
        return await originalExecute(step, ctx);
      };

      const workflow = Workflow.create({
        name: "cancel-with-cleanup",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "slow",
                task: StepTask.model("test-model", "run"),
              }),
              Step.create({
                name: "cleanup",
                task: StepTask.model("test-model", "run"),
                dependsOn: [
                  { step: "slow", condition: TriggerCondition.always() },
                ],
              }),
            ],
          }),
        ],
      });

      await workflowRepo.save(workflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const events = [];
      for await (
        const event of service.run(workflow.name, {
          signal: controller.signal,
        })
      ) {
        events.push(event);
      }

      const cancelledEvent = events.find((e) => e.kind === "cancelled");
      assert(cancelledEvent !== undefined, "expected cancelled event");
      const run = cancelledEvent!.run;

      assertEquals(run.getJob("main")?.getStep("slow")?.status, "failed");
      assertEquals(
        run.getJob("main")?.getStep("cleanup")?.status,
        "succeeded",
      );
      assert(
        executor.executedSteps.includes("main/cleanup"),
        "cleanup step should have been executed after cancellation",
      );
    });
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: hydrateFile hook fires when step reads lazy-hydrated resource",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { ModelType } = await import("../models/model_type.ts");
    const { modelRegistry } = await import("../models/model.ts");
    const { Definition } = await import("../definitions/definition.ts");
    const { YamlDefinitionRepository } = await import(
      "../../infrastructure/persistence/yaml_definition_repository.ts"
    );
    const { FileSystemUnifiedDataRepository } = await import(
      "../../infrastructure/persistence/unified_data_repository.ts"
    );
    const { Data } = await import("../data/data.ts");
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    await withTempDir(async (tempDir) => {
      const typeName = `@test-issue1984/hydrate-${
        crypto.randomUUID().slice(0, 8)
      }`;
      const modelType = ModelType.create(typeName);
      let readResult: Record<string, unknown> | null = null;

      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({}),
        resources: {
          cursor: {
            description: "cursor state",
            schema: z.object({ lastSeen: z.number() }),
            lifetime: "infinite",
            garbageCollection: 5,
          },
        },
        methods: {
          run: {
            description: "reads a resource to test hydration",
            arguments: z.object({}),
            execute: async (_args, context) => {
              readResult = await context.readResource!("cursor");
              return {};
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definitionRepo = new YamlDefinitionRepository(tempDir);
        const instance = Definition.create({
          name: "hydrate-instance",
          type: modelType.normalized,
        });
        await definitionRepo.save(modelType, instance);

        const setupRepo = new FileSystemUnifiedDataRepository(
          tempDir,
          undefined,
          catalogStore,
        );
        const cursorData = { lastSeen: 42 };
        const content = new TextEncoder().encode(JSON.stringify(cursorData));
        const data = Data.create({
          name: "cursor",
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 5,
          tags: { type: "resource" },
          ownerDefinition: {
            ownerType: "model-method" as const,
            ownerRef: instance.id,
          },
        });
        await setupRepo.save(modelType, instance.id, data, content);

        const contentPath = setupRepo.getContentPath(
          modelType,
          instance.id,
          "cursor",
          1,
        );
        await Deno.remove(contentPath);

        let hookCalled = false;
        const hydrateFile = async (absPath: string): Promise<boolean> => {
          hookCalled = true;
          await Deno.mkdir(join(absPath, ".."), { recursive: true });
          await Deno.writeFile(absPath, content);
          return true;
        };

        const executor = new DefaultStepExecutor(
          undefined,
          undefined,
          undefined,
          undefined,
          hydrateFile,
        );

        const step = Step.create({
          name: "hydrate-step",
          task: StepTask.model("hydrate-instance", "run"),
        });
        const ctx: StepExecutionContext = {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(
            "00000000-0000-0000-0000-000000000000",
          ),
          workflowRunId: "00000000-0000-0000-0000-000000000000",
          workflowName: "hydration-test",
          jobName: "job1",
          stepName: "hydrate-step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(),
        };

        await executor.execute(step, ctx);

        assert(hookCalled, "hydrateFile hook should have been called");
        assertExists(readResult, "readResource should return data");
        assertEquals(
          (readResult as Record<string, unknown>).lastSeen,
          42,
        );
      } finally {
        catalogStore.close();
      }
    });
  },
});

async function unreadableCursorFixture(
  tempDir: string,
  catalogStore: CatalogStore,
) {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { Data } = await import("../data/data.ts");
  const modelType = ModelType.create(
    `@test-issue3617/loud-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      cursor: {
        description: "cursor state",
        schema: z.object({ lastSeen: z.number() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      run: {
        description: "reads its cursor",
        arguments: z.object({}),
        execute: async (_args, context) => {
          await context.readResource!("cursor");
          return {};
        },
      },
    },
  });
  const instance = Definition.create({
    name: "loud-instance",
    type: modelType.normalized,
  });
  await new YamlDefinitionRepository(tempDir).save(modelType, instance);
  const setupRepo = new FileSystemUnifiedDataRepository(
    tempDir,
    undefined,
    catalogStore,
  );
  await setupRepo.save(
    modelType,
    instance.id,
    Data.create({
      name: "cursor",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 5,
      tags: { type: "resource" },
      ownerDefinition: {
        ownerType: "model-method" as const,
        ownerRef: instance.id,
      },
    }),
    new TextEncoder().encode(JSON.stringify({ lastSeen: 42 })),
  );
  const contentPath = setupRepo.getContentPath(
    modelType,
    instance.id,
    "cursor",
    1,
  );
  await Deno.remove(contentPath);
  const asked: string[] = [];
  const unreadable = new UserError(
    "The record cursor cannot be read",
    "datastore_v3_record_unreadable",
  );
  return {
    modelType,
    contentPath,
    asked,
    unreadable,
    unreadableContent: (absPath: string) => {
      asked.push(absPath);
      return Promise.resolve(absPath === contentPath ? unreadable : undefined);
    },
    dispose: () => modelRegistry.invalidateType(modelType),
  };
}

Deno.test({
  name:
    "DefaultStepExecutor: a step reading an unreadable v3 record fails loudly (swamp-club#3617)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});
    await withTempDir(async (tempDir) => {
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const fixture = await unreadableCursorFixture(tempDir, catalogStore);
      try {
        const executor = new DefaultStepExecutor(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          fixture.unreadableContent,
        );
        const step = Step.create({
          name: "loud-step",
          task: StepTask.model("loud-instance", "run"),
        });
        const error = await assertRejects(() =>
          executor.execute(step, {
            sensitiveValues: new RunSensitiveValues(),
            workflowId: createWorkflowId(
              "00000000-0000-0000-0000-000000000000",
            ),
            workflowRunId: "00000000-0000-0000-0000-000000000000",
            workflowName: "loud-test",
            jobName: "job1",
            stepName: "loud-step",
            repoDir: tempDir,
            signal: new AbortController().signal,
            step,
            catalogStore,
            authoredExpressions: new Set(),
          })
        );
        assertStringIncludes(
          (error as Error).message,
          "The record cursor cannot be read",
        );
        assert(fixture.asked.includes(fixture.contentPath));
      } finally {
        fixture.dispose();
        catalogStore.close();
      }
    });
  },
});

Deno.test({
  name:
    "WorkflowExecutionService: a nested workflow's step reading an unreadable v3 record fails loudly (swamp-club#3617)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});
    await withTempDir(async (tempDir) => {
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const fixture = await unreadableCursorFixture(tempDir, catalogStore);
      try {
        const workflowRepo = new InMemoryWorkflowRepository();
        await workflowRepo.save(Workflow.create({
          name: "loud-child",
          jobs: [Job.create({
            name: "job1",
            steps: [Step.create({
              name: "read-step",
              task: StepTask.model("loud-instance", "run"),
            })],
          })],
        }));
        await workflowRepo.save(Workflow.create({
          name: "loud-parent",
          jobs: [Job.create({
            name: "job1",
            steps: [Step.create({
              name: "nested-step",
              task: StepTask.workflow("loud-child"),
            })],
          })],
        }));
        const service = new WorkflowExecutionService(
          workflowRepo,
          new InMemoryWorkflowRunRepository(),
          tempDir,
          undefined,
          undefined,
          catalogStore,
          undefined,
          undefined,
          SOLO_NAMESPACE,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          fixture.unreadableContent,
        );
        const failures: string[] = [];
        for await (const event of service.run("loud-parent")) {
          if (event.kind === "step_failed") failures.push(event.error ?? "");
        }
        assert(
          failures.some((error) =>
            error.includes("The record cursor cannot be read")
          ),
          JSON.stringify(failures),
        );
        assert(fixture.asked.includes(fixture.contentPath));
      } finally {
        fixture.dispose();
        catalogStore.close();
      }
    });
  },
});

const STEP_OUTPUT_MODEL_TYPE = "test/step-outputs";

function modelMethodStepOutput(
  model: string,
  method: string,
  resources: Array<{
    name: string;
    modelId: string;
    attributes: Record<string, unknown>;
  }>,
): Record<string, unknown> {
  const records: Record<string, Record<string, unknown>> = {};
  for (const r of resources) {
    records[r.name] = {
      id: `data-${r.name}`,
      name: r.name,
      version: 1,
      isLatest: true,
      modelName: model,
      modelId: r.modelId,
      modelType: STEP_OUTPUT_MODEL_TYPE,
      specName: "result",
      contentType: "application/json",
      tags: {},
      attributes: r.attributes,
      content: r.attributes,
    };
  }
  return {
    type: "model_method",
    model,
    method,
    resources: { result: records },
    files: {},
    dataArtifacts: [],
    dataHandles: [],
  };
}

async function writeStepResource(
  tempDir: string,
  catalogStore: CatalogStore,
  modelId: string,
  name: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  const repo = new FileSystemUnifiedDataRepository(
    tempDir,
    undefined,
    catalogStore,
  );
  const path = repo.getContentPath(
    ModelType.create(STEP_OUTPUT_MODEL_TYPE),
    modelId,
    name,
    1,
  );
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, JSON.stringify(attributes));
}

Deno.test("steps context: downstream step sees upstream step outputs", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: Map<string, StepExecutionContext> = new Map();
    const executor: StepExecutor = {
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        capturedContexts.set(ctx.stepName, ctx);
        if (step.name === "create") {
          // No datastore content: a live run must not need to read it.
          return Promise.resolve(
            modelMethodStepOutput("test-model", "create", [{
              name: "audience",
              modelId: "model-create",
              attributes: { audienceId: "aud_123", status: "Building" },
            }]),
          );
        }
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "steps-context-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "create",
              task: StepTask.model("test-model", "create"),
            }),
            Step.create({
              name: "use-output",
              task: StepTask.model("test-model", "check"),
              dependsOn: [
                { step: "create", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");

    const useOutputCtx = capturedContexts.get("use-output");
    assertExists(useOutputCtx?.expressionContext?.steps);
    const createStep = useOutputCtx!.expressionContext!.steps!["create"];
    assertExists(createStep);
    assertEquals(createStep.status, "succeeded");
    assertExists(createStep.outputs);
    assertEquals(createStep.outputs!.audienceId, "aud_123");
    assertEquals(createStep.outputs!.status, "Building");
    // the context also carries the record the outputs came from, so a typed
    // evaluator can view them through the adapter
    assertEquals(stepOutputSourcesOf(createStep), [{
      path: [],
      records: [{
        id: "data-audience",
        name: "audience",
        version: 1,
        namespace: "",
        modelName: "test-model",
        tags: {},
        attributes: { audienceId: "aud_123", status: "Building" },
      }],
    }]);
    assertEquals(Object.keys(createStep), ["status", "outputs"]);
  });
});

Deno.test("steps context: first step sees empty steps map", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const stepsSnapshots: Map<string, Record<string, unknown>> = new Map();
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        if (ctx.expressionContext?.steps) {
          stepsSnapshots.set(
            ctx.stepName,
            JSON.parse(JSON.stringify(ctx.expressionContext.steps)),
          );
        }
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "no-pending-steps-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "first",
              task: StepTask.model("m", "run"),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    await service.execute(workflow.name);

    const firstSnapshot = stepsSnapshots.get("first");
    assertExists(firstSnapshot);
    assertEquals(Object.keys(firstSnapshot!).length, 0);
  });
});

Deno.test("steps context: pre-populated from completed jobs on resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    let callCount = 0;
    const capturedContexts: Map<string, StepExecutionContext> = new Map();
    const executor: StepExecutor = {
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        callCount++;
        capturedContexts.set(ctx.stepName, ctx);
        if (step.name === "compile") {
          return Promise.resolve(
            modelMethodStepOutput("build-model", "build", [{
              name: "artifact",
              modelId: "model-build",
              attributes: { artifactId: "art_abc" },
            }]),
          );
        }
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "cross-job-resume-test",
      jobs: [
        Job.create({
          name: "build",
          steps: [
            Step.create({
              name: "compile",
              task: StepTask.model("build-model", "build"),
            }),
          ],
        }),
        Job.create({
          name: "deploy",
          dependsOn: [
            { job: "build", condition: TriggerCondition.succeeded() },
          ],
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve deploy"),
            }),
            Step.create({
              name: "push",
              task: StepTask.model("deploy-model", "push"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    await writeStepResource(
      tempDir,
      catalogStore,
      "model-build",
      "artifact",
      { artifactId: "art_abc" },
    );
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    assertEquals(callCount, 1);

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!
      .recordApprovalDecision({
        approved: true,
        decidedBy: "user:test",
        decidedAt: new Date().toISOString(),
      });
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    // a resume takes the record it runs with, as run does; tests hand it a
    // typed registry this way
    const injected = new RunSensitiveValues();
    let resumedRun: WorkflowRun | undefined;
    for await (
      const event of service.resume(workflow.name, suspended.id, {
        sensitiveValues: injected,
      })
    ) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "succeeded");

    const pushCtx = capturedContexts.get("push");
    assertExists(pushCtx?.expressionContext?.steps);
    assertStrictEquals(pushCtx!.sensitiveValues, injected);
    const compileStep = pushCtx!.expressionContext!.steps!["compile"];
    assertExists(compileStep);
    assertEquals(compileStep.status, "succeeded");
    assertExists(compileStep.outputs);
    assertEquals(compileStep.outputs!.artifactId, "art_abc");
    // Reconstructed from the run record's resource reference, with the
    // reader's namespace standing in for one the record never carried.
    assertEquals(stepOutputSourcesOf(compileStep), [{
      path: [],
      records: [{
        id: "data-artifact",
        name: "artifact",
        version: 1,
        namespace: "",
        modelName: "build-model",
        tags: {},
        attributes: { artifactId: "art_abc" },
      }],
    }]);
  });
});

Deno.test("steps context: a downstream step sees a child workflow's outputs by child step", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: Map<string, StepExecutionContext> = new Map();
    const executor: StepExecutor = {
      execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
        capturedContexts.set(ctx.stepName, ctx);
        if (step.name === "write") {
          return Promise.resolve(
            modelMethodStepOutput("writer", "execute", [{
              name: "record",
              modelId: "model-writer",
              attributes: { stdout: "hello" },
            }]),
          );
        }
        return Promise.resolve({ executed: true });
      },
    };

    const child = Workflow.create({
      name: "child-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "write",
              task: StepTask.model("writer", "execute"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "parent-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "child",
              task: StepTask.workflow("child-wf"),
            }),
            Step.create({
              name: "use",
              task: StepTask.model("reader", "execute"),
              dependsOn: [
                { step: "child", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(child);
    await workflowRepo.save(parent);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    // The child run's step outputs are stripped by the time the parent
    // resolves them, so they are read from the datastore.
    await writeStepResource(
      tempDir,
      catalogStore,
      "model-writer",
      "record",
      { stdout: "hello" },
    );
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(parent.name);
    assertEquals(run.status, "succeeded");

    const childStep = capturedContexts.get("use")!.expressionContext!.steps!
      .child;
    assertEquals(childStep.status, "succeeded");
    assertEquals(childStep.outputs, { write: { stdout: "hello" } });
  });
});

Deno.test("steps context: the run record keeps no step output values", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const executor: StepExecutor = {
      execute(step: Step): Promise<unknown> {
        if (step.name === "write") {
          return Promise.resolve(
            modelMethodStepOutput("writer", "execute", [{
              name: "record",
              modelId: "model-writer",
              attributes: { stdout: "hello" },
            }]),
          );
        }
        return Promise.resolve({ executed: true });
      },
    };

    const child = Workflow.create({
      name: "child-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "write",
              task: StepTask.model("writer", "execute"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "parent-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "child",
              task: StepTask.workflow("child-wf"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(child);
    await workflowRepo.save(parent);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    await writeStepResource(
      tempDir,
      catalogStore,
      "model-writer",
      "record",
      { stdout: "hello" },
    );
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(parent.name);
    assertEquals(run.status, "succeeded");

    const parentOutput = run.getJob("main")!.getStep("child")!.output as Record<
      string,
      unknown
    >;
    assertEquals(parentOutput.workflowId, child.id);
    assertEquals("outputs" in parentOutput, false);

    const childRun = await runRepo.findById(
      child.id,
      createWorkflowRunId(parentOutput.runId as string),
    );
    const childOutput = childRun!.getJob("main")!.getStep("write")!
      .output as Record<string, unknown>;
    const record = (childOutput.resources as Record<
      string,
      Record<string, Record<string, unknown>>
    >).result.record;
    assertEquals(record.attributes, null);
    assertEquals(record.content, null);
    assertEquals(JSON.stringify(childRun!.toData()).includes("hello"), false);
  });
});

Deno.test("run context: includes initiatedBy and inputs", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    const capturedContexts: StepExecutionContext[] = [];
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        capturedContexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };

    const workflow = Workflow.create({
      name: "run-context-test",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "s",
              task: StepTask.model("m", "run"),
            }),
          ],
        }),
      ],
    });

    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    let completedRun: WorkflowRun | undefined;
    for await (
      const event of service.run(workflow.name, {
        initiatedBy: "user:paul",
        inputs: { env: "production", count: 5 },
      })
    ) {
      if (event.kind === "completed") completedRun = event.run;
    }

    assertExists(completedRun);
    assertEquals(completedRun!.status, "succeeded");
    assertEquals(capturedContexts.length, 1);

    const ctx = capturedContexts[0];
    assertEquals(ctx.expressionContext?.run?.initiatedBy, "user:paul");
    assertExists(ctx.expressionContext?.run?.inputs);
    assertEquals(ctx.expressionContext!.run!.inputs!.env, "production");
    assertEquals(ctx.expressionContext!.run!.inputs!.count, 5);
  });
});

// findByNameGlobal searches the primary dir before the secondary one, so a
// global walk returns the primary of two same-named definitions; a type-scoped
// lookup returns the secondary
Deno.test("report assembly resolves step definitions within the step's own model type", async () => {
  const { ModelType } = await import("../models/model_type.ts");
  const { Definition } = await import("../definitions/definition.ts");
  const { YamlDefinitionRepository } = await import(
    "../../infrastructure/persistence/yaml_definition_repository.ts"
  );
  const { swampPath, SWAMP_SUBDIRS } = await import(
    "../../infrastructure/persistence/paths.ts"
  );

  await withTempDir(async (tempDir) => {
    const primaryType = ModelType.create("command/shell");
    const secondaryType = ModelType.create("swamp/echo");
    const sharedName = "shared-model-name";

    const primaryRepo = new YamlDefinitionRepository(tempDir);
    const primaryDef = Definition.create({
      name: sharedName,
      globalArguments: { origin: "primary" },
    });
    await primaryRepo.save(primaryType, primaryDef);

    const secondaryRepo = new YamlDefinitionRepository(
      tempDir,
      undefined,
      swampPath(tempDir, SWAMP_SUBDIRS.autoDefinitions),
      false,
    );
    const secondaryDef = Definition.create({
      name: sharedName,
      globalArguments: { origin: "secondary" },
    });
    await secondaryRepo.save(secondaryType, secondaryDef);

    const globalLookup = await primaryRepo.findByNameGlobal(sharedName);
    assertEquals(globalLookup?.definition.id, primaryDef.id);

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      catalogStore,
    );
    const run = await service.execute(workflow.name);

    let captured: { modelId: string; globalArgs: Record<string, unknown> }[] =
      [];
    (service as unknown as {
      workflowReportRunner: {
        runFor: (args: {
          stepExecutions: {
            modelId: string;
            globalArgs: Record<string, unknown>;
          }[];
        }) => Promise<unknown[]>;
      };
    }).workflowReportRunner = {
      runFor: (args) => {
        captured = args.stepExecutions;
        return Promise.resolve([]);
      },
    };

    const modelInfoByStep = new Map([[
      "job1:step1",
      {
        modelName: sharedName,
        modelType: secondaryType.normalized,
        modelId: secondaryDef.id,
        methodName: "run",
      },
    ]]);
    const stepStatuses = new Map<
      string,
      "succeeded" | "failed" | "skipped"
    >([["job1:step1", "succeeded"]]);

    const reports = (service as unknown as {
      runWorkflowReports: (
        workflow: Workflow,
        run: WorkflowRun,
        infoByStep: typeof modelInfoByStep,
        statuses: typeof stepStatuses,
        dataHandlesByStep: Map<string, unknown[]>,
        reportFilterOptions: undefined,
      ) => AsyncGenerator<unknown>;
    }).runWorkflowReports(
      workflow,
      run,
      modelInfoByStep,
      stepStatuses,
      new Map(),
      undefined,
    );
    for await (const _ of reports) { /* drain */ }

    assertEquals(captured.length, 1);
    // The step ran a model of the SECONDARY type, so its args must come from
    // that definition — not from the same-named primary one the global walk
    // would have returned.
    assertEquals(captured[0].globalArgs, { origin: "secondary" });
    assertEquals(captured[0].modelId, secondaryDef.id);
  });
});

// a source definition's YAML type wins over its directory; a step failing
// before its evaluated definition is saved falls back to the source repository,
// where only the global search finds such a file
Deno.test("report assembly finds a step definition stored outside its type directory", async () => {
  const { ModelType } = await import("../models/model_type.ts");
  const { Definition } = await import("../definitions/definition.ts");
  const { ensureDir } = await import("@std/fs");
  const { stringify: stringifyYaml } = await import("@std/yaml");

  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create("command/shell");
    const definition = Definition.create({
      name: "offbeat-model",
      globalArguments: { origin: "noncanonical" },
    });
    const data = definition.toData();
    data.type = modelType.normalized;
    // Not models/command/shell/ — the type comes from the YAML, not the path.
    const offbeatDir = join(tempDir, "models", "misc");
    await ensureDir(offbeatDir);
    await Deno.writeTextFile(
      join(offbeatDir, "offbeat.yaml"),
      stringifyYaml(JSON.parse(JSON.stringify(data))),
    );

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      catalogStore,
    );
    const run = await service.execute(workflow.name);

    let captured: { modelId: string; globalArgs: Record<string, unknown> }[] =
      [];
    (service as unknown as {
      workflowReportRunner: {
        runFor: (args: {
          stepExecutions: {
            modelId: string;
            globalArgs: Record<string, unknown>;
          }[];
        }) => Promise<unknown[]>;
      };
    }).workflowReportRunner = {
      runFor: (args) => {
        captured = args.stepExecutions;
        return Promise.resolve([]);
      },
    };

    const modelInfoByStep = new Map([[
      "job1:step1",
      {
        modelName: definition.name,
        modelType: modelType.normalized,
        modelId: definition.id,
        methodName: "run",
      },
    ]]);
    // Failed before an evaluated definition could be saved, so report assembly
    // has only the source repository to go on.
    const stepStatuses = new Map<
      string,
      "succeeded" | "failed" | "skipped"
    >([["job1:step1", "failed"]]);

    const reports = (service as unknown as {
      runWorkflowReports: (
        workflow: Workflow,
        run: WorkflowRun,
        infoByStep: typeof modelInfoByStep,
        statuses: typeof stepStatuses,
        dataHandlesByStep: Map<string, unknown[]>,
        reportFilterOptions: undefined,
      ) => AsyncGenerator<unknown>;
    }).runWorkflowReports(
      workflow,
      run,
      modelInfoByStep,
      stepStatuses,
      new Map(),
      undefined,
    );
    for await (const _ of reports) { /* drain */ }

    assertEquals(captured.length, 1);
    assertEquals(captured[0].globalArgs, { origin: "noncanonical" });
  });
});

class RunContextCapturingExecutor implements StepExecutor {
  contexts: (Record<string, unknown> | undefined)[] = [];

  execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.contexts.push(
      ctx.expressionContext as unknown as Record<string, unknown> | undefined,
    );
    return Promise.resolve({ executed: true });
  }
}

function modelNamespaceKeys(
  context: Record<string, unknown> | undefined,
): string[] {
  const models = context?.["model"] as Record<string, unknown> | undefined;
  return models ? Object.keys(models) : [];
}

async function runWithCapturedContext(
  tempDir: string,
  workflow: Workflow,
  definitions: Definition[],
): Promise<RunContextCapturingExecutor> {
  const definitionRepo = new YamlDefinitionRepository(tempDir);
  const type = ModelType.create("command/shell");
  for (const definition of definitions) {
    await definitionRepo.save(type, definition);
  }

  const workflowRepo = new InMemoryWorkflowRepository();
  await workflowRepo.save(workflow);
  const executor = new RunContextCapturingExecutor();
  const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
  const service = new WorkflowExecutionService(
    workflowRepo,
    new InMemoryWorkflowRunRepository(),
    tempDir,
    executor,
    undefined,
    catalogStore,
  );

  const run = await service.execute(workflow.name);
  assertEquals(run.status, "succeeded");
  return executor;
}

Deno.test("run: a step naming a behavior whose create the datastore refused for good fails before its method runs (swamp-club#6615)", async () => {
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "refused",
      methods: { execute: { arguments: { run: "echo hi" } } },
    });
    await new YamlDefinitionRepository(tempDir).save(
      ModelType.create("command/shell"),
      definition,
    );
    const workflow = Workflow.create({
      name: "names-refused",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("refused", "execute"),
            }),
          ],
        }),
      ],
    });
    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      new InMemoryWorkflowRunRepository(),
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    setRefusedDefinitions(tempDir, "", {
      ids: new Set(),
      withoutData: new Set(),
      stopped: new Map([[definition.id, {
        name: "refused",
        reason: "Not authorized",
      }]]),
    });
    try {
      const run = await service.execute(workflow.name);
      assertEquals(run.status, "failed");
      assertStringIncludes(
        run.jobs[0].steps[0].error ?? "",
        "exists only in this checkout",
      );
    } finally {
      setRefusedDefinitions(tempDir, "", {
        ids: new Set(),
        withoutData: new Set(),
        stopped: new Map(),
      });
    }
  });
});

Deno.test("run builds a light context when no expression needs the model namespace", async () => {
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "inputs-only",
      methods: { execute: { arguments: { run: "echo ${{ inputs.msg }}" } } },
    });
    const workflow = Workflow.create({
      name: "light-context",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("inputs-only", "execute"),
            }),
          ],
        }),
      ],
    });

    const executor = await runWithCapturedContext(tempDir, workflow, [
      definition,
    ]);

    assertEquals(modelNamespaceKeys(executor.contexts[0]), []);
  });
});

Deno.test("run builds a full context when a step definition reads the model namespace", async () => {
  await withTempDir(async (tempDir) => {
    const source = Definition.create({
      name: "source",
      globalArguments: { region: "us-east-1" },
    });
    const consumer = Definition.create({
      name: "consumer",
      methods: {
        execute: {
          arguments: {
            run: "echo ${{ model.source.definition.globalArguments.region }}",
          },
        },
      },
    });
    const workflow = Workflow.create({
      name: "full-context",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("consumer", "execute"),
            }),
          ],
        }),
      ],
    });

    const executor = await runWithCapturedContext(tempDir, workflow, [
      source,
      consumer,
    ]);

    const keys = modelNamespaceKeys(executor.contexts[0]);
    assert(keys.includes("source"));
    assert(keys.includes("consumer"));
  });
});

Deno.test("run builds a full context when the workflow itself reads the model namespace", async () => {
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "plain",
      globalArguments: { region: "us-east-1" },
    });
    const workflow = Workflow.create({
      name: "yaml-model-ref",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "step1",
              task: StepTask.model("plain", "execute", {
                region: "${{ model.plain.definition.globalArguments.region }}",
              }),
            }),
          ],
        }),
      ],
    });

    const executor = await runWithCapturedContext(tempDir, workflow, [
      definition,
    ]);

    assert(modelNamespaceKeys(executor.contexts[0]).includes("plain"));
  });
});

Deno.test("resume builds a full context when a step definition reads the model namespace", async () => {
  await withTempDir(async (tempDir) => {
    const definitionRepo = new YamlDefinitionRepository(tempDir);
    const type = ModelType.create("command/shell");
    await definitionRepo.save(
      type,
      Definition.create({
        name: "source",
        globalArguments: { region: "us-east-1" },
      }),
    );
    await definitionRepo.save(
      type,
      Definition.create({
        name: "consumer",
        methods: {
          execute: {
            arguments: {
              run: "echo ${{ model.source.definition.globalArguments.region }}",
            },
          },
        },
      }),
    );

    const workflow = Workflow.create({
      name: "resume-context",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "step1",
              task: StepTask.model("consumer", "execute"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(workflow);
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new RunContextCapturingExecutor();
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    const gate = toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumedRun: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "completed") resumedRun = event.run;
    }
    assertEquals(resumedRun?.status, "succeeded");

    // Only step1 ran, and it ran under resume() — the gate suspended before
    // any step reached the executor, so this is resume's own context.
    assertEquals(executor.contexts.length, 1);
    // The resumed step's definition reads model.source, so resume must have
    // taken the same full-context decision that run() takes.
    assert(modelNamespaceKeys(executor.contexts[0]).includes("source"));
  });
});
// resume-time inputs are audited by key only; their values must not be
// snapshotted into the child's deferred bindings; the forEach reads them as
// inputs.items or run.inputs.items, absent until resume
for (
  const itemsRef of [
    "inputs.?items.orValue([])",
    "run.inputs.?items.orValue([])",
  ]
) {
  Deno.test(`resume: resume-only inputs are excluded from the child's deferred bindings (forEach over ${itemsRef})`, async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new MockStepExecutor();

      const childWorkflow = Workflow.create({
        name: "child-of-resumed",
        inputs: { properties: { home: { type: "string" } } },
        jobs: [
          Job.create({
            name: "job1",
            steps: [
              Step.create({
                name: "child-step",
                task: StepTask.modelMethod("some-model", "run", {
                  home: "${{ inputs.home }}",
                }),
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(childWorkflow);

      const parentWorkflow = Workflow.create({
        name: "parent-with-gate",
        jobs: [
          Job.create({
            name: "job1",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("Mint the token first"),
              }),
              Step.create({
                name: "call-child",
                forEach: { item: "item", in: `\${{ ${itemsRef} }}` },
                task: StepTask.workflow("child-of-resumed", {
                  home: "${{ env.HOME }}",
                }),
                dependsOn: [
                  { step: "gate", condition: TriggerCondition.succeeded() },
                ],
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(parentWorkflow);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const suspended = await service.execute(parentWorkflow.name, {
        inputs: { region: "us-east" },
      });
      assertEquals(suspended.status, "suspended");

      const toApprove = await runRepo.findById(parentWorkflow.id, suspended.id);
      const waiting = toApprove!.findWaitingApprovalStep()!;
      toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
      await runRepo.save(parentWorkflow.id, toApprove!);

      const secret = `resume-secret-${crypto.randomUUID()}`;
      let resumedRun: WorkflowRun | undefined;
      for await (
        const event of service.resume(parentWorkflow.name, suspended.id, {
          inputs: { token: secret, items: [{ token: secret }] },
        })
      ) {
        if (event.kind === "completed") resumedRun = event.run;
      }
      assertEquals(resumedRun?.status, "succeeded");

      const childRun = (await runRepo.findAllByWorkflowId(childWorkflow.id))[0];
      const [record] = childRun.deferredExpressions;
      assertEquals(record.expression, "${{ env.HOME }}");
      // The suspend-time inputs are still in scope; the resume-only ones and
      // the forEach item iterated out of one are not.
      assertEquals(record.bindings.inputs, { region: "us-east" });
      assertEquals("item" in (record.bindings.self ?? {}), false);
      // run.inputs holds the merged set during the resume; its resume-only keys
      // are left out too
      assertEquals(
        (record.bindings.run as
          | { inputs?: Record<string, unknown> }
          | undefined)
          ?.inputs,
        { region: "us-east" },
      );
      assertEquals(JSON.stringify(childRun.toData()).includes(secret), false);
    });
  });
}

class RecordingRunTracker implements RunTrackerRepository {
  findUnsettled(): ActiveRun[] {
    return [];
  }

  interruptUnmoved(): boolean {
    return false;
  }

  readonly completions: { runId: string; status: ActiveRunStatus }[] = [];

  readonly completionReasons: (string | undefined)[] = [];

  readonly registrations: ActiveRun[] = [];

  reactivateResult = true;

  existingRow: ActiveRun | null = null;

  registerError: Error | undefined;

  reactivateError: Error | undefined;

  register(run: ActiveRun): void {
    if (this.registerError) throw this.registerError;
    this.registrations.push(run);
  }

  heartbeat(_runId: string): void {}

  complete(runId: string, status: ActiveRunStatus, reason?: string): void {
    this.completions.push({ runId, status });
    this.completionReasons.push(reason);
  }

  markSettled(_runId: string, _reason: string): void {}

  recordCancelReason(_runId: string, _reason: string): void {}

  interruptCancelled(_runId: string, _reason: string): void {}

  closeWithRecord(_runId: string, _status: ActiveRunStatus): void {}

  reopenSuspended(_runId: string): void {}

  readonly reactivations: {
    runId: string;
    pid: number;
    hostname: string;
    instanceId?: string;
  }[] = [];

  reactivate(
    runId: string,
    pid: number,
    hostname: string,
    instanceId?: string,
  ): boolean {
    if (this.reactivateError) throw this.reactivateError;
    this.reactivations.push({ runId, pid, hostname, instanceId });
    return this.reactivateResult;
  }

  reopenCompleted(_runId: string, _pid: number, _hostname: string): boolean {
    return false;
  }

  findById(_runId: string): ActiveRun | null {
    return this.existingRow;
  }

  findAllRunning(): ActiveRun[] {
    return [];
  }

  findStaleRuns(_ttlMs: number): ActiveRun[] {
    return [];
  }

  findAll(): ActiveRun[] {
    return [];
  }

  findRecent(_hours?: number): ActiveRun[] {
    return [];
  }

  reapStaleRuns(_ttlMs: number, _instanceId?: string): ActiveRun[] {
    return [];
  }

  close(): void {}
}

function serviceWithTracker(
  workflowRepo: WorkflowRepository,
  runRepo: WorkflowRunRepository,
  tempDir: string,
  executor: StepExecutor,
  catalogStore: CatalogStore,
  tracker: RunTrackerRepository,
): WorkflowExecutionService {
  return new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    catalogStore,
    undefined,
    undefined,
    undefined,
    undefined,
    tracker,
  );
}

Deno.test("run tracker records failed when a workflow step fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("step1");
    const tracker = new RecordingRunTracker();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = serviceWithTracker(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      catalogStore,
      tracker,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "failed");
    assertEquals(tracker.completions, [{ runId: run.id, status: "failed" }]);
  });
});

Deno.test("run tracker records completed when the workflow succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const tracker = new RecordingRunTracker();

    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = serviceWithTracker(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      catalogStore,
      tracker,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(tracker.completions, [{ runId: run.id, status: "completed" }]);
  });
});

Deno.test("resume: run tracker records failed when a step fails after approval", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    executor.shouldFail.add("after-gate");
    const tracker = new RecordingRunTracker();

    const workflow = Workflow.create({
      name: "resume-failure",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "after-gate",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = serviceWithTracker(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      catalogStore,
      tracker,
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumedRun: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "completed") resumedRun = event.run;
    }

    assertEquals(resumedRun?.status, "failed");
    assertEquals(tracker.completions, [
      { runId: suspended.id, status: "suspended" },
      { runId: suspended.id, status: "failed" },
    ]);
  });
});

function targetWorkflow(opts: {
  name: string;
  target: string;
  guard?: string;
}): Workflow {
  return Workflow.create({
    name: opts.name,
    inputs: {
      type: "object",
      properties: { target: { type: "string", default: "" } },
    },
    jobs: [
      Job.create({
        name: "writer",
        steps: [
          Step.create({ name: "write", task: StepTask.model("writer", "run") }),
        ],
      }),
      Job.create({
        name: "consumer",
        dependsOn: [{ job: "writer", condition: TriggerCondition.succeeded() }],
        steps: [
          Step.create({
            name: "consume",
            guard: opts.guard,
            task: StepTask.model(opts.target, "run"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("task target: a guarded step with a valid dynamic target still executes when its guard is false", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = targetWorkflow({
      name: "valid-dynamic-target",
      target: "${{ inputs.target }}",
      guard: "${{ false }}",
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (
      const _ of service.run(workflow.name, { inputs: { target: "writer" } })
    ) { /* drain */ }

    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    assertEquals(
      runs[0].getJob("consumer")?.getStep("consume")?.status,
      "succeeded",
    );
  });
});

Deno.test("task target: a guarded step whose target resolves to empty skips instead of killing the run", async () => {
  // the target is a plain inputs reference with no step-output dependency, so
  // only the guard condition defers it
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = targetWorkflow({
      name: "guarded-empty-target",
      target: "${{ inputs.target }}",
      guard: "${{ true }}",
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (
      const _ of service.run(workflow.name, { inputs: { target: "" } })
    ) { /* drain */ }

    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    assertEquals(runs.length, 1);
    assertEquals(runs[0].status, "succeeded");
    assertEquals(
      runs[0].getJob("writer")?.getStep("write")?.status,
      "succeeded",
    );
    assertEquals(
      runs[0].getJob("consumer")?.getStep("consume")?.status,
      "skipped",
    );
  });
});

Deno.test("task target: an unguarded step with an empty target still fails at run start", async () => {
  // Fail-fast is deliberately preserved. Deferral buys nothing for a step that
  // is going to run, and a mistyped target should surface before any work.
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = targetWorkflow({
      name: "unguarded-empty-target",
      target: "${{ inputs.target }}",
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    let error: string | undefined;
    try {
      for await (
        const _ of service.run(workflow.name, { inputs: { target: "" } })
      ) { /* drain */ }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    assertStringIncludes(
      error ?? "",
      "requires either modelIdOrName or modelType",
    );
    assertEquals(executor.executedSteps, []);
  });
});

Deno.test("task target: a guarded forEach step resolves its deferred target per expansion", async () => {
  // one deferred expression yields several values here: the target is a single
  // raw string shared by every expansion, resolved against each expansion's own
  // self context
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "guarded-foreach-target",
      inputs: {
        type: "object",
        properties: { targets: { type: "array" } },
      },
      jobs: [
        Job.create({
          name: "fan-out",
          steps: [
            Step.create({
              name: "run-${{ self.t }}",
              guard: "${{ false }}",
              task: StepTask.model("${{ self.t }}", "run"),
              forEach: { item: "t", in: "${{ inputs.targets }}" },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (
      const _ of service.run(workflow.name, {
        inputs: { targets: ["alpha", "beta"] },
      })
    ) { /* drain */ }

    assertEquals(executor.executedSteps.sort(), [
      "fan-out/run-alpha",
      "fan-out/run-beta",
    ]);
  });
});

Deno.test("task target: a deferred target survives --last-evaluated and resolves from cache", async () => {
  // A deferred target is persisted raw in the evaluated workflow. On a
  // --last-evaluated run, evaluation is skipped entirely, so the raw target has
  // to survive to step time and resolve there.
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = targetWorkflow({
      name: "last-evaluated-target",
      target: "${{ inputs.target }}",
      guard: "${{ false }}",
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    for await (
      const _ of service.run(workflow.name, { inputs: { target: "writer" } })
    ) { /* drain */ }
    for await (
      const _ of service.run(workflow.name, {
        inputs: { target: "writer" },
        lastEvaluated: true,
      })
    ) { /* drain */ }

    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    assertEquals(runs.length, 2);
    for (const run of runs) {
      assertEquals(
        run.getJob("consumer")?.getStep("consume")?.status,
        "succeeded",
      );
    }
  });
});

Deno.test("task target: a deferred target resolves after suspend and resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();

    const workflow = Workflow.create({
      name: "suspend-resume-target",
      inputs: {
        type: "object",
        properties: { target: { type: "string", default: "" } },
      },
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "consume",
              guard: "${{ false }}",
              task: StepTask.model("${{ inputs.target }}", "run"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const suspended = await service.execute(workflow.name, {
      inputs: { target: "writer" },
    });
    assertEquals(suspended.status, "suspended");

    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let resumed: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "completed") resumed = event.run;
    }

    assertEquals(resumed?.status, "succeeded");
    assertEquals(resumed?.getJob("j")?.getStep("consume")?.status, "succeeded");
    assertEquals(executor.executedSteps, ["j/consume"]);
  });
});

function childWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name,
        steps: [
          Step.create({ name: "announce", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
}

async function runWithChildren(
  tempDir: string,
  workflow: Workflow,
  inputs: Record<string, unknown> = {},
) {
  const workflowRepo = new InMemoryWorkflowRepository();
  const runRepo = new InMemoryWorkflowRunRepository();
  const executor = new MockStepExecutor();
  for (const name of ["child-a", "child-b"]) {
    await workflowRepo.save(childWorkflow(name));
  }
  await workflowRepo.save(workflow);

  const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    catalogStore,
  );
  const run = await service.execute(workflow.name, { inputs });
  return { run, executor };
}

Deno.test("workflow target: a guarded nested workflow step resolves its deferred target at step time", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guarded-workflow-target",
      inputs: {
        type: "object",
        properties: { child: { type: "string", default: "" } },
      },
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "dispatch",
              guard: "${{ false }}",
              task: StepTask.workflow("${{ inputs.child }}"),
            }),
          ],
        }),
      ],
    });

    const { run, executor } = await runWithChildren(tempDir, workflow, {
      child: "child-b",
    });

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps, ["child-b/announce"]);
  });
});

Deno.test("workflow target: a guarded nested workflow step with an empty target skips instead of killing the run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guarded-empty-workflow-target",
      inputs: {
        type: "object",
        properties: { child: { type: "string", default: "" } },
      },
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "dispatch",
              guard: "${{ true }}",
              task: StepTask.workflow("${{ inputs.child }}"),
            }),
          ],
        }),
      ],
    });

    const { run, executor } = await runWithChildren(tempDir, workflow, {
      child: "",
    });

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("j")?.getStep("dispatch")?.status, "skipped");
    assertEquals(executor.executedSteps, []);
  });
});

Deno.test("steps namespace: steps.* in task.inputs and a workflow target resolves at step time", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "steps-namespace-target",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({ name: "write", task: StepTask.model("m", "run") }),
            Step.create({
              name: "consume",
              task: StepTask.model("m", "run", {
                status: "${{ steps.write.status }}",
              }),
              dependsOn: [
                { step: "write", condition: TriggerCondition.succeeded() },
              ],
            }),
            Step.create({
              name: "dispatch",
              task: StepTask.workflow(
                "${{ steps.write.status == 'succeeded' ? 'child-b' : 'child-a' }}",
              ),
              dependsOn: [
                { step: "write", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });

    const { run, executor } = await runWithChildren(tempDir, workflow);

    assertEquals(run.status, "succeeded");
    assertEquals(executor.executedSteps.includes("j/consume"), true);
    assertEquals(executor.executedSteps.includes("child-b/announce"), true);
    assertEquals(executor.executedSteps.includes("child-a/announce"), false);
  });
});

class CountingStepExecutor implements StepExecutor {
  readonly calls = new Map<string, number>();
  readonly failing = new Set<string>();

  execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
    const key = `${ctx.jobName}/${ctx.stepName}`;
    const attempt = (this.calls.get(key) ?? 0) + 1;
    this.calls.set(key, attempt);
    if (this.failing.has(ctx.stepName) || this.failing.has(key)) {
      return Promise.reject(new Error(`${ctx.stepName} failed`));
    }
    return Promise.resolve({ step: ctx.stepName, attempt });
  }

  count(key: string): number {
    return this.calls.get(key) ?? 0;
  }
}

class SpyWorkflowRunRepository extends InMemoryWorkflowRunRepository {
  saves = 0;
  allowSaves = Infinity;
  readonly saved: WorkflowRunData[] = [];

  override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    this.saves++;
    this.saved.push(run.toData());
    if (this.saves > this.allowSaves) {
      return Promise.reject(new Error("datastore unavailable"));
    }
    return super.save(workflowId, run);
  }
}

function modelStep(
  name: string,
  opts: {
    dependsOn?: { step: string; condition: TriggerCondition }[];
    inputs?: Record<string, unknown>;
    guard?: string;
    forEach?: { item: string; in: string };
    concurrency?: number;
  } = {},
): Step {
  return Step.create({
    name,
    task: StepTask.model("test-model", "run", opts.inputs),
    dependsOn: opts.dependsOn,
    guard: opts.guard,
    forEach: opts.forEach,
    concurrency: opts.concurrency,
  });
}

function createRetryWorkflow(): Workflow {
  return Workflow.create({
    name: "retry-wf",
    jobs: [
      Job.create({
        name: "build",
        steps: [
          modelStep("compile"),
          modelStep("test", {
            dependsOn: [{
              step: "compile",
              condition: TriggerCondition.succeeded(),
            }],
          }),
          modelStep("cleanup", {
            dependsOn: [{
              step: "compile",
              condition: TriggerCondition.completed(),
            }],
          }),
        ],
      }),
      Job.create({
        name: "deploy",
        dependsOn: [{ job: "build", condition: TriggerCondition.succeeded() }],
        steps: [modelStep("push")],
      }),
      Job.create({ name: "docs", steps: [modelStep("publish")] }),
    ],
  });
}

async function setupRetry(
  tempDir: string,
  workflow: Workflow,
  tracker?: RunTrackerRepository,
  executor = new CountingStepExecutor(),
  runRepo = new SpyWorkflowRunRepository(),
) {
  const workflowRepo = new InMemoryWorkflowRepository();
  await workflowRepo.save(workflow);
  const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    catalogStore,
    undefined,
    undefined,
    undefined,
    undefined,
    tracker,
  );
  return { workflowRepo, runRepo, executor, service };
}

async function drainResume(
  service: WorkflowExecutionService,
  workflowName: string,
  runId: string,
  options?: Parameters<WorkflowExecutionService["resume"]>[2],
): Promise<WorkflowRun | undefined> {
  let completed: WorkflowRun | undefined;
  for await (const event of service.resume(workflowName, runId, options)) {
    if (event.kind === "completed") completed = event.run;
  }
  return completed;
}

Deno.test("resume: retries the failed steps of a failed run without fromStep", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");

    const failed = await service.execute(workflow.name);
    assertEquals(failed.status, "failed");
    const build = failed.getJob("build")!;
    assertEquals(build.getStep("test")!.status, "skipped");
    assertEquals(build.getStep("cleanup")!.status, "succeeded");
    assertEquals(failed.getJob("deploy")!.status, "skipped");
    assertEquals(failed.getJob("docs")!.status, "succeeded");
    const startedAt = failed.startedAt!.toISOString();
    const publishOutput = failed.getJob("docs")!.getStep("publish")!.toData();

    executor.failing.clear();
    const retried = await drainResume(service, workflow.name, failed.id);

    assertEquals(retried?.id, failed.id);
    assertEquals(retried?.status, "succeeded");
    assertEquals(retried?.startedAt?.toISOString(), startedAt);
    assertEquals(executor.count("build/compile"), 2);
    assertEquals(executor.count("build/test"), 1);
    assertEquals(executor.count("build/cleanup"), 2);
    assertEquals(executor.count("deploy/push"), 1);
    assertEquals(executor.count("docs/publish"), 1);
    const stored = await runRepo.findById(workflow.id, failed.id);
    assertEquals(stored?.status, "succeeded");
    assertEquals(
      stored?.getJob("docs")?.getStep("publish")?.toData(),
      publishOutput,
    );
  });
});

Deno.test("resume: retries parallel failures in several jobs in one resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "parallel-wf",
      jobs: [
        Job.create({ name: "a", steps: [modelStep("step-a")] }),
        Job.create({ name: "b", steps: [modelStep("step-b")] }),
        Job.create({ name: "c", steps: [modelStep("step-c")] }),
      ],
    });
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("step-a");
    executor.failing.add("step-b");

    const failed = await service.execute(workflow.name);
    assertEquals(failed.status, "failed");

    executor.failing.clear();
    const retried = await drainResume(service, workflow.name, failed.id);

    assertEquals(retried?.status, "succeeded");
    assertEquals(executor.count("a/step-a"), 2);
    assertEquals(executor.count("b/step-b"), 2);
    assertEquals(executor.count("c/step-c"), 1);
  });
});

Deno.test("resume: retry re-runs every iteration of a failed forEach template", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "each-wf",
      jobs: [
        Job.create({
          name: "plates",
          steps: [
            Step.create({
              name: "read-${{ self.plate }}",
              task: StepTask.model("test-model", "run"),
              forEach: { item: "plate", in: "${{ inputs.plates }}" },
            }),
          ],
        }),
      ],
    });
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("read-b");

    const failed = await service.execute(workflow.name, {
      inputs: { plates: ["a", "b", "c"] },
    });
    assertEquals(failed.status, "failed");

    executor.failing.clear();
    const retried = await drainResume(service, workflow.name, failed.id);

    assertEquals(retried?.status, "succeeded");
    assertEquals(executor.count("plates/read-a"), 2);
    assertEquals(executor.count("plates/read-b"), 2);
    assertEquals(executor.count("plates/read-c"), 2);
  });
});

Deno.test("resume: a guard still decides whether a reset step runs on retry", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guard-retry-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("compile"),
            modelStep("announce", {
              dependsOn: [{
                step: "compile",
                condition: TriggerCondition.completed(),
              }],
              guard: "${{ inputs.?quiet.orValue(false) == true }}",
            }),
          ],
        }),
      ],
    });
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");

    const failed = await service.execute(workflow.name, { inputs: {} });
    assertEquals(failed.status, "failed");
    assertEquals(
      failed.getJob("main")!.getStep("announce")!.status,
      "succeeded",
    );

    executor.failing.clear();
    const retried = await drainResume(service, workflow.name, failed.id, {
      inputs: { quiet: true },
    });

    assertEquals(retried?.status, "succeeded");
    assertEquals(executor.count("main/announce"), 1);
    const announce = retried!.getJob("main")!.getStep("announce")!;
    assertEquals(announce.status, "skipped");
    assertEquals(announce.output, undefined);
  });
});

const EACH_TARGET = { item: "target", in: "${{ inputs.targets }}" };
const TARGETS = { targets: ["a", "b"] };

function rollbackWorkflow(guard?: string): Workflow {
  const onFailure = [{ step: "deploy", condition: TriggerCondition.failed() }];
  return Workflow.create({
    name: "rollback-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          modelStep("deploy"),
          modelStep("rollback-plain", { dependsOn: onFailure }),
          modelStep("rollback", {
            dependsOn: onFailure,
            forEach: EACH_TARGET,
            guard,
          }),
        ],
      }),
    ],
  });
}

function assertDependencySkipped(
  run: WorkflowRun,
  stepNames: string[],
): void {
  for (const name of stepNames) {
    const step = run.getJob("main")!.getStep(name)!;
    assertEquals(step.status, "skipped", name);
    assertEquals(step.skipReason?.kind, "dependency", name);
  }
}

Deno.test("forEach dependsOn: a failed-gated forEach step skips every iteration when its dependency succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = rollbackWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow);

    const run = await service.execute(workflow.name, { inputs: TARGETS });

    assertEquals(run.status, "succeeded");
    assertDependencySkipped(run, [
      "rollback-plain",
      "rollback-a",
      "rollback-b",
    ]);
    assertEquals(executor.count("main/rollback-a"), 0);
    assertEquals(executor.count("main/rollback-b"), 0);
  });
});

Deno.test("forEach dependsOn: a failed-gated forEach step runs every iteration when its dependency fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = rollbackWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("deploy");

    const run = await service.execute(workflow.name, { inputs: TARGETS });

    assertEquals(run.status, "failed");
    const main = run.getJob("main")!;
    assertEquals(main.getStep("rollback-a")!.status, "succeeded");
    assertEquals(main.getStep("rollback-b")!.status, "succeeded");
    assertEquals(executor.count("main/rollback-a"), 1);
    assertEquals(executor.count("main/rollback-b"), 1);
  });
});

Deno.test("forEach dependsOn: a succeeded-gated forEach step skips every iteration when its dependency fails", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "precheck-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("precheck"),
            modelStep("apply", {
              dependsOn: [{
                step: "precheck",
                condition: TriggerCondition.succeeded(),
              }],
              forEach: EACH_TARGET,
            }),
          ],
        }),
      ],
    });
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("precheck");

    const run = await service.execute(workflow.name, { inputs: TARGETS });

    assertEquals(run.status, "failed");
    assertDependencySkipped(run, ["apply-a", "apply-b"]);
    assertEquals(executor.count("main/apply-a"), 0);
    assertEquals(executor.count("main/apply-b"), 0);
  });
});

Deno.test("forEach dependsOn: a forEach step gated on another forEach step sees its aggregated status", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "each-on-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("build", { forEach: EACH_TARGET }),
            modelStep("ship", {
              dependsOn: [{
                step: "build",
                condition: TriggerCondition.succeeded(),
              }],
              forEach: EACH_TARGET,
            }),
            modelStep("rollback", {
              dependsOn: [{
                step: "build",
                condition: TriggerCondition.failed(),
              }],
              forEach: EACH_TARGET,
            }),
          ],
        }),
      ],
    });
    const { executor, service } = await setupRetry(tempDir, workflow);

    const run = await service.execute(workflow.name, { inputs: TARGETS });

    assertEquals(run.status, "succeeded");
    const main = run.getJob("main")!;
    assertEquals(main.getStep("ship-a")!.status, "succeeded");
    assertEquals(main.getStep("ship-b")!.status, "succeeded");
    assertDependencySkipped(run, ["rollback-a", "rollback-b"]);
    assertEquals(executor.count("main/rollback-a"), 0);
    assertEquals(executor.count("main/rollback-b"), 0);
  });
});

Deno.test("forEach dependsOn: a skipped iteration's event names its template and index", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = rollbackWorkflow();
    const { service } = await setupRetry(tempDir, workflow);

    const skipped: Extract<WorkflowExecutionEvent, { kind: "step_skipped" }>[] =
      [];
    for await (const event of service.run(workflow.name, { inputs: TARGETS })) {
      if (event.kind === "step_skipped" && event.forEachTemplate) {
        skipped.push(event);
      }
    }
    skipped.sort((a, b) => (a.forEachIndex ?? 0) - (b.forEachIndex ?? 0));

    assertEquals(skipped, [
      {
        kind: "step_skipped",
        jobId: "main",
        stepId: "rollback-a",
        reason: "dependency",
        forEachTemplate: "rollback",
        forEachIndex: 0,
      },
      {
        kind: "step_skipped",
        jobId: "main",
        stepId: "rollback-b",
        reason: "dependency",
        forEachTemplate: "rollback",
        forEachIndex: 1,
      },
    ]);
  });
});

Deno.test("forEach dependsOn: an iteration's unmet condition skips it before its guard is evaluated", async () => {
  await withTempDir(async (tempDir) => {
    // A truthy guard would skip as "guarded" if it were evaluated first.
    const workflow = rollbackWorkflow("${{ true }}");
    const { service } = await setupRetry(tempDir, workflow);

    const run = await service.execute(workflow.name, { inputs: TARGETS });

    assertEquals(run.status, "succeeded");
    assertDependencySkipped(run, ["rollback-a", "rollback-b"]);
  });
});

Deno.test("forEach dependsOn: a retry re-checks the condition of reset iterations", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = rollbackWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("deploy");

    const failed = await service.execute(workflow.name, { inputs: TARGETS });
    assertEquals(failed.status, "failed");
    assertEquals(
      failed.getJob("main")!.getStep("rollback-a")!.status,
      "succeeded",
    );

    executor.failing.clear();
    const retried = await drainResume(service, workflow.name, failed.id);

    assertEquals(retried?.status, "succeeded");
    assertEquals(executor.count("main/deploy"), 2);
    assertDependencySkipped(retried!, [
      "rollback-plain",
      "rollback-a",
      "rollback-b",
    ]);
    assertEquals(executor.count("main/rollback-a"), 1);
    assertEquals(executor.count("main/rollback-b"), 1);
  });
});

Deno.test("resume: refuses an ineligible failed run without saving or running anything", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    failed.getJob("build")!.getStep("test")!.resetToPending();
    const before = JSON.stringify(failed.toData());
    const saves = runRepo.saves;
    const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id),
      Error,
      `Step "test" in job "build" is pending`,
    );

    assertEquals(runRepo.saves, saves);
    assertEquals(JSON.stringify(failed.toData()), before);
    assertEquals(
      [...executor.calls.values()].reduce((a, b) => a + b, 0),
      calls,
    );
  });
});

Deno.test("resume: takes the run over under its claim and holds none while steps run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    executor.failing.clear();
    const totalCalls = () =>
      [...executor.calls.values()].reduce((a, b) => a + b, 0);
    const callsBefore = totalCalls();
    const savesBefore = runRepo.saves;

    const claimed: string[] = [];
    let savesWhenReleased = -1;
    let callsWhenReleased = -1;
    let statusWhenReleased: string | undefined;
    service.runClaims = {
      withClaim: async (runId, fn) => {
        claimed.push(runId);
        const result = await fn();
        savesWhenReleased = runRepo.saves;
        callsWhenReleased = totalCalls();
        statusWhenReleased = (await runRepo.findById(workflow.id, failed.id))
          ?.status;
        return result;
      },
    };

    const retried = await drainResume(service, workflow.name, failed.id);

    assertEquals(retried?.status, "succeeded");
    assertEquals(claimed, [failed.id]);
    assertEquals(savesWhenReleased, savesBefore + 1);
    assertEquals(statusWhenReleased, "running");
    assertEquals(callsWhenReleased, callsBefore);
    assertEquals(totalCalls() > callsBefore, true);
  });
});

Deno.test("resume: refuses a run cancelled before the claim was taken, without saving or running anything", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    executor.failing.clear();
    const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

    let savesAfterCancel = -1;
    service.runClaims = {
      withClaim: async (_runId, fn) => {
        await runRepo.save(
          workflow.id,
          WorkflowRun.fromData({ ...failed.toData(), status: "cancelled" }),
        );
        savesAfterCancel = runRepo.saves;
        return await fn();
      },
    };

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id),
      Error,
      "is not suspended or failed (status: cancelled)",
    );

    assertEquals(runRepo.saves, savesAfterCancel);
    assertEquals(
      (await runRepo.findById(workflow.id, failed.id))?.status,
      "cancelled",
    );
    assertEquals(
      [...executor.calls.values()].reduce((a, b) => a + b, 0),
      calls,
    );
  });
});

Deno.test("resume: suspendedOnly refuses a failed run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    const saves = runRepo.saves;

    const error = await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, { suspendedOnly: true }),
      RunNotSuspendedError,
      `Run ${failed.id} is not suspended (status: failed)`,
    );
    assertStringIncludes(
      error.message,
      `Retry it with 'swamp workflow resume retry-wf --run ${failed.id}'.`,
    );
    assertEquals(runRepo.saves, saves);
    assertEquals(failed.status, "failed");
  });
});

Deno.test("resume: refuses a succeeded run and names the next action", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { service } = await setupRetry(tempDir, workflow);
    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");

    const error = await assertRejects(
      () => drainResume(service, workflow.name, run.id),
      Error,
      "is not suspended or failed (status: succeeded)",
    );
    assertStringIncludes(error.message, "swamp workflow history retry-wf");
  });
});

Deno.test("resume: hands the tracker row to the resuming process", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createRetryWorkflow();
    const { executor, service } = await setupRetry(
      tempDir,
      workflow,
      tracker,
    );
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);

    const registered = tracker.registrations.length;

    executor.failing.clear();
    await drainResume(service, workflow.name, failed.id);

    assertEquals(tracker.reactivations, [
      {
        runId: failed.id,
        pid: Deno.pid,
        hostname: hostname(),
        instanceId: undefined,
      },
    ]);
    assertEquals(tracker.registrations.length, registered);
    assertEquals(tracker.completions, [
      { runId: failed.id, status: "failed" },
      { runId: failed.id, status: "completed" },
    ]);
  });
});

async function seedForeignOwner(
  runRepo: WorkflowRunRepository,
  workflow: Workflow,
  run: WorkflowRun,
  instanceId?: string,
): Promise<void> {
  const data = { ...run.toData(), pid: Deno.pid + 1 };
  if (instanceId) data.instanceId = instanceId;
  await runRepo.save(workflow.id, WorkflowRun.fromData(data));
}

Deno.test("resume: the first save names the resuming process as owner", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    await seedForeignOwner(runRepo, workflow, failed, "serve-a");
    const saves = runRepo.saved.length;

    executor.failing.clear();
    await drainResume(service, workflow.name, failed.id);

    const first = runRepo.saved[saves];
    assertEquals(first.status, "running");
    assertEquals(first.pid, Deno.pid);
    assertEquals(first.instanceId, undefined);
    assertEquals(first.ownerBeforeResume, {
      pid: Deno.pid + 1,
      instanceId: "serve-a",
    });
    const stored = (await runRepo.findById(workflow.id, failed.id))!.toData();
    assertEquals(stored.status, "succeeded");
    assertEquals(stored.pid, Deno.pid + 1);
    assertEquals(stored.instanceId, "serve-a");
    assertEquals(stored.ownerBeforeResume, undefined);
  });
});

Deno.test("resume: records the serve instance id driving the resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(true);
    const { runRepo, service } = await setupRetry(tempDir, workflow);
    const suspended = await service.execute(workflow.name, {
      inputs: { n: 1 },
    });
    assertEquals(suspended.status, "suspended");
    suspended.getJob("main")!.getStep("gate")!.succeed();
    await seedForeignOwner(runRepo, workflow, suspended);
    const saves = runRepo.saved.length;

    await drainResume(service, workflow.name, suspended.id, {
      instanceId: "serve-b",
    });

    const first = runRepo.saved[saves];
    assertEquals(first.status, "running");
    assertEquals(first.pid, Deno.pid);
    assertEquals(first.instanceId, "serve-b");
  });
});

Deno.test("resume: a failed resume restores the original owner", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(false);
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });
    await seedForeignOwner(runRepo, workflow, failed, "serve-a");

    executor.failing.clear();
    await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { bad: "x" },
          instanceId: "serve-b",
        }),
      Error,
      "no such overload",
    );

    const stored = await runRepo.findById(workflow.id, failed.id);
    assertEquals(stored?.status, "failed");
    assertEquals(stored?.pid, Deno.pid + 1);
    assertEquals(stored?.instanceId, "serve-a");
  });
});

Deno.test("resume: passes the serve instance id to the tracker hand-off", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createRetryWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    const registered = tracker.registrations.length;

    executor.failing.clear();
    await drainResume(service, workflow.name, failed.id, {
      instanceId: "serve-b",
    });

    assertEquals(tracker.reactivations.map((r) => r.instanceId), [
      "serve-b",
    ]);
    assertEquals(tracker.registrations.length, registered);
  });
});

Deno.test("resume: registers a tracker row that retention purged", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createRetryWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    tracker.reactivateResult = false;
    const registered = tracker.registrations.length;

    executor.failing.clear();
    await drainResume(service, workflow.name, failed.id, {
      instanceId: "serve-b",
    });

    assertEquals(tracker.registrations.length, registered + 1);
    const row = tracker.registrations[registered];
    assertEquals(row.id, failed.id);
    assertEquals(row.runKind, "workflow");
    assertEquals(row.workflowName, workflow.name);
    assertEquals(row.pid, Deno.pid);
    assertEquals(row.hostname, hostname());
    assertEquals(row.status, "running");
    assertEquals(row.instanceId, "serve-b");
  });
});

Deno.test("resume: leaves an existing tracker row it cannot hand over", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createRetryWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    tracker.reactivateResult = false;
    tracker.existingRow = ActiveRun.createWorkflowRun({
      id: failed.id,
      workflowName: workflow.name,
      pid: 1234,
      hostname: "other-host",
    });
    const registered = tracker.registrations.length;

    executor.failing.clear();
    await drainResume(service, workflow.name, failed.id);

    assertEquals(tracker.registrations.length, registered);
  });
});

Deno.test("resume: hands the tracker row over before it yields started", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createRetryWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);

    executor.failing.clear();
    const events = service.resume(workflow.name, failed.id);
    try {
      assertEquals((await events.next()).value?.kind, "started");
      assertEquals(tracker.reactivations.length, 1);
    } finally {
      await events.return(undefined);
    }
  });
});

for (const failing of ["reactivate", "register"] as const) {
  Deno.test(`resume: a tracker ${failing} failure does not fail the resume`, async () => {
    await withTempDir(async (tempDir) => {
      const tracker = new RecordingRunTracker();
      const workflow = createRetryWorkflow();
      const { runRepo, executor, service } = await setupRetry(
        tempDir,
        workflow,
        tracker,
      );
      executor.failing.add("compile");
      const failed = await service.execute(workflow.name);
      const error = new Error("database is locked");
      if (failing === "reactivate") tracker.reactivateError = error;
      else {
        tracker.reactivateResult = false;
        tracker.registerError = error;
      }

      executor.failing.clear();
      const completed = await drainResume(service, workflow.name, failed.id);

      assertEquals(completed?.status, "succeeded");
      const stored = await runRepo.findById(workflow.id, failed.id);
      assertEquals(stored?.status, "succeeded");
    });
  });
}

for (const purged of [false, true]) {
  const row = purged ? "a row it registered" : "the row it took over";
  Deno.test(`resume: a failed resume hands back ${row} as failed`, async () => {
    await withTempDir(async (tempDir) => {
      const tracker = new RecordingRunTracker();
      const workflow = createArithmeticWorkflow(false);
      const { executor, service } = await setupRetry(
        tempDir,
        workflow,
        tracker,
      );
      executor.failing.add("compute");
      const failed = await service.execute(workflow.name, {
        inputs: { n: 1 },
      });
      tracker.reactivateResult = !purged;
      tracker.existingRow = purged ? null : ActiveRun.fromData({
        ...ActiveRun.createWorkflowRun({
          id: failed.id,
          workflowName: workflow.name,
          pid: 1234,
          hostname: "other-host",
        }).toData(),
        status: "failed",
      });
      const completions = tracker.completions.length;

      executor.failing.clear();
      await assertRejects(
        () =>
          drainResume(service, workflow.name, failed.id, {
            inputs: { bad: "x" },
          }),
        Error,
        "no such overload",
      );

      assertEquals(tracker.completions.slice(completions), [
        { runId: failed.id, status: "failed" },
      ]);
    });
  });
}

Deno.test("resume: a failed resume hands a settled row back with its reason (swamp-club#2917)", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createArithmeticWorkflow(false);
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });
    tracker.existingRow = ActiveRun.fromData({
      ...ActiveRun.createWorkflowRun({
        id: failed.id,
        workflowName: workflow.name,
        pid: 1234,
        hostname: hostname(),
      }).toData(),
      status: "interrupted",
      settled: true,
      cancelReason: "owner_process_dead",
    });
    const completions = tracker.completions.length;

    executor.failing.clear();
    await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    assertEquals(tracker.completions.slice(completions), [
      { runId: failed.id, status: "interrupted" },
    ]);
    assertEquals(tracker.completionReasons.slice(completions), [
      "owner_process_dead",
    ]);
  });
});

Deno.test("resume: a failed resume of a suspended run hands a registered row back as suspended", async () => {
  await withTempDir(async (tempDir) => {
    const tracker = new RecordingRunTracker();
    const workflow = createArithmeticWorkflow(true);
    const { runRepo, service } = await setupRetry(tempDir, workflow, tracker);
    const suspended = await service.execute(workflow.name, {
      inputs: { n: 1 },
    });
    suspended.getJob("main")!.getStep("gate")!.succeed();
    await runRepo.save(workflow.id, suspended);
    tracker.reactivateResult = false;
    const completions = tracker.completions.length;

    await assertRejects(
      () =>
        drainResume(service, workflow.name, suspended.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    assertEquals(tracker.completions.slice(completions), [
      { runId: suspended.id, status: "suspended" },
    ]);
  });
});

/**
 * wrapping setInterval is safe because test files run in their own workers and
 * tests within a file run in turn
 */
async function withHeartbeatWatch(
  fn: (running: () => number) => Promise<void>,
): Promise<void> {
  type IntervalId = ReturnType<typeof setInterval>;
  const active = new Set<IntervalId>();
  const set = globalThis.setInterval;
  const clear = globalThis.clearInterval;
  const watchedSet = (handler: () => void, timeout?: number): IntervalId => {
    const id = set(handler, timeout);
    if (timeout === 30_000) active.add(id);
    return id;
  };
  const watchedClear = (id?: IntervalId): void => {
    if (id !== undefined) active.delete(id);
    clear(id);
  };
  globalThis.setInterval = watchedSet as unknown as typeof setInterval;
  globalThis.clearInterval = watchedClear as typeof clearInterval;
  try {
    await fn(() => active.size);
  } finally {
    globalThis.setInterval = set;
    globalThis.clearInterval = clear;
    for (const id of active) clear(id);
  }
}

Deno.test("resume: the heartbeat runs from the tracker hand-over and stops when the resume ends", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(false);
    const tracker = new RecordingRunTracker();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });
    executor.failing.clear();

    await withHeartbeatWatch(async (running) => {
      const events = service.resume(workflow.name, failed.id);
      try {
        assertEquals((await events.next()).value?.kind, "started");
        assertEquals(running(), 1);
        let next: IteratorResult<unknown>;
        do {
          next = await events.next();
        } while (!next.done);
      } finally {
        await events.return(undefined);
      }
      assertEquals(running(), 0);
    });
  });
});

Deno.test("resume: a resume that fails before execution stops the heartbeat", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(false);
    const tracker = new RecordingRunTracker();
    const { executor, service } = await setupRetry(tempDir, workflow, tracker);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });

    await withHeartbeatWatch(async (running) => {
      await assertRejects(
        () =>
          drainResume(service, workflow.name, failed.id, {
            inputs: { bad: "x" },
          }),
        Error,
        "no such overload",
      );
      assertEquals(running(), 0);
    });
  });
});

function createArithmeticWorkflow(withGate: boolean): Workflow {
  const steps = [
    modelStep("compute", {
      inputs: { value: "${{ inputs.n + inputs.?bad.orValue(0) }}" },
      dependsOn: withGate
        ? [{ step: "gate", condition: TriggerCondition.succeeded() }]
        : [],
    }),
  ];
  if (withGate) {
    steps.unshift(
      Step.create({ name: "gate", task: StepTask.manualApproval("ok?") }),
    );
  }
  return Workflow.create({
    name: withGate ? "gated-arith-wf" : "arith-wf",
    jobs: [Job.create({ name: "main", steps })],
  });
}

Deno.test("resume: restores a failed run when evaluation fails before execution", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(false);
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });
    assertEquals(failed.status, "failed");
    const before = failed.toData();

    executor.failing.clear();
    await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    const stored = await runRepo.findById(workflow.id, failed.id);
    assertEquals(stored?.status, "failed");
    assertEquals(stored?.toData(), before);
    assertEquals(executor.count("main/compute"), 1);
  });
});

Deno.test("resume: restores a suspended run when evaluation fails before execution", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(true);
    const { runRepo, service } = await setupRetry(tempDir, workflow);
    const suspended = await service.execute(workflow.name, {
      inputs: { n: 1 },
    });
    assertEquals(suspended.status, "suspended");
    suspended.getJob("main")!.getStep("gate")!.succeed();
    await runRepo.save(workflow.id, suspended);
    const before = suspended.toData();

    await assertRejects(
      () =>
        drainResume(service, workflow.name, suspended.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    const stored = await runRepo.findById(workflow.id, suspended.id);
    assertEquals(stored?.status, "suspended");
    assertEquals(stored?.toData(), before);
  });
});

Deno.test("resume: a failed preparation does not restore over a run cancelled meanwhile", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(true);
    const { runRepo, service } = await setupRetry(tempDir, workflow);
    const suspended = await service.execute(workflow.name, {
      inputs: { n: 1 },
    });
    suspended.getJob("main")!.getStep("gate")!.succeed();
    await runRepo.save(workflow.id, suspended);

    const claimed: string[] = [];
    service.runClaims = {
      withClaim: async (runId, fn) => {
        claimed.push(runId);
        if (claimed.length === 2) {
          await runRepo.save(
            workflow.id,
            WorkflowRun.fromData({
              ...suspended.toData(),
              status: "cancelled",
            }),
          );
        }
        return await fn();
      },
    };

    await assertRejects(
      () =>
        drainResume(service, workflow.name, suspended.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    assertEquals(claimed, [suspended.id, suspended.id]);
    const stored = await runRepo.findById(workflow.id, suspended.id);
    assertEquals(stored?.status, "cancelled");
  });
});

Deno.test("resume: a failing restore still rethrows the original error", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(false);
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("compute");
    const failed = await service.execute(workflow.name, { inputs: { n: 1 } });
    runRepo.allowSaves = runRepo.saves + 1;

    await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );
  });
});

function greetingWorkflow(message: string, id?: string): Workflow {
  return Workflow.create({
    id,
    name: "recover-greeting",
    inputs: {
      properties: { greeting: { type: "string" } },
      required: ["greeting"],
    },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "greet",
            task: StepTask.modelMethod("some-model", "run", { message }),
          }),
        ],
      }),
    ],
  });
}

/**
 * rewinds a completed run to mid-step because interrupt returns early on a
 * succeeded run
 */
function interruptMidStep(run: WorkflowRun): WorkflowRun {
  const data = run.toData();
  const job = data.jobs[0];
  const step = job.steps[0];
  data.status = "running";
  data.completedAt = undefined;
  job.status = "running";
  job.completedAt = undefined;
  step.status = "running";
  step.completedAt = undefined;
  step.output = undefined;
  const rewound = WorkflowRun.fromData(data);
  rewound.interrupt("server_crash");
  return rewound;
}

Deno.test("WorkflowExecutionService.run: definition fingerprint lets recovery match a workflow with an inputs expression", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = greetingWorkflow("${{ inputs.greeting }}");
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { greeting: "howdy" },
    });

    assertEquals(run.status, "succeeded");
    const definitionFingerprint = await computeWorkflowFingerprint(workflow);
    assertEquals(run.runPlan?.definitionFingerprint, definitionFingerprint);
    assertNotEquals(run.runPlan?.fingerprint, definitionFingerprint);

    const interrupted = interruptMidStep(run);
    const unchanged = await assessRecoveryForRun(workflow, interrupted);
    assertEquals(unchanged.fingerprintMismatch, false);
    assertEquals(unchanged.unguardedSteps, ["greet"]);

    const edited = greetingWorkflow(
      "${{ inputs.greeting }} again",
      workflow.id,
    );
    const drifted = await assessRecoveryForRun(edited, interrupted);
    assertEquals(drifted.fingerprintMismatch, true);
  });
});

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (const entry of walk(root, { includeDirs: false })) {
      files.push(relative(root, entry.path));
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return files.sort();
}

function externalDatastore(
  repoDir: string,
  datastoreDir: string,
): DefaultDatastorePathResolver {
  return new DefaultDatastorePathResolver(repoDir, {
    type: "filesystem",
    path: datastoreDir,
  });
}

function serviceWithResolver(
  workflowRepo: WorkflowRepository,
  runRepo: WorkflowRunRepository,
  repoDir: string,
  executor: StepExecutor,
  catalogStore: CatalogStore,
  datastoreResolver: DefaultDatastorePathResolver,
): WorkflowExecutionService {
  return new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    repoDir,
    executor,
    undefined,
    catalogStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    datastoreResolver,
  );
}

Deno.test("WorkflowExecutionService: passes the datastore resolver to step, guard model.method() and child workflow contexts (swamp-club#2381)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const resolvers = new Map<string, unknown>();
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        resolvers.set(ctx.stepName, ctx.datastoreResolver);
        // A null guard result lets the guarded step run as well.
        return Promise.resolve(
          ctx.stepName.startsWith("__guard_") ? null : { executed: true },
        );
      },
    };
    await workflowRepo.save(Workflow.create({
      name: "child",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "child-step",
          task: StepTask.modelMethod("some-model", "run"),
        })],
      })],
    }));
    const parent = Workflow.create({
      name: "parent",
      jobs: [Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "guarded",
            task: StepTask.modelMethod("some-model", "run"),
            guard: '${{ model.method("infra", "exists") }}',
          }),
          Step.create({
            name: "call-child",
            task: StepTask.workflow("child"),
          }),
        ],
      })],
    });
    await workflowRepo.save(parent);

    const resolver = externalDatastore(tempDir, join(tempDir, "external-ds"));
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const run = await serviceWithResolver(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        catalogStore,
        resolver,
      ).execute(parent.name);
      assertEquals(run.status, "succeeded");
    } finally {
      catalogStore.close();
    }

    assertEquals([...resolvers.keys()].sort(), [
      "__guard_guarded",
      "child-step",
      "guarded",
    ]);
    for (const [stepName, seen] of resolvers) {
      assertEquals(seen === resolver, true, `${stepName} lost the resolver`);
    }
  });
});

Deno.test("guard: a model.method() call in a run with no signal gets no fallback timer (swamp-club#2922)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    let guardSignal: AbortSignal | undefined;
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        if (ctx.stepName.startsWith("__guard_")) guardSignal = ctx.signal;
        return Promise.resolve(
          ctx.stepName.startsWith("__guard_") ? null : { executed: true },
        );
      },
    };
    const workflow = Workflow.create({
      name: "guarded-wf",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "guarded",
          task: StepTask.modelMethod("some-model", "run"),
          guard: '${{ model.method("infra", "exists") }}',
        })],
      })],
    });
    await workflowRepo.save(workflow);

    // A timer-backed signal looks like any other until it fires, so count
    // the timers the run asks for instead of waiting one out.
    const timeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => {
      timeouts.push(ms);
      return originalTimeout.call(AbortSignal, ms);
    };
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const run = await new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
      ).execute(workflow.name);
      assertEquals(run.status, "succeeded");
    } finally {
      AbortSignal.timeout = originalTimeout;
      catalogStore.close();
    }

    assertExists(guardSignal);
    assertEquals(guardSignal.aborted, false);
    assertEquals(timeouts, []);
  });
});

Deno.test("WorkflowExecutionService: saves and replays evaluated workflows through the datastore resolver (swamp-club#2381)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const datastoreDir = join(tempDir, "external-ds");
    const resolver = externalDatastore(tempDir, datastoreDir);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = serviceWithResolver(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        catalogStore,
        resolver,
      );
      const run = await service.execute(workflow.name);
      assertEquals(run.status, "succeeded");

      const evaluated = await listFiles(
        join(datastoreDir, "workflows-evaluated"),
      );
      assertEquals(evaluated.length, 2, JSON.stringify(evaluated));
      assertEquals(
        evaluated.includes(join("runs", run.id, "evaluated-workflow.yaml")),
        true,
        JSON.stringify(evaluated),
      );
      assertEquals(
        await listFiles(join(tempDir, ".swamp", "workflows-evaluated")),
        [],
      );

      // Nothing repo-local exists, so a replay must read the datastore copy.
      const replay = await service.execute(workflow.name, {
        lastEvaluated: true,
      });
      assertEquals(replay.status, "succeeded");
    } finally {
      catalogStore.close();
    }
  });
});

async function registerRecordingModel(
  received: unknown[],
): Promise<ModelType> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-2381/routing-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      run: {
        description: "records its arguments",
        arguments: z.object({ value: z.string() }),
        execute: (args: { value: string }) => {
          received.push(args);
          return Promise.resolve({});
        },
      },
    },
  });
  return modelType;
}

function recordingDefinition(name: string, modelType: ModelType): Definition {
  return Definition.create({
    name,
    type: modelType.normalized,
    methods: { run: { arguments: { value: "routed" } } },
  });
}

async function executeStep(
  tempDir: string,
  catalogStore: CatalogStore,
  modelName: string,
  datastoreResolver?: DefaultDatastorePathResolver,
): Promise<void> {
  const step = Step.create({
    name: "step",
    task: StepTask.model(modelName, "run"),
  });
  await new DefaultStepExecutor().execute(step, {
    sensitiveValues: new RunSensitiveValues(),
    workflowId: createWorkflowId(crypto.randomUUID()),
    workflowRunId: crypto.randomUUID(),
    workflowName: "wf",
    jobName: "job",
    stepName: "step",
    repoDir: tempDir,
    signal: new AbortController().signal,
    step,
    catalogStore,
    datastoreResolver,
    authoredExpressions: new Set(),
  });
}

Deno.test("DefaultStepExecutor: writes outputs and evaluated definitions through the datastore resolver (swamp-club#2381)", async () => {
  const received: unknown[] = [];
  const modelType = await registerRecordingModel(received);
  await withTempDir(async (tempDir) => {
    const datastoreDir = join(tempDir, "external-ds");
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      await new YamlDefinitionRepository(tempDir).save(
        modelType,
        recordingDefinition("routed", modelType),
      );
      await executeStep(
        tempDir,
        catalogStore,
        "routed",
        externalDatastore(tempDir, datastoreDir),
      );
    } finally {
      catalogStore.close();
    }

    assertEquals(received, [{ value: "routed" }]);
    const outputs = await listFiles(join(datastoreDir, "outputs"));
    assertEquals(
      outputs.filter((f) => f.endsWith(".yaml")).length,
      1,
      JSON.stringify(outputs),
    );
    assertEquals(
      (await listFiles(join(datastoreDir, "definitions-evaluated"))).length,
      1,
    );
    for (const subdir of ["outputs", "definitions-evaluated"]) {
      assertEquals(
        (await listFiles(join(tempDir, ".swamp", subdir)))
          .filter((f) => f.endsWith(".yaml")),
        [],
        `${subdir} leaked into the repo-local .swamp`,
      );
    }
  });
});

Deno.test("DefaultStepExecutor: finds a definition that exists only in the datastore's auto-definitions (swamp-club#2381)", async () => {
  const received: unknown[] = [];
  const modelType = await registerRecordingModel(received);
  await withTempDir(async (tempDir) => {
    const resolver = externalDatastore(tempDir, join(tempDir, "external-ds"));
    await new YamlDefinitionRepository(
      tempDir,
      undefined,
      resolver.resolvePath("auto-definitions"),
      false,
    ).save(modelType, recordingDefinition("auto-routed", modelType));
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      await executeStep(tempDir, catalogStore, "auto-routed", resolver);
    } finally {
      catalogStore.close();
    }
    assertEquals(received, [{ value: "routed" }]);
  });
});

Deno.test("DefaultStepExecutor: keeps outputs and evaluated definitions repo-local without a datastore resolver", async () => {
  const received: unknown[] = [];
  const modelType = await registerRecordingModel(received);
  await withTempDir(async (tempDir) => {
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      await new YamlDefinitionRepository(tempDir).save(
        modelType,
        recordingDefinition("local", modelType),
      );
      await executeStep(tempDir, catalogStore, "local");
    } finally {
      catalogStore.close();
    }
    assertEquals(received, [{ value: "routed" }]);
    assertEquals(
      (await listFiles(join(tempDir, ".swamp", "outputs")))
        .filter((f) => f.endsWith(".yaml")).length,
      1,
    );
    assertEquals(
      (await listFiles(join(tempDir, ".swamp", "definitions-evaluated")))
        .length,
      1,
    );
  });
});

type ResumeOptions = Parameters<WorkflowExecutionService["resume"]>[2];

interface JobShape {
  name: string;
  steps: Step[];
  dependsOn?: string[];
  condition?: TriggerCondition;
}

function shapedWorkflow(jobs: JobShape[], id?: WorkflowId): Workflow {
  return Workflow.create({
    id,
    name: "changed-wf",
    jobs: jobs.map((j) =>
      Job.create({
        name: j.name,
        steps: j.steps,
        dependsOn: (j.dependsOn ?? []).map((job) => ({
          job,
          condition: j.condition ?? TriggerCondition.succeeded(),
        })),
      })
    ),
  });
}

function eachStep(
  name: string,
  collection: string,
  opts: { dependsOn?: string[]; allowFailure?: boolean } = {},
): Step {
  return Step.create({
    name,
    task: StepTask.model("test-model", "run"),
    forEach: { item: "env", in: collection },
    allowFailure: opts.allowFailure,
    dependsOn: (opts.dependsOn ?? []).map((dep) => ({
      step: dep,
      condition: TriggerCondition.succeeded(),
    })),
  });
}

function dependentStep(name: string, dependsOn: string[]): Step {
  return modelStep(name, {
    dependsOn: dependsOn.map((step) => ({
      step,
      condition: TriggerCondition.succeeded(),
    })),
  });
}

async function assertResumeRefused(
  tempDir: string,
  before: Workflow,
  failing: string[],
  after: JobShape[],
  options: ResumeOptions,
  message: string,
): Promise<void> {
  const { workflowRepo, runRepo, executor, service } = await setupRetry(
    tempDir,
    before,
  );
  for (const step of failing) executor.failing.add(step);
  const failed = await service.execute(before.name);
  assertEquals(failed.status, "failed");
  await workflowRepo.save(shapedWorkflow(after, before.id));
  const stored = JSON.stringify(
    (await runRepo.findById(before.id, failed.id))!.toData(),
  );
  const saves = runRepo.saves;
  const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

  const error = await assertRejects(
    () => drainResume(service, before.name, failed.id, options),
    UserError,
    message,
  );
  assertStringIncludes(error.message, "Start a new run.");

  assertEquals(runRepo.saves, saves);
  assertEquals(
    JSON.stringify((await runRepo.findById(before.id, failed.id))!.toData()),
    stored,
  );
  assertEquals(
    [...executor.calls.values()].reduce((a, b) => a + b, 0),
    calls,
  );
}

function buildRelease(): Workflow {
  return shapedWorkflow([
    {
      name: "build",
      steps: [modelStep("compile"), dependentStep("test", ["compile"])],
    },
    { name: "release", steps: [modelStep("publish")], dependsOn: ["build"] },
  ]);
}

Deno.test("resume: --from refuses a step moved to a job nothing re-enters, instead of a false success", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      buildRelease(),
      ["test"],
      [
        { name: "build", steps: [modelStep("compile")] },
        {
          name: "release",
          steps: [modelStep("publish"), modelStep("test")],
          dependsOn: ["build"],
        },
      ],
      {
        fromStep: "test",
      },
      `Step "test" is in job "build" in the run, job "release" in the workflow.`,
    );
  });
});

Deno.test("resume: --from refuses a step moved next to a dependent, instead of crashing mid-run", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      buildRelease(),
      ["test"],
      [
        { name: "build", steps: [modelStep("compile")] },
        {
          name: "release",
          steps: [modelStep("test"), dependentStep("publish", ["test"])],
          dependsOn: ["build"],
        },
      ],
      {
        fromStep: "test",
      },
      `Step "test" is in job "build" in the run, job "release" in the workflow.`,
    );
  });
});

function chain(): Workflow {
  return shapedWorkflow([{
    name: "main",
    steps: [
      modelStep("a"),
      dependentStep("b", ["a"]),
      dependentStep("c", ["b"]),
    ],
  }]);
}

Deno.test("resume: --from refuses a renamed step", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      chain(),
      ["b"],
      [{
        name: "main",
        steps: [
          modelStep("a"),
          dependentStep("b2", ["a"]),
          dependentStep("c", ["b2"]),
        ],
      }],
      { fromStep: "b2" },
      `Step "b2" in job "main" is not in the run.`,
    );
  });
});

Deno.test("resume: a retry refuses a step added to a job it re-enters", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      chain(),
      ["b"],
      [{
        name: "main",
        steps: [
          modelStep("a"),
          dependentStep("b", ["a"]),
          dependentStep("c", ["b"]),
          modelStep("lint"),
        ],
      }],
      undefined,
      `Step "lint" in job "main" is not in the run.`,
    );
  });
});

Deno.test("resume: a retry refuses a renamed dependent of the failed step", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      chain(),
      ["b"],
      [{
        name: "main",
        steps: [
          modelStep("a"),
          dependentStep("b", ["a"]),
          dependentStep("c2", ["b"]),
        ],
      }],
      undefined,
      `Step "c2" in job "main" is not in the run.`,
    );
  });
});

Deno.test("resume: --from refuses a renamed job instead of resetting the whole run", async () => {
  await withTempDir(async (tempDir) => {
    await assertResumeRefused(
      tempDir,
      buildRelease(),
      ["compile"],
      [
        {
          name: "build2",
          steps: [modelStep("compile"), dependentStep("test", ["compile"])],
        },
        {
          name: "release",
          steps: [modelStep("publish")],
          dependsOn: ["build2"],
        },
      ],
      { fromStep: "compile" },
      `Job "build2" is not in the run.`,
    );
  });
});

Deno.test("resume: --from re-runs only the kept step when a shared step name is removed from one job", async () => {
  await withTempDir(async (tempDir) => {
    const before = shapedWorkflow([
      { name: "a", steps: [modelStep("x"), modelStep("y")] },
      { name: "b", steps: [modelStep("x")] },
    ]);
    const { workflowRepo, executor, service } = await setupRetry(
      tempDir,
      before,
    );
    executor.failing.add("x");
    const failed = await service.execute(before.name);
    assertEquals(failed.status, "failed");
    await workflowRepo.save(shapedWorkflow([
      { name: "a", steps: [modelStep("y")] },
      { name: "b", steps: [modelStep("x")] },
    ], before.id));
    executor.failing.clear();

    const resumed = await drainResume(service, before.name, failed.id, {
      fromStep: "x",
    });
    assertEquals(executor.count("b/x"), 2);
    assertEquals(executor.count("a/x"), 1);
    assertEquals(executor.count("a/y"), 1);
    assertEquals(resumed?.getJob("a")?.getStep("x")?.status, "failed");
    assertEquals(resumed?.getJob("b")?.getStep("x")?.status, "succeeded");
    assertEquals(resumed?.status, "failed");
  });
});

Deno.test("resume: refuses, and restores the run, when an expression-named job evaluates to another stored name than its pairing", async () => {
  await withTempDir(async (tempDir) => {
    const before = shapedWorkflow([
      { name: "site-${{ 'west' }}", steps: [modelStep("restart")] },
      { name: "site-${{ 'east' }}", steps: [modelStep("restart")] },
    ]);
    const { workflowRepo, runRepo, executor, service } = await setupRetry(
      tempDir,
      before,
    );
    executor.failing.add("site-east/restart");
    const failed = await service.execute(before.name);
    assertEquals(failed.status, "failed");
    assertEquals(failed.jobs.map((j) => j.jobName), ["site-west", "site-east"]);
    await workflowRepo.save(shapedWorkflow([
      { name: "site-${{ 'north' }}", steps: [modelStep("restart")] },
      { name: "site-${{ 'west' }}", steps: [modelStep("restart")] },
    ], before.id));
    executor.failing.clear();
    const stored = JSON.stringify(
      (await runRepo.findById(before.id, failed.id))!.toData(),
    );
    const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

    await assertRejects(
      () => drainResume(service, before.name, failed.id),
      UserError,
      `Job "site-\${{ 'north' }}" now evaluates to "site-north", which is not in the run.`,
    );
    assertEquals(
      JSON.stringify((await runRepo.findById(before.id, failed.id))!.toData()),
      stored,
    );
    assertEquals(
      [...executor.calls.values()].reduce((a, b) => a + b, 0),
      calls,
    );
  });
});

function sharedStepNameWorkflow(): Workflow {
  return shapedWorkflow([
    { name: "a", steps: [modelStep("s")] },
    { name: "b", steps: [modelStep("s")], dependsOn: ["a"] },
  ]);
}

Deno.test("resume: retry re-runs only the failed job's step when a step name is in two jobs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = sharedStepNameWorkflow();
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("b/s");
    const failed = await service.execute(workflow.name);
    assertEquals(failed.status, "failed");
    executor.failing.clear();

    const resumed = await drainResume(service, workflow.name, failed.id);
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("a/s"), 1);
    assertEquals(executor.count("b/s"), 2);
  });
});

Deno.test("resume: --from refuses a step name in two jobs and re-runs only the job --job names", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = sharedStepNameWorkflow();
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("b/s");
    const failed = await service.execute(workflow.name);
    assertEquals(failed.status, "failed");
    executor.failing.clear();
    const saves = runRepo.saves;

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id, { fromStep: "s" }),
      UserError,
      `Step "s" is in more than one job: "a", "b". Add --job <job> to choose one.`,
    );
    assertEquals(runRepo.saves, saves);

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id, { fromJob: "b" }),
      UserError,
      "--job requires --from",
    );
    assertEquals(runRepo.saves, saves);

    const resumed = await drainResume(service, workflow.name, failed.id, {
      fromStep: "s",
      fromJob: "b",
    });
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("a/s"), 1);
    assertEquals(executor.count("b/s"), 2);
  });
});

Deno.test("resume: --from conservatively refuses an added step in a re-entered job its condition would skip", async () => {
  await withTempDir(async (tempDir) => {
    const before = shapedWorkflow([
      { name: "main", steps: [modelStep("b")] },
      {
        name: "on-failure",
        steps: [modelStep("alert")],
        dependsOn: ["main"],
        condition: TriggerCondition.failed(),
      },
    ]);
    await assertResumeRefused(
      tempDir,
      before,
      ["b"],
      [
        { name: "main", steps: [modelStep("b")] },
        {
          name: "on-failure",
          steps: [modelStep("alert"), modelStep("page")],
          dependsOn: ["main"],
          condition: TriggerCondition.failed(),
        },
      ],
      { fromStep: "b" },
      `Step "page" in job "on-failure" is not in the run.`,
    );
  });
});

Deno.test("resume: --from refuses a plain step moved away from a forEach step it shares a prefix with", async () => {
  await withTempDir(async (tempDir) => {
    const collection = '${{ ["a"] }}';
    const before = shapedWorkflow([
      {
        name: "build",
        steps: [
          eachStep("test-${{ self.env }}", collection),
          modelStep(
            "test-unit",
          ),
        ],
      },
      { name: "release", steps: [modelStep("publish")], dependsOn: ["build"] },
    ]);
    await assertResumeRefused(
      tempDir,
      before,
      ["test-unit"],
      [
        {
          name: "build",
          steps: [eachStep("test-${{ self.env }}", collection)],
        },
        {
          name: "release",
          steps: [modelStep("publish"), modelStep("test-unit")],
          dependsOn: ["build"],
        },
      ],
      {
        fromStep: "test-unit",
      },
      `Step "test-unit" is in job "build" in the run, job "release" in the workflow.`,
    );
  });
});

async function resumeChanged(
  tempDir: string,
  before: Workflow,
  failing: string[],
  after: JobShape[] | undefined,
  options: ResumeOptions,
  runInputs?: Record<string, unknown>,
) {
  const harness = await setupRetry(tempDir, before);
  for (const step of failing) harness.executor.failing.add(step);
  const failed = await harness.service.execute(before.name, {
    inputs: runInputs,
  });
  assertEquals(failed.status, "failed");
  if (after) {
    await harness.workflowRepo.save(shapedWorkflow(after, before.id));
  }
  harness.executor.failing.clear();
  const events: WorkflowExecutionEvent[] = [];
  let resumed: WorkflowRun | undefined;
  for await (
    const event of harness.service.resume(before.name, failed.id, options)
  ) {
    events.push(event);
    if (event.kind === "completed") resumed = event.run;
  }
  return { ...harness, failed, resumed: resumed!, events };
}

Deno.test("resume: --from still works after removing a step upstream of it", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, executor } = await resumeChanged(tempDir, chain(), [
      "b",
    ], [{
      name: "main",
      steps: [modelStep("b"), dependentStep("c", ["b"])],
    }], { fromStep: "b" });
    assertEquals(resumed.status, "succeeded");
    assertEquals(executor.count("main/b"), 2);
    assertEquals(executor.count("main/c"), 1);
  });
});

Deno.test("resume: --from still works after removing a step downstream of it", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, executor } = await resumeChanged(tempDir, chain(), [
      "b",
    ], [{
      name: "main",
      steps: [modelStep("a"), dependentStep("b", ["a"])],
    }], { fromStep: "b" });
    assertEquals(resumed.status, "succeeded");
    assertEquals(executor.count("main/b"), 2);
  });
});

Deno.test("resume: --from still works after changing a step's body", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed } = await resumeChanged(tempDir, chain(), ["b"], [{
      name: "main",
      steps: [
        modelStep("a"),
        modelStep("b", {
          inputs: { fixed: true },
          dependsOn: [{ step: "a", condition: TriggerCondition.succeeded() }],
        }),
        dependentStep("c", ["b"]),
      ],
    }], { fromStep: "b" });
    assertEquals(resumed.status, "succeeded");
  });
});

Deno.test("resume: --from and retry leave an unchanged forEach and gate run unrefused", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = shapedWorkflow([{
      name: "main",
      steps: [
        Step.create({ name: "gate", task: StepTask.manualApproval("Go?") }),
        eachStep("deploy-${{ self.env }}", "${{ inputs.envs }}", {
          dependsOn: ["gate"],
        }),
      ],
    }]);
    const { runRepo, executor, service } = await setupRetry(
      tempDir,
      workflow,
    );
    executor.failing.add("deploy-b");
    const suspended = await service.execute(workflow.name, {
      inputs: { envs: ["a", "b"] },
    });
    assertEquals(suspended.status, "suspended");
    const gate = suspended.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, suspended);
    const failed = await drainResume(service, workflow.name, suspended.id);
    assertEquals(failed?.status, "failed");

    const retried = await drainResume(service, workflow.name, failed!.id);
    assertEquals(retried?.status, "failed");
    executor.failing.clear();
    const fromTemplate = await drainResume(service, workflow.name, failed!.id, {
      fromStep: "deploy-${{ self.env }}",
    });
    assertEquals(fromTemplate?.status, "succeeded");
    assertEquals(executor.count("main/deploy-b"), 3);
  });
});

Deno.test("resume: --from still works on a run started from an evaluated forEach workflow", async () => {
  await withTempDir(async (tempDir) => {
    const template = "deploy-${{ self.env }}";
    const source = shapedWorkflow([{
      name: "main",
      steps: [
        modelStep("prep"),
        eachStep(template, "${{ inputs.envs }}", { dependsOn: ["prep"] }),
      ],
    }]);
    const evaluated = shapedWorkflow([{
      name: "main",
      steps: [modelStep("prep"), dependentStep("deploy-prod", ["prep"])],
    }], source.id);
    const { runRepo, executor, service } = await setupRetry(tempDir, source);
    const { YamlEvaluatedWorkflowRepository } = await import(
      "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts"
    );
    await new YamlEvaluatedWorkflowRepository(tempDir).save(
      evaluated,
      undefined,
      new Set(),
      undefined,
      [],
      { inputs: { envs: ["prod"] } },
    );
    executor.failing.add("prep");
    const failed = await service.execute(source.name, {
      lastEvaluated: true,
      inputs: { envs: ["prod"] },
    });
    assertEquals(failed.status, "failed");
    const records = failed.getJob("main")!.steps;
    assertEquals(
      records.find((s) => s.stepName === "deploy-prod")
        ?.forEachTemplate,
      undefined,
    );

    executor.failing.clear();
    const resumed = await drainResume(service, source.name, failed.id, {
      fromStep: "prep",
    });
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("main/prep"), 2);
    assertExists(await runRepo.findById(source.id, failed.id));
  });
});

function deployOver(collection: string): JobShape[] {
  return [{
    name: "main",
    steps: [eachStep("deploy-${{ self.env }}", collection)],
  }];
}

function assertStranded(run: WorkflowRun, stepName: string): void {
  const step = run.getJob("main")!.getStep(stepName)!;
  assertEquals(step.status, "failed");
  assertEquals(step.failureKind, "workflow_changed");
  assertEquals(step.error, STRANDED_STEP_ERROR);
  assertEquals(step.allowedFailure, false);
}

Deno.test("resume: --from over a smaller forEach collection fails the dropped iteration", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, events, executor } = await resumeChanged(
      tempDir,
      shapedWorkflow(deployOver('${{ ["a", "b"] }}')),
      ["deploy-b"],
      deployOver('${{ ["a"] }}'),
      { fromStep: "deploy-${{ self.env }}" },
    );
    assertEquals(resumed.status, "failed");
    assertEquals(resumed.getJob("main")!.status, "failed");
    assertEquals(executor.count("main/deploy-b"), 1);
    assertStranded(resumed, "deploy-b");
    assertEquals(
      resumed.getJob("main")!.getStep("deploy-a")!.status,
      "succeeded",
    );
    assertEquals(resumed.toData().failedStep, "deploy-b");
    assertEquals(resumed.toData().failureReason, STRANDED_STEP_ERROR);
    const stranded = events.find((e) =>
      e.kind === "step_failed" && e.stepId === "deploy-b"
    );
    assert(stranded?.kind === "step_failed");
    assertEquals(stranded.forEachTemplate, "deploy-${{ self.env }}");
    assertEquals(stranded.modelName, undefined);
    assertEquals(stranded.methodName, undefined);
  });
});

Deno.test("resume: a stranded iteration fails even when its forEach step allows failure", async () => {
  await withTempDir(async (tempDir) => {
    const shape = (collection: string): JobShape[] => [{
      name: "main",
      steps: [
        eachStep("deploy-${{ self.env }}", collection, { allowFailure: true }),
        modelStep("check", {
          dependsOn: [{
            step: "deploy-${{ self.env }}",
            condition: TriggerCondition.completed(),
          }],
        }),
      ],
    }];
    const { resumed } = await resumeChanged(
      tempDir,
      shapedWorkflow(shape('${{ ["a", "b"] }}')),
      ["deploy-b", "check"],
      shape('${{ ["a"] }}'),
      { fromStep: "deploy-${{ self.env }}" },
    );
    assertStranded(resumed, "deploy-b");
    assertEquals(resumed.status, "failed");
  });
});

Deno.test("resume: a retry with an --input that narrows a forEach collection fails the dropped iteration", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, executor } = await resumeChanged(
      tempDir,
      shapedWorkflow(deployOver("${{ inputs.?envs.orValue(['a', 'b']) }}")),
      ["deploy-b"],
      undefined,
      { inputs: { envs: ["a"] } },
      {},
    );
    assertEquals(resumed.status, "failed");
    assertEquals(executor.count("main/deploy-a"), 2);
    assertStranded(resumed, "deploy-b");
  });
});

Deno.test("resume: a retry with an --input that renames iterations fails the old ones", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, executor } = await resumeChanged(
      tempDir,
      shapedWorkflow(deployOver("${{ inputs.?envs.orValue(['a', 'b']) }}")),
      ["deploy-b"],
      undefined,
      { inputs: { envs: ["x", "y"] } },
      {},
    );
    assertEquals(resumed.status, "failed");
    assertEquals(executor.count("main/deploy-x"), 1);
    assertEquals(executor.count("main/deploy-y"), 1);
    assertStranded(resumed, "deploy-a");
    assertStranded(resumed, "deploy-b");
  });
});

Deno.test("resume: a retry of a run with a stranded step is refused, and --from clears the failure kind", async () => {
  await withTempDir(async (tempDir) => {
    const { resumed, service, workflowRepo } = await resumeChanged(
      tempDir,
      shapedWorkflow(deployOver('${{ ["a", "b"] }}')),
      ["deploy-b"],
      deployOver('${{ ["a"] }}'),
      { fromStep: "deploy-${{ self.env }}" },
    );
    await assertRejects(
      () => drainResume(service, "changed-wf", resumed.id),
      UserError,
      `Step "deploy-\${{ self.env }}" in job "main" did not run: the workflow or a forEach collection changed. Start a new run.`,
    );

    const restored = shapedWorkflow(
      deployOver('${{ ["a", "b"] }}'),
      resumed.workflowId as WorkflowId,
    );
    await workflowRepo.save(restored);
    const again = await drainResume(service, "changed-wf", resumed.id, {
      fromStep: "deploy-${{ self.env }}",
    });
    assertEquals(again?.status, "succeeded");
    const deployB = again!.getJob("main")!.getStep("deploy-b")!;
    assertEquals(deployB.status, "succeeded");
    assertEquals(deployB.failureKind, undefined);
  });
});

Deno.test("resume: a --from that suspends again still fails an iteration its reset stranded", async () => {
  await withTempDir(async (tempDir) => {
    const shape = (collection: string): JobShape[] => [{
      name: "main",
      steps: [
        Step.create({ name: "gate", task: StepTask.manualApproval("Go?") }),
        eachStep("deploy-${{ self.env }}", collection, {
          dependsOn: ["gate"],
        }),
      ],
    }];
    const before = shapedWorkflow(shape('${{ ["a", "b"] }}'));
    const { workflowRepo, runRepo, service } = await setupRetry(
      tempDir,
      before,
    );
    const suspended = await service.execute(before.name);
    assertEquals(suspended.status, "suspended");
    const gate = suspended.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: false,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.fail("Approval rejected");
    suspended.getJob("main")!.fail();
    suspended.complete();
    await runRepo.save(before.id, suspended);

    await workflowRepo.save(
      shapedWorkflow(shape('${{ ["a"] }}'), before.id),
    );
    const asksAgain = await drainResume(service, before.name, suspended.id, {
      fromStep: "gate",
    });
    assertEquals(asksAgain, undefined);
    const waiting = (await runRepo.findById(before.id, suspended.id))!;
    assertEquals(waiting.status, "suspended");
    const regate = waiting.getJob("main")!.getStep("gate")!;
    regate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    regate.succeed();
    await runRepo.save(before.id, waiting);

    const resumed = await drainResume(service, before.name, suspended.id);
    assertEquals(resumed?.status, "failed");
    assertStranded(resumed!, "deploy-b");
    assertEquals(
      resumed!.getJob("main")!.getStep("deploy-a")!.status,
      "succeeded",
    );
  });
});

Deno.test("resume: --from still works in a job whose name is written with an input expression", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = shapedWorkflow([{
      name: "deploy-${{ inputs.env }}",
      steps: [modelStep("a"), dependentStep("b", ["a"])],
    }]);
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("b");
    const failed = await service.execute(workflow.name, {
      inputs: { env: "prod" },
    });
    assertEquals(failed.status, "failed");
    assertEquals(failed.jobs.map((j) => j.jobName), ["deploy-prod"]);

    executor.failing.clear();
    const resumed = await drainResume(service, workflow.name, failed.id, {
      fromStep: "b",
    });
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("deploy-prod/b"), 2);
  });
});

function gatedJobs(post: Step[] = [modelStep("announce")]): JobShape[] {
  return [
    {
      name: "main",
      steps: [
        modelStep("prep"),
        Step.create({
          name: "gate",
          task: StepTask.manualApproval("Approve deploy?"),
          dependsOn: [{
            step: "prep",
            condition: TriggerCondition.succeeded(),
          }],
        }),
        dependentStep("deploy", ["gate"]),
        dependentStep("notify", ["deploy"]),
      ],
    },
    { name: "post", steps: post, dependsOn: ["main"] },
  ];
}

async function suspendThenEdit(
  tempDir: string,
  before: Workflow,
  after: JobShape[],
  inputs?: Record<string, unknown>,
) {
  const { workflowRepo, runRepo, executor, service } = await setupRetry(
    tempDir,
    before,
  );
  const suspended = await service.execute(before.name, { inputs });
  assertEquals(suspended.status, "suspended");
  const gate = suspended.getJob("main")!.getStep("gate")!;
  gate.recordApprovalDecision({
    approved: true,
    decidedBy: "user:test",
    decidedAt: new Date().toISOString(),
  });
  gate.succeed();
  await runRepo.save(before.id, suspended);
  await workflowRepo.save(shapedWorkflow(after, before.id));
  return { runRepo, executor, service, run: suspended };
}

async function assertSuspendedResumeRefused(
  tempDir: string,
  after: JobShape[],
  message: string,
): Promise<void> {
  const before = shapedWorkflow(gatedJobs());
  const { runRepo, executor, service, run } = await suspendThenEdit(
    tempDir,
    before,
    after,
  );
  const stored = JSON.stringify(
    (await runRepo.findById(before.id, run.id))!.toData(),
  );
  const saves = runRepo.saves;
  const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

  const error = await assertRejects(
    () => drainResume(service, before.name, run.id),
    UserError,
    message,
  );
  assertStringIncludes(
    error.message,
    `To cancel it: 'swamp workflow cancel changed-wf --run ${run.id}'.`,
  );

  assertEquals(runRepo.saves, saves);
  const reloaded = (await runRepo.findById(before.id, run.id))!;
  assertEquals(JSON.stringify(reloaded.toData()), stored);
  assertEquals(reloaded.status, "suspended");
  assertEquals(
    [...executor.calls.values()].reduce((a, b) => a + b, 0),
    calls,
  );
}

Deno.test("resume: refuses a suspended run with a step added to the gate's job, instead of crashing mid-run", async () => {
  await withTempDir(async (tempDir) => {
    const [main, post] = gatedJobs();
    await assertSuspendedResumeRefused(
      tempDir,
      [
        { ...main, steps: [...main.steps, dependentStep("lint", ["gate"])] },
        post,
      ],
      `Step "lint" in job "main" is not in the run.`,
    );
  });
});

Deno.test("resume: refuses a suspended run with a pending step moved to another job, before running anything", async () => {
  await withTempDir(async (tempDir) => {
    const [main, post] = gatedJobs();
    await assertSuspendedResumeRefused(
      tempDir,
      [
        { ...main, steps: main.steps.slice(0, 3) },
        { ...post, steps: [...post.steps, modelStep("notify")] },
      ],
      `Step "notify" is in job "main" in the run, job "post" in the workflow.`,
    );
  });
});

Deno.test("resume: refuses a suspended run with an added job, instead of reporting success", async () => {
  await withTempDir(async (tempDir) => {
    await assertSuspendedResumeRefused(
      tempDir,
      [
        ...gatedJobs(),
        { name: "extra", steps: [modelStep("audit")], dependsOn: ["main"] },
      ],
      `Job "extra" is not in the run.`,
    );
  });
});

Deno.test("resume: refuses a suspended run with a pending job removed, instead of ending it failed", async () => {
  await withTempDir(async (tempDir) => {
    const [main] = gatedJobs();
    await assertSuspendedResumeRefused(
      tempDir,
      [main],
      `Job "post" is in the run but not in the workflow.`,
    );
  });
});

Deno.test("resume: a suspended run still resumes after a pending step is removed", async () => {
  await withTempDir(async (tempDir) => {
    const before = shapedWorkflow(gatedJobs());
    const [main, post] = gatedJobs();
    const { executor, service, run } = await suspendThenEdit(
      tempDir,
      before,
      [{ ...main, steps: main.steps.slice(0, 3) }, post],
    );
    const resumed = await drainResume(service, before.name, run.id);
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("main/deploy"), 1);
    assertEquals(executor.count("post/announce"), 1);
    assertEquals(
      resumed!.getJob("main")!.getStep("notify")!.status,
      "pending",
    );
  });
});

Deno.test("resume: a suspended run still resumes after a step is removed from one job but kept in another", async () => {
  await withTempDir(async (tempDir) => {
    const before = shapedWorkflow(
      gatedJobs([modelStep("announce"), modelStep("notify")]),
    );
    const [main, post] = gatedJobs([
      modelStep("announce"),
      modelStep("notify"),
    ]);
    const { executor, service, run } = await suspendThenEdit(
      tempDir,
      before,
      [{ ...main, steps: main.steps.slice(0, 3) }, post],
    );
    const resumed = await drainResume(service, before.name, run.id);
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("main/notify"), 0);
    assertEquals(executor.count("post/notify"), 1);
  });
});

Deno.test("resume: a forEach narrowed through --input on a suspended resume still succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const shape: JobShape[] = [{
      name: "main",
      steps: [
        Step.create({ name: "gate", task: StepTask.manualApproval("Go?") }),
        eachStep(
          "deploy-${{ self.env }}",
          "${{ inputs.?envs.orValue(['a', 'b']) }}",
          { dependsOn: ["gate"] },
        ),
      ],
    }];
    const workflow = shapedWorkflow(shape);
    const { executor, service, run } = await suspendThenEdit(
      tempDir,
      workflow,
      shape,
      {},
    );
    const resumed = await drainResume(service, workflow.name, run.id, {
      inputs: { envs: ["a"] },
    });
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("main/deploy-a"), 1);
    assertEquals(executor.count("main/deploy-b"), 0);
    assertEquals(
      resumed!.getJob("main")!.getStep("deploy-b")!.status,
      "pending",
    );
  });
});

Deno.test("resume: refuses a recovered run with no run plan whose workflow changed shape, and leaves it suspended", async () => {
  await withTempDir(async (tempDir) => {
    // a run started with --last-evaluated records no run plan, so recovery's
    // fingerprint check cannot refuse a changed definition; the printed resume
    // refuses instead
    const before = shapedWorkflow(gatedJobs());
    const { workflowRepo, runRepo, executor, service } = await setupRetry(
      tempDir,
      before,
    );
    const interrupted = WorkflowRun.fromData({
      id: crypto.randomUUID(),
      workflowId: before.id,
      workflowName: before.name,
      status: "interrupted",
      jobs: [
        {
          jobName: "main",
          status: "unknown",
          steps: [
            { stepName: "prep", status: "succeeded" },
            { stepName: "gate", status: "succeeded" },
            { stepName: "deploy", status: "unknown" },
            { stepName: "notify", status: "pending" },
          ],
        },
        {
          jobName: "post",
          status: "pending",
          steps: [{ stepName: "announce", status: "pending" }],
        },
      ],
    });
    const [main, post] = gatedJobs();
    const edited = shapedWorkflow(
      [
        { ...main, steps: [...main.steps, dependentStep("lint", ["gate"])] },
        post,
      ],
      before.id,
    );
    await workflowRepo.save(edited);
    assertEquals(
      (await assessRecoveryForRun(edited, interrupted)).fingerprintMismatch,
      false,
    );
    interrupted.resetUnknownStepsForRecovery();
    await runRepo.save(before.id, interrupted);

    const error = await assertRejects(
      () => drainResume(service, before.name, interrupted.id),
      UserError,
      `Step "lint" in job "main" is not in the run.`,
    );
    assertStringIncludes(error.message, "swamp workflow cancel changed-wf");
    assertEquals(
      (await runRepo.findById(before.id, interrupted.id))!.status,
      "suspended",
    );
    assertEquals(executor.calls.size, 0);
  });
});

Deno.test("templateScanGlobalArguments: scans supplied keys as authored", () => {
  assertEquals(
    templateScanGlobalArguments(
      { message: "{{env.name}}" },
      ["message"],
      { message: '${{ "{" + "{env.name}" + "}" }}' },
    ),
    { message: '${{ "{" + "{env.name}" + "}" }}' },
  );
});

Deno.test("templateScanGlobalArguments: keeps stored keys the step did not supply", () => {
  assertEquals(
    templateScanGlobalArguments(
      { message: "{{env.name}}", region: "{{ self.name }}" },
      ["message"],
      { message: "${{ inputs.msg }}" },
    ),
    { message: "${{ inputs.msg }}", region: "{{ self.name }}" },
  );
});

Deno.test("templateScanGlobalArguments: leaves out keys a whole-field expression produced", () => {
  assertEquals(
    templateScanGlobalArguments(
      { message: "{{env.name}}", region: "us-east-1" },
      ["message"],
      "${{ inputs.cfg }}",
    ),
    { region: "us-east-1" },
  );
});

Deno.test("templateScanGlobalArguments: leaves out a supplied key the authored record lacks", () => {
  assertEquals(
    templateScanGlobalArguments({ message: "{{env.name}}" }, ["message"], {}),
    {},
  );
});

Deno.test("templateScanGlobalArguments: skips a supplied key the definition does not hold", () => {
  assertEquals(
    templateScanGlobalArguments(
      { region: "us-east-1" },
      ["region", "dropped"],
      { region: "us-east-1", dropped: "{{env.name}}" },
    ),
    { region: "us-east-1" },
  );
});

Deno.test("templateScanGlobalArguments: skips stored keys of an auto-definition", () => {
  assertEquals(
    templateScanGlobalArguments(
      { message: "{{env.name}}", region: "{{ self.name }}" },
      ["message"],
      { message: "${{ inputs.msg }}" },
      false,
    ),
    { message: "${{ inputs.msg }}" },
  );
});

Deno.test("templateScanGlobalArguments: ignores inherited keys of the authored record", () => {
  assertEquals(
    templateScanGlobalArguments(
      { constructor: "{{env.name}}" },
      ["constructor"],
      {},
    ),
    {},
  );
});

async function runDirectStep(
  authoredStep: Step | undefined,
  { key = "message", via = "globalArgs", stored }: {
    key?: string;
    via?: "globalArgs" | "inputs";
    stored?: "models" | "auto";
  } = {},
): Promise<unknown[]> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});

  const received: unknown[] = [];
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `@test-2496/direct-${crypto.randomUUID().slice(0, 8)}`,
    );
    const modelDef = {
      type: modelType,
      version: "2026.09.25.1",
      globalArguments: z.object({ [key]: z.string() }),
      resources: {},
      methods: {
        run: {
          description: "records its global argument",
          arguments: z.object({}),
          execute: (
            _args: Record<string, never>,
            context: { globalArgs: Record<string, unknown> },
          ) => {
            received.push(context.globalArgs[key]);
            return Promise.resolve({});
          },
        },
      },
    };
    modelRegistry.register(modelDef);
    const storedDefinition = Definition.create({
      name: "direct",
      type: modelType.normalized,
      typeVersion: modelDef.version,
      globalArguments: { [key]: "{{env.name}}" },
    });
    if (stored) {
      await new YamlDefinitionRepository(
        tempDir,
        undefined,
        stored === "auto"
          ? join(tempDir, ".swamp", "auto-definitions")
          : undefined,
        false,
      ).save(modelType, storedDefinition);
    }
    const resolver: DirectTypeResolver = (
      _typeArg,
      definitionName,
      _methodName,
      inputs,
      globalArgs,
    ) =>
      Promise.resolve(
        stored
          ? {
            definition: storedDefinition,
            modelType,
            created: false,
            routedMethodInputs: {},
          }
          : {
            definition: Definition.create({
              name: definitionName,
              type: modelType.normalized,
              typeVersion: modelDef.version,
              globalArguments: globalArgs ?? inputs,
            }),
            modelType,
            created: true,
            routedMethodInputs: {},
          },
      );

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const evaluated = stored ? undefined : { [key]: "{{env.name}}" };
      const step = Step.create({
        name: "step",
        task: StepTask.directExecution(
          modelType.normalized,
          "direct",
          "run",
          via === "inputs" ? evaluated : undefined,
          via === "globalArgs" ? evaluated : undefined,
        ),
      });
      await new DefaultStepExecutor(undefined, resolver).execute(step, {
        sensitiveValues: new RunSensitiveValues(),
        workflowId: createWorkflowId(crypto.randomUUID()),
        workflowRunId: crypto.randomUUID(),
        workflowName: "wf",
        jobName: "job",
        stepName: "step",
        repoDir: tempDir,
        signal: new AbortController().signal,
        step,
        authoredStep,
        catalogStore,
        authoredExpressions: new Set(),
        expressionContext: { model: {}, env: {}, inputs: {} },
      });
    } finally {
      catalogStore.close();
    }
  });
  return received;
}

function authoredDirectStep(message: string): Step {
  return Step.create({
    name: "step",
    task: StepTask.directExecution("any/type", "direct", "run", undefined, {
      message,
    }),
  });
}

Deno.test({
  name:
    "DefaultStepExecutor: a direct step validates its authored global arguments (swamp-club#2496)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDirectStep(
      authoredDirectStep('${{ "{" + "{env.name}" + "}" }}'),
    );
    assertEquals(received, ["{{env.name}}"]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step reads authored inputs routed to global arguments by own key",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // A key such as toString is on every object's prototype; only an own key
    // of the routed method inputs makes it a method argument.
    const received = await runDirectStep(
      Step.create({
        name: "step",
        task: StepTask.directExecution("any/type", "direct", "run", {
          toString: '${{ "{" + "{env.name}" + "}" }}',
        }),
      }),
      { key: "toString", via: "inputs" },
    );
    assertEquals(received, ["{{env.name}}"]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step reusing an auto-definition does not lint its stored values",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const received = await runDirectStep(
      Step.create({
        name: "step",
        task: StepTask.directExecution("any/type", "direct", "run"),
      }),
      { stored: "auto" },
    );
    assertEquals(received, ["{{env.name}}"]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step reusing a models/ definition lints its stored values",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDirectStep(
        Step.create({
          name: "step",
          task: StepTask.directExecution("any/type", "direct", "run"),
        }),
        { stored: "models" },
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "Expression uses {{...}} instead of ${{...}}",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step whose authored shape changed scans the definition as it is",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDirectStep(
        Step.create({
          name: "step",
          task: StepTask.directExecution("any/type", "direct", "run", {
            message: '${{ "{" + "{env.name}" + "}" }}',
          }),
        }),
      )
    );
    assertStringIncludes(
      (error as Error).message,
      "Expression uses {{...}} instead of ${{...}}",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step still fails braces its author wrote literally",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() =>
      runDirectStep(authoredDirectStep("{{env.name}}"))
    );
    assertStringIncludes(
      (error as Error).message,
      "Expression uses {{...}} instead of ${{...}}",
    );
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a direct step with no authored step scans the definition as it is",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const error = await assertRejects(() => runDirectStep(undefined));
    assertStringIncludes(
      (error as Error).message,
      "Expression uses {{...}} instead of ${{...}}",
    );
  },
});

class InputCapturingExecutor extends CountingStepExecutor {
  readonly taskInputs = new Map<string, unknown>();

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    const task = step.task.data;
    if (task.type === "model_method") {
      this.taskInputs.set(ctx.stepName, task.inputs);
    }
    return super.execute(step, ctx);
  }
}

function typedWorkflow(inputs: InputsSchema, steps: Step[]): Workflow {
  return Workflow.create({
    name: "typed-wf",
    inputs,
    jobs: [Job.create({ name: "main", steps })],
  });
}

const ENVS_SCHEMA: InputsSchema = {
  properties: {
    envs: { type: "array", items: { type: "string" } },
    n: { type: "number" },
  },
  required: ["envs"],
};

async function failTyped(
  tempDir: string,
  workflow: Workflow,
  failing: string[],
  inputs: Record<string, unknown>,
) {
  const executor = new InputCapturingExecutor();
  const harness = await setupRetry(tempDir, workflow, undefined, executor);
  for (const step of failing) executor.failing.add(step);
  const failed = await harness.service.execute(workflow.name, { inputs });
  assertEquals(failed.status, "failed");
  executor.failing.clear();
  return { ...harness, executor, failed };
}

Deno.test("resume: a key=value array override is coerced to the declared array type", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow(ENVS_SCHEMA, [
      eachStep("deploy-${{ self.env }}", "${{ inputs.envs }}"),
    ]);
    const { service, executor, failed } = await failTyped(
      tempDir,
      workflow,
      ["deploy-b"],
      { envs: ["a", "b"] },
    );

    const resumed = await drainResume(service, workflow.name, failed.id, {
      inputs: { envs: '["a","b"]' },
    });

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("main/deploy-a"), 2);
    assertEquals(executor.count("main/deploy-b"), 2);
    assertEquals(resumed!.getJob("main")!.status, "succeeded");
  });
});

Deno.test("resume: number, integer and boolean key=value overrides reach steps typed", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow(
      {
        properties: {
          n: { type: "number" },
          count: { type: "integer" },
          flag: { type: "boolean" },
        },
      },
      [modelStep("report", {
        inputs: {
          double: "${{ inputs.?n.orValue(0) * 2 }}",
          next: "${{ inputs.?count.orValue(0) + 1 }}",
          off: "${{ !inputs.?flag.orValue(true) }}",
        },
      })],
    );
    const { service, executor, failed } = await failTyped(
      tempDir,
      workflow,
      ["report"],
      {},
    );

    const resumed = await drainResume(service, workflow.name, failed.id, {
      inputs: { n: "6", count: "4", flag: "false" },
    });

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.taskInputs.get("report"), {
      double: 12,
      next: 5,
      off: true,
    });
    assertEquals([...resumed!.resumeInputs].sort(), ["count", "flag", "n"]);
  });
});

Deno.test("resume: refuses an override that breaks a pattern", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow({
      properties: {
        envs: { type: "array", items: { type: "string", pattern: "^[a-z]$" } },
      },
      required: ["envs"],
    }, [eachStep("deploy-${{ self.env }}", "${{ inputs.envs }}")]);
    const { service, failed } = await failTyped(
      tempDir,
      workflow,
      ["deploy-b"],
      { envs: ["a", "b"] },
    );
    const error = await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { envs: '["a","B;x"]' },
        }),
      UserError,
    );
    assertStringIncludes(
      error.message,
      "envs[1] must match the pattern ^[a-z]$",
    );
    assertEquals(error.code, "input_validation_failed");
  });
});

Deno.test("resume: refuses an override that does not match the input schema, and leaves the run unchanged", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow(ENVS_SCHEMA, [
      eachStep("deploy-${{ self.env }}", "${{ inputs.envs }}"),
    ]);
    const { service, runRepo, executor, failed } = await failTyped(
      tempDir,
      workflow,
      ["deploy-b"],
      { envs: ["a", "b"] },
    );
    const stored = JSON.stringify(
      (await runRepo.findById(workflow.id, failed.id))!.toData(),
    );
    const saves = runRepo.saves;
    const calls = executor.count("main/deploy-a") +
      executor.count("main/deploy-b");

    const error = await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { envs: "a", n: "abc" },
        }),
      UserError,
    );

    assertEquals(
      error.message,
      `Resume inputs do not match the workflow's input schema; run ${failed.id} is unchanged: ` +
        "envs must be a array; n must be a number",
    );
    assertEquals(error.code, "input_validation_failed");
    assertEquals(runRepo.saves, saves);
    const reloaded = (await runRepo.findById(workflow.id, failed.id))!;
    assertEquals(JSON.stringify(reloaded.toData()), stored);
    assertEquals(reloaded.status, "failed");
    assertEquals(reloaded.getJob("main")!.status, "failed");
    assertEquals(
      executor.count("main/deploy-a") + executor.count("main/deploy-b"),
      calls,
    );
  });
});

Deno.test("resume: a suspended run's key=value override is coerced too", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow(
      { properties: { replicas: { type: "integer" } } },
      [
        Step.create({ name: "gate", task: StepTask.manualApproval("Scale?") }),
        modelStep("scale", {
          inputs: { replicas: "${{ inputs.?replicas.orValue(0) + 1 }}" },
          dependsOn: [{
            step: "gate",
            condition: TriggerCondition.succeeded(),
          }],
        }),
      ],
    );
    const executor = new InputCapturingExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await service.execute(workflow.name, { inputs: {} });
    assertEquals(suspended.status, "suspended");
    const gate = suspended.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, suspended);

    const resumed = await drainResume(service, workflow.name, suspended.id, {
      inputs: { replicas: "4" },
    });

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.taskInputs.get("scale"), { replicas: 5 });
  });
});

Deno.test("resume: an undeclared override stays additive unless the schema forbids additional properties", async () => {
  await withTempDir(async (tempDir) => {
    const steps = [modelStep("deploy", {
      inputs: { envs: "${{ inputs.envs }}" },
    })];

    const open = typedWorkflow(ENVS_SCHEMA, steps);
    const openRun = await failTyped(tempDir, open, ["deploy"], {
      envs: ["a"],
    });
    const resumed = await drainResume(
      openRun.service,
      open.name,
      openRun.failed.id,
      { inputs: { region: "us-west" } },
    );
    assertEquals(resumed?.status, "succeeded");
    assertEquals([...resumed!.resumeInputs], ["region"]);

    const closed = typedWorkflow(
      { ...ENVS_SCHEMA, additionalProperties: false },
      steps,
    );
    const closedRun = await failTyped(tempDir, closed, ["deploy"], {
      envs: ["a"],
    });
    const error = await assertRejects(
      () =>
        drainResume(closedRun.service, closed.name, closedRun.failed.id, {
          inputs: { region: "us-west" },
        }),
      UserError,
    );
    assertStringIncludes(error.message, "region is not a valid input property");
    assertEquals(error.code, "input_validation_failed");
  });
});

Deno.test("resume: a partial nested override is checked merged over the stored object", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = typedWorkflow(
      {
        properties: {
          creds: {
            type: "object",
            properties: {
              key: { type: "string" },
              region: { type: "string" },
            },
            required: ["key", "region"],
          },
        },
      },
      [modelStep("login", {
        inputs: {
          key: "${{ inputs.creds.key }}",
          region: "${{ inputs.creds.region }}",
        },
      })],
    );
    const { service, runRepo, executor, failed } = await failTyped(
      tempDir,
      workflow,
      ["login"],
      { creds: { key: "old", region: "us-east" } },
    );
    const saves = runRepo.saves;

    const error = await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          inputs: { creds: { region: 5 } },
        }),
      UserError,
    );
    assertStringIncludes(error.message, "creds.region must be a string");
    assertEquals(runRepo.saves, saves);

    const resumed = await drainResume(service, workflow.name, failed.id, {
      inputs: { creds: { key: "old" } },
    });

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.taskInputs.get("login"), {
      key: "old",
      region: "us-east",
    });
  });
});

class AbortingStepExecutor extends CountingStepExecutor {
  readonly controller = new AbortController();

  constructor(
    private readonly abortAt: string,
    private readonly outcome: "reject" | "succeed" = "reject",
    private readonly guardValue: unknown = null,
    private readonly abortReason?: unknown,
  ) {
    super();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const result = await super.execute(step, ctx);
    if (ctx.stepName === this.abortAt && !this.controller.signal.aborted) {
      this.controller.abort(this.abortReason);
      if (this.outcome === "reject") {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
    }
    return ctx.stepName.startsWith("__guard_") ? this.guardValue : result;
  }
}

class SignalRecordingAbortingExecutor extends AbortingStepExecutor {
  readonly signals = new Map<string, AbortSignal>();

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.signals.set(`${ctx.jobName}/${ctx.stepName}`, ctx.signal);
    return super.execute(step, ctx);
  }
}

async function finishedRun(
  stream: AsyncIterable<WorkflowExecutionEvent>,
): Promise<{ run: WorkflowRun; events: WorkflowExecutionEvent[] }> {
  let run: WorkflowRun | undefined;
  const events: WorkflowExecutionEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (
      event.kind === "cancelled" || event.kind === "completed" ||
      event.kind === "suspended"
    ) {
      run = event.run;
    }
  }
  assert(run !== undefined, "the run did not finish");
  return { run, events };
}

/**
 * A step stop grace short enough that a test whose methods stop only after
 * the run has finished does not wait out STEP_STOP_GRACE_MS.
 */
const SHORT_STEP_STOP_GRACE_MS = 10;

async function runUntilAborted(
  service: WorkflowExecutionService,
  workflow: Workflow,
  signal: AbortSignal,
  inputs?: Record<string, unknown>,
  stepStopGraceMs?: number,
): Promise<{ run: WorkflowRun; kinds: string[] }> {
  const { run, events } = await finishedRun(
    service.run(workflow.name, { signal, inputs, stepStopGraceMs }),
  );
  return { run, kinds: events.map((e) => e.kind) };
}

async function suspendAndApprove(
  service: WorkflowExecutionService,
  runRepo: InMemoryWorkflowRunRepository,
  workflow: Workflow,
  inputs?: Record<string, unknown>,
): Promise<WorkflowRun> {
  const suspended = await service.execute(workflow.name, { inputs });
  assertEquals(suspended.status, "suspended");
  const gate = suspended.getJob("main")!.getStep("gate")!;
  gate.recordApprovalDecision({
    approved: true,
    decidedBy: "user:test",
    decidedAt: new Date().toISOString(),
  });
  gate.succeed();
  await runRepo.save(workflow.id, suspended);
  return suspended;
}

function assertCancelledBeforeStart(
  run: WorkflowRun,
  jobName: string,
  stepNames: string[],
): void {
  for (const name of stepNames) {
    const step = run.getJob(jobName)!.getStep(name)!;
    assertEquals(step.status, "failed", name);
    assertEquals(step.error, CANCELLED_STEP_ERROR, name);
    assertEquals(step.startedAt, undefined, name);
    assertEquals(step.settledByAbort, true, name);
  }
}

function assertUndecided(
  run: WorkflowRun,
  jobName: string,
  stepNames: string[],
): void {
  for (const name of stepNames) {
    const step = run.getJob(jobName)!.getStep(name)!;
    assertEquals(step.status, "pending", name);
    assertEquals(step.startedAt, undefined, name);
    assertEquals(step.error, undefined, name);
  }
}

function onStep(step: string, condition: TriggerCondition) {
  return { dependsOn: [{ step, condition }] };
}

Deno.test("abort cleanup: iterations queued behind step concurrency are cancelled, so a failed-gated rollback runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("build", { forEach: EACH_TARGET, concurrency: 1 }),
            modelStep(
              "rollback",
              onStep("build", TriggerCondition.failed()),
            ),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("build-a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
      { targets: ["a", "b", "c"] },
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["build-b", "build-c"]);
    assertEquals(executor.count("main/build-b"), 0);
    assertEquals(run.getJob("main")!.getStep("rollback")!.status, "succeeded");
    assertEquals(executor.count("main/rollback"), 1);
  });
});

Deno.test("abort cleanup: a step queued behind job concurrency is cancelled, so completed- and failed-gated cleanup runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-step-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            modelStep("a"),
            modelStep("b"),
            modelStep(
              "on-completed",
              onStep("b", TriggerCondition.completed()),
            ),
            modelStep("on-failed", onStep("b", TriggerCondition.failed())),
            modelStep(
              "on-succeeded",
              onStep("b", TriggerCondition.succeeded()),
            ),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("a");
    const execute = executor.execute.bind(executor);
    let observedCleanup = false;
    executor.execute = async (step, context) => {
      if (step.name === "on-completed") {
        observedCleanup = true;
        assertEquals(
          runProgressSnapshots().filter((entry) =>
            entry.workflow === workflow.name && entry.step === "b"
          ),
          [],
        );
      }
      return await execute(step, context);
    };
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertEquals(executor.count("main/b"), 0);
    assertEquals(executor.count("main/on-completed"), 1);
    assertEquals(observedCleanup, true);
    assertEquals(executor.count("main/on-failed"), 1);
    assertEquals(executor.count("main/on-succeeded"), 0);
    assertDependencySkipped(run, ["on-succeeded"]);
  });
});

Deno.test("abort cleanup: a job queued behind workflow concurrency is cancelled, so a completed-gated cleanup job runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-job-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({ name: "j2", steps: [modelStep("s2")] }),
        Job.create({
          name: "cleanup",
          dependsOn: [{ job: "j2", condition: TriggerCondition.completed() }],
          steps: [modelStep("c")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("j1")!.status, "failed");
    assertEquals(run.getJob("j2")!.status, "failed");
    assertCancelledBeforeStart(run, "j2", ["s2"]);
    assertEquals(executor.count("j2/s2"), 0);
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

Deno.test("abort cleanup: a queued step whose dependsOn is unmet is skipped, not cancelled", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-unmet-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            modelStep("build"),
            modelStep(
              "deploy",
              onStep("build", TriggerCondition.succeeded()),
            ),
            modelStep(
              "rollback",
              onStep("build", TriggerCondition.failed()),
            ),
            modelStep(
              "alert",
              onStep("rollback", TriggerCondition.failed()),
            ),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("deploy");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, events } = await finishedRun(
      service.run(workflow.name, { signal: executor.controller.signal }),
    );

    assertEquals(run.status, "cancelled");
    assertDependencySkipped(run, ["rollback", "alert"]);
    assertEquals(
      events.some((e) => e.kind === "step_skipped" && e.stepId === "rollback"),
      false,
    );
    assertEquals(executor.count("main/rollback"), 0);
    assertEquals(executor.count("main/alert"), 0);
  });
});

Deno.test("abort cleanup: a step whose guard is evaluated when the abort fires does not start and stays undecided, and its job ends unknown", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guard-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("check", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_check", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("main/__guard_check"), 1);
    assertEquals(executor.count("main/check"), 0);
    assertUndecided(run, "main", ["check"]);
    assertEquals(run.getJob("main")!.status, "unknown");
  });
});

Deno.test("abort cleanup: an always-gated cleanup reached after the abort still runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "after-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("cleanup", onStep("a", TriggerCondition.always())),
          ],
        }),
      ],
    });
    // `a` finishes despite the abort, so the next level is reached after it
    // rather than interrupted by it.
    const executor = new SignalRecordingAbortingExecutor("a", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("a")!.status, "succeeded");
    assertEquals(executor.count("main/cleanup"), 1);
    assertEquals(
      isCleanupGraceSignal(executor.signals.get("main/cleanup")!),
      true,
    );
  });
});

Deno.test("abort cleanup: a cleanup step runs under the cleanup grace signal, not the run's (swamp-club#2922)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "step-grace-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("cleanup", onStep("a", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new SignalRecordingAbortingExecutor("a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    await runUntilAborted(service, workflow, executor.controller.signal);

    assertEquals(isCleanupGraceSignal(executor.signals.get("main/a")!), false);
    assertEquals(
      isCleanupGraceSignal(executor.signals.get("main/cleanup")!),
      true,
    );
  });
});

Deno.test("abort cleanup: a cleanup job runs under the cleanup grace signal, not the run's (swamp-club#2922)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "job-grace-wf",
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "cleanup",
          dependsOn: [{ job: "j1", condition: TriggerCondition.always() }],
          steps: [modelStep("c")],
        }),
      ],
    });
    const executor = new SignalRecordingAbortingExecutor("s1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    await runUntilAborted(service, workflow, executor.controller.signal);

    assertEquals(isCleanupGraceSignal(executor.signals.get("j1/s1")!), false);
    assertEquals(
      isCleanupGraceSignal(executor.signals.get("cleanup/c")!),
      true,
    );
  });
});

const SHUTDOWN = () => new RunInterruption("server_shutdown");

function interruptedCleanupWorkflow(): Workflow {
  return Workflow.create({
    name: "interrupted-cleanup-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          modelStep("a"),
          modelStep("rollback", onStep("a", TriggerCondition.failed())),
          modelStep("notify", onStep("a", TriggerCondition.always())),
        ],
      }),
      Job.create({
        name: "teardown",
        dependsOn: [{ job: "main", condition: TriggerCondition.failed() }],
        steps: [modelStep("t")],
      }),
    ],
  });
}

Deno.test("abort cleanup: an interruption starts no cleanup step or job, settles them for the resume, and leaves the stopped step for interrupt to mark unknown", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = interruptedCleanupWorkflow();
    const executor = new AbortingStepExecutor("a", "reject", null, SHUTDOWN());
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("main/rollback"), 0);
    assertEquals(executor.count("main/notify"), 0);
    assertEquals(executor.count("teardown/t"), 0);
    assertEquals(run.getJob("main")!.getStep("a")!.stoppedByAbort, true);
    assertCancelledBeforeStart(run, "main", ["rollback", "notify"]);
    assertCancelledBeforeStart(run, "teardown", ["t"]);

    run.interrupt("server_shutdown");
    assertEquals(run.getJob("main")!.getStep("a")!.status, "unknown");
  });
});

Deno.test("abort cleanup: the same workflow cancelled rather than interrupted still runs its cleanup step and job", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = interruptedCleanupWorkflow();
    const executor = new AbortingStepExecutor("a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    await runUntilAborted(service, workflow, executor.controller.signal);

    assertEquals(executor.count("main/rollback"), 1);
    assertEquals(executor.count("main/notify"), 1);
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("abort cleanup: after an interruption an always-gated step reached with nothing failed does not start", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "interrupted-after-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("cleanup", onStep("a", TriggerCondition.always())),
          ],
        }),
        Job.create({
          name: "after",
          dependsOn: [{ job: "main", condition: TriggerCondition.always() }],
          steps: [modelStep("c")],
        }),
      ],
    });
    // `a` finishes despite the abort, so the next level is reached after it
    const executor = new AbortingStepExecutor(
      "a",
      "succeed",
      null,
      SHUTDOWN(),
    );
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.getJob("main")!.getStep("a")!.status, "succeeded");
    assertEquals(executor.count("main/cleanup"), 0);
    assertEquals(executor.count("after/c"), 0);
    assertCancelledBeforeStart(run, "main", ["cleanup"]);
  });
});

function fanOutCleanupWorkflow(): Workflow {
  return withFanOutJob(
    Workflow.create({
      name: "fan-out-cleanup-wf",
      jobs: [
        Job.create({
          name: "deploy",
          steps: [
            modelStep("push"),
            modelStep("revert", onStep("push", TriggerCondition.failed())),
          ],
        }),
      ],
    }),
    "deploy",
  );
}

Deno.test("abort cleanup: an interruption starts no cleanup step in a fan-out lane", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = fanOutCleanupWorkflow();
    const executor = new AbortingStepExecutor(
      "push[w-a]",
      "reject",
      null,
      SHUTDOWN(),
    );
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await withPoolReader(
      [poolWorker("w-a")],
      () => runUntilAborted(service, workflow, executor.controller.signal),
    );

    assertEquals(executor.count("deploy/push[w-a]"), 1);
    assertEquals(executor.count("deploy/revert[w-a]"), 0);
    assertCancelledBeforeStart(run, "deploy", ["revert[w-a]"]);
  });
});

Deno.test("abort cleanup: a fan-out lane cancelled rather than interrupted still runs its cleanup step", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = fanOutCleanupWorkflow();
    const executor = new AbortingStepExecutor("push[w-a]");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    await withPoolReader(
      [poolWorker("w-a")],
      () => runUntilAborted(service, workflow, executor.controller.signal),
    );

    assertEquals(executor.count("deploy/revert[w-a]"), 1);
  });
});

function nestedCleanupWorkflows(): Workflow[] {
  const child = Workflow.create({
    name: "nested-cleanup-child",
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          modelStep("slow"),
          modelStep("undo", onStep("slow", TriggerCondition.always())),
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "nested-cleanup-parent",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("nested-cleanup-child"),
          }),
        ],
      }),
    ],
  });
  return [parent, child];
}

for (
  const [label, reason, cleanupCalls] of [
    ["an interruption starts no", SHUTDOWN(), 0],
    ["a cancel still runs the", undefined, 1],
  ] as const
) {
  Deno.test(`abort cleanup: in a nested workflow ${label} cleanup step`, async () => {
    await withTempDir(async (tempDir) => {
      const workflows = nestedCleanupWorkflows();
      const executor = new AbortingStepExecutor("slow", "reject", null, reason);
      const { service } = await setupNestedCancel(
        tempDir,
        workflows,
        executor,
      );

      await finishedRun(
        service.run(workflows[0].name, { signal: executor.controller.signal }),
      );

      assertEquals(executor.count("child-job/slow"), 1);
      assertEquals(executor.count("child-job/undo"), cleanupCalls);
    });
  });
}

Deno.test("abort cleanup: a level that suspends at an approval gate keeps its queued steps pending", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "suspend-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work1"),
            modelStep("work2"),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("work1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    // Pins existing behaviour: when the level suspends, the abort is dropped
    // and the run stays resumable at the gate.
    assertEquals(run.status, "suspended");
    assertEquals(kinds.includes("cancelled"), false);
    const main = run.getJob("main")!;
    assertEquals(main.getStep("gate")!.status, "waiting_approval");
    assertEquals(main.getStep("work2")!.status, "pending");
    assertEquals(executor.count("main/work2"), 0);
  });
});

class InvocationSignalRecorder extends AbortingStepExecutor {
  readonly abortedAtInvocation = new Map<string, boolean>();

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.abortedAtInvocation.set(
      `${ctx.jobName}/${ctx.stepName}`,
      ctx.signal?.aborted ?? false,
    );
    return super.execute(step, ctx);
  }

  assertNeverInvokedAborted(): void {
    for (const [key, aborted] of this.abortedAtInvocation) {
      assertEquals(aborted, false, key);
    }
  }
}

const PROBE_VAULT = "probe-vault";

// A vault read does real I/O, so a job whose forEach reads one is still
// expanding when the abort fires, and enters its first level after it.
async function withProbeVault(tempDir: string): Promise<void> {
  await new YamlVaultConfigRepository(tempDir).save(
    VaultConfig.create(crypto.randomUUID(), PROBE_VAULT, "local_encryption", {
      auto_generate: true,
      base_dir: tempDir,
    }),
  );
  const vault = await VaultService.fromRepository(tempDir);
  await vault.put(PROBE_VAULT, "probe", "present");
}

function vaultGated(list: string): string {
  return `\${{ vault.get('${PROBE_VAULT}', 'probe') == null ? [] : ${list} }}`;
}

function probeAfter(step: string): Step {
  return modelStep("probe", {
    ...onStep(step, TriggerCondition.succeeded()),
    forEach: { item: "target", in: vaultGated("['p']") },
  });
}

// Workflow concurrency 1 runs job a to its suspension before job b starts.
function besideSuspendedSibling(
  name: string,
  bSteps: Step[],
  aSteps: Step[] = [
    Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
  ],
): Workflow {
  return Workflow.create({
    name,
    concurrency: 1,
    jobs: [
      Job.create({ name: "a", steps: aSteps }),
      Job.create({ name: "b", steps: bSteps }),
    ],
  });
}

function abortAtJobStartOf(
  jobName: string,
  stream: AsyncIterable<WorkflowExecutionEvent>,
  controller: AbortController,
): Promise<{ run: WorkflowRun; events: WorkflowExecutionEvent[] }> {
  return finishedRun((async function* () {
    for await (const event of stream) {
      if (event.kind === "job_started" && event.jobId === jobName) {
        controller.abort();
      }
      yield event;
    }
  })());
}

function assertLeftPending(
  run: WorkflowRun,
  jobName: string,
  stepNames: string[],
): void {
  for (const name of stepNames) {
    const step = run.getJob(jobName)!.getStep(name);
    assert(step !== undefined, `${name} has no record`);
    assertEquals(step.status, "pending", name);
    assertEquals(step.startedAt, undefined, name);
    assertEquals(step.error, undefined, name);
    assertEquals(step.settledByAbort, false, name);
  }
}

async function approveGate(
  runRepo: InMemoryWorkflowRunRepository,
  workflow: Workflow,
  run: WorkflowRun,
  jobName: string,
  gateName: string,
): Promise<void> {
  const gate = run.getJob(jobName)!.getStep(gateName)!;
  gate.recordApprovalDecision({
    approved: true,
    decidedBy: "user:test",
    decidedAt: new Date().toISOString(),
  });
  gate.succeed();
  await runRepo.save(workflow.id, run);
}

Deno.test("abort cleanup: an interruption beside a suspended sibling starts no failed-gated step after its dependency fails on the abort", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = besideSuspendedSibling("beside-suspended-cleanup-wf", [
      modelStep("w1"),
      modelStep("undo", onStep("w1", TriggerCondition.failed())),
    ]);
    const executor = new AbortingStepExecutor("w1", "reject", null, SHUTDOWN());
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "suspended");
    assertEquals(executor.count("b/w1"), 1);
    assertEquals(executor.count("b/undo"), 0);
    assertLeftPending(run, "b", ["undo"]);
  });
});

Deno.test("abort cleanup: a lone step in the first level of a job beside a suspended sibling stays pending, not started under the abort", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflow = besideSuspendedSibling("beside-suspended-wf", [
      modelStep("work"),
      probeAfter("work"),
    ]);
    const executor = new InvocationSignalRecorder("never", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await abortAtJobStartOf(
      "b",
      service.run(workflow.name, { signal: executor.controller.signal }),
      executor.controller,
    );

    assertEquals(run.status, "suspended");
    assertEquals(run.getJob("a")!.getStep("gate")!.status, "waiting_approval");
    assertEquals(run.getJob("b")!.status, "running");
    assertEquals(executor.count("b/work"), 0);
    assertLeftPending(run, "b", ["work"]);
    executor.assertNeverInvokedAborted();
  });
});

for (
  const [label, step] of [
    ["approval gate", () =>
      Step.create({
        name: "work",
        task: StepTask.manualApproval("again?"),
      })],
    ["nested workflow", () =>
      Step.create({
        name: "work",
        task: StepTask.workflow("no-such-child"),
      })],
  ] as const
) {
  Deno.test(`abort cleanup: a lone ${label} in the first level of a job beside a suspended sibling is not started`, async () => {
    await withTempDir(async (tempDir) => {
      await withProbeVault(tempDir);
      const workflow = besideSuspendedSibling("beside-suspended-task-wf", [
        step(),
        probeAfter("work"),
      ]);
      const executor = new InvocationSignalRecorder("never", "succeed");
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        executor,
      );

      const { run } = await abortAtJobStartOf(
        "b",
        service.run(workflow.name, { signal: executor.controller.signal }),
        executor.controller,
      );

      assertEquals(run.status, "suspended");
      assertEquals(run.getJob("b")!.status, "running");
      assertLeftPending(run, "b", ["work"]);
      assertEquals(run.getJob("b")!.getStep("work")!.nestedRun, undefined);
    });
  });
}

Deno.test("abort cleanup: a lone forEach iteration in the first level of a job beside a suspended sibling stays pending", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflow = besideSuspendedSibling("beside-suspended-foreach-wf", [
      modelStep("build", {
        forEach: { item: "target", in: vaultGated("['x']") },
      }),
    ]);
    const executor = new InvocationSignalRecorder("never", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await abortAtJobStartOf(
      "b",
      service.run(workflow.name, { signal: executor.controller.signal }),
      executor.controller,
    );

    assertEquals(run.status, "suspended");
    assertEquals(executor.count("b/build-x"), 0);
    assertLeftPending(run, "b", ["build-x"]);
    executor.assertNeverInvokedAborted();
  });
});

Deno.test("resume: a step left pending beside a suspended sibling when the abort fired runs after approval", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflow = besideSuspendedSibling("beside-suspended-resume-wf", [
      modelStep("work"),
      probeAfter("work"),
    ]);
    const executor = new InvocationSignalRecorder("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run: suspended } = await abortAtJobStartOf(
      "b",
      service.run(workflow.name, { signal: executor.controller.signal }),
      executor.controller,
    );
    assertEquals(suspended.status, "suspended");
    await approveGate(runRepo, workflow, suspended, "a", "gate");

    const resumed = await drainResume(service, workflow.name, suspended.id);

    assert(resumed !== undefined);
    assertEquals(resumed.status, "succeeded");
    assertEquals(resumed.getJob("b")!.getStep("work")!.status, "succeeded");
    assertEquals(executor.count("b/work"), 1);
    assertEquals(executor.count("b/probe-p"), 1);
    executor.assertNeverInvokedAborted();
  });
});

Deno.test("suspend: without an abort a lone step in the first level of a job beside a suspended sibling still runs", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflow = besideSuspendedSibling("beside-suspended-no-abort-wf", [
      modelStep("work"),
      probeAfter("work"),
    ]);
    const executor = new InvocationSignalRecorder("never", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await finishedRun(
      service.run(workflow.name, { signal: executor.controller.signal }),
    );

    assertEquals(run.status, "suspended");
    assertEquals(run.getJob("a")!.getStep("gate")!.status, "waiting_approval");
    assertEquals(run.getJob("b")!.getStep("work")!.status, "succeeded");
    assertEquals(executor.count("b/work"), 1);
  });
});

Deno.test("abort cleanup: a forEach iteration first added on resume beside a suspended sibling is left pending with a record", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflow = besideSuspendedSibling(
      "beside-suspended-grown-wf",
      [
        modelStep("build", {
          forEach: {
            item: "target",
            in: vaultGated("inputs.?targets.orValue(['x', 'y'])"),
          },
        }),
        modelStep("after", onStep("build", TriggerCondition.succeeded())),
      ],
      [
        Step.create({ name: "gate1", task: StepTask.manualApproval("go?") }),
        Step.create({
          name: "gate2",
          task: StepTask.manualApproval("again?"),
          ...onStep("gate1", TriggerCondition.succeeded()),
        }),
      ],
    );
    const executor = new InvocationSignalRecorder("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await service.execute(workflow.name, { inputs: {} });
    assertEquals(suspended.status, "suspended");
    assertEquals(
      suspended.getJob("b")!.getStep("build-y")!.status,
      "succeeded",
    );
    assertEquals(suspended.getJob("b")!.getStep("after")!.status, "pending");
    await approveGate(runRepo, workflow, suspended, "a", "gate1");

    const { run } = await abortAtJobStartOf(
      "b",
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
        inputs: { targets: ["x", "y", "z"] },
      }),
      executor.controller,
    );

    assertEquals(run.status, "suspended");
    assertEquals(run.getJob("a")!.getStep("gate2")!.status, "waiting_approval");
    assertEquals(run.getJob("b")!.status, "running");
    assertEquals(executor.count("b/build-z"), 0);
    assertLeftPending(run, "b", ["build-z", "after"]);
    executor.assertNeverInvokedAborted();
  });
});

Deno.test("resume: a guarded step recorded running when its suspended run is resumed still runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-running-guarded-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work", {
              ...onStep("gate", TriggerCondition.succeeded()),
              guard: "${{ false }}",
            }),
          ],
        }),
      ],
    });
    const { runRepo, executor, service } = await setupRetry(
      tempDir,
      workflow,
    );
    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    const main = suspended.getJob("main")!;
    const gate = main.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    // A record saved while the step was in flight: the abort landed as its
    // level suspended, or the process died after a step event was saved.
    main.getStep("work")!.start();
    await runRepo.save(workflow.id, suspended);

    const resumed = await drainResume(service, workflow.name, suspended.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.status, "succeeded");
    assertEquals(resumed.getJob("main")!.getStep("work")!.status, "succeeded");
    assertEquals(executor.count("main/work"), 1);
  });
});

Deno.test("abort cleanup: a guard that answers truthy after the abort leaves its step undecided, so a failed-gated rollback does not run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guard-skips-after-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("bucket", "exists") }}',
            }),
            modelStep("delete", onStep("create", TriggerCondition.failed())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create", "succeed", {
      exists: true,
    });
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertUndecided(run, "main", ["create"]);
    assertEquals(executor.count("main/create"), 0);
    assertDependencySkipped(run, ["delete"]);
    assertEquals(executor.count("main/delete"), 0);
    assertEquals(run.getJob("main")!.status, "unknown");
  });
});

Deno.test("abort cleanup: a guarded step recorded running on resume still starts when the abort fires during its guard", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-running-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work", {
              ...onStep("gate", TriggerCondition.succeeded()),
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_work", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    suspended.getJob("main")!.getStep("work")!.start();
    await runRepo.save(workflow.id, suspended);

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
    );

    assertEquals(run.getJob("main")!.getStep("work")!.status, "succeeded");
    assertEquals(executor.count("main/work"), 1);
  });
});

Deno.test("abort cleanup: a forEach iteration first added on resume is settled when the abort leaves it queued", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-grown-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("build", {
              ...onStep("gate", TriggerCondition.succeeded()),
              forEach: {
                item: "target",
                in: "${{ inputs.?targets.orValue(['a', 'b']) }}",
              },
              concurrency: 1,
            }),
            modelStep("rollback", onStep("build", TriggerCondition.failed())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("build-a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow, {});

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
        inputs: { targets: ["a", "b", "c"] },
      }),
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["build-b", "build-c"]);
    assertEquals(executor.count("main/rollback"), 1);
  });
});

Deno.test("abort cleanup: a guarded step queued behind job concurrency stays undecided, so a failed-gated rollback does not run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-guarded-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            modelStep("a-slow"),
            modelStep("create-bucket", {
              guard: '${{ model.method("bucket", "exists") }}',
            }),
            modelStep(
              "delete-bucket",
              onStep("create-bucket", TriggerCondition.failed()),
            ),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("a-slow");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("main/__guard_create-bucket"), 0);
    assertUndecided(run, "main", ["create-bucket"]);
    assertDependencySkipped(run, ["delete-bucket"]);
    assertEquals(executor.count("main/delete-bucket"), 0);
  });
});

Deno.test("abort cleanup: a guard still answering when the abort ends a multi-step level leaves its step undecided", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "inflight-guard-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("create-bucket", {
              guard: '${{ model.method("bucket", "exists") }}',
            }),
            modelStep("create-db"),
            modelStep(
              "delete-bucket",
              onStep("create-bucket", TriggerCondition.failed()),
            ),
          ],
        }),
      ],
    });
    // The guard's model method answers only when the test releases it, after
    // the run has finished: a network call still in flight at the abort.
    const guardAnswer = Promise.withResolvers<unknown>();
    class HeldGuardExecutor extends AbortingStepExecutor {
      override async execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        const result = await super.execute(step, ctx);
        if (ctx.stepName === "__guard_create-bucket") {
          return await guardAnswer.promise;
        }
        return result;
      }
    }
    const executor = new HeldGuardExecutor("create-db");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    try {
      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
        undefined,
        SHORT_STEP_STOP_GRACE_MS,
      );

      assertEquals(run.status, "cancelled");
      assertEquals(executor.count("main/__guard_create-bucket"), 1);
      assertUndecided(run, "main", ["create-bucket"]);
      assertEquals(executor.count("main/delete-bucket"), 0);
      assertEquals(run.getJob("main")!.status, "failed");
    } finally {
      guardAnswer.resolve({ exists: true });
    }
  });
});

Deno.test("abort cleanup: a never-started job with an undecided guarded step stays pending, so a failed-gated teardown job does not run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-guarded-job-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
            modelStep("delete", onStep("create", TriggerCondition.failed())),
            modelStep(
              "notify",
              onStep("create", TriggerCondition.succeeded()),
            ),
          ],
        }),
        Job.create({
          name: "teardown",
          dependsOn: [{ job: "j2", condition: TriggerCondition.failed() }],
          steps: [modelStep("destroy")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("j2")!.status, "pending");
    assertUndecided(run, "j2", ["create"]);
    for (const name of ["delete", "notify"]) {
      const step = run.getJob("j2")!.getStep(name)!;
      assertEquals(step.status, "skipped", name);
      assertEquals(step.skipReason?.kind, "dependency", name);
    }
    assertEquals(run.getJob("teardown")!.status, "skipped");
    assertEquals(executor.count("teardown/destroy"), 0);
  });
});

Deno.test("abort cleanup: a never-started job with an undecided step stays pending beside a cancelled always-gated step", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-undecided-always-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
            modelStep("notify", onStep("create", TriggerCondition.always())),
          ],
        }),
        Job.create({
          name: "teardown",
          dependsOn: [{ job: "j2", condition: TriggerCondition.failed() }],
          steps: [modelStep("destroy")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertUndecided(run, "j2", ["create"]);
    assertCancelledBeforeStart(run, "j2", ["notify"]);
    assertEquals(run.getJob("j2")!.status, "pending");
    assertEquals(run.getJob("teardown")!.status, "skipped");
    assertEquals(executor.count("teardown/destroy"), 0);
  });
});

Deno.test("abort cleanup: a never-started job settles its steps in dependency order", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-chain-job-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("build"),
            modelStep("rollback", onStep("build", TriggerCondition.failed())),
            modelStep("ship", onStep("build", TriggerCondition.succeeded())),
          ],
        }),
        Job.create({
          name: "cleanup",
          dependsOn: [{ job: "j2", condition: TriggerCondition.completed() }],
          steps: [modelStep("c")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("j2")!.status, "failed");
    assertCancelledBeforeStart(run, "j2", ["build", "rollback"]);
    const ship = run.getJob("j2")!.getStep("ship")!;
    assertEquals(ship.status, "skipped");
    assertEquals(ship.skipReason?.kind, "dependency");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

Deno.test("abort cleanup: a guarded forEach with an undecided iteration does not count as succeeded", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "guarded-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("create", {
              forEach: EACH_TARGET,
              concurrency: 1,
              guard: '${{ model.method("bucket", "exists") }}',
            }),
            modelStep(
              "configure",
              onStep("create", TriggerCondition.succeeded()),
            ),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create-b", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
      { targets: ["a", "b", "c"] },
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("create-a")!.status, "succeeded");
    assertUndecided(run, "main", ["create-b", "create-c"]);
    assertEquals(executor.count("main/create-b"), 0);
    assertDependencySkipped(run, ["configure"]);
    assertEquals(executor.count("main/configure"), 0);
    assertEquals(run.getJob("main")!.status, "unknown");
  });
});

Deno.test("abort cleanup: a job left with only an undecided step ends unknown, so neither a succeeded- nor a failed-gated job runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "undecided-job-wf",
      jobs: [
        Job.create({
          name: "provision",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
        Job.create({
          name: "deploy",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("push")],
        }),
        Job.create({
          name: "teardown",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.failed(),
          }],
          steps: [modelStep("destroy")],
        }),
        Job.create({
          name: "notify",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.always(),
          }],
          steps: [modelStep("send")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create", "succeed", {
      exists: true,
    });
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, events } = await finishedRun(
      service.run(workflow.name, { signal: executor.controller.signal }),
    );

    assertEquals(run.status, "cancelled");
    assertUndecided(run, "provision", ["create"]);
    assertEquals(run.getJob("provision")!.status, "unknown");
    assertEquals(
      events.some((e) => e.kind === "job_completed" && e.jobId === "provision"),
      false,
    );
    assertEquals(run.getJob("deploy")!.status, "skipped");
    assertEquals(executor.count("deploy/push"), 0);
    assertEquals(run.getJob("teardown")!.status, "skipped");
    assertEquals(executor.count("teardown/destroy"), 0);
    assertEquals(executor.count("notify/send"), 1);
  });
});

Deno.test("abort cleanup: a job queued behind workflow concurrency whose dependsOn is unmet is skipped", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "queued-unmet-job-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "build", steps: [modelStep("compile")] }),
        Job.create({
          name: "deploy",
          dependsOn: [{
            job: "build",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("push")],
        }),
        Job.create({
          name: "revert",
          dependsOn: [{ job: "build", condition: TriggerCondition.failed() }],
          steps: [modelStep("undo")],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("push");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("revert")!.status, "skipped");
    assertEquals(
      run.getJob("revert")!.getStep("undo")!.skipReason?.kind,
      "job_skipped",
    );
    assertEquals(executor.count("revert/undo"), 0);
  });
});

class InFlightAbortExecutor extends CountingStepExecutor {
  readonly controller = new AbortController();
  #arrived = 0;

  constructor(
    private readonly held: string[],
    private readonly release?: Promise<void>,
  ) {
    super();
  }

  protected arrive(): void {
    this.#arrived++;
    if (this.#arrived === this.held.length) this.controller.abort();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const result = await super.execute(step, ctx);
    if (!this.held.includes(ctx.stepName) || this.controller.signal.aborted) {
      return result;
    }
    this.arrive();
    await (this.release ?? new Promise<void>((resolve) => {
      if (ctx.signal.aborted) return resolve();
      ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    }));
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

Deno.test("abort cleanup: jobs sharing a level run their own cleanup after the abort and end failed", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "shared-level-wf",
      jobs: [
        Job.create({
          name: "j1",
          steps: [
            modelStep("slow1"),
            modelStep("cleanup1", onStep("slow1", TriggerCondition.always())),
            modelStep("done1", onStep("slow1", TriggerCondition.completed())),
            modelStep("rollback1", onStep("slow1", TriggerCondition.failed())),
            modelStep("next1", onStep("slow1", TriggerCondition.succeeded())),
          ],
        }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("slow2"),
            modelStep("cleanup2", onStep("slow2", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new InFlightAbortExecutor(["slow1", "slow2"]);
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, events } = await finishedRun(
      service.run(workflow.name, { signal: executor.controller.signal }),
    );

    assertEquals(run.status, "cancelled");
    for (const [job, step] of [["j1", "slow1"], ["j2", "slow2"]]) {
      assertEquals(run.getJob(job)!.getStep(step)!.status, "failed", step);
      assertEquals(run.getJob(job)!.status, "failed", job);
    }
    for (const step of ["cleanup1", "done1", "rollback1"]) {
      assertEquals(run.getJob("j1")!.getStep(step)!.status, "succeeded", step);
      assertEquals(executor.count(`j1/${step}`), 1, step);
    }
    assertEquals(run.getJob("j1")!.getStep("next1")!.status, "skipped");
    assertEquals(executor.count("j1/next1"), 0);
    assertEquals(run.getJob("j2")!.getStep("cleanup2")!.status, "succeeded");
    assertEquals(executor.count("j2/cleanup2"), 1);
    const completed = events.flatMap((e) =>
      e.kind === "job_completed" ? [`${e.jobId}:${e.status}`] : []
    );
    assertEquals(completed.sort(), ["j1:failed", "j2:failed"]);
    const failedSteps = events.flatMap((e) =>
      e.kind === "step_failed" ? [e.stepId] : []
    );
    assertEquals(failedSteps.sort(), ["slow1", "slow2"]);
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(
      stored?.getJob("j1")?.getStep("cleanup1")?.status,
      "succeeded",
    );
    assertEquals(stored?.getJob("j2")?.status, "failed");
  });
});

Deno.test("abort cleanup: steps in flight in a job's last level end failed as cancelled, not running", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "last-level-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [modelStep("p1"), modelStep("p2")],
        }),
      ],
    });
    // The methods stop only after the run has finished, so the level has
    // moved on without them.
    const stopped = Promise.withResolvers<void>();
    const executor = new InFlightAbortExecutor(["p1", "p2"], stopped.promise);
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    try {
      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
        undefined,
        SHORT_STEP_STOP_GRACE_MS,
      );

      assertEquals(run.status, "cancelled");
      for (const name of ["p1", "p2"]) {
        const step = run.getJob("main")!.getStep(name)!;
        assertEquals(step.status, "failed", name);
        assertEquals(step.error, CANCELLED_STEP_ERROR, name);
      }
      assertEquals(run.getJob("main")!.status, "failed");
    } finally {
      stopped.resolve();
    }
  });
});

Deno.test("abort cleanup: a guard still answering in a job that shares its level does not hold the run past the step stop grace", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "shared-level-guard-wf",
      jobs: [
        Job.create({
          name: "j1",
          steps: [
            modelStep("create-bucket", {
              guard: '${{ model.method("bucket", "exists") }}',
            }),
            modelStep("create-db"),
            modelStep(
              "delete-bucket",
              onStep("create-bucket", TriggerCondition.failed()),
            ),
          ],
        }),
        Job.create({ name: "j2", steps: [modelStep("slow2")] }),
      ],
    });
    // The guard's model method answers only when the test releases it, after
    // the run has finished: a network call that ignores the abort.
    const guardAnswer = Promise.withResolvers<unknown>();
    let guardAnswered = false;
    class HeldGuardExecutor extends InFlightAbortExecutor {
      override execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        if (ctx.stepName === "__guard_create-bucket") {
          this.arrive();
          return guardAnswer.promise.then((answer) => {
            guardAnswered = true;
            return answer;
          });
        }
        return super.execute(step, ctx);
      }
    }
    const executor = new HeldGuardExecutor([
      "__guard_create-bucket",
      "create-db",
      "slow2",
    ]);
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    try {
      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
        undefined,
        SHORT_STEP_STOP_GRACE_MS,
      );

      assertEquals(guardAnswered, false);
      assertEquals(run.status, "cancelled");
      assertUndecided(run, "j1", ["create-bucket"]);
      assertEquals(executor.count("j1/delete-bucket"), 0);
      assertEquals(run.getJob("j1")!.getStep("create-db")!.status, "failed");
      assertEquals(run.getJob("j1")!.status, "failed");
      assertEquals(run.getJob("j2")!.getStep("slow2")!.status, "failed");
      assertEquals(run.getJob("j2")!.status, "failed");
    } finally {
      guardAnswer.resolve({ exists: true });
    }
  });
});

Deno.test("resume: jobs sharing a level run their own cleanup when the abort fires during the resume", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-shared-level-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
          ],
        }),
        Job.create({
          name: "j1",
          dependsOn: [{ job: "main", condition: TriggerCondition.succeeded() }],
          steps: [
            modelStep("slow1"),
            modelStep("cleanup1", onStep("slow1", TriggerCondition.always())),
          ],
        }),
        Job.create({
          name: "j2",
          dependsOn: [{ job: "main", condition: TriggerCondition.succeeded() }],
          steps: [
            modelStep("slow2"),
            modelStep("cleanup2", onStep("slow2", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new InFlightAbortExecutor(["slow1", "slow2"]);
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
    );

    assertEquals(run.status, "cancelled");
    for (
      const [job, slow, cleanup] of [
        ["j1", "slow1", "cleanup1"],
        ["j2", "slow2", "cleanup2"],
      ]
    ) {
      assertEquals(run.getJob(job)!.getStep(slow)!.status, "failed", slow);
      assertEquals(
        run.getJob(job)!.getStep(cleanup)!.status,
        "succeeded",
        cleanup,
      );
      assertEquals(executor.count(`${job}/${cleanup}`), 1, cleanup);
      assertEquals(run.getJob(job)!.status, "failed", job);
    }
  });
});

async function interruptAndRecover(
  runRepo: InMemoryWorkflowRunRepository,
  workflowId: WorkflowId,
  run: WorkflowRun,
  reason: string,
  edit: (data: WorkflowRunData) => WorkflowRunData = (data) => data,
): Promise<void> {
  const stored = WorkflowRun.fromData(edit(run.toData()));
  stored.interrupt(reason);
  stored.resetUnknownStepsForRecovery();
  await runRepo.save(workflowId, stored);
}

Deno.test("resume: a never-started job's cancelled and undecided steps run after serve shutdown and recover", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-queued-job-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
            modelStep("configure"),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "cancelled");
    assertUndecided(run, "j2", ["create"]);
    assertCancelledBeforeStart(run, "j2", ["configure"]);

    await interruptAndRecover(runRepo, workflow.id, run, "server_shutdown");
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.status, "succeeded");
    const j2 = resumed.getJob("j2")!;
    assertEquals(j2.getStep("create")!.status, "succeeded");
    assertEquals(j2.getStep("configure")!.status, "succeeded");
    assertEquals(executor.count("j2/create"), 1);
    assertEquals(executor.count("j2/configure"), 1);
  });
});

Deno.test("resume: a never-started job's settled steps run in dependency order after recover", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-queued-chain-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("s1")] }),
        Job.create({
          name: "j2",
          steps: [
            modelStep("build"),
            modelStep("rollback", onStep("build", TriggerCondition.failed())),
            modelStep("ship", onStep("build", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("s1", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.getJob("j2")!.status, "failed");
    const settledShip = run.getJob("j2")!.getStep("ship")!;
    assertEquals(settledShip.status, "skipped");
    assertEquals(settledShip.settledByAbort, true);

    await interruptAndRecover(runRepo, workflow.id, run, "server_shutdown");
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.status, "succeeded");
    const j2 = resumed.getJob("j2")!;
    assertEquals(j2.status, "succeeded");
    assertEquals(j2.getStep("build")!.status, "succeeded");
    assertEquals(j2.getStep("ship")!.status, "succeeded");
    assertEquals(j2.getStep("rollback")!.status, "skipped");
    assertEquals(executor.count("j2/build"), 1);
    assertEquals(executor.count("j2/ship"), 1);
    assertEquals(executor.count("j2/rollback"), 0);
  });
});

Deno.test("resume: queued forEach iterations run after serve shutdown and recover, and the rollback that ran for them does not run again", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-queued-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("build", { forEach: EACH_TARGET, concurrency: 1 }),
            modelStep("rollback", onStep("build", TriggerCondition.failed())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("build-a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
      { targets: ["a", "b", "c"] },
    );
    assertCancelledBeforeStart(run, "main", ["build-b", "build-c"]);
    assertEquals(executor.count("main/rollback"), 1);

    await interruptAndRecover(runRepo, workflow.id, run, "server_shutdown");
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    const main = resumed.getJob("main")!;
    assertEquals(main.getStep("build-b")!.status, "succeeded");
    assertEquals(main.getStep("build-c")!.status, "succeeded");
    assertEquals(executor.count("main/build-b"), 1);
    assertEquals(executor.count("main/build-c"), 1);
    assertEquals(executor.count("main/rollback"), 1);
    assertEquals(main.getStep("build-a")!.status, "succeeded");
    assertEquals(executor.count("main/build-a"), 2);
    assertEquals(resumed.status, "succeeded");
  });
});

async function storeInterruptedAt(
  runRepo: InMemoryWorkflowRunRepository,
  workflow: Workflow,
  jobName: string,
  step: { stepName: string; forEachTemplate?: string },
): Promise<WorkflowRun> {
  const started = WorkflowRun.create(workflow);
  started.start();
  const data = started.toData();
  for (const job of data.jobs) {
    if (job.jobName !== jobName) continue;
    job.status = "running";
    job.steps = [{ ...step, status: "running" }];
  }
  const run = WorkflowRun.fromData(data);
  run.interrupt("server_crash");
  await runRepo.save(workflow.id, run);
  return run;
}

Deno.test("recover: refuses an unguarded unknown step whose name a guarded step of another job shares", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "recover-same-name-wf",
      jobs: [
        Job.create({
          name: "a",
          steps: [modelStep("deploy", { guard: "${{ true }}" })],
        }),
        Job.create({ name: "b", steps: [modelStep("deploy")] }),
      ],
    });
    const executor = new CountingStepExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const run = await storeInterruptedAt(runRepo, workflow, "b", {
      stepName: "deploy",
    });

    const error = await assertRejects(
      async () => {
        for await (const _ of service.recover(workflow.name)) {
          // drain
        }
      },
      UserError,
    );

    assertStringIncludes(error.message, "Unguarded steps: deploy");
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.status, "interrupted");
    assertEquals(stored?.getJob("b")?.getStep("deploy")?.status, "unknown");
    assertEquals(executor.count("b/deploy"), 0);
  });
});

Deno.test("recover: a guarded forEach iteration left unknown needs no acknowledgement", async () => {
  await withTempDir(async (tempDir) => {
    const template = "deploy-${{ self.env }}";
    const workflow = Workflow.create({
      name: "recover-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep(template, {
              guard: "${{ true }}",
              forEach: { item: "env", in: '${{ ["prod"] }}' },
            }),
          ],
        }),
      ],
    });
    const executor = new CountingStepExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    await storeInterruptedAt(runRepo, workflow, "main", {
      stepName: "deploy-prod",
      forEachTemplate: template,
    });

    const { run } = await finishedRun(service.recover(workflow.name));

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("main")?.getStep("deploy-prod")?.status, "skipped");
    assertEquals(executor.count("main/deploy-prod"), 0);
  });
});

async function guardedInterrupted(tempDir: string) {
  const workflow = Workflow.create({
    name: "recover-auto-wf",
    jobs: [
      Job.create({
        name: "main",
        steps: [modelStep("deploy", { guard: "${{ true }}" })],
      }),
    ],
  });
  const executor = new CountingStepExecutor();
  const { runRepo, service } = await setupRetry(
    tempDir,
    workflow,
    undefined,
    executor,
  );
  const run = await storeInterruptedAt(runRepo, workflow, "main", {
    stepName: "deploy",
  });
  const claimStore = new InMemoryContinuationClaimStore();
  return { workflow, executor, runRepo, service, run, claimStore };
}

const AUTOMATIC = { kind: "automatic", takeover: false } as const;

Deno.test("recover: an automatic recovery claims the interrupted record and keeps the claim", async () => {
  await withTempDir(async (tempDir) => {
    const { workflow, runRepo, service, run, claimStore } =
      await guardedInterrupted(tempDir);
    const holder = serveHolder("a");
    service.continuationClaims = claimsFor(claimStore, holder);
    const key = await suspensionKeyOf(run);

    const { run: finished } = await finishedRun(
      service.recover(workflow.name, {
        runId: run.id,
        instanceId: "a",
        automatic: { holder, continuation: AUTOMATIC },
      }),
    );

    assertEquals(finished.status, "succeeded");
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.autoContinuation?.count, 1);
    assertEquals(stored?.autoContinuation?.holder, holder);
    assertEquals(stored?.autoContinuation?.resetSteps, ["deploy"]);
    assert(
      claimStore.claims.some((c) =>
        c.holder === holder && c.suspensionKey === key
      ),
      "the claim on the interrupted record was released",
    );
  });
});

Deno.test("recover: an automatic recovery is refused while a live peer holds the interrupted record", async () => {
  await withTempDir(async (tempDir) => {
    const { workflow, executor, runRepo, service, run, claimStore } =
      await guardedInterrupted(tempDir);
    const peer = serveHolder("b");
    service.continuationClaims = claimsFor(claimStore, peer);
    await acquireContinuation(
      service.continuationClaims,
      { runId: run.id, suspensionKey: await suspensionKeyOf(run) },
      AUTOMATIC,
      new Date(),
    );
    const holder = serveHolder("a");
    service.continuationClaims = claimsFor(claimStore, holder, {
      [peer]: "alive",
    });

    await assertRejects(
      async () => {
        for await (
          const _ of service.recover(workflow.name, {
            runId: run.id,
            automatic: { holder, continuation: AUTOMATIC },
          })
        ) {
          // drain
        }
      },
      ContinuationHeldError,
    );
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.status, "interrupted");
    assertEquals(stored?.getJob("main")?.getStep("deploy")?.status, "unknown");
    assertEquals(executor.count("main/deploy"), 0);
  });
});

Deno.test("recover: an automatic recovery of a stale copy changes nothing and leaves no claim", async () => {
  await withTempDir(async (tempDir) => {
    const { workflow, executor, runRepo, service, run, claimStore } =
      await guardedInterrupted(tempDir);
    const holder = serveHolder("a");
    service.continuationClaims = claimsFor(claimStore, holder);
    service.runRecordCurrency = () => Promise.resolve(false);

    await assertRejects(
      async () => {
        for await (
          const _ of service.recover(workflow.name, {
            runId: run.id,
            automatic: { holder, continuation: AUTOMATIC },
          })
        ) {
          // drain
        }
      },
      RunRecordStaleError,
    );
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.status, "interrupted");
    assertEquals(stored?.autoContinuation, undefined);
    assertEquals(claimStore.claims, []);
    assertEquals(executor.count("main/deploy"), 0);
  });
});

Deno.test("recover: an automatic recovery marks the tracker row the resume hands over, even one not here before", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "recover-tracked-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [modelStep("deploy", { guard: "${{ true }}" })],
        }),
      ],
    });
    const tracker = new RunTrackerStore(join(tempDir, "tracker.db"));
    try {
      const { runRepo, service } = await setupRetry(tempDir, workflow, tracker);
      const run = await storeInterruptedAt(runRepo, workflow, "main", {
        stepName: "deploy",
      });
      assertEquals(tracker.findById(run.id), null);
      const holder = serveHolder("a");
      service.continuationClaims = claimsFor(
        new InMemoryContinuationClaimStore(),
        holder,
      );

      await finishedRun(
        service.recover(workflow.name, {
          runId: run.id,
          automatic: { holder, continuation: AUTOMATIC },
        }),
      );

      assertEquals(tracker.findById(run.id)?.autoContinuedFrom, "server_crash");
    } finally {
      tracker.close();
    }
  });
});

Deno.test("recover: a manual recovery takes no claim and records no automatic continuation", async () => {
  await withTempDir(async (tempDir) => {
    const { workflow, runRepo, service, run, claimStore } =
      await guardedInterrupted(tempDir);
    service.continuationClaims = claimsFor(claimStore, localHolder());

    const { run: finished } = await finishedRun(
      service.recover(workflow.name, { runId: run.id }),
    );

    assertEquals(finished.status, "succeeded");
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.autoContinuation, undefined);
  });
});

Deno.test("resume: a step queued when a crash hit cleanup runs after server_crash recovery", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-crash-cleanup-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            modelStep("a"),
            modelStep("b"),
            modelStep("notify", onStep("b", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertEquals(executor.count("main/notify"), 1);

    await interruptAndRecover(
      runRepo,
      workflow.id,
      run,
      "server_crash",
      (data) => ({
        ...data,
        status: "running",
        completedAt: undefined,
        jobs: data.jobs.map((job) => ({
          ...job,
          status: "running",
          completedAt: undefined,
          steps: job.steps.map((step) =>
            step.stepName === "notify"
              ? { ...step, status: "running", completedAt: undefined }
              : step
          ),
        })),
      }),
    );
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.getJob("main")!.getStep("b")!.status, "succeeded");
    assertEquals(executor.count("main/b"), 1);
    assertEquals(executor.count("main/notify"), 2);
    assertEquals(resumed.getJob("main")!.getStep("a")!.status, "succeeded");
    assertEquals(executor.count("main/a"), 2);
    assertEquals(resumed.status, "succeeded");
  });
});

function gatedCleanupWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        concurrency: 1,
        steps: [
          modelStep("a"),
          modelStep("b"),
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("go?"),
            dependsOn: [{ step: "a", condition: TriggerCondition.always() }],
          }),
        ],
      }),
    ],
  });
}

Deno.test("resume: a step queued when --timeout fired runs once cleanup's gate is approved, and the cancelled step fails the run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = gatedCleanupWorkflow("resume-timeout-gate-wf");
    const executor = new AbortingStepExecutor("a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "suspended");
    assertCancelledBeforeStart(run, "main", ["b"]);
    const gate = run.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, run);

    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.getJob("main")!.getStep("b")!.status, "succeeded");
    assertEquals(executor.count("main/b"), 1);
    assertEquals(resumed.status, "failed");
    assertEquals(resumed.failedSteps().map((s) => s.stepName), ["a"]);
  });
});

Deno.test("resume: a --timeout abort records the timeout as the run's cancel_reason (swamp-club#2594)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-timeout-reason-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work", onStep("gate", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor(
      "work",
      "reject",
      null,
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(
      run.tags.cancel_reason,
      "The operation was aborted due to timeout",
    );
  });
});

Deno.test("resume: --from reruns the work the abort settled beside the entry step", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = gatedCleanupWorkflow("resume-from-settled-wf");
    const executor = new AbortingStepExecutor("a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "suspended");
    const main = run.getJob("main")!;
    const gate = main.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: false,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.fail("Approval rejected");
    main.fail();
    run.complete();
    assertEquals(run.status, "failed");
    await runRepo.save(workflow.id, run);

    await drainResume(service, workflow.name, run.id, { fromStep: "a" });

    const stored = (await runRepo.findById(workflow.id, run.id))!;
    assertEquals(stored.status, "suspended");
    assertEquals(stored.getJob("main")!.getStep("a")!.status, "succeeded");
    assertEquals(stored.getJob("main")!.getStep("b")!.status, "succeeded");
    assertEquals(executor.count("main/a"), 2);
    assertEquals(executor.count("main/b"), 1);
  });
});

Deno.test("resume: --from reruns settled work without rerunning a same-named step another job finished", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-from-settled-same-name-wf",
      jobs: [
        Job.create({ name: "pre", steps: [modelStep("notify")] }),
        Job.create({
          name: "main",
          concurrency: 1,
          dependsOn: [{ job: "pre", condition: TriggerCondition.succeeded() }],
          steps: [
            modelStep("a"),
            modelStep("notify"),
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
              dependsOn: [{ step: "a", condition: TriggerCondition.always() }],
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "suspended");
    assertCancelledBeforeStart(run, "main", ["notify"]);
    assertEquals(executor.count("pre/notify"), 1);
    const main = run.getJob("main")!;
    const gate = main.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: false,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.fail("Approval rejected");
    main.fail();
    run.complete();
    await runRepo.save(workflow.id, run);

    await drainResume(service, workflow.name, run.id, { fromStep: "a" });

    const stored = (await runRepo.findById(workflow.id, run.id))!;
    assertEquals(stored.getJob("main")!.getStep("notify")!.status, "succeeded");
    assertEquals(executor.count("main/notify"), 1);
    assertEquals(stored.getJob("pre")!.status, "succeeded");
    assertEquals(executor.count("pre/notify"), 1);
  });
});

function removedTeardownWorkflow(
  withTeardown: boolean,
  id?: WorkflowId,
): Workflow {
  const after = (condition: TriggerCondition) => [{ job: "main", condition }];
  return Workflow.create({
    id,
    name: "resume-from-removed-teardown-wf",
    jobs: [
      Job.create({
        name: "main",
        concurrency: 1,
        steps: [modelStep("a"), modelStep("b")],
      }),
      ...(withTeardown
        ? [Job.create({
          name: "teardown",
          dependsOn: after(TriggerCondition.succeeded()),
          steps: [modelStep("t")],
        })]
        : []),
      Job.create({
        name: "approve",
        dependsOn: after(TriggerCondition.completed()),
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
        ],
      }),
    ],
  });
}

Deno.test("resume: --from refuses a failed run whose removed job holds work the abort settled, instead of stranding it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = removedTeardownWorkflow(true);
    const executor = new AbortingStepExecutor("a");
    const { workflowRepo, runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "suspended");
    const teardown = run.getJob("teardown")!;
    assertEquals(teardown.status, "skipped");
    assertEquals(teardown.getStep("t")!.settledByAbort, true);
    const approve = run.getJob("approve")!;
    const gate = approve.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: false,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.fail("Approval rejected");
    approve.fail();
    run.complete();
    assertEquals(run.status, "failed");
    await runRepo.save(workflow.id, run);
    await workflowRepo.save(removedTeardownWorkflow(false, workflow.id));
    const stored = JSON.stringify(
      (await runRepo.findById(workflow.id, run.id))!.toData(),
    );
    const saves = runRepo.saves;

    const error = await assertRejects(
      () => drainResume(service, workflow.name, run.id, { fromStep: "a" }),
      UserError,
      `Job "teardown" is in the run but not in the workflow.`,
    );
    assertStringIncludes(error.message, "Start a new run.");

    assertEquals(runRepo.saves, saves);
    assertEquals(
      JSON.stringify((await runRepo.findById(workflow.id, run.id))!.toData()),
      stored,
    );
    assertEquals(executor.count("main/a"), 1);
  });
});

Deno.test("resume: a job the abort ended unknown runs its undecided step once cleanup's gate is approved", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-undecided-job-wf",
      jobs: [
        Job.create({
          name: "provision",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
        Job.create({
          name: "main",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.always(),
          }],
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.status, "suspended");
    assertUndecided(run, "provision", ["create"]);
    assertEquals(run.getJob("provision")!.status, "unknown");
    const gate = run.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, run);

    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(
      resumed.getJob("provision")!.getStep("create")!.status,
      "succeeded",
    );
    assertEquals(executor.count("provision/create"), 1);
    assertEquals(resumed.getJob("provision")!.status, "succeeded");
    assertEquals(resumed.status, "succeeded");
  });
});

async function approveCleanupGate(
  runRepo: InMemoryWorkflowRunRepository,
  workflow: Workflow,
  run: WorkflowRun,
): Promise<void> {
  assertEquals(run.status, "suspended");
  const gate = run.getJob("main")!.getStep("gate")!;
  gate.recordApprovalDecision({
    approved: true,
    decidedBy: "user:test",
    decidedAt: new Date().toISOString(),
  });
  gate.succeed();
  await runRepo.save(workflow.id, run);
}

Deno.test("resume: a dependent cleanup skipped on an undecided step runs once the step runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-undecided-dependent-wf",
      jobs: [
        Job.create({
          name: "provision",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
            modelStep(
              "configure",
              onStep("create", TriggerCondition.succeeded()),
            ),
          ],
        }),
        Job.create({
          name: "main",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.always(),
          }],
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertUndecided(run, "provision", ["create"]);
    assertEquals(
      run.getJob("provision")!.getStep("configure")!.status,
      "skipped",
    );
    await approveCleanupGate(runRepo, workflow, run);

    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    const provision = resumed.getJob("provision")!;
    assertEquals(provision.getStep("create")!.status, "succeeded");
    assertEquals(provision.getStep("configure")!.status, "succeeded");
    assertEquals(executor.count("provision/configure"), 1);
    assertEquals(resumed.status, "succeeded");
  });
});

Deno.test("resume: a dependent cleanup skipped on a cancelled step runs once the step runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-cancelled-dependent-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            modelStep("a"),
            modelStep("b"),
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
              dependsOn: [{ step: "a", condition: TriggerCondition.always() }],
            }),
            modelStep("ship", onStep("b", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertEquals(run.getJob("main")!.getStep("ship")!.status, "skipped");
    await approveCleanupGate(runRepo, workflow, run);

    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.getJob("main")!.getStep("b")!.status, "succeeded");
    assertEquals(resumed.getJob("main")!.getStep("ship")!.status, "succeeded");
    assertEquals(executor.count("main/ship"), 1);
    assertEquals(resumed.status, "failed");
    assertEquals(resumed.failedSteps().map((s) => s.stepName), ["a"]);
  });
});

Deno.test("resume: a job cleanup skipped on an undecided job runs once that job succeeds", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-undecided-dependent-job-wf",
      jobs: [
        Job.create({
          name: "provision",
          steps: [
            modelStep("create", {
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
        Job.create({
          name: "deploy",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("push")],
        }),
        Job.create({
          name: "main",
          dependsOn: [{
            job: "provision",
            condition: TriggerCondition.always(),
          }],
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("__guard_create", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );
    assertEquals(run.getJob("provision")!.status, "unknown");
    assertEquals(run.getJob("deploy")!.status, "skipped");
    await approveCleanupGate(runRepo, workflow, run);

    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.getJob("provision")!.status, "succeeded");
    assertEquals(resumed.getJob("deploy")!.status, "succeeded");
    assertEquals(executor.count("deploy/push"), 1);
    assertEquals(resumed.status, "succeeded");
  });
});

Deno.test("resume: a step that failed before its suspended run resumed fails the job", async () => {
  for (const allowFailure of [false, true]) {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "resume-prior-failure-wf",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("go?"),
              }),
              Step.create({
                name: "side",
                task: StepTask.model("test-model", "run"),
                allowFailure,
              }),
              modelStep("work", onStep("gate", TriggerCondition.succeeded())),
            ],
          }),
        ],
      });
      const { runRepo, executor, service } = await setupRetry(
        tempDir,
        workflow,
      );
      executor.failing.add("side");
      const suspended = await suspendAndApprove(service, runRepo, workflow);
      assertEquals(
        suspended.getJob("main")!.getStep("side")!.status,
        "failed",
      );

      const resumed = await drainResume(service, workflow.name, suspended.id);

      assert(resumed !== undefined, "the resume did not complete");
      assertEquals(
        executor.count("main/work"),
        1,
        `allowFailure ${allowFailure}`,
      );
      assertEquals(
        resumed.status,
        allowFailure ? "succeeded" : "failed",
        `allowFailure ${allowFailure}`,
      );
      assertEquals(
        resumed.getJob("main")!.status,
        allowFailure ? "succeeded" : "failed",
      );
    });
  }
});

class SignalHonoringExecutor extends CountingStepExecutor {
  private abortAt?: string;
  private controller = new AbortController();

  arm(abortAt: string): AbortSignal {
    this.abortAt = abortAt;
    this.controller = new AbortController();
    return this.controller.signal;
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const startedAborted = ctx.signal.aborted;
    const result = await super.execute(step, ctx);
    const abortsHere = ctx.stepName === this.abortAt &&
      !this.controller.signal.aborted;
    if (abortsHere) this.controller.abort();
    if (startedAborted || abortsHere) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    return result;
  }
}

/**
 * jobs in a level start in name order, so an extra job named after work queues
 * behind it
 */
function resumeCleanupWorkflow(
  name: string,
  opts: { cleanups?: string[]; extra?: Job[]; concurrency?: number } = {},
): Workflow {
  return Workflow.create({
    name,
    concurrency: opts.concurrency,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
          modelStep("post", onStep("gate", TriggerCondition.succeeded())),
        ],
      }),
      Job.create({
        name: "work",
        dependsOn: [{ job: "main", condition: TriggerCondition.succeeded() }],
        steps: [modelStep("w")],
      }),
      ...(opts.extra ?? []),
      ...(opts.cleanups ?? ["cleanup"]).map((cleanup) =>
        Job.create({
          name: cleanup,
          dependsOn: [{ job: "work", condition: TriggerCondition.always() }],
          steps: [modelStep("c")],
        })
      ),
    ],
  });
}

async function resumeUntilAborted(
  service: WorkflowExecutionService,
  workflow: Workflow,
  runId: string,
  signal: AbortSignal,
): Promise<WorkflowRun> {
  const { run } = await finishedRun(
    service.resume(workflow.name, runId, { signal }),
  );
  return run;
}

Deno.test("resume cleanup: an always-gated cleanup job runs after the resume's abort fails a job", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-job-wf");
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("w"),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("work")!.status, "failed");
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(run.getJob("cleanup")!.getStep("c")!.status, "succeeded");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

Deno.test("resume cleanup: every always-gated cleanup job in a level runs after the resume's abort", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-jobs-wf", {
      cleanups: ["cleanup-a", "cleanup-b"],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("w"),
    );

    assertEquals(run.status, "cancelled");
    for (const cleanup of ["cleanup-a", "cleanup-b"]) {
      assertEquals(run.getJob(cleanup)!.status, "succeeded", cleanup);
      assertEquals(executor.count(`${cleanup}/c`), 1, cleanup);
    }
  });
});

Deno.test("resume cleanup: a succeeded-gated job in the cleanup level is skipped as not started", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-skip-wf", {
      extra: [
        Job.create({
          name: "deploy",
          dependsOn: [{
            job: "work",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("d")],
        }),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("w"),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(run.getJob("deploy")!.status, "skipped");
    assertEquals(run.getJob("deploy")!.getStep("d")!.settledByAbort, true);
    assertEquals(executor.count("deploy/d"), 0);
  });
});

Deno.test("resume cleanup: a job queued behind workflow concurrency when the resume's abort fires is cancelled, so a completed-gated cleanup job runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-queued-wf", {
      concurrency: 1,
      cleanups: [],
      extra: [
        Job.create({
          name: "x-queued",
          dependsOn: [{
            job: "main",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("q")],
        }),
        Job.create({
          name: "teardown",
          dependsOn: [{
            job: "x-queued",
            condition: TriggerCondition.completed(),
          }],
          steps: [modelStep("t")],
        }),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("w"),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("work")!.status, "failed");
    assertEquals(run.getJob("x-queued")!.status, "failed");
    assertCancelledBeforeStart(run, "x-queued", ["q"]);
    assertEquals(executor.count("x-queued/q"), 0);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("resume cleanup: a queued job whose name is written with an input expression is settled", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-expr-wf", {
      concurrency: 1,
      extra: [
        Job.create({
          name: "x-queued-${{ inputs.env }}",
          dependsOn: [{
            job: "main",
            condition: TriggerCondition.succeeded(),
          }],
          steps: [modelStep("q")],
        }),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow, {
      env: "prod",
    });

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("w"),
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "x-queued-prod", ["q"]);
    assertEquals(run.getJob("x-queued-prod")!.status, "failed");
    assertEquals(executor.count("x-queued-prod/q"), 0);
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
  });
});

Deno.test("resume cleanup: a resume aborted before it starts settles the approved gate's job it never started, then runs cleanup", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = resumeCleanupWorkflow("resume-cleanup-preaborted-wf", {
      extra: [Job.create({ name: "side", steps: [modelStep("s")] })],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    assertEquals(suspended.getJob("main")!.status, "running");

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("work")!.status, "skipped");
    assertEquals(executor.count("work/w"), 0);
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

function inheritedJobWorkflow(
  name: string,
  opts: { post?: Step; extra?: Job[]; alone?: boolean } = {},
): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
          opts.post ??
            modelStep("post", onStep("gate", TriggerCondition.succeeded())),
        ],
      }),
      ...(opts.alone
        ? []
        : [Job.create({ name: "side", steps: [modelStep("s")] })]),
      ...(opts.extra ?? []),
    ],
  });
}

function jobOn(
  name: string,
  dependency: string,
  condition: TriggerCondition,
  steps: Step[] = [modelStep("t")],
): Job {
  return Job.create({
    name,
    dependsOn: [{ job: dependency, condition }],
    steps,
  });
}

Deno.test("resume cleanup: an always-gated teardown on the job a resume never started runs only once that job is settled", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-teardown-wf", {
      extra: [
        jobOn("teardown", "main", TriggerCondition.always()),
        jobOn("report", "main", TriggerCondition.completed()),
        jobOn("next", "main", TriggerCondition.succeeded()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    const main = run.getJob("main")!;
    assertEquals(main.status, "failed");
    assertCancelledBeforeStart(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    const teardown = run.getJob("teardown")!;
    assertEquals(teardown.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
    assert(
      main.completedAt!.getTime() <= teardown.startedAt!.getTime(),
      "teardown started before main was settled",
    );
    assertEquals(run.getJob("report")!.status, "succeeded");
    assertEquals(executor.count("report/t"), 1);
    assertEquals(run.getJob("next")!.status, "skipped");
    assertEquals(executor.count("next/t"), 0);
  });
});

Deno.test("resume cleanup: a job a resume never started with an undecided guarded step ends unknown", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-undecided-wf", {
      post: modelStep("post", {
        ...onStep("gate", TriggerCondition.succeeded()),
        guard: "${{ false }}",
      }),
      extra: [
        jobOn("teardown", "main", TriggerCondition.always()),
        jobOn("rollback", "main", TriggerCondition.failed()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "unknown");
    assertUndecided(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
    assertEquals(run.getJob("rollback")!.status, "skipped");
    assertEquals(executor.count("rollback/t"), 0);
  });
});

Deno.test("resume cleanup: a job a resume never started whose remaining steps are skipped succeeds, so its teardowns run as cleanup jobs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-skipped-wf", {
      post: modelStep("post", onStep("gate", TriggerCondition.failed())),
      extra: [
        jobOn("teardown", "main", TriggerCondition.always()),
        jobOn("audit", "main", TriggerCondition.always()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "succeeded");
    const post = run.getJob("main")!.getStep("post")!;
    assertEquals(post.status, "skipped");
    assertEquals(post.settledByAbort, true);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
    assertEquals(run.getJob("audit")!.status, "succeeded");
    assertEquals(executor.count("audit/t"), 1);
  });
});

Deno.test("resume cleanup: a job a resume never started is settled when the abort leaves it queued behind job concurrency", async () => {
  await withTempDir(async (tempDir) => {
    // Jobs in a level start in name order, so with one job permit a-side,
    // suspended at its own gate, runs ahead of main; its abort keeps main
    // from ever getting the permit.
    const workflow = Workflow.create({
      name: "resume-cleanup-queued-inherited-wf",
      concurrency: 1,
      jobs: [
        Job.create({
          name: "a-side",
          steps: [
            Step.create({
              name: "gate2",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("s", onStep("gate2", TriggerCondition.succeeded())),
          ],
        }),
        Job.create({
          name: "main",
          steps: [
            Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
            modelStep("post", onStep("gate", TriggerCondition.succeeded())),
          ],
        }),
        jobOn("teardown", "main", TriggerCondition.always()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    assertEquals(suspended.getJob("a-side")!.status, "running");
    assertEquals(suspended.getJob("main")!.status, "running");
    const gate2 = suspended.getJob("a-side")!.getStep("gate2")!;
    gate2.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate2.succeed();
    await runRepo.save(workflow.id, suspended);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("s"),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("a-side/s"), 1);
    assertEquals(run.getJob("a-side")!.status, "failed");
    assertEquals(run.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("resume cleanup: a --from resume aborted before it starts settles a job the failed run left running", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-retry-wf", {
      extra: [jobOn("teardown", "main", TriggerCondition.always())],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    // A failed run that still holds main running with its approved post
    // pending, and side failed, so --from s resets side and re-enters the
    // level without ever starting main.
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    const data = suspended.toData();
    data.status = "failed";
    for (const job of data.jobs) {
      if (job.jobName !== "side") continue;
      job.status = "failed";
      for (const step of job.steps) {
        step.status = "failed";
        step.error = "boom";
      }
    }
    await runRepo.save(workflow.id, WorkflowRun.fromData(data));

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: AbortSignal.abort(),
        fromStep: "s",
      }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("side")!.status, "failed");
    assertCancelledBeforeStart(run, "side", ["s"]);
    assertEquals(executor.count("side/s"), 1);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("resume cleanup: the approved work of a job a resume never started runs once a later resume reopens it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-reopen-wf", {
      extra: [
        jobOn("teardown", "main", TriggerCondition.always(), [
          Step.create({
            name: "tgate",
            task: StepTask.manualApproval("tear?"),
          }),
          modelStep("t", onStep("tgate", TriggerCondition.succeeded())),
        ]),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const cleanup = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );
    assertEquals(cleanup.status, "suspended");
    assertEquals(cleanup.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(cleanup, "main", ["post"]);
    const tgate = cleanup.getJob("teardown")!.getStep("tgate")!;
    tgate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    tgate.succeed();
    await runRepo.save(workflow.id, cleanup);

    const run = await resumeUntilAborted(
      service,
      workflow,
      cleanup.id,
      new AbortController().signal,
    );

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("main")!.status, "succeeded");
    assertEquals(run.getJob("main")!.getStep("post")!.status, "succeeded");
    assertEquals(executor.count("main/post"), 1);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
  });
});

class AbortAfterSuccessExecutor extends CountingStepExecutor {
  private readonly controller = new AbortController();

  constructor(private readonly abortAfter: string) {
    super();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const result = await super.execute(step, ctx);
    if (ctx.stepName === this.abortAfter) this.controller.abort();
    return result;
  }
}

Deno.test("resume cleanup: a resume aborted before it starts does not start the suspended job alone in its level (swamp-club#2898)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-alone-wf", {
      alone: true,
      extra: [
        jobOn("teardown", "main", TriggerCondition.always()),
        jobOn("next", "main", TriggerCondition.succeeded()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
    assertEquals(run.getJob("next")!.status, "skipped");
    assertEquals(executor.count("next/t"), 0);
  });
});

Deno.test("resume cleanup: a job alone in its level a resume never started with an undecided guarded step ends unknown", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-alone-undecided-wf", {
      alone: true,
      post: modelStep("post", {
        ...onStep("gate", TriggerCondition.succeeded()),
        guard: "${{ false }}",
      }),
      extra: [jobOn("teardown", "main", TriggerCondition.always())],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "unknown");
    assertUndecided(run, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    assertEquals(run.getJob("teardown")!.status, "succeeded");
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("resume cleanup: the approved work of a job alone in its level a resume never started runs once a later resume reopens it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = inheritedJobWorkflow("resume-cleanup-alone-reopen-wf", {
      alone: true,
      extra: [
        jobOn("teardown", "main", TriggerCondition.always(), [
          Step.create({
            name: "tgate",
            task: StepTask.manualApproval("tear?"),
          }),
          modelStep("t", onStep("tgate", TriggerCondition.succeeded())),
        ]),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const cleanup = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );
    assertEquals(cleanup.status, "suspended");
    assertCancelledBeforeStart(cleanup, "main", ["post"]);
    assertEquals(executor.count("main/post"), 0);
    const tgate = cleanup.getJob("teardown")!.getStep("tgate")!;
    tgate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    tgate.succeed();
    await runRepo.save(workflow.id, cleanup);

    const run = await resumeUntilAborted(
      service,
      workflow,
      cleanup.id,
      new AbortController().signal,
    );

    assertEquals(run.status, "succeeded");
    assertEquals(run.getJob("main")!.getStep("post")!.status, "succeeded");
    assertEquals(executor.count("main/post"), 1);
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("run cleanup: a run aborted before it starts starts no job, with one job per level as with several (swamp-club#2898)", async () => {
  await withTempDir(async (tempDir) => {
    for (const sharing of [false, true]) {
      const workflow = Workflow.create({
        name: `run-cleanup-preaborted-${sharing ? "shared" : "alone"}-wf`,
        jobs: [
          Job.create({ name: "main", steps: [modelStep("a")] }),
          ...(sharing
            ? [Job.create({ name: "side", steps: [modelStep("s")] })]
            : []),
          jobOn("teardown", "main", TriggerCondition.always()),
        ],
      });
      const executor = new SignalHonoringExecutor();
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        executor,
      );

      const { run } = await finishedRun(
        service.run(workflow.name, { signal: AbortSignal.abort() }),
      );

      assertEquals(run.status, "cancelled");
      assertEquals(executor.calls.size, 0);
      assertEquals(run.getJob("main")!.status, "failed");
      assertCancelledBeforeStart(run, "main", ["a"]);
      assertEquals(run.getJob("teardown")!.status, "failed");
      assertCancelledBeforeStart(run, "teardown", ["t"]);
    }
  });
});

Deno.test("run cleanup: a job alone in its level is not started when the abort fired while the level before it succeeded", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "run-cleanup-between-levels-wf",
      jobs: [
        Job.create({ name: "first", steps: [modelStep("a")] }),
        jobOn("second", "first", TriggerCondition.succeeded(), [
          modelStep("b"),
        ]),
      ],
    });
    const executor = new AbortAfterSuccessExecutor("a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await finishedRun(
      service.run(workflow.name, { signal: executor.signal }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("first")!.status, "succeeded");
    assertEquals(executor.count("first/a"), 1);
    assertEquals(run.getJob("second")!.status, "failed");
    assertCancelledBeforeStart(run, "second", ["b"]);
    assertEquals(executor.count("second/b"), 0);
  });
});

Deno.test("run cleanup: a cleanup job alone in its level still runs after the abort failed the job before it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "run-cleanup-alone-cleanup-wf",
      jobs: [
        Job.create({ name: "work", steps: [modelStep("w")] }),
        jobOn("cleanup", "work", TriggerCondition.always(), [modelStep("c")]),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await finishedRun(
      service.run(workflow.name, { signal: executor.arm("w") }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("work")!.status, "failed");
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

Deno.test("resume cleanup: a job suspended in cleanup mode runs its approved work when a later resume's abort reaches its level", async () => {
  await withTempDir(async (tempDir) => {
    // The first run's abort in w settles x-queued, and cleanup suspends main
    // at its gate. The resume reopens x-queued and aborts in q, while main is
    // still running from the suspension in the next level.
    const workflow = Workflow.create({
      name: "resume-cleanup-inherited-wf",
      concurrency: 1,
      jobs: [
        Job.create({ name: "work", steps: [modelStep("w")] }),
        Job.create({ name: "x-queued", steps: [modelStep("q")] }),
        Job.create({
          name: "main",
          dependsOn: [{ job: "work", condition: TriggerCondition.always() }],
          steps: [
            Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
            modelStep("post", onStep("gate", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run: suspended } = await runUntilAborted(
      service,
      workflow,
      executor.arm("w"),
    );
    assertEquals(suspended.status, "suspended");
    assertCancelledBeforeStart(suspended, "x-queued", ["q"]);
    assertEquals(suspended.getJob("main")!.status, "running");
    const gate = suspended.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "user:test",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(workflow.id, suspended);

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      executor.arm("q"),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("x-queued")!.status, "failed");
    assertEquals(run.getJob("main")!.status, "succeeded");
    assertEquals(run.getJob("main")!.getStep("post")!.status, "succeeded");
    assertEquals(executor.count("main/post"), 1);
  });
});

class AbortOnSaveRepository extends SpyWorkflowRunRepository {
  readonly controller = new AbortController();

  constructor(private readonly when: (run: WorkflowRun) => boolean) {
    super();
  }

  override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    if (!this.controller.signal.aborted && this.when(run)) {
      this.controller.abort();
    }
    return super.save(workflowId, run);
  }
}

Deno.test("resume cleanup: a job that failed before the suspension enters cleanup mode when the resume's abort lands between levels", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-cleanup-prior-failure-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
            modelStep("post", onStep("gate", TriggerCondition.succeeded())),
          ],
        }),
        Job.create({ name: "bad", steps: [modelStep("b")] }),
        Job.create({
          name: "mid",
          dependsOn: [{ job: "main", condition: TriggerCondition.succeeded() }],
          steps: [modelStep("m")],
        }),
        Job.create({
          name: "cleanup",
          dependsOn: [
            { job: "bad", condition: TriggerCondition.always() },
            { job: "mid", condition: TriggerCondition.always() },
          ],
          steps: [modelStep("c")],
        }),
      ],
    });
    const executor = new SignalHonoringExecutor();
    executor.failing.add("b");
    // mid is saved succeeded only by the save that ends its level, so the
    // abort lands after that level and before cleanup's.
    const repo = new AbortOnSaveRepository((run) =>
      run.getJob("mid")?.status === "succeeded"
    );
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
      repo,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    assertEquals(suspended.getJob("bad")!.status, "failed");

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      repo.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("mid")!.status, "succeeded");
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(executor.count("cleanup/c"), 1);
  });
});

async function registerWriteThenThrowModel(): Promise<ModelType> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-2602/write-then-throw-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      state: {
        description: "state written before the failure",
        schema: z.object({ value: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      run: {
        description: "writes state, then fails",
        arguments: z.object({}),
        execute: async (_args, context) => {
          await context.writeResource!("state", "state", { value: "partial" });
          throw new Error("deploy blew up");
        },
      },
    },
  });
  return modelType;
}

async function runToCompletion(
  service: WorkflowExecutionService,
  workflowName: string,
  inputs?: Record<string, unknown>,
): Promise<{ run: WorkflowRun; events: WorkflowExecutionEvent[] }> {
  const events: WorkflowExecutionEvent[] = [];
  let run: WorkflowRun | undefined;
  for await (const event of service.run(workflowName, { inputs })) {
    events.push(event);
    if (event.kind === "completed") run = event.run;
  }
  assert(run, "expected a completed run");
  return { run, events };
}

function failureRetrievalCommands(
  events: WorkflowExecutionEvent[],
): string[] | undefined {
  const [summary] = completedReport(events, "@swamp/workflow-summary");
  const failures = summary?.json.failures as
    | Array<{ retrievalCommands: string[] }>
    | undefined;
  return failures?.[0]?.retrievalCommands;
}

function assertDataQueryForState(commands: string[] | undefined): void {
  assertEquals(commands?.length, 1);
  const [command] = commands!;
  assertStringIncludes(command, "swamp data query 'workflowRunId == ");
  assertStringIncludes(command, "&& stepName == ");
  assertStringIncludes(command, '&& name == "state" && version == ');
}

function completedReport(
  events: WorkflowExecutionEvent[],
  reportName: string,
): Extract<WorkflowExecutionEvent, { kind: "report_completed" }>[] {
  return events.filter((
    e,
  ): e is Extract<WorkflowExecutionEvent, { kind: "report_completed" }> =>
    e.kind === "report_completed" && e.reportName === reportName
  );
}

Deno.test("run(): a failed model-method step records its report artifacts and both summaries list the data it wrote", async () => {
  const modelType = await registerWriteThenThrowModel();
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "failer",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, definition);

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "failed-step-reports",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "fail-step",
              task: StepTask.model("failer", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );
      const { run, events } = await runToCompletion(service, workflow.name);

      const stepRun = run.getJob("job1")?.getStep("fail-step");
      assertEquals(stepRun?.status, "failed");
      const names = stepRun!.dataArtifacts.map((a) => a.name).sort();
      assertEquals(names, [
        "report-swamp-method-summary",
        "report-swamp-method-summary-json",
        "state",
      ]);

      const [methodSummary] = completedReport(events, "@swamp/method-summary");
      assertStringIncludes(methodSummary.markdown, "state");
      assertEquals(methodSummary.markdown.includes("No data output."), false);

      assertDataQueryForState(failureRetrievalCommands(events));
      const [workflowSummary] = completedReport(
        events,
        "@swamp/workflow-summary",
      );
      assertEquals(workflowSummary.markdown.includes("No data output."), false);
    } finally {
      catalogStore.close();
    }
  });
});

async function runInitiatedBy(
  service: WorkflowExecutionService,
  workflowName: string,
  initiatedBy: string,
): Promise<WorkflowExecutionEvent[]> {
  const events: WorkflowExecutionEvent[] = [];
  for await (const event of service.run(workflowName, { initiatedBy })) {
    events.push(event);
  }
  return events;
}

function methodSummaryProvenance(
  events: WorkflowExecutionEvent[],
): Record<string, unknown> {
  const [summary] = completedReport(events, "@swamp/method-summary");
  assert(summary, "expected a completed method-summary report");
  return summary.json.provenance as Record<string, unknown>;
}

Deno.test("run(): a step's method summary carries its workflow provenance on success and failure (swamp-club#3722)", async () => {
  const failerType = await registerWriteThenThrowModel();
  await withTempDir(async (tempDir) => {
    const okType = await registerMethodModel(
      tempDir,
      ["ok-model"],
      () => Promise.resolve({}),
    );
    await new YamlDefinitionRepository(tempDir).save(
      failerType,
      Definition.create({ name: "failer", type: failerType.normalized }),
    );

    const workflowRepo = new InMemoryWorkflowRepository();
    const okWorkflow = Workflow.create({
      name: "provenance-ok",
      jobs: [
        Job.create({ name: "job1", steps: [methodStep("ok", "ok-model")] }),
      ],
    });
    const failWorkflow = Workflow.create({
      name: "provenance-fail",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "fail-step",
              task: StepTask.model("failer", "run"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(okWorkflow);
    await workflowRepo.save(failWorkflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );

      const cases = [
        { workflow: okWorkflow, step: "ok" },
        { workflow: failWorkflow, step: "fail-step" },
      ];
      for (const { workflow, step } of cases) {
        const events = await runInitiatedBy(
          service,
          workflow.name,
          "user:alice",
        );
        const started = events.find((e) => e.kind === "started");
        assert(started?.kind === "started");
        const provenance = methodSummaryProvenance(events);
        assertEquals(provenance.triggeredBy, "workflow", step);
        assertEquals(provenance.workflowId, workflow.id, step);
        assertEquals(provenance.workflowRunId, started.runId, step);
        assertEquals(provenance.stepName, step, step);
        assertEquals(provenance.initiatedBy, "user:alice", step);
        assertEquals(provenance.modelVersion, "2026.01.01.1", step);
        assertEquals(typeof provenance.definitionHash, "string", step);
      }

      const [output] = await methodRunOutputs(tempDir, okType);
      assertEquals(output.provenance.initiatedBy, "user:alice");
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("run(): an edited definition changes the step's method summary definition hash (swamp-club#3722)", async () => {
  await withTempDir(async (tempDir) => {
    const modelType = await registerMethodModel(
      tempDir,
      ["ok-model"],
      () => Promise.resolve({}),
    );
    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = Workflow.create({
      name: "provenance-edit",
      jobs: [
        Job.create({ name: "job1", steps: [methodStep("ok", "ok-model")] }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );
      const definitionRepo = new YamlDefinitionRepository(tempDir);

      const first = methodSummaryProvenance(
        await runInitiatedBy(service, workflow.name, "user:alice"),
      );
      const definition = await definitionRepo.findByName(
        modelType,
        "ok-model",
      );
      assert(definition);
      definition.setTag("edited", "yes");
      await definitionRepo.save(modelType, definition);
      const second = methodSummaryProvenance(
        await runInitiatedBy(service, workflow.name, "user:alice"),
      );

      assertEquals(first.modelVersion, second.modelVersion);
      assertEquals(first.definitionHash === second.definitionHash, false);
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("run(): a different step input leaves the step's method summary definition hash unchanged (swamp-club#3722)", async () => {
  await withTempDir(async (tempDir) => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const modelType = ModelType.create(
      `@test-3722/path-${crypto.randomUUID().slice(0, 8)}`,
    );
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      resources: {},
      methods: {
        execute: {
          description: "takes a path",
          arguments: z.object({ path: z.string() }),
          execute: () => Promise.resolve({}),
        },
      },
    });
    const stored = Definition.create({
      name: "path-model",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, stored);

    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = Workflow.create({
      name: "provenance-inputs",
      inputs: { properties: { path: { type: "string" } } },
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "use-path",
              task: StepTask.model("path-model", "execute", {
                path: "${{ inputs.path }}",
              }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );

      const hashes: unknown[] = [];
      for (const path of ["/srv/a", "/srv/b"]) {
        const events: WorkflowExecutionEvent[] = [];
        for await (
          const event of service.run(workflow.name, { inputs: { path } })
        ) {
          events.push(event);
        }
        hashes.push(methodSummaryProvenance(events).definitionHash);
      }

      const storedHash = await stored.computeHash();
      assertEquals(hashes, [storedHash, storedHash]);
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("run(): failed forEach iterations record their own vary-suffixed report artifacts", async () => {
  const modelType = await registerWriteThenThrowModel();
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "failer",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, definition);

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "failed-foreach-reports",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "deploy-${{ self.env }}",
              task: StepTask.model("failer", "run"),
              forEach: { item: "env", in: "${{ inputs.envs }}" },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );
      const { run } = await runToCompletion(service, workflow.name, {
        envs: ["dev", "prod"],
      });

      for (const env of ["dev", "prod"]) {
        const stepRun = run.getJob("job1")?.getStep(`deploy-${env}`);
        assertEquals(stepRun?.status, "failed");
        const reports = stepRun!.dataArtifacts.filter((a) =>
          a.name.startsWith("report-")
        );
        assertEquals(reports.map((a) => a.name).sort(), [
          `report-swamp-method-summary-${env}`,
          `report-swamp-method-summary-${env}-json`,
        ]);
        assertEquals(reports[0].tags.varySuffix, env);
      }
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("resume: the workflow summary lists the data a step that fails after approval wrote", async () => {
  const modelType = await registerWriteThenThrowModel();
  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "failer",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, definition);

    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "resume-failure-data",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "after-gate",
              task: StepTask.model("failer", "run"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );

      const suspended = await service.execute(workflow.name);
      assertEquals(suspended.status, "suspended");
      const toApprove = await runRepo.findById(workflow.id, suspended.id);
      const waiting = toApprove!.findWaitingApprovalStep()!;
      toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
      await runRepo.save(workflow.id, toApprove!);

      const events: WorkflowExecutionEvent[] = [];
      for await (const event of service.resume(workflow.name, suspended.id)) {
        events.push(event);
      }

      assertDataQueryForState(failureRetrievalCommands(events));
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("run(): a failed step that threw a primitive still reports its own error after failure reports persist", async () => {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  const { YamlOutputRepository } = await import(
    "../../infrastructure/persistence/yaml_output_repository.ts"
  );
  const { YamlEvaluatedDefinitionRepository } = await import(
    "../../infrastructure/persistence/yaml_evaluated_definition_repository.ts"
  );
  const { DataQueryService } = await import("../data/data_query_service.ts");
  const { VaultService } = await import("../vaults/vault_service.ts");
  const { ExpressionEvaluationService } = await import(
    "../expressions/expression_evaluation_service.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-2602/primitive-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      run: {
        description: "never called; the execution service throws",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });

  await withTempDir(async (tempDir) => {
    const definitionRepo = new YamlDefinitionRepository(tempDir);
    await definitionRepo.save(
      modelType,
      Definition.create({ name: "primitive", type: modelType.normalized }),
    );
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const unifiedDataRepo = new FileSystemUnifiedDataRepository(
        tempDir,
        undefined,
        catalogStore,
      );
      const executor = new DefaultStepExecutor({
        definitionRepo,
        unifiedDataRepo,
        dataQueryService: new DataQueryService(catalogStore, unifiedDataRepo),
        outputRepo: new YamlOutputRepository(tempDir),
        evaluatedDefRepo: new YamlEvaluatedDefinitionRepository(tempDir),
        // A thrown primitive, which cannot carry artifacts.
        methodExecutionService: {
          executeWorkflow: () => Promise.reject("boom"),
        } as unknown as MethodExecutionService,
        vaultService: await VaultService.fromRepository(tempDir),
        expressionEvaluator: new ExpressionEvaluationService(
          definitionRepo,
          tempDir,
        ),
        invocationEvaluator: new ExpressionEvaluationService(
          definitionRepo,
          tempDir,
        ),
      });

      const workflowRepo = new InMemoryWorkflowRepository();
      const workflow = Workflow.create({
        name: "primitive-failure",
        jobs: [
          Job.create({
            name: "job1",
            steps: [
              Step.create({
                name: "step1",
                task: StepTask.model("primitive", "run"),
              }),
            ],
          }),
        ],
      });
      await workflowRepo.save(workflow);
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        undefined,
        catalogStore,
      );

      const { run, events } = await runToCompletion(service, workflow.name);

      assertEquals(completedReport(events, "@swamp/method-summary").length, 1);
      const stepRun = run.getJob("job1")?.getStep("step1");
      assertEquals(stepRun?.status, "failed");
      // The step records the thrown value, not a TypeError from attaching
      // artifacts to it.
      assertEquals(stepRun?.error, "boom");
    } finally {
      catalogStore.close();
    }
  });
});

class CancelMidStepExecutor extends MockStepExecutor {
  readonly controller = new AbortController();
  readonly sawAbort: boolean[] = [];

  constructor(private readonly blockAt: string) {
    super();
  }

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    if (ctx.stepName !== this.blockAt) return super.execute(step, ctx);
    this.controller.abort();
    this.sawAbort.push(ctx.signal.aborted);
    if (ctx.signal.aborted) {
      return Promise.reject(
        new DOMException("The operation was aborted.", "AbortError"),
      );
    }
    return Promise.resolve({ executed: true, step: step.name });
  }
}

function nestedCancelWorkflows(
  parentSteps: Step[] = [
    Step.create({
      name: "call-child",
      task: StepTask.workflow("nested-cancel-child"),
    }),
  ],
): { parent: Workflow; child: Workflow } {
  const child = Workflow.create({
    name: "nested-cancel-child",
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          Step.create({
            name: "slow",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "nested-cancel-parent",
    jobs: [Job.create({ name: "main", steps: parentSteps })],
  });
  return { parent, child };
}

async function setupNestedCancel(
  tempDir: string,
  workflows: Workflow[],
  executor: StepExecutor,
): Promise<{
  service: WorkflowExecutionService;
  runRepo: InMemoryWorkflowRunRepository;
  tracker: RecordingRunTracker;
}> {
  const workflowRepo = new InMemoryWorkflowRepository();
  for (const workflow of workflows) await workflowRepo.save(workflow);
  const runRepo = new InMemoryWorkflowRunRepository();
  const tracker = new RecordingRunTracker();
  const service = serviceWithTracker(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    new CatalogStore(join(tempDir, "_catalog.db")),
    tracker,
  );
  return { service, runRepo, tracker };
}

Deno.test("run(): cancelling mid nested workflow aborts the child's step and cancels both runs (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedCancelWorkflows();
    const executor = new CancelMidStepExecutor("slow");
    const { service, runRepo, tracker } = await setupNestedCancel(
      tempDir,
      [parent, child],
      executor,
    );

    const { run, events } = await finishedRun(
      service.run(parent.name, { signal: executor.controller.signal }),
    );

    assertEquals(executor.sawAbort, [true]);
    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("call-child")!.status, "failed");

    const childRuns = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRuns.length, 1);
    const childRun = childRuns[0];
    assertEquals(childRun.status, "cancelled");
    assertEquals(tracker.completions, [
      { runId: childRun.id, status: "cancelled" },
      { runId: run.id, status: "cancelled" },
    ]);

    const cancelled = events.filter((e) => e.kind === "cancelled");
    assertEquals(cancelled.length, 1);
    assertEquals(
      cancelled[0].kind === "cancelled" && cancelled[0].run.id,
      run.id,
    );
  });
});

Deno.test("run(): a cancelled nested workflow beside a sibling step still saves itself cancelled before the parent (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    // With a sibling in its level the step streams are merged, and the merge
    // stops reading them once the signal aborts.
    const { parent, child } = nestedCancelWorkflows([
      Step.create({
        name: "call-child",
        task: StepTask.workflow("nested-cancel-child"),
      }),
      Step.create({
        name: "sibling",
        task: StepTask.model("test-model", "run"),
      }),
    ]);
    const executor = new CancelMidStepExecutor("slow");
    const { service, runRepo, tracker } = await setupNestedCancel(
      tempDir,
      [parent, child],
      executor,
    );

    const { run, events } = await finishedRun(
      service.run(parent.name, { signal: executor.controller.signal }),
    );

    assertEquals(executor.sawAbort, [true]);
    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("call-child")!.status, "failed");
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.status, "cancelled");
    assertEquals(tracker.completions, [
      { runId: childRun.id, status: "cancelled" },
      { runId: run.id, status: "cancelled" },
    ]);
    assertEquals(events.filter((e) => e.kind === "cancelled").length, 1);
  });
});

Deno.test("run(): a nested workflow that completes after the abort does not flip a parent step the job failed (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    // The child's workflow report aborts the run after the child has checked
    // its signal, so the child still ends succeeded.
    const controller = new AbortController();
    const reportName = `@test2470/abort-${crypto.randomUUID()}`;
    reportRegistry.register(reportName, {
      description: "aborts the run from the child's workflow report",
      scope: "workflow",
      execute: () => {
        controller.abort();
        return Promise.resolve({ markdown: "# aborted", json: {} });
      },
    });
    const child = Workflow.create({
      name: "nested-cancel-child",
      reports: { require: [reportName] },
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "slow",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "nested-cancel-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow(child.name),
            }),
            Step.create({
              name: "sibling",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const { service, runRepo } = await setupNestedCancel(
      tempDir,
      [parent, child],
      new MockStepExecutor(),
    );

    const { run } = await finishedRun(
      service.run(parent.name, { signal: controller.signal }),
    );

    assertEquals(run.status, "cancelled");
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.status, "succeeded");
    const job = run.getJob("main")!;
    const step = job.getStep("call-child")!;
    assert(
      !(job.status === "failed" && step.status === "succeeded"),
      `job ${job.status} with call-child ${step.status}`,
    );
  });
});

Deno.test("run(): a nested workflow's started event names the run whose step called it (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    const leaf = Workflow.create({
      name: "nested-started-leaf",
      jobs: [
        Job.create({
          name: "leaf-job",
          steps: [
            Step.create({
              name: "leaf-step",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const middle = Workflow.create({
      name: "nested-started-middle",
      jobs: [
        Job.create({
          name: "middle-job",
          steps: [
            Step.create({
              name: "call-leaf",
              task: StepTask.workflow(leaf.name),
            }),
          ],
        }),
      ],
    });
    const top = Workflow.create({
      name: "nested-started-top",
      jobs: [
        Job.create({
          name: "top-job",
          steps: [
            Step.create({
              name: "call-middle",
              task: StepTask.workflow(middle.name),
            }),
          ],
        }),
      ],
    });
    const { service } = await setupNestedCancel(
      tempDir,
      [top, middle, leaf],
      new MockStepExecutor(),
    );

    const { run, events } = await finishedRun(service.run(top.name));

    assertEquals(run.status, "succeeded");
    const started = events.flatMap((e) =>
      e.kind === "started"
        ? [{
          workflowName: e.workflowName,
          runId: e.runId,
          parentRunId: e.parentRunId,
        }]
        : []
    );
    assertEquals(started.map((s) => s.workflowName), [
      top.name,
      middle.name,
      leaf.name,
    ]);
    assertEquals(started[0].runId, run.id);
    assertEquals(started[0].parentRunId, undefined);
    assertEquals(started[1].parentRunId, run.id);
    assertEquals(started[2].parentRunId, started[1].runId);
  });
});

Deno.test("run(): step events name the run that owns the step, including forwarded nested ones (swamp-club#2802)", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "owning-run-child",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "a",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "boom",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "owning-run-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "a",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "b",
              task: StepTask.workflow(child.name),
            }),
          ],
        }),
      ],
    });
    const executor = new MockStepExecutor();
    executor.shouldFail.add("boom");
    const { service } = await setupNestedCancel(
      tempDir,
      [parent, child],
      executor,
    );

    const { run, events } = await finishedRun(service.run(parent.name));

    const childRunId = events.flatMap((e) =>
      e.kind === "started" && e.parentRunId === run.id ? [e.runId] : []
    )[0];
    assert(childRunId !== undefined, "the child run did not start");
    const owners = events.flatMap((e) =>
      e.kind === "step_completed" || e.kind === "step_failed"
        ? [`${e.kind} ${e.jobId}/${e.stepId} ${e.runId}`]
        : []
    ).sort();
    assertEquals(
      owners,
      [
        `step_completed main/a ${childRunId}`,
        `step_completed main/a ${run.id}`,
        `step_failed main/b ${run.id}`,
        `step_failed main/boom ${childRunId}`,
      ].sort(),
    );
  });
});

Deno.test("run(): a cancelled nested workflow fails an allowFailure step and the parent run is cancelled (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedCancelWorkflows([
      Step.create({
        name: "call-child",
        task: StepTask.workflow("nested-cancel-child"),
        allowFailure: true,
      }),
    ]);
    const executor = new CancelMidStepExecutor("slow");
    const { service, runRepo } = await setupNestedCancel(
      tempDir,
      [parent, child],
      executor,
    );

    const { run } = await finishedRun(
      service.run(parent.name, { signal: executor.controller.signal }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("call-child")!.status, "failed");
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.status, "cancelled");
  });
});

Deno.test("resume(): cancelling mid nested workflow aborts the child's step and cancels both runs (swamp-club#2470)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedCancelWorkflows([
      Step.create({
        name: "gate",
        task: StepTask.manualApproval("go?"),
      }),
      Step.create({
        name: "call-child",
        task: StepTask.workflow("nested-cancel-child"),
        ...onStep("gate", TriggerCondition.succeeded()),
      }),
      Step.create({
        name: "sibling",
        task: StepTask.model("test-model", "run"),
        ...onStep("gate", TriggerCondition.succeeded()),
      }),
    ]);
    const executor = new CancelMidStepExecutor("slow");
    const { service, runRepo, tracker } = await setupNestedCancel(
      tempDir,
      [parent, child],
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, parent);

    const { run, events } = await finishedRun(
      service.resume(parent.name, suspended.id, {
        signal: executor.controller.signal,
      }),
    );

    assertEquals(executor.sawAbort, [true]);
    assertEquals(run.status, "cancelled");
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.status, "cancelled");
    assertEquals(tracker.completions.slice(-2), [
      { runId: childRun.id, status: "cancelled" },
      { runId: run.id, status: "cancelled" },
    ]);
    assertEquals(events.filter((e) => e.kind === "cancelled").length, 1);
  });
});

Deno.test({
  name:
    "DefaultStepExecutor: a coerced sensitive global argument reaches the method with its coerced type (swamp-club#2171)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { attachSensitiveValues } = await import(
      "../expressions/sensitive_context.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});
    const received: Record<string, unknown>[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-2171/coerce-${crypto.randomUUID().slice(0, 8)}`,
      );
      const modelDef = {
        type: modelType,
        version: "2026.09.30.1",
        globalArguments: z.object({ port: z.number(), token: z.string() }),
        resources: {},
        methods: {
          run: {
            description: "records its global arguments",
            arguments: z.object({}),
            execute: (
              _args: Record<string, never>,
              context: { globalArgs: Record<string, unknown> },
            ) => {
              received.push({ ...context.globalArgs });
              return Promise.resolve({});
            },
          },
        },
      };
      modelRegistry.register(modelDef);
      const resolver: DirectTypeResolver = (
        _typeArg,
        definitionName,
        _methodName,
        _inputs,
        globalArgs,
      ) =>
        Promise.resolve({
          definition: Definition.create({
            name: definitionName,
            type: modelType.normalized,
            typeVersion: modelDef.version,
            globalArguments: {
              port: Number(globalArgs?.port),
              token: globalArgs?.token,
            },
          }),
          modelType,
          created: true,
          routedMethodInputs: {},
        });
      const values = new RunSensitiveValues();
      values.addSecret("8080", { vaultName: "prod", key: "port" });
      values.addSecret("Pl41n-s3cret", { vaultName: "prod", key: "token" });
      const step = Step.create({
        name: "step",
        task: StepTask.directExecution(
          modelType.normalized,
          "direct",
          "run",
          undefined,
          { port: "${{ inputs.port }}", token: "${{ inputs.tok }}" },
        ),
      });
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        await new DefaultStepExecutor(undefined, resolver).execute(step, {
          sensitiveValues: values,
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set([
            "${{ inputs.port }}",
            "${{ inputs.tok }}",
          ]),
          expressionContext: attachSensitiveValues({
            model: {},
            env: {},
            inputs: { port: "8080", tok: "Pl41n-s3cret" },
          }, values),
        });
      } finally {
        catalogStore.close();
      }
    });
    assertEquals(received, [{ port: 8080, token: "Pl41n-s3cret" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a vault-sourced global argument the method also declares passes the method's format check",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { attachSensitiveValues } = await import(
      "../expressions/sensitive_context.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});
    const received: Record<string, unknown>[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-merge/vault-${crypto.randomUUID().slice(0, 8)}`,
      );
      const modelDef = {
        type: modelType,
        version: "2026.09.30.1",
        globalArguments: z.object({ token: z.string() }),
        resources: {},
        methods: {
          run: {
            description: "records its arguments",
            arguments: z.object({ token: z.string().regex(/^Pl41n-/) }),
            execute: (args: Record<string, unknown>) => {
              received.push({ ...args });
              return Promise.resolve({});
            },
          },
        },
      };
      modelRegistry.register(modelDef);
      const resolver: DirectTypeResolver = (
        _typeArg,
        definitionName,
        _methodName,
        _inputs,
        globalArgs,
      ) =>
        Promise.resolve({
          definition: Definition.create({
            name: definitionName,
            type: modelType.normalized,
            typeVersion: modelDef.version,
            globalArguments: { token: globalArgs?.token },
            methods: { run: { arguments: {} } },
          }),
          modelType,
          created: true,
          routedMethodInputs: {},
        });
      const values = new RunSensitiveValues();
      values.addSecret("Pl41n-s3cret", { vaultName: "prod", key: "token" });
      const step = Step.create({
        name: "step",
        task: StepTask.directExecution(
          modelType.normalized,
          "direct",
          "run",
          undefined,
          { token: "${{ inputs.tok }}" },
        ),
      });
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        await new DefaultStepExecutor(undefined, resolver).execute(step, {
          sensitiveValues: values,
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(["${{ inputs.tok }}"]),
          expressionContext: attachSensitiveValues({
            model: {},
            env: {},
            inputs: { tok: "Pl41n-s3cret" },
          }, values),
        });
      } finally {
        catalogStore.close();
      }
    });
    assertEquals(received, [{ token: "Pl41n-s3cret" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: plain input equal to a recorded secret is delivered without issuing a sentinel (swamp-club#2171)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { attachSensitiveValues } = await import(
      "../expressions/sensitive_context.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});
    const shipped: string[][] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-2171/bag-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.09.30.1",
        resources: {},
        methods: {
          run: {
            description: "records what its bag would ship to a worker",
            arguments: z.object({ value: z.string() }),
            execute: (
              _args: { value: string },
              context: { vaultSecrets?: VaultSecretBag },
            ) => {
              shipped.push(context.vaultSecrets?.rawValues ?? []);
              return Promise.resolve({});
            },
          },
        },
      });
      await new YamlDefinitionRepository(tempDir).save(
        modelType,
        Definition.create({
          name: "bag-model",
          type: modelType.normalized,
          methods: { run: { arguments: { value: "${{ inputs.mine }}" } } },
        }),
      );
      const values = new RunSensitiveValues();
      values.addSecret("mine-s3cret", { vaultName: "prod", key: "mine" });
      values.addSecret("other-s3cret", { vaultName: "prod", key: "other" });
      const step = Step.create({
        name: "step",
        task: StepTask.model("bag-model", "run"),
      });
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        await new DefaultStepExecutor().execute(step, {
          sensitiveValues: values,
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(["${{ inputs.mine }}"]),
          expressionContext: attachSensitiveValues({
            model: {},
            env: {},
            inputs: { mine: "mine-s3cret", other: "other-s3cret" },
          }, values),
        });
      } finally {
        catalogStore.close();
      }
    });
    assertEquals(shipped, [[]]);
  },
});

interface StepWriteProbe {
  tracker: RecordingRunTracker;
  outputCount(): Promise<number>;
  evaluatedCount(): Promise<number>;
  removeDefinition(): Promise<void>;
  renameDefinition(name: string): Promise<void>;
}

async function runStepUnderLockHook(
  makeHook: (probe: StepWriteProbe) => StepLockHook,
  methodName: string,
  execute: ModelDefinition["methods"][string]["execute"] = () =>
    Promise.resolve({}),
  resources: ModelDefinition["resources"] = {},
  labels?: Record<string, string>,
  signal: AbortSignal = new AbortController().signal,
): Promise<{
  error: unknown;
  outputs: import("../models/model_output.ts").ModelOutput[];
  evaluatedCount: number;
  tracker: RecordingRunTracker;
}> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { YamlOutputRepository } = await import(
    "../../infrastructure/persistence/yaml_output_repository.ts"
  );
  const { YamlEvaluatedDefinitionRepository } = await import(
    "../../infrastructure/persistence/yaml_evaluated_definition_repository.ts"
  );
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});

  let result:
    | Awaited<ReturnType<typeof runStepUnderLockHook>>
    | undefined;
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `@test-2825/locked-${crypto.randomUUID().slice(0, 8)}`,
    );
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      resources,
      methods: {
        execute: {
          description: "does nothing",
          arguments: z.object({}),
          execute,
        },
      },
    });

    const outputRepo = new YamlOutputRepository(tempDir);
    const evaluatedRepo = new YamlEvaluatedDefinitionRepository(tempDir);
    const definition = Definition.create({
      name: "locked",
      type: modelType.normalized,
    });
    const probe: StepWriteProbe = {
      tracker: new RecordingRunTracker(),
      outputCount: async () => (await outputRepo.findAll(modelType)).length,
      evaluatedCount: async () =>
        (await evaluatedRepo.findAll(modelType)).length,
      removeDefinition: () =>
        new YamlDefinitionRepository(tempDir).delete(
          modelType,
          definition.id as DefinitionId,
          definition.name,
        ),
      renameDefinition: async (name) => {
        const repo = new YamlDefinitionRepository(tempDir);
        await repo.delete(
          modelType,
          definition.id as DefinitionId,
          definition.name,
        );
        await repo.save(
          modelType,
          Definition.fromData({ ...definition.toData(), name }),
        );
      },
    };

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      await new YamlDefinitionRepository(tempDir).save(modelType, definition);

      const step = Step.create({
        name: "step",
        task: StepTask.model(definition.name, methodName),
        labels,
      });
      let error: unknown;
      try {
        await new DefaultStepExecutor(
          undefined,
          undefined,
          undefined,
          makeHook(probe),
        ).execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal,
          step,
          catalogStore,
          authoredExpressions: new Set(),
          runTracker: probe.tracker,
        });
      } catch (e) {
        error = e;
      }

      result = {
        error,
        outputs: await outputRepo.findAll(modelType),
        evaluatedCount: await probe.evaluatedCount(),
        tracker: probe.tracker,
      };
    } finally {
      catalogStore.close();
    }
  });
  assertExists(result);
  return result;
}

function countingLockHook(
  onAcquire: () => Promise<void>,
): { hook: StepLockHook; flushes: () => number } {
  let flushes = 0;
  return {
    hook: async () => {
      await onAcquire();
      return {
        flush: () => {
          flushes++;
          return Promise.resolve();
        },
      };
    },
    flushes: () => flushes,
  };
}

Deno.test("DefaultStepExecutor: a step lock timeout leaves no output or tracker row running", async () => {
  const { LockTimeoutError } = await import(
    "../datastore/distributed_lock.ts"
  );
  const { error, outputs, evaluatedCount, tracker } =
    await runStepUnderLockHook(
      () => () =>
        Promise.reject(new LockTimeoutError("model.lock", null, 2000)),
      "execute",
    );

  assert(error instanceof LockTimeoutError, `unexpected error: ${error}`);
  assertEquals(outputs.length, 0);
  assertEquals(evaluatedCount, 0);
  assertEquals(tracker.registrations.length, 0);
  assertEquals(tracker.completions, []);
});

Deno.test("DefaultStepExecutor: a definition removed while the step waited for its lock is not run", async () => {
  let executed = false;
  const { error, outputs, evaluatedCount } = await runStepUnderLockHook(
    (probe) =>
      countingLockHook(async () => {
        await probe.removeDefinition();
      }).hook,
    "execute",
    () => {
      executed = true;
      return Promise.resolve({});
    },
  );

  assert(error instanceof Error, `unexpected error: ${error}`);
  assertStringIncludes(
    error.message,
    "was removed, or replaced by a new definition with the same name, while this step waited for its lock: run it again",
  );
  assert(error.message.startsWith("Behavior "), error.message);
  assert(
    modelWording(error)?.startsWith("Model "),
    `model wording: ${modelWording(error)}`,
  );
  assertEquals(
    (error as { code?: string }).code,
    "definition_changed_under_lock",
  );
  assertEquals(executed, false);
  assertEquals(outputs.length, 0);
  assertEquals(evaluatedCount, 0);
});

Deno.test("DefaultStepExecutor: a definition renamed under the same id while the step waited still runs", async () => {
  let executed = false;
  const { error } = await runStepUnderLockHook(
    (probe) =>
      countingLockHook(async () => {
        await probe.renameDefinition("renamed-meanwhile");
      }).hook,
    "execute",
    () => {
      executed = true;
      return Promise.resolve({});
    },
  );
  assertEquals(error, undefined);
  assertEquals(executed, true);
});

Deno.test("DefaultStepExecutor: takes the step lock before the step writes anything", async () => {
  const atLock: { outputs?: number; evaluated?: number; registered?: number } =
    {};
  let lock: ReturnType<typeof countingLockHook> | undefined;
  const { error, outputs, tracker } = await runStepUnderLockHook(
    (probe) => {
      lock = countingLockHook(async () => {
        atLock.outputs = await probe.outputCount();
        atLock.evaluated = await probe.evaluatedCount();
        atLock.registered = probe.tracker.registrations.length;
      });
      return lock.hook;
    },
    "execute",
  );

  assertEquals(error, undefined);
  assertEquals(atLock, { outputs: 0, evaluated: 0, registered: 0 });
  assertEquals(lock?.flushes(), 1);
  assertEquals(outputs.length, 1);
  assertEquals(outputs[0].status, "succeeded");
  assertEquals(tracker.completions, [{
    runId: outputs[0].id,
    status: "completed",
  }]);
});

function cancelledWhileQueued(labels?: Record<string, string>) {
  const controller = new AbortController();
  const seen: Array<AbortSignal | undefined> = [];
  let ran = 0;
  let lock: ReturnType<typeof countingLockHook> | undefined;
  const result = runStepUnderLockHook(
    () => {
      lock = countingLockHook(() => {
        controller.abort(new Error("run cancelled"));
        return Promise.resolve();
      });
      return (modelType, modelId, step, signal) => {
        seen.push(signal);
        return lock!.hook(modelType, modelId, step, signal);
      };
    },
    "execute",
    () => {
      ran++;
      return Promise.resolve({});
    },
    {},
    labels,
    controller.signal,
  );
  return {
    result,
    signal: controller.signal,
    seen,
    ran: () => ran,
    flushes: () => lock?.flushes(),
  };
}

Deno.test("DefaultStepExecutor: a step whose lock arrives after the run was cancelled never runs its method", async () => {
  const queued = cancelledWhileQueued();
  const { error, outputs, evaluatedCount, tracker } = await queued.result;

  assert(error instanceof Error, `unexpected error: ${error}`);
  assertEquals(error.message, "run cancelled");
  assertEquals(queued.seen, [queued.signal]);
  assertEquals(queued.ran(), 0);
  assertEquals(queued.flushes(), 1);
  assertEquals(outputs.length, 0);
  assertEquals(evaluatedCount, 0);
  assertEquals(tracker.registrations.length, 0);
});

Deno.test("DefaultStepExecutor: a placed step whose lock arrives after the run was cancelled is never dispatched", async () => {
  const queued = cancelledWhileQueued({ region: "eu" });
  const { error, outputs } = await queued.result;

  assert(error instanceof Error, `unexpected error: ${error}`);
  assertEquals(error.message, "run cancelled");
  assertEquals(queued.ran(), 0);
  assertEquals(queued.flushes(), 1);
  assertEquals(outputs.length, 0);
});

Deno.test("DefaultStepExecutor: releases the step lock when the step fails before the method runs", async () => {
  let lock: ReturnType<typeof countingLockHook> | undefined;
  const { error, outputs, tracker } = await runStepUnderLockHook(
    () => {
      lock = countingLockHook(() => Promise.resolve());
      return lock.hook;
    },
    "missing",
  );

  assert(error instanceof Error, `unexpected error: ${error}`);
  assertStringIncludes(error.message, "Unknown method 'missing'");
  assertEquals(lock?.flushes(), 1);
  assertEquals(outputs.length, 0);
  assertEquals(tracker.registrations.length, 0);
});

Deno.test("DefaultStepExecutor: parallel steps each hand their children only their own step lock", async () => {
  const { processLockHolderMarker, SWAMP_LOCK_HOLDER_TOKENS } = await import(
    "../datastore/lock_holder_marker.ts"
  );
  let started = 0;
  let releaseBoth: () => void = () => {};
  const bothStarted = new Promise<void>((resolve) => releaseBoth = resolve);
  const childEnvs: Record<string, Record<string, string>> = {};
  const stepHolding = (lockId: string) =>
    runStepUnderLockHook(
      () => () =>
        Promise.resolve({
          flush: () => Promise.resolve(),
          heldLockIds: [lockId],
        }),
      "execute",
      async () => {
        if (++started === 2) releaseBoth();
        await bothStarted;
        childEnvs[lockId] = processLockHolderMarker.childLockEnv();
        return {};
      },
    );

  await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
    const results = await Promise.all([
      stepHolding("lock-a"),
      stepHolding("lock-b"),
    ]);
    assertEquals(results.map((r) => r.error), [undefined, undefined]);
  });

  assertEquals(childEnvs, {
    "lock-a": { [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:lock-a` },
    "lock-b": { [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:lock-b` },
  });
});

Deno.test("DefaultStepExecutor: a step lends its children the hook's locks, and a hop's end takes them back (swamp-club#3111)", async () => {
  const {
    processLockHolderMarker,
    SWAMP_LOCK_AWAITED_NONCES,
    SWAMP_LOCK_HOLDER_TOKENS,
  } = await import(
    "../datastore/lock_holder_marker.ts"
  );
  let generation = 1;
  let lent: Record<string, string> | undefined;
  const { error } = await withMockedEnv(
    {
      [SWAMP_LOCK_HOLDER_TOKENS]: undefined,
      [SWAMP_LOCK_AWAITED_NONCES]: undefined,
    },
    () =>
      runStepUnderLockHook(
        () => () =>
          Promise.resolve({
            flush: () => Promise.resolve(),
            // Stale on purpose: the scope reads the locks, not this list.
            heldLockIds: ["stale"],
            lentLocks: {
              lockIds: () => [`lock-${generation}`],
              reclaim: () => {
                generation++;
                return Promise.resolve();
              },
            },
          }),
        "execute",
        async () => {
          const hop = await processLockHolderMarker.beginChildHandOff();
          lent = hop.lent;
          await hop.end();
          return {};
        },
      ),
  );

  assertEquals(error, undefined);
  assertEquals(lent, {
    [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:lock-1`,
    [SWAMP_LOCK_AWAITED_NONCES]: "lock-1",
  });
  assertEquals(generation, 2);
});

Deno.test("DefaultStepExecutor: a step whose hook holds no lock hands its children an empty entry", async () => {
  const { processLockHolderMarker, SWAMP_LOCK_HOLDER_TOKENS } = await import(
    "../datastore/lock_holder_marker.ts"
  );
  let childEnv: Record<string, string> | undefined;
  await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
    const { error } = await runStepUnderLockHook(
      () => () =>
        Promise.resolve({ flush: () => Promise.resolve(), heldLockIds: [] }),
      "execute",
      () => {
        childEnv = processLockHolderMarker.childLockEnv();
        return Promise.resolve({});
      },
    );
    assertEquals(error, undefined);
  });

  assertEquals(childEnv, { [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:` });
});

Deno.test("DefaultStepExecutor: a step whose hook does not name its locks leaves its children on the pid match", async () => {
  // Without an entry for this pid, a nested swamp skips every lock this
  // process holds, the step's own included, rather than waiting on it.
  const { processLockHolderMarker, SWAMP_LOCK_HOLDER_TOKENS } = await import(
    "../datastore/lock_holder_marker.ts"
  );
  let childEnv: Record<string, string> | undefined;
  await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
    const { error } = await runStepUnderLockHook(
      () => countingLockHook(() => Promise.resolve()).hook,
      "execute",
      () => {
        childEnv = processLockHolderMarker.childLockEnv();
        return Promise.resolve({});
      },
    );
    assertEquals(error, undefined);
  });

  assertEquals(childEnv, {});
});

class SnapshottingWorkflowRunRepository extends InMemoryWorkflowRunRepository {
  saved: WorkflowRunData[] = [];

  override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    this.saved.push(structuredClone(run.toData()));
    return super.save(workflowId, run);
  }

  lastSavedStatus(jobName: string, stepName: string): string[] {
    const last = this.saved[this.saved.length - 1];
    const job = last?.jobs.find((j) => j.jobName === jobName);
    const step = job?.steps.find((s) => s.stepName === stepName);
    return [job?.status ?? "missing", step?.status ?? "missing"];
  }
}

function blockingExecutor(stepName: string): {
  executor: StepExecutor;
  release: () => void;
} {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => release = resolve);
  return {
    release: () => release(),
    executor: {
      async execute(step: Step): Promise<unknown> {
        if (step.name === stepName) await released;
        return { executed: true };
      },
    },
  };
}

Deno.test("run: saves the run while a started step is still running", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SnapshottingWorkflowRunRepository();
    const { executor, release } = blockingExecutor("step1");
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const finished = service.execute(workflow.name);
    try {
      await waitFor(
        () =>
          runRepo.lastSavedStatus("job1", "step1").join() === "running,running",
        "the started step saved as running",
      );
    } finally {
      release();
    }
    assertEquals((await finished).status, "succeeded");
  });
});

Deno.test("resume: saves the run while a started step is still running", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SnapshottingWorkflowRunRepository();
    const { executor, release } = blockingExecutor("s");
    const workflow = Workflow.create({
      name: "resume-saves-started-step",
      jobs: [
        Job.create({
          name: "j",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
            Step.create({
              name: "s",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    const waiting = toApprove!.findWaitingApprovalStep()!;
    toApprove!.getJob(waiting.jobName)!.getStep(waiting.stepName)!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    const resumed = (async () => {
      let status: string | undefined;
      for await (const event of service.resume(workflow.name, suspended.id)) {
        if (event.kind === "completed") status = event.run.status;
      }
      return status;
    })();
    try {
      await waitFor(
        () => runRepo.lastSavedStatus("j", "s").join() === "running,running",
        "the started step saved as running",
      );
    } finally {
      release();
    }
    assertEquals(await resumed, "succeeded");
  });
});

function nestedGateWorkflows(
  childTail: Step[] = [
    Step.create({
      name: "after",
      task: StepTask.model("test-model", "run"),
      dependsOn: [{ step: "gate", condition: TriggerCondition.succeeded() }],
    }),
  ],
): { parent: Workflow; child: Workflow } {
  const child = Workflow.create({
    name: "gated-child",
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve the child"),
          }),
          ...childTail,
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "waiting-parent",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("gated-child"),
          }),
          Step.create({
            name: "finish",
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              { step: "call-child", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
      }),
    ],
  });
  return { parent, child };
}

async function setupNestedGate(
  tempDir: string,
  workflows: Workflow[],
): Promise<{
  service: WorkflowExecutionService;
  runRepo: InMemoryWorkflowRunRepository;
  executor: MockStepExecutor;
}> {
  const workflowRepo = new InMemoryWorkflowRepository();
  for (const workflow of workflows) await workflowRepo.save(workflow);
  const runRepo = new InMemoryWorkflowRunRepository();
  const executor = new MockStepExecutor();
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    new CatalogStore(join(tempDir, "_catalog.db")),
  );
  return { service, runRepo, executor };
}

async function decideChildGate(
  runRepo: InMemoryWorkflowRunRepository,
  child: Workflow,
  approved: boolean,
): Promise<WorkflowRun> {
  const [childRun] = await runRepo.findAllByWorkflowId(child.id);
  const job = childRun.getJob("child-job")!;
  const gate = job.getStep("gate")!;
  gate.recordApprovalDecision({
    approved,
    decidedBy: "tester",
    decidedAt: new Date().toISOString(),
  });
  if (approved) {
    gate.succeed();
  } else {
    gate.fail("Approval rejected");
    job.fail();
    childRun.complete();
  }
  await runRepo.save(child.id, childRun);
  return childRun;
}

async function drain(
  stream: AsyncIterable<WorkflowExecutionEvent>,
): Promise<WorkflowExecutionEvent[]> {
  const events: WorkflowExecutionEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

Deno.test("run(): a nested workflow suspended on approval suspends the parent with its own suspended event (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo, executor } = await setupNestedGate(
      tempDir,
      [parent, child],
    );

    const events = await drain(service.run(parent.name));

    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    assertEquals(childRun.status, "suspended");
    assertEquals(parentRun.status, "suspended");

    const terminal = events.filter((e) =>
      e.kind === "suspended" || e.kind === "completed" ||
      e.kind === "cancelled"
    );
    assertEquals(terminal.length, 1);
    const suspended = terminal[0];
    assert(suspended.kind === "suspended");
    assertEquals(suspended.run.id, parentRun.id);
    assertEquals(suspended.jobId, "main");
    assertEquals(suspended.stepId, "call-child");
    assertEquals(suspended.nested, {
      workflowName: child.name,
      runId: childRun.id,
    });
    assertEquals(events.some((e) => e.kind === "step_failed"), false);

    const requested = events.find((e) => e.kind === "approval_requested");
    assert(requested?.kind === "approval_requested");
    assertEquals(requested.workflowName, child.name);
    assertEquals(requested.runId, childRun.id);

    const step = parentRun.getJob("main")!.getStep("call-child")!;
    assertEquals(step.status, "waiting_approval");
    assertEquals(step.isNestedWait, true);
    assertEquals(
      step.nestedRun?.kind === "valid" && step.nestedRun.ref.runId,
      childRun.id,
    );
    assertEquals(parentRun.findWaitingApprovalStep(), undefined);
    assertEquals(parentRun.isAwaitingResume(), false);
    const back = childRun.parentRun;
    assert(back?.kind === "valid");
    assertEquals(back.ref.runId, parentRun.id);
    assertEquals(back.ref.stepName, "call-child");
    assertEquals(back.ref.nestingDepth, 1);
    assertEquals(back.ref.ancestorWorkflowNames, [parent.name]);
    assertEquals(executor.executedSteps.includes("main/finish"), false);
  });
});

Deno.test("resume(): refuses a parent whose nested run has not finished, changing nothing (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(service.run(parent.name));
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    const before = parentRun.toData();

    const error = await assertRejects(
      () => drain(service.resume(parent.name, parentRun.id)),
      NestedRunPendingError,
    );
    assertStringIncludes(error.message, childRun.id);
    assertStringIncludes(
      error.message,
      `swamp workflow approve ${child.name} gate --run ${childRun.id}`,
    );
    const after = await runRepo.findById(parent.id, parentRun.id);
    assertEquals(after!.toData(), before);
  });
});

Deno.test("resume: reentered nested waits retain step diagnostics", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(service.run(parent.name));
    const childRun = await decideChildGate(runRepo, child, true);
    await drain(service.resume(child.name, childRun.id));
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    let observed = false;
    for await (const event of service.resume(parent.name, parentRun.id)) {
      if (event.kind === "step_started" && event.stepId === "call-child") {
        const step = runProgressSnapshots(parentRun.id).find((p) =>
          p.step === "call-child"
        );
        assertEquals(step?.phase, "executing");
        assertEquals(step?.job, "main");
        observed = true;
      }
    }
    assertEquals(observed, true);
    assertEquals(runProgressSnapshots(parentRun.id), []);
  });
});

Deno.test("resume(): once the nested run is approved and resumed, the parent adopts it and continues (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo, executor } = await setupNestedGate(
      tempDir,
      [parent, child],
    );
    await drain(service.run(parent.name));
    const childRun = await decideChildGate(runRepo, child, true);
    await drain(service.resume(child.name, childRun.id));
    assertEquals(
      (await runRepo.findById(child.id, childRun.id))!.status,
      "succeeded",
    );

    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    const events = await drain(service.resume(parent.name, parentRun.id));

    const done = await runRepo.findById(parent.id, parentRun.id);
    assertEquals(done!.status, "succeeded");
    const step = done!.getJob("main")!.getStep("call-child")!;
    assertEquals(step.status, "succeeded");
    assertEquals(
      (step.output as { runId?: string }).runId,
      childRun.id,
    );
    assertEquals(executor.executedSteps.includes("main/finish"), true);
    assertEquals((await runRepo.findAllByWorkflowId(child.id)).length, 1);
    assertEquals(events.filter((e) => e.kind === "completed").length, 1);
  });
});

Deno.test("resume(): a rejected nested approval fails the parent step as a rejected approval (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo, executor } = await setupNestedGate(
      tempDir,
      [parent, child],
    );
    await drain(service.run(parent.name));
    await decideChildGate(runRepo, child, false);

    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    await drain(service.resume(parent.name, parentRun.id));

    const done = await runRepo.findById(parent.id, parentRun.id);
    assertEquals(done!.status, "failed");
    const step = done!.getJob("main")!.getStep("call-child")!;
    assertEquals(step.status, "failed");
    assertEquals(step.approvalDecision?.approved, false);
    assertEquals(done!.failedSteps()[0].approvalRejected, true);
    assertEquals(executor.executedSteps.includes("main/finish"), false);
  });
});

Deno.test("resume(): a re-entered nested step does not evaluate its guard again (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const child = nestedGateWorkflows().child;
    const parent = Workflow.create({
      name: "waiting-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("gated-child"),
              // truthy only once the nested run has finished, since
              // re-evaluating on re-entry would skip the step and strand the
              // child; reads env because a run's inputs cannot change at resume
              guard: '${{ env.SWAMP_TEST_NESTED_SKIP == "1" }}',
            }),
          ],
        }),
      ],
    });
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await withMockedEnv(
      { SWAMP_TEST_NESTED_SKIP: "0" },
      () => drain(service.run(parent.name)),
    );
    const childRun = await decideChildGate(runRepo, child, true);
    await drain(service.resume(child.name, childRun.id));

    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    await withMockedEnv(
      { SWAMP_TEST_NESTED_SKIP: "1" },
      () => drain(service.resume(parent.name, parentRun.id)),
    );
    const done = await runRepo.findById(parent.id, parentRun.id);
    const step = done!.getJob("main")!.getStep("call-child")!;
    assertEquals(step.status, "succeeded");
    assertEquals(step.skipReason, undefined);
  });
});

Deno.test("run(): a nested run is owned and initiated as its parent (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(
      service.run(parent.name, {
        instanceId: "serve-instance-1",
        initiatedBy: "user:operator",
      }),
    );
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.instanceId, "serve-instance-1");
    assertEquals(childRun.initiatedBy, "user:operator");
  });
});

Deno.test("run(): a run and its nested run record the initiator's username", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(
      service.run(parent.name, {
        initiatedBy: "user:0f3a-sub",
        initiatedByUsername: "operator",
      }),
    );
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(parentRun.initiatedByUsername, "operator");
    assertEquals(childRun.initiatedBy, "user:0f3a-sub");
    assertEquals(childRun.initiatedByUsername, "operator");
  });
});

Deno.test("resume(): a nested run started after a resume records the initiator's username", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "plain-child",
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "work",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "gate-then-call",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve the call"),
            }),
            Step.create({
              name: "call-child",
              task: StepTask.workflow("plain-child"),
              dependsOn: [
                { step: "gate", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(
      service.run(parent.name, {
        initiatedBy: "user:0f3a-sub",
        initiatedByUsername: "operator",
      }),
    );
    const [suspended] = await runRepo.findAllByWorkflowId(parent.id);
    const gate = suspended.getJob("main")!.getStep("gate")!;
    gate.recordApprovalDecision({
      approved: true,
      decidedBy: "tester",
      decidedAt: new Date().toISOString(),
    });
    gate.succeed();
    await runRepo.save(parent.id, suspended);
    assertEquals((await runRepo.findAllByWorkflowId(child.id)).length, 0);

    await drain(service.resume(parent.name, suspended.id));
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.initiatedBy, "user:0f3a-sub");
    assertEquals(childRun.initiatedByUsername, "operator");
  });
});

Deno.test("run(): a nested workflow without a gate leaves no link on its parent step (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "plain-child",
      jobs: [
        Job.create({
          name: "child-job",
          steps: [
            Step.create({
              name: "work",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "plain-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("plain-child"),
            }),
          ],
        }),
      ],
    });
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(service.run(parent.name));
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    assertEquals(parentRun.status, "succeeded");
    const step = parentRun.getJob("main")!.getStep("call-child")!;
    assertEquals(step.nestedRun, undefined);
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRun.parentRun?.kind, "valid");
  });
});

Deno.test("resume(): a nested run resumed on its own keeps its ancestors, so a cycle is still refused (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    // After its gate the child calls the parent back: a cycle once the
    // child knows its ancestors again.
    const { parent, child } = nestedGateWorkflows([
      Step.create({
        name: "call-parent",
        task: StepTask.workflow("waiting-parent"),
        dependsOn: [{ step: "gate", condition: TriggerCondition.succeeded() }],
      }),
    ]);
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(service.run(parent.name));
    const childRun = await decideChildGate(runRepo, child, true);

    const events = await drain(service.resume(child.name, childRun.id));

    const failed = events.find((e) =>
      e.kind === "step_failed" && e.stepId === "call-parent"
    );
    assert(failed?.kind === "step_failed");
    assertStringIncludes(failed.error, "Workflow cycle detected");
    assertEquals((await runRepo.findAllByWorkflowId(parent.id)).length, 1);
  });
});

Deno.test("cancel: a parent cancelled while it waits detaches the nested run and leaves it suspended (swamp-club#2736)", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo } = await setupNestedGate(tempDir, [
      parent,
      child,
    ]);
    await drain(service.run(parent.name));
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);
    const [childRun] = await runRepo.findAllByWorkflowId(child.id);

    parentRun.endAsCancelled("operator");
    await runRepo.save(parent.id, parentRun);

    const step = parentRun.getJob("main")!.getStep("call-child")!;
    assertEquals(step.status, "failed");
    assertEquals(step.detachedNestedRun, true);
    assertEquals(
      parentRun.detachedNestedRuns().map((d) => d.child.runId),
      [childRun.id],
    );
    assertEquals(
      (await runRepo.findById(child.id, childRun.id))!.status,
      "suspended",
    );
  });
});

class SnapshotRunRepository extends InMemoryWorkflowRunRepository {
  readonly snapshots: Map<string, string>[] = [];

  override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    const statuses = new Map<string, string>();
    for (const job of run.jobs) {
      for (const step of job.steps) {
        statuses.set(`${job.jobName}/${step.stepName}`, step.status);
      }
    }
    this.snapshots.push(statuses);
    return super.save(workflowId, run);
  }

  savedAs(jobName: string, stepName: string, status: string): boolean {
    return this.snapshots.some((s) =>
      s.get(`${jobName}/${stepName}`) === status
    );
  }
}

class AwaitStartSavedExecutor implements StepExecutor {
  readonly seenRunning: string[] = [];

  constructor(private readonly runRepo: SnapshotRunRepository) {}

  async execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
    await waitFor(
      () => this.runRepo.savedAs(ctx.jobName, ctx.stepName, "running"),
      `${ctx.jobName}/${ctx.stepName} saved as running`,
    );
    this.seenRunning.push(`${ctx.jobName}/${ctx.stepName}`);
    return { executed: true };
  }
}

function startPersistenceWorkflow(gated: boolean): Workflow {
  const dependsOn = gated
    ? [{ job: "gate", condition: TriggerCondition.succeeded() }]
    : [];
  return Workflow.create({
    name: "start-persistence",
    jobs: [
      ...(gated
        ? [Job.create({
          name: "gate",
          steps: [
            Step.create({
              name: "approval",
              task: StepTask.manualApproval("Go?"),
            }),
          ],
        })]
        : []),
      Job.create({
        name: "a",
        dependsOn,
        steps: [
          Step.create({ name: "a-work", task: StepTask.model("m", "run") }),
        ],
      }),
      Job.create({
        name: "b",
        dependsOn,
        steps: [
          Step.create({
            name: "b-each",
            task: StepTask.model("m", "run"),
            forEach: { item: "env", in: '${{ ["dev", "qa"] }}' },
          }),
        ],
      }),
    ],
  });
}

function assertStartsSaved(
  executor: AwaitStartSavedExecutor,
  run: WorkflowRun | undefined,
): void {
  assertEquals(run?.status, "succeeded");
  assertEquals(executor.seenRunning.length, 3);
  assertEquals(
    executor.seenRunning.filter((s) => s.startsWith("b/")).length,
    2,
  );
}

Deno.test("execute: saves each step as running when it starts", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SnapshotRunRepository();
    const executor = new AwaitStartSavedExecutor(runRepo);
    const workflow = startPersistenceWorkflow(false);
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const run = await service.execute(workflow.name);

    assertStartsSaved(executor, run);
  });
});

Deno.test("resume: saves each step as running when it starts", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SnapshotRunRepository();
    const executor = new AwaitStartSavedExecutor(runRepo);
    const workflow = startPersistenceWorkflow(true);
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    toApprove!.getJob("gate")!.getStep("approval")!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    let run: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, suspended.id)) {
      if (event.kind === "completed") run = event.run;
    }

    assertStartsSaved(executor, run);
  });
});

class RejectOnceAfterAbortRunRepository extends SpyWorkflowRunRepository {
  signal?: AbortSignal;
  rejected = false;

  override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    if (this.signal?.aborted && !this.rejected) {
      this.rejected = true;
      return Promise.reject(new Error("datastore unavailable"));
    }
    return super.save(workflowId, run);
  }
}

Deno.test("run: a cancel after a mid-walk failure settles the run against its evaluated workflow", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "cancel-catch-settles-wf",
      jobs: [
        Job.create({ name: "a", steps: [modelStep("x")] }),
        jobOn("b", "a", TriggerCondition.succeeded()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    const runRepo = new RejectOnceAfterAbortRunRepository();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
      runRepo,
    );
    const signal = executor.arm("x");
    runRepo.signal = signal;

    const { run, kinds } = await runUntilAborted(service, workflow, signal);

    assertEquals(runRepo.rejected, true);
    assertEquals(kinds.at(-1), "cancelled");
    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("a")!.status, "failed");
    // Settled against the evaluated workflow, b's unmet dependsOn skips it;
    // from its records alone its step would have been cancelled.
    assertEquals(run.getJob("b")!.status, "skipped");
    assertEquals(run.getJob("b")!.getStep("t")!.status, "skipped");
    assertEquals(run.getJob("b")!.getStep("t")!.settledByAbort, true);
    assertEquals(runRepo.saved.at(-1)?.status, "cancelled");
  });
});

async function runModelStep(
  controller: { signal: AbortSignal },
  execute: () => Promise<Record<string, never>>,
  workflowRun?: WorkflowRun,
): Promise<{
  outputs: import("../models/model_output.ts").ModelOutput[];
  tracker: RecordingRunTracker;
}> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { YamlOutputRepository } = await import(
    "../../infrastructure/persistence/yaml_output_repository.ts"
  );
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});

  let result: Awaited<ReturnType<typeof runModelStep>> | undefined;
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `@test-2910/step-${crypto.randomUUID().slice(0, 8)}`,
    );
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      resources: {},
      methods: {
        execute: {
          description: "runs the test's method body",
          arguments: z.object({}),
          execute,
        },
      },
    });

    const tracker = new RecordingRunTracker();
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const definition = Definition.create({
        name: "method",
        type: modelType.normalized,
      });
      await new YamlDefinitionRepository(tempDir).save(modelType, definition);
      const step = Step.create({
        name: "step",
        task: StepTask.model(definition.name, "execute"),
      });
      await assertRejects(() =>
        new DefaultStepExecutor().execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: controller.signal,
          step,
          catalogStore,
          authoredExpressions: new Set(),
          runTracker: tracker,
          workflowRun,
        })
      );
      result = {
        outputs: await new YamlOutputRepository(tempDir).findAll(modelType),
        tracker,
      };
    } finally {
      catalogStore.close();
    }
  });
  assertExists(result);
  return result;
}

Deno.test("DefaultStepExecutor: a method the run's abort stops is recorded cancelled, not failed (swamp-club#2910)", async () => {
  const controller = new AbortController();
  const { outputs, tracker } = await runModelStep(controller, () => {
    // The cancel aborts the run while the method runs; the method then fails
    // the way an interrupted process does.
    controller.abort();
    return Promise.reject(new Error("process exited with signal SIGTERM"));
  });

  assertEquals(outputs.length, 1);
  assertEquals(outputs[0].status, "cancelled");
  assertEquals(tracker.completions, [{
    runId: outputs[0].id,
    status: "cancelled",
  }]);
});

Deno.test("DefaultStepExecutor: a plain abort records the method run as aborted and leaves the tracker row's reason unset (swamp-club#2922)", async () => {
  const controller = new AbortController();
  const { outputs, tracker } = await runModelStep(controller, () => {
    controller.abort();
    return Promise.reject(new Error("process exited with signal SIGTERM"));
  });

  assertEquals(outputs[0].status, "cancelled");
  assertEquals(outputs[0].error?.message, "aborted");
  assertEquals(tracker.completionReasons, [undefined]);
});

Deno.test("DefaultStepExecutor: a method the run's timeout stops is recorded cancelled as timed out (swamp-club#2922)", async () => {
  const controller = new AbortController();
  const { outputs, tracker } = await runModelStep(controller, () => {
    controller.abort(new DOMException("Signal timed out.", "TimeoutError"));
    return Promise.reject(new Error("process exited with signal SIGTERM"));
  });

  assertEquals(outputs[0].status, "cancelled");
  assertEquals(outputs[0].error?.message, "timed out");
  assertEquals(tracker.completions, [{
    runId: outputs[0].id,
    status: "cancelled",
  }]);
  assertEquals(tracker.completionReasons, ["timed out"]);
});

Deno.test("DefaultStepExecutor: a method cancelled with a reason records that reason (swamp-club#2922)", async () => {
  const controller = new AbortController();
  const { outputs, tracker } = await runModelStep(controller, () => {
    controller.abort(new Error("No longer needed"));
    return Promise.reject(new Error("process exited with signal SIGTERM"));
  });

  assertEquals(outputs[0].status, "cancelled");
  assertEquals(outputs[0].error?.message, "No longer needed");
  assertEquals(tracker.completionReasons, ["No longer needed"]);
});

Deno.test("DefaultStepExecutor: a cleanup method the cleanup grace cuts off is recorded cancelled as cleanup grace expired (swamp-club#2922)", async () => {
  // run out from inside the method: a grace already run out never starts it
  const grace = new AbortController();
  const signal = asCleanupGrace(grace.signal);
  const { outputs, tracker } = await runModelStep({ signal }, () => {
    grace.abort();
    return Promise.reject(new Error("process exited with signal SIGTERM"));
  });

  assertEquals(outputs[0].status, "cancelled");
  assertEquals(outputs[0].error?.message, "cleanup grace expired");
  assertEquals(tracker.completionReasons, ["cleanup grace expired"]);
});

Deno.test("DefaultStepExecutor: a method that fails without an abort is still recorded failed", async () => {
  const { outputs, tracker } = await runModelStep(
    new AbortController(),
    () => Promise.reject(new Error("boom")),
  );

  assertEquals(outputs.length, 1);
  assertEquals(outputs[0].status, "failed");
  assertEquals(tracker.completions, [{
    runId: outputs[0].id,
    status: "failed",
  }]);
});

Deno.test("DefaultStepExecutor: a step of a serve-driven run registers its method row with serve's instance id (swamp-club#2914)", async () => {
  const workflowRun = WorkflowRun.create(createSimpleWorkflow());
  workflowRun.start(Deno.pid, "serve-instance");

  const { outputs, tracker } = await runModelStep(
    new AbortController(),
    () => Promise.reject(new Error("boom")),
    workflowRun,
  );

  assertEquals(tracker.registrations.map((r) => [r.id, r.instanceId]), [
    [outputs[0].id, "serve-instance"],
  ]);
});

Deno.test("DefaultStepExecutor: a step of a local run registers its method row with no instance id", async () => {
  const workflowRun = WorkflowRun.create(createSimpleWorkflow());
  workflowRun.start(Deno.pid);

  const { tracker } = await runModelStep(
    new AbortController(),
    () => Promise.reject(new Error("boom")),
    workflowRun,
  );

  assertEquals(tracker.registrations.map((r) => r.instanceId), [undefined]);
});

class InFlightCountingExecutor extends CountingStepExecutor {
  inFlight = 0;

  constructor(private readonly inner: StepExecutor) {
    super();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    this.inFlight++;
    try {
      return await this.inner.execute(step, ctx);
    } finally {
      this.inFlight--;
    }
  }
}

class GatedRunRepository extends SpyWorkflowRunRepository {
  readonly gate = Promise.withResolvers<void>();
  readonly inFlightAtCancelledSave: number[] = [];

  constructor(private readonly inFlight: () => number = () => 0) {
    super();
  }

  override async save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
    if (run.status === "cancelled") {
      this.inFlightAtCancelledSave.push(this.inFlight());
    }
    await super.save(workflowId, run);
    if (run.status === "running" && run.getJob("main")?.status === "failed") {
      this.gate.resolve();
    }
  }
}

async function registerMethodModel(
  tempDir: string,
  definitionNames: string[],
  execute: ModelDefinition["methods"][string]["execute"],
): Promise<ModelType> {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-2918/method-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {},
    methods: {
      execute: {
        description: "runs the test's method body",
        arguments: z.object({}),
        execute,
      },
    },
  });
  const definitionRepo = new YamlDefinitionRepository(tempDir);
  for (const name of definitionNames) {
    await definitionRepo.save(
      modelType,
      Definition.create({ name, type: modelType.normalized }),
    );
  }
  return modelType;
}

async function methodRunOutputs(
  tempDir: string,
  modelType: ModelType,
): Promise<import("../models/model_output.ts").ModelOutput[]> {
  const { YamlOutputRepository } = await import(
    "../../infrastructure/persistence/yaml_output_repository.ts"
  );
  return await new YamlOutputRepository(tempDir).findAll(modelType);
}

function methodStep(name: string, definition: string): Step {
  return Step.create({
    name,
    task: StepTask.model(definition, "execute"),
  });
}

function stoppedAfterGate(
  controller: AbortController,
  gate: Promise<void>,
): () => Promise<Record<string, never>> {
  let started = 0;
  return async () => {
    if (++started === 2) controller.abort();
    await gate;
    throw new Error("process exited with signal SIGTERM");
  };
}

function assertMethodRunsCancelled(
  outputs: import("../models/model_output.ts").ModelOutput[],
  count: number,
): void {
  assertEquals(outputs.length, count);
  for (const output of outputs) {
    assertEquals(output.status, "cancelled", output.id);
    assertExists(output.completedAt, output.id);
  }
}

Deno.test("run(): a cancelled run waits for its parallel model methods to save their method runs cancelled (swamp-club#2918)", async () => {
  await withTempDir(async (tempDir) => {
    const controller = new AbortController();
    const executor = new InFlightCountingExecutor(new DefaultStepExecutor());
    const runRepo = new GatedRunRepository(() => executor.inFlight);
    const modelType = await registerMethodModel(
      tempDir,
      ["m1", "m2"],
      stoppedAfterGate(controller, runRepo.gate.promise),
    );
    const workflow = Workflow.create({
      name: "parallel-cancel-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [methodStep("p1", "m1"), methodStep("p2", "m2")],
        }),
      ],
    });
    const tracker = new RecordingRunTracker();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      tracker,
      executor,
      runRepo,
    );

    const { run } = await runUntilAborted(service, workflow, controller.signal);

    assertEquals(run.status, "cancelled");
    // Both methods had saved their method runs before the run saved itself
    // cancelled, so the CLI's push and exit come after them.
    assertEquals(runRepo.inFlightAtCancelledSave, [0]);
    const outputs = await methodRunOutputs(tempDir, modelType);
    assertMethodRunsCancelled(outputs, 2);
    for (const output of outputs) {
      assertEquals(
        tracker.completions.filter((c) => c.runId === output.id),
        [{ runId: output.id, status: "cancelled" }],
      );
    }
    for (const name of ["p1", "p2"]) {
      const step = run.getJob("main")!.getStep(name)!;
      assertEquals(step.status, "failed", name);
      assertEquals(step.error, CANCELLED_STEP_ERROR, name);
    }
  });
});

Deno.test("run(): a cancelled run waits for a data write its method started until the write lands", async () => {
  await withTempDir(async (tempDir) => {
    const controller = new AbortController();
    let landed = false;
    let started = 0;
    // two steps share the level, so the level stops waiting at the abort
    await registerMethodModel(tempDir, ["m1", "m2"], async (_args, context) => {
      if (++started === 2) return {};
      controller.abort();
      const write = new Promise<void>((resolve) =>
        setTimeout(() => {
          landed = true;
          resolve();
        }, 200)
      );
      assertExists(context.inFlightDataWrites);
      await context.inFlightDataWrites.track(write);
      return {};
    });
    const workflow = Workflow.create({
      name: "write-cancel-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [methodStep("w1", "m1"), methodStep("w2", "m2")],
        }),
      ],
    });
    const { service } = await setupRetry(
      tempDir,
      workflow,
      new RecordingRunTracker(),
      new InFlightCountingExecutor(new DefaultStepExecutor()),
    );

    const { run } = await runUntilAborted(
      service,
      workflow,
      controller.signal,
      undefined,
      SHORT_STEP_STOP_GRACE_MS,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(landed, true);
  });
});

Deno.test("resume(): a cancelled resume waits for its parallel model methods to save their method runs cancelled (swamp-club#2918)", async () => {
  await withTempDir(async (tempDir) => {
    const controller = new AbortController();
    const executor = new InFlightCountingExecutor(new DefaultStepExecutor());
    const runRepo = new GatedRunRepository(() => executor.inFlight);
    const modelType = await registerMethodModel(
      tempDir,
      ["m1", "m2"],
      stoppedAfterGate(controller, runRepo.gate.promise),
    );
    const afterGate = onStep("gate", TriggerCondition.succeeded());
    const workflow = Workflow.create({
      name: "parallel-cancel-resume-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            Step.create({
              ...afterGate,
              name: "p1",
              task: StepTask.model("m1", "execute"),
            }),
            Step.create({
              ...afterGate,
              name: "p2",
              task: StepTask.model("m2", "execute"),
            }),
          ],
        }),
      ],
    });
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
      runRepo,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);

    const { run } = await finishedRun(
      service.resume(workflow.name, suspended.id, {
        signal: controller.signal,
      }),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(runRepo.inFlightAtCancelledSave, [0]);
    assertMethodRunsCancelled(await methodRunOutputs(tempDir, modelType), 2);
  });
});

Deno.test("run(): a cancelled run waits for a guard's model.method() call in flight to save its method run cancelled (swamp-club#2918)", async () => {
  await withTempDir(async (tempDir) => {
    const controller = new AbortController();
    const executor = new InFlightCountingExecutor(new DefaultStepExecutor());
    const runRepo = new GatedRunRepository(() => executor.inFlight);
    const modelType = await registerMethodModel(
      tempDir,
      ["m1", "m2"],
      stoppedAfterGate(controller, runRepo.gate.promise),
    );
    const workflow = Workflow.create({
      name: "guard-cancel-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            methodStep("p1", "m1"),
            Step.create({
              name: "guarded",
              task: StepTask.model("m1", "execute"),
              guard: '${{ model.method("m2", "execute") }}',
            }),
          ],
        }),
      ],
    });
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
      runRepo,
    );

    const { run } = await runUntilAborted(service, workflow, controller.signal);

    assertEquals(run.status, "cancelled");
    assertEquals(runRepo.inFlightAtCancelledSave, [0]);
    // p1's method run and the guard's: a guard call registers no tracker
    // row, but its method-run record is saved cancelled all the same.
    const outputs = await methodRunOutputs(tempDir, modelType);
    assertMethodRunsCancelled(outputs, 2);
    assertEquals(run.getJob("main")!.getStep("guarded")!.status, "pending");
  });
});

class LateAnswerExecutor extends CountingStepExecutor {
  readonly controller = new AbortController();
  #started = 0;

  constructor(
    private readonly outcomes: Record<string, "fail" | "succeed">,
    private readonly gate: Promise<void>,
  ) {
    super();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const result = await super.execute(step, ctx);
    const outcome = this.outcomes[ctx.stepName];
    if (!outcome) return result;
    if (++this.#started === Object.keys(this.outcomes).length) {
      this.controller.abort();
    }
    await this.gate;
    const dataArtifacts = [lateArtifact(ctx.stepName)];
    if (outcome === "fail") {
      throw Object.assign(new Error(`${ctx.stepName} stopped`), {
        dataArtifacts,
      });
    }
    return ctx.stepName.startsWith("__assert_")
      ? { ok: true }
      : { ...(result as object), dataArtifacts };
  }
}

function lateArtifact(stepName: string) {
  return {
    dataId: `data-${stepName}`,
    name: `${stepName}-out`,
    version: 1,
    tags: {},
  };
}

Deno.test("abort cleanup: a method answering after the abort settled its step leaves the step failed as cancelled (swamp-club#2918)", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "late-answer-wf",
        jobs: [
          Job.create({
            name: "main",
            steps: [modelStep("stops"), modelStep("finishes")],
          }),
        ],
      });
      const runRepo = new GatedRunRepository();
      const executor = new LateAnswerExecutor(
        { stops: "fail", finishes: "succeed" },
        runRepo.gate.promise,
      );
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        executor,
        runRepo,
      );

      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
      );

      // Each abandoned step has run its own completion code (its span ends
      // in runStepInSpan's finally) before its record is checked.
      await waitFor(
        () => recorder.allEnded(),
        "every started span to be ended",
      );
      assertEquals(run.status, "cancelled");
      for (const name of ["stops", "finishes"]) {
        const step = run.getJob("main")!.getStep(name)!;
        assertEquals(step.status, "failed", name);
        assertEquals(step.error, CANCELLED_STEP_ERROR, name);
        assertEquals(step.dataArtifacts, [lateArtifact(name)], name);
      }
      assertEquals(executor.count("main/stops"), 1);
      assertEquals(executor.count("main/finishes"), 1);
    });
  });
});

Deno.test("abort cleanup: an assert whose model.method() answers after the abort settled it stays failed as cancelled (swamp-club#2918)", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "late-assert-wf",
        jobs: [
          Job.create({
            name: "main",
            steps: [
              modelStep("work"),
              Step.create({
                name: "check",
                task: StepTask.assert(
                  'model.method("infra", "status").ok',
                  "infra is not ok",
                ),
              }),
            ],
          }),
        ],
      });
      const runRepo = new GatedRunRepository();
      const executor = new LateAnswerExecutor(
        { work: "fail", __assert_check: "succeed" },
        runRepo.gate.promise,
      );
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        executor,
        runRepo,
      );

      const { run } = await runUntilAborted(
        service,
        workflow,
        executor.controller.signal,
      );

      await waitFor(
        () => recorder.allEnded(),
        "every started span to be ended",
      );
      assertEquals(run.status, "cancelled");
      const check = run.getJob("main")!.getStep("check")!;
      assertEquals(check.status, "failed");
      assertEquals(check.error, CANCELLED_STEP_ERROR);
      assertEquals(check.assertResult, undefined);
      assertEquals(executor.count("main/__assert_check"), 1);
    });
  });
});

function indexedForEachWorkflow(name: string, guard?: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "fan-out",
        steps: [
          Step.create({
            name: "process-${{ self._index }}",
            guard,
            task: StepTask.model("processor-${{ self._index }}", "run"),
            forEach: {
              item: "file",
              in: "${{ ['a/x.ts', 'b/y.ts', 'c.ts'] }}",
            },
          }),
        ],
      }),
    ],
  });
}

function capturedIndexes(
  contexts: StepExecutionContext[],
): Array<[string, unknown, number | undefined]> {
  return contexts
    .map((ctx): [string, unknown, number | undefined] => [
      ctx.stepName,
      (ctx.expressionContext?.self as Record<string, unknown> | undefined)
        ?._index,
      ctx.forEachIndex,
    ])
    .sort(([a], [b]) => a.localeCompare(b));
}

Deno.test("forEach: self._index is the iteration index in the step context and guard (swamp-club#2348)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const contexts: StepExecutionContext[] = [];
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        contexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };
    const workflow = indexedForEachWorkflow(
      "indexed-foreach",
      "${{ self._index == 1 }}",
    );
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      new InMemoryWorkflowRunRepository(),
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(capturedIndexes(contexts), [
      ["process-0", 0, 0],
      ["process-2", 2, 2],
    ]);
  });
});

Deno.test("forEach: self._index survives a --last-evaluated run (swamp-club#2348)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const contexts: StepExecutionContext[] = [];
    const executor: StepExecutor = {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        contexts.push(ctx);
        return Promise.resolve({ executed: true });
      },
    };
    const workflow = indexedForEachWorkflow("indexed-foreach-last-evaluated");
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      new InMemoryWorkflowRunRepository(),
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    await service.execute(workflow.name);
    contexts.length = 0;
    const run = await service.execute(workflow.name, { lastEvaluated: true });

    assertEquals(run.status, "succeeded");
    assertEquals(capturedIndexes(contexts), [
      ["process-0", 0, 0],
      ["process-1", 1, 1],
      ["process-2", 2, 2],
    ]);
  });
});

Deno.test({
  name:
    "DefaultStepExecutor: self._index resolves in the model name and in the definition after self is rebuilt (swamp-club#2348)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    const { buildEnvContext } = await import(
      "../expressions/model_resolver.ts"
    );
    await initializeLogging({});

    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-2348/indexed-${crypto.randomUUID().slice(0, 8)}`,
      );
      const received: unknown[] = [];
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({}),
        resources: {},
        methods: {
          run: {
            description: "records its arguments",
            arguments: z.object({ value: z.string() }),
            execute: (args: { value: string }) => {
              received.push(args);
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        // The definition reads self._index after the executor rebuilds self
        // from the definition's own fields.
        await new YamlDefinitionRepository(tempDir).save(
          modelType,
          Definition.create({
            name: "processor-2",
            type: modelType.normalized,
            methods: {
              run: { arguments: { value: "index-${{ self._index }}" } },
            },
          }),
        );

        const step = Step.create({
          name: "process-2",
          task: StepTask.model("processor-${{ self._index }}", "run"),
        });
        await new DefaultStepExecutor().execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "indexed",
          jobName: "fan-out",
          stepName: "process-2",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          expressionContext: {
            model: {},
            env: buildEnvContext(),
            self: {
              id: "",
              name: "",
              version: 1,
              tags: {},
              globalArguments: {},
              _index: 2,
              file: "c.ts",
            },
          },
          authoredExpressions: new Set(["${{ self._index }}"]),
          forEachVariable: { name: "file", value: "c.ts" },
          forEachIndex: 2,
          catalogStore,
        });
      } finally {
        catalogStore.close();
      }

      assertEquals(received, [{ value: "index-2" }]);
    });
  },
});

Deno.test("guard: a forEach item holding a control character does not fail a model.method() guard (swamp-club#3027)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();

    class FalsyMethodExecutor implements StepExecutor {
      executedSteps: string[] = [];

      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        this.executedSteps.push(`${ctx.jobName}/${ctx.stepName}`);
        if (ctx.stepName.startsWith("__guard_")) {
          return Promise.resolve(null);
        }
        return Promise.resolve({ executed: true });
      }
    }
    const executor = new FalsyMethodExecutor();

    const workflow = Workflow.create({
      name: "foreach-guard-control-char",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "deploy-${{ self.host }}",
              task: StepTask.model("infra", "create"),
              forEach: { item: "host", in: "${{ inputs.hosts }}" },
              guard: '${{ model.method("infra", "exists") }}',
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name, {
      inputs: { hosts: ["a\nb"] },
    });

    assertEquals(run.status, "succeeded");
    // Expansion escapes the newline, so the expanded name obeys the authored
    // rule and the guard's synthetic step passes Step.create.
    assertEquals(executor.executedSteps, [
      "job1/__guard_deploy-a\\x0ab",
      "job1/deploy-a\\x0ab",
    ]);
  });
});

Deno.test("wait_for_signal: sibling steps of the level finish before the run suspends on the wait", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executed: string[] = [];

    class RecordingExecutor implements StepExecutor {
      execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
        executed.push(ctx.stepName);
        return Promise.resolve({ executed: true });
      }
    }

    const workflow = Workflow.create({
      name: "wait-with-sibling",
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(600, { type: "object" }),
            }),
            Step.create({
              name: "sibling",
              task: StepTask.model("test-model", "run"),
            }),
            Step.create({
              name: "after",
              task: StepTask.model("test-model", "run"),
              dependsOn: [
                { step: "review", condition: TriggerCondition.succeeded() },
              ],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new RecordingExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name)) events.push(event);

    const suspended = events.at(-1);
    assertEquals(suspended?.kind, "suspended");
    assertEquals(
      (await waits.store.listRegistrations()).map((r) => r.stepName),
      ["review"],
    );
    const stored = (await runRepo.findAllByWorkflowId(workflow.id))[0];
    const job = stored.getJob("job1")!;
    assertEquals(stored.status, "suspended");
    assertEquals(job.status, "running");
    assertEquals(job.getStep("review")!.status, "waiting_signal");
    assertEquals(job.getStep("sibling")!.status, "succeeded");
    assertEquals(job.getStep("after")!.status, "pending");
    assertEquals(executed, ["sibling"]);

    const requested = events.filter((e) => e.kind === "signal_wait_requested");
    assertEquals(requested.length, 1);
    const wait = job.getStep("review")!.signalWait!;
    if (requested[0].kind === "signal_wait_requested") {
      assertEquals(requested[0].waitId, wait.id);
      assertEquals(requested[0].deadline, wait.deadline.toISOString());
      assertEquals(requested[0].workflowName, workflow.name);
    }
    if (suspended?.kind === "suspended") {
      assertEquals(suspended.wait, {
        id: wait.id,
        deadline: wait.deadline.toISOString(),
      });
    }
    assertEquals(
      wait.deadline.getTime() - job.getStep("review")!.startedAt!.getTime() >=
        600_000,
      true,
    );
  });
});

Deno.test("wait_for_signal: a timeout above the maximum of the wait support fails the step before a wait is opened", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: `wait-over-max-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "within",
              task: StepTask.waitForSignal(300, { type: "object" }),
            }),
            Step.create({
              name: "over",
              task: StepTask.waitForSignal(301, { type: "object" }),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);

    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    assert(waits.supported);
    service.signalWaits = { ...waits, maxTimeoutSeconds: 300 };

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name)) events.push(event);

    const failed = events.find((e) => e.kind === "step_failed");
    assert(failed?.kind === "step_failed");
    assertEquals(failed.stepId, "over");
    assertStringIncludes(
      failed.error,
      "is 301 seconds, more than the 300 seconds this server allows",
    );
    assertEquals(
      (await waits.store.listRegistrations()).map((r) => r.stepName),
      ["within"],
    );
    const stored = (await runRepo.findAllByWorkflowId(workflow.id))[0];
    assertEquals(stored.getJob("job1")!.getStep("over")!.status, "failed");
    assertEquals(
      stored.getJob("job1")!.getStep("within")!.status,
      "waiting_signal",
    );
  });
});

Deno.test("wait_for_signal: of two steps that declare one key, one opens its wait and the other fails with wait_key_held", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    // Not a workflow validation accepts; the executor holds the rule too.
    const workflow = Workflow.create({
      name: `wait-key-twice-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "job1",
          steps: ["one", "two"].map((name) =>
            Step.create({
              name,
              allowFailure: true,
              task: StepTask.waitForSignal(300, { type: "object" }, "verdict"),
            })
          ),
        }),
      ],
    });
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name)) events.push(event);

    const failed = events.filter((e) => e.kind === "step_failed");
    assertEquals(failed.length, 1);
    assert(failed[0].kind === "step_failed");
    assertEquals(failed[0].error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(failed[0].allowedFailure, true);
    const registrations = await waits.store.listRegistrations();
    assertEquals(registrations.length, 1);
    assertEquals(registrations[0].key, "verdict");
    assertNotEquals(registrations[0].stepName, failed[0].stepId);
    const claims = await waits.store.listKeyRecords();
    assertEquals(claims.length, 1);
    assert(claims[0].kind === "claim");
    assertEquals(claims[0].waitId, registrations[0].waitId);

    const stored = (await runRepo.findAllByWorkflowId(workflow.id))[0];
    const loser = stored.getJob("job1")!.getStep(failed[0].stepId)!;
    assertEquals(loser.status, "failed");
    assertEquals(loser.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(loser.signalWait, undefined);
    assertEquals(stored.status, "suspended");
  });
});

function keyedWaitWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "review",
            allowFailure: true,
            task: StepTask.waitForSignal(300, { type: "object" }, "verdict"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("wait_for_signal: a keyed wait's suspension and wait request carry its key (swamp-club#3214)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = keyedWaitWorkflow(`wait-key-shown-${crypto.randomUUID()}`);
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    service.signalWaits = inMemorySignalWaits();

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name)) events.push(event);

    const requested = events.find((e) => e.kind === "signal_wait_requested");
    assert(requested?.kind === "signal_wait_requested");
    assertEquals(requested.key, "verdict");
    const suspended = events.at(-1);
    assert(suspended?.kind === "suspended");
    assertEquals(suspended.wait, {
      id: requested.waitId,
      deadline: requested.deadline,
      key: "verdict",
    });
  });
});

Deno.test("wait_for_signal: a step refused its key by another run's open wait names that wait on step_failed, and its error stays bare (swamp-club#3214)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = keyedWaitWorkflow(
      `wait-key-holder-${crypto.randomUUID()}`,
    );
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;
    const failuresOf = async () => {
      const events: WorkflowExecutionEvent[] = [];
      for await (const event of service.run(workflow.name)) events.push(event);
      return events.flatMap((e) => e.kind === "step_failed" ? [e] : []);
    };

    assertEquals(await failuresOf(), []);
    const [holder] = await waits.store.listRegistrations();

    const [failed] = await failuresOf();
    assertEquals(failed.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(failed.waitKeyHolder, {
      workflowId: workflow.id,
      workflowName: workflow.name,
      key: "verdict",
      runId: holder.runId,
      stepName: "review",
      waitId: holder.waitId,
    });
    const runs = await runRepo.findAllByWorkflowId(workflow.id);
    const refused = runs.find((run) => run.id !== holder.runId)!;
    assertEquals(
      refused.getJob("job1")!.getStep("review")!.error,
      WAIT_KEY_HELD_STEP_ERROR,
    );
  });
});

Deno.test("wait_for_signal: a holder whose registration is missing, names another run, or cannot be read leaves waitKeyHolder off, and the step fails as before (swamp-club#3214)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = keyedWaitWorkflow(
      `wait-key-nameless-${crypto.randomUUID()}`,
    );
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const store = new InMemorySignalWaitStore();
    service.signalWaits = { supported: true, store };
    const failuresOf = async () => {
      const events: WorkflowExecutionEvent[] = [];
      for await (const event of service.run(workflow.name)) events.push(event);
      return events.flatMap((e) => e.kind === "step_failed" ? [e] : []);
    };
    assertEquals(await failuresOf(), []);
    const [holder] = await store.listRegistrations();

    await store.removeRegistration(holder.waitId);
    await store.register({ ...holder, runId: crypto.randomUUID() });
    const [otherRun] = await failuresOf();
    assertEquals(otherRun.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals("waitKeyHolder" in otherRun, false);

    await store.removeRegistration(holder.waitId);
    const [missing] = await failuresOf();
    assertEquals(missing.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals("waitKeyHolder" in missing, false);

    await store.register(holder);
    const findRegistration = store.findRegistration.bind(store);
    let reads = 0;
    store.findRegistration = (waitId: string) => {
      // The claim reads the holder's registration for its pending signal
      // only with acceptEarly; this step has none, so the one read is ours.
      if (waitId === holder.waitId) {
        reads++;
        return Promise.reject(new Error("bucket unreachable"));
      }
      return findRegistration(waitId);
    };
    const [failing] = await failuresOf();
    assertEquals(failing.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals("waitKeyHolder" in failing, false);
    assert(reads > 0);
  });
});

Deno.test("wait_for_signal: a parent's suspension names the key of its nested run's open wait (swamp-club#3214)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const child = keyedWaitWorkflow(`wait-key-child-${crypto.randomUUID()}`);
    await workflowRepo.save(child);
    const parent = Workflow.create({
      name: `wait-key-parent-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow(child.name),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(parent);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(parent.name)) events.push(event);

    const suspended = events.at(-1);
    assert(suspended?.kind === "suspended");
    const [registration] = await waits.store.listRegistrations();
    assertEquals(suspended.nestedSignalWaits?.map((w) => [w.waitId, w.key]), [
      [registration.waitId, "verdict"],
    ]);
  });
});

Deno.test("wait_for_signal: a key whose highest record cannot be read fails the step and opens no wait", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: `wait-key-damaged-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(300, { type: "object" }, "verdict"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      undefined,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;
    waits.store.keyRecords.set(
      waitKeyRecordKey({
        scopeHash: undefined,
        workflowId: workflow.id,
        key: "verdict",
        generation: 1,
      }),
      new TextEncoder().encode("{"),
    );

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name)) events.push(event);

    const failed = events.find((e) => e.kind === "step_failed");
    assert(failed?.kind === "step_failed");
    assertEquals(failed.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(await waits.store.listRegistrations(), []);
    assertEquals(waits.store.keyRecords.size, 1);
    const stored = (await runRepo.findAllByWorkflowId(workflow.id))[0];
    assertEquals(stored.status, "failed");
  });
});

Deno.test("wait_for_signal: a registration that fails after the key was claimed settles the claimed wait, so the key is free again", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: `wait-key-register-fails-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(300, { type: "object" }, "verdict"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    class FailsToRegister extends InMemorySignalWaitStore {
      failing = true;
      override register(registration: WaitRegistration): Promise<void> {
        return this.failing
          ? Promise.reject(new Error("datastore unreachable"))
          : super.register(registration);
      }
    }
    const store = new FailsToRegister();
    const service = () => {
      const made = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        undefined,
        undefined,
        new CatalogStore(join(tempDir, `_catalog-${crypto.randomUUID()}.db`)),
      );
      made.signalWaits = { supported: true, store };
      return made;
    };

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service().run(workflow.name)) events.push(event);
    const failed = events.find((e) => e.kind === "step_failed");
    assert(failed?.kind === "step_failed");
    assertStringIncludes(failed.error, "datastore unreachable");
    const claims = await store.listKeyRecords();
    assertEquals(claims.length, 1);
    assert(claims[0].kind === "claim");
    const outcome = await store.findOutcome(claims[0].waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "cancelled");

    store.failing = false;
    for await (const _event of service().run(workflow.name)) { /* drain */ }
    const registrations = await store.listRegistrations();
    assertEquals(registrations.map((r) => r.key), ["verdict"]);
    const highest = await store.highestKeyRecord(
      scopedWaitKey({ workflowId: workflow.id, key: "verdict" }),
    );
    assert(highest.kind === "found" && highest.record.kind === "claim");
    assertEquals(highest.record.generation, 2);
    assertEquals(highest.record.waitId, registrations[0].waitId);
  });
});

Deno.test("wait_for_signal: a claim that was created and could not be read back does not leave the key held", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: `wait-key-read-back-fails-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "job1",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(300, { type: "object" }, "verdict"),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    class LosesTheReadBack extends InMemorySignalWaitStore {
      failing = true;
      override async createKeyRecord(record: WaitKeyRecord) {
        const stored = await super.createKeyRecord(record);
        if (!this.failing) return stored;
        this.failing = false;
        throw new Error("read timed out");
      }
    }
    const store = new LosesTheReadBack();
    const service = () => {
      const made = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        undefined,
        undefined,
        new CatalogStore(join(tempDir, `_catalog-${crypto.randomUUID()}.db`)),
      );
      made.signalWaits = { supported: true, store };
      return made;
    };

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service().run(workflow.name)) events.push(event);
    const failed = events.find((e) => e.kind === "step_failed");
    assert(failed?.kind === "step_failed");
    assertStringIncludes(failed.error, "read timed out");
    const claims = await store.listKeyRecords();
    assertEquals(claims.length, 1);
    assert(claims[0].kind === "claim");
    assertEquals(await store.listRegistrations(), []);
    const outcome = await store.findOutcome(claims[0].waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "cancelled");

    for await (const _event of service().run(workflow.name)) { /* drain */ }
    const registrations = await store.listRegistrations();
    assertEquals(registrations.length, 1);
    const highest = await store.highestKeyRecord(
      scopedWaitKey({ workflowId: workflow.id, key: "verdict" }),
    );
    assert(highest.kind === "found" && highest.record.kind === "claim");
    assertEquals(
      [highest.record.generation, highest.record.waitId],
      [2, registrations[0].waitId],
    );
  });
});

class VaultScopeRecordingExecutor implements StepExecutor {
  seen = new Map<string, string[] | undefined>();
  constructor(private readonly vaultService?: VaultService) {}

  async execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
    const allowed = currentVaultAccess()?.allowedVaults;
    this.seen.set(ctx.stepName, allowed ? [...allowed].sort() : undefined);
    if (this.vaultService && ctx.stepName === "read-erp") {
      return { value: await this.vaultService.get("erp", "k") };
    }
    return { executed: true };
  }
}

function vaultsListWorkflows(): Workflow[] {
  const child = Workflow.create({
    name: "vaults-child",
    vaults: ["b", "c"],
    jobs: [
      Job.create({
        name: "child-job",
        steps: [
          Step.create({
            name: "child-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "vaults-parent",
    vaults: ["a", "b"],
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "parent-step",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "call-child",
            task: StepTask.workflow("vaults-child"),
          }),
        ],
      }),
    ],
  });
  const unlisted = Workflow.create({
    name: "vaults-unlisted",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "free-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  return [parent, child, unlisted];
}

Deno.test("run(): a workflow's vaults list scopes its steps, and a nested workflow intersects it", async () => {
  await withTempDir(async (tempDir) => {
    const executor = new VaultScopeRecordingExecutor();
    const { service } = await setupNestedCancel(
      tempDir,
      vaultsListWorkflows(),
      executor,
    );

    const run = await service.execute("vaults-parent");
    assertEquals(run.status, "succeeded");
    assertEquals(executor.seen.get("parent-step"), ["a", "b"]);
    assertEquals(executor.seen.get("child-step"), ["b"]);

    const free = await service.execute("vaults-unlisted");
    assertEquals(free.status, "succeeded");
    assertEquals(executor.seen.get("free-step"), undefined);
    assertEquals(currentVaultAccess(), undefined);
  });
});

Deno.test("run(): a vault outside the workflow's vaults list is refused to a local run", async () => {
  await withTempDir(async (tempDir) => {
    const vaultService = new VaultService();
    vaultService.registerVault({ name: "erp", type: "mock", config: {} });
    await vaultService.put("erp", "k", "secret");
    const executor = new VaultScopeRecordingExecutor(vaultService);
    const workflow = Workflow.create({
      name: "vaults-refused",
      vaults: ["roomcontrol"],
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "read-erp",
              task: StepTask.model("test-model", "run"),
            }),
          ],
        }),
      ],
    });
    const { service } = await setupNestedCancel(tempDir, [workflow], executor);

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "failed");
    const step = run.getJob("main")!.getStep("read-erp")!;
    assertStringIncludes(step.error ?? "", "vault 'erp'");
    assertStringIncludes(step.error ?? "", "workflow 'vaults-refused'");
    assertEquals(await vaultService.get("erp", "k"), "secret");
  });
});

class FirstLookupFailsWorkflowRepository extends InMemoryWorkflowRepository {
  lookups = 0;
  constructor(private readonly firstLookup: "throws" | "null") {
    super();
  }

  override findByName(name: string): Promise<Workflow | null> {
    this.lookups++;
    if (this.lookups === 1) {
      return this.firstLookup === "throws"
        ? Promise.reject(new Error("transient lookup failure"))
        : Promise.resolve(null);
    }
    return super.findByName(name);
  }

  override findById(id: WorkflowId): Promise<Workflow | null> {
    return this.lookups === 1 ? Promise.resolve(null) : super.findById(id);
  }
}

for (const firstLookup of ["throws", "null"] as const) {
  Deno.test(`run(): a first workflow lookup that ${firstLookup === "throws" ? "throws" : "finds nothing"} never runs the workflow outside its vaults list`, async () => {
    await withTempDir(async (tempDir) => {
      const [parent, child] = vaultsListWorkflows();
      const workflowRepo = new FirstLookupFailsWorkflowRepository(firstLookup);
      await workflowRepo.save(parent);
      await workflowRepo.save(child);
      const executor = new VaultScopeRecordingExecutor();
      const service = serviceWithTracker(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        new CatalogStore(join(tempDir, "_catalog.db")),
        new RecordingRunTracker(),
      );

      let failure: unknown;
      try {
        for await (const _event of service.run(parent.name)) {
          // drain
        }
      } catch (error) {
        failure = error;
      }

      // The run reuses its one lookup: it reports that lookup's outcome
      // and no step runs, rather than looking the workflow up again and
      // running it without its vaults list.
      assertEquals(workflowRepo.lookups, 1);
      assertEquals(executor.seen.get("parent-step"), undefined);
      assertEquals(executor.seen.size, 0);
      assertStringIncludes(
        String(failure),
        firstLookup === "throws"
          ? "transient lookup failure"
          : `Workflow not found: ${parent.name}`,
      );
    });
  });
}

function gatedVaultsWorkflow(
  vaults: string[] | undefined,
  after = "after",
): Workflow {
  return Workflow.create({
    name: "vaults-gated",
    ...(vaults !== undefined ? { vaults } : {}),
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve"),
          }),
          Step.create({
            name: after,
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              { step: "gate", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
      }),
    ],
  });
}

async function resumeWithEditedVaults(
  tempDir: string,
  workflow: Workflow,
  resumeVaults: string[] | undefined,
  executor: StepExecutor,
): Promise<{ suspended: WorkflowRun; resumed: WorkflowRun | undefined }> {
  const workflowRepo = new InMemoryWorkflowRepository();
  await workflowRepo.save(workflow);
  const runRepo = new InMemoryWorkflowRunRepository();
  const service = serviceWithTracker(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    new CatalogStore(join(tempDir, "_catalog.db")),
    new RecordingRunTracker(),
  );
  const suspended = await service.execute(workflow.name);
  assertEquals(suspended.status, "suspended");

  const { vaults: _vaults, ...rest } = workflow.toData();
  await workflowRepo.save(
    Workflow.fromData(
      resumeVaults !== undefined ? { ...rest, vaults: resumeVaults } : rest,
    ),
  );
  const toApprove = (await runRepo.findById(workflow.id, suspended.id))!;
  toApprove.getJob("main")!.getStep("gate")!.succeed();
  await runRepo.save(workflow.id, toApprove);

  const resumed = await drainResume(service, workflow.name, suspended.id);
  return { suspended, resumed };
}

Deno.test("resume(): a vaults list widened since the run started does not widen the run", async () => {
  await withTempDir(async (tempDir) => {
    const vaultService = new VaultService();
    vaultService.registerVault({ name: "erp", type: "mock", config: {} });
    await vaultService.put("erp", "k", "secret");
    const executor = new VaultScopeRecordingExecutor(vaultService);
    const { suspended, resumed } = await resumeWithEditedVaults(
      tempDir,
      gatedVaultsWorkflow(["roomcontrol"], "read-erp"),
      ["roomcontrol", "erp"],
      executor,
    );
    assertEquals(executor.seen.get("read-erp"), ["roomcontrol"]);
    assertEquals(resumed?.status, "failed");
    const step = resumed!.getJob("main")!.getStep("read-erp")!;
    assertStringIncludes(step.error ?? "", "vault 'erp'");
    assertEquals(suspended.allowedVaults, ["roomcontrol"]);
  });
});

Deno.test("resume(): a vaults list narrowed since the run started narrows the run", async () => {
  await withTempDir(async (tempDir) => {
    const executor = new VaultScopeRecordingExecutor();
    const { resumed } = await resumeWithEditedVaults(
      tempDir,
      gatedVaultsWorkflow(["a", "b"]),
      ["a"],
      executor,
    );
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.seen.get("after"), ["a"]);
  });
});

Deno.test("resume(): a run that recorded no vaults list is held to the current list", async () => {
  await withTempDir(async (tempDir) => {
    const executor = new VaultScopeRecordingExecutor();
    const { suspended, resumed } = await resumeWithEditedVaults(
      tempDir,
      gatedVaultsWorkflow(undefined),
      ["a"],
      executor,
    );
    assertEquals(suspended.allowedVaults, undefined);
    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.seen.get("after"), ["a"]);
  });
});

Deno.test("run(): each run records the vaults list in force, a nested run its intersection with its parent's", async () => {
  await withTempDir(async (tempDir) => {
    const [parent, child, unlisted] = vaultsListWorkflows();
    const { service, runRepo } = await setupNestedCancel(
      tempDir,
      [parent, child, unlisted],
      new VaultScopeRecordingExecutor(),
    );

    const run = await service.execute(parent.name);
    assertEquals(run.status, "succeeded");
    const stored = await runRepo.findById(parent.id, run.id);
    assertEquals(stored?.allowedVaults, ["a", "b"]);
    const childRuns = await runRepo.findAllByWorkflowId(child.id);
    assertEquals(childRuns.length, 1);
    assertEquals(childRuns[0].allowedVaults, ["b"]);

    const free = await service.execute(unlisted.name);
    assertEquals(
      (await runRepo.findById(unlisted.id, free.id))?.allowedVaults,
      undefined,
    );
  });
});

class SpannedLookupWorkflowRepository extends InMemoryWorkflowRepository {
  lookups = 0;
  override findByName(name: string): Promise<Workflow | null> {
    this.lookups++;
    const span = getTracer().startSpan("test.workflow.lookup");
    try {
      return super.findByName(name);
    } finally {
      span.end();
    }
  }
}

Deno.test("run(): the one workflow lookup nests under the run's span", async () => {
  await withRecordedSpans(async (recorder) => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "vaults-spanned",
        vaults: ["a"],
        jobs: [
          Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "only-step",
                task: StepTask.model("test-model", "run"),
              }),
            ],
          }),
        ],
      });
      const workflowRepo = new SpannedLookupWorkflowRepository();
      await workflowRepo.save(workflow);
      const executor = new VaultScopeRecordingExecutor();
      const service = serviceWithTracker(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        new CatalogStore(join(tempDir, "_catalog.db")),
        new RecordingRunTracker(),
      );

      const run = await service.execute(workflow.name);
      assertEquals(run.status, "succeeded");
      assertEquals(executor.seen.get("only-step"), ["a"]);
      assertEquals(workflowRepo.lookups, 1);
      const [runSpan] = recorder.named("swamp.workflow.run");
      const [lookup] = recorder.named("test.workflow.lookup");
      assertEquals(lookup.parentSpanId, spanIdOf(runSpan));
    });
  });
});

async function approvedGateRun(
  tempDir: string,
  claimStore: InMemoryContinuationClaimStore,
  holder: string,
  liveness: Record<string, HolderLiveness> = {},
): Promise<{
  service: WorkflowExecutionService;
  workflow: Workflow;
  runRepo: InMemoryWorkflowRunRepository;
  executor: MockStepExecutor;
  runId: WorkflowRunId;
  suspensionKey: string;
}> {
  const workflowRepo = new InMemoryWorkflowRepository();
  const runRepo = new InMemoryWorkflowRunRepository();
  const executor = new MockStepExecutor();
  const workflow = Workflow.create({
    name: "gated",
    jobs: [
      Job.create({
        name: "gate",
        steps: [
          Step.create({ name: "approval", task: StepTask.manualApproval("?") }),
          Step.create({
            name: "work",
            task: StepTask.model("test-model", "run"),
            dependsOn: [{
              step: "approval",
              condition: TriggerCondition.succeeded(),
            }],
          }),
        ],
      }),
    ],
  });
  await workflowRepo.save(workflow);
  const service = new WorkflowExecutionService(
    workflowRepo,
    runRepo,
    tempDir,
    executor,
    undefined,
    new CatalogStore(join(tempDir, "_catalog.db")),
  );
  service.continuationClaims = claimsFor(claimStore, holder, liveness);

  const suspended = await service.execute(workflow.name);
  assertEquals(suspended.status, "suspended");
  const toApprove = await runRepo.findById(workflow.id, suspended.id);
  toApprove!.getJob("gate")!.getStep("approval")!.succeed();
  await runRepo.save(workflow.id, toApprove!);
  executor.executedSteps = [];
  return {
    service,
    workflow,
    runRepo,
    executor,
    runId: suspended.id,
    suspensionKey: await suspensionKeyOf(toApprove!),
  };
}

Deno.test("resume: takes the continuation claim of the suspension it consumes, and keeps it", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const holder = serveHolder("a");
    const { service, workflow, runId, suspensionKey } = await approvedGateRun(
      tempDir,
      claimStore,
      holder,
    );

    const run = await drainResume(service, workflow.name, runId);

    assertEquals(run?.status, "succeeded");
    assertEquals(claimStore.claims.length, 1);
    assertEquals(claimStore.claims[0].holder, holder);
    assertEquals(claimStore.claims[0].suspensionKey, suspensionKey);
  });
});

Deno.test("resume: refuses a suspension whose claim a live holder has, and changes nothing", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const other = serveHolder("other");
    const { service, workflow, runRepo, executor, runId, suspensionKey } =
      await approvedGateRun(tempDir, claimStore, serveHolder("a"), {
        [other]: "alive",
      });
    await claimStore.create({
      runId,
      suspensionKey,
      generation: 1,
      holder: other,
      claimedAt: new Date().toISOString(),
    });

    const error = await assertRejects(
      () => drainResume(service, workflow.name, runId),
      ContinuationHeldError,
    );
    assertStringIncludes(error.message, "swamp serve instance other");
    assertEquals(executor.executedSteps, []);
    assertEquals(
      (await runRepo.findById(workflow.id, runId))?.status,
      "suspended",
    );
    assertEquals(claimStore.claims.length, 1);
  });
});

Deno.test("resume: an automatic resume leaves a dead holder's claim unless told its copy is current", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const dead = serveHolder("dead");
    const { service, workflow, executor, runId, suspensionKey } =
      await approvedGateRun(tempDir, claimStore, serveHolder("a"), {
        [dead]: "dead",
      });
    await claimStore.create({
      runId,
      suspensionKey,
      generation: 1,
      holder: dead,
      claimedAt: new Date().toISOString(),
    });

    await assertRejects(
      () =>
        drainResume(service, workflow.name, runId, {
          suspendedOnly: true,
          continuation: { kind: "automatic", takeover: false },
        }),
      ContinuationHeldError,
    );
    assertEquals(executor.executedSteps, []);

    const run = await drainResume(service, workflow.name, runId, {
      suspendedOnly: true,
      continuation: { kind: "automatic", takeover: true },
    });
    assertEquals(run?.status, "succeeded");
    assertEquals(claimStore.claims.map((c) => c.generation), [1, 2]);
  });
});

Deno.test("resume: a refusal before the claim leaves no claim behind", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runRepo, runId } = await approvedGateRun(
      tempDir,
      claimStore,
      serveHolder("a"),
    );
    const run = await runRepo.findById(workflow.id, runId);
    run!.getJob("gate")!.getStep("approval")!.waitForApproval();
    await runRepo.save(workflow.id, run!);

    await assertRejects(
      () => drainResume(service, workflow.name, runId),
      UserError,
      "still awaiting approval",
    );
    assertEquals(claimStore.claims, []);
  });
});

Deno.test("resume: a refusal on an open wait leaves no claim and the same suspension, which serve then continues (swamp-club#3183)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = Workflow.create({
      name: "waiter",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(600, { type: "object" }),
            }),
            Step.create({
              name: "work",
              task: StepTask.model("test-model", "run"),
              dependsOn: [{
                step: "review",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const waits = inMemorySignalWaits();
    service.signalWaits = waits;
    const claimStore = new InMemoryContinuationClaimStore();
    service.continuationClaims = claimsFor(claimStore, localHolder());

    const suspended = await service.execute(workflow.name);
    assertEquals(suspended.status, "suspended");
    const stored = await runRepo.findById(workflow.id, suspended.id);
    const suspensionKey = await suspensionKeyOf(stored!);

    await assertRejects(
      () => drainResume(service, workflow.name, suspended.id),
      UserError,
      "still waiting for a signal",
    );
    const refused = await runRepo.findById(workflow.id, suspended.id);
    assertEquals(refused!.status, "suspended");
    assertEquals(await suspensionKeyOf(refused!), suspensionKey);
    assertEquals(claimStore.claims, []);

    // Another holder, whose resume a claim the local command left behind
    // would refuse.
    const serve = serveHolder("a");
    service.continuationClaims = claimsFor(claimStore, serve);
    await waits.store.settle(
      acceptedOutcomeFor(
        refused!.getJob("main")!.getStep("review")!.signalWait!,
        {},
        { runId: suspended.id },
      ),
    );
    const run = await drainResume(service, workflow.name, suspended.id, {
      continuation: { kind: "automatic", takeover: false },
    });

    assertEquals(run?.status, "succeeded");
    assertEquals(
      claimStore.claims.map((c) => [c.holder, c.suspensionKey]),
      [[serve, suspensionKey]],
    );
  });
});

Deno.test("resume: a store that cannot create a record atomically is not asked for a claim", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runId } = await approvedGateRun(
      tempDir,
      claimStore,
      serveHolder("a"),
    );
    service.continuationClaims = {
      ...service.continuationClaims!,
      usable: () => Promise.resolve(false),
    };

    const run = await drainResume(service, workflow.name, runId);
    assertEquals(run?.status, "succeeded");
    assertEquals(claimStore.claims, []);
  });
});

Deno.test("resume: a resume restored before anything ran gives its continuation claim back", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createArithmeticWorkflow(true);
    const { runRepo, service } = await setupRetry(tempDir, workflow);
    const claimStore = new InMemoryContinuationClaimStore();
    service.continuationClaims = claimsFor(claimStore, serveHolder("a"));
    const suspended = await service.execute(workflow.name, {
      inputs: { n: 1 },
    });
    assertEquals(suspended.status, "suspended");
    const toApprove = await runRepo.findById(workflow.id, suspended.id);
    toApprove!.getJob("main")!.getStep("gate")!.succeed();
    await runRepo.save(workflow.id, toApprove!);

    await assertRejects(
      () =>
        drainResume(service, workflow.name, suspended.id, {
          inputs: { bad: "x" },
        }),
      Error,
      "no such overload",
    );

    assertEquals(
      (await runRepo.findById(workflow.id, suspended.id))?.status,
      "suspended",
    );
    assertEquals(claimStore.claims, []);

    const run = await drainResume(service, workflow.name, suspended.id, {
      inputs: { bad: 1 },
    });
    assertEquals(run?.status, "succeeded");
    assertEquals(claimStore.claims.length, 1);
  });
});

Deno.test("resume: a resume that requires a current record refuses a copy that differs from the datastore's, and changes nothing", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runRepo, executor, runId } =
      await approvedGateRun(tempDir, claimStore, serveHolder("a"));
    const asked: { workflowId: string; runId: string }[] = [];
    service.runRecordCurrency = (run) => {
      asked.push(run);
      return Promise.resolve(false);
    };

    const error = await assertRejects(
      () =>
        drainResume(service, workflow.name, runId, {
          suspendedOnly: true,
          continuation: { kind: "automatic", takeover: true },
          requireCurrentRecord: true,
        }),
      RunRecordStaleError,
    );

    assertStringIncludes(error.message, runId);
    assertEquals(asked, [{ workflowId: workflow.id, runId }]);
    assertEquals(executor.executedSteps, []);
    assertEquals(
      (await runRepo.findById(workflow.id, runId))?.status,
      "suspended",
    );
    assertEquals(claimStore.claims, []);
  });
});

Deno.test("resume: a resume that requires a current record runs a copy that matches the datastore's", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runId } = await approvedGateRun(
      tempDir,
      claimStore,
      serveHolder("a"),
    );
    service.runRecordCurrency = () => Promise.resolve(true);

    const run = await drainResume(service, workflow.name, runId, {
      requireCurrentRecord: true,
    });

    assertEquals(run?.status, "succeeded");
    assertEquals(claimStore.claims.length, 1);
  });
});

Deno.test("resume: a datastore that cannot be read refuses a resume that requires a current record", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runRepo, executor, runId } =
      await approvedGateRun(tempDir, claimStore, serveHolder("a"));
    service.runRecordCurrency = () => Promise.reject(new Error("offline"));

    await assertRejects(
      () =>
        drainResume(service, workflow.name, runId, {
          requireCurrentRecord: true,
        }),
      Error,
      "offline",
    );

    assertEquals(executor.executedSteps, []);
    assertEquals(
      (await runRepo.findById(workflow.id, runId))?.status,
      "suspended",
    );
    assertEquals(claimStore.claims, []);
  });
});

Deno.test("resume: a resume that does not require a current record never compares it", async () => {
  await withTempDir(async (tempDir) => {
    const claimStore = new InMemoryContinuationClaimStore();
    const { service, workflow, runId } = await approvedGateRun(
      tempDir,
      claimStore,
      serveHolder("a"),
    );
    let asked = 0;
    service.runRecordCurrency = () => {
      asked++;
      return Promise.resolve(false);
    };

    const run = await drainResume(service, workflow.name, runId);

    assertEquals(run?.status, "succeeded");
    assertEquals(asked, 0);
  });
});

// the synchronous available-expression pass reads the model map, so the
// context's prepare runs first and can make that content local
Deno.test({
  name:
    "DefaultStepExecutor: prepares a step's expressions before resolving them synchronously (swamp-club#3179)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    const received: Record<string, unknown>[] = [];
    const prepared: string[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-3179/capture-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({}),
        resources: {},
        methods: {
          execute: {
            description: "records its arguments",
            arguments: z.object({ value: z.string() }),
            execute: (args: { value: string }) => {
              received.push(args);
              return Promise.resolve({});
            },
          },
        },
      });
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definition = Definition.create({
          name: "consumer",
          type: modelType.normalized,
          inputs: { properties: { vpcId: { type: "string" } } },
          methods: { execute: { arguments: { value: "${{ inputs.vpcId }}" } } },
        });
        await new YamlDefinitionRepository(tempDir).save(
          modelType,
          definition,
        );
        const cel = 'model["vpc"].resource.state.main.attributes.vpcId';
        const raw = `\${{ ${cel} }}`;
        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "execute", { vpcId: raw }),
        });
        const model: Record<string, unknown> = {};
        await new DefaultStepExecutor().execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set([raw]),
          expressionContext: {
            model,
            env: {},
            inputs: {},
            data: {
              // Stands in for hydration: the content is only there once
              // prepare has run.
              prepare: (expression: string) => {
                prepared.push(expression);
                model["vpc"] = {
                  resource: {
                    state: { main: { attributes: { vpcId: "vpc-0abc123" } } },
                  },
                };
                return Promise.resolve();
              },
            },
          } as unknown as StepExecutionContext["expressionContext"],
        });
      } finally {
        catalogStore.close();
      }
    });
    assert(prepared.includes(
      'model["vpc"].resource.state.main.attributes.vpcId',
    ));
    assertEquals(received, [{ value: "vpc-0abc123" }]);
  },
});

for (const autoGc of [true, false]) {
  Deno.test(`run: hands autoGc ${autoGc} to every step, including a nested workflow's (swamp-club#3251)`, async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const seen = new Map<string, boolean | undefined>();
      const executor: StepExecutor = {
        execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
          seen.set(`${ctx.workflowName}/${ctx.stepName}`, ctx.autoGc);
          return Promise.resolve({});
        },
      };

      await workflowRepo.save(Workflow.create({
        name: "child",
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "child-write",
            task: StepTask.model("m", "write"),
          })],
        })],
      }));
      const parent = Workflow.create({
        name: "parent",
        jobs: [Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "parent-write",
              task: StepTask.model("m", "write"),
            }),
            Step.create({
              name: "nested",
              task: StepTask.workflow("child"),
            }),
          ],
        })],
      });
      await workflowRepo.save(parent);

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        catalogStore,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        autoGc,
      );

      const run = await service.execute(parent.name);

      assertEquals(run.status, "succeeded");
      assertEquals(
        Object.fromEntries(seen),
        { "parent/parent-write": autoGc, "child/child-write": autoGc },
      );
    });
  });
}

// the step's lock flush is told what the step wrote so it can publish it; a
// failed step keeps its own error when that publish fails

function recordingLockHook(
  flushError?: Error,
): { hook: StepLockHook; written: (readonly WrittenVersion[] | undefined)[] } {
  const written: (readonly WrittenVersion[] | undefined)[] = [];
  return {
    hook: () =>
      Promise.resolve({
        flush: (versions?: readonly WrittenVersion[]) => {
          written.push(versions);
          return flushError ? Promise.reject(flushError) : Promise.resolve();
        },
      }),
    written,
  };
}

const UNPUBLISHED = new UnpublishedDataVersionError([{
  modelType: "test/x",
  modelId: "m",
  dataName: "state",
  version: 1,
}], 3);

Deno.test("DefaultStepExecutor: the step lock's flush is told the versions a failed step wrote (swamp-club#3146)", async () => {
  const { z } = await import("zod");
  const lock = recordingLockHook();
  const { error } = await runStepUnderLockHook(
    () => lock.hook,
    "execute",
    async (_args, context) => {
      await context.writeResource!("state", "state", { value: "partial" });
      throw new Error("method failed after writing");
    },
    {
      state: {
        description: "state written before the failure",
        schema: z.object({ value: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
  );

  assert(error instanceof Error);
  assertStringIncludes(error.message, "method failed after writing");
  assertEquals(lock.written.length, 1);
  assertEquals(
    (lock.written[0] ?? []).map((w) => [w.dataName, w.version]),
    [["state", 1]],
  );
});

Deno.test("DefaultStepExecutor: a failed step keeps its own error when its versions cannot be published (swamp-club#3146)", async () => {
  const lock = recordingLockHook(UNPUBLISHED);
  const { error } = await runStepUnderLockHook(
    () => lock.hook,
    "execute",
    () => Promise.reject(new Error("the method's own failure")),
  );

  assert(error instanceof Error);
  assertStringIncludes(error.message, "the method's own failure");
});

Deno.test("DefaultStepExecutor: refused writes fail a step that succeeded, and a failed step keeps its own error (swamp-club#6300)", async () => {
  const refused = new StepWritesRefusedError("test/x/m");
  const succeeded = await runStepUnderLockHook(
    () => recordingLockHook(refused).hook,
    "execute",
  );
  assertEquals(succeeded.error, refused);
  const failed = await runStepUnderLockHook(
    () => recordingLockHook(refused).hook,
    "execute",
    () => Promise.reject(new Error("the method's own failure")),
  );
  assert(failed.error instanceof Error);
  assertStringIncludes(failed.error.message, "the method's own failure");
});

Deno.test("DefaultStepExecutor: a step that succeeded fails when its versions cannot be published (swamp-club#3146)", async () => {
  const lock = recordingLockHook(UNPUBLISHED);
  const { error } = await runStepUnderLockHook(() => lock.hook, "execute");

  assertEquals(error, UNPUBLISHED);
});

Deno.test("DefaultStepExecutor: a failed remote step records what the worker wrote, and its flush publishes only the worker's writtenVersions", async () => {
  const { setRemoteStepDispatcher, withRemoteOutputs } = await import(
    "../remote/remote_dispatch.ts"
  );
  const { Data } = await import("../data/data.ts");
  const lock = recordingLockHook();
  setRemoteStepDispatcher({
    executeRemote: async (request) => {
      const write = async (
        name: string,
        lifetime: "infinite" | "ephemeral",
      ) => {
        const data = Data.create({
          name,
          contentType: "application/json",
          lifetime,
          garbageCollection: 5,
          tags: { type: "resource", specName: name },
          ownerDefinition: { ownerType: "model-method", ownerRef: "locked" },
        });
        const { version } = await request.dataRepo!.save(
          request.modelType,
          request.modelId,
          data,
          new TextEncoder().encode("{}"),
        );
        return { data, version };
      };
      const result = await write("result", "infinite");
      const scratch = await write("scratch", "ephemeral");
      throw withRemoteOutputs(
        Object.assign(new Error("Command exited with code 1"), {
          // the data plane leaves ephemeral writes out of these
          writtenVersions: [{
            modelType: request.modelType.normalized,
            modelId: request.modelId,
            dataName: "result",
            version: result.version,
            dataId: String(result.data.id),
          }],
        }),
        [result, scratch].map(({ data, version }) => ({
          dataId: String(data.id),
          version,
          name: data.name,
          specName: data.name,
          type: "resource" as const,
        })),
      );
    },
    releaseAffinity: () => {},
  });
  try {
    const { error, outputs } = await runStepUnderLockHook(
      () => lock.hook,
      "execute",
      undefined,
      undefined,
      { pool: "test" },
    );

    assert(error instanceof Error);
    assertStringIncludes(error.message, "Command exited with code 1");
    const failed = outputs.find((o) => o.status === "failed");
    assertExists(failed);
    assertEquals(
      failed.artifacts.dataArtifacts.map((a) => a.name).sort(),
      ["result", "scratch"],
    );
    assertEquals(lock.written.length, 1);
    assertEquals(
      (lock.written[0] ?? []).map((w) => [w.dataName, w.version]),
      [["result", 1]],
    );
  } finally {
    setRemoteStepDispatcher(null);
  }
});

const LOCK_LOST = new ModelLockLostError([{
  modelType: "test/x",
  modelId: "m",
}]);

Deno.test("DefaultStepExecutor: a failed step keeps its own error when its lock was lost before the push (swamp-club#3373)", async () => {
  const lock = recordingLockHook(LOCK_LOST);
  const { error } = await runStepUnderLockHook(
    () => lock.hook,
    "execute",
    () => Promise.reject(new Error("the method's own failure")),
  );

  assert(error instanceof Error);
  assertStringIncludes(error.message, "the method's own failure");
});

Deno.test("DefaultStepExecutor: a step that succeeded fails when its lock was lost before the push (swamp-club#3373)", async () => {
  const lock = recordingLockHook(LOCK_LOST);
  const { error } = await runStepUnderLockHook(() => lock.hook, "execute");

  assertEquals(error, LOCK_LOST);
});

Deno.test("run: the run is recorded by the time started is yielded (swamp-club#1090)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    let recordedAtStarted: string | undefined;
    let startedRunId: string | undefined;
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "started") {
        startedRunId = event.runId;
        const recorded = await runRepo.findById(
          workflow.id,
          event.runId as WorkflowRunId,
        );
        recordedAtStarted = recorded?.id;
      }
    }

    assertEquals(typeof startedRunId, "string");
    assertEquals(recordedAtStarted, startedRunId);
  });
});

Deno.test("run: a first save that fails yields no started event (swamp-club#1090)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SpyWorkflowRunRepository();
    runRepo.allowSaves = 0;
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const kinds: string[] = [];
    await assertRejects(
      async () => {
        for await (const event of service.run(workflow.name)) {
          kinds.push(event.kind);
        }
      },
      Error,
      "datastore unavailable",
    );

    assertEquals(kinds.includes("started"), false);
  });
});

const RESERVED_RUN_TAG = {
  "_swamp.sensitiveFields": JSON.stringify(["stdout"]),
};

function reservedTagWorkflow(opts: {
  id?: string;
  name?: string;
  tags?: Record<string, string>;
  bOverrideTags?: Record<string, string>;
  bModel?: string;
  bTask?: StepTask;
}): Workflow {
  return Workflow.create({
    ...(opts.id ? { id: opts.id } : {}),
    name: opts.name ?? `reserved-${crypto.randomUUID().slice(0, 8)}`,
    ...(opts.tags ? { tags: opts.tags } : {}),
    jobs: [
      Job.create({
        name: "a",
        steps: [
          Step.create({ name: "a", task: StepTask.model("probe", "run") }),
        ],
      }),
      Job.create({
        name: "b",
        dependsOn: [{ job: "a", condition: TriggerCondition.succeeded() }],
        steps: [
          Step.create({
            name: "b",
            task: opts.bTask ?? StepTask.model(opts.bModel ?? "probe", "run"),
            ...(opts.bOverrideTags
              ? {
                dataOutputOverrides: [{
                  specName: "result",
                  tags: opts.bOverrideTags,
                }],
              }
              : {}),
          }),
        ],
      }),
    ],
  });
}

async function runReservedTagWorkflow(
  workflow: Workflow,
  options: {
    runtimeTags?: Record<string, string>;
    definitionTags?: Record<string, string>;
    lastEvaluated?: Workflow;
    others?: Workflow[];
  } = {},
): Promise<{ error: unknown; executedSteps: string[] }> {
  let outcome: { error: unknown; executedSteps: string[] } | undefined;
  await withTempDir(async (tempDir) => {
    if (options.definitionTags) {
      await new YamlDefinitionRepository(tempDir).save(
        ModelType.create("command/shell"),
        Definition.create({
          name: "tagged",
          type: "command/shell",
          tags: options.definitionTags,
        }),
      );
    }
    if (options.lastEvaluated) {
      const { YamlEvaluatedWorkflowRepository } = await import(
        "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts"
      );
      await new YamlEvaluatedWorkflowRepository(tempDir).save(
        options.lastEvaluated,
        undefined,
        undefined,
        undefined,
        [],
        { inputs: {} },
      );
    }
    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(workflow);
    for (const other of options.others ?? []) await workflowRepo.save(other);
    const executor = new MockStepExecutor();
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        undefined,
        catalogStore,
      );
      let error: unknown;
      try {
        await service.execute(workflow.name, {
          runtimeTags: options.runtimeTags,
          lastEvaluated: options.lastEvaluated !== undefined,
        });
      } catch (e) {
        error = e;
      }
      outcome = { error, executedSteps: executor.executedSteps };
    } finally {
      catalogStore.close();
    }
  });
  return outcome!;
}

Deno.test("run: a reserved tag in a later step's data output override is refused before any step runs", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({ bOverrideTags: RESERVED_RUN_TAG }),
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Step 'b' in job 'b': Tag '_swamp.sensitiveFields' from the data output override for spec 'result' is reserved",
  );
  assertEquals((error as Error).message.includes('["stdout"]'), false);
});

Deno.test("run: a reserved tag in the workflow's tags is refused before any step runs", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({ tags: RESERVED_RUN_TAG }),
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Tag '_swamp.sensitiveFields' from the workflow's tags is reserved",
  );
});

Deno.test("run: a reserved --tag is refused before any step runs", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({}),
    { runtimeTags: RESERVED_RUN_TAG },
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Tag '_swamp.sensitiveFields' from --tag is reserved",
  );
});

Deno.test("run: a reserved tag on a later step's stored definition is refused before any step runs", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({ bModel: "tagged" }),
    { definitionTags: RESERVED_RUN_TAG },
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Step 'b' in job 'b': Tag '_swamp.sensitiveFields' from the tags of behavior definition 'tagged' is reserved",
  );
});

Deno.test("run: a workflow without reserved tags runs every step", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({
      tags: { team: "infra" },
      bOverrideTags: { tier: "1" },
    }),
    { runtimeTags: { env: "prod" } },
  );

  assertEquals(error, undefined);
  assertEquals(executedSteps, ["a/a", "b/b"]);
});

Deno.test("run: with --last-evaluated, a reserved tag in the cached steps is refused before any step runs", async () => {
  const name = `reserved-cached-${crypto.randomUUID().slice(0, 8)}`;
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({ name }),
    {
      lastEvaluated: reservedTagWorkflow({
        name,
        bOverrideTags: RESERVED_RUN_TAG,
      }),
    },
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Step 'b' in job 'b': Tag '_swamp.sensitiveFields' from the data output override for spec 'result' is reserved",
  );
});

Deno.test("run: a reserved tag on the stored definition a later direct type step adopts is refused before any step runs", async () => {
  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({
      bTask: StepTask.fromData({
        type: "model_method",
        modelType: "command/shell",
        modelName: "tagged",
        methodName: "execute",
      }),
    }),
    { definitionTags: RESERVED_RUN_TAG },
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    "Step 'b' in job 'b': Tag '_swamp.sensitiveFields' from the tags of behavior definition 'tagged' is reserved",
  );
});

Deno.test("run: a reserved tag inside a later step's nested workflow is refused before any step runs", async () => {
  const child = Workflow.create({
    name: `child-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [
      Job.create({
        name: "inner",
        steps: [
          Step.create({
            name: "deep",
            task: StepTask.model("probe", "run"),
            dataOutputOverrides: [{
              specName: "result",
              tags: RESERVED_RUN_TAG,
            }],
          }),
        ],
      }),
    ],
  });

  const { error, executedSteps } = await runReservedTagWorkflow(
    reservedTagWorkflow({ bTask: StepTask.workflow(child.name) }),
    { others: [child] },
  );

  assertEquals(executedSteps, []);
  assertStringIncludes(
    (error as Error).message,
    `Step 'b' in job 'b' (workflow '${child.name}'): Step 'deep' in job 'inner': Tag '_swamp.sensitiveFields' from the data output override for spec 'result' is reserved`,
  );
});

Deno.test("resume: a reserved tag the remaining steps supply is refused before any of them runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = reservedTagWorkflow({});
    const { workflowRepo, executor, service } = await setupRetry(
      tempDir,
      workflow,
    );
    executor.failing.add("a");
    const failed = await service.execute(workflow.name);
    assertEquals(failed.status, "failed");
    assertEquals(executor.count("b/b"), 0);

    // The workflow is edited before the resume: step b now overrides a
    // reserved tag, and step a would succeed.
    await workflowRepo.save(
      reservedTagWorkflow({
        id: workflow.id,
        name: workflow.name,
        bOverrideTags: RESERVED_RUN_TAG,
      }),
    );
    executor.failing.clear();

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id),
      Error,
      "Step 'b' in job 'b': Tag '_swamp.sensitiveFields' from the data output override for spec 'result' is reserved",
    );
    assertEquals(executor.count("a/a"), 1);
    assertEquals(executor.count("b/b"), 0);
  });
});

Deno.test("resume: a reserved --tag is refused before any step runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = reservedTagWorkflow({});
    const { executor, service } = await setupRetry(tempDir, workflow);
    executor.failing.add("a");
    const failed = await service.execute(workflow.name);
    executor.failing.clear();

    await assertRejects(
      () =>
        drainResume(service, workflow.name, failed.id, {
          runtimeTags: RESERVED_RUN_TAG,
        }),
      Error,
      "Tag '_swamp.sensitiveFields' from --tag is reserved",
    );
    assertEquals(executor.count("a/a"), 1);
  });
});

Deno.test("WorkflowExecutionService: --last-evaluated of an evaluated workflow the datastore could not materialise fails with its error, not as never evaluated (swamp-club#3617)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = Workflow.create({
      name: "lost-evaluation",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "s",
              task: StepTask.model("my-model", "create", {}),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    const lost = join(
      tempDir,
      ".swamp",
      "workflows-evaluated",
      `workflow-${workflow.name}.yaml`,
    );
    const unreadable = new UserError(
      "The record cannot be read",
      "datastore_v3_record_unreadable",
    );
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        { execute: () => Promise.resolve({}) },
        undefined,
        catalogStore,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (path) => Promise.resolve(path === lost ? unreadable : undefined),
      );
      assertStrictEquals(
        await assertRejects(() =>
          service.execute(workflow.name, { lastEvaluated: true })
        ),
        unreadable,
      );
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("mergeDataOutputOverrides: a step override merges over the definition's for its spec field by field (swamp-club#3606)", () => {
  const definition = {
    creds: {
      lifetime: "infinite" as const,
      garbageCollection: 3,
      vaultName: "def-vault",
    },
    other: { vaultName: "other-vault" },
  };

  assertEquals(
    mergeDataOutputOverrides(definition, [
      { specName: "creds", vary: ["env"], lifetime: undefined },
    ]),
    [
      {
        specName: "creds",
        lifetime: "infinite",
        garbageCollection: 3,
        vaultName: "def-vault",
        vary: ["env"],
      },
      {
        specName: "other",
        lifetime: undefined,
        garbageCollection: undefined,
        vaultName: "other-vault",
      },
    ],
  );

  const [creds] = mergeDataOutputOverrides(definition, [
    { specName: "creds", vaultName: "step-vault", garbageCollection: 1 },
  ]) ?? [];
  assertEquals(creds.vaultName, "step-vault");
  assertEquals(creds.garbageCollection, 1);
  assertEquals(creds.lifetime, "infinite");

  assertEquals(
    mergeDataOutputOverrides(undefined, [
      { specName: "creds", vaultName: "step-vault" },
    ]),
    [{ specName: "creds", vaultName: "step-vault" }],
  );
  assertEquals(
    mergeDataOutputOverrides({ creds: { vaultName: "def-vault" } }, [
      { specName: "logs", vaultName: "step-vault" },
    ])?.map((o) => [o.specName, o.vaultName]),
    [["creds", "def-vault"], ["logs", "step-vault"]],
  );
});

Deno.test({
  name:
    "DefaultStepExecutor: the evaluated cache holds the mask for a sensitive global fed from a step input (swamp-club#3681)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { YamlEvaluatedDefinitionRepository } = await import(
      "../../infrastructure/persistence/yaml_evaluated_definition_repository.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    const received: Record<string, unknown>[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-3681/input-fed-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({
          token: z.string().meta({ sensitive: true }).optional(),
          region: z.string().optional(),
        }),
        resources: {},
        methods: {
          execute: {
            description: "records its global arguments",
            arguments: z.object({}),
            execute: (
              _args: Record<string, never>,
              context: { globalArgs: Record<string, unknown> },
            ) => {
              received.push({ ...context.globalArgs });
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definition = Definition.create({
          name: "input-svc",
          type: modelType.normalized,
          inputs: {
            properties: { key: { type: "string" } },
            required: ["key"],
          },
          globalArguments: { token: "${{ inputs.key }}", region: "eu-west-1" },
        });
        await new YamlDefinitionRepository(tempDir).save(modelType, definition);
        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "execute", {
            key: "${{ inputs.secret }}",
          }),
        });
        const context = (): StepExecutionContext => ({
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(["${{ inputs.secret }}"]),
          expressionContext: {
            model: {},
            env: {},
            inputs: { secret: "GLOBAL-CANARY" },
          },
        });

        await new DefaultStepExecutor().execute(step, context());
        assertEquals(received, [{
          token: "GLOBAL-CANARY",
          region: "eu-west-1",
        }]);

        const evaluatedRepo = new YamlEvaluatedDefinitionRepository(tempDir);
        const cached = await evaluatedRepo.findByNameWithProvenance(
          modelType,
          "input-svc",
        );
        assertEquals(cached?.definition.globalArguments, {
          token: "***",
          region: "eu-west-1",
        });
        const text = await Deno.readTextFile(
          evaluatedRepo.getPath(modelType, definition.id),
        );
        assertEquals(text.includes("GLOBAL-CANARY"), false);

        assertEquals(cached?.maskedPaths, [["globalArguments", "token"]]);
        // Workflow steps evaluate their definition using the pinned workflow
        // inputs, rather than reading the masked definition cache.
        await new DefaultStepExecutor().execute(step, context());
        assertEquals(received.length, 2);
        assertEquals(received[1], received[0]);
      } finally {
        catalogStore.close();
        modelRegistry.invalidateType(modelType);
      }
    });
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: a repeated step execution uses its inputs despite a masked definition cache (swamp-club#3681)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { YamlEvaluatedDefinitionRepository } = await import(
      "../../infrastructure/persistence/yaml_evaluated_definition_repository.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    const received: Record<string, unknown>[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-3681/step-fed-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({ region: z.string().optional() }),
        resources: {},
        methods: {
          execute: {
            description: "records its arguments",
            arguments: z.object({
              secret: z.string().meta({ sensitive: true }).optional(),
            }),
            execute: (args: { secret?: string }) => {
              received.push({ ...args });
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definition = Definition.create({
          name: "step-fed",
          type: modelType.normalized,
          inputs: { properties: { secret: { type: "string" } } },
          globalArguments: { region: "eu-west-1" },
          methods: {
            execute: { arguments: { secret: "${{ inputs.secret }}" } },
          },
        });
        await new YamlDefinitionRepository(tempDir).save(modelType, definition);
        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "execute", {
            secret: "STEP-CANARY",
          }),
        });
        const context = (): StepExecutionContext => ({
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(),
          expressionContext: { model: {}, env: {}, inputs: {} },
        });

        await new DefaultStepExecutor().execute(step, context());
        const cached = await new YamlEvaluatedDefinitionRepository(tempDir)
          .findByNameWithProvenance(modelType, "step-fed");
        assertEquals(cached?.definition.getMethodArguments("execute"), {
          secret: "***",
        });

        await new DefaultStepExecutor().execute(step, context());
        assertEquals(received, [
          { secret: "STEP-CANARY" },
          { secret: "STEP-CANARY" },
        ]);
      } finally {
        catalogStore.close();
        modelRegistry.invalidateType(modelType);
      }
    });
  },
});

Deno.test("execute: --last-evaluated refuses an evaluated workflow cache written in a newer sensitive-value format before any step runs, since its values may be in a form this swamp does not recognise (swamp-club#3681)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new TaskInputsRecorder();
    const workflow = Workflow.create({
      name: "newer-format",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call",
              task: StepTask.model("svc", "execute", {}),
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await new YamlEvaluatedWorkflowRepository(tempDir).save(
      workflow,
      undefined,
      undefined,
      undefined,
      [],
      { inputs: {} },
    );
    let rewritten = 0;
    for await (
      const entry of walk(join(tempDir, ".swamp", "workflows-evaluated"), {
        includeDirs: false,
        exts: [".yaml"],
      })
    ) {
      if (entry.path.includes(join("runs"))) continue;
      const text = await Deno.readTextFile(entry.path);
      assertStringIncludes(
        text,
        `sensitiveFormat: ${SENSITIVE_FORMAT_VERSION}`,
      );
      await Deno.writeTextFile(
        entry.path,
        text.replace(
          /^sensitiveFormat: .*$/m,
          `sensitiveFormat: ${SENSITIVE_FORMAT_VERSION + 1}`,
        ),
      );
      rewritten++;
    }
    assertEquals(rewritten, 1);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    const error = await assertRejects(
      () => service.execute(workflow.name, { lastEvaluated: true }),
      UserError,
    );
    assertStringIncludes(error.message, "newer swamp");
    assertStringIncludes(error.message, "without --last-evaluated");
    assertEquals(executor.ran, []);
  });
});

Deno.test("resume: refuses a run record written in a newer sensitive-value format before any step runs, since its values may be in a form this swamp does not recognise (swamp-club#3681)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const workflow = approvalGateWorkflow("newer-format-resume", false);
    await workflowRepo.save(workflow);
    const executor = new MockStepExecutor();
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await suspendedEventOf(service.run(workflow.name));
    assertEquals(suspended?.stepId, "approve-prod");

    const stored = await runRepo.findById(workflow.id, suspended!.run.id);
    await runRepo.save(
      workflow.id,
      WorkflowRun.fromData({
        ...stored!.toData(),
        sensitiveFormat: SENSITIVE_FORMAT_VERSION + 1,
      }),
    );
    const executedBefore = executor.executedSteps.length;

    const error = await assertRejects(
      async () => {
        for await (
          const _ of service.resume(workflow.name, suspended!.run.id)
        ) {
          // drain
        }
      },
      UserError,
    );
    assertStringIncludes(error.message, "newer swamp");
    assertStringIncludes(error.message, "not resumed");
    assertEquals(executor.executedSteps.length, executedBefore);
  });
});

class ManualRunWriteFence implements RunWriteFence {
  readonly closed = new Set<string>();
  isClosed(runId: string): boolean {
    return this.closed.has(runId);
  }
  isTakenOver(_runId: string): boolean {
    return false;
  }
  track(_runId: string, write: Promise<void>): Promise<void> {
    return write;
  }
}

Deno.test("WorkflowExecutionService: an aborted run whose fence another owner closed saves nothing more, checkpoints included (swamp-club#4101)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "fenced-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("build"),
            modelStep("deploy", onStep("build", TriggerCondition.succeeded())),
            modelStep("verify", onStep("deploy", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const fence = new ManualRunWriteFence();
    const runRepo = new SpyWorkflowRunRepository();
    let savesAtClose: number | undefined;
    // The step answers after the abort, as a remote dispatch did, and the
    // shutdown takes the run over at that moment.
    class TakenOverExecutor extends AbortingStepExecutor {
      override async execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        const result = await super.execute(step, ctx);
        if (ctx.stepName === "build") {
          fence.closed.add(ctx.workflowRunId);
          savesAtClose = runRepo.saves;
        }
        return result;
      }
    }
    const executor = new TakenOverExecutor("build", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
      runRepo,
    );
    service.runWriteFence = fence;
    let checkpointsAfterClose = 0;
    service.runCheckpointer = {
      checkpoint: () => {
        if (savesAtClose !== undefined) checkpointsAfterClose++;
        return Promise.resolve();
      },
    };

    await finishedRun(
      service.run(workflow.name, { signal: executor.controller.signal }),
    );

    assert(savesAtClose !== undefined);
    assertEquals(runRepo.saves, savesAtClose);
    assertEquals(checkpointsAfterClose, 0);
    assertEquals(runRepo.saved.at(-1)?.status, "running");
  });
});

class CountingRunWriteFence implements RunWriteFence {
  tracked = 0;
  inFlight = 0;
  isClosed(_runId: string): boolean {
    return false;
  }
  isTakenOver(_runId: string): boolean {
    return false;
  }
  track(_runId: string, write: Promise<void>): Promise<void> {
    this.tracked++;
    this.inFlight++;
    return write.finally(() => {
      this.inFlight--;
    });
  }
}

Deno.test("WorkflowExecutionService: each run save, record write and checkpoint both, is tracked by the run write fence, so closing it waits for the whole save (swamp-club#4101)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "tracked-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("build"),
            modelStep("deploy", onStep("build", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const fence = new CountingRunWriteFence();
    const tracked: boolean[] = [];
    // Each record write yields once before it lands, so it is still under
    // way when the save is handed to the fence.
    class YieldingRunRepository extends SpyWorkflowRunRepository {
      override async save(workflowId: WorkflowId, run: WorkflowRun) {
        await Promise.resolve();
        tracked.push(fence.inFlight > 0);
        await super.save(workflowId, run);
      }
    }
    const runRepo = new YieldingRunRepository();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      undefined,
      runRepo,
    );
    service.runWriteFence = fence;
    const checkpointed: boolean[] = [];
    service.runCheckpointer = {
      checkpoint: () => {
        checkpointed.push(fence.inFlight > 0);
        return Promise.resolve();
      },
    };

    await finishedRun(service.run(workflow.name));

    assert(runRepo.saves > 0);
    assertEquals(fence.tracked, runRepo.saves);
    assertEquals(tracked, Array(runRepo.saves).fill(true));
    assertEquals(checkpointed, Array(runRepo.saves).fill(true));
    assertEquals(fence.inFlight, 0);
  });
});

for (
  const { refused, checkpoints: expected, label } of [
    { refused: true, checkpoints: 0, label: "refused starts no checkpoint" },
    {
      refused: false,
      checkpoints: 1,
      label: "that wrote, then saw the fence close, still checkpoints",
    },
  ]
) {
  Deno.test(`WorkflowExecutionService: a save ${label} (swamp-club#4171)`, async () => {
    await withTempDir(async (tempDir) => {
      const workflow = Workflow.create({
        name: "closing-wf",
        jobs: [Job.create({ name: "main", steps: [modelStep("build")] })],
      });
      const fence = new ManualRunWriteFence();
      const handed: unknown[] = [];
      // The fence closes while the first save is under way, as shutdown's
      // does. Whichever side of the save's own check it falls decides.
      class ClosingRunRepository extends SpyWorkflowRunRepository {
        override async save(
          workflowId: WorkflowId,
          run: WorkflowRun,
          options?: RunSaveOptions,
        ) {
          handed.push(options?.fence);
          fence.closed.add(run.id);
          if (refused) options?.onRefused?.();
          await super.save(workflowId, run);
        }
      }
      const { service } = await setupRetry(
        tempDir,
        workflow,
        undefined,
        undefined,
        new ClosingRunRepository(),
      );
      service.runWriteFence = fence;
      let checkpoints = 0;
      service.runCheckpointer = {
        checkpoint: () => {
          checkpoints++;
          return Promise.resolve();
        },
      };

      await finishedRun(service.run(workflow.name));

      assertEquals(handed, [fence]);
      assertEquals(checkpoints, expected);
    });
  });
}

Deno.test("WorkflowExecutionService: a nested child run inherits the run write fence (swamp-club#4101)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new SpyWorkflowRunRepository();
    const childWorkflow = Workflow.create({
      name: "fenced-child",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "child-step",
          task: StepTask.modelMethod("some-model", "run", {}),
        })],
      })],
    });
    await workflowRepo.save(childWorkflow);
    const parentWorkflow = Workflow.create({
      name: "fenced-parent",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "call-child",
          task: StepTask.workflow("fenced-child", {}),
        })],
      })],
    });
    await workflowRepo.save(parentWorkflow);
    const fence = new ManualRunWriteFence();
    let childRunId: string | undefined;
    class ClosingChildExecutor extends MockStepExecutor {
      override execute(step: Step, ctx: StepExecutionContext) {
        if (ctx.stepName === "child-step") {
          childRunId = ctx.workflowRunId;
          fence.closed.add(ctx.workflowRunId);
        }
        return super.execute(step, ctx);
      }
    }
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new ClosingChildExecutor(),
      undefined,
      catalogStore,
    );
    service.runWriteFence = fence;

    const { run } = await finishedRun(service.run(parentWorkflow.name));

    assert(childRunId !== undefined);
    const childSaves = runRepo.saved.filter((r) => r.id === childRunId);
    assertEquals(childSaves.at(-1)?.status, "running");
    assertEquals(
      runRepo.saved.filter((r) => r.id === run.id).at(-1)?.status,
      "succeeded",
    );
  });
});

async function runThroughAbort(
  tempDir: string,
  name: string,
  steps: Step[],
  executor = new SignalRecordingAbortingExecutor("a", "succeed"),
) {
  const workflow = Workflow.create({
    name,
    jobs: [Job.create({ name: "main", steps })],
  });
  const { runRepo, service } = await setupRetry(
    tempDir,
    workflow,
    undefined,
    executor,
  );
  service.signalWaits = inMemorySignalWaits();
  const { run } = await runUntilAborted(
    service,
    workflow,
    executor.controller.signal,
  );
  return { run, executor, runRepo, service, workflow };
}

function abortAtJobStart(
  stream: AsyncIterable<WorkflowExecutionEvent>,
  controller: AbortController,
): Promise<{ run: WorkflowRun; events: WorkflowExecutionEvent[] }> {
  return finishedRun((async function* () {
    for await (const event of stream) {
      if (event.kind === "job_started") controller.abort();
      yield event;
    }
  })());
}

function assertRanAsCleanup(
  executor: SignalRecordingAbortingExecutor,
  stepNames: string[],
): void {
  for (const name of stepNames) {
    assertEquals(executor.count(`main/${name}`), 1, name);
    assertEquals(
      isCleanupGraceSignal(executor.signals.get(`main/${name}`)!),
      true,
      name,
    );
  }
}

Deno.test("abort cleanup: a lone step reached after the abort is settled, not started", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "lone-next-wf", [
      modelStep("a"),
      modelStep("b", onStep("a", TriggerCondition.succeeded())),
    ]);

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "failed");
    assertEquals(run.getJob("main")!.getStep("a")!.status, "succeeded");
    assertEquals(executor.count("main/b"), 0);
    assertCancelledBeforeStart(run, "main", ["b"]);
  });
});

Deno.test("abort cleanup: an approval gate or a nested workflow reached after the abort does not start", async () => {
  await withTempDir(async (tempDir) => {
    const { run } = await runThroughAbort(tempDir, "lone-gate-wf", [
      modelStep("a"),
      Step.create({
        name: "gate",
        task: StepTask.manualApproval("go?"),
        ...onStep("a", TriggerCondition.succeeded()),
      }),
      Step.create({
        name: "nested",
        task: StepTask.workflow("no-such-child"),
        ...onStep("a", TriggerCondition.succeeded()),
      }),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["gate", "nested"]);
  });
});

Deno.test("abort cleanup: a lone gate reached after the abort does not suspend the run", async () => {
  await withTempDir(async (tempDir) => {
    const { run } = await runThroughAbort(tempDir, "lone-gate-only-wf", [
      modelStep("a"),
      Step.create({
        name: "gate",
        task: StepTask.manualApproval("go?"),
        ...onStep("a", TriggerCondition.succeeded()),
      }),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["gate"]);
  });
});

Deno.test("abort cleanup: always- and completed-gated steps sharing a level reached after the abort run under the cleanup signal", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "shared-wf", [
      modelStep("a"),
      modelStep("always", onStep("a", TriggerCondition.always())),
      modelStep("completed", onStep("a", TriggerCondition.completed())),
    ]);

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "succeeded");
    assertRanAsCleanup(executor, ["always", "completed"]);
  });
});

Deno.test("abort cleanup: a level reached after the abort settles its work and runs its cleanup", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "mixed-wf", [
      modelStep("a"),
      modelStep("b", onStep("a", TriggerCondition.succeeded())),
      modelStep("cleanup", onStep("a", TriggerCondition.always())),
    ]);

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("main/b"), 0);
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertRanAsCleanup(executor, ["cleanup"]);
    assertEquals(run.getJob("main")!.getStep("cleanup")!.status, "succeeded");
  });
});

Deno.test("abort cleanup: a teardown chain reached after the abort runs to its end", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "chain-wf", [
      modelStep("a"),
      modelStep("t1", onStep("a", TriggerCondition.always())),
      modelStep("t2", onStep("t1", TriggerCondition.succeeded())),
    ]);

    assertEquals(run.status, "cancelled");
    assertRanAsCleanup(executor, ["t1", "t2"]);
    assertEquals(run.getJob("main")!.status, "succeeded");
  });
});

Deno.test("abort cleanup: a teardown chain whose first step fails skips the rest", async () => {
  await withTempDir(async (tempDir) => {
    const executor = new SignalRecordingAbortingExecutor("a", "succeed");
    executor.failing.add("t1");
    const { run } = await runThroughAbort(tempDir, "chain-fail-wf", [
      modelStep("a"),
      modelStep("t1", onStep("a", TriggerCondition.always())),
      modelStep("t2", onStep("t1", TriggerCondition.succeeded())),
    ], executor);

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("t1")!.status, "failed");
    const t2 = run.getJob("main")!.getStep("t2")!;
    assertEquals(t2.status, "skipped");
    assertEquals(t2.settledByAbort, true);
    assertEquals(executor.count("main/t2"), 0);
  });
});

Deno.test("abort cleanup: a failed-gated rollback on a step settled after the abort runs in the next level", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "rollback-wf", [
      modelStep("a"),
      modelStep("b", onStep("a", TriggerCondition.succeeded())),
      modelStep("rollback", onStep("b", TriggerCondition.failed())),
      modelStep("c", onStep("b", TriggerCondition.succeeded())),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertRanAsCleanup(executor, ["rollback"]);
    const c = run.getJob("main")!.getStep("c")!;
    assertEquals(c.status, "skipped");
    assertEquals(c.settledByAbort, true);
    assertEquals(executor.count("main/c"), 0);
  });
});

Deno.test("abort cleanup: a step settled after the abort does not replace the outcome of a same-named step that ran in another job", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "step-settle-same-name-wf",
      jobs: [
        Job.create({ name: "j1", steps: [modelStep("x")] }),
        jobOn("j2", "j1", TriggerCondition.succeeded(), [
          modelStep("a"),
          modelStep("x", onStep("a", TriggerCondition.succeeded())),
          modelStep("t", {
            ...onStep("x", TriggerCondition.always()),
            guard: "${{ steps.x.status == 'failed' }}",
          }),
        ]),
      ],
    });
    const executor = new SignalRecordingAbortingExecutor("a", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    service.signalWaits = inMemorySignalWaits();
    const { run } = await runUntilAborted(
      service,
      workflow,
      executor.controller.signal,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("j1")!.getStep("x")!.status, "succeeded");
    assertCancelledBeforeStart(run, "j2", ["x"]);
    assertEquals(run.getJob("j2")!.getStep("t")!.status, "succeeded");
    assertEquals(executor.count("j2/t"), 1);
    assertEquals(
      isCleanupGraceSignal(executor.signals.get("j2/t")!),
      true,
    );
  });
});

Deno.test("abort cleanup: a guarded step reached after the abort stays undecided, and its job ends unknown", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "guarded-wf", [
      modelStep("a"),
      modelStep("b", {
        ...onStep("a", TriggerCondition.succeeded()),
        guard: '${{ model.method("infra", "exists") }}',
      }),
    ]);

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "unknown");
    assertEquals(executor.count("main/__guard_b"), 0);
    assertEquals(executor.count("main/b"), 0);
    assertUndecided(run, "main", ["b"]);
  });
});

Deno.test("abort cleanup: forEach iterations reached after the abort are settled, so a failed-gated rollback runs", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "each-wf", [
      modelStep("a"),
      modelStep("each", {
        ...onStep("a", TriggerCondition.succeeded()),
        forEach: { item: "t", in: "${{ ['x', 'y'] }}" },
      }),
      modelStep("rollback", onStep("each", TriggerCondition.failed())),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["each-x", "each-y"]);
    assertRanAsCleanup(executor, ["rollback"]);
  });
});

Deno.test("abort cleanup: a step gated on a forEach cleanup step reached after the abort runs", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "each-chain-wf", [
      modelStep("a"),
      modelStep("each", {
        ...onStep("a", TriggerCondition.always()),
        forEach: { item: "t", in: "${{ ['x', 'y'] }}" },
      }),
      modelStep("after", onStep("each", TriggerCondition.succeeded())),
    ]);

    assertEquals(run.status, "cancelled");
    assertRanAsCleanup(executor, ["each-x", "each-y", "after"]);
  });
});

Deno.test("abort cleanup: a forEach iteration first added on resume is settled when its level is reached after the abort", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "resume-grown-after-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("build", {
              ...onStep("gate", TriggerCondition.succeeded()),
              forEach: {
                item: "target",
                in: "${{ inputs.?targets.orValue(['a', 'b']) }}",
              },
            }),
            modelStep("rollback", onStep("build", TriggerCondition.failed())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow, {});

    const { run } = await abortAtJobStart(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
        inputs: { targets: ["a", "b", "c"] },
      }),
      executor.controller,
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["build-a", "build-b", "build-c"]);
    assertEquals(executor.count("main/rollback"), 1);
  });
});

Deno.test("abort cleanup: a job's first level reached after the abort is settled", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "first-level-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", onStep("a", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("never", "succeed");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await abortAtJobStart(
      service.run(workflow.name, { signal: executor.controller.signal }),
      executor.controller,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.status, "failed");
    assertCancelledBeforeStart(run, "main", ["a"]);
    const b = run.getJob("main")!.getStep("b")!;
    assertEquals(b.status, "skipped");
    assertEquals(b.settledByAbort, true);
    assertEquals(executor.count("main/a"), 0);
    assertEquals(executor.count("main/b"), 0);
  });
});

Deno.test("abort cleanup: a step recorded running on resume is failed as stopped when its level is reached after the abort, and cleanup beside it runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "inherited-running-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work", onStep("gate", TriggerCondition.succeeded())),
            modelStep("cleanup", onStep("gate", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new SignalRecordingAbortingExecutor("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    suspended.getJob("main")!.getStep("work")!.start();
    await runRepo.save(workflow.id, suspended);

    const { run } = await abortAtJobStart(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
      executor.controller,
    );

    assertRanAsCleanup(executor, ["cleanup"]);
    assertEquals(executor.count("main/work"), 0);
    const work = run.getJob("main")!.getStep("work")!;
    assertEquals(work.status, "failed");
    assertEquals(work.stoppedByAbort, true);
  });
});

Deno.test("abort cleanup: a nested wait on resume re-enters when its level is reached after the abort, and the next step does not start", async () => {
  await withTempDir(async (tempDir) => {
    const { parent, child } = nestedGateWorkflows();
    const { service, runRepo, executor } = await setupNestedGate(
      tempDir,
      [parent, child],
    );
    await drain(service.run(parent.name));
    const childRun = await decideChildGate(runRepo, child, true);
    await drain(service.resume(child.name, childRun.id));
    const [parentRun] = await runRepo.findAllByWorkflowId(parent.id);

    const controller = new AbortController();
    const { run } = await abortAtJobStart(
      service.resume(parent.name, parentRun.id, { signal: controller.signal }),
      controller,
    );

    assertEquals(run.status, "cancelled");
    const job = run.getJob("main")!;
    assertEquals(job.getStep("call-child")!.status, "succeeded");
    assertEquals(job.getStep("call-child")!.settledByAbort, false);
    assertCancelledBeforeStart(run, "main", ["finish"]);
    assertEquals(executor.executedSteps.includes("main/finish"), false);
  });
});

Deno.test("abort cleanup: a resume after the abort runs the steps of a level reached after it", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor, runRepo, service, workflow } = await runThroughAbort(
      tempDir,
      "lost-work-wf",
      [
        modelStep("a"),
        modelStep("b", onStep("a", TriggerCondition.succeeded())),
        modelStep("c", onStep("a", TriggerCondition.succeeded())),
      ],
    );
    assertCancelledBeforeStart(run, "main", ["b", "c"]);

    await interruptAndRecover(runRepo, workflow.id, run, "server_shutdown");
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.status, "succeeded");
    const job = resumed.getJob("main")!;
    assertEquals(job.steps.map((s) => s.status), [
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    assertEquals(executor.count("main/a"), 1);
    assertEquals(executor.count("main/b"), 1);
    assertEquals(executor.count("main/c"), 1);
  });
});

Deno.test("abort cleanup: a teardown chain runs to its end when the abort lands during its first step", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "chain-t1-wf", [
      modelStep("a"),
      modelStep("t1", onStep("a", TriggerCondition.always())),
      modelStep("t2", onStep("t1", TriggerCondition.succeeded())),
    ], new SignalRecordingAbortingExecutor("t1", "succeed"));

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("t1")!.status, "succeeded");
    assertRanAsCleanup(executor, ["t2"]);
  });
});

Deno.test("abort cleanup: a teardown chain whose first step finished before a resume runs to its end", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "chain-resume-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
              ...onStep("a", TriggerCondition.succeeded()),
            }),
            modelStep("t1", onStep("a", TriggerCondition.always())),
            modelStep("t2", onStep("t1", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new SignalRecordingAbortingExecutor("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    assertEquals(
      suspended.getJob("main")!.getStep("t1")!.status,
      "succeeded",
    );

    const { run } = await abortAtJobStart(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
      executor.controller,
    );

    assertEquals(run.status, "cancelled");
    assertRanAsCleanup(executor, ["t2"]);
  });
});

Deno.test("abort cleanup: a step gated on a skipped cleanup step is work, so it does not start after the abort", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "promote-wf", [
      modelStep("a"),
      modelStep("rollback", onStep("a", TriggerCondition.failed())),
      modelStep("promote", onStep("rollback", TriggerCondition.skipped())),
    ]);

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("main")!.getStep("rollback")!.status, "skipped");
    assertEquals(executor.count("main/rollback"), 0);
    assertEquals(executor.count("main/promote"), 0);
    assertCancelledBeforeStart(run, "main", ["promote"]);
  });
});

Deno.test("abort cleanup: a step needing a work step's success stays work in a level after a settled step", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(tempDir, "later-work-wf", [
      modelStep("a"),
      modelStep("b", onStep("a", TriggerCondition.succeeded())),
      modelStep("c", {
        dependsOn: [
          { step: "a", condition: TriggerCondition.succeeded() },
          { step: "b", condition: TriggerCondition.always() },
        ],
      }),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["b", "c"]);
    assertEquals(executor.count("main/c"), 0);
  });
});

Deno.test("abort cleanup: a step recorded running beside a settled step in a first level does not start alone", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "first-level-running-wf",
      jobs: [
        Job.create({
          name: "main",
          concurrency: 1,
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("go?"),
            }),
            modelStep("work"),
            modelStep("other"),
          ],
        }),
      ],
    });
    const executor = new AbortingStepExecutor("never", "succeed");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    const job = suspended.getJob("main")!;
    job.getStep("work")!.resetToPending();
    job.getStep("work")!.start();
    job.getStep("other")!.resetToPending();
    await runRepo.save(workflow.id, suspended);
    const workCalls = executor.count("main/work");

    const { run } = await abortAtJobStart(
      service.resume(workflow.name, suspended.id, {
        signal: executor.controller.signal,
      }),
      executor.controller,
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("main/work"), workCalls);
    const work = run.getJob("main")!.getStep("work")!;
    assertEquals(work.status, "failed");
    assertEquals(work.stoppedByAbort, true);
    assertCancelledBeforeStart(run, "main", ["other"]);
  });
});

Deno.test("abort cleanup: a rollback can read the status of a step settled after the abort", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(
      tempDir,
      "read-settled-wf",
      [
        modelStep("a"),
        modelStep("b", onStep("a", TriggerCondition.succeeded())),
        modelStep("rollback", {
          ...onStep("b", TriggerCondition.failed()),
          guard: "${{ steps.b.status == 'succeeded' }}",
        }),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["b"]);
    assertEquals(run.getJob("main")!.getStep("rollback")!.status, "succeeded");
    assertRanAsCleanup(executor, ["rollback"]);
  });
});

Deno.test("abort cleanup: a teardown chain goes on past a link its guard found already done", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(
      tempDir,
      "chain-guarded-wf",
      [
        modelStep("a"),
        modelStep("t1", {
          ...onStep("a", TriggerCondition.always()),
          guard: '${{ model.method("infra", "gone") }}',
        }),
        modelStep(
          "t2",
          onStep(
            "t1",
            TriggerCondition.or([
              TriggerCondition.succeeded(),
              TriggerCondition.skipped(),
            ]),
          ),
        ),
      ],
      new SignalRecordingAbortingExecutor("a", "succeed", { gone: true }),
    );

    assertEquals(run.status, "cancelled");
    const t1 = run.getJob("main")!.getStep("t1")!;
    assertEquals(t1.status, "skipped");
    assertEquals(t1.skipReason?.kind, "guarded");
    assertRanAsCleanup(executor, ["t2"]);
  });
});

Deno.test("abort cleanup: a settled step's concurrency does not limit the cleanup steps beside it", async () => {
  await withTempDir(async (tempDir) => {
    // c1 finishes only once c2 has started, so a limit of one would hold them
    // until the cleanup signal ran out.
    let c2Started = () => {};
    const c2Start = new Promise<void>((resolve) => c2Started = resolve);
    class TogetherExecutor extends SignalRecordingAbortingExecutor {
      override async execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        if (ctx.stepName === "c2") c2Started();
        if (ctx.stepName === "c1") await c2Start;
        return await super.execute(step, ctx);
      }
    }
    const { run } = await runThroughAbort(tempDir, "conc-wf", [
      modelStep("a"),
      modelStep("work", {
        ...onStep("a", TriggerCondition.succeeded()),
        concurrency: 1,
      }),
      modelStep("c1", onStep("a", TriggerCondition.always())),
      modelStep("c2", onStep("a", TriggerCondition.always())),
    ], new TogetherExecutor("a", "succeed"));

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["work"]);
    assertEquals(run.getJob("main")!.getStep("c1")!.status, "succeeded");
    assertEquals(run.getJob("main")!.getStep("c2")!.status, "succeeded");
  });
});

Deno.test("abort cleanup: a teardown chain goes on past a forEach link whose guard skipped every iteration", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runThroughAbort(
      tempDir,
      "chain-each-guarded-wf",
      [
        modelStep("a"),
        modelStep("each", {
          ...onStep("a", TriggerCondition.always()),
          forEach: { item: "t", in: "${{ ['x', 'y'] }}" },
          guard: '${{ model.method("infra", "gone") }}',
        }),
        modelStep("t2", onStep("each", TriggerCondition.skipped())),
      ],
      new SignalRecordingAbortingExecutor("a", "succeed", { gone: true }),
    );

    assertEquals(run.status, "cancelled");
    const job = run.getJob("main")!;
    assertEquals(job.getStep("each-x")!.skipReason?.kind, "guarded");
    assertEquals(job.getStep("each-y")!.skipReason?.kind, "guarded");
    assertRanAsCleanup(executor, ["t2"]);
  });
});

for (
  const [gated, condition] of [
    ["always", TriggerCondition.always()],
    ["completed", TriggerCondition.completed()],
  ] as const
) {
  Deno.test(`abort cleanup: a ${gated}-gated gate or signal wait reached after the abort is settled, so the cancel does not suspend the run`, async () => {
    await withTempDir(async (tempDir) => {
      const { run } = await runThroughAbort(tempDir, `gate-${gated}-wf`, [
        modelStep("a"),
        Step.create({
          name: "gate",
          task: StepTask.manualApproval("go?"),
          ...onStep("a", condition),
        }),
        Step.create({
          name: "wait",
          task: StepTask.waitForSignal(600, { type: "object" }),
          ...onStep("a", condition),
        }),
        modelStep("work", onStep("a", TriggerCondition.succeeded())),
      ]);

      assertEquals(run.status, "cancelled");
      assertCancelledBeforeStart(run, "main", ["gate", "wait", "work"]);
    });
  });
}

Deno.test("abort cleanup: a failed-gated gate on a settled step does not suspend the run", async () => {
  await withTempDir(async (tempDir) => {
    const { run } = await runThroughAbort(tempDir, "gate-failed-wf", [
      modelStep("a"),
      modelStep("b", onStep("a", TriggerCondition.succeeded())),
      Step.create({
        name: "gate",
        task: StepTask.manualApproval("go?"),
        ...onStep("b", TriggerCondition.failed()),
      }),
    ]);

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "main", ["b", "gate"]);
  });
});

async function runJobsThroughAbort(
  tempDir: string,
  name: string,
  jobs: Job[],
  concurrency?: number,
) {
  const workflow = Workflow.create({
    name,
    concurrency,
    jobs: [Job.create({ name: "j1", steps: [modelStep("a")] }), ...jobs],
  });
  const executor = new SignalRecordingAbortingExecutor("a", "succeed");
  const { runRepo, service } = await setupRetry(
    tempDir,
    workflow,
    undefined,
    executor,
  );
  service.signalWaits = inMemorySignalWaits();
  const { run } = await runUntilAborted(
    service,
    workflow,
    executor.controller.signal,
  );
  return { run, executor, runRepo, service, workflow };
}

function assertJobRanAsCleanup(
  run: WorkflowRun,
  executor: SignalRecordingAbortingExecutor,
  jobName: string,
  stepName = "t",
): void {
  assertEquals(run.getJob(jobName)!.status, "succeeded", jobName);
  assertEquals(executor.count(`${jobName}/${stepName}`), 1, jobName);
  assertEquals(
    isCleanupGraceSignal(executor.signals.get(`${jobName}/${stepName}`)!),
    true,
    jobName,
  );
}

Deno.test("job abort cleanup: an always- or completed-gated job runs under the cleanup signal after a job that succeeded through the abort", async () => {
  await withTempDir(async (tempDir) => {
    for (
      const [label, condition] of [
        ["always", TriggerCondition.always()],
        ["completed", TriggerCondition.completed()],
      ] as const
    ) {
      const { run, executor } = await runJobsThroughAbort(
        tempDir,
        `job-teardown-${label}-wf`,
        [jobOn("teardown", "j1", condition)],
      );

      assertEquals(run.status, "cancelled", label);
      assertEquals(run.getJob("j1")!.status, "succeeded", label);
      assertJobRanAsCleanup(run, executor, "teardown");
    }
  });
});

Deno.test("job abort cleanup: a succeeded-gated job is settled, not started, and a failed-gated job is skipped", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-gates-wf",
      [
        jobOn("next", "j1", TriggerCondition.succeeded()),
        jobOn("rollback", "j1", TriggerCondition.failed()),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("next")!.status, "failed");
    assertCancelledBeforeStart(run, "next", ["t"]);
    assertEquals(executor.count("next/t"), 0);
    assertEquals(run.getJob("rollback")!.status, "skipped");
    assertEquals(run.getJob("rollback")!.getStep("t")!.settledByAbort, true);
    assertEquals(executor.count("rollback/t"), 0);
  });
});

Deno.test("job abort cleanup: a level holding work and cleanup starts only the cleanup job", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-mixed-wf",
      [
        jobOn("next", "j1", TriggerCondition.succeeded()),
        jobOn("teardown", "j1", TriggerCondition.always()),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "next", ["t"]);
    assertEquals(executor.count("next/t"), 0);
    assertJobRanAsCleanup(run, executor, "teardown");
  });
});

Deno.test("job abort cleanup: a teardown chain runs to its end", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-chain-wf",
      [
        jobOn("t1", "j1", TriggerCondition.always()),
        jobOn("t2", "t1", TriggerCondition.succeeded()),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertJobRanAsCleanup(run, executor, "t1");
    assertJobRanAsCleanup(run, executor, "t2");
  });
});

Deno.test("job abort cleanup: a job a level settled does not let a later succeeded-gated job start", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-sticky-wf",
      [
        jobOn("work", "j1", TriggerCondition.succeeded()),
        Job.create({
          name: "later",
          dependsOn: [
            { job: "work", condition: TriggerCondition.always() },
            { job: "j1", condition: TriggerCondition.succeeded() },
          ],
          steps: [modelStep("t")],
        }),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("work")!.status, "failed");
    assertCancelledBeforeStart(run, "later", ["t"]);
    assertEquals(executor.count("later/t"), 0);
  });
});

Deno.test("job abort cleanup: a job holding an approval gate or a signal wait is settled, so the cancel does not suspend the run", async () => {
  await withTempDir(async (tempDir) => {
    for (
      const [label, task] of [
        ["gate", StepTask.manualApproval("go?")],
        ["wait", StepTask.waitForSignal(600, { type: "object" })],
      ] as const
    ) {
      const { run, executor } = await runJobsThroughAbort(
        tempDir,
        `job-teardown-${label}-wf`,
        [
          jobOn("teardown", "j1", TriggerCondition.always(), [
            Step.create({ name: "hold", task }),
            modelStep("t"),
          ]),
        ],
      );

      assertEquals(run.status, "cancelled", label);
      assertEquals(run.getJob("teardown")!.status, "failed", label);
      assertCancelledBeforeStart(run, "teardown", ["hold", "t"]);
      assertEquals(executor.count("teardown/t"), 0, label);
    }
  });
});

Deno.test("job abort cleanup: a settled job with a guarded step stays undecided, so an always-gated job runs and a failed-gated one does not", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-undecided-wf",
      [
        jobOn("work", "j1", TriggerCondition.succeeded(), [
          modelStep("g", { guard: "${{ true }}" }),
        ]),
        jobOn("rollback", "work", TriggerCondition.failed()),
        jobOn("teardown", "work", TriggerCondition.always()),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("work")!.status, "pending");
    assertUndecided(run, "work", ["g"]);
    assertEquals(run.getJob("rollback")!.status, "skipped");
    assertEquals(executor.count("rollback/t"), 0);
    assertJobRanAsCleanup(run, executor, "teardown");
  });
});

Deno.test("job abort cleanup: cleanup jobs queued behind workflow concurrency all run", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-queued-wf",
      [
        jobOn("t1", "j1", TriggerCondition.always()),
        jobOn("t2", "j1", TriggerCondition.always()),
      ],
      1,
    );

    assertEquals(run.status, "cancelled");
    assertJobRanAsCleanup(run, executor, "t1");
    assertJobRanAsCleanup(run, executor, "t2");
  });
});

Deno.test("job abort cleanup: a teardown step can read the status of a step in a job the level settled", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-read-wf",
      [
        jobOn("work", "j1", TriggerCondition.succeeded(), [modelStep("b")]),
        jobOn("teardown", "work", TriggerCondition.always(), [
          modelStep("t", { guard: "${{ steps.b.status == 'succeeded' }}" }),
        ]),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "work", ["b"]);
    assertJobRanAsCleanup(run, executor, "teardown");
  });
});

Deno.test("job abort cleanup: a resume runs the job a level settled and does not run the teardown again", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor, runRepo, service, workflow } =
      await runJobsThroughAbort(
        tempDir,
        "job-teardown-resume-wf",
        [
          jobOn("next", "j1", TriggerCondition.succeeded()),
          jobOn("teardown", "j1", TriggerCondition.always()),
        ],
      );
    assertCancelledBeforeStart(run, "next", ["t"]);

    await interruptAndRecover(runRepo, workflow.id, run, "server_shutdown");
    const resumed = await drainResume(service, workflow.name, run.id);

    assert(resumed !== undefined, "the resume did not complete");
    assertEquals(resumed.status, "succeeded");
    assertEquals(resumed.getJob("next")!.status, "succeeded");
    assertEquals(executor.count("j1/a"), 1);
    assertEquals(executor.count("next/t"), 1);
    assertEquals(executor.count("teardown/t"), 1);
  });
});

Deno.test("job abort cleanup: a resume aborted before it starts with a job that failed earlier still enters cleanup mode", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "job-teardown-prior-failure-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({ name: "gate", task: StepTask.manualApproval("go?") }),
            modelStep("post", onStep("gate", TriggerCondition.succeeded())),
          ],
        }),
        Job.create({ name: "bad", steps: [modelStep("b")] }),
        jobOn("cleanup", "bad", TriggerCondition.always()),
      ],
    });
    const executor = new SignalHonoringExecutor();
    executor.failing.add("b");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const suspended = await suspendAndApprove(service, runRepo, workflow);
    assertEquals(suspended.getJob("bad")!.status, "failed");

    const run = await resumeUntilAborted(
      service,
      workflow,
      suspended.id,
      AbortSignal.abort(),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(run.getJob("cleanup")!.status, "succeeded");
    assertEquals(executor.count("cleanup/t"), 1);
    assertEquals(executor.count("main/post"), 0);
  });
});

Deno.test("job abort cleanup: a settled job does not replace the outcome of a same-named step that ran", async () => {
  await withTempDir(async (tempDir) => {
    const { run, executor } = await runJobsThroughAbort(
      tempDir,
      "job-teardown-same-name-wf",
      [
        jobOn("next", "j1", TriggerCondition.succeeded(), [modelStep("a")]),
        jobOn("teardown", "j1", TriggerCondition.always(), [
          modelStep("t", { guard: "${{ steps.a.status == 'failed' }}" }),
        ]),
      ],
    );

    assertEquals(run.status, "cancelled");
    assertCancelledBeforeStart(run, "next", ["a"]);
    assertJobRanAsCleanup(run, executor, "teardown");
  });
});

function recordingWriteSync(): FileSystemUnifiedDataRepository["writeSync"] {
  return { syncDirectory: () => Promise.resolve() };
}

function depsWriteSync(
  deps: { unifiedDataRepo: unknown },
): FileSystemUnifiedDataRepository["writeSync"] {
  const repo = deps.unifiedDataRepo;
  assert(repo instanceof FileSystemUnifiedDataRepository);
  return repo.writeSync;
}

Deno.test("WorkflowExecutionService: the passed writeSync reaches its own repository and its step executor's", async () => {
  await withTempDir(async (tempDir) => {
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const writeSync = recordingWriteSync();
      const service = new WorkflowExecutionService(
        new InMemoryWorkflowRepository(),
        new InMemoryWorkflowRunRepository(),
        tempDir,
        undefined,
        undefined,
        catalogStore,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        writeSync,
      );
      const internals = service as unknown as {
        dataRepo: FileSystemUnifiedDataRepository;
        executor: {
          resolveDeps(ctx: unknown): Promise<{ unifiedDataRepo: unknown }>;
        };
      };
      assertStrictEquals(internals.dataRepo.writeSync, writeSync);
      const deps = await internals.executor.resolveDeps({
        repoDir: tempDir,
        catalogStore,
      });
      assertStrictEquals(depsWriteSync(deps), writeSync);
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("DefaultStepExecutor.fromRepoDir: the passed writeSync reaches the repository it builds", async () => {
  await withTempDir(async (tempDir) => {
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const writeSync = recordingWriteSync();
      const executor = await DefaultStepExecutor.fromRepoDir(tempDir, {
        catalogStore,
        durableWriteSync: writeSync,
      });
      const { injectedDeps } = executor as unknown as {
        injectedDeps: { unifiedDataRepo: unknown };
      };
      assertStrictEquals(depsWriteSync(injectedDeps), writeSync);
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("WorkflowExecutionService: without a writeSync its repository syncs in full", async () => {
  await withTempDir((tempDir) => {
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        new InMemoryWorkflowRepository(),
        new InMemoryWorkflowRunRepository(),
        tempDir,
        undefined,
        undefined,
        catalogStore,
      );
      const { dataRepo } = service as unknown as {
        dataRepo: FileSystemUnifiedDataRepository;
      };
      assertEquals(dataRepo.writeSync, {});
    } finally {
      catalogStore.close();
    }
    return Promise.resolve();
  });
});

/** throws for the first save that shows `stepName` running, as the checkpointer does */
function failingStartCheckpointer(
  stepName: string,
  endLanded: boolean,
  cause: unknown = new Error("serve is unreachable"),
): RunCheckpointer & { readonly failed: () => boolean } {
  let failed = false;
  return {
    checkpoint: (run) => {
      const job = run.jobs.find((j) =>
        j.steps.some((s) => s.stepName === stepName && s.status === "running")
      );
      if (job === undefined || failed) return Promise.resolve();
      failed = true;
      return Promise.reject(
        new StepStartUnrecordedError(cause, {
          workflowId: run.workflowId,
          workflowName: run.workflowName,
          runId: run.id,
          stepName,
          jobName: job.jobName,
        }),
      );
    },
    committedLatest: () => endLanded,
    failed: () => failed,
  };
}

Deno.test("WorkflowExecutionService: a job's parallel steps are all running when the first of their starts is saved, so one checkpoint records them together", async () => {
  await withTempDir(async (tempDir) => {
    const steps = Array.from({ length: 32 }, (_, i) => modelStep(`s${i}`));
    const workflow = Workflow.create({
      name: "fanout-wf",
      jobs: [Job.create({ name: "main", steps })],
    });
    const { service } = await setupRetry(tempDir, workflow);
    const running: number[] = [];
    service.runCheckpointer = {
      checkpoint: (run) => {
        running.push(
          run.jobs.flatMap((job) => job.steps)
            .filter((step) => step.status === "running").length,
        );
        return Promise.resolve();
      },
      committedLatest: () => true,
    };
    await runUntilThrown(service.run(workflow.name));
    assertEquals(running.find((count) => count > 0), 32);
  });
});

async function runUntilThrown(
  stream: AsyncIterable<WorkflowExecutionEvent>,
): Promise<{ run: WorkflowRun | undefined; error: unknown }> {
  let run: WorkflowRun | undefined;
  try {
    for await (const event of stream) {
      if (event.kind === "completed" || event.kind === "cancelled") {
        run = event.run;
      }
    }
  } catch (error) {
    return { run, error };
  }
  return { run, error: undefined };
}

Deno.test("WorkflowExecutionService: a step whose start cannot be committed never runs, no later step starts, and the run fails with the coded error naming resume (swamp-club#4319)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "stop-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", {
              dependsOn: [{
                step: "a",
                condition: TriggerCondition.succeeded(),
              }],
            }),
            modelStep("c", {
              dependsOn: [{
                step: "b",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
        Job.create({
          name: "later",
          dependsOn: [{ job: "main", condition: TriggerCondition.completed() }],
          steps: [modelStep("d")],
        }),
      ],
    });
    const { service, executor } = await setupRetry(tempDir, workflow);
    const checkpointer = failingStartCheckpointer("b", true);
    service.runCheckpointer = checkpointer;

    const { run, error } = await runUntilThrown(service.run(workflow.name));

    assert(checkpointer.failed());
    assert(error instanceof StepStartUnrecordedError);
    assertEquals(error.code, COMMIT_UNREACHABLE_CODE);
    assertEquals(error.endLanded, true);
    assertStringIncludes(error.message, "swamp workflow resume stop-wf");
    assertEquals(executor.count("main/a"), 1);
    assertEquals(executor.count("main/b"), 0);
    assertEquals(executor.count("main/c"), 0);
    assertEquals(executor.count("later/d"), 0);
    assert(run !== undefined);
    assertEquals(run.status, "failed");
    const main = run.getJob("main")!;
    assertEquals(main.getStep("a")?.status, "succeeded");
    assertEquals(main.getStep("b")?.status, "pending");
    assertEquals(main.getStep("b")?.startedAt, undefined);
    assertEquals(main.getStep("c")?.status, "pending");
    assertEquals(run.getJob("later")?.getStep("d")?.status, "pending");
  });
});

Deno.test("WorkflowExecutionService: a stopped run whose failed record did not commit names recover, then resume (swamp-club#4319)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "stop-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", {
              dependsOn: [{
                step: "a",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
      ],
    });
    const { service } = await setupRetry(tempDir, workflow);
    service.runCheckpointer = failingStartCheckpointer("b", false);

    const { error } = await runUntilThrown(service.run(workflow.name));

    assert(error instanceof StepStartUnrecordedError);
    assertEquals(error.endLanded, false);
    assertStringIncludes(error.message, "swamp workflow recover stop-wf");
  });
});

Deno.test("WorkflowExecutionService: once a step start cannot be committed, a sibling job running alongside finishes its running step but starts no further step (swamp-club#4319)", async () => {
  // In a level of two or more jobs the merge drives each job eagerly, so b
  // reaches its method while its start commits; it waits for the start, which
  // fails, so b never runs and stays pending.
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "stop-parallel-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", {
              dependsOn: [{
                step: "a",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
        Job.create({
          name: "side",
          steps: [
            modelStep("s1"),
            modelStep("s2", {
              dependsOn: [{
                step: "s1",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
      ],
    });
    const checkpointer = failingStartCheckpointer("b", true);
    // s1 runs until b's start has failed, so s2 would start after it
    class HeldSideExecutor extends CountingStepExecutor {
      override async execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        if (ctx.jobName === "side" && ctx.stepName === "s1") {
          await waitFor(() => checkpointer.failed(), "b's failed start");
        }
        return await super.execute(step, ctx);
      }
    }
    const executor = new HeldSideExecutor();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    service.runCheckpointer = checkpointer;

    const { run, error } = await runUntilThrown(service.run(workflow.name));

    assert(error instanceof StepStartUnrecordedError);
    assertEquals(executor.count("side/s1"), 1);
    assertEquals(executor.count("side/s2"), 0);
    assertEquals(run?.getJob("side")?.getStep("s1")?.status, "succeeded");
    assertEquals(run?.getJob("side")?.getStep("s2")?.status, "pending");
    assertEquals(executor.count("main/b"), 0);
    assertEquals(run?.getJob("main")?.getStep("b")?.status, "pending");
  });
});

Deno.test("WorkflowExecutionService: once one parallel step's start cannot be committed, a sibling whose start save queued behind it never runs either (swamp-club#4574)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "parallel-stop-wf",
      jobs: [Job.create({
        name: "main",
        steps: [modelStep("a"), modelStep("b")],
      })],
    });
    // fails the first save that shows a step running, whichever step it is
    let failed = false;
    const checkpointer: RunCheckpointer = {
      checkpoint: (run) => {
        const step = run.jobs.flatMap((job) =>
          job.steps.filter((s) =>
            s.status === "running"
          ).map((s) => ({
            job: job.jobName,
            step: s.stepName,
          }))
        )[0];
        if (step === undefined || failed) return Promise.resolve();
        failed = true;
        return Promise.reject(
          new StepStartUnrecordedError(new Error("serve is unreachable"), {
            workflowId: run.workflowId,
            workflowName: run.workflowName,
            runId: run.id,
            stepName: step.step,
            jobName: step.job,
          }),
        );
      },
    };
    const { service, executor } = await setupRetry(tempDir, workflow);
    service.runCheckpointer = checkpointer;

    const { error } = await runUntilThrown(service.run(workflow.name));

    assert(error instanceof StepStartUnrecordedError);
    assertEquals(executor.count("main/a"), 0);
    assertEquals(executor.count("main/b"), 0);
  });
});

Deno.test("WorkflowExecutionService: a sibling whose step_started reaches the level after another step's stream threw is refused and never runs, and the level ends (swamp-club#4574)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "closed-queue-wf",
      // one at a time: b starts only once a's stream has thrown and the
      // level's queue has closed
      jobs: [Job.create({
        name: "main",
        concurrency: 1,
        steps: [modelStep("a"), modelStep("b")],
      })],
    });
    class ThrowingExecutor extends CountingStepExecutor {
      override async execute(
        step: Step,
        ctx: StepExecutionContext,
      ): Promise<unknown> {
        if (ctx.stepName === "a") {
          throw new WorkflowSuspendedError("main", "a", "not a failure");
        }
        return await super.execute(step, ctx);
      }
    }
    const executor = new ThrowingExecutor();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      runUntilThrown(service.run(workflow.name)).then(() => "ended"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("hung"), 5_000);
      }),
    ]);
    clearTimeout(timer);

    assertEquals(outcome, "ended");
    assertEquals(executor.count("main/b"), 0);
  });
});

Deno.test("WorkflowExecutionService: a nested run whose step start cannot be committed stops its parent too, even through an allowed failure, and no job of the parent ends succeeded with a step that never ran (swamp-club#4319)", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "stop-child",
      jobs: [Job.create({ name: "inner", steps: [modelStep("c1")] })],
    });
    const parent = Workflow.create({
      name: "stop-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "nested",
              task: StepTask.workflow("stop-child"),
              allowFailure: true,
            }),
            modelStep("deploy", {
              dependsOn: [{
                step: "nested",
                condition: TriggerCondition.completed(),
              }],
            }),
          ],
        }),
        Job.create({
          name: "later",
          dependsOn: [{ job: "main", condition: TriggerCondition.completed() }],
          steps: [modelStep("teardown")],
        }),
      ],
    });
    const { service, executor, workflowRepo } = await setupRetry(
      tempDir,
      parent,
    );
    await workflowRepo.save(child);
    service.runCheckpointer = failingStartCheckpointer("c1", true);

    const { run, error } = await runUntilThrown(service.run(parent.name));

    assert(error instanceof StepStartUnrecordedError, String(error));
    assertEquals(error.code, COMMIT_UNREACHABLE_CODE);
    assertEquals(error.start.runId, run?.id);
    assert(error.start.nestedRunId !== undefined);
    assertStringIncludes(error.message, "nested run");
    assertEquals(executor.count("inner/c1"), 0);
    assertEquals(executor.count("main/deploy"), 0);
    assertEquals(executor.count("later/teardown"), 0);
    assert(run !== undefined);
    assertEquals(run.status, "failed");
    for (const job of run.jobs) {
      if (job.steps.some((step) => step.status === "pending")) {
        assert(job.status !== "succeeded", `${job.jobName} is succeeded`);
      }
    }
  });
});

class HeldPeakExecutor extends CountingStepExecutor {
  readonly release = Promise.withResolvers<void>();
  inFlight = 0;
  peak = 0;
  readonly active = new Map<string, number>();
  readonly peakByStep = new Map<string, number>();

  override async execute(
    _step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    // Iterations are named <template>-<target>.
    const template = ctx.stepName.split("-")[0];
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    const n = (this.active.get(template) ?? 0) + 1;
    this.active.set(template, n);
    this.peakByStep.set(
      template,
      Math.max(this.peakByStep.get(template) ?? 0, n),
    );
    try {
      await this.release.promise;
      return { step: ctx.stepName };
    } finally {
      this.inFlight--;
      this.active.set(template, this.active.get(template)! - 1);
    }
  }
}

const THREE_TARGETS = { targets: ["x", "y", "z"] };

async function runWithFirstWave(
  tempDir: string,
  workflow: Workflow,
  firstWave: number,
): Promise<{ run: WorkflowRun; executor: HeldPeakExecutor }> {
  const executor = new HeldPeakExecutor();
  const { service } = await setupRetry(tempDir, workflow, undefined, executor);
  const pending = service.execute(workflow.name, { inputs: THREE_TARGETS });
  try {
    await waitFor(
      () => executor.inFlight >= firstWave,
      `${firstWave} steps running at once`,
    );
  } finally {
    executor.release.resolve();
  }
  return { run: await pending, executor };
}

function levelWorkflow(steps: Step[], jobConcurrency?: number): Workflow {
  return Workflow.create({
    name: `level-${crypto.randomUUID()}`,
    jobs: [Job.create({ name: "main", concurrency: jobConcurrency, steps })],
  });
}

Deno.test("run(): two forEach steps in one job each get their own concurrency limit", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { forEach: EACH_TARGET, concurrency: 1 }),
          modelStep("b", { forEach: EACH_TARGET, concurrency: 1 }),
        ]);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 2);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peak, 2);
        assertEquals(executor.peakByStep.get("a"), 1);
        assertEquals(executor.peakByStep.get("b"), 1);
      }),
  );
});

Deno.test("run(): a step's concurrency does not throttle a sibling step that sets none", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { forEach: EACH_TARGET, concurrency: 1 }),
          modelStep("b", { forEach: EACH_TARGET }),
        ]);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 4);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peakByStep.get("a"), 1);
        assertEquals(executor.peakByStep.get("b"), 3);
      }),
  );
});

Deno.test("run(): job concurrency caps the steps without their own limit beside one that has one", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { forEach: EACH_TARGET, concurrency: 1 }),
          modelStep("b", { forEach: EACH_TARGET }),
        ], 2);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 3);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peak, 3);
        assertEquals(executor.peakByStep.get("a"), 1);
        assertEquals(executor.peakByStep.get("b"), 2);
      }),
  );
});

Deno.test("run(): a lone forEach step's concurrency still overrides a lower job concurrency", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { forEach: EACH_TARGET, concurrency: 3 }),
        ], 2);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 3);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peak, 3);
      }),
  );
});

Deno.test("run(): SWAMP_MAX_CONCURRENT_STEPS caps the level total across steps with their own limits", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: "3" },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { forEach: EACH_TARGET, concurrency: 2 }),
          modelStep("b", { forEach: EACH_TARGET, concurrency: 2 }),
        ]);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 3);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peak, 3);
        assert(executor.peakByStep.get("a")! <= 2);
        assert(executor.peakByStep.get("b")! <= 2);
      }),
  );
});

Deno.test("run(): plain steps that set concurrency stay under the job concurrency", async () => {
  await withMockedEnv(
    { SWAMP_MAX_CONCURRENT_STEPS: undefined },
    () =>
      withTempDir(async (tempDir) => {
        const workflow = levelWorkflow([
          modelStep("a", { concurrency: 1 }),
          modelStep("b", { concurrency: 1 }),
          modelStep("c"),
        ], 1);

        const { run, executor } = await runWithFirstWave(tempDir, workflow, 1);

        assertEquals(run.status, "succeeded");
        assertEquals(executor.peak, 1);
      }),
  );
});

function refusedStart(): AppendUnrecordedError {
  return new AppendUnrecordedError(
    Object.assign(
      new Error("it records an approval decision serve does not hold"),
      {
        code: "forbidden",
      },
    ),
    true,
  );
}

Deno.test("WorkflowExecutionService: a step start the datastore refuses stops the run as an unreachable one does, but the run fails with the refusal's code and no outage advice (swamp-club#4368)", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "refused-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", {
              dependsOn: [{
                step: "a",
                condition: TriggerCondition.succeeded(),
              }],
            }),
          ],
        }),
      ],
    });
    const { service, executor } = await setupRetry(tempDir, workflow);
    service.runCheckpointer = failingStartCheckpointer(
      "b",
      true,
      refusedStart(),
    );

    const { run, error } = await runUntilThrown(service.run(workflow.name));

    assert(error instanceof StepStartUnrecordedError, String(error));
    assertEquals(error.endLanded, true);
    assertEquals(error.code, "forbidden");
    assertStringIncludes(error.message, "does not hold");
    assertEquals(error.message.includes("reachable"), false, error.message);
    assertEquals(executor.count("main/b"), 0);
    assertEquals(run?.status, "failed");
    assertEquals(run?.getJob("main")?.getStep("b")?.status, "pending");
  });
});

Deno.test("WorkflowExecutionService: a nested run's refused step start reaches the parent with the refusal's code (swamp-club#4368)", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "refused-child",
      jobs: [Job.create({ name: "inner", steps: [modelStep("c1")] })],
    });
    const parent = Workflow.create({
      name: "refused-parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "nested",
              task: StepTask.workflow("refused-child"),
            }),
          ],
        }),
      ],
    });
    const { service, executor, workflowRepo } = await setupRetry(
      tempDir,
      parent,
    );
    await workflowRepo.save(child);
    service.runCheckpointer = failingStartCheckpointer(
      "c1",
      true,
      refusedStart(),
    );

    const { run, error } = await runUntilThrown(service.run(parent.name));

    assert(error instanceof StepStartUnrecordedError, String(error));
    assertEquals(error.start.runId, run?.id);
    assert(error.start.nestedRunId !== undefined);
    assertEquals(error.code, "forbidden");
    assertEquals(error.message.includes("reachable"), false, error.message);
    assertEquals(executor.count("inner/c1"), 0);
  });
});

const FAN_OUT_NO_POOL = FAN_OUT_NEEDS_SERVE;

async function withPoolReader<T>(
  pool: PoolWorker[],
  body: () => Promise<T>,
): Promise<T> {
  const before = getWorkerPoolReader();
  setWorkerPoolReader({ readPool: () => Promise.resolve(pool) });
  try {
    return await body();
  } finally {
    setWorkerPoolReader(before);
  }
}

function withFanOutJob(
  workflow: Workflow,
  jobName: string,
  fanOut: unknown = "all",
  labels: Record<string, string> = { role: "web" },
): Workflow {
  const data = workflow.toData();
  return Workflow.fromData(
    {
      ...data,
      jobs: data.jobs.map((job) =>
        job.name !== jobName ? job : {
          ...job,
          fanOut,
          labels,
          steps: job.steps.map((step) => ({
            ...step,
            task: {
              type: "model_method",
              modelType: "test-model",
              modelName: step.name,
              methodName: "run",
            },
          })),
        }
      ),
    } as Parameters<typeof Workflow.fromData>[0],
  );
}

Deno.test("run: a local run of a workflow with a fan-out job, with no worker pool, is refused before any run exists or any step runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(createRetryWorkflow(), "deploy");
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);

    const error = await assertRejects(
      () => service.execute(workflow.name),
      UserError,
    );
    assertStringIncludes(error.message, FAN_OUT_NO_POOL);
    assertStringIncludes(error.message, "fan-out job 'deploy'");
    assertEquals(executor.calls.size, 0);
    assertEquals(runRepo.saves, 0);
  });
});

Deno.test("resume: a run whose workflow gained a fan-out job, resumed without a worker pool, is refused without saving or running anything", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const { workflowRepo, runRepo, executor, service } = await setupRetry(
      tempDir,
      workflow,
    );
    executor.failing.add("compile");
    const failed = await service.execute(workflow.name);
    executor.failing.clear();
    await workflowRepo.save(withFanOutJob(workflow, "deploy"));
    const saves = runRepo.saves;
    const calls = [...executor.calls.values()].reduce((a, b) => a + b, 0);

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id),
      UserError,
      FAN_OUT_NO_POOL,
    );

    assertEquals(runRepo.saves, saves);
    assertEquals(
      [...executor.calls.values()].reduce((a, b) => a + b, 0),
      calls,
    );
  });
});

Deno.test("run: with --last-evaluated and no worker pool, a fan-out job in the cached workflow is refused before any step runs", async () => {
  const workflow = createRetryWorkflow();
  const { error, executedSteps } = await runReservedTagWorkflow(workflow, {
    lastEvaluated: withFanOutJob(workflow, "deploy"),
  });

  assertEquals(executedSteps, []);
  assertStringIncludes((error as Error).message, FAN_OUT_NO_POOL);
  assertStringIncludes((error as Error).message, "fan-out job 'deploy'");
});

Deno.test("recover: a run whose workflow gained a fan-out job, recovered without a worker pool, is refused and left as it was", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = createRetryWorkflow();
    const executor = new CountingStepExecutor();
    const { workflowRepo, runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const run = await storeInterruptedAt(runRepo, workflow, "build", {
      stepName: "compile",
    });
    await workflowRepo.save(withFanOutJob(workflow, "deploy"));
    const saves = runRepo.saves;

    await assertRejects(
      async () => {
        for await (
          const _ of service.recover(workflow.name, {
            acknowledgeUnknown: true,
          })
        ) {
          // drain
        }
      },
      UserError,
      FAN_OUT_NO_POOL,
    );

    assertEquals(runRepo.saves, saves);
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.status, "interrupted");
    assertEquals(
      stored?.getJob("build")?.getStep("compile")?.status,
      "unknown",
    );
    assertEquals(executor.calls.size, 0);
  });
});

function poolWorker(name: string): PoolWorker {
  return {
    name,
    instanceUuid: `uuid-${name}`,
    labels: { role: "web" },
    platform: "linux",
    arch: "x86_64",
    status: "idle",
    connected: true,
  };
}

class LaneRecordingExecutor extends CountingStepExecutor {
  readonly lanes = new Map<string, unknown>();

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.lanes.set(`${ctx.jobName}/${ctx.stepName}`, {
      lane: ctx.lane,
      worker: (ctx.expressionContext?.self as Record<string, unknown>)?.worker,
    });
    return super.execute(step, ctx);
  }
}

Deno.test("run: a fan-out job plans against the worker pool and runs one lane per worker, each step pinned to its worker with self.worker bound", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(createRetryWorkflow(), "deploy");
    const executor = new LaneRecordingExecutor();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const run = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => service.execute(workflow.name),
    );

    assertEquals(run.status, "succeeded");
    const deploy = run.getJob("deploy")!;
    assertEquals(
      deploy.steps.map((step) => [step.stepName, step.status]),
      [["push[w-a]", "succeeded"], ["push[w-b]", "succeeded"]],
    );
    assertEquals(
      deploy.fanOutPlan?.lanes.map((lane) => lane.name),
      ["deploy[w-a]", "deploy[w-b]"],
    );
    assertEquals(executor.lanes.get("deploy/push[w-b]"), {
      lane: { worker: "w-b" },
      worker: {
        name: "w-b",
        labels: { role: "web" },
        platform: "linux",
        arch: "x86_64",
      },
    });
    assertEquals(executor.count("build/compile"), 1);
  });
});

Deno.test("run: a fan-out job's plan is saved before any of its lanes starts", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(createRetryWorkflow(), "deploy");
    const { service, runRepo } = await setupRetry(tempDir, workflow);
    await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => service.execute(workflow.name),
    );

    const first = runRepo.saved.find((data) =>
      data.jobs.some((job) => job.fanOutPlan !== undefined)
    );
    assert(first !== undefined);
    const deploy = first.jobs.find((job) => job.jobName === "deploy")!;
    assertEquals(
      deploy.steps.map((step) => [step.stepName, step.status]),
      [["push[w-a]", "pending"], ["push[w-b]", "pending"]],
    );
  });
});

Deno.test("run: a fan-out job whose plan is refused fails with the selector and live count, and none of its steps runs", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(createRetryWorkflow(), "deploy");
    const { service, executor } = await setupRetry(tempDir, workflow);
    const run = await withPoolReader(
      [],
      () => service.execute(workflow.name),
    );

    assertEquals(run.status, "failed");
    const push = run.getJob("deploy")!.getStep("push")!;
    assertEquals(push.status, "failed");
    assertEquals(
      push.error,
      "Fan-out job 'deploy' needs at least 1 worker matching labels role=web that is connected or waiting, and 0 are; nothing was sent.",
    );
    assertEquals(run.getJob("deploy")!.fanOutPlan, undefined);
    assertEquals(executor.count("deploy/push"), 0);
  });
});

Deno.test("resume: a fan-out job after an approval job suspends with no plan, and the approved resume plans and runs every lane once", async () => {
  await withTempDir(async (tempDir) => {
    const data = withFanOutJob(createRetryWorkflow(), "deploy").toData();
    const workflow = Workflow.fromData(
      {
        ...data,
        jobs: [
          {
            name: "gate",
            steps: [{
              name: "approve",
              task: { type: "manual_approval", prompt: "go?" },
            }],
          },
          ...data.jobs.map((job) => ({
            ...job,
            dependsOn: [
              ...(job.dependsOn ?? []),
              { job: "gate", condition: { type: "succeeded" } },
            ],
          })),
        ],
      } as Parameters<typeof Workflow.fromData>[0],
    );
    const { runRepo, executor, service } = await setupRetry(tempDir, workflow);

    await withPoolReader([poolWorker("w-a"), poolWorker("w-b")], async () => {
      const suspended = await service.execute(workflow.name);
      assertEquals(suspended.status, "suspended");
      assertEquals(suspended.getJob("deploy")?.fanOutPlan, undefined);
      const gate = suspended.getJob("gate")!.getStep("approve")!;
      gate.recordApprovalDecision({
        approved: true,
        decidedBy: "user:test",
        decidedAt: new Date().toISOString(),
      });
      gate.succeed();
      await runRepo.save(workflow.id, suspended);

      const resumed = await drainResume(service, workflow.name, suspended.id);
      assertEquals(resumed?.status, "succeeded");
      assertEquals(
        resumed?.getJob("deploy")?.fanOutPlan?.lanes.map((lane) => lane.worker),
        ["w-a", "w-b"],
      );
    });
    assertEquals(executor.count("deploy/push[w-a]"), 1);
    assertEquals(executor.count("deploy/push[w-b]"), 1);
  });
});

Deno.test("resume: a run whose record holds a fan-out plan is refused after fanOut is edited out of the workflow", async () => {
  await withTempDir(async (tempDir) => {
    const plain = createRetryWorkflow();
    const workflow = withFanOutJob(plain, "deploy");
    const { workflowRepo, runRepo, executor, service } = await setupRetry(
      tempDir,
      workflow,
    );
    executor.failing.add("deploy/push[w-a]");
    const failed = await withPoolReader(
      [poolWorker("w-a")],
      () => service.execute(workflow.name),
    );
    assertEquals(failed.status, "failed");
    await workflowRepo.save(plain);
    const saves = runRepo.saves;

    await assertRejects(
      () => drainResume(service, workflow.name, failed.id),
      UserError,
      'Job "deploy" ran as a fan-out job, and the workflow no longer sets fanOut on it.',
    );
    assertEquals(runRepo.saves, saves);
  });
});

async function failedFanOutRun(
  tempDir: string,
  failing: string,
  fanOut: unknown = "all",
  pool: PoolWorker[] = [poolWorker("w-a"), poolWorker("w-b")],
) {
  const workflow = withFanOutJob(createRetryWorkflow(), "build", fanOut);
  const executor = new LaneRecordingExecutor();
  const setup = await setupRetry(tempDir, workflow, undefined, executor);
  executor.failing.add(failing);
  const failed = await withPoolReader(
    pool,
    () => setup.service.execute(workflow.name),
  );
  assertEquals(failed.status, "failed");
  executor.failing.clear();
  return { ...setup, workflow, executor, failed };
}

Deno.test("resume: a retry of a fan-out job dispatches only the failed lane, keeps the passed lane and the stored plan", async () => {
  await withTempDir(async (tempDir) => {
    const { service, executor, workflow, failed } = await failedFanOutRun(
      tempDir,
      "build/compile[w-b]",
    );
    const plan = failed.getJob("build")!.toData().fanOutPlan;

    const resumed = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b"), poolWorker("w-c")],
      () => drainResume(service, workflow.name, failed.id),
    );

    assertEquals(resumed?.status, "succeeded");
    assertEquals(resumed!.getJob("build")!.toData().fanOutPlan, plan);
    assertEquals(executor.count("build/compile[w-a]"), 1);
    assertEquals(executor.count("build/test[w-a]"), 1);
    assertEquals(executor.count("build/compile[w-b]"), 2);
    assertEquals(executor.count("build/test[w-b]"), 1);
    assertEquals(executor.count("build/compile[w-c]"), 0);
    assertEquals(executor.count("deploy/push"), 1);
  });
});

Deno.test("resume: --from a lane step re-runs it and its lane dependents only in lanes that did not succeed", async () => {
  await withTempDir(async (tempDir) => {
    const { service, executor, workflow, failed } = await failedFanOutRun(
      tempDir,
      "build/test[w-b]",
    );

    const resumed = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () =>
        drainResume(service, workflow.name, failed.id, { fromStep: "compile" }),
    );

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.count("build/compile[w-a]"), 1);
    assertEquals(executor.count("build/test[w-a]"), 1);
    assertEquals(executor.count("build/compile[w-b]"), 2);
    assertEquals(executor.count("build/test[w-b]"), 2);
    assertEquals(executor.count("build/cleanup[w-b]"), 2);
  });
});

Deno.test("resume: a fan-out job whose labels changed since the run is refused without saving", async () => {
  await withTempDir(async (tempDir) => {
    const { service, workflowRepo, runRepo, workflow, failed } =
      await failedFanOutRun(tempDir, "build/compile[w-b]");
    await workflowRepo.save(
      withFanOutJob(workflow, "build", "all", { role: "api" }),
    );
    const saves = runRepo.saves;

    await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () =>
        assertRejects(
          () => drainResume(service, workflow.name, failed.id),
          UserError,
          'Fan-out job "build" selects different workers than when the run began',
        ),
    );
    assertEquals(runRepo.saves, saves);
  });
});

Deno.test("resume: a fan-out job whose plan an older swamp dropped is refused, never re-planned", async () => {
  await withTempDir(async (tempDir) => {
    const { service, runRepo, workflow, failed } = await failedFanOutRun(
      tempDir,
      "build/compile[w-b]",
    );
    const data = failed.toData();
    for (const job of data.jobs) delete job.fanOutPlan;
    await runRepo.save(workflow.id, WorkflowRun.fromData(data));
    const saves = runRepo.saves;

    await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () =>
        assertRejects(
          () => drainResume(service, workflow.name, failed.id),
          UserError,
          'Job "build" has fanOut but its run holds no fan-out plan',
        ),
    );
    assertEquals(runRepo.saves, saves);
  });
});

Deno.test("resume: a retry of a fan-out job whose plan was refused is refused, never planned after the fact", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(createRetryWorkflow(), "build");
    const { service, executor, runRepo } = await setupRetry(tempDir, workflow);
    const failed = await withPoolReader(
      [],
      () => service.execute(workflow.name),
    );
    assertEquals(failed.status, "failed");
    const saves = runRepo.saves;

    await withPoolReader(
      [poolWorker("w-a")],
      () =>
        assertRejects(
          () => drainResume(service, workflow.name, failed.id),
          UserError,
          "the plan was refused when the run reached the job",
        ),
    );
    assertEquals(runRepo.saves, saves);
    assertEquals(executor.count("build/compile[w-a]"), 0);
  });
});

Deno.test("resume: a retry of a fan-out job that failed on a member offline at plan time is refused", async () => {
  await withTempDir(async (tempDir) => {
    const { service, workflow, failed } = await failedFanOutRun(
      tempDir,
      "nothing",
      { offline: "fail" },
      [poolWorker("w-a"), {
        ...poolWorker("w-b"),
        status: "disconnected",
        connected: false,
      }],
    );

    await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () =>
        assertRejects(
          () => drainResume(service, workflow.name, failed.id),
          UserError,
          'Fan-out job "build" failed because worker "w-b" was not connected when the job was planned',
        ),
    );
  });
});

Deno.test("resume: a resumed lane whose worker left the pool binds self.worker from the plan-time snapshot", async () => {
  await withTempDir(async (tempDir) => {
    const { service, executor, workflow, failed } = await failedFanOutRun(
      tempDir,
      "build/compile[w-b]",
    );
    executor.lanes.clear();

    const resumed = await withPoolReader(
      [poolWorker("w-a")],
      () => drainResume(service, workflow.name, failed.id),
    );

    assertEquals(resumed?.status, "succeeded");
    assertEquals(executor.lanes.get("build/compile[w-b]"), {
      lane: { worker: "w-b" },
      worker: {
        name: "w-b",
        labels: { role: "web" },
        platform: "linux",
        arch: "x86_64",
      },
    });
  });
});

Deno.test("resume: under offline fail, a resumed lane whose worker is not connected fails without sending anything", async () => {
  await withTempDir(async (tempDir) => {
    const { service, executor, workflow, failed } = await failedFanOutRun(
      tempDir,
      "build/compile[w-b]",
      { offline: "fail" },
    );

    const resumed = await withPoolReader(
      [poolWorker("w-a"), {
        ...poolWorker("w-b"),
        status: "disconnected",
        connected: false,
      }],
      () => drainResume(service, workflow.name, failed.id),
    );

    assertEquals(resumed?.status, "failed");
    assertEquals(executor.count("build/compile[w-b]"), 1);
    assertStringIncludes(
      resumed!.getJob("build")!.getStep("compile[w-b]")!.error ?? "",
      "Worker 'w-b' of fan-out job 'build' is not connected, and the job's offline policy is fail",
    );
  });
});

Deno.test("run: a child workflow holding a fan-out job, run without a worker pool, is refused before any of its steps and fails the parent's step", async () => {
  await withTempDir(async (tempDir) => {
    const child = withFanOutJob(
      Workflow.create({
        name: "fan-child",
        jobs: [Job.create({ name: "patch", steps: [modelStep("apply")] })],
      }),
      "patch",
    );
    const parent = Workflow.create({
      name: "fan-parent",
      jobs: [Job.create({
        name: "main",
        steps: [Step.create({
          name: "call",
          task: StepTask.workflow("fan-child"),
        })],
      })],
    });
    const { service, executor, workflowRepo } = await setupRetry(
      tempDir,
      parent,
    );
    await workflowRepo.save(child);

    const run = await service.execute(parent.name);

    assertEquals(run.status, "failed");
    assertStringIncludes(
      run.getJob("main")!.getStep("call")!.error ?? "",
      FAN_OUT_NO_POOL,
    );
    assertEquals(executor.calls.size, 0);
  });
});

Deno.test("run: with --last-evaluated, a fan-out job runs its lanes and self.worker resolves per lane in a guard the evaluation left for run time", async () => {
  await withTempDir(async (tempDir) => {
    const data = withFanOutJob(createRetryWorkflow(), "deploy").toData();
    const workflow = Workflow.fromData(
      {
        ...data,
        jobs: data.jobs.map((job) =>
          job.name !== "deploy" ? job : {
            ...job,
            steps: job.steps.map((step) => ({
              ...step,
              guard: '${{ self.worker.name == "w-a" }}',
            })),
          }
        ),
      } as Parameters<typeof Workflow.fromData>[0],
    );
    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(workflow);
    await new YamlEvaluatedWorkflowRepository(tempDir).save(
      workflow,
      undefined,
      new Set(extractExpressions(workflow.toData()).map((e) => e.raw)),
      undefined,
      [],
      { inputs: {} },
    );
    const executor = new CountingStepExecutor();
    const service = new WorkflowExecutionService(
      workflowRepo,
      new InMemoryWorkflowRunRepository(),
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const run = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => service.execute(workflow.name, { lastEvaluated: true }),
    );

    assertEquals(run.status, "succeeded");
    assertEquals(
      run.getJob("deploy")!.steps.map((step) => [step.stepName, step.status]),
      [["push[w-a]", "skipped"], ["push[w-b]", "succeeded"]],
    );
    assertEquals(executor.count("deploy/push[w-a]"), 0);
    assertEquals(executor.count("deploy/push[w-b]"), 1);
  });
});

Deno.test("execute: a run whose record is damaged while a step runs still finishes, and its record is repaired", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new YamlWorkflowRunRepository(tempDir, new EventBus());
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const runsDir = join(tempDir, ".swamp", "workflow-runs", workflow.id);
    let damaged = 0;
    const executor: StepExecutor = {
      execute: async () => {
        for await (const entry of Deno.readDir(runsDir)) {
          if (!entry.name.endsWith(".yaml")) continue;
          await Deno.writeTextFile(
            join(runsDir, entry.name),
            "initiatedBy: 'user:shelson_xer",
          );
          damaged++;
        }
        return {};
      },
    };
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);

    assertEquals(damaged, 1);
    assertEquals(run.status, "succeeded");
    const stored = await runRepo.findById(workflow.id, run.id);
    assertEquals(stored?.status, "succeeded");
  });
});

async function runWithAssignedId(
  assigned: string,
  setup?: (
    runRepo: InMemoryWorkflowRunRepository,
    workflow: Workflow,
  ) => Promise<void>,
  runRepoOverride?: InMemoryWorkflowRunRepository,
  options: { runIdRequired?: boolean; onStep?: () => void } = {},
): Promise<{ run: WorkflowRun; runRepo: InMemoryWorkflowRunRepository }> {
  let result:
    | { run: WorkflowRun; runRepo: InMemoryWorkflowRunRepository }
    | undefined;
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = runRepoOverride ?? new InMemoryWorkflowRunRepository();
    const executor: StepExecutor = {
      execute: () => {
        options.onStep?.();
        return Promise.resolve({ executed: true });
      },
    };
    const workflow = Workflow.create({
      name: `assigned-id-${crypto.randomUUID()}`,
      jobs: [
        Job.create({
          name: "j",
          steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    await setup?.(runRepo, workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    let completed: WorkflowRun | undefined;
    for await (
      const event of service.run(workflow.name, {
        runId: assigned,
        runIdRequired: options.runIdRequired,
      })
    ) {
      if (event.kind === "completed") completed = event.run;
    }
    assertExists(completed);
    result = { run: completed, runRepo };
  });
  return result!;
}

Deno.test("WorkflowExecutionService.run: starts the run under the id the caller assigned", async () => {
  const assigned = crypto.randomUUID();
  const { run } = await runWithAssignedId(assigned);
  assertEquals(run.id as string, assigned);
  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowExecutionService.run: an assigned id another run already has gets a fresh one", async () => {
  const assigned = crypto.randomUUID();
  let earlier: WorkflowRun | undefined;
  let workflowId: WorkflowId | undefined;
  const { run, runRepo } = await runWithAssignedId(
    assigned,
    async (repo, workflow) => {
      workflowId = workflow.id;
      earlier = WorkflowRun.create(
        workflow,
        {},
        undefined,
        undefined,
        undefined,
        assigned,
      );
      await repo.save(workflow.id, earlier);
    },
  );
  assertNotEquals(run.id as string, assigned);
  const kept = await runRepo.findById(workflowId!, earlier!.id);
  assertEquals(kept?.status, "pending");
});

Deno.test("WorkflowExecutionService.run: an assigned id that is not a UUID is not used", async () => {
  const { run } = await runWithAssignedId("../../etc/passwd");
  assertNotEquals(run.id as string, "../../etc/passwd");
  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowExecutionService.run: a store error checking an assigned id starts the run under a fresh one", async () => {
  const assigned = crypto.randomUUID();
  class FailingLookupRepository extends InMemoryWorkflowRunRepository {
    override findById(
      workflowId: WorkflowId,
      runId: WorkflowRunId,
    ): Promise<WorkflowRun | null> {
      if (runId === assigned) {
        return Promise.reject(new Error("datastore unavailable"));
      }
      return super.findById(workflowId, runId);
    }
  }
  const { run } = await runWithAssignedId(
    assigned,
    undefined,
    new FailingLookupRepository(),
  );
  assertNotEquals(run.id as string, assigned);
  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowExecutionService.run: a required id that is already recorded is refused, and nothing is started or saved", async () => {
  const assigned = crypto.randomUUID();
  const runRepo = new InMemoryWorkflowRunRepository();
  let steps = 0;
  const error = await assertRejects(
    () =>
      runWithAssignedId(
        assigned,
        (repo, workflow) =>
          repo.save(
            workflow.id,
            WorkflowRun.create(
              workflow,
              {},
              undefined,
              undefined,
              undefined,
              assigned,
            ),
          ),
        runRepo,
        { runIdRequired: true, onStep: () => steps++ },
      ),
    AssignedRunIdError,
  );
  assertEquals(error.code, "workflow_run_id_unavailable");
  assertEquals(steps, 0);
  assertEquals(
    (await runRepo.findAllGlobal()).map(({ run }) => [run.id, run.status]),
    [[assigned, "pending"]],
  );
});

Deno.test("WorkflowExecutionService.run: a required id whose record cannot be read is refused, and nothing is started or saved", async () => {
  const assigned = crypto.randomUUID();
  const unreadable = new Error("datastore unavailable");
  class FailingLookupRepository extends InMemoryWorkflowRunRepository {
    override findById(): Promise<WorkflowRun | null> {
      return Promise.reject(unreadable);
    }
  }
  const runRepo = new FailingLookupRepository();
  let steps = 0;
  const error = await assertRejects(
    () =>
      runWithAssignedId(assigned, undefined, runRepo, {
        runIdRequired: true,
        onStep: () => steps++,
      }),
    AssignedRunIdError,
  );
  assertEquals(error.code, "workflow_run_id_unavailable");
  assertEquals(error.cause, unreadable);
  assertEquals(steps, 0);
  assertEquals(await runRepo.findAllGlobal(), []);
});

function reportLockHook(
  options: { acquireError?: Error; flushError?: Error },
): {
  hook: StepLockHook;
  taken: { modelType: string; modelId: string }[];
  flushed: (readonly WrittenVersion[] | undefined)[];
} {
  const taken: { modelType: string; modelId: string }[] = [];
  const flushed: (readonly WrittenVersion[] | undefined)[] = [];
  return {
    hook: (modelType, modelId) => {
      taken.push({ modelType, modelId });
      if (options.acquireError) return Promise.reject(options.acquireError);
      return Promise.resolve({
        flush: (versions?: readonly WrittenVersion[]) => {
          flushed.push(versions);
          return options.flushError
            ? Promise.reject(options.flushError)
            : Promise.resolve();
        },
      });
    },
    taken,
    flushed,
  };
}

function reportLockService(
  tempDir: string,
  hook: StepLockHook,
): {
  service: WorkflowExecutionService;
  workflow: Workflow;
  ready: Promise<void>;
} {
  const workflowRepo = new InMemoryWorkflowRepository();
  const workflow = createSimpleWorkflow();
  const service = new WorkflowExecutionService(
    workflowRepo,
    new InMemoryWorkflowRunRepository(),
    tempDir,
    new MockStepExecutor(),
    undefined,
    new CatalogStore(join(tempDir, "_catalog.db")),
  );
  service.reportLock = hook;
  return { service, workflow, ready: workflowRepo.save(workflow) };
}

Deno.test("WorkflowExecutionService: workflow-scope reports are saved under the workflow partition's lock, whose flush is told the report versions (swamp-club#4567)", async () => {
  await withTempDir(async (tempDir) => {
    const lock = reportLockHook({});
    const { service, workflow, ready } = reportLockService(tempDir, lock.hook);
    await ready;

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(lock.taken, [{ modelType: "workflow", modelId: workflow.id }]);
    assertEquals(lock.flushed.length, 1);
    const written = lock.flushed[0] ?? [];
    assertEquals(
      written.map((version) => version.dataName).sort(),
      ["report-swamp-workflow-summary", "report-swamp-workflow-summary-json"],
    );
    for (const version of written) {
      assertEquals(version.modelType, "workflow");
      assertEquals(version.modelId, workflow.id);
    }
    assertEquals(
      run.workflowDataArtifacts.map((ref) => `${ref.name}@${ref.version}`)
        .sort(),
      written.map((version) => `${version.dataName}@${version.version}`)
        .sort(),
    );
  });
});

Deno.test("WorkflowExecutionService: a workflow lock that cannot be taken skips the reports and keeps the run's result (swamp-club#4567)", async () => {
  await withTempDir(async (tempDir) => {
    const lock = reportLockHook({ acquireError: new Error("lock timed out") });
    const { service, workflow, ready } = reportLockService(tempDir, lock.hook);
    await ready;

    const kinds: string[] = [];
    const failedNames: string[] = [];
    let finalRun: WorkflowRun | undefined;
    for await (const event of service.run(workflow.name)) {
      kinds.push(event.kind);
      if (event.kind === "report_failed") failedNames.push(event.reportName);
      if (event.kind === "completed") finalRun = event.run;
    }

    assertEquals(finalRun?.status, "succeeded");
    assertEquals(kinds.includes("report_completed"), false);
    assertEquals(kinds.includes("report_failed"), true);
    assertEquals(failedNames, ["@swamp/workflow-summary"]);
    assertEquals(finalRun?.workflowDataArtifacts, []);
    assertEquals(lock.flushed, []);
  });
});

Deno.test("WorkflowExecutionService: reports whose flush fails are failed reports, and the run keeps its result and names none of them (swamp-club#4567)", async () => {
  await withTempDir(async (tempDir) => {
    const lock = reportLockHook({
      flushError: new UserError("the lease on the workflow lapsed"),
    });
    const { service, workflow, ready } = reportLockService(tempDir, lock.hook);
    await ready;

    const failed: string[] = [];
    let completed = 0;
    let finalRun: WorkflowRun | undefined;
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "report_failed") failed.push(event.error);
      if (event.kind === "report_completed") completed++;
      if (event.kind === "completed") finalRun = event.run;
    }

    assertEquals(finalRun?.status, "succeeded");
    assertEquals(finalRun?.workflowDataArtifacts, []);
    assertEquals(completed, 0);
    assertEquals(failed, [
      "the reports could not be saved: the lease on the workflow lapsed",
    ]);
    assertEquals(lock.flushed.length, 1);
  });
});

Deno.test("WorkflowExecutionService: --skip-reports takes no workflow lock when no workflow-scope report is left to run (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    const lock = reportLockHook({});
    const { service, workflow, ready } = reportLockService(tempDir, lock.hook);
    await ready;

    let finalRun: WorkflowRun | undefined;
    for await (
      const event of service.run(workflow.name, {
        reportFilterOptions: { skipAllReports: true },
      })
    ) {
      if (event.kind === "completed") finalRun = event.run;
    }

    assertEquals(finalRun?.status, "succeeded");
    assertEquals(lock.taken, []);
    assertEquals(finalRun?.workflowDataArtifacts, []);
  });
});

Deno.test("WorkflowExecutionService: --skip-reports still takes the workflow lock for a required report, which saves an error artifact when unresolved (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    const lock = reportLockHook({});
    const workflowRepo = new InMemoryWorkflowRepository();
    const missing = `@test4578/missing-${crypto.randomUUID()}`;
    const workflow = Workflow.create({
      name: "required-missing",
      reports: { require: [missing] },
      jobs: [...createSimpleWorkflow().jobs],
    });
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      new InMemoryWorkflowRunRepository(),
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    service.reportLock = lock.hook;

    for await (
      const _event of service.run(workflow.name, {
        reportFilterOptions: { skipAllReports: true },
      })
    ) {
      // drained
    }

    assertEquals(lock.taken, [{ modelType: "workflow", modelId: workflow.id }]);
  });
});

Deno.test("WorkflowExecutionService: a cancel while waiting for the workflow lock ends the wait and fails each report (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    const controller = new AbortController();
    let waited: AbortSignal | undefined;
    const hook: StepLockHook = (_type, _id, _step, signal) => {
      waited = signal;
      // the run is cancelled while this lock is held elsewhere
      controller.abort(new Error("cancelled"));
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    };
    const { service, workflow, ready } = reportLockService(tempDir, hook);
    await ready;

    const failed: { name: string; error: string }[] = [];
    for await (
      const event of service.run(workflow.name, { signal: controller.signal })
    ) {
      if (event.kind === "report_failed") {
        failed.push({ name: event.reportName, error: event.error });
      }
    }

    assertEquals(waited, controller.signal);
    assertEquals(failed, [{
      name: "@swamp/workflow-summary",
      error: "the run was cancelled while waiting for the workflow's lock",
    }]);
  });
});

Deno.test("WorkflowExecutionService: a refused report save acknowledges the refusal of the workflow's partition once the reports are withdrawn (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    let acknowledged = 0;
    const hook: StepLockHook = () =>
      Promise.resolve({
        flush: () =>
          Promise.reject(new UserError("the lease on the workflow lapsed")),
        acknowledgeRefusals: () => {
          acknowledged++;
        },
      });
    const { service, workflow, ready } = reportLockService(tempDir, hook);
    await ready;

    let finalRun: WorkflowRun | undefined;
    for await (const event of service.run(workflow.name)) {
      if (event.kind === "completed") finalRun = event.run;
    }

    assertEquals(finalRun?.status, "succeeded");
    assertEquals(finalRun?.workflowDataArtifacts, []);
    assertEquals(acknowledged, 1);
  });
});

Deno.test("WorkflowExecutionService: an unexpected report save error is thrown, and the run tracker and saved record keep the run's result (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const tracker = new RecordingRunTracker();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const service = serviceWithTracker(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      new CatalogStore(join(tempDir, "_catalog.db")),
      tracker,
    );
    let acknowledged = 0;
    service.reportLock = () =>
      Promise.resolve({
        flush: () => Promise.reject(new TypeError("a bug in the flush")),
        acknowledgeRefusals: () => {
          acknowledged++;
        },
      });

    let finalRun: WorkflowRun | undefined;
    await assertRejects(async () => {
      for await (const event of service.run(workflow.name)) {
        if (event.kind === "completed") finalRun = event.run;
      }
    }, TypeError);

    assertEquals(finalRun?.status, "succeeded");
    const saved = await runRepo.findById(workflow.id, finalRun!.id);
    assertEquals(saved?.status, "succeeded");
    assertEquals(tracker.completions.at(-1)?.status, "completed");
    assertEquals(acknowledged, 0);
  });
});

Deno.test("WorkflowExecutionService: workflow-scope reports run holding the workflow lock's ids, so a swamp a report starts skips it (swamp-club#4578)", async () => {
  await withTempDir(async (tempDir) => {
    const reportName = `@test4578/holder-${crypto.randomUUID()}`;
    let held: readonly string[] | undefined;
    reportRegistry.register(reportName, {
      description: "records the lock ids a child would skip",
      scope: "workflow",
      execute: () => {
        held = processLockHolderMarker.remoteHandOff().holder()?.lockIds;
        return Promise.resolve({ markdown: "# held", json: {} });
      },
    });
    try {
      const workflowRepo = new InMemoryWorkflowRepository();
      const workflow = Workflow.create({
        name: "holds-the-lock",
        reports: { require: [reportName] },
        jobs: [...createSimpleWorkflow().jobs],
      });
      await workflowRepo.save(workflow);
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new MockStepExecutor(),
        undefined,
        new CatalogStore(join(tempDir, "_catalog.db")),
      );
      const nonce = crypto.randomUUID();
      service.reportLock = () =>
        Promise.resolve({
          flush: () => Promise.resolve(),
          heldLockIds: [nonce],
        });

      await service.execute(workflow.name);

      assertEquals(held?.includes(nonce), true);
    } finally {
      reportRegistry.invalidateType(reportName);
    }
  });
});

Deno.test("WorkflowExecutionService: a top-level run saves its final record naming its reports before the report lock flushes, so the reports' commit carries it (swamp-club#4574)", async () => {
  await withTempDir(async (tempDir) => {
    const saves: { status: string; reports: string[] }[] = [];
    class SnapshotRunRepository extends InMemoryWorkflowRunRepository {
      override save(workflowId: WorkflowId, run: WorkflowRun): Promise<void> {
        saves.push({
          status: run.status,
          reports: run.workflowDataArtifacts.map((ref) => ref.name).sort(),
        });
        return super.save(workflowId, run);
      }
    }
    let atFlush: { status: string; reports: string[] } | undefined;
    const hook: StepLockHook = () =>
      Promise.resolve({
        flush: () => {
          atFlush = saves.at(-1);
          return Promise.resolve();
        },
      });
    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = createSimpleWorkflow();
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      new SnapshotRunRepository(),
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    service.reportLock = hook;

    const run = await service.execute(workflow.name);

    assertEquals(run.status, "succeeded");
    assertEquals(atFlush, {
      status: "succeeded",
      reports: [
        "report-swamp-workflow-summary",
        "report-swamp-workflow-summary-json",
      ],
    });
    assertEquals(run.workflowDataArtifacts.length, 2);
  });
});

function emptyForEachWorkflow(name: string, extra: Step[] = []): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "fan",
            task: StepTask.model("test-model", "run"),
            forEach: { item: "x", in: "${{ inputs.items }}" },
          }),
          Step.create({
            name: "after-success",
            task: StepTask.model("test-model", "run"),
            dependsOn: [{
              step: "fan",
              condition: TriggerCondition.succeeded(),
            }],
          }),
          Step.create({
            name: "on-empty",
            task: StepTask.model("test-model", "run"),
            dependsOn: [{ step: "fan", condition: TriggerCondition.skipped() }],
          }),
          ...extra,
        ],
      }),
    ],
  });
}

function emptyCollectionSkips(
  events: WorkflowExecutionEvent[],
): Extract<WorkflowExecutionEvent, { kind: "step_skipped" }>[] {
  return events.filter((e) =>
    e.kind === "step_skipped" && e.reason === "empty_collection"
  ) as Extract<WorkflowExecutionEvent, { kind: "step_skipped" }>[];
}

Deno.test("execute: an empty forEach is kept as a skipped step and announced with its collection", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = emptyForEachWorkflow("empty-foreach");
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const events: WorkflowExecutionEvent[] = [];
    let completed: WorkflowRun | undefined;
    for await (
      const event of service.run(workflow.name, { inputs: { items: [] } })
    ) {
      events.push(event);
      if (event.kind === "completed") completed = event.run;
    }

    assertEquals(emptyCollectionSkips(events), [{
      kind: "step_skipped",
      jobId: "main",
      stepId: "fan",
      reason: "empty_collection",
      collectionExpression: "inputs.items",
    }]);
    assertEquals(completed?.status, "succeeded");
    const main = completed!.getJob("main")!;
    assertEquals(main.status, "succeeded");
    assertEquals(main.getStep("fan")!.status, "skipped");
    assertEquals(main.getStep("fan")!.skipReason, undefined);
    assertEquals(main.getStep("after-success")!.skipReason, {
      kind: "dependency",
    });
    assertEquals(executor.executedSteps, ["main/on-empty"]);
  });
});

// "after" depends only on the empty "fan", which depends on "upstream"
function behindEmptyForEachWorkflow(
  name: string,
  upstream: Step,
  condition: TriggerCondition,
): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          upstream,
          Step.create({
            name: "fan",
            task: StepTask.model("test-model", "run"),
            forEach: { item: "x", in: "${{ inputs.items }}" },
            dependsOn: [{
              step: upstream.name,
              condition: TriggerCondition.succeeded(),
            }],
          }),
          Step.create({
            name: "after",
            task: StepTask.model("test-model", "run"),
            dependsOn: [{ step: "fan", condition }],
          }),
        ],
      }),
    ],
  });
}

class HeldUpstreamExecutor implements StepExecutor {
  readonly gate = Promise.withResolvers<void>();
  slowStarted = false;
  slowFinished = false;
  afterSawSlowFinished: boolean | undefined;

  async execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    if (ctx.stepName === "slow") {
      this.slowStarted = true;
      await this.gate.promise;
      this.slowFinished = true;
    }
    if (ctx.stepName === "after") {
      this.afterSawSlowFinished = this.slowFinished;
    }
    return { executed: true, step: step.name };
  }
}

for (
  const [label, condition] of [
    ["always", TriggerCondition.always()],
    ["skipped", TriggerCondition.skipped()],
  ] as const
) {
  Deno.test(`execute: a dependent of an empty forEach waits for the forEach's own dependency (${label})`, async () => {
    await withTempDir(async (tempDir) => {
      const workflowRepo = new InMemoryWorkflowRepository();
      const runRepo = new InMemoryWorkflowRunRepository();
      const executor = new HeldUpstreamExecutor();
      const workflow = behindEmptyForEachWorkflow(
        `behind-empty-foreach-${label}`,
        Step.create({
          name: "slow",
          task: StepTask.model("test-model", "run"),
        }),
        condition,
      );
      await workflowRepo.save(workflow);
      const service = new WorkflowExecutionService(
        workflowRepo,
        runRepo,
        tempDir,
        executor,
        undefined,
        new CatalogStore(join(tempDir, "_catalog.db")),
      );

      const events: WorkflowExecutionEvent[] = [];
      const running = (async () => {
        let completed: WorkflowRun | undefined;
        for await (
          const event of service.run(workflow.name, { inputs: { items: [] } })
        ) {
          events.push(event);
          if (event.kind === "completed") completed = event.run;
        }
        return completed;
      })();
      await waitFor(() => executor.slowStarted, "slow started");
      executor.gate.resolve();
      const completed = await running;

      assertEquals(executor.afterSawSlowFinished, true);
      assertEquals(emptyCollectionSkips(events).map((e) => e.stepId), ["fan"]);
      assertEquals(completed?.status, "succeeded");
      const main = completed!.getJob("main")!;
      assertEquals(main.getStep("fan")!.status, "skipped");
      assertEquals(main.getStep("after")!.status, "succeeded");
    });
  });
}

Deno.test("resume: a dependent of an empty forEach behind an approval gate waits for the approval", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = behindEmptyForEachWorkflow(
      "behind-empty-foreach-gate",
      Step.create({
        name: "gate",
        task: StepTask.manualApproval("Continue?"),
      }),
      TriggerCondition.always(),
    );
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const suspended = await suspendedEventOf(
      service.run(workflow.name, { inputs: { items: [] } }),
    );
    assertEquals(suspended?.stepId, "gate");
    assertEquals(executor.executedSteps, []);
    const paused = await runRepo.findById(workflow.id, suspended!.run.id);
    assertEquals(paused!.getJob("main")!.getStep("after")!.status, "pending");

    paused!.getJob("main")!.getStep("gate")!.succeed();
    await runRepo.save(workflow.id, paused!);
    let completed: WorkflowRun | undefined;
    for await (
      const event of service.resume(workflow.name, suspended!.run.id)
    ) {
      if (event.kind === "completed") completed = event.run;
    }

    assertEquals(executor.executedSteps, ["main/after"]);
    assertEquals(completed?.status, "succeeded");
    assertEquals(completed!.getJob("main")!.getStep("fan")!.status, "skipped");
  });
});

Deno.test("execute: a non-empty forEach emits no empty-collection skip", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = emptyForEachWorkflow("non-empty-foreach");
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const events: WorkflowExecutionEvent[] = [];
    for await (
      const event of service.run(workflow.name, { inputs: { items: ["a"] } })
    ) {
      events.push(event);
    }

    assertEquals(emptyCollectionSkips(events), []);
    assertEquals(executor.executedSteps.sort(), [
      "main/after-success",
      "main/fan-a",
    ]);
  });
});

Deno.test("resume: an empty forEach already skipped is not announced again and strands nothing", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = emptyForEachWorkflow("empty-foreach-resume", [
      Step.create({ name: "boom", task: StepTask.model("test-model", "run") }),
    ]);
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );
    executor.shouldFail.add("boom");
    const failed = await service.execute(workflow.name, {
      inputs: { items: [] },
    });
    assertEquals(failed.status, "failed");
    assertEquals(failed.getJob("main")!.getStep("fan")!.status, "skipped");

    executor.shouldFail.clear();
    const events: WorkflowExecutionEvent[] = [];
    let completed: WorkflowRun | undefined;
    for await (const event of service.resume(workflow.name, failed.id)) {
      events.push(event);
      if (event.kind === "completed") completed = event.run;
    }

    assertEquals(emptyCollectionSkips(events), []);
    assertEquals(completed?.status, "succeeded");
    assertEquals(completed!.getJob("main")!.getStep("fan")!.status, "skipped");
  });
});

Deno.test("execute: an empty forEach reading a vault announces the authored expression, never the secret", async () => {
  await withTempDir(async (tempDir) => {
    await withProbeVault(tempDir);
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const authored =
      `vault.get('${PROBE_VAULT}', 'probe') == null ? ['p'] : []`;
    const workflow = Workflow.create({
      name: "empty-foreach-vault",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "fan",
              task: StepTask.model("test-model", "run"),
              forEach: { item: "x", in: `\${{ ${authored} }}` },
            }),
          ],
        }),
      ],
    });
    await workflowRepo.save(workflow);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      new MockStepExecutor(),
      undefined,
      new CatalogStore(join(tempDir, "_catalog.db")),
    );

    const events: WorkflowExecutionEvent[] = [];
    for await (const event of service.run(workflow.name, {})) {
      events.push(event);
    }

    const skips = emptyCollectionSkips(events);
    assertEquals(skips.length, 1);
    assertEquals(skips[0].collectionExpression, authored);
    assertEquals(JSON.stringify(events).includes("present"), false);
  });
});

class HandoverAtExecutor extends CountingStepExecutor {
  readonly handover = new AbortController();
  readonly abort = new AbortController();

  constructor(
    private readonly at: string,
    private readonly thenAbort = false,
  ) {
    super();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const result = await super.execute(step, ctx);
    if (`${ctx.jobName}/${ctx.stepName}` === this.at) {
      this.handover.abort();
      if (this.thenAbort) {
        this.abort.abort(new Error("server shutdown"));
        throw new DOMException("The operation was aborted.", "AbortError");
      }
    }
    return result;
  }
}

function handoverFor(
  signal: AbortSignal,
  parked: string[] = [],
): RunHandover {
  return {
    signal,
    parker: () => ({ instanceId: "old", pid: 4242, host: "h", eventSeq: 7 }),
    parked: (run) => {
      parked.push(run.id);
      return Promise.resolve();
    },
  };
}

async function runToEnd(
  stream: AsyncIterable<WorkflowExecutionEvent>,
): Promise<{ run: WorkflowRun; kinds: string[] }> {
  let run: WorkflowRun | undefined;
  const kinds: string[] = [];
  for await (const event of stream) {
    kinds.push(event.kind);
    if (
      event.kind === "parked" || event.kind === "completed" ||
      event.kind === "cancelled" || event.kind === "suspended"
    ) {
      run = event.run;
    }
  }
  assertExists(run, `no terminal event in ${kinds.join(",")}`);
  return { run, kinds };
}

async function continueParked(
  service: WorkflowExecutionService,
  workflow: Workflow,
  runId: string,
): Promise<WorkflowRun> {
  const holder = serveHolder("new");
  service.continuationClaims = claimsFor(
    new InMemoryContinuationClaimStore(),
    holder,
  );
  const { run } = await runToEnd(
    service.recover(workflow.name, {
      runId,
      instanceId: "new",
      automatic: { holder, continuation: AUTOMATIC },
    }),
  );
  return run;
}

Deno.test("handover: a run parks after its running step and starts no step after it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-seq-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", onStep("a", TriggerCondition.succeeded())),
            modelStep("c", onStep("b", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/a");
    const { runRepo, service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const parked: string[] = [];

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal, parked),
      }),
    );

    assertEquals(kinds.at(-1), "parked");
    assertEquals(run.status, "interrupted");
    assert(run.isParked);
    assertEquals(run.unknownSteps(), []);
    assertExists(run.continuableSince);
    assertEquals(run.parker, {
      instanceId: "old",
      pid: 4242,
      host: "h",
      eventSeq: 7,
    });
    const main = run.getJob("main")!;
    assertEquals(main.getStep("a")!.status, "succeeded");
    assertEquals(main.getStep("b")!.status, "pending");
    assertEquals(main.getStep("c")!.status, "pending");
    assertEquals(executor.count("main/b"), 0);
    assertEquals(parked, [run.id]);
    const stored = await runRepo.findById(workflow.id, run.id);
    assert(stored?.isParked, "the parked record was not saved");

    const continued = await continueParked(service, workflow, run.id);

    assertEquals(continued.id, run.id);
    assertEquals(continued.status, "succeeded");
    assertEquals(executor.count("main/a"), 1);
    assertEquals(executor.count("main/b"), 1);
    assertEquals(executor.count("main/c"), 1);
    assertEquals(continued.autoContinuation?.count, 0);
  });
});

Deno.test("handover: start events carry the record's starts, and the continued run's started and job_started keep the first ones", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-starts-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", onStep("a", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const startsOf = async (
      stream: AsyncIterable<WorkflowExecutionEvent>,
    ): Promise<{ starts: Map<string, string>; run: WorkflowRun }> => {
      const starts = new Map<string, string>();
      let run: WorkflowRun | undefined;
      for await (const event of stream) {
        if (event.kind === "started") starts.set("run", event.startedAt);
        if (event.kind === "job_started") {
          starts.set(`job:${event.jobId}`, event.startedAt);
        }
        if (event.kind === "step_started") {
          starts.set(`step:${event.stepId}`, event.startedAt);
        }
        if (event.kind === "parked" || event.kind === "completed") {
          run = event.run;
        }
      }
      assertExists(run);
      return { starts, run };
    };

    const first = await startsOf(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );
    const parkedJob = first.run.getJob("main")!;
    assertEquals(first.starts.get("run"), first.run.startedAt!.toISOString());
    assertEquals(
      first.starts.get("job:main"),
      parkedJob.startedAt!.toISOString(),
    );
    assertEquals(
      first.starts.get("step:a"),
      parkedJob.getStep("a")!.startedAt!.toISOString(),
    );

    const holder = serveHolder("new");
    service.continuationClaims = claimsFor(
      new InMemoryContinuationClaimStore(),
      holder,
    );
    const continued = await startsOf(
      service.recover(workflow.name, {
        runId: first.run.id,
        instanceId: "new",
        automatic: { holder, continuation: AUTOMATIC },
      }),
    );

    assertEquals(continued.run.status, "succeeded");
    assertEquals(continued.starts.get("run"), first.starts.get("run"));
    assertEquals(
      continued.starts.get("job:main"),
      first.starts.get("job:main"),
    );
    assertEquals(
      continued.starts.get("step:b"),
      continued.run.getJob("main")!.getStep("b")!.startedAt!.toISOString(),
    );
  });
});

Deno.test("handover: forEach iterations not yet started stay pending and each runs once after the continuation", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-each-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [modelStep("build", { forEach: EACH_TARGET, concurrency: 1 })],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/build-a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runToEnd(
      service.run(workflow.name, {
        inputs: { targets: ["a", "b", "c"] },
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked);
    const main = run.getJob("main")!;
    assertEquals(main.status, "running");
    assertEquals(main.getStep("build-a")!.status, "succeeded");
    assertEquals(executor.count("main/build-b"), 0);
    assertEquals(executor.count("main/build-c"), 0);

    const continued = await continueParked(service, workflow, run.id);

    assertEquals(continued.status, "succeeded");
    for (const target of ["a", "b", "c"]) {
      assertEquals(executor.count(`main/build-${target}`), 1, target);
    }
  });
});

Deno.test("handover: a job whose dependency finished after the handover is not started", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-jobs-wf",
      jobs: [
        Job.create({ name: "first", steps: [modelStep("a")] }),
        Job.create({
          name: "second",
          steps: [modelStep("b")],
          dependsOn: [{
            job: "first",
            condition: TriggerCondition.succeeded(),
          }],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("first/a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked);
    assertEquals(run.getJob("first")!.status, "succeeded");
    assertEquals(run.getJob("second")!.status, "pending");
    assertEquals(executor.count("second/b"), 0);

    const continued = await continueParked(service, workflow, run.id);
    assertEquals(continued.status, "succeeded");
    assertEquals(executor.count("first/a"), 1);
    assertEquals(executor.count("second/b"), 1);
  });
});

Deno.test("handover: a step guard is not evaluated once the handover fired", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-guard-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", {
              ...onStep("a", TriggerCondition.succeeded()),
              guard: "${{ false }}",
            }),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked);
    // a guard that ran would have skipped the step
    assertEquals(run.getJob("main")!.getStep("b")!.status, "pending");
  });
});

Deno.test("handover: an abort after the handover cancels the run as before, never parks it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-abort-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", onStep("a", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/a", true);
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        signal: executor.abort.signal,
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    assertEquals(run.isParked, false);
  });
});

Deno.test("handover: a run whose last step was running at the handover completes", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-last-wf",
      jobs: [Job.create({ name: "main", steps: [modelStep("a")] })],
    });
    const executor = new HandoverAtExecutor("main/a");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "succeeded");
  });
});

Deno.test("handover: a parent parks with its nested child and both finish once continued, child first", async () => {
  await withTempDir(async (tempDir) => {
    const child = Workflow.create({
      name: "handover-child-wf",
      jobs: [
        Job.create({
          name: "inner",
          steps: [
            modelStep("x"),
            modelStep("y", onStep("x", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const parent = Workflow.create({
      name: "handover-parent-wf",
      jobs: [
        Job.create({
          name: "outer",
          steps: [
            Step.create({
              name: "nested",
              task: StepTask.workflow(child.name),
            }),
            modelStep("after", onStep("nested", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("inner/x");
    const { workflowRepo, runRepo, service } = await setupRetry(
      tempDir,
      parent,
      undefined,
      executor,
    );
    await workflowRepo.save(child);

    const { run } = await runToEnd(
      service.run(parent.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked, `parent is ${run.status}`);
    const nestedStep = run.getJob("outer")!.getStep("nested")!;
    assertEquals(nestedStep.status, "waiting_approval");
    const childRef = nestedStep.nestedRun;
    assert(childRef?.kind === "valid", "the nested step names no child run");
    const childRun = await runRepo.findById(
      child.id,
      createWorkflowRunId(childRef.ref.runId),
    );
    assert(childRun?.isParked, `child is ${childRun?.status}`);
    assertEquals(childRun.getJob("inner")!.getStep("y")!.status, "pending");

    const childDone = await continueParked(service, child, childRun.id);
    assertEquals(childDone.status, "succeeded");
    const parentDone = await continueParked(service, parent, run.id);

    assertEquals(parentDone.status, "succeeded");
    assertEquals(executor.count("inner/x"), 1);
    assertEquals(executor.count("inner/y"), 1);
    assertEquals(executor.count("outer/after"), 1);
  });
});

Deno.test("handover: steps a failed-run resume reset are kept pending, not failed as stranded, when the resume parks", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-retry-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("b"),
            modelStep("c", onStep("b", TriggerCondition.completed())),
          ],
        }),
      ],
    });
    const executor = new HandoverAtExecutor("main/b");
    executor.failing.add("b");
    executor.failing.add("c");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const { run: failed } = await runToEnd(
      service.run(workflow.name, { instanceId: "old" }),
    );
    assertEquals(failed.status, "failed");
    executor.failing.clear();

    const { run } = await runToEnd(
      service.resume(workflow.name, failed.id, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked, `run is ${run.status}`);
    assertEquals(run.getJob("main")!.getStep("b")!.status, "succeeded");
    assertEquals(run.getJob("main")!.getStep("c")!.status, "pending");
  });
});

Deno.test("handover: a continued run parks again at the next restart and finishes on the second continuation", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-twice-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("a"),
            modelStep("b", onStep("a", TriggerCondition.succeeded())),
            modelStep("c", onStep("b", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const first = new HandoverAtExecutor("main/a");
    const { service } = await setupRetry(tempDir, workflow, undefined, first);
    const { run } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(first.handover.signal),
      }),
    );
    assert(run.isParked);

    const second = new AbortController();
    const holder = serveHolder("middle");
    service.continuationClaims = claimsFor(
      new InMemoryContinuationClaimStore(),
      holder,
    );
    const handover: RunHandover = {
      signal: second.signal,
      parker: () => ({
        instanceId: "middle",
        pid: 99,
        host: "h",
        eventSeq: 12,
      }),
    };
    let fired = false;
    const parkedAgain = await runToEnd(
      (async function* () {
        for await (
          const event of service.recover(workflow.name, {
            runId: run.id,
            instanceId: "middle",
            automatic: { holder, continuation: AUTOMATIC },
            handover,
          })
        ) {
          // the restart comes while b runs, so c never starts
          if (event.kind === "step_started" && event.stepId === "b" && !fired) {
            fired = true;
            second.abort();
          }
          yield event;
        }
      })(),
    );

    assert(parkedAgain.run.isParked, `run is ${parkedAgain.run.status}`);
    assertEquals(parkedAgain.run.parker?.instanceId, "middle");
    assertEquals(parkedAgain.run.parker?.eventSeq, 12);
    assertEquals(first.count("main/c"), 0);

    const done = await continueParked(service, workflow, run.id);
    assertEquals(done.status, "succeeded");
    for (const step of ["a", "b", "c"]) {
      assertEquals(first.count(`main/${step}`), 1, step);
    }
  });
});

Deno.test("handover: a fan-out job parks with its frozen plan, and the continuation runs only the lanes that had not started", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(
      Workflow.create({
        name: "handover-fan-wf",
        jobs: [
          Job.create({
            name: "deploy",
            concurrency: 1,
            steps: [modelStep("push")],
          }),
        ],
      }),
      "deploy",
    );
    const executor = new HandoverAtExecutor("deploy/push[w-a]");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const pool = [poolWorker("w-a"), poolWorker("w-b"), poolWorker("w-c")];

    const { run } = await withPoolReader(pool, () =>
      runToEnd(
        service.run(workflow.name, {
          instanceId: "old",
          handover: handoverFor(executor.handover.signal),
        }),
      ));

    assert(run.isParked, `run is ${run.status}`);
    const deploy = run.getJob("deploy")!;
    assertEquals(deploy.status, "running");
    assertEquals(
      deploy.steps.map((step) => [step.stepName, step.status]),
      [
        ["push[w-a]", "succeeded"],
        ["push[w-b]", "pending"],
        ["push[w-c]", "pending"],
      ],
    );
    const plan = deploy.fanOutPlan?.lanes.map((lane) => lane.name);

    const done = await withPoolReader(
      pool,
      () => continueParked(service, workflow, run.id),
    );

    assertEquals(done.status, "succeeded");
    assertEquals(
      done.getJob("deploy")!.fanOutPlan?.lanes.map((l) => l.name),
      plan,
    );
    for (const worker of ["w-a", "w-b", "w-c"]) {
      assertEquals(executor.count(`deploy/push[${worker}]`), 1, worker);
    }
  });
});

class WithdrawingExecutor extends CountingStepExecutor {
  readonly handover = new AbortController();

  override execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    // the dispatch a worker never took is withdrawn as the restart begins
    if (ctx.stepName === "remote" && !this.handover.signal.aborted) {
      this.handover.abort();
      return Promise.reject(new StepWithdrawnError());
    }
    return super.execute(step, ctx);
  }
}

Deno.test("handover: a step withdrawn before a worker took it goes back to pending and runs once after the continuation", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-withdraw-wf",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            modelStep("remote"),
            modelStep("after", onStep("remote", TriggerCondition.succeeded())),
          ],
        }),
      ],
    });
    const executor = new WithdrawingExecutor();
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assert(run.isParked, `run is ${run.status}`);
    const remote = run.getJob("main")!.getStep("remote")!;
    assertEquals(remote.status, "pending");
    assertEquals(remote.startedAt, undefined);

    const done = await continueParked(service, workflow, run.id);
    assertEquals(done.status, "succeeded");
    assertEquals(executor.count("main/remote"), 1);
    assertEquals(executor.count("main/after"), 1);
  });
});

class CancelAndHandoverExecutor extends CountingStepExecutor {
  readonly handover = new AbortController();
  readonly cancel = new AbortController();

  constructor(
    private readonly cancelAt: string,
    private readonly handoverAt: string,
  ) {
    super();
  }

  override async execute(
    step: Step,
    ctx: StepExecutionContext,
  ): Promise<unknown> {
    const key = `${ctx.jobName}/${ctx.stepName}`;
    const result = await super.execute(step, ctx);
    if (key === this.handoverAt) this.handover.abort();
    if (key === this.cancelAt && !this.cancel.signal.aborted) {
      this.cancel.abort(new Error("cancelled by user"));
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    return result;
  }
}

function cancelledCleanupWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "A",
        steps: [
          modelStep("work"),
          modelStep("cleanup", onStep("work", TriggerCondition.always())),
        ],
      }),
      Job.create({
        name: "B",
        dependsOn: [{ job: "A", condition: TriggerCondition.failed() }],
        steps: [modelStep("mark")],
      }),
    ],
  });
}

Deno.test("handover: a handover during a cancelled run's cleanup still starts its failed-gated cleanup job, and the run ends cancelled", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = cancelledCleanupWorkflow("handover-cancel-job-wf");
    const executor = new CancelAndHandoverExecutor("A/work", "A/cleanup");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        signal: executor.cancel.signal,
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    assertEquals(run.isParked, false);
    assertEquals(executor.count("A/cleanup"), 1);
    assertEquals(executor.count("B/mark"), 1);
    assertEquals(run.getJob("B")!.status, "succeeded");
  });
});

Deno.test("handover: a handover before the user cancel still starts the cancelled run's failed-gated cleanup job", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = cancelledCleanupWorkflow("handover-then-cancel-wf");
    const executor = new CancelAndHandoverExecutor("A/work", "A/work");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        signal: executor.cancel.signal,
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("A/cleanup"), 1);
    assertEquals(executor.count("B/mark"), 1);
    assertEquals(run.getJob("B")!.status, "succeeded");
  });
});

Deno.test("handover: a handover during a cancelled run's cleanup step still starts the cleanup step after it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = Workflow.create({
      name: "handover-cancel-step-wf",
      jobs: [
        Job.create({
          name: "A",
          steps: [
            modelStep("work"),
            modelStep("c1", onStep("work", TriggerCondition.always())),
            modelStep("c2", onStep("c1", TriggerCondition.always())),
          ],
        }),
      ],
    });
    const executor = new CancelAndHandoverExecutor("A/work", "A/c1");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );

    const { run, kinds } = await runToEnd(
      service.run(workflow.name, {
        instanceId: "old",
        signal: executor.cancel.signal,
        handover: handoverFor(executor.handover.signal),
      }),
    );

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("A/c2"), 1);
    assertEquals(run.getJob("A")!.getStep("c2")!.status, "succeeded");
  });
});

Deno.test("handover: a handover during a cancelled fan-out lane's cleanup step still starts the lane's cleanup step after it", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(
      Workflow.create({
        name: "handover-cancel-fan-step-wf",
        jobs: [
          Job.create({
            name: "deploy",
            concurrency: 1,
            steps: [
              modelStep("work"),
              modelStep("c1", onStep("work", TriggerCondition.always())),
              modelStep("c2", onStep("c1", TriggerCondition.always())),
            ],
          }),
        ],
      }),
      "deploy",
    );
    const executor = new CancelAndHandoverExecutor(
      "deploy/work[w-a]",
      "deploy/c1[w-a]",
    );
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const pool = [poolWorker("w-a"), poolWorker("w-b")];

    const { run, kinds } = await withPoolReader(pool, () =>
      runToEnd(
        service.run(workflow.name, {
          instanceId: "old",
          signal: executor.cancel.signal,
          handover: handoverFor(executor.handover.signal),
        }),
      ));

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    assertEquals(executor.count("deploy/c1[w-a]"), 1);
    assertEquals(executor.count("deploy/c2[w-a]"), 1);
  });
});

Deno.test("handover: a handover during a cancelled run's cleanup still runs every lane of a failed-gated fan-out cleanup job", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = withFanOutJob(
      cancelledCleanupWorkflow("handover-cancel-fan-job-wf"),
      "B",
    );
    const executor = new CancelAndHandoverExecutor("A/work", "A/cleanup");
    const { service } = await setupRetry(
      tempDir,
      workflow,
      undefined,
      executor,
    );
    const pool = [poolWorker("w-a"), poolWorker("w-b"), poolWorker("w-c")];

    const { run, kinds } = await withPoolReader(pool, () =>
      runToEnd(
        service.run(workflow.name, {
          instanceId: "old",
          signal: executor.cancel.signal,
          handover: handoverFor(executor.handover.signal),
        }),
      ));

    assertEquals(kinds.includes("parked"), false);
    assertEquals(run.status, "cancelled");
    for (const worker of ["w-a", "w-b", "w-c"]) {
      assertEquals(executor.count(`B/mark[${worker}]`), 1, worker);
    }
    assertEquals(run.getJob("B")!.status, "succeeded");
  });
});

Deno.test("run(): a model-method step that wrote data publishes ModelDataWritten once its writes are flushed, and a failed or empty one does not", async () => {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-step-writes/writes-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      state: {
        description: "state the step writes",
        schema: z.object({ value: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      write: {
        description: "writes state",
        arguments: z.object({}),
        execute: async (_args, context) => ({
          dataHandles: [
            await context.writeResource!("state", "state", { value: "v" }),
          ],
        }),
      },
      noop: {
        description: "writes nothing",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
      fail: {
        description: "writes state, then fails",
        arguments: z.object({}),
        execute: async (_args, context) => {
          await context.writeResource!("state", "state", { value: "partial" });
          throw new Error("blew up");
        },
      },
    },
  });

  await withTempDir(async (tempDir) => {
    const definition = Definition.create({
      name: "writer",
      type: modelType.normalized,
    });
    await new YamlDefinitionRepository(tempDir).save(modelType, definition);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      for (
        const [method, publishes] of [
          ["write", true],
          ["noop", false],
          ["fail", false],
        ] as const
      ) {
        const workflowRepo = new InMemoryWorkflowRepository();
        const workflow = Workflow.create({
          name: `publish-${method}`,
          jobs: [Job.create({
            name: "job1",
            steps: [Step.create({
              name: "s",
              task: StepTask.model("writer", method),
            })],
          })],
        });
        await workflowRepo.save(workflow);
        const service = new WorkflowExecutionService(
          workflowRepo,
          new InMemoryWorkflowRunRepository(),
          tempDir,
          new DefaultStepExecutor(),
          undefined,
          catalogStore,
        );
        const eventBus = new EventBus();
        const published: { modelType: string; versions: unknown }[] = [];
        eventBus.subscribe<ModelDataWritten>("ModelDataWritten", (event) => {
          published.push({
            modelType: event.modelType,
            versions: event.dataVersions,
          });
        });
        service.eventBus = eventBus;

        await runToCompletion(service, workflow.name);

        assertEquals(published.length, publishes ? 1 : 0, method);
        if (publishes) {
          assertEquals(published[0].modelType, modelType.normalized);
          assert(
            (published[0].versions as { name: string; version: number }[])
              .some((v) => v.name === "state" && v.version === 1),
            "the state write is listed",
          );
        }
      }
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("run(): a model-method step inside a child workflow publishes ModelDataWritten on the parent's event bus", async () => {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({});
  const modelType = ModelType.create(
    `@test-step-writes/nested-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: modelType,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      state: {
        description: "state the child step writes",
        schema: z.object({ value: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      write: {
        description: "writes state",
        arguments: z.object({}),
        execute: async (_args, context) => ({
          dataHandles: [
            await context.writeResource!("state", "state", { value: "v" }),
          ],
        }),
      },
    },
  });

  await withTempDir(async (tempDir) => {
    await new YamlDefinitionRepository(tempDir).save(
      modelType,
      Definition.create({ name: "writer", type: modelType.normalized }),
    );
    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(Workflow.create({
      name: "child-writes",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "write",
          task: StepTask.model("writer", "write"),
        })],
      })],
    }));
    const parent = Workflow.create({
      name: "parent-calls-child",
      jobs: [Job.create({
        name: "job1",
        steps: [Step.create({
          name: "call-child",
          task: StepTask.workflow("child-writes", {}),
        })],
      })],
    });
    await workflowRepo.save(parent);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        new DefaultStepExecutor(),
        undefined,
        catalogStore,
      );
      const eventBus = new EventBus();
      const published: string[] = [];
      eventBus.subscribe<ModelDataWritten>("ModelDataWritten", (event) => {
        published.push(event.modelType);
      });
      service.eventBus = eventBus;

      await runToCompletion(service, parent.name);

      assertEquals(published, [modelType.normalized]);
    } finally {
      catalogStore.close();
    }
  });
});

class RetentionProbeExecutor implements StepExecutor {
  readonly contexts = new Map<string, StepExecutionContext>();
  constructor(private readonly handleBytes = 64) {}

  execute(step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.contexts.set(ctx.stepName, ctx);
    const task = step.task.data;
    if (task.type !== "model_method" || task.methodName !== "write") {
      return Promise.resolve({ type: "model_method", model: "reader" });
    }
    ctx.emitEvent?.({
      kind: "model_resolved",
      jobId: ctx.jobName,
      stepId: ctx.stepName,
      runId: ctx.workflowRunId,
      modelName: "writer",
      modelType: "test/retention",
      modelId: "writer-id",
      methodName: "write",
    });
    const attributes = { v: ctx.stepName };
    return Promise.resolve({
      type: "model_method",
      model: "writer",
      method: "write",
      resources: {
        result: {
          [ctx.stepName]: {
            id: `id-${ctx.stepName}`,
            name: ctx.stepName,
            version: 1,
            modelType: "test/retention",
            modelId: "writer-id",
            modelName: "writer",
            specName: "result",
            contentType: "application/json",
            tags: {},
            attributes,
            content: attributes,
          },
        },
      },
      dataHandles: [{
        kind: "resource",
        specName: "result",
        name: ctx.stepName,
        dataId: `id-${ctx.stepName}`,
        version: 1,
        size: this.handleBytes,
        tags: {},
        attributes,
      }],
    });
  }
}

async function withRetentionService(
  steps: Step[],
  fn: (
    service: WorkflowExecutionService,
    executor: RetentionProbeExecutor,
    workflow: Workflow,
  ) => Promise<void>,
  options: { handleBytes?: number; reports?: { require: string[] } } = {},
): Promise<void> {
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `test/retention-${crypto.randomUUID()}`,
    );
    const definitions = new YamlDefinitionRepository(tempDir);
    for (const name of ["writer", "reader"]) {
      await definitions.save(
        modelType,
        Definition.create({ name, type: modelType.normalized }),
      );
    }
    const workflowRepo = new InMemoryWorkflowRepository();
    const workflow = Workflow.create({
      name: `retention-${crypto.randomUUID()}`,
      ...(options.reports ? { reports: options.reports } : {}),
      jobs: [Job.create({ name: "main", steps })],
    });
    await workflowRepo.save(workflow);
    const executor = new RetentionProbeExecutor(options.handleBytes);
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      await fn(
        new WorkflowExecutionService(
          workflowRepo,
          new InMemoryWorkflowRunRepository(),
          tempDir,
          executor,
          undefined,
          catalogStore,
        ),
        executor,
        workflow,
      );
    } finally {
      catalogStore.close();
    }
  });
}

const retentionWrite = (name: string) =>
  Step.create({ name, task: StepTask.model("writer", "write") });

const retentionRead = (value: string, after: string[]) =>
  Step.create({
    name: "read",
    task: StepTask.model("reader", "consume", { value }),
    dependsOn: after.map((step) => ({
      step,
      condition: TriggerCondition.succeeded(),
    })),
  });

Deno.test("run(): a step's outputs stay in the context only when an expression names the step, and only its resources are read back", async () => {
  await withRetentionService(
    [
      retentionWrite("w1"),
      retentionWrite("w2"),
      retentionRead("${{ steps.w2.outputs.v }}", ["w1", "w2"]),
    ],
    async (service, executor, workflow) => {
      for await (const _ of service.run(workflow.name, {})) { /* drain */ }
      const steps = executor.contexts.get("read")!.expressionContext!.steps!;
      assertEquals(steps.w1, { status: "succeeded", outputs: undefined });
      assertEquals(steps.w2.outputs, { v: "w2" });
      assertEquals(
        executor.contexts.get("w1")!.readsResourceContent?.("writer"),
        false,
      );
      assertEquals(
        executor.contexts.get("w2")!.readsResourceContent?.("writer"),
        true,
      );
    },
  );
});

Deno.test("run(): a computed steps key keeps every step's outputs", async () => {
  await withRetentionService(
    [
      retentionWrite("w1"),
      retentionWrite("w2"),
      retentionRead("${{ steps['w' + string(1)].outputs.v }}", ["w1", "w2"]),
    ],
    async (service, executor, workflow) => {
      for await (const _ of service.run(workflow.name, {})) { /* drain */ }
      const steps = executor.contexts.get("read")!.expressionContext!.steps!;
      assertEquals(steps.w1.outputs, { v: "w1" });
      assertEquals(steps.w2.outputs, { v: "w2" });
    },
  );
});

Deno.test("run(): a model's data map is only merged into, and so loaded, when an expression reads it", async () => {
  // no entry, an entry with no data map, or one whose loader has not run
  const pendingResource = (ctx: StepExecutionContext) => {
    const entry = ctx.expressionContext!.model["writer"];
    if (entry === undefined || !Object.hasOwn(entry, "resource")) return true;
    return typeof Object.getOwnPropertyDescriptor(entry, "resource")?.get ===
      "function";
  };

  await withRetentionService(
    [retentionWrite("w1"), retentionRead("plain", ["w1"])],
    async (service, executor, workflow) => {
      for await (const _ of service.run(workflow.name, {})) { /* drain */ }
      assertEquals(pendingResource(executor.contexts.get("read")!), true);
    },
  );
  await withRetentionService(
    [
      retentionWrite("w1"),
      retentionRead(
        "${{ model.writer.resource.result.w1.attributes.v }}",
        ["w1"],
      ),
    ],
    async (service, executor, workflow) => {
      for await (const _ of service.run(workflow.name, {})) { /* drain */ }
      const ctx = executor.contexts.get("read")!;
      assertEquals(pendingResource(ctx), false);
      const model = ctx.expressionContext!.model["writer"] as {
        resource?: Record<string, Record<string, { attributes: unknown }>>;
      };
      assertEquals(model.resource?.result?.w1?.attributes, { v: "w1" });
    },
  );
});

Deno.test("run(): a workflow report reads handle attributes until the run's handles pass one shared budget", async () => {
  const seen: unknown[] = [];
  const reportName = `@test4477/handles-${crypto.randomUUID()}`;
  reportRegistry.register(reportName, {
    description: "records the handle attributes a workflow report receives",
    scope: "workflow",
    execute: (context) => {
      for (const step of (context as WorkflowReportContext).stepExecutions) {
        for (const handle of step.dataHandles) seen.push(handle.attributes);
      }
      return Promise.resolve({ markdown: "", json: {} });
    },
  });
  await withRetentionService(
    [
      retentionWrite("w1"),
      Step.create({
        name: "w2",
        task: StepTask.model("writer", "write"),
        dependsOn: [{ step: "w1", condition: TriggerCondition.succeeded() }],
      }),
    ],
    async (service, _executor, workflow) => {
      for await (const _ of service.run(workflow.name, {})) { /* drain */ }
    },
    { handleBytes: 10 * 1024 * 1024, reports: { require: [reportName] } },
  );
  assertEquals(seen, [{ v: "w1" }, undefined]);
});

Deno.test("WorkflowReportRunner.readsHandleAttributes: only a selected report that is not built in reads them", async () => {
  const reportName = `@test4477/reader-${crypto.randomUUID()}`;
  reportRegistry.register(reportName, {
    description: "a workflow report outside the built-ins",
    scope: "workflow",
    execute: () => Promise.resolve({ markdown: "", json: {} }),
  });
  const runner = new WorkflowReportRunner();
  const workflowOf = (reports: { require?: string[]; skip?: string[] }) =>
    Workflow.create({
      name: "reports",
      reports,
      jobs: [Job.create({
        name: "main",
        steps: [retentionWrite("w1")],
      })],
    });
  assertEquals(
    await runner.readsHandleAttributes(
      workflowOf({ require: [reportName] }),
      {},
    ),
    true,
  );
  assertEquals(
    await runner.readsHandleAttributes(
      workflowOf({ skip: [reportName] }),
      {},
    ),
    false,
  );
});

Deno.test("run(): --last-evaluated keeps the outputs its cached workflow names, though the source no longer names them", async () => {
  await withTempDir(async (tempDir) => {
    const modelType = ModelType.create(
      `test/retention-${crypto.randomUUID()}`,
    );
    const definitions = new YamlDefinitionRepository(tempDir);
    for (const name of ["writer", "reader"]) {
      await definitions.save(
        modelType,
        Definition.create({ name, type: modelType.normalized }),
      );
    }
    const source = Workflow.create({
      name: `retention-${crypto.randomUUID()}`,
      jobs: [Job.create({
        name: "main",
        steps: [retentionWrite("w1"), retentionRead("plain", ["w1"])],
      })],
    });
    const cachedRead = "${{ steps.w1.outputs.v }}";
    const cached = Workflow.fromData(
      JSON.parse(
        JSON.stringify(source.toData()).replace('"plain"', `"${cachedRead}"`),
      ),
    );
    const workflowRepo = new InMemoryWorkflowRepository();
    await workflowRepo.save(source);
    await new YamlEvaluatedWorkflowRepository(tempDir).save(
      cached,
      undefined,
      new Set([cachedRead]),
      undefined,
      [],
      { inputs: {} },
    );
    const executor = new RetentionProbeExecutor();
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        undefined,
        catalogStore,
      );
      for await (
        const _ of service.run(source.name, { lastEvaluated: true })
      ) { /* drain */ }
      const steps = executor.contexts.get("read")!.expressionContext!.steps!;
      assertEquals(steps.w1.outputs, { v: "w1" });
    } finally {
      catalogStore.close();
    }
  });
});

Deno.test("WorkflowExecutionService: runs a workflow whose guidance holds expressions and keeps guidance out of the evaluated copies", async () => {
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    const runRepo = new InMemoryWorkflowRunRepository();
    const executor = new MockStepExecutor();
    const workflow = Workflow.create({
      name: "guided-workflow",
      guidance: {
        description: "Use when rolling back.",
        body:
          "Show ${{ inputs.missing }} to the member; an unclosed ${{ stays.",
      },
      jobs: createSimpleWorkflow().jobs.map((job) => job),
    });
    await workflowRepo.save(workflow);

    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      tempDir,
      executor,
      undefined,
      catalogStore,
    );

    const run = await service.execute(workflow.name);
    assertEquals(run.status, "succeeded");

    const evaluatedDir = join(tempDir, ".swamp", "workflows-evaluated");
    const files = await listFiles(evaluatedDir);
    assertEquals(files.length > 0, true);
    for (const file of files) {
      const text = await Deno.readTextFile(join(evaluatedDir, file));
      assertEquals(text.includes("guidance"), false, file);
    }
  });
});

Deno.test({
  name:
    "DefaultStepExecutor: a step runs when its stored definition lacks a required global argument, as the pre-flight check stays lenient",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    const received: Record<string, unknown>[] = [];
    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test/required-globals-${crypto.randomUUID().slice(0, 8)}`,
      );
      modelRegistry.register({
        type: modelType,
        version: "2026.12.05.1",
        globalArguments: z.object({ host: z.string(), user: z.string() }),
        resources: {},
        methods: {
          listVms: {
            description: "records the global arguments it receives",
            arguments: z.object({}),
            execute: (_args: unknown, context: { globalArgs: unknown }) => {
              received.push({ ...(context.globalArgs as object) });
              return Promise.resolve({});
            },
          },
        },
      });

      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const definition = Definition.create({
          name: "pve",
          type: modelType.normalized,
          globalArguments: { user: "root@pam" },
        });
        await new YamlDefinitionRepository(tempDir).save(
          modelType,
          definition,
        );
        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "listVms"),
        });
        await new DefaultStepExecutor().execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          authoredExpressions: new Set(),
          expressionContext: { model: {}, env: {}, inputs: {} },
        });
      } finally {
        catalogStore.close();
      }
    });
    assertEquals(received, [{ user: "root@pam" }]);
  },
});

Deno.test({
  name:
    "DefaultStepExecutor: with a name index on its definition repository, a step by name and its auto-definition check read the index, not a walk",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { z } = await import("zod");
    const { modelRegistry } = await import("../models/model.ts");
    const { DefinitionIdIndex } = await import(
      "../../infrastructure/persistence/definition_id_index.ts"
    );
    const { initializeLogging } = await import(
      "../../infrastructure/logging/logger.ts"
    );
    await initializeLogging({});

    await withTempDir(async (tempDir) => {
      const modelType = ModelType.create(
        `@test-5611/indexed-${crypto.randomUUID().slice(0, 8)}`,
      );
      let ran = 0;
      modelRegistry.register({
        type: modelType,
        version: "2026.01.01.1",
        globalArguments: z.object({}),
        resources: {},
        methods: {
          touch: {
            description: "counts its runs",
            arguments: z.object({}),
            execute: () => {
              ran++;
              return Promise.resolve({});
            },
          },
        },
      });
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      const autoDir = join(tempDir, ".swamp", "auto-definitions");
      const definitionRepo = new YamlDefinitionRepository(
        tempDir,
        undefined,
        undefined,
        autoDir,
      );
      const index = new DefinitionIdIndex(definitionRepo);
      const lookups: string[] = [];
      definitionRepo.useNameIndex({
        findByName: (name) => {
          lookups.push(name);
          return index.findByName(name);
        },
      });
      const walks: string[] = [];
      const findByNameGlobal = definitionRepo.findByNameGlobal.bind(
        definitionRepo,
      );
      definitionRepo.findByNameGlobal = (name) => {
        walks.push(name);
        return findByNameGlobal(name);
      };
      try {
        const definition = Definition.create({
          name: "auto-target",
          type: modelType.normalized,
        });
        await new YamlDefinitionRepository(tempDir, undefined, autoDir, false)
          .save(modelType, definition);

        const step = Step.create({
          name: "step",
          task: StepTask.model(definition.name, "touch"),
        });
        await new DefaultStepExecutor().execute(step, {
          sensitiveValues: new RunSensitiveValues(),
          workflowId: createWorkflowId(crypto.randomUUID()),
          workflowRunId: crypto.randomUUID(),
          workflowName: "wf",
          jobName: "job",
          stepName: "step",
          repoDir: tempDir,
          signal: new AbortController().signal,
          step,
          catalogStore,
          definitionRepo,
          authoredExpressions: new Set(),
          expressionContext: { model: {}, env: {}, inputs: {} },
        });

        assertEquals(ran, 1);
        assertEquals(walks, []);
        // one for the step's lookup, one for its auto-definition check
        assertEquals(lookups, ["auto-target", "auto-target"]);
      } finally {
        await index.close();
        catalogStore.close();
        modelRegistry.invalidateType(modelType);
      }
    });
  },
});

Deno.test("guard: data.lifecycleState() skips or runs a step from the behavior's state, the initial state included", async () => {
  const { z } = await import("zod");
  const { modelRegistry } = await import("../models/model.ts");
  const { Definition } = await import("../definitions/definition.ts");
  const { writeLifecycleRecord } = await import(
    "../models/lifecycle_store.ts"
  );
  const { ensureDir } = await import("@std/fs");
  const type = ModelType.create(
    `@test/guard-lifecycle-${crypto.randomUUID().slice(0, 8)}`,
  );
  withMockedEnv(
    {},
    () =>
      modelRegistry.register({
        type,
        version: "2026.12.12.1",
        methods: {
          plan: {
            description: "Plan",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
          finish: {
            description: "Finish",
            arguments: z.object({}),
            execute: () => Promise.resolve({}),
          },
        },
        lifecycle: {
          states: ["draft", "planned", "done"],
          initial: "draft",
          final: ["done"],
          transitions: {
            plan: { from: ["draft"], to: "planned" },
            finish: { from: ["planned"], to: "done" },
          },
        },
      }),
  );
  try {
    await withTempDir(async (tempDir) => {
      await ensureDir(join(tempDir, "models"));
      const change = Definition.create({ name: "change" });
      await new YamlDefinitionRepository(tempDir).save(type, change);
      const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
      try {
        const runGuarded = async (name: string) => {
          const workflowRepo = new InMemoryWorkflowRepository();
          const executor = new MockStepExecutor();
          await workflowRepo.save(Workflow.create({
            name,
            jobs: [Job.create({
              name: "job1",
              steps: [Step.create({
                name: "plan-unless-planned",
                task: StepTask.model("test-model", "run"),
                guard: "${{ data.lifecycleState('change') != 'draft' }}",
              })],
            })],
          }));
          const run = await new WorkflowExecutionService(
            workflowRepo,
            new InMemoryWorkflowRunRepository(),
            tempDir,
            executor,
            undefined,
            catalogStore,
          ).execute(name);
          return { run, executed: executor.executedSteps };
        };

        const initial = await runGuarded("in-draft");
        assertEquals(initial.run.status, "succeeded");
        assertEquals(initial.executed, ["job1/plan-unless-planned"]);

        await writeLifecycleRecord(
          {
            repo: new FileSystemUnifiedDataRepository(
              tempDir,
              undefined,
              catalogStore,
            ),
            type,
            modelId: change.id,
            behaviorName: change.name,
          },
          {
            state: "planned",
            previousState: "draft",
            method: "plan",
            lifecycleOwner: type.normalized,
            transitionedAt: "2026-12-12T00:00:00.000Z",
          },
        );
        const planned = await runGuarded("after-plan");
        assertEquals(planned.run.status, "succeeded");
        assertEquals(planned.executed, []);
      } finally {
        catalogStore.close();
      }
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});

class JitterClock {
  now = 1_000;
  readonly waits: number[] = [];
  constructor(private readonly fires: boolean) {}

  timer = {
    now: () => this.now,
    setTimer: (fn: () => void, ms: number) => {
      this.waits.push(ms);
      if (!this.fires) return () => {};
      let live = true;
      queueMicrotask(() => {
        if (!live) return;
        this.now += ms;
        fn();
      });
      return () => {
        live = false;
      };
    },
  };
}

function drawing(...draws: number[]): () => number {
  let next = 0;
  return () => draws[next++ % draws.length];
}

function jitterWorkflow(
  fanOut: Record<string, unknown>,
  concurrency?: number,
): Workflow {
  return withFanOutJob(
    Workflow.create({
      name: "jitter-wf",
      jobs: [
        Job.create({
          name: "deploy",
          ...(concurrency !== undefined ? { concurrency } : {}),
          steps: [modelStep("push")],
        }),
      ],
    }),
    "deploy",
    fanOut,
  );
}

async function delayedLanes(
  stream: AsyncIterable<WorkflowExecutionEvent>,
  onDelayed?: (count: number) => void,
): Promise<{ run: WorkflowRun; delays: [string, number][]; kinds: string[] }> {
  const delays: [string, number][] = [];
  const kinds: string[] = [];
  let run: WorkflowRun | undefined;
  for await (const event of stream) {
    kinds.push(event.kind);
    if (event.kind === "job_fanout_lane_delayed") {
      delays.push([event.worker, event.delayMs]);
      onDelayed?.(delays.length);
    }
    if (
      event.kind === "parked" || event.kind === "completed" ||
      event.kind === "cancelled"
    ) {
      run = event.run;
    }
  }
  assertExists(run, `no terminal event in ${kinds.join(",")}`);
  return { run, delays, kinds };
}

Deno.test("fanOut jitter: each lane of a plain fan-out waits its own offset before its first step", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({ jitter: 10 });
    const { service, executor } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(true);
    service.laneJitter = { random: drawing(0.1, 0.5), timer: clock.timer };

    const { run, delays } = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => delayedLanes(service.run(workflow.name)),
    );

    assertEquals(run.status, "succeeded");
    assertEquals(delays, [["w-a", 1_000], ["w-b", 5_000]]);
    assertEquals(clock.waits, [1_000, 5_000]);
    assertEquals(executor.count("deploy/push[w-a]"), 1);
    assertEquals(executor.count("deploy/push[w-b]"), 1);
  });
});

Deno.test("fanOut jitter: without jitter no lane waits or reports a delay", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({});
    const { service } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(true);
    service.laneJitter = { random: drawing(0.5), timer: clock.timer };

    const { run, delays } = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => delayedLanes(service.run(workflow.name)),
    );

    assertEquals(run.status, "succeeded");
    assertEquals(delays, []);
    assertEquals(clock.waits, []);
  });
});

Deno.test("fanOut jitter: a lane that gets its concurrency slot after its offset starts at once", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({ jitter: 10 }, 1);
    const { service } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(true);
    service.laneJitter = { random: drawing(0.5), timer: clock.timer };

    const { run, delays } = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b"), poolWorker("w-c")],
      () => delayedLanes(service.run(workflow.name)),
    );

    assertEquals(run.status, "succeeded");
    assertEquals(delays, [["w-a", 5_000]]);
  });
});

Deno.test("fanOut jitter: each rollout batch's lanes count their offset from that batch's start", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({
      jitter: 10,
      rollout: { batches: [1, "100%"] },
    });
    const { service } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(true);
    service.laneJitter = { random: drawing(0.5, 0.2), timer: clock.timer };

    const { run, delays, kinds } = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () => delayedLanes(service.run(workflow.name)),
    );

    assertEquals(run.status, "succeeded");
    assertEquals(delays, [["w-a", 5_000], ["w-b", 2_000]]);
    assertEquals(
      kinds.filter((kind) =>
        kind === "job_fanout_batch_started" ||
        kind === "job_fanout_lane_delayed"
      ),
      [
        "job_fanout_batch_started",
        "job_fanout_lane_delayed",
        "job_fanout_batch_started",
        "job_fanout_lane_delayed",
      ],
    );
  });
});

Deno.test("fanOut jitter: a cancel during the delay starts no step and cancels the run", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({ jitter: 10 });
    const { service, executor } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(false);
    service.laneJitter = { random: drawing(0.5), timer: clock.timer };
    const cancel = new AbortController();

    const { run } = await withPoolReader(
      [poolWorker("w-a"), poolWorker("w-b")],
      () =>
        delayedLanes(
          service.run(workflow.name, { signal: cancel.signal }),
          (count) => {
            if (count === 2) cancel.abort(new Error("cancelled"));
          },
        ),
    );

    assertEquals(run.status, "cancelled");
    assertEquals(executor.calls.size, 0);
  });
});

Deno.test("fanOut jitter: a handover during the delay parks the run with the lanes pending, and the continuation runs them", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({ jitter: 10 });
    const { service, executor } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(false);
    service.laneJitter = { random: drawing(0.5), timer: clock.timer };
    const handover = new AbortController();
    const pool = [poolWorker("w-a"), poolWorker("w-b")];

    const { run, kinds } = await withPoolReader(pool, () =>
      delayedLanes(
        service.run(workflow.name, {
          instanceId: "old",
          handover: handoverFor(handover.signal),
        }),
        (count) => {
          if (count === 2) handover.abort();
        },
      ));

    assertEquals(kinds.at(-1), "parked");
    assertEquals(executor.calls.size, 0);
    const deploy = run.getJob("deploy")!;
    assertEquals(deploy.getStep("push[w-a]")!.status, "pending");
    assertEquals(deploy.getStep("push[w-b]")!.status, "pending");

    service.laneJitter = { random: drawing(0), timer: clock.timer };
    const continued = await withPoolReader(
      pool,
      () => continueParked(service, workflow, run.id),
    );
    assertEquals(continued.status, "succeeded");
    assertEquals(executor.count("deploy/push[w-a]"), 1);
    assertEquals(executor.count("deploy/push[w-b]"), 1);
  });
});

Deno.test("fanOut jitter: a resume delays only the lanes it reruns, never the kept ones", async () => {
  await withTempDir(async (tempDir) => {
    const workflow = jitterWorkflow({ jitter: 10 });
    const { service, executor } = await setupRetry(tempDir, workflow);
    const clock = new JitterClock(true);
    service.laneJitter = { random: drawing(0.5), timer: clock.timer };
    const pool = [poolWorker("w-a"), poolWorker("w-b")];
    executor.failing.add("deploy/push[w-b]");
    const failed = await withPoolReader(
      pool,
      () => delayedLanes(service.run(workflow.name)),
    );
    assertEquals(failed.run.status, "failed");
    executor.failing.clear();

    const resumed = await withPoolReader(
      pool,
      () => delayedLanes(service.resume(workflow.name, failed.run.id)),
    );

    assertEquals(resumed.run.status, "succeeded");
    assertEquals(resumed.delays, [["w-b", 5_000]]);
    assertEquals(executor.count("deploy/push[w-a]"), 1);
  });
});

// a document as a file holds it, so keys the task schema strips reach fromData
function workflowFromRaw(raw: Record<string, unknown>): Workflow {
  return Workflow.fromData(raw as unknown as WorkflowInput);
}

async function ignoredTaskKeyWarnings(
  workflows: Workflow[],
  runName: string,
): Promise<{ warnings: string[]; status: string; executed: string[] }> {
  const records: LogRecord[] = [];
  let result = {
    warnings: [] as string[],
    status: "",
    executed: [] as string[],
  };
  await withTempDir(async (tempDir) => {
    const workflowRepo = new InMemoryWorkflowRepository();
    for (const workflow of workflows) await workflowRepo.save(workflow);
    const executor = new MockStepExecutor();
    const catalogStore = new CatalogStore(join(tempDir, "_catalog.db"));
    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["swamp", "workflow", "run"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
      ],
      reset: true,
    });
    try {
      const service = new WorkflowExecutionService(
        workflowRepo,
        new InMemoryWorkflowRunRepository(),
        tempDir,
        executor,
        undefined,
        catalogStore,
      );
      const run = await service.execute(runName);
      result = {
        warnings: records.map((r) =>
          r.message.map((part) => String(part)).join("")
        ),
        status: run.status,
        executed: executor.executedSteps,
      };
    } finally {
      await reset();
      catalogStore.close();
    }
  });
  return result;
}

Deno.test("WorkflowExecutionService.run: warns once per ignored task key and runs the step without it", async () => {
  const workflow = workflowFromRaw({
    id: crypto.randomUUID(),
    name: "ignored-task-keys",
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: "test-model",
          methodName: "run",
          tags: { team: "alpha" },
          inptus: {},
        },
      }],
    }],
  });

  const { warnings, status, executed } = await ignoredTaskKeyWarnings(
    [workflow],
    workflow.name,
  );

  assertEquals(status, "succeeded");
  assertEquals(executed, ["main/s"]);
  assertEquals(warnings.length, 2);
  assertStringIncludes(warnings[0], "tags");
  assertStringIncludes(warnings[0], "jobs[0].steps[0].task.tags");
  assertStringIncludes(warnings[1], "inptus");
  assertStringIncludes(warnings[1], "Did you mean");
  assertStringIncludes(warnings[1], "inputs");
  for (const warning of warnings) {
    assertStringIncludes(
      warning,
      "Run swamp workflow validate ignored-task-keys to see the valid keys",
    );
  }
});

Deno.test("WorkflowExecutionService.run: a workflow with no ignored task keys logs no warning", async () => {
  const workflow = createSimpleWorkflow();
  const { warnings, status } = await ignoredTaskKeyWarnings(
    [workflow],
    workflow.name,
  );
  assertEquals(status, "succeeded");
  assertEquals(warnings, []);
});

Deno.test("WorkflowExecutionService.run: a nested child's ignored task key is warned under the child's name", async () => {
  const child = workflowFromRaw({
    id: crypto.randomUUID(),
    name: "ignored-keys-child",
    jobs: [{
      name: "job1",
      steps: [{
        name: "child-step",
        task: {
          type: "model_method",
          modelIdOrName: "some-model",
          methodName: "run",
          bogusKey: 1,
        },
      }],
    }],
  });
  const parent = Workflow.create({
    name: "ignored-keys-parent",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "call-child",
            task: StepTask.workflow("ignored-keys-child", {}),
          }),
        ],
      }),
    ],
  });

  const { warnings, status, executed } = await ignoredTaskKeyWarnings(
    [child, parent],
    parent.name,
  );

  assertEquals(status, "succeeded");
  assertEquals(executed, ["job1/child-step"]);
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0], "ignored-keys-child");
  assertStringIncludes(warnings[0], "bogusKey");
});
