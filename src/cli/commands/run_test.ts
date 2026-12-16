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
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Command } from "@cliffy/command";
import { join } from "@std/path";
import { hostname } from "node:os";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import {
  diagnoseLocalRuns,
  mergeRunHistory,
  runCommand,
  serveRunHistoryOf,
} from "./run.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { initializeV3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import { plantV3WriterLease } from "../../infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import {
  holdsV3WriterLock,
  V3WriterBusyError,
} from "../../infrastructure/datastore_v3/v3_writer_lock.ts";
import { readWriterLeaseRecords } from "../../domain/datastore_v3/writer_lease.ts";
import { FileSystemControlPlaneStore } from "../../infrastructure/persistence/fs_control_plane_store.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { ServerResponseError } from "../remote_run.ts";
import { settleUnreadableRun } from "../../domain/workflows/orphaned_run_reaper.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import {
  localOwnerLiveness,
  RunTrackerStore,
} from "../../infrastructure/persistence/run_tracker_store.ts";
import { ActiveRun } from "../../domain/models/active_run.ts";
import { ModelOutput } from "../../domain/models/model_output.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { createDefinitionId } from "../../domain/definitions/definition.ts";
import type { MethodRunOutputs } from "../../domain/workflows/orphaned_run_reaper.ts";
import { YamlOutputRepository } from "../../infrastructure/persistence/yaml_output_repository.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import type {
  WorkflowRepository,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type {
  WorkflowId,
  WorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";

await initializeLogging({});

const WORKFLOW_ID = "5b0e6c3c-2b7e-4c55-9d43-3c1f2f0e9a11" as WorkflowId;
// Where the records of a workflow renamed since its runs live.
const RENAMED_WORKFLOW_ID =
  "8f6d1e2a-0c4b-4d7e-9a3f-1b2c3d4e5f60" as WorkflowId;
// Far above any real pid_max, so never a live process.
const DEAD_PID = 2147483647;

function withTracker(
  fn: (tracker: RunTrackerStore, dir: string) => Promise<void>,
) {
  return async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-run-doctor-test-" });
    const tracker = new RunTrackerStore(join(dir, "run_tracker.db"));
    try {
      await fn(tracker, dir);
    } finally {
      tracker.close();
      await Deno.remove(dir, { recursive: true }).catch(
        Deno.build.os === "windows" ? () => {} : (e) => {
          throw e;
        },
      );
    }
  };
}

function strandedRun(pid: number): WorkflowRun {
  const startedAt = new Date().toISOString();
  return WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: WORKFLOW_ID,
    workflowName: "wf",
    status: "running",
    startedAt,
    pid,
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt,
      steps: [
        { stepName: "gate", status: "succeeded", startedAt },
        { stepName: "s", status: "running", startedAt },
      ],
    }],
    tags: {},
  });
}

function trackerRow(
  id: string,
  pid: number,
  runKind: "workflow" | "model_method" = "workflow",
  host = hostname(),
): ActiveRun {
  const now = new Date().toISOString();
  return ActiveRun.fromData({
    id,
    runKind,
    modelType: runKind === "model_method" ? "command/shell" : null,
    methodName: runKind === "model_method" ? "execute" : null,
    workflowName: runKind === "workflow" ? "wf" : null,
    pid,
    hostname: host,
    startedAt: now,
    heartbeatAt: now,
    status: "running",
  });
}

type DoctorRunRepository = WorkflowRunRepository & {
  listWorkflowIds(): Promise<WorkflowId[]>;
};

function runRepoOf(
  runs: WorkflowRun[],
  scanned = runs,
  renamed: WorkflowRun[] = [],
): {
  runRepo: DoctorRunRepository;
  saved: string[];
} {
  const saved: string[] = [];
  const stored = new Map<WorkflowId, WorkflowRun[]>([
    [WORKFLOW_ID, runs],
    [RENAMED_WORKFLOW_ID, renamed],
  ]);
  const runRepo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: (status: string) =>
      Promise.resolve(
        scanned.filter((r) => r.status === status).map((run) => ({
          run,
          workflowId: WORKFLOW_ID,
        })),
      ),
    findById: (wfId: WorkflowId, runId: WorkflowRunId) =>
      Promise.resolve(
        stored.get(wfId)?.find((r) => r.id === (runId as string)) ?? null,
      ),
    listWorkflowIds: () => Promise.resolve([...stored.keys()]),
    save: (_wfId: WorkflowId, run: WorkflowRun) => {
      saved.push(run.id);
      return Promise.resolve();
    },
  } as unknown as DoctorRunRepository;
  return { runRepo, saved };
}

