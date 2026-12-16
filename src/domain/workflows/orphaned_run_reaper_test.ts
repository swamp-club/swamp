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
import {
  cancelOrphanedMethodRuns,
  findDeadOwnerMethodRuns,
  type GoneInstanceCheck,
  goneInstanceIds,
  matchMethodRunOutputs,
  type MethodRunOutputs,
  ownerExitedReason,
  type OwnerLiveness,
  reapOrphanedWorkflowRuns,
  rowOwnerGone,
  runHasDeadOwner,
  runRecordFinder,
  settleDeadOwnerMethodRuns,
  settleDeadOwnerRun,
  settleInterruptedWorkflowRows,
  settleOrphanedNestedRuns,
  suspendedRunOwnerStillRuns,
  trackerShowsDeadOwner,
} from "./orphaned_run_reaper.ts";
import { WorkflowRun } from "./workflow_run.ts";
import type { WorkflowRunRepository } from "./repositories.ts";
import type { Workflow } from "./workflow.ts";
import type { RunTrackerRepository } from "../models/run_tracker_repository.ts";
import { ActiveRun, type ActiveRunStatus } from "../models/active_run.ts";
import type { WorkflowId, WorkflowRunId } from "./workflow_id.ts";
import { ModelOutput } from "../models/model_output.ts";
import { ModelType } from "../models/model_type.ts";
import { outputSummaryOf } from "../models/output_summary.ts";
import { createDefinitionId } from "../definitions/definition.ts";

const WORKFLOW_ID = "96968218-50aa-4b91-8161-a6995ce96cae" as WorkflowId;

type RunStatus =
  | "pending"
  | "running"
  | "suspended"
  | "succeeded"
  | "failed"
  | "cancelled";

function makeRun(
  overrides: {
    status?: RunStatus;
    pid?: number;
    id?: string;
    instanceId?: string;
  } = {},
): WorkflowRun {
  return WorkflowRun.fromData({
    id: overrides.id ?? crypto.randomUUID(),
    workflowId: WORKFLOW_ID,
    workflowName: "test-workflow",
    status: overrides.status ?? "running",
    startedAt: "2026-07-20T20:00:00.000Z",
    pid: overrides.pid,
    instanceId: overrides.instanceId,
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt: "2026-07-20T20:00:00.000Z",
      steps: [{
        stepName: "step1",
        status: "running",
        startedAt: "2026-07-20T20:00:00.000Z",
      }],
    }],
    tags: {},
  });
}

const noTracker = () => null;

const trackerRunning = () => ({ status: "running" });

const trackerReaped = () => ({ status: "failed" });

const unexpectedPidCheck = (pid: number): boolean => {
  throw new Error(`unexpected pid check for ${pid}`);
};

const noOutputs: MethodRunOutputs = {
  findAllGlobalSince: () => Promise.resolve([]),
  findByIds: () => Promise.resolve(new Map()),
  save: () => Promise.reject(new Error("unexpected output save")),
};

const noStepStarts = () => Promise.resolve([]);

Deno.test("reapOrphanedWorkflowRuns: skips run when tracker reports still running", async () => {
  const run = makeRun({ pid: 42 });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    trackerRunning,
    unexpectedPidCheck,
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: interrupts run when tracker confirmed stale", async () => {
  const run = makeRun({ pid: 99999 });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    trackerReaped,
    unexpectedPidCheck,
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

Deno.test("reapOrphanedWorkflowRuns: stamps a run serve drove as continuable, never a local one", async () => {
  const served = makeRun({ pid: 99999, instanceId: "serve-gone" });
  const local = makeRun({ pid: 99998 });
  await reapOrphanedWorkflowRuns(
    [{ run: served, workflowId: WORKFLOW_ID }, {
      run: local,
      workflowId: WORKFLOW_ID,
    }],
    () => Promise.resolve(),
    noStepStarts,
    () => ({ status: "interrupted" }),
    unexpectedPidCheck,
  );
  assertEquals(served.status, "interrupted");
  assertEquals(local.status, "interrupted");
  assertEquals(served.continuableSince !== undefined, true);
  assertEquals(local.continuableSince, undefined);
});

Deno.test("reapOrphanedWorkflowRuns: never stamps a run whose tracker row a cancel settled", async () => {
  const cancelled = makeRun({ pid: 99999, instanceId: "serve-gone" });
  const crashed = makeRun({ pid: 99998, instanceId: "serve-gone" });
  await reapOrphanedWorkflowRuns(
    [{ run: cancelled, workflowId: WORKFLOW_ID }, {
      run: crashed,
      workflowId: WORKFLOW_ID,
    }],
    () => Promise.resolve(),
    noStepStarts,
    (runId) => ({
      status: runId === cancelled.id ? "cancelled" : "interrupted",
    }),
    unexpectedPidCheck,
  );
  assertEquals(cancelled.status, "interrupted");
  assertEquals(cancelled.continuableSince, undefined);
  assertEquals(crashed.continuableSince !== undefined, true);
});

Deno.test("reapOrphanedWorkflowRuns: a step whose start was never saved becomes unknown", async () => {
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "running",
    startedAt: "2026-07-20T20:00:00.000Z",
    pid: 99999,
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt: "2026-07-20T20:00:00.000Z",
      steps: [{ stepName: "step1", status: "pending" }],
    }],
    tags: {},
  });
  await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    trackerReaped,
    unexpectedPidCheck,
  );
  assertEquals(run.tags["interrupt_reason"], "server_crash");
  assertEquals(run.unknownSteps(), ["step1"]);
});

