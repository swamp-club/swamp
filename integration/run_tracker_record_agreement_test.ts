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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { hostname } from "node:os";
import "../src/domain/models/models.ts";
import { ActiveRun } from "../src/domain/models/active_run.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { OrphanedNestedRunError } from "../src/domain/workflows/orphaned_nested_run.ts";
import {
  runRecordFinder,
  settleInterruptedWorkflowRows,
} from "../src/domain/workflows/orphaned_run_reaper.ts";
import { unclaimedRuns } from "../src/domain/workflows/run_claim.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { cancelStrandedRun } from "../src/domain/workflows/stranded_run.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { RunTrackerStore } from "../src/infrastructure/persistence/run_tracker_store.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createWorkflowCancelSuspendedDeps,
  workflowCancelSuspended,
} from "../src/libswamp/workflows/cancel_suspended.ts";
import { createNestedCascade } from "../src/libswamp/workflows/nested_cascade.ts";
import {
  createWorkflowRejectDeps,
  workflowReject,
} from "../src/libswamp/workflows/reject.ts";
import { supersedeSuspendedRuns } from "../src/libswamp/workflows/supersede.ts";

await initializeLogging({});

const noSnapshot = () => Promise.resolve(null);
const DEAD_PID = 999_999_999;

interface Harness {
  workflowRepo: YamlWorkflowRepository;
  runRepo: YamlWorkflowRunRepository;
  tracker: RunTrackerStore;
  service: WorkflowExecutionService;
}