const noOutputs: MethodRunOutputs = {
  findAllGlobalSince: () => Promise.resolve([]),
  findByIds: () => Promise.resolve(new Map()),
  save: () => Promise.reject(new Error("unexpected output save")),
};

async function saveRunningOutput(
  outputRepo: YamlOutputRepository,
  pid: number,
): Promise<ModelOutput> {
  const output = ModelOutput.create({
    definitionId: createDefinitionId(crypto.randomUUID()),
    methodName: "execute",
    provenance: {
      definitionHash: "abc",
      modelVersion: "1",
      triggeredBy: "workflow",
    },
  });
  output.markRunning(pid);
  await outputRepo.save(ModelType.create("command/shell"), "execute", output);
  return output;
}

const workflowRepo = {
  findByName: (name: string) =>
    Promise.resolve(
      name === "wf" ? { id: WORKFLOW_ID, name } as unknown as Workflow : null,
    ),
} as Pick<WorkflowRepository, "findByName">;

Deno.test(
  "diagnoseLocalRuns: lists a dead local owner as stale before its heartbeat expires, and writes nothing without fix",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    const { runRepo, saved } = runRepoOf([run]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      false,
    );

    assertEquals(result.stale.map((r) => r.id), [run.id]);
    assertEquals(result.active, []);
    assertEquals(result.reaped, 0);
    assertEquals(result.orphanedWorkflowRuns, 1);
    assertEquals(result.orphanedReaped, 0);
    assertEquals(tracker.findById(run.id)?.status, "running");
    assertEquals(run.status, "running");
    assertEquals(saved, []);
  }),
);

Deno.test(
  "diagnoseLocalRuns: fix reaps the dead owner's tracker rows and interrupts its run record",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    const stepRowId = crypto.randomUUID();
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.register(trackerRow(stepRowId, DEAD_PID, "model_method"));
    const { runRepo, saved } = runRepoOf([run]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.reaped, 2);
    assertEquals(result.orphanedWorkflowRuns, 1);
    assertEquals(result.orphanedReaped, 1);
    assertEquals(tracker.findById(run.id)?.status, "interrupted");
    assertEquals(tracker.findById(stepRowId)?.status, "interrupted");
    assertEquals(run.status, "interrupted");
    assertEquals(run.tags["interrupt_reason"], "owner_process_dead");
    assertEquals(
      run.jobs[0].steps.map((s) => s.status),
      ["succeeded", "unknown"],
    );
    assertEquals(saved, [run.id]);
  }),
);

Deno.test(
  "diagnoseLocalRuns: fix leaves a live owner, a remote owner and an untracked run alone",
  withTracker(async (tracker) => {
    const live = strandedRun(Deno.pid);
    const remote = strandedRun(DEAD_PID);
    const untracked = strandedRun(DEAD_PID);
    tracker.register(trackerRow(live.id, Deno.pid));
    tracker.register(
      trackerRow(remote.id, DEAD_PID, "workflow", "some-other-host"),
    );
    const { runRepo, saved } = runRepoOf([live, remote, untracked]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(
      result.active.map((r) => r.id).sort(),
      [live.id, remote.id].sort(),
    );
    assertEquals(result.stale, []);
    assertEquals(result.orphanedWorkflowRuns, 0);
    assertEquals(live.status, "running");
    assertEquals(remote.status, "running");
    assertEquals(untracked.status, "running");
    assertEquals(saved, []);
  }),
);

Deno.test(
  "diagnoseLocalRuns: fix settles a run older than the scan window through its tracker row",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    const { runRepo, saved } = runRepoOf([run], []);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.orphanedWorkflowRuns, 1);
    assertEquals(result.orphanedReaped, 1);
    assertEquals(run.status, "interrupted");
    assertEquals(saved, [run.id]);
  }),
);