Deno.test("reapOrphanedWorkflowRuns: legacy run with live PID is skipped", async () => {
  const run = makeRun({ pid: 42 });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    (_pid) => false,
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: legacy run with dead PID is interrupted", async () => {
  const run = makeRun({ pid: 99999 });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    (_pid) => true,
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

Deno.test("reapOrphanedWorkflowRuns: legacy run with no PID is interrupted", async () => {
  const run = makeRun();
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => {
      throw new Error("should not be called for undefined pid");
    },
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
});

Deno.test("reapOrphanedWorkflowRuns: skips run in terminal state", async () => {
  const run = makeRun({ status: "succeeded" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => true,
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "succeeded");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: mixed scenario with tracker and legacy runs", async () => {
  const trackedLive = makeRun({ pid: 100 });
  const trackedStale = makeRun({ pid: 200 });
  const legacyDeadPid = makeRun({ pid: 300 });
  const legacyNoPid = makeRun();
  const succeededRun = makeRun({ status: "succeeded" });
  const saved: string[] = [];

  const trackerMap = new Map<string, { status: string }>([
    [trackedLive.id, { status: "running" }],
    [trackedStale.id, { status: "failed" }],
  ]);

  const result = await reapOrphanedWorkflowRuns(
    [
      { run: trackedLive, workflowId: WORKFLOW_ID },
      { run: trackedStale, workflowId: WORKFLOW_ID },
      { run: legacyDeadPid, workflowId: WORKFLOW_ID },
      { run: legacyNoPid, workflowId: WORKFLOW_ID },
      { run: succeededRun, workflowId: WORKFLOW_ID },
    ],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    (runId) => trackerMap.get(runId) ?? null,
    (pid) => pid === 300,
  );
  assertEquals(result.reaped, 3);
  assertEquals(result.skipped, 1);
  assertEquals(trackedLive.status, "running");
  assertEquals(trackedStale.status, "interrupted");
  assertEquals(legacyDeadPid.status, "interrupted");
  assertEquals(legacyNoPid.status, "interrupted");
  assertEquals(succeededRun.status, "succeeded");
  assertEquals(saved.length, 3);
});

Deno.test("reapOrphanedWorkflowRuns: skips run with foreign instanceId when tracker miss", async () => {
  const run = makeRun({ pid: 42, instanceId: "remote-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => {
      throw new Error("should not check PID for foreign instance");
    },
    "local-1",
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: reaps run with matching instanceId when tracker miss and PID dead", async () => {
  const run = makeRun({ pid: 42, instanceId: "local-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    (_pid) => true,
    "local-1",
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

Deno.test("reapOrphanedWorkflowRuns: reaps run with no instanceId when tracker miss and PID dead", async () => {
  const run = makeRun({ pid: 42 });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    (_pid) => true,
    "local-1",
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

Deno.test("reapOrphanedWorkflowRuns: reaps foreign run when heartbeat lookup reports no heartbeat", async () => {
  const run = makeRun({ pid: 42, instanceId: "remote-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => {
      throw new Error("should not check PID for foreign instance");
    },
    "local-1",
    (_instanceId) => Promise.resolve(false),
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

Deno.test("reapOrphanedWorkflowRuns: skips foreign run when heartbeat lookup reports live heartbeat", async () => {
  const run = makeRun({ pid: 42, instanceId: "remote-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => {
      throw new Error("should not check PID for foreign instance");
    },
    "local-1",
    (_instanceId) => Promise.resolve(true),
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: in team mode, a running row an earlier instance left is judged by that instance (swamp-club#3962)", async () => {
  // A quick restart of the same checkout: the row was reopened as running
  // under the old instance id, which the record carries too.
  const run = makeRun({ pid: 42, instanceId: "old-instance" });
  const trackerOld = () => ({ status: "running", instanceId: "old-instance" });
  const onlyLeaderAlive = (id: string) => Promise.resolve(id === "new-leader");
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    trackerOld,
    unexpectedPidCheck,
    "new-leader",
    onlyLeaderAlive,
    { judgeForeignRows: true },
  );
  assertEquals(result.reaped, 1);
  assertEquals(run.status, "interrupted");
});

Deno.test("reapOrphanedWorkflowRuns: outside team mode, that row is trusted as before", async () => {
  const run = makeRun({ pid: 42, instanceId: "old-instance" });
  const trackerOld = () => ({ status: "running", instanceId: "old-instance" });
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    trackerOld,
    unexpectedPidCheck,
    "new-leader",
    () => Promise.resolve(false),
  );
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
});

Deno.test("reapOrphanedWorkflowRuns: in team mode, a run with no instance id keeps its pid check", async () => {
  // A run a CLI command started carries no serve instance id.
  const run = makeRun({ pid: 4242 });
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    noTracker,
    (pid) => pid !== 4242,
    "new-leader",
    () => Promise.resolve(false),
    { judgeForeignRows: true },
  );
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
});

Deno.test("reapOrphanedWorkflowRuns: skips foreign run when no heartbeat lookup provided", async () => {
  const run = makeRun({ pid: 42, instanceId: "remote-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    noTracker,
    () => {
      throw new Error("should not check PID for foreign instance");
    },
    "local-1",
    undefined,
  );
  assertEquals(result.reaped, 0);
  assertEquals(result.skipped, 1);
  assertEquals(run.status, "running");
  assertEquals(saved.length, 0);
});

Deno.test("reapOrphanedWorkflowRuns: reaps run with foreign instanceId when tracker reports stale", async () => {
  const run = makeRun({ pid: 42, instanceId: "remote-1" });
  const saved: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    trackerReaped,
    () => {
      throw new Error("should not check PID when tracker confirms stale");
    },
    "local-1",
  );
  assertEquals(result.reaped, 1);
  assertEquals(result.skipped, 0);
  assertEquals(run.status, "interrupted");
  assertEquals(saved.length, 1);
});

const HOST = "this-host";

function liveness(deadPids: number[] = []): OwnerLiveness {
  return { hostname: HOST, isDead: (pid) => deadPids.includes(pid) };
}

function trackerRow(
  runId: string,
  overrides: {
    status?: ActiveRunStatus;
    pid?: number;
    hostname?: string;
    instanceId?: string;
    heartbeatAt?: string;
  } = {},
): ActiveRun {
  const now = new Date().toISOString();
  return ActiveRun.fromData({
    id: runId,
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "test-workflow",
    pid: overrides.pid ?? 4242,
    hostname: overrides.hostname ?? HOST,
    startedAt: now,
    heartbeatAt: overrides.heartbeatAt ?? now,
    status: overrides.status ?? "running",
    initiatedBy: null,
    instanceId: overrides.instanceId,
  });
}

interface Recorded {
  saved: { runId: string; status: string }[];
  completed: { runId: string; status: ActiveRunStatus }[];
  writes: string[];
}

function stubs(stored: WorkflowRun[], rows: ActiveRun[]): {
  runRepo: WorkflowRunRepository;
  runTracker: RunTrackerRepository;
  recorded: Recorded;
} {
  const recorded: Recorded = { saved: [], completed: [], writes: [] };
  return {
    runRepo: {
      findById: (_wfId: WorkflowId, runId: WorkflowRunId) =>
        Promise.resolve(
          stored.find((r) => r.id === (runId as string)) ?? null,
        ),
      save: (_wfId: WorkflowId, run: WorkflowRun) => {
        recorded.saved.push({ runId: run.id, status: run.status });
        recorded.writes.push(`save:${run.status}`);
        return Promise.resolve();
      },
      findStepStarts: () => Promise.resolve([]),
    } as unknown as WorkflowRunRepository,
    runTracker: {
      findById: (runId: string) => rows.find((r) => r.id === runId) ?? null,
      findAll: () => rows,
      complete: (runId: string, status: ActiveRunStatus) => {
        recorded.completed.push({ runId, status });
        recorded.writes.push(`complete:${status}`);
      },
      markSettled: (_runId: string, reason: string) => {
        recorded.writes.push(`settled:${reason}`);
      },
    } as unknown as RunTrackerRepository,
    recorded,
  };
}

const GONE_NOW = Date.parse("2026-01-01T00:10:00.000Z");
const GONE_TTL_MS = 90_000;

function goneCheck(
  overrides: Partial<GoneInstanceCheck> & { deadPids?: number[] } = {},
): GoneInstanceCheck {
  return {
    liveness: { ...liveness(overrides.deadPids), instanceId: "self" },
    selfPid: 1,
    hasHeartbeat: () => false,
    staleTtlMs: GONE_TTL_MS,
    now: GONE_NOW,
    ...overrides,
  };
}

function rowAged(
  ageMs: number,
  overrides: Parameters<typeof trackerRow>[1] = {},
): ActiveRun {
  return trackerRow(crypto.randomUUID(), {
    instanceId: "old",
    heartbeatAt: new Date(GONE_NOW - ageMs).toISOString(),
    ...overrides,
  });
}

Deno.test("goneInstanceIds: a row on this host with a dead pid and no heartbeat marks its instance gone", () => {
  assertEquals(
    [...goneInstanceIds([rowAged(0)], goneCheck({ deadPids: [4242] }))],
    ["old"],
  );
});

Deno.test("goneInstanceIds: a row carrying the caller's own pid is judged on its age, not its pid", () => {
  // A live sibling container with the same hostname is pid 1 too.
  assertEquals(
    goneInstanceIds([rowAged(GONE_TTL_MS, { pid: 1 })], goneCheck()).size,
    0,
  );
  assertEquals(
    [...goneInstanceIds([rowAged(GONE_TTL_MS + 1, { pid: 1 })], goneCheck())],
    ["old"],
  );
});

Deno.test("goneInstanceIds: a row on this host with a live pid keeps its instance, whatever its age", () => {
  assertEquals(
    goneInstanceIds([rowAged(GONE_TTL_MS * 10)], goneCheck()).size,
    0,
  );
});

Deno.test("goneInstanceIds: a row owned on another host waits out the stale ttl", () => {
  const check = goneCheck({ deadPids: [4242] });
  assertEquals(
    goneInstanceIds(
      [rowAged(GONE_TTL_MS, { hostname: "other-host" })],
      check,
    ).size,
    0,
  );
  assertEquals(
    [...goneInstanceIds(
      [rowAged(GONE_TTL_MS + 1, { hostname: "other-host" })],
      check,
    )],
    ["old"],
  );
});

Deno.test("goneInstanceIds: an instance with a heartbeat, the caller's own rows and rows with no instance id are never gone", () => {
  const check = goneCheck({
    deadPids: [4242],
    hasHeartbeat: (id) => id === "beating",
  });
  const rows = [
    rowAged(0, { instanceId: "beating" }),
    rowAged(0, { instanceId: "self" }),
    rowAged(0, { instanceId: undefined }),
  ];
  assertEquals(goneInstanceIds(rows, check).size, 0);
});

Deno.test("goneInstanceIds: one live row keeps the whole instance, in either order", () => {
  const dead = rowAged(0, { pid: 4242 });
  const alive = rowAged(0, { pid: 7 });
  const check = goneCheck({ deadPids: [4242] });
  assertEquals(goneInstanceIds([dead, alive], check).size, 0);
  assertEquals(goneInstanceIds([alive, dead], check).size, 0);
});

Deno.test("goneInstanceIds: rows that are not running are ignored", () => {
  assertEquals(
    goneInstanceIds(
      [rowAged(0, { status: "suspended" })],
      goneCheck({ deadPids: [4242] }),
    ).size,
    0,
  );
});

Deno.test("trackerShowsDeadOwner: only a local running or interrupted row with a dead pid counts", () => {
  const id = crypto.randomUUID();
  const check = liveness([4242]);
  assertEquals(trackerShowsDeadOwner(null, check), false);
  assertEquals(
    trackerShowsDeadOwner(trackerRow(id, { status: "interrupted" }), check),
    true,
  );
  assertEquals(trackerShowsDeadOwner(trackerRow(id), check), true);
  assertEquals(
    trackerShowsDeadOwner(trackerRow(id, { pid: 7 }), check),
    false,
  );
  // Reaped on heartbeat age by another serve instance on this host, while
  // its owner is still alive: the pid decides, not the status.
  assertEquals(
    trackerShowsDeadOwner(
      trackerRow(id, { pid: 7, status: "interrupted" }),
      check,
    ),
    false,
  );
  assertEquals(
    trackerShowsDeadOwner(trackerRow(id, { hostname: "other-host" }), check),
    false,
  );
  // Another host's row is reaped on heartbeat age alone, never a pid check.
  assertEquals(
    trackerShowsDeadOwner(
      trackerRow(id, { hostname: "other-host", status: "interrupted" }),
      check,
    ),
    false,
  );
  for (
    const status of [
      "completed",
      "failed",
      "cancelled",
      "suspended",
    ] as ActiveRunStatus[]
  ) {
    assertEquals(
      trackerShowsDeadOwner(trackerRow(id, { status }), check),
      false,
      `${status} row is settled by its owner`,
    );
  }
});

Deno.test("trackerShowsDeadOwner: a serve instance id decides locality when both sides have one", () => {
  const id = crypto.randomUUID();
  const own = { ...liveness([4242]), instanceId: "inst-a" };
  assertEquals(
    trackerShowsDeadOwner(
      trackerRow(id, { hostname: "other-host", instanceId: "inst-a" }),
      own,
    ),
    true,
  );
  assertEquals(
    trackerShowsDeadOwner(trackerRow(id, { instanceId: "inst-b" }), own),
    false,
  );
});

Deno.test("runHasDeadOwner: needs a tracker row and the same owner pid", () => {
  const run = makeRun({ pid: 4242 });
  const check = liveness([4242]);
  const none = stubs([], []);
  assertEquals(runHasDeadOwner(run, none.runTracker, check), false);

  const same = stubs([], [trackerRow(run.id, { pid: 4242 })]);
  assertEquals(runHasDeadOwner(run, same.runTracker, check), true);

  const reaped = stubs([], [
    trackerRow(run.id, { pid: 999, status: "interrupted" }),
  ]);
  assertEquals(runHasDeadOwner(run, reaped.runTracker, check), false);

  const done = makeRun({ pid: 4242, status: "succeeded" });
  const doneRows = stubs([], [trackerRow(done.id, { pid: 4242 })]);
  assertEquals(runHasDeadOwner(done, doneRows.runTracker, check), false);
});

Deno.test("settleDeadOwnerRun: interrupts a running run whose local owner is dead", async () => {
  const run = makeRun({ pid: 4242 });
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242 })],
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness([4242]),
    noOutputs,
  );

  assertEquals(settled, true);
  assertEquals(run.status, "interrupted");
  assertEquals(run.tags["interrupt_reason"], "owner_process_dead");
  assertEquals(run.jobs[0].status, "unknown");
  assertEquals(run.jobs[0].steps[0].status, "unknown");
  assertEquals(recorded.saved, [{ runId: run.id, status: "interrupted" }]);
  assertEquals(recorded.completed, [{ runId: run.id, status: "interrupted" }]);
  // The row is marked settled only once the record is saved.
  assertEquals(recorded.writes, [
    "complete:interrupted",
    "save:interrupted",
    "settled:owner_process_dead",
  ]);
});

Deno.test("settleDeadOwnerRun: a step whose start was never saved becomes unknown, not pending", async () => {
  // as an older swamp left it: the job is running, its in-flight step still
  // reads pending
  const run = WorkflowRun.fromData({
    id: crypto.randomUUID(),
    workflowId: WORKFLOW_ID,
    workflowName: "test-workflow",
    status: "running",
    startedAt: "2026-07-20T20:00:00.000Z",
    pid: 4242,
    jobs: [{
      jobName: "main",
      status: "running",
      startedAt: "2026-07-20T20:00:00.000Z",
      steps: [
        {
          stepName: "fast",
          status: "succeeded",
          startedAt: "2026-07-20T20:00:00.000Z",
        },
        { stepName: "slow", status: "pending" },
      ],
    }],
    tags: {},
  });
  const { runRepo, runTracker } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242 })],
  );

  await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness([4242]),
    noOutputs,
  );

  assertEquals(run.unknownSteps(), ["slow"]);
});

Deno.test("settleDeadOwnerRun: leaves the row unsettled when saving the record fails", async () => {
  const run = makeRun({ pid: 4242 });
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242 })],
  );
  runRepo.save = () => Promise.reject(new Error("disk full"));

  await assertRejects(
    () =>
      settleDeadOwnerRun(
        runRepo,
        runTracker,
        WORKFLOW_ID,
        run.id,
        liveness([4242]),
        noOutputs,
      ),
    Error,
    "disk full",
  );
  assertEquals(recorded.writes, ["complete:interrupted"]);
});

