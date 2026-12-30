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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { ActiveRun, STALE_TTL_MS } from "../src/domain/models/active_run.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { createDefinitionId } from "../src/domain/definitions/definition.ts";
import {
  reapOrphanedWorkflowRuns,
  runRecordFinder,
  settleMethodRunRows,
} from "../src/domain/workflows/orphaned_run_reaper.ts";
import {
  createWorkflowRunClaims,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { diagnoseLocalRuns } from "../src/cli/commands/run.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  localOwnerLiveness,
  RunTrackerStore,
} from "../src/infrastructure/persistence/run_tracker_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { isProcessGone } from "../src/infrastructure/runtime/process.ts";
import {
  LeftRunSweep,
  settleLeftWorkflowRun,
  settleMethodRunsLeftAtBoot,
} from "../src/serve/left_run_sweep.ts";

await initializeLogging({});

const PASSES = 3;
const SHELL = ModelType.create("command/shell");

interface Fixture {
  readonly repoContext: Awaited<
    ReturnType<typeof requireInitializedRepoUnlocked>
  >["repoContext"];
  readonly tracker: RunTrackerStore;
  readonly workflow: Workflow;
  readonly run: WorkflowRun;
  readonly output: ModelOutput;
  statuses(): Promise<Record<string, string | undefined>>;
  age(): void;
  renameHost(): void;
  sweep(instanceId: string): LeftRunSweep;
}

