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
  serveHolder,
  suspensionKeyOf,
} from "../../domain/workflows/continuation_claim.ts";
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { requireInitializedRepoUnlocked } from "../repo_context.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { UserError } from "../../domain/errors.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import { createWorkflowRunId } from "../../domain/workflows/workflow_id.ts";
import {
  type StepExecutor,
  WorkflowExecutionService,
} from "../../domain/workflows/execution_service.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { hostname } from "node:os";
import { ActiveRun } from "../../domain/models/active_run.ts";
import { RunTrackerStore } from "../../infrastructure/persistence/run_tracker_store.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { createLegacyUnitOfWork } from "../../infrastructure/persistence/legacy_unit_of_work.ts";
import { useUnitOfWorkFactoryForTesting } from "../../infrastructure/persistence/repo_unit_of_work.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-workflow-recover-" });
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

async function initRepo(dir: string) {
  // Keep the global skill install inside `dir` — the ambient HOME is shared
  // with every other test file in the process.
  const homeDir = join(dir, "test-home");
  const service = new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  });
  await service.init(RepoPath.create(dir), { tools: [] });
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir: dir,
    outputMode: "json",
  });
  return repoContext;
}

function deployWorkflow(name: string, guard?: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
            guard,
          }),
        ],
      }),
    ],
  });
}

function interruptedRun(workflow: Workflow, startedAt: string): WorkflowRun {
  return WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: "interrupted",
    startedAt,
    completedAt: startedAt,
    jobs: [{
      jobName: "main",
      status: "unknown",
      startedAt,
      steps: [{
        stepName: "deploy",
        status: "unknown",
        startedAt,
        error: "interrupted: server_crash",
      }],
    }],
    tags: { interrupt_reason: "server_crash" },
  });
}

async function recover(args: string[]): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const { workflowRecoverCommand } = await import("./workflow_recover.ts");
    const root = new Command()
      .globalOption("--json", "JSON output")
      .command("recover", workflowRecoverCommand);
    await root.parse(["recover", ...args]);
    return logs;
  } finally {
    console.log = originalLog;
  }
}

function lastJson(logs: string[]): Record<string, unknown> {
  return JSON.parse(logs[logs.length - 1]) as Record<string, unknown>;
}

Deno.test("workflowRecoverCommand: --assess-only --json reports the assessment and leaves the run interrupted", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const assessment = lastJson(
      await recover(["guarded", "--assess-only", "--json", "--repo-dir", dir]),
    );

    assertEquals(assessment.canAutoRecover, true);
    assertEquals(assessment.guardedSteps, ["deploy"]);
    assertEquals(assessment.unguardedSteps, []);
    assertEquals(assessment.runId, run.id);
    assertEquals(assessment.fingerprintMismatch, false);
    const reloaded = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(reloaded?.status, "interrupted");
  });
});

Deno.test("workflowRecoverCommand: --assess-only prints the assessment in log mode", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const logs = await recover(["guarded", "--assess-only", "--repo-dir", dir]);

    assertEquals(logs, [
      `Recovery assessment for "guarded":`,
      `  Run ID: ${run.id}`,
      "  Can auto-recover: true",
      "  Guarded steps (auto-recoverable): deploy",
    ]);
  });
});

Deno.test("workflowRecoverCommand: --assess-only in log mode names the way forward when the definition changed", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("unguarded");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    run.captureRunPlan("evaluated-fp", run.id, "definition-fp-before-edit");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const logs = await recover([
      workflow.id,
      "--assess-only",
      "--repo-dir",
      dir,
    ]);

    // No --acknowledge-unknown hint: that flag cannot get past the refusal.
    assertEquals(logs, [
      `Recovery assessment for "unguarded":`,
      `  Run ID: ${run.id}`,
      "  Can auto-recover: false",
      "  Reason: Workflow definition changed since the run started — start a new run with 'swamp workflow run unguarded'",
      "  Unguarded steps: deploy",
    ]);
  });
});