Deno.test("settleDeadOwnerRun: interrupts a running run whose tracker row was already reaped", async () => {
  const run = makeRun({ pid: 4242 });
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242, status: "interrupted" })],
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness([4242]),
    noOutputs,
  );

  assertEquals(settled, true);
  assertEquals(run.status, "interrupted");
  assertEquals(recorded.saved.length, 1);
});

Deno.test("settleDeadOwnerRun: leaves a running run whose interrupted row's owner is still alive", async () => {
  // Another serve instance on this host reaped the row on heartbeat age
  // alone (a stalled event loop), while its owner is still executing.
  const run = makeRun({ pid: 4242 });
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242, status: "interrupted" })],
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness(),
    noOutputs,
  );

  assertEquals(settled, false);
  assertEquals(run.status, "running");
  assertEquals(recorded.saved, []);
  assertEquals(recorded.completed, []);
});

Deno.test("settleDeadOwnerRun: leaves a run whose owner is alive, remote or untracked", async () => {
  const alive = makeRun({ pid: 4242 });
  const remote = makeRun({ pid: 4242 });
  const untracked = makeRun({ pid: 4242 });
  const { runRepo, runTracker, recorded } = stubs(
    [alive, remote, untracked],
    [
      trackerRow(alive.id, { pid: 4242 }),
      trackerRow(remote.id, { pid: 4242, hostname: "other-host" }),
    ],
  );

  for (
    const [run, dead] of [[alive, []], [remote, [4242]], [untracked, [
      4242,
    ]]] as [WorkflowRun, number[]][]
  ) {
    const settled = await settleDeadOwnerRun(
      runRepo,
      runTracker,
      WORKFLOW_ID,
      run.id,
      liveness(dead),
      noOutputs,
    );
    assertEquals(settled, false);
    assertEquals(run.status, "running");
  }
  assertEquals(recorded.saved, []);
  assertEquals(recorded.completed, []);
});