async function withHarness(
  workflows: Workflow[],
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-row-record-" });
  await Deno.mkdir(swampPath(repoDir), { recursive: true });
  await Deno.writeTextFile(
    join(repoDir, ".swamp.yaml"),
    "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\n",
  );
  const catalogStore = new CatalogStore(join(repoDir, "_catalog.db"));
  const tracker = RunTrackerStore.fromSwampDir(swampPath(repoDir));
  try {
    const workflowRepo = new YamlWorkflowRepository(repoDir);
    for (const workflow of workflows) await workflowRepo.save(workflow);
    const runRepo = new YamlWorkflowRunRepository(repoDir);
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      repoDir,
      { execute: () => Promise.resolve({}) },
      undefined,
      catalogStore,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker,
    );
    await fn({ workflowRepo, runRepo, tracker, service });
  } finally {
    tracker.close();
    catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

function workflowOf(name: string, step: Step): Workflow {
  return Workflow.create({
    name,
    jobs: [Job.create({ name: "main", steps: [step] })],
  });
}

function gated(): Workflow {
  return workflowOf(
    "gated",
    Step.create({ name: "gate", task: StepTask.manualApproval("ok?") }),
  );
}

function callerOf(child: Workflow): Workflow {
  return workflowOf(
    "caller",
    Step.create({ name: "call", task: StepTask.workflow(child.name) }),
  );
}

async function suspend(h: Harness, workflow: Workflow): Promise<WorkflowRun> {
  const run = await h.service.execute(workflow.name);
  assertEquals(run.status, "suspended");
  assertEquals(h.tracker.findById(run.id)?.status, "suspended");
  return run;
}

/** the row as a crash and a recover leave it: interrupted, its record suspended */
function crashAndRecover(h: Harness, run: Pick<WorkflowRun, "id">): void {
  assertEquals(h.tracker.reactivate(run.id, DEAD_PID, hostname()), true);
  h.tracker.complete(run.id, "interrupted");
  h.tracker.markSettled(run.id, "owner_process_dead");
}

async function only(h: Harness, workflow: Workflow): Promise<WorkflowRun> {
  const runs = await h.runRepo.findAllByWorkflowId(workflow.id);
  assertEquals(runs.length, 1);
  return runs[0];
}

async function assertAgree(
  h: Harness,
  workflow: Workflow,
  status: "cancelled" | "failed",
): Promise<void> {
  const run = await only(h, workflow);
  assertEquals(run.status, status);
  const listed = h.tracker.findRecent().find((row) => row.id === run.id);
  assertEquals(listed?.status, status);
  assertEquals(listed?.interruptReason, null);
}

async function cancel(h: Harness, run: WorkflowRun): Promise<void> {
  const events = await collect(workflowCancelSuspended(
    createLibSwampContext(),
    createWorkflowCancelSuspendedDeps(
      h.workflowRepo,
      h.runRepo,
      () => true,
      noSnapshot,
      h.tracker,
    ),
    { runId: run.id, reason: "stop" },
  ));
  assertEquals(events.at(-1)?.kind, "completed");
}

Deno.test("run history agrees with the record: a recovered nested run whose parent ended (swamp-club#6330)", async () => {
  const child = gated();
  const parent = callerOf(child);
  await withHarness([parent, child], async (h) => {
    const parentRun = await suspend(h, parent);
    const childRun = await only(h, child);
    crashAndRecover(h, childRun);
    await cancel(h, parentRun);
    assertEquals((await only(h, child)).status, "suspended");

    await assertRejects(
      async () => {
        for await (const _ of h.service.resume(child.name, childRun.id));
      },
      OrphanedNestedRunError,
    );

    await assertAgree(h, child, "cancelled");
  });
});

Deno.test("run history agrees with the record: a recovered run cancelled by an operator", async () => {
  const workflow = gated();
  await withHarness([workflow], async (h) => {
    const run = await suspend(h, workflow);
    crashAndRecover(h, run);
    await cancel(h, run);
    await assertAgree(h, workflow, "cancelled");
  });
});

Deno.test("run history agrees with the record: a recovered run rejected at its gate", async () => {
  const workflow = gated();
  await withHarness([workflow], async (h) => {
    const run = await suspend(h, workflow);
    crashAndRecover(h, run);
    const events = await collect(workflowReject(
      createLibSwampContext(),
      createWorkflowRejectDeps(
        h.workflowRepo,
        h.runRepo,
        unclaimedRuns,
        noSnapshot,
        h.tracker,
      ),
      { workflowIdOrName: workflow.name, stepName: "gate", runId: run.id },
    ));
    assertEquals(events.at(-1)?.kind, "completed");
    await assertAgree(h, workflow, "failed");
  });
});

Deno.test("run history agrees with the record: a recovered nested run cancelled with its parent", async () => {
  const child = gated();
  const parent = callerOf(child);
  await withHarness([parent, child], async (h) => {
    const parentRun = await suspend(h, parent);
    crashAndRecover(h, await only(h, child));
    await cancel(h, parentRun);
    const result = await createNestedCascade({
      workflowRepo: h.workflowRepo,
      runRepo: h.runRepo,
      runClaims: unclaimedRuns,
      findEvaluatedWorkflow: noSnapshot,
      runTracker: h.tracker,
    })(await only(h, parent));
    assertEquals(result.cancelledNestedRuns.length, 1);
    await assertAgree(h, child, "cancelled");
  });
});

Deno.test("run history agrees with the record: a suspended run superseded by a new one", async () => {
  const workflow = gated();
  await withHarness([workflow], async (h) => {
    const run = await suspend(h, workflow);
    const result = await supersedeSuspendedRuns(workflow, {}, {
      evaluatedCache: noSnapshot,
      findSuspendedRuns: (id) => h.runRepo.findAllByWorkflowId(id),
      findEvaluatedWorkflow: noSnapshot,
      runClaims: unclaimedRuns,
      runTracker: h.tracker,
    }, h.runRepo);
    assertEquals(result.cancelledRunIds, [run.id]);
    await assertAgree(h, workflow, "cancelled");
  });
});

Deno.test("run history agrees with the record: a stranded resume whose row was interrupted", async () => {
  const workflow = gated();
  await withHarness([workflow], async (h) => {
    const run = WorkflowRun.create(workflow);
    run.start();
    await h.runRepo.save(workflow.id, run);
    h.tracker.register(ActiveRun.createWorkflowRun({
      id: run.id,
      workflowName: workflow.name,
      pid: DEAD_PID,
      hostname: hostname(),
    }));
    h.tracker.complete(run.id, "interrupted");
    assertEquals(
      await cancelStrandedRun(
        h.runRepo,
        h.tracker,
        workflow,
        run.id,
        "aborted",
        noSnapshot,
      ),
      true,
    );
    await assertAgree(h, workflow, "cancelled");
  });
});

for (const left of ["interrupted", "suspended"] as const) {
  Deno.test(`run history agrees with the record: the sweep repairs a row an older swamp left ${left}`, async () => {
    const workflow = gated();
    await withHarness([workflow], async (h) => {
      const run = await suspend(h, workflow);
      if (left === "interrupted") crashAndRecover(h, run);
      // A cancel saved without a tracker leaves the row as it was.
      const events = await collect(workflowCancelSuspended(
        createLibSwampContext(),
        createWorkflowCancelSuspendedDeps(
          h.workflowRepo,
          h.runRepo,
          () => true,
          noSnapshot,
        ),
        { runId: run.id, reason: "stop" },
      ));
      assertEquals(events.at(-1)?.kind, "completed");
      assertEquals(h.tracker.findById(run.id)?.status, left);

      const find = runRecordFinder(h.runRepo, h.workflowRepo);
      assertEquals(await settleInterruptedWorkflowRows(h.tracker, find), 1);

      await assertAgree(h, workflow, "cancelled");
      assertEquals(await settleInterruptedWorkflowRows(h.tracker, find), 0);
    });
  });
}