Deno.test("workflowRecoverCommand: recovers a guarded run without acknowledgement", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const result = lastJson(
      await recover(["guarded", "--json", "--repo-dir", dir]),
    );

    assertEquals(result, {
      recovered: true,
      runId: run.id,
      resumeCommand: `swamp workflow resume guarded --run ${run.id}`,
    });
    const reloaded = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(reloaded?.status, "suspended");
    assertEquals(reloaded?.jobs[0].steps[0].status, "pending");
  });
});

Deno.test("workflowRecoverCommand: a run that also waits for approval says the wait comes first", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = Workflow.create({
      name: "guarded",
      jobs: [
        ...deployWorkflow("guarded", "${{ false }}").jobs,
        Job.create({
          name: "gate",
          steps: [
            Step.create({ name: "ok", task: StepTask.manualApproval("ok?") }),
          ],
        }),
      ],
    });
    await repoContext.workflowRepo.save(workflow);
    const data = interruptedRun(workflow, "2026-09-20T10:00:00.000Z").toData();
    data.jobs.push({
      jobName: "gate",
      status: "running",
      startedAt: data.startedAt,
      steps: [{ stepName: "ok", status: "waiting_approval" }],
    });
    const run = WorkflowRun.fromData(data);
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const logs = await recover(["guarded", "--repo-dir", dir]);

    assertEquals(logs, [
      `Recovered run ${run.id} — unknown steps reset to pending.`,
      "The run waits for its approval or signal again. Once that is settled, a serve with auto-resume on continues it; otherwise resume with: " +
      `swamp workflow resume guarded --run ${run.id}`,
    ]);
    const stored = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(stored?.status, "suspended");
    assertEquals(stored?.awaitsResumeAfterRecovery, false);
  });
});

Deno.test("workflowRecoverCommand: an unguarded run needs --acknowledge-unknown", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("unguarded");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const findRun = () =>
      repoContext.workflowRunRepo.findById(
        workflow.id,
        createWorkflowRunId(run.id),
      );

    await assertRejects(
      () => recover(["unguarded", "--json", "--repo-dir", dir]),
      UserError,
      "Use --acknowledge-unknown to accept re-execution risk.",
    );
    assertEquals((await findRun())?.status, "interrupted");

    const result = lastJson(
      await recover([
        "unguarded",
        "--acknowledge-unknown",
        "--json",
        "--repo-dir",
        dir,
      ]),
    );

    assertEquals(result.recovered, true);
    assertEquals((await findRun())?.status, "suspended");
  });
});

Deno.test("workflowRecoverCommand: resolves the workflow by ID", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const assessment = lastJson(
      await recover([
        workflow.id,
        "--assess-only",
        "--json",
        "--repo-dir",
        dir,
      ]),
    );

    assertEquals(assessment.runId, run.id);
    assertEquals(assessment.workflowId, workflow.id);
  });
});

Deno.test("workflowRecoverCommand: rejects a workflow that does not exist", async () => {
  await withTempDir(async (dir) => {
    await initRepo(dir);

    await assertRejects(
      () => recover(["no-such-workflow", "--json", "--repo-dir", dir]),
      UserError,
      "Workflow not found: no-such-workflow",
    );
  });
});

Deno.test("workflowRecoverCommand: --run recovers the named run and leaves the other interrupted", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const older = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    const newer = interruptedRun(workflow, "2026-09-21T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, older);
    await repoContext.workflowRunRepo.save(workflow.id, newer);

    const result = lastJson(
      await recover([
        "guarded",
        "--run",
        older.id,
        "--json",
        "--repo-dir",
        dir,
      ]),
    );

    assertEquals(result.runId, older.id);
    const statusOf = async (id: string) =>
      (await repoContext.workflowRunRepo.findById(
        workflow.id,
        createWorkflowRunId(id),
      ))?.status;
    assertEquals(await statusOf(older.id), "suspended");
    assertEquals(await statusOf(newer.id), "interrupted");
  });
});