Deno.test("settleDeadOwnerRun: never overwrites a run its owner finished after the tracker row was read", async () => {
  // The listed copy is stale; the stored record is what the owner saved
  // last. The tracker row says completed, so it is not trusted either.
  const finished = makeRun({ pid: 4242, status: "succeeded" });
  const { runRepo, runTracker, recorded } = stubs(
    [finished],
    [trackerRow(finished.id, { pid: 4242, status: "completed" })],
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    finished.id,
    liveness([4242]),
    noOutputs,
  );

  assertEquals(settled, false);
  assertEquals(finished.status, "succeeded");
  assertEquals(recorded.saved, []);
  assertEquals(recorded.completed, []);
});

Deno.test("settleDeadOwnerRun: leaves a run another process took over", async () => {
  // The tracker row still names the dead pid, but the stored record now
  // belongs to a newer owner.
  const taken = makeRun({ pid: 5151 });
  const { runRepo, runTracker, recorded } = stubs(
    [taken],
    [trackerRow(taken.id, { pid: 4242 })],
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    taken.id,
    liveness([4242]),
    noOutputs,
  );

  assertEquals(settled, false);
  assertEquals(taken.status, "running");
  assertEquals(recorded.saved, []);
});

const MODEL_TYPE = "command/shell";

function methodRow(
  overrides: {
    id?: string;
    status?: ActiveRunStatus;
    pid?: number;
    hostname?: string;
    methodName?: string;
    settled?: boolean;
  } = {},
): ActiveRun {
  const now = new Date().toISOString();
  return ActiveRun.fromData({
    id: overrides.id ?? crypto.randomUUID(),
    runKind: "model_method",
    modelType: MODEL_TYPE,
    methodName: overrides.methodName ?? "execute",
    workflowName: null,
    pid: overrides.pid ?? 4242,
    hostname: overrides.hostname ?? HOST,
    startedAt: now,
    heartbeatAt: now,
    status: overrides.status ?? "running",
    initiatedBy: null,
    settled: overrides.settled,
  });
}

function runningOutput(row: ActiveRun, pid = row.pid): ModelOutput {
  const output = ModelOutput.fromData({
    id: row.id,
    definitionId: createDefinitionId(crypto.randomUUID()),
    methodName: row.methodName!,
    status: "pending",
    startedAt: new Date().toISOString(),
    retryCount: 0,
    provenance: {
      definitionHash: "abc",
      modelVersion: "1",
      triggeredBy: "workflow",
    },
    artifacts: { dataArtifacts: [] },
  });
  output.markRunning(pid);
  return output;
}

function outputStub(outputs: ModelOutput[], writes: string[] = []): {
  outputRepo: MethodRunOutputs;
  reads: string[];
} {
  const reads: string[] = [];
  return {
    outputRepo: {
      findAllGlobalSince: () => Promise.resolve([]),
      findByIds: (type: ModelType, method: string, ids) => {
        reads.push(`${type.normalized}:${method}`);
        return Promise.resolve(
          new Map(
            outputs.filter((o) => ids.has(o.id)).map((o) => [o.id, o]),
          ),
        );
      },
      save: (_type: ModelType, _method: string, output: ModelOutput) => {
        writes.push(`save-output:${output.status}`);
        return Promise.resolve();
      },
    },
    reads,
  };
}

Deno.test("matchMethodRunOutputs: only an output still running under the row's pid needs settling", async () => {
  const same = methodRow();
  const other = methodRow();
  const finished = methodRow();
  const missing = methodRow();
  const noPid = methodRow();
  const done = runningOutput(finished);
  done.markSucceeded();
  const { outputRepo, reads } = outputStub([
    runningOutput(same),
    runningOutput(other, 5151),
    done,
    runningOutput(noPid, undefined as unknown as number),
  ]);

  const { running, done: settled } = await matchMethodRunOutputs(
    outputRepo,
    [same, other, finished, missing, noPid],
  );

  assertEquals(running.map((r) => r.row.id).sort(), [same.id, noPid.id].sort());
  assertEquals(
    settled.map((r) => r.id).sort(),
    [other.id, finished.id, missing.id].sort(),
  );
  // One read for the model type and method all five rows share.
  assertEquals(reads, [`${MODEL_TYPE}:execute`]);
});

Deno.test("matchMethodRunOutputs: a row that cannot name an output is never looked up", async () => {
  const escaping = methodRow({ methodName: "../../etc" });
  const nested = methodRow({ methodName: "a/b" });
  const workflow = trackerRow(crypto.randomUUID());
  const { outputRepo, reads } = outputStub([]);

  const { running, done } = await matchMethodRunOutputs(outputRepo, [
    escaping,
    nested,
    workflow,
  ]);

  assertEquals(running, []);
  assertEquals(done.length, 3);
  assertEquals(reads, []);
});

Deno.test("settleDeadOwnerMethodRuns: cancels a dead owner's running output, then settles its row", async () => {
  const row = methodRow();
  const output = runningOutput(row);
  const { runTracker, recorded } = stubs([], [row]);
  const { outputRepo } = outputStub([output], recorded.writes);

  const settled = await settleDeadOwnerMethodRuns(
    outputRepo,
    runTracker,
    liveness([4242]),
  );

  assertEquals(settled.running.map((s) => s.row.id), [row.id]);
  assertEquals(output.status, "cancelled");
  assertEquals(output.completedAt !== undefined, true);
  assertEquals(output.error?.message, ownerExitedReason(4242));
  // The row is marked settled only once the output is saved.
  assertEquals(recorded.writes, [
    "complete:interrupted",
    "save-output:cancelled",
    "settled:owner_process_dead",
  ]);
});