Deno.test(
  "diagnoseLocalRuns: without fix, an old run is counted through its tracker row but not written",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.complete(run.id, "interrupted");
    const { runRepo, saved } = runRepoOf([run], []);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      false,
    );

    assertEquals(result.orphanedWorkflowRuns, 1);
    assertEquals(run.status, "running");
    assertEquals(saved, []);
  }),
);

function recordSettles(tracker: RunTrackerStore): [string, string][] {
  const marked: [string, string][] = [];
  const markSettled = tracker.markSettled.bind(tracker);
  tracker.markSettled = (id: string, reason: string) => {
    marked.push([id, reason]);
    markSettled(id, reason);
  };
  return marked;
}

Deno.test(
  "diagnoseLocalRuns: fix marks an interrupted row settled only once its record is no longer running",
  withTracker(async (tracker) => {
    const settled = strandedRun(DEAD_PID);
    settled.interrupt("server_crash");
    const remote = strandedRun(DEAD_PID);
    const renamed = strandedRun(DEAD_PID);
    renamed.interrupt("server_crash");
    const deleted = strandedRun(DEAD_PID);
    for (
      const [run, host] of [
        [settled, hostname()],
        [remote, "some-other-host"],
        [renamed, hostname()],
        [deleted, hostname()],
      ] as const
    ) {
      tracker.register(trackerRow(run.id, DEAD_PID, "workflow", host));
      tracker.complete(run.id, "interrupted");
    }
    // The renamed run's record is not under its row's workflow name, and
    // the deleted run has no record at all.
    const { runRepo, saved } = runRepoOf([settled, remote], [], [renamed]);
    const marked = recordSettles(tracker);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    // The remote row's record is still running on another host.
    assertEquals(
      marked.sort(),
      ([
        [settled.id, "record_settled"],
        [renamed.id, "record_settled"],
        [deleted.id, "record_missing"],
      ] as [string, string][]).sort(),
    );
    assertEquals(result.orphanedWorkflowRuns, 0);
    assertEquals(remote.status, "running");
    assertEquals(saved, []);
  }),
);

Deno.test(
  "diagnoseLocalRuns: fix settles the running record of a renamed workflow's dead owner (swamp-club#2917)",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    const { runRepo, saved } = runRepoOf([], [], [run]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.orphanedReaped, 1);
    assertEquals(run.status, "interrupted");
    assertEquals(saved, [run.id]);
    assertEquals(tracker.findById(run.id)?.settled, true);
  }),
);

Deno.test(
  "diagnoseLocalRuns: a settled row's record is not looked up again (swamp-club#2917)",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    run.interrupt("server_crash");
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.complete(run.id, "interrupted");
    tracker.markSettled(run.id, "record_settled");
    const { runRepo } = runRepoOf([run], []);
    const lookups: string[] = [];
    const findById = runRepo.findById.bind(runRepo);
    runRepo.findById = (wfId, runId) => {
      lookups.push(runId);
      return findById(wfId, runId);
    };

    for (const fix of [false, true]) {
      await diagnoseLocalRuns(
        tracker,
        runRepo,
        workflowRepo,
        noOutputs,
        localOwnerLiveness(),
        fix,
      );
    }

    assertEquals(lookups, []);
  }),
);

Deno.test(
  "diagnoseLocalRuns: a recent running record behind a settled row is still settled through the scan",
  withTracker(async (tracker) => {
    // The row was settled as missing before a pull brought the record back.
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.complete(run.id, "interrupted");
    tracker.markSettled(run.id, "record_missing");
    const { runRepo, saved } = runRepoOf([run]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.orphanedReaped, 1);
    assertEquals(run.status, "interrupted");
    assertEquals(saved, [run.id]);
  }),
);