Deno.test("workflowRecoverCommand: --run rejects a run that is not interrupted", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    await repoContext.workflowRunRepo.save(
      workflow.id,
      interruptedRun(workflow, "2026-09-20T10:00:00.000Z"),
    );
    const succeeded = WorkflowRun.create(workflow);
    succeeded.start();
    succeeded.complete();
    await repoContext.workflowRunRepo.save(workflow.id, succeeded);

    await assertRejects(
      () =>
        recover([
          "guarded",
          "--run",
          succeeded.id,
          "--json",
          "--repo-dir",
          dir,
        ]),
      UserError,
      `Interrupted run ${succeeded.id} not found`,
    );
  });
});

function greetingWorkflow(message: string, id?: string): Workflow {
  return Workflow.create({
    id,
    name: "greeting",
    inputs: {
      properties: { greeting: { type: "string" } },
      required: ["greeting"],
    },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.modelMethod("test-model", "run", { message }),
          }),
        ],
      }),
    ],
  });
}

/**
 * Rewinds a completed one-step run to mid-step and interrupts it, the state
 * a crash leaves behind. `interrupt` returns early on a succeeded run.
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

Deno.test("workflowRecoverCommand: recovers a run of a workflow with an inputs expression, and refuses once the definition changes", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = greetingWorkflow("${{ inputs.greeting }}");
    await repoContext.workflowRepo.save(workflow);
    const noopExecutor: StepExecutor = {
      execute: () => Promise.resolve({ executed: true }),
    };
    const service = new WorkflowExecutionService(
      repoContext.workflowRepo,
      repoContext.workflowRunRepo,
      dir,
      noopExecutor,
      undefined,
      repoContext.catalogStore,
    );
    const runAndInterrupt = async (): Promise<WorkflowRun> => {
      const executed = await service.execute(workflow.name, {
        inputs: { greeting: "howdy" },
      });
      assertEquals(executed.status, "succeeded");
      const persisted = await repoContext.workflowRunRepo.findById(
        workflow.id,
        createWorkflowRunId(executed.id),
      );
      const interrupted = interruptMidStep(persisted!);
      await repoContext.workflowRunRepo.save(workflow.id, interrupted);
      return interrupted;
    };

    const first = await runAndInterrupt();
    assertNotEquals(
      first.runPlan?.fingerprint,
      first.runPlan?.definitionFingerprint,
    );

    const assessment = lastJson(
      await recover(["greeting", "--assess-only", "--json", "--repo-dir", dir]),
    );
    assertEquals(assessment.runId, first.id);
    assertEquals(assessment.fingerprintMismatch, false);

    const result = lastJson(
      await recover([
        "greeting",
        "--acknowledge-unknown",
        "--json",
        "--repo-dir",
        dir,
      ]),
    );
    assertEquals(result.runId, first.id);
    const recovered = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(first.id),
    );
    assertEquals(recovered?.status, "suspended");

    const second = await runAndInterrupt();
    await repoContext.workflowRepo.save(
      greetingWorkflow("${{ inputs.greeting }} again", workflow.id),
    );

    const drifted = lastJson(
      await recover(["greeting", "--assess-only", "--json", "--repo-dir", dir]),
    );
    assertEquals(drifted.runId, second.id);
    assertEquals(drifted.fingerprintMismatch, true);
    await assertRejects(
      () =>
        recover([
          "greeting",
          "--acknowledge-unknown",
          "--json",
          "--repo-dir",
          dir,
        ]),
      UserError,
      "Workflow definition changed since the run started — start a new run with 'swamp workflow run greeting'",
    );
  });
});

// Far above any real pid_max, so never a live process.
const DEAD_PID = 2147483647;

function strandRun(
  dir: string,
  workflow: Workflow,
  startedAt: string,
): WorkflowRun {
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: "running",
    startedAt,
    pid: DEAD_PID,
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt,
      steps: [{ stepName: "deploy", status: "running", startedAt }],
    }],
    tags: {},
  });
  const tracker = RunTrackerStore.fromSwampDir(swampPath(dir));
  try {
    tracker.register(ActiveRun.createWorkflowRun({
      id: run.id,
      workflowName: workflow.name,
      pid: DEAD_PID,
      hostname: hostname(),
    }));
  } finally {
    tracker.close();
  }
  return run;
}

function trackerStatus(dir: string, runId: string): string | undefined {
  const tracker = RunTrackerStore.fromSwampDir(swampPath(dir));
  try {
    return tracker.findById(runId)?.status;
  } finally {
    tracker.close();
  }
}

Deno.test("workflowRecoverCommand: --run recovers a run whose owning process died while it was running", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("stranded");
    await repoContext.workflowRepo.save(workflow);
    const run = strandRun(dir, workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const findRun = () =>
      repoContext.workflowRunRepo.findById(
        workflow.id,
        createWorkflowRunId(run.id),
      );

    await assertRejects(
      () => recover(["stranded", "--run", run.id, "--json", "--repo-dir", dir]),
      UserError,
      "Unguarded steps: deploy",
    );
    const interrupted = await findRun();
    assertEquals(interrupted?.status, "interrupted");
    assertEquals(interrupted?.tags["interrupt_reason"], "owner_process_dead");
    assertEquals(trackerStatus(dir, run.id), "interrupted");

    const result = lastJson(
      await recover([
        "stranded",
        "--run",
        run.id,
        "--acknowledge-unknown",
        "--json",
        "--repo-dir",
        dir,
      ]),
    );
    assertEquals(result.recovered, true);
    assertEquals((await findRun())?.status, "suspended");
  });
});

Deno.test("workflowRecoverCommand: --assess-only previews a run whose owning process died without writing it", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("stranded");
    await repoContext.workflowRepo.save(workflow);
    const older = interruptedRun(workflow, "2026-09-19T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, older);
    const run = strandRun(dir, workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);

    const assessment = lastJson(
      await recover(["stranded", "--assess-only", "--json", "--repo-dir", dir]),
    );

    assertEquals(assessment.runId, run.id);
    assertEquals(assessment.unguardedSteps, ["deploy"]);
    const reloaded = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(reloaded?.status, "running");
    assertEquals(trackerStatus(dir, run.id), "running");
  });
});

Deno.test("workflowRecoverCommand: leaves a running run whose owner is alive", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("live");
    await repoContext.workflowRepo.save(workflow);
    const startedAt = "2026-09-20T10:00:00.000Z";
    const run = WorkflowRun.fromData({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: "running",
      startedAt,
      pid: Deno.pid,
      jobs: [{
        jobName: "main",
        status: "running",
        startedAt,
        steps: [{ stepName: "deploy", status: "running", startedAt }],
      }],
      tags: {},
    });
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const tracker = RunTrackerStore.fromSwampDir(swampPath(dir));
    try {
      tracker.register(ActiveRun.createWorkflowRun({
        id: run.id,
        workflowName: workflow.name,
        pid: Deno.pid,
        hostname: hostname(),
      }));
    } finally {
      tracker.close();
    }

    await assertRejects(
      () => recover(["live", "--run", run.id, "--json", "--repo-dir", dir]),
      UserError,
      `Interrupted run ${run.id} not found`,
    );
    const reloaded = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(reloaded?.status, "running");
  });
});

Deno.test("workflowRecoverCommand: an interrupted fan-out run that recorded no worker selector is refused before its record is touched", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = Workflow.fromData(
      {
        id: crypto.randomUUID(),
        name: "fleet",
        jobs: [{
          name: "main",
          fanOut: "all",
          labels: { role: "web" },
          steps: [{
            name: "deploy",
            task: {
              type: "model_method",
              modelType: "test-model",
              modelName: "deploy",
              methodName: "run",
            },
          }],
        }],
      } as Parameters<typeof Workflow.fromData>[0],
    );
    await repoContext.workflowRepo.save(workflow);
    const startedAt = "2026-09-20T10:00:00.000Z";
    const run = WorkflowRun.fromData({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: "interrupted",
      startedAt,
      completedAt: startedAt,
      jobs: [{
        jobName: "main",
        status: "unknown",
        startedAt,
        steps: [{
          stepName: "deploy[w-a]",
          status: "unknown",
          startedAt,
          error: "interrupted: server_crash",
        }],
        fanOutPlan: {
          members: [{
            worker: "w-a",
            instanceUuid: "u-a",
            disposition: "dispatch",
            batch: 0,
          }],
          plannedLanes: 1,
          maxFailures: null,
          batches: [["w-a"]],
          lanes: [{
            name: "main[w-a]",
            worker: "w-a",
            instanceUuid: "u-a",
            steps: [],
          }],
        },
      }],
      tags: { interrupt_reason: "server_crash" },
    });
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const stored = async () =>
      JSON.stringify(
        (await repoContext.workflowRunRepo.findById(
          workflow.id,
          createWorkflowRunId(run.id),
        ))?.toData(),
      );
    const before = await stored();

    await assertRejects(
      () =>
        recover([
          "fleet",
          "--acknowledge-unknown",
          "--json",
          "--repo-dir",
          dir,
        ]),
      UserError,
      'Job "main" was planned by a swamp that did not record its worker selector',
    );

    assertEquals(await stored(), before);
  });
});

Deno.test("workflowRecoverCommand: an interrupted fan-out run with its selector recorded is recovered, and the resume command names --server", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = Workflow.fromData(
      {
        id: crypto.randomUUID(),
        name: "fleet",
        jobs: [{
          name: "main",
          fanOut: "all",
          labels: { role: "web" },
          steps: [{
            name: "deploy",
            task: {
              type: "model_method",
              modelType: "test-model",
              modelName: "deploy",
              methodName: "run",
            },
          }],
        }],
      } as Parameters<typeof Workflow.fromData>[0],
    );
    await repoContext.workflowRepo.save(workflow);
    const startedAt = "2026-09-20T10:00:00.000Z";
    const run = WorkflowRun.fromData({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: "interrupted",
      startedAt,
      completedAt: startedAt,
      jobs: [{
        jobName: "main",
        status: "unknown",
        startedAt,
        steps: [{
          stepName: "deploy[w-a]",
          status: "unknown",
          startedAt,
          error: "interrupted: server_crash",
        }],
        fanOutPlan: {
          members: [{
            worker: "w-a",
            instanceUuid: "u-a",
            disposition: "dispatch",
            batch: 0,
          }],
          plannedLanes: 1,
          maxFailures: null,
          batches: [["w-a"]],
          lanes: [{
            name: "main[w-a]",
            worker: "w-a",
            instanceUuid: "u-a",
            steps: [],
          }],
        },
        fanOutSnapshot: { selector: { labels: { role: "web" } }, workers: [] },
      }],
      tags: { interrupt_reason: "server_crash" },
    });
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const logs = await recover([
      "fleet",
      "--acknowledge-unknown",
      "--json",
      "--repo-dir",
      dir,
    ]);

    assertEquals(
      JSON.parse(logs.join("\n")).resumeCommand,
      `swamp workflow resume fleet --run ${run.id} --server <url>`,
    );
    const reloaded = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(
      reloaded?.getJob("main")?.getStep("deploy[w-a]")?.status,
      "pending",
    );
  });
});

Deno.test("workflowRecoverCommand: waits while serve holds the run's claim, and takes over a claim held past five minutes", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const claims = repoContext.continuationClaims!;
    const claim = {
      runId: run.id,
      suspensionKey: await suspensionKeyOf(run),
      generation: 1,
      holder: serveHolder("a"),
      claimedAt: new Date().toISOString(),
    };
    await claims.store.create(claim);

    await assertRejects(
      () => recover(["guarded", "--json", "--repo-dir", dir]),
      UserError,
      "If it has stopped, retry in",
    );
    const untouched = await repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(run.id),
    );
    assertEquals(untouched?.status, "interrupted");

    await claims.store.release(claim);
    await claims.store.create({
      ...claim,
      claimedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    });
    const result = lastJson(
      await recover(["guarded", "--json", "--repo-dir", dir]),
    );
    assertEquals(result.recovered, true);
    assertEquals(result.tookOverFrom, serveHolder("a"));
  });
});

/** fails the recover's root unit at its commit, after `beforeThrow` */
function failingCommit(
  beforeThrow: () => Promise<void>,
): { roots: () => number; dispose: () => void } {
  let roots = 0;
  const dispose = useUnitOfWorkFactoryForTesting((markDirty, options) => {
    const unit = createLegacyUnitOfWork(markDirty, {
      flush: options.flush,
      parent: options.parent,
      afterCommit: "forward",
    });
    if (options.role !== "root") return unit;
    roots++;
    return {
      stage: (change) => unit.stage(change),
      staged: () => unit.staged(),
      abandon: () => unit.abandon(),
      commit: async () => {
        await unit.commit();
        await beforeThrow();
        throw new Error("datastore unreachable");
      },
    };
  });
  return { roots: () => roots, dispose };
}