Deno.test("settleDeadOwnerMethodRuns: leaves rows whose owner is alive, remote, or another pid", async () => {
  const alive = methodRow({ pid: 7 });
  const remote = methodRow({ hostname: "other-host" });
  const otherPid = methodRow({ pid: 5151 });
  const outputs = [
    runningOutput(alive),
    runningOutput(remote),
    runningOutput(otherPid),
  ];
  const { runTracker, recorded } = stubs([], [alive, remote, otherPid]);
  const { outputRepo } = outputStub(outputs, recorded.writes);

  const settled = await settleDeadOwnerMethodRuns(
    outputRepo,
    runTracker,
    liveness([4242, 5151]),
    4242,
  );

  assertEquals(settled, { running: [], nested: [], nestedErrors: [] });
  assertEquals(outputs.map((o) => o.status), ["running", "running", "running"]);
  assertEquals(recorded.writes, []);
});

Deno.test("settleDeadOwnerMethodRuns: settles a dead owner's row with no output left to settle", async () => {
  const missing = methodRow({ status: "interrupted" });
  const finished = methodRow();
  const done = runningOutput(finished);
  done.markFailed({ message: "boom" });
  const { runTracker, recorded } = stubs([], [missing, finished]);
  const { outputRepo } = outputStub([done], recorded.writes);

  const settled = await settleDeadOwnerMethodRuns(
    outputRepo,
    runTracker,
    liveness([4242]),
  );

  assertEquals(settled, { running: [], nested: [], nestedErrors: [] });
  assertEquals(done.status, "failed");
  // rows settle only after the sweep of their nested runs
  assertEquals(recorded.writes, [
    "complete:interrupted",
    "complete:interrupted",
    "settled:record_settled",
    "settled:record_settled",
  ]);
});

Deno.test("settleDeadOwnerMethodRuns: leaves the row unsettled when saving the output fails", async () => {
  const row = methodRow();
  const { runTracker, recorded } = stubs([], [row]);
  const outputRepo: MethodRunOutputs = {
    findAllGlobalSince: () => Promise.resolve([]),
    findByIds: () => Promise.resolve(new Map([[row.id, runningOutput(row)]])),
    save: () => Promise.reject(new Error("disk full")),
  };

  await assertRejects(
    () => settleDeadOwnerMethodRuns(outputRepo, runTracker, liveness([4242])),
    Error,
    "disk full",
  );
  assertEquals(recorded.writes, ["complete:interrupted"]);
});

Deno.test("findDeadOwnerMethodRuns: reports without writing", async () => {
  const row = methodRow();
  const output = runningOutput(row);
  const { runTracker, recorded } = stubs([], [row]);
  const { outputRepo } = outputStub([output], recorded.writes);

  const { running } = await findDeadOwnerMethodRuns(
    outputRepo,
    runTracker,
    liveness([4242]),
  );

  assertEquals(running.map((r) => r.row.id), [row.id]);
  assertEquals(output.status, "running");
  assertEquals(recorded.writes, []);
});

Deno.test("settleDeadOwnerRun: settles the method runs its dead owner left running", async () => {
  const run = makeRun({ pid: 4242 });
  const step = methodRow();
  const stranger = methodRow({ pid: 5151 });
  const stepOutput = runningOutput(step);
  const strangerOutput = runningOutput(stranger);
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242 }), step, stranger],
  );
  const { outputRepo } = outputStub(
    [stepOutput, strangerOutput],
    recorded.writes,
  );

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness([4242, 5151]),
    outputRepo,
  );

  assertEquals(settled, true);
  assertEquals(stepOutput.status, "cancelled");
  // Only the dead owner's own method runs; another dead pid waits for doctor.
  assertEquals(strangerOutput.status, "running");
  assertEquals(recorded.writes, [
    "complete:interrupted",
    "save:interrupted",
    "settled:owner_process_dead",
    "complete:interrupted",
    "save-output:cancelled",
    "settled:owner_process_dead",
  ]);
});

Deno.test("findDeadOwnerMethodRuns: a row already settled is not read again", async () => {
  const settled = methodRow({ status: "interrupted", settled: true });
  const { runTracker } = stubs([], [settled]);
  const { outputRepo, reads } = outputStub([runningOutput(settled)]);

  const { running, done } = await findDeadOwnerMethodRuns(
    outputRepo,
    runTracker,
    liveness([4242]),
  );

  assertEquals(running, []);
  assertEquals(done, []);
  assertEquals(reads, []);
});

Deno.test("settleDeadOwnerRun: a method-run settlement failure does not fail the settled run", async () => {
  const run = makeRun({ pid: 4242 });
  const step = methodRow();
  const { runRepo, runTracker, recorded } = stubs(
    [run],
    [trackerRow(run.id, { pid: 4242 }), step],
  );
  const outputRepo: MethodRunOutputs = {
    findAllGlobalSince: () => Promise.resolve([]),
    findByIds: () => Promise.reject(new Error("permission denied")),
    save: () => Promise.reject(new Error("unexpected output save")),
  };

  const settled = await settleDeadOwnerRun(
    runRepo,
    runTracker,
    WORKFLOW_ID,
    run.id,
    liveness([4242]),
    outputRepo,
  );

  assertEquals(settled, true);
  assertEquals(run.status, "interrupted");
  // The step's row is left unsettled for run doctor.
  assertEquals(recorded.writes, [
    "complete:interrupted",
    "save:interrupted",
    "settled:owner_process_dead",
  ]);
});

Deno.test("cancelOrphanedMethodRuns: collects a failed save instead of throwing", async () => {
  const ok = methodRow();
  const bad = methodRow();
  const finished = methodRow();
  const done = runningOutput(finished);
  done.markSucceeded();
  const outputs = [runningOutput(ok), runningOutput(bad), done];
  const outputRepo: MethodRunOutputs = {
    findAllGlobalSince: () => Promise.resolve([]),
    findByIds: (_type, _method, ids) =>
      Promise.resolve(
        new Map(outputs.filter((o) => ids.has(o.id)).map((o) => [o.id, o])),
      ),
    save: (_type, _method, output) =>
      output.id === bad.id
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve(),
  };

  const { closed, failed, errors } = await cancelOrphanedMethodRuns(
    outputRepo,
    [ok, bad, finished],
    "stopped",
  );

  assertEquals(closed.map((r) => r.id).sort(), [ok.id, finished.id].sort());
  assertEquals(failed.map((r) => r.id), [bad.id]);
  assertEquals(errors.length, 1);
});

Deno.test("cancelOrphanedMethodRuns: a failed read leaves every row failed", async () => {
  const row = methodRow();
  const { failed, closed } = await cancelOrphanedMethodRuns(
    {
      findAllGlobalSince: () => Promise.resolve([]),
      findByIds: () => Promise.reject(new Error("permission denied")),
      save: () => Promise.resolve(),
    },
    [row],
    "stopped",
  );
  assertEquals(closed, []);
  assertEquals(failed.map((r) => r.id), [row.id]);
});

const NAMED_WORKFLOW = "11111111-1111-4111-8111-111111111111" as WorkflowId;
const OTHER_WORKFLOW = "22222222-2222-4222-8222-222222222222" as WorkflowId;

function recordFinder(
  byWorkflow: Map<WorkflowId, WorkflowRun[]>,
  failing: string[] = [],
) {
  const reads: string[] = [];
  const find = runRecordFinder(
    {
      findById: (workflowId, runId) => {
        reads.push(`${workflowId}:${runId}`);
        if (failing.includes(runId)) {
          return Promise.reject(new Error("permission denied"));
        }
        return Promise.resolve(
          byWorkflow.get(workflowId)?.find((r) => r.id === runId) ?? null,
        );
      },
      listWorkflowIds: () => Promise.resolve([...byWorkflow.keys()]),
    },
    {
      findByName: (name: string) =>
        Promise.resolve(
          name === "test-workflow"
            ? { id: NAMED_WORKFLOW } as unknown as Workflow
            : null,
        ),
    },
  );
  return { find, reads };
}