Deno.test(
  "diagnoseLocalRuns: counts a dead owner's running method run, and fix cancels it",
  withTracker(async (tracker, dir) => {
    const outputRepo = new YamlOutputRepository(dir);
    const run = strandedRun(DEAD_PID);
    const step = await saveRunningOutput(outputRepo, DEAD_PID);
    const live = await saveRunningOutput(outputRepo, Deno.pid);
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.register(trackerRow(step.id, DEAD_PID, "model_method"));
    tracker.register(trackerRow(live.id, Deno.pid, "model_method"));
    const { runRepo } = runRepoOf([run]);
    const type = ModelType.create("command/shell");

    const report = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      outputRepo,
      localOwnerLiveness(),
      false,
    );
    assertEquals(report.orphanedMethodRuns, 1);
    assertEquals(report.orphanedMethodReaped, 0);
    assertEquals(
      (await outputRepo.findById(type, "execute", step.id))?.status,
      "running",
    );

    const fixed = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      outputRepo,
      localOwnerLiveness(),
      true,
    );
    assertEquals(fixed.orphanedMethodRuns, 1);
    assertEquals(fixed.orphanedMethodReaped, 1);
    const settled = await outputRepo.findById(type, "execute", step.id);
    assertEquals(settled?.status, "cancelled");
    assertEquals(settled?.completedAt !== undefined, true);
    assertEquals(tracker.findById(step.id)?.status, "interrupted");
    assertEquals(
      (await outputRepo.findById(type, "execute", live.id))?.status,
      "running",
    );
    assertEquals(tracker.findById(live.id)?.status, "running");
    assertEquals(run.status, "interrupted");
  }),
);

Deno.test(
  "diagnoseLocalRuns: an unreadable method-run record is reported and the workflow pass still runs",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    tracker.register(
      trackerRow(crypto.randomUUID(), DEAD_PID, "model_method"),
    );
    const { runRepo, saved } = runRepoOf([run]);

    const result = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      {
        findAllGlobalSince: () => Promise.resolve([]),
        findByIds: () => Promise.reject(new Error("permission denied")),
        save: () => Promise.reject(new Error("unexpected output save")),
      },
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.orphanedMethodError, "permission denied");
    assertEquals(result.orphanedMethodRuns, 0);
    assertEquals(result.orphanedReaped, 1);
    assertEquals(run.status, "interrupted");
    assertEquals(saved, [run.id]);
  }),
);

Deno.test(
  "diagnoseLocalRuns: verifies the run index before looking for running records (swamp-club#2518)",
  withTracker(async (tracker) => {
    const run = strandedRun(DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    const { runRepo } = runRepoOf([run]);
    const calls: string[] = [];
    const scan = runRepo.findGlobalByStatus.bind(runRepo);
    runRepo.findGlobalByStatus = (status, since) => {
      calls.push("scan");
      return scan(status, since);
    };
    runRepo.verifyIndexes = () => {
      calls.push("verify");
      return Promise.resolve();
    };

    await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      false,
    );

    assertEquals(calls, ["verify", "scan"]);
  }),
);