for (
  const landed of [false, true]
) {
  Deno.test(
    `workflowRecoverCommand: a recover whose commit fails ${
      landed ? "keeps" : "releases"
    } the run's claim when its reset ${
      landed ? "reached" : "never reached"
    } the record`,
    async () => {
      await withTempDir(async (dir) => {
        const repoContext = await initRepo(dir);
        const workflow = deployWorkflow("guarded", "${{ false }}");
        await repoContext.workflowRepo.save(workflow);
        const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
        await repoContext.workflowRunRepo.save(workflow.id, run);
        const claims = repoContext.continuationClaims!;
        const key = await suspensionKeyOf(run);

        // put back, as a staged reset whose commit failed leaves the record
        const failing = failingCommit(() =>
          landed
            ? Promise.resolve()
            : repoContext.workflowRunRepo.save(workflow.id, run)
        );
        try {
          await assertRejects(
            () => recover(["guarded", "--json", "--repo-dir", dir]),
            Error,
            "datastore unreachable",
          );
        } finally {
          failing.dispose();
        }

        assertEquals(failing.roots(), 1);
        const stored = await repoContext.workflowRunRepo.findById(
          workflow.id,
          createWorkflowRunId(run.id),
        );
        assertEquals(stored?.status === "interrupted", !landed);
        assertEquals(
          (await claims.store.find(run.id, key)) !== undefined,
          landed,
        );
        if (!landed) {
          const retried = lastJson(
            await recover(["guarded", "--json", "--repo-dir", dir]),
          );
          assertEquals(retried.recovered, true);
        }
      });
    },
  );
}

Deno.test("workflowRecoverCommand: a serve named only by the environment leaves the recovery local", async () => {
  await withTempDir(async (dir) => {
    const repoContext = await initRepo(dir);
    const workflow = deployWorkflow("guarded", "${{ false }}");
    await repoContext.workflowRepo.save(workflow);
    const run = interruptedRun(workflow, "2026-09-20T10:00:00.000Z");
    await repoContext.workflowRunRepo.save(workflow.id, run);
    const result = await withMockedEnv(
      { SWAMP_SERVE_URL: "ws://127.0.0.1:1" },
      async () =>
        lastJson(await recover(["guarded", "--json", "--repo-dir", dir])),
    );
    assertEquals(result.recovered, true);
    assertEquals(
      result.resumeCommand,
      `swamp workflow resume guarded --run ${run.id}`,
    );
  });
});