Deno.test("runRecordFinder: finds a record under the row's workflow without listing others", async () => {
  const run = makeRun();
  const { find, reads } = recordFinder(
    new Map([[NAMED_WORKFLOW, [run]], [OTHER_WORKFLOW, []]]),
  );

  const found = await find(trackerRow(run.id));

  assertEquals(found?.workflowId, NAMED_WORKFLOW);
  assertEquals(reads, [`${NAMED_WORKFLOW}:${run.id}`]);
});

Deno.test("runRecordFinder: finds a renamed workflow's record by run id", async () => {
  const run = makeRun();
  const { find } = recordFinder(
    new Map([[NAMED_WORKFLOW, []], [OTHER_WORKFLOW, [run]]]),
  );

  const found = await find(trackerRow(run.id));

  assertEquals(found?.workflowId, OTHER_WORKFLOW);
  assertEquals(found?.run.id, run.id);
});

Deno.test("runRecordFinder: null when no workflow stores the record", async () => {
  const { find } = recordFinder(
    new Map([[NAMED_WORKFLOW, []], [OTHER_WORKFLOW, []]]),
  );

  assertEquals(await find(trackerRow(crypto.randomUUID())), null);
});

Deno.test("settleInterruptedWorkflowRows: settles rows whose record finished or is gone, and nothing else", async () => {
  const finished = makeRun();
  finished.interrupt("server_crash");
  const renamed = makeRun();
  renamed.interrupt("server_shutdown");
  const running = makeRun();
  const goneId = crypto.randomUUID();
  const unreadableId = crypto.randomUUID();
  const alreadySettled = ActiveRun.fromData({
    ...trackerRow(crypto.randomUUID(), { status: "interrupted" }).toData(),
    settled: true,
  });
  const rows = [
    trackerRow(finished.id, { status: "interrupted" }),
    trackerRow(renamed.id, { status: "interrupted" }),
    trackerRow(running.id, { status: "interrupted" }),
    trackerRow(goneId, { status: "interrupted" }),
    trackerRow(unreadableId, { status: "interrupted" }),
    trackerRow(crypto.randomUUID(), { status: "running" }),
    trackerRow(crypto.randomUUID(), { status: "completed" }),
    alreadySettled,
  ];
  const marked: [string, string][] = [];
  const runTracker = {
    findAll: () => rows,
    markSettled: (runId: string, reason: string) => {
      marked.push([runId, reason]);
    },
  } as unknown as RunTrackerRepository;
  const { find } = recordFinder(
    new Map([
      [NAMED_WORKFLOW, [finished, running]],
      [OTHER_WORKFLOW, [renamed]],
    ]),
    [unreadableId],
  );

  const settled = await settleInterruptedWorkflowRows(runTracker, find);

  assertEquals(settled, 3);
  assertEquals(marked, [
    [finished.id, "record_settled"],
    [renamed.id, "record_settled"],
    [goneId, "record_missing"],
  ]);
});

Deno.test("suspendedRunOwnerStillRuns: true only while a live local owner's tracker row still says running", () => {
  const run = makeRun({ pid: 4242, status: "suspended" });
  const alive = liveness();
  const dead = liveness([4242]);

  const midLevel = stubs([], [trackerRow(run.id, { pid: 4242 })]);
  assertEquals(
    suspendedRunOwnerStillRuns(run, midLevel.runTracker, alive),
    true,
  );
  assertEquals(
    suspendedRunOwnerStillRuns(run, midLevel.runTracker, dead),
    false,
  );

  const drained = stubs([], [
    trackerRow(run.id, { pid: 4242, status: "suspended" }),
  ]);
  assertEquals(
    suspendedRunOwnerStillRuns(run, drained.runTracker, alive),
    false,
  );

  assertEquals(
    suspendedRunOwnerStillRuns(run, stubs([], []).runTracker, alive),
    false,
  );

  // An owner on another host cannot be checked, so it is not judged.
  const elsewhere = stubs([], [
    trackerRow(run.id, { pid: 4242, hostname: "other-host" }),
  ]);
  assertEquals(
    suspendedRunOwnerStillRuns(run, elsewhere.runTracker, alive),
    false,
  );

  const running = makeRun({ pid: 4242 });
  const runningRows = stubs([], [trackerRow(running.id, { pid: 4242 })]);
  assertEquals(
    suspendedRunOwnerStillRuns(running, runningRows.runTracker, alive),
    false,
  );
});

Deno.test("reapOrphanedWorkflowRuns: a run another instance took over is not judged by this tracker's row (swamp-club#3958)", async () => {
  // Shutdown settled the local row as interrupted; a peer then resumed the
  // run, and the boot pull brought in its live record.
  const run = makeRun({ instanceId: "peer-instance" });
  const saved: string[] = [];
  const lookups: string[] = [];
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    (_wid, r) => {
      saved.push(r.id);
      return Promise.resolve();
    },
    noStepStarts,
    () => ({ status: "interrupted", instanceId: "previous-instance" }),
    unexpectedPidCheck,
    "restarted-instance",
    (id) => {
      lookups.push(id);
      return Promise.resolve(true);
    },
  );
  assertEquals(result, { reaped: 0, skipped: 1 });
  assertEquals(run.status, "running");
  assertEquals(saved, []);
  assertEquals(lookups, ["peer-instance"]);
});

Deno.test("reapOrphanedWorkflowRuns: a run taken over by an instance that is gone is reaped", async () => {
  const run = makeRun({ instanceId: "peer-instance" });
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    () => ({ status: "running", instanceId: "previous-instance" }),
    unexpectedPidCheck,
    "restarted-instance",
    () => Promise.resolve(false),
  );
  assertEquals(result, { reaped: 1, skipped: 0 });
  assertEquals(run.status, "interrupted");
});

Deno.test("reapOrphanedWorkflowRuns: a row of the instance the record names is still trusted", async () => {
  const run = makeRun({ instanceId: "previous-instance" });
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    () => ({ status: "interrupted", instanceId: "previous-instance" }),
    unexpectedPidCheck,
    "restarted-instance",
    () => {
      throw new Error("the tracker row decides");
    },
  );
  assertEquals(result, { reaped: 1, skipped: 0 });
});

Deno.test("reapOrphanedWorkflowRuns: without heartbeats to judge a taken-over run by, the tracker row decides", async () => {
  const run = makeRun({ instanceId: "other-instance" });
  const result = await reapOrphanedWorkflowRuns(
    [{ run, workflowId: WORKFLOW_ID }],
    () => Promise.resolve(),
    noStepStarts,
    () => ({ status: "interrupted", instanceId: "previous-instance" }),
    unexpectedPidCheck,
    "restarted-instance",
  );
  assertEquals(result, { reaped: 1, skipped: 0 });
  assertEquals(run.status, "interrupted");
});

Deno.test("rowOwnerGone: a liveness that judges rows decides, else the pid alone does", () => {
  const row = trackerRow(crypto.randomUUID(), { pid: 7 });
  assertEquals(rowOwnerGone(row, liveness([7])), true);
  assertEquals(rowOwnerGone(row, liveness([])), false);
  assertEquals(
    rowOwnerGone(row, { ...liveness([]), ownerGone: () => true }),
    true,
  );
  assertEquals(
    rowOwnerGone(row, { ...liveness([7]), ownerGone: () => false }),
    false,
  );
});