/** A run and step of a serve that shares the hostname and repo, not the pids. */
async function withLeftRun(
  format: 2 | 3,
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-left-run-" }),
  );
  let tracker: RunTrackerStore | undefined;
  try {
    const repoDir = join(dir, "repo");
    const homeDir = join(dir, "home");
    await Deno.mkdir(repoDir);
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    if (format === 3) {
      const datastorePath = join(dir, "datastore");
      await initializeV3Datastore(datastorePath, "test");
      const marker = join(repoDir, ".swamp.yaml");
      await Deno.writeTextFile(
        marker,
        (await Deno.readTextFile(marker)).trimEnd() +
          `\ndatastore:\n  type: filesystem\n  path: ${
            JSON.stringify(datastorePath)
          }\n  format: 3\n`,
      );
    }
    const { repoContext, datastoreConfig } =
      await requireInitializedRepoUnlocked({ repoDir, outputMode: "json" });
    const workflow = Workflow.create({
      name: "sleepwf",
      jobs: [
        Job.create({
          name: "main",
          steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
        }),
      ],
    });
    const startedAt = new Date().toISOString();
    const run = WorkflowRun.fromData({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: "running",
      startedAt,
      // the pid a restarted container's serve gets again
      pid: Deno.pid,
      instanceId: "left-serve",
      jobs: [{
        jobName: "main",
        status: "running",
        startedAt,
        steps: [{ stepName: "s", status: "running", startedAt }],
      }],
      tags: {},
    });
    const output = ModelOutput.create({
      definitionId: createDefinitionId(crypto.randomUUID()),
      methodName: "execute",
      provenance: {
        definitionHash: "h",
        modelVersion: "1",
        triggeredBy: "workflow",
      },
    });
    output.markRunning(Deno.pid);
    await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
      await repoContext.workflowRepo.save(workflow);
      await repoContext.workflowRunRepo.save(workflow.id, run);
      await repoContext.outputRepo.save(SHELL, "execute", output);
    });

    const dbPath = join(swampPath(repoDir), "run_tracker.db");
    const left = new RunTrackerStore(dbPath, {
      process: {
        pid: Deno.pid,
        startTime: "left",
        hostIdentity: `${hostname()}#pid:[left]`,
        probe: () => ({ present: true, zombie: false }),
      },
    });
    const owner = {
      pid: Deno.pid,
      hostname: hostname(),
      instanceId: "left-serve",
    };
    left.register(ActiveRun.createWorkflowRun({
      id: run.id,
      workflowName: workflow.name,
      ...owner,
    }));
    left.register(ActiveRun.createModelMethodRun({
      id: output.id,
      modelType: SHELL.normalized,
      definitionId: output.definitionId,
      methodName: "execute",
      ...owner,
    }));
    left.close();

    const opened = new RunTrackerStore(dbPath);
    tracker = opened;
    await fn({
      repoContext,
      tracker: opened,
      workflow,
      run,
      output,
      statuses: async () => ({
        run: (await repoContext.workflowRunRepo.findById(workflow.id, run.id))
          ?.status,
        output: (await repoContext.outputRepo.findByIds(
          SHELL,
          "execute",
          new Set([output.id]),
        )).get(output.id)?.status,
        runRow: opened.findById(run.id)?.status,
        stepRow: opened.findById(output.id)?.status,
      }),
      age: () => {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE active_runs SET heartbeat_at = ?").run(
            new Date(Date.now() - STALE_TTL_MS - 1_000).toISOString(),
          );
        } finally {
          db.close();
        }
      },
      renameHost: () => {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE active_runs SET hostname = 'another-host'").run();
        } finally {
          db.close();
        }
      },
      sweep: (instanceId) =>
        new LeftRunSweep({
          instanceId,
          here: localOwnerLiveness,
          runTracker: opened,
          settleRun: (row) =>
            settleLeftWorkflowRun({
              repoContext,
              runTracker: opened,
              runClaims: createWorkflowRunClaims(datastoreConfig),
              findRecord: runRecordFinder(
                repoContext.workflowRunRepo,
                repoContext.workflowRepo,
              ),
            }, row),
          settleMethodRuns: async (rows) => {
            await runInRootUnitOfWork(
              repoContext,
              { flush: undefined },
              () => settleMethodRunRows(repoContext.outputRepo, opened, rows),
            );
          },
          staleTtlMs: PASSES,
          intervalMs: 1,
        }),
    });
  } finally {
    tracker?.close();
    await closeV3Datastores();
    await flushDatastoreSync();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function boot(
  f: Fixture,
  instanceId: string,
  judgeForeignRows = false,
): Promise<void> {
  const { workflowRunRepo, outputRepo } = f.repoContext;
  const reaped = f.tracker.reapStaleRuns(STALE_TTL_MS, instanceId);
  f.tracker.reapDeadProcessRuns(instanceId);
  await runInRootUnitOfWork(f.repoContext, { flush: undefined }, async () => {
    await reapOrphanedWorkflowRuns(
      await workflowRunRepo.findGlobalByStatus("running"),
      async (id, run) => {
        await workflowRunRepo.save(id, run);
        f.tracker.markSettled(run.id, "server_crash");
      },
      (id, run) => workflowRunRepo.findStepStarts(id, run.id),
      (id) => {
        const row = f.tracker.findById(id);
        return row && { status: row.status, instanceId: row.instanceId };
      },
      isProcessGone,
      instanceId,
      // the team-mode leader's rule: no other instance is alive
      judgeForeignRows ? (id) => Promise.resolve(id === instanceId) : undefined,
      { judgeForeignRows },
    );
    await settleMethodRunsLeftAtBoot({
      outputRepo,
      runTracker: f.tracker,
      instanceId,
      reapedAtBoot: new Set(reaped.map(({ id }) => id)),
      judgeForeignRows,
    });
  });
}

const RUNNING = {
  run: "running",
  output: "running",
  runRow: "running",
  stepRow: "running",
};
const SETTLED = {
  run: "interrupted",
  output: "cancelled",
  runRow: "interrupted",
  stepRow: "interrupted",
};

for (const format of [2, 3] as const) {
  Deno.test(`LeftRunSweep (v${format}): boot and run doctor --fix leave a run whose container still reports, and the sweep settles it with its step once it stops`, async () => {
    await withLeftRun(format, async (f) => {
      await boot(f, "new-serve");
      assertEquals(await f.statuses(), RUNNING);

      const { repoContext } = f;
      const diagnosis = await runInRootUnitOfWork(
        repoContext,
        { flush: undefined },
        () =>
          diagnoseLocalRuns(
            f.tracker,
            repoContext.workflowRunRepo,
            repoContext.workflowRepo,
            repoContext.outputRepo,
            localOwnerLiveness(),
            true,
          ),
      );
      assertEquals([diagnosis.stale, diagnosis.orphanedReaped], [[], 0]);
      assertEquals(await f.statuses(), RUNNING);

      const sweep = f.sweep("new-serve");
      for (let i = 0; i < PASSES; i++) assertEquals(await sweep.pass(), []);
      assertEquals(await f.statuses(), RUNNING);

      assertEquals(await sweep.pass(), [
        { workflowId: f.workflow.id, runId: f.run.id },
      ]);
      assertEquals(await f.statuses(), SETTLED);
      const settled = await repoContext.workflowRunRepo.findById(
        f.workflow.id,
        f.run.id,
      );
      assertEquals(settled?.tags["interrupt_reason"], "server_crash");
      assert(settled?.continuableSince !== undefined);
    });
  });

  Deno.test(`settleMethodRunsLeftAtBoot (v${format}): boot settles an aged-out container's run and step together`, async () => {
    await withLeftRun(format, async (f) => {
      f.age();
      await boot(f, "new-serve");
      assertEquals(await f.statuses(), SETTLED);
    });
  });

  Deno.test(`LeftRunSweep (v${format}): two serves settle a run once, and the later one leaves the run the first continued`, async () => {
    await withLeftRun(format, async (f) => {
      const first = f.sweep("serve-a");
      const second = f.sweep("serve-b");
      for (let i = 0; i < PASSES; i++) {
        await first.pass();
        await second.pass();
      }
      assertEquals((await first.pass()).length, 1);

      // as serve-a continuing the run leaves the record
      const { workflowRunRepo } = f.repoContext;
      const run = await workflowRunRepo.findById(f.workflow.id, f.run.id);
      const continued = WorkflowRun.fromData({
        ...run!.toData(),
        status: "running",
        pid: Deno.pid,
        instanceId: "serve-a",
      });
      await runInRootUnitOfWork(
        f.repoContext,
        { flush: undefined },
        () => workflowRunRepo.save(f.workflow.id, continued),
      );
      f.tracker.reactivate(f.run.id, Deno.pid, hostname(), "serve-a");

      for (let i = 0; i <= PASSES * 2; i++) {
        assertEquals(await second.pass(), []);
      }
      assertEquals((await f.statuses()).run, "running");
      assertEquals((await f.statuses()).runRow, "running");
    });
  });
}

Deno.test("settleMethodRunsLeftAtBoot (v3): the leader settles another instance's run and step together at boot, however fresh its heartbeat", async () => {
  await withLeftRun(3, async (f) => {
    await boot(f, "new-leader", true);
    const { run, output, stepRow } = await f.statuses();
    assertEquals([run, output, stepRow], [
      "interrupted",
      "cancelled",
      "interrupted",
    ]);
  });
});

Deno.test("settleMethodRunsLeftAtBoot: boot settles the step of a run from another host that it reaped on age", async () => {
  await withLeftRun(2, async (f) => {
    f.age();
    f.renameHost();
    await boot(f, "new-serve");
    assertEquals(await f.statuses(), SETTLED);
  });
});

Deno.test("LeftRunSweep: a run another command reaped on age is still settled", async () => {
  await withLeftRun(2, async (f) => {
    f.age();
    // as behavior run and behavior cancel do before they start
    f.tracker.reapStaleRuns(STALE_TTL_MS);
    assertEquals((await f.statuses()).run, "running");

    const sweep = f.sweep("new-serve");
    for (let i = 0; i <= PASSES; i++) await sweep.pass();
    assertEquals(await f.statuses(), SETTLED);
  });
});

Deno.test("settleLeftWorkflowRun: a record another process took over since is not saved over", async () => {
  await withLeftRun(2, async (f) => {
    const { workflowRunRepo } = f.repoContext;
    await workflowRunRepo.save(
      f.workflow.id,
      WorkflowRun.fromData({ ...f.run.toData(), instanceId: "serve-c" }),
    );
    const sweep = f.sweep("new-serve");
    for (let i = 0; i <= PASSES; i++) assertEquals(await sweep.pass(), []);
    assertEquals((await f.statuses()).run, "running");
    // settled, so the sweep does not claim the other process's run again
    assertEquals(f.tracker.findUnsettled(), []);
  });
});