Deno.test("mergeRunHistory: a member's own runs are listed with serve's, once per id, newest first (swamp-club#4338)", () => {
  const local = trackerRow(crypto.randomUUID(), Deno.pid, "model_method");
  const shared = trackerRow(crypto.randomUUID(), Deno.pid);
  const older = ActiveRun.fromData({
    ...trackerRow(crypto.randomUUID(), 1).toData(),
    startedAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const merged = mergeRunHistory([local, shared], [shared, older]);
  assertEquals(
    merged.map((r) => r.id).sort(),
    [local.id, shared.id, older.id].sort(),
  );
  assertEquals(merged.at(-1)?.id, older.id);
  assertEquals(mergeRunHistory([local], []).map((r) => r.id), [local.id]);
});

Deno.test("serveRunHistoryOf: serve's runs are read, and a refusal or no answer leaves them out with the reason (swamp-club#4338)", async () => {
  const row = trackerRow(crypto.randomUUID(), 1).toData();
  const shown = await serveRunHistoryOf(() =>
    Promise.resolve({ runs: [{ ...row, initiatedBy: null, stale: false }] })
  );
  assertEquals(
    shown.kind === "shown" ? shown.runs.map((r) => r.id) : shown,
    [row.id],
  );
  assertEquals(
    await serveRunHistoryOf(() =>
      Promise.reject(
        new ServerResponseError({ code: "unauthorized", message: "admin" }),
      )
    ),
    { kind: "absent", reason: "needs admin on serve" },
  );
  assertEquals(
    await serveRunHistoryOf(() =>
      Promise.reject(
        new ServerResponseError({ code: "rate_limited", message: "later" }),
      )
    ),
    { kind: "absent", reason: "serve refused (rate_limited)" },
  );
  assertEquals(
    await serveRunHistoryOf(() => Promise.reject(new Error("refused"))),
    { kind: "absent", reason: "serve is unreachable" },
  );
});

async function damagedRun(dir: string, pid: number) {
  const repo = new YamlWorkflowRunRepository(dir);
  const run = strandedRun(pid);
  await repo.save(createWorkflowId(run.workflowId), run);
  const path = repo.getPath(createWorkflowId(run.workflowId), run.id);
  await Deno.writeTextFile(path, "id: 'unterminated");
  return { repo, run, path };
}

Deno.test(
  "diagnoseLocalRuns: reports an unreadable record without failing, and writes nothing without fix",
  withTracker(async (tracker, dir) => {
    const { repo, run, path } = await damagedRun(dir, DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));

    const result = await diagnoseLocalRuns(
      tracker,
      repo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      false,
    );

    assertEquals(result.unreadable.runs.map((r) => r.runId), [run.id]);
    assertEquals(result.unreadable.runs[0].path, path);
    assertEquals(result.unreadable.reaped, 0);
    assertEquals(await Deno.readTextFile(path), "id: 'unterminated");
  }),
);

for (
  const [name, settleRow, settledRow] of [
    ["a dead owner", (_tracker: RunTrackerStore, _id: string) => {}, true],
    [
      "an owner that recorded its own failure",
      (tracker: RunTrackerStore, id: string) => tracker.complete(id, "failed"),
      false,
    ],
  ] as const
) {
  Deno.test(
    `diagnoseLocalRuns: fix settles an unreadable record of ${name} as failed, which recovery does not pick up`,
    withTracker(async (tracker, dir) => {
      const { repo, run } = await damagedRun(dir, DEAD_PID);
      tracker.register(trackerRow(run.id, DEAD_PID));
      settleRow(tracker, run.id);

      const result = await diagnoseLocalRuns(
        tracker,
        repo,
        workflowRepo,
        noOutputs,
        localOwnerLiveness(),
        true,
      );

      assertEquals(result.unreadable.reaped, 1);
      const settled = await repo.findById(
        createWorkflowId(run.workflowId),
        run.id,
      );
      assertEquals(settled?.status, "failed");
      assertEquals(
        settled?.toData().failureReason?.includes("could not be read"),
        true,
      );
      assertEquals(tracker.findById(run.id)?.settled, settledRow);
      assertEquals(tracker.findById(run.id)?.status === "running", false);
      const after = await repo.findGlobalByStatus("running");
      assertEquals(after, []);
    }),
  );
}

Deno.test(
  "diagnoseLocalRuns: fix leaves an unreadable record alone while its owner lives, and when no local row tracks the run",
  withTracker(async (tracker, dir) => {
    const live = await damagedRun(dir, Deno.pid);
    tracker.register(trackerRow(live.run.id, Deno.pid));
    const untracked = await damagedRun(dir, DEAD_PID);

    const result = await diagnoseLocalRuns(
      tracker,
      live.repo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.unreadable.runs.length, 2);
    assertEquals(result.unreadable.reaped, 0);
    assertEquals(await Deno.readTextFile(live.path), "id: 'unterminated");
    assertEquals(await Deno.readTextFile(untracked.path), "id: 'unterminated");
  }),
);

for (const status of ["completed", "cancelled", "suspended"] as const) {
  Deno.test(
    `diagnoseLocalRuns: fix reports an unreadable record of a ${status} row and leaves it as it is`,
    withTracker(async (tracker, dir) => {
      const { repo, run, path } = await damagedRun(dir, DEAD_PID);
      tracker.register(trackerRow(run.id, DEAD_PID));
      tracker.complete(run.id, status);

      const result = await diagnoseLocalRuns(
        tracker,
        repo,
        workflowRepo,
        noOutputs,
        localOwnerLiveness(),
        true,
      );

      assertEquals(result.unreadable.runs.map((r) => r.runId), [run.id]);
      assertEquals(result.unreadable.reaped, 0);
      assertEquals(await Deno.readTextFile(path), "id: 'unterminated");
    }),
  );
}

Deno.test(
  "diagnoseLocalRuns: fix leaves an unreadable record of a failed row alone while its owner still lives",
  withTracker(async (tracker, dir) => {
    const { repo, run, path } = await damagedRun(dir, Deno.pid);
    tracker.register(trackerRow(run.id, Deno.pid));
    tracker.complete(run.id, "failed");

    const result = await diagnoseLocalRuns(
      tracker,
      repo,
      workflowRepo,
      noOutputs,
      localOwnerLiveness(),
      true,
    );

    assertEquals(result.unreadable.reaped, 0);
    assertEquals(await Deno.readTextFile(path), "id: 'unterminated");
  }),
);

Deno.test(
  "diagnoseLocalRuns: fix reports a record that is whole but fails the schema and does not replace it",
  withTracker(async (tracker, dir) => {
    const { repo, run, path } = await damagedRun(dir, DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    for (
      const whole of [
        `id: ${run.id}\nstatus: from-a-newer-swamp\n`,
        `id: ${run.id}\nlogFile: {path: x}\n`,
      ]
    ) {
      await Deno.writeTextFile(path, whole);

      const result = await diagnoseLocalRuns(
        tracker,
        repo,
        workflowRepo,
        noOutputs,
        localOwnerLiveness(),
        true,
      );

      assertEquals(result.unreadable.runs.map((r) => r.runId), [run.id]);
      assertEquals(result.unreadable.reaped, 0);
      assertEquals(await Deno.readTextFile(path), whole);
    }
  }),
);

Deno.test(
  "settleUnreadableRun: never overwrites a record repaired since the scan found it",
  withTracker(async (tracker, dir) => {
    const { repo, run, path } = await damagedRun(dir, DEAD_PID);
    tracker.register(trackerRow(run.id, DEAD_PID));
    const [found] = await repo.findUnreadableRuns();
    const workflowId = createWorkflowId(run.workflowId);
    await repo.save(workflowId, run);
    const repaired = await Deno.readTextFile(path);

    const settled = await settleUnreadableRun(
      repo,
      tracker,
      found,
      localOwnerLiveness(),
    );

    assertEquals(settled, false);
    assertEquals(await Deno.readTextFile(path), repaired);
  }),
);

/** a v3 filesystem checkout whose datastore's writer lease serve holds */
async function withServeHeldV3Repo(
  fn: (repoDir: string, datastorePath: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-run-doctor-v3-test-" }),
  );
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    const homeDir = join(dir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const markerPath = join(repoDir, ".swamp.yaml");
    const marker = await Deno.readTextFile(markerPath);
    await Deno.writeTextFile(
      markerPath,
      marker.trimEnd() + "\n" + [
        "datastore:",
        "  type: filesystem",
        `  path: ${JSON.stringify(datastorePath)}`,
        "  format: 3",
      ].join("\n") + "\n",
    );
    // on another host, so it is alive until its TTL whatever its pid here
    await plantV3WriterLease(datastorePath, {
      pid: DEAD_PID,
      hostname: `serve-host-${crypto.randomUUID()}`,
      ttlMs: 10 * 60_000,
      role: "serve",
    });
    await withMockedEnv({
      SWAMP_SERVE_URL: undefined,
      SWAMP_SERVER_URL: undefined,
      SWAMP_LOCK_TIMEOUT_MS: "200",
    }, () => fn(repoDir, datastorePath));
  } finally {
    await closeV3Datastores();
    await Deno.remove(dir, { recursive: true }).catch(
      Deno.build.os === "windows" ? () => {} : (e) => {
        throw e;
      },
    );
  }
}

async function runDoctor(args: string[]): Promise<string> {
  const printed: string[] = [];
  const originalLog = console.log;
  const previousExitCode = Deno.exitCode;
  console.log = (...data: unknown[]) => printed.push(data.join(" "));
  try {
    await new Command()
      .globalOption("--json", "JSON output")
      .command("run", runCommand)
      .parse(["run", "doctor", ...args, "--json"]);
  } finally {
    console.log = originalLog;
    Deno.exitCode = previousExitCode;
  }
  return printed.join("\n");
}

Deno.test("run doctor: without --fix diagnoses a v3 checkout while serve holds the writer lease, and takes no lease", async () => {
  await withServeHeldV3Repo(async (repoDir, datastorePath) => {
    const store = new FileSystemControlPlaneStore(datastorePath);
    const before = await readWriterLeaseRecords(store);

    const output = await runDoctor(["--repo-dir", repoDir]);

    assertEquals(JSON.parse(output).totalTracked, 0);
    assertEquals(holdsV3WriterLock(datastorePath), false);
    const after = await readWriterLeaseRecords(store);
    assertEquals(after.fence, before.fence);
    assertEquals(after.record?.nonce, before.record?.nonce);
    assertEquals(after.released, false);
  });
});

Deno.test("run doctor: --fix still opens as a writer, and serve's lease refuses it naming --server", async () => {
  await withServeHeldV3Repo(async (repoDir) => {
    const error = await assertRejects(
      () => runDoctor(["--repo-dir", repoDir, "--fix"]),
      V3WriterBusyError,
    );
    assert(error.message.includes("add --server <url>"), error.message);
  });
});

Deno.test(
  "diagnoseLocalRuns: counts a dead method run's running nested runs with it, and fix cancels them all",
  withTracker(async (tracker, dir) => {
    const outputRepo = new YamlOutputRepository(dir);
    const type = ModelType.create("command/shell");
    const parent = await saveRunningOutput(outputRepo, DEAD_PID);
    // registered before the body runs, as a real run's row is
    tracker.register(trackerRow(parent.id, DEAD_PID, "model_method"));
    const nested = async (parentOutputId: string) => {
      const output = ModelOutput.create({
        definitionId: createDefinitionId(crypto.randomUUID()),
        methodName: "execute",
        provenance: {
          definitionHash: "abc",
          modelVersion: "1",
          triggeredBy: "model",
          parentOutputId,
        },
      });
      output.markRunning(DEAD_PID);
      await outputRepo.save(type, "execute", output);
      return output;
    };
    const child = await nested(parent.id);
    const grandchild = await nested(child.id);
    const { runRepo } = runRepoOf([]);

    const report = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      outputRepo,
      localOwnerLiveness(),
      false,
    );
    assertEquals(report.orphanedMethodRuns, 3);
    assertEquals(report.orphanedMethodReaped, 0);
    assertEquals(
      (await outputRepo.findById(type, "execute", grandchild.id))?.status,
      "running",
    );

    const fixed = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      outputRepo,
      localOwnerLiveness(),
      true,
    );
    assertEquals(fixed.orphanedMethodRuns, 3);
    assertEquals(fixed.orphanedMethodReaped, 3);
    for (const output of [parent, child, grandchild]) {
      assertEquals(
        (await outputRepo.findById(type, "execute", output.id))?.status,
        "cancelled",
      );
    }
  }),
);

Deno.test(
  "diagnoseLocalRuns: a failed nested scan is reported, keeping the dead method runs counted, with and without fix",
  withTracker(async (tracker, dir) => {
    const outputRepo = new YamlOutputRepository(dir);
    const parent = await saveRunningOutput(outputRepo, DEAD_PID);
    tracker.register(trackerRow(parent.id, DEAD_PID, "model_method"));
    const { runRepo } = runRepoOf([]);
    const unscannable = {
      findByIds: outputRepo.findByIds.bind(outputRepo),
      save: outputRepo.save.bind(outputRepo),
      findAllGlobalSince: () => Promise.reject(new Error("permission denied")),
    };

    const report = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      unscannable,
      localOwnerLiveness(),
      false,
    );
    assertEquals(report.orphanedMethodRuns, 1);
    assertEquals(report.orphanedMethodError, "permission denied");

    const fixed = await diagnoseLocalRuns(
      tracker,
      runRepo,
      workflowRepo,
      unscannable,
      localOwnerLiveness(),
      true,
    );
    assertEquals(fixed.orphanedMethodReaped, 1);
    assertEquals(fixed.orphanedMethodError, "permission denied");
    assertEquals(tracker.findById(parent.id)?.settled, false);
  }),
);