Deno.test("trackerShowsDeadOwner: a live pid a later process holds shows a dead owner when the liveness judges rows", () => {
  const row = trackerRow(crypto.randomUUID(), { pid: 7 });
  const reused = { ...liveness([]), ownerGone: () => true };
  assertEquals(trackerShowsDeadOwner(row, liveness([])), false);
  assertEquals(trackerShowsDeadOwner(row, reused), true);
});

Deno.test("goneInstanceIds: a row whose pid a later process holds marks its instance gone, the caller's own pid still waits out the ttl", () => {
  const reused = goneCheck({
    liveness: {
      ...liveness([]),
      instanceId: "self",
      ownerGone: (row) => row.pid === 4242,
    },
  });
  assertEquals([...goneInstanceIds([rowAged(0)], reused)], ["old"]);
  assertEquals(
    goneInstanceIds([rowAged(GONE_TTL_MS, { pid: 1 })], reused).size,
    0,
  );
});

Deno.test("cancelOrphanedMethodRuns: a run whose behavior lock another process holds is deferred, unsaved; one settled meanwhile is left as it is", async () => {
  const held = methodRow();
  const settledMeanwhile = methodRow();
  const outputs = [runningOutput(held), runningOutput(settledMeanwhile)];
  const saved: string[] = [];
  const outputRepo: MethodRunOutputs = {
    findAllGlobalSince: () => Promise.resolve([]),
    findByIds: (_type, _method, ids) =>
      Promise.resolve(
        new Map(outputs.filter((o) => ids.has(o.id)).map((o) => [o.id, o])),
      ),
    save: (_type, _method, output) => {
      saved.push(output.id);
      return Promise.resolve();
    },
  };
  let calls = 0;
  let released = 0;
  const { closed, deferred, failed } = await cancelOrphanedMethodRuns(
    outputRepo,
    [held, settledMeanwhile],
    "stopped",
    () => {
      // the first run's behavior is held elsewhere
      if (calls++ === 0) return Promise.resolve(null);
      // another checkout settled the second after the canceller first read it
      outputs[1].markSucceeded();
      return Promise.resolve({
        release: () => {
          released++;
          return Promise.resolve();
        },
      });
    },
  );
  assertEquals(deferred.map((r) => r.id), [held.id]);
  assertEquals(failed, []);
  assertEquals(saved, [], "nothing is overwritten");
  assertEquals(outputs[0].status, "running", "the deferred run stays running");
  assertEquals(closed.map((r) => r.id), [settledMeanwhile.id]);
  assertEquals(released, 1);
});

const NESTED_TYPE = ModelType.create("test/nested-target");

function nestedOutput(parentId: string, pid: number): ModelOutput {
  const output = ModelOutput.create({
    definitionId: createDefinitionId(crypto.randomUUID()),
    methodName: "check",
    provenance: {
      definitionHash: "abc",
      modelVersion: "1",
      triggeredBy: "model",
      parentOutputId: parentId,
    },
  });
  output.markRunning(pid);
  return output;
}

function nestedStore(
  parents: ModelOutput[],
  nested: ModelOutput[],
  failSave: ReadonlySet<string> = new Set(),
): { outputRepo: MethodRunOutputs; saved: string[]; scans: number[] } {
  const saved: string[] = [];
  const scans: number[] = [];
  const parentType = ModelType.create(MODEL_TYPE);
  const all = [
    ...parents.map((output) => ({
      type: parentType,
      method: "execute",
      output,
    })),
    ...nested.map((output) => ({ type: NESTED_TYPE, method: "check", output })),
  ];
  return {
    outputRepo: {
      findAllGlobalSince: (cutoff: Date) => {
        scans.push(cutoff.getTime());
        return Promise.resolve(
          all.filter(({ output }) => output.startedAt >= cutoff).map((
            { type, method, output },
          ) => ({ type, method, output: outputSummaryOf(output) })),
        );
      },
      findByIds: (type: ModelType, method: string, ids) =>
        Promise.resolve(
          new Map(
            all.filter((entry) =>
              entry.type.normalized === type.normalized &&
              entry.method === method && ids.has(entry.output.id)
            ).map(({ output }) => [output.id, output]),
          ),
        ),
      save: (_type: ModelType, _method: string, output: ModelOutput) => {
        if (failSave.has(output.id)) {
          return Promise.reject(new Error("disk full"));
        }
        saved.push(output.id);
        return Promise.resolve();
      },
    },
    saved,
    scans,
  };
}

Deno.test("settleDeadOwnerMethodRuns: cancels the running nested chain under a dead run, never one under another pid", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const child = nestedOutput(row.id, 4242);
  const grandchild = nestedOutput(child.id, 4242);
  const otherPid = nestedOutput(row.id, 5151);
  const unlinked = nestedOutput(crypto.randomUUID(), 4242);
  const { runTracker } = stubs([], [row]);
  const { outputRepo, saved } = nestedStore(
    [parent],
    [grandchild, child, otherPid, unlinked],
  );

  await settleDeadOwnerMethodRuns(outputRepo, runTracker, liveness([4242]));

  assertEquals(parent.status, "cancelled");
  assertEquals(child.status, "cancelled");
  assertEquals(grandchild.status, "cancelled");
  assertEquals(otherPid.status, "running");
  assertEquals(unlinked.status, "running");
  assertEquals(new Set(saved), new Set([parent.id, child.id, grandchild.id]));
});

Deno.test("settleDeadOwnerMethodRuns: sweeps the nested runs of a parent whose record was already settled", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  parent.markFailed({ message: "boom" });
  const child = nestedOutput(row.id, 4242);
  const { runTracker } = stubs([], [row]);
  const { outputRepo } = nestedStore([parent], [child]);

  await settleDeadOwnerMethodRuns(outputRepo, runTracker, liveness([4242]));

  assertEquals(parent.status, "failed");
  assertEquals(child.status, "cancelled");
});

Deno.test("cancelOrphanedMethodRuns: a nested run whose behavior another process holds keeps its parent's row deferred", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const child = nestedOutput(row.id, 4242);
  const grandchild = nestedOutput(child.id, 4242);
  const { outputRepo } = nestedStore([parent], [child, grandchild]);
  const released: string[] = [];

  const result = await cancelOrphanedMethodRuns(
    outputRepo,
    [row],
    "stopped",
    (type, modelId) =>
      Promise.resolve(
        type.normalized === NESTED_TYPE.normalized
          ? null
          : { release: () => Promise.resolve(void released.push(modelId)) },
      ),
  );

  assertEquals(parent.status, "cancelled");
  assertEquals(child.status, "running");
  assertEquals(grandchild.status, "running");
  assertEquals(result.closed, []);
  assertEquals(result.deferred.map((r) => r.id), [row.id]);
  assertEquals(released, [parent.definitionId]);
});

Deno.test("cancelOrphanedMethodRuns: a nested run is settled under its own behavior's lock", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const child = nestedOutput(row.id, 4242);
  const { outputRepo } = nestedStore([parent], [child]);
  const locked: string[] = [];

  const result = await cancelOrphanedMethodRuns(
    outputRepo,
    [row],
    "stopped",
    (_type, modelId) => {
      locked.push(modelId);
      return Promise.resolve({ release: () => Promise.resolve() });
    },
  );

  assertEquals(child.status, "cancelled");
  assertEquals(locked, [parent.definitionId, child.definitionId]);
  assertEquals(result.closed.map((r) => r.id), [row.id]);
  assertEquals(result.deferred, []);
});

Deno.test("settleOrphanedNestedRuns: a nested record that cannot be saved does not stop the chain below it, and keeps the parent open", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const child = nestedOutput(row.id, 4242);
  const grandchild = nestedOutput(child.id, 4242);
  const { outputRepo, saved } = nestedStore(
    [parent],
    [child, grandchild],
    new Set([child.id]),
  );

  const result = await settleOrphanedNestedRuns(
    outputRepo,
    [row],
    () => "stopped",
  );

  assertEquals(saved, [grandchild.id]);
  assertEquals(result.settled.map((o) => o.output.id), [grandchild.id]);
  assertEquals([...result.unfinished], [row.id]);
  assertEquals(result.deferred.size, 0);
});

Deno.test("settleOrphanedNestedRuns: no parents means no scan", async () => {
  const { outputRepo, scans } = nestedStore([], []);

  const result = await settleOrphanedNestedRuns(outputRepo, [], () => "x");

  assertEquals(result.settled, []);
  assertEquals(scans, []);
});

Deno.test("settleOrphanedNestedRuns: a failed scan is reported, not thrown, and keeps the parent open", async () => {
  const row = methodRow({ pid: 4242 });
  const result = await settleOrphanedNestedRuns(
    {
      findAllGlobalSince: () => Promise.reject(new Error("permission denied")),
      findByIds: () => Promise.resolve(new Map()),
      save: () => Promise.reject(new Error("unexpected output save")),
    },
    [row],
    () => "stopped",
  );

  assertEquals(result.settled, []);
  assertEquals([...result.unfinished], [row.id]);
  assertEquals(result.errors.length, 1);
});

Deno.test("settleOrphanedNestedRuns: a running record is linked to its dead root through a settled middle record", async () => {
  const row = methodRow({ pid: 4242 });
  const middle = nestedOutput(row.id, 4242);
  middle.markCancelled("settled by an earlier sweep");
  const leaf = nestedOutput(middle.id, 4242);
  const { outputRepo, saved } = nestedStore([], [middle, leaf]);

  const result = await settleOrphanedNestedRuns(
    outputRepo,
    [row],
    () => "stopped",
  );

  assertEquals(leaf.status, "cancelled");
  assertEquals(saved, [leaf.id]);
  assertEquals(result.settled.map((o) => o.output.id), [leaf.id]);
  assertEquals(result.unfinished.size, 0);
});

Deno.test("cancelOrphanedMethodRuns: a nested run deferred by a held lock is settled by a later cancel once the lock is free", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const middle = nestedOutput(row.id, 4242);
  const leaf = nestedOutput(middle.id, 4242);
  const { outputRepo } = nestedStore([parent], [middle, leaf]);
  let leafHeld = true;
  const tryLock = (_type: ModelType, modelId: string) =>
    Promise.resolve(
      leafHeld && modelId === leaf.definitionId
        ? null
        : { release: () => Promise.resolve() },
    );

  const first = await cancelOrphanedMethodRuns(
    outputRepo,
    [row],
    "stopped",
    tryLock,
  );
  assertEquals(middle.status, "cancelled");
  assertEquals(leaf.status, "running");
  assertEquals(first.deferred.map((r) => r.id), [row.id]);

  const second = await cancelOrphanedMethodRuns(
    outputRepo,
    [row],
    "stopped",
    tryLock,
  );
  assertEquals(leaf.status, "running");
  assertEquals(second.closed, []);
  assertEquals(second.deferred.map((r) => r.id), [row.id]);

  leafHeld = false;
  const third = await cancelOrphanedMethodRuns(
    outputRepo,
    [row],
    "stopped",
    tryLock,
  );
  assertEquals(leaf.status, "cancelled");
  assertEquals(third.closed.map((r) => r.id), [row.id]);
  assertEquals(third.deferred, []);
});

Deno.test("cancelOrphanedMethodRuns: a nested run that cannot be read leaves its parent's row failed, not closed", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const { outputRepo } = nestedStore([parent], []);

  const result = await cancelOrphanedMethodRuns(
    {
      ...outputRepo,
      findAllGlobalSince: () => Promise.reject(new Error("permission denied")),
    },
    [row],
    "stopped",
  );

  assertEquals(parent.status, "cancelled");
  assertEquals(result.closed, []);
  assertEquals(result.failed.map((r) => r.id), [row.id]);
  assertEquals(result.errors.length, 1);
});

Deno.test("settleDeadOwnerMethodRuns: a failed nested scan leaves the row unsettled, and the next pass settles its nested runs", async () => {
  const row = methodRow({ pid: 4242 });
  const parent = runningOutput(row);
  const child = nestedOutput(row.id, 4242);
  const settledRows: string[] = [];
  const { runTracker } = stubs([], [row]);
  const tracker = {
    ...runTracker,
    findAll: () => settledRows.includes(row.id) ? [] : [row],
    complete: () => {},
    markSettled: (runId: string) => void settledRows.push(runId),
  } as unknown as RunTrackerRepository;
  const { outputRepo } = nestedStore([parent], [child]);
  let scanFails = true;
  const flaky: MethodRunOutputs = {
    ...outputRepo,
    findAllGlobalSince: (...args) =>
      scanFails
        ? Promise.reject(new Error("permission denied"))
        : outputRepo.findAllGlobalSince(...args),
  };

  await settleDeadOwnerMethodRuns(flaky, tracker, liveness([4242]));
  assertEquals(parent.status, "cancelled");
  assertEquals(child.status, "running");
  assertEquals(settledRows, []);

  scanFails = false;
  const second = await settleDeadOwnerMethodRuns(
    flaky,
    tracker,
    liveness([4242]),
  );
  assertEquals(child.status, "cancelled");
  assertEquals(second.nested.map((o) => o.output.id), [child.id]);
  assertEquals(settledRows, [row.id]);
});

Deno.test("settleDeadOwnerMethodRuns: a record that cannot be saved holds back only its own row, and the error is rethrown", async () => {
  const bad = methodRow({ pid: 4242 });
  const good = methodRow({ pid: 4242 });
  const badOutput = runningOutput(bad);
  const goodOutput = runningOutput(good);
  const child = nestedOutput(good.id, 4242);
  const settledRows: string[] = [];
  const { runTracker } = stubs([], [bad, good]);
  const tracker = {
    ...runTracker,
    complete: () => {},
    markSettled: (runId: string) => void settledRows.push(runId),
  } as unknown as RunTrackerRepository;
  const { outputRepo } = nestedStore(
    [badOutput, goodOutput],
    [child],
    new Set([badOutput.id]),
  );

  await assertRejects(
    () => settleDeadOwnerMethodRuns(outputRepo, tracker, liveness([4242])),
    Error,
    "disk full",
  );

  assertEquals(goodOutput.status, "cancelled");
  assertEquals(child.status, "cancelled");
  assertEquals(settledRows, [good.id]);
});

Deno.test("settleOrphanedNestedRuns: with no nested run still running, no record is read in full", async () => {
  const row = methodRow({ pid: 4242 });
  const settled = nestedOutput(row.id, 4242);
  settled.markSucceeded();
  const { outputRepo } = nestedStore([], [settled]);
  let fullReads = 0;

  const result = await settleOrphanedNestedRuns(
    {
      ...outputRepo,
      findByIds: (...args) => {
        fullReads++;
        return outputRepo.findByIds(...args);
      },
    },
    [row],
    () => "stopped",
  );

  assertEquals(result.settled, []);
  assertEquals(fullReads, 0);
});
