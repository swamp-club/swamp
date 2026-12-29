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
import { waitFor } from "@swamp-club/swamp-testing";
import { collect } from "../libswamp/testing.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import {
  workflowSignal,
  type WorkflowSignalDeps,
  type WorkflowSignalEvent,
} from "../libswamp/workflows/signal.ts";
import {
  releaseUnrecordedStart,
  type SignalRunStart,
  type SignalRunStarter,
} from "../libswamp/workflows/signal_trigger_start.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { InMemorySignalWaitStore } from "../domain/workflows/signal_wait_store_test_helpers.ts";
import { SHUTDOWN_ABORT_MESSAGE } from "../domain/workflows/run_interruption.ts";
import type { OrchestratorOwner } from "../domain/models/worker/orchestrator_owner.ts";
import { markSignalStartLost } from "../domain/workflows/signal_start_payload.ts";
import {
  claimSignalStart,
  currentSignalStart,
  endSignalStart,
  SIGNAL_START_RETENTION_MS,
} from "../domain/workflows/signal_start_claim.ts";
import { raiseSignalStartFloor } from "../domain/workflows/signal_start_floor.ts";
import { scopedWaitKey } from "../domain/workflows/wait_scope.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import { SERVE_INSTANCE_CAPABILITIES } from "./instance_heartbeat.ts";
import {
  createSignalRunStarter,
  newSignalStartSweepState,
  SIGNAL_START_ABSENT_GRACE_MS,
  SIGNAL_START_REMOVAL_CAPABILITY,
  SIGNAL_START_REMOVALS_PER_PASS,
  signalRunRecorded,
  signalStartSweeper,
  type SignalStartSweepOptions,
  startSignalsHeldForEndedRun,
  sweepSignalStarts,
} from "./signal_start.ts";

const KEY = "pr-opened";
const SENT = new Date("2026-03-01T00:00:00.000Z");

function triggered(): Workflow {
  return Workflow.create({
    name: "on-pr",
    inputs: {
      required: ["pr"],
      properties: { pr: { type: "string" }, title: { type: "string" } },
    },
    trigger: {
      signal: {
        key: KEY,
        scope: "pr",
        inputs: { title: "${{ signal.payload.title }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "build", task: StepTask.model("m", "run") })],
    })],
  });
}

interface Fixture {
  workflow: Workflow;
  waits: InMemorySignalWaitStore;
  started: SignalRunStart[];
  startRun: SignalRunStarter;
  runStatus: Map<string, string>;
  runs: Map<string, Record<string, unknown>>;
  audited: { action: string; detail?: string }[];
  ctx: ConnectionContext;
}

function fixture(): Fixture {
  const workflow = triggered();
  const waits = new InMemorySignalWaitStore();
  const started: SignalRunStart[] = [];
  const runStatus = new Map<string, string>();
  const runs = new Map<string, Record<string, unknown>>();
  const audited: { action: string; detail?: string }[] = [];
  const startRun: SignalRunStarter = (request) => {
    started.push(request);
    return Promise.resolve({ kind: "started" });
  };
  const ctx = {
    auditEmitter: {
      emit: (event: { action: string; detail?: string }) =>
        audited.push({ action: event.action, detail: event.detail }),
    },
    repoContext: {
      signalWaits: { supported: true, store: waits },
      workflowRepo: {
        findById: (id: string) =>
          Promise.resolve(id === workflow.id ? workflow : null),
      },
      workflowRunRepo: {
        findById: (_workflowId: string, runId: string) => {
          const status = runStatus.get(runId);
          return Promise.resolve(
            runs.get(runId) ?? (status === undefined ? null : { status }),
          );
        },
      },
    },
  } as unknown as ConnectionContext;
  return {
    workflow,
    waits,
    started,
    startRun,
    runStatus,
    runs,
    audited,
    ctx,
  };
}

const HERE: OrchestratorOwner = { instanceId: "here", pid: 1, host: "h" };
const THERE: OrchestratorOwner = { instanceId: "there", pid: 2, host: "h" };

async function sweepWith(
  f: Fixture,
  now: Date,
  options: SignalStartSweepOptions = {},
): Promise<number> {
  return (await sweepSignalStarts(f.ctx, now, {
    startRun: f.startRun,
    ...options,
  })).acted;
}

/** what the sweep of a serve that replaced THERE is given */
const thereGone: SignalStartSweepOptions = {
  ownerAlive: (owner) => Promise.resolve(owner.instanceId !== "there"),
};

/** a serve sharing the store whose missing run records mean there is no run */
function sharedFixture(): Fixture {
  const f = fixture();
  Object.assign(f.ctx, { signalStartOwner: HERE, instanceId: "here" });
  Object.assign(f.ctx.repoContext.signalWaits!, {
    localRunAbsenceIsAuthoritative: true,
  });
  return f;
}

function actions(f: Fixture, action: string): string[] {
  return f.audited.filter((event) => event.action === action)
    .map((event) => event.detail ?? "");
}

const SOON = new Date(SENT.getTime() + 60_000);

async function signal(
  f: Fixture,
  title: string,
  options: {
    owner?: OrchestratorOwner;
    at?: Date;
    idempotencyKey?: string;
  } = {},
): Promise<WorkflowSignalEvent> {
  const deps: WorkflowSignalDeps = {
    now: () => options.at ?? SENT,
    findWorkflow: () => Promise.resolve(f.workflow),
    signalWaits: { supported: true, store: f.waits },
    runRepo: {
      findById: () => Promise.resolve(null),
      findGlobalByStatus: () => Promise.resolve([]),
      findAllGlobal: () => Promise.resolve([]),
    } as unknown as WorkflowSignalDeps["runRepo"],
    startRun: f.startRun,
    ...(options.owner ? { startOwner: options.owner } : {}),
  };
  const events = await collect<WorkflowSignalEvent>(
    workflowSignal(createLibSwampContext(), deps, {
      workflow: f.workflow.name,
      key: KEY,
      scope: "PR-1",
      payload: { title },
      submittedBy: "user:alice",
      ...(options.idempotencyKey !== undefined
        ? { idempotencyKey: options.idempotencyKey }
        : {}),
    }),
  );
  return events.at(-1)!;
}

const item = (f: Fixture) => ({
  workflowId: f.workflow.id,
  key: KEY,
  scope: "PR-1",
});

Deno.test("sweepSignalStarts: an ended run's item is released and the signal held for it starts the next run, once", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  assertEquals((await signal(f, "two")).kind, "pending");
  const first = f.started[0].start;
  f.runStatus.set(first.runId, "succeeded");

  const later = new Date(SENT.getTime() + 60_000);
  assertEquals(await sweepWith(f, later), 2);
  assertEquals(f.started.length, 2);
  assertEquals(f.started[1].inputs, { title: "two", pr: "PR-1" });

  assertEquals(await sweepWith(f, later), 0);
  assertEquals(f.started.length, 2);
});

Deno.test("sweepSignalStarts: a held signal an operator's grant refuses to start is dropped and audited with its sender", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  assertEquals((await signal(f, "two")).kind, "pending");
  f.runStatus.set(f.started[0].start.runId, "succeeded");

  const later = new Date(SENT.getTime() + 60_000);
  await sweepSignalStarts(
    f.ctx,
    later,
    {
      startRun: () =>
        Promise.resolve({ kind: "refused", message: "denied.", denied: true }),
    },
  );

  const dropped = f.audited.filter((event) =>
    event.action === "workflow.signal.hold_dropped"
  );
  assertEquals(dropped.length, 1);
  assertStringIncludes(dropped[0].detail ?? "", "sender=user:alice");
  assertStringIncludes(dropped[0].detail ?? "", "reason=start_denied");
  assertEquals(await sweepWith(f, later), 0);
  assertEquals(f.started.length, 1);
});

Deno.test("sweepSignalStarts: a suspended run keeps its item", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  f.runStatus.set(f.started[0].start.runId, "suspended");
  const later = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS * 2);
  assertEquals(await sweepWith(f, later), 0);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
});

Deno.test("sweepSignalStarts: a start with no run record is kept within the grace period and released past it", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  const within = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS);
  assertEquals(await sweepWith(f, within), 0);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");

  const past = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS + 1);
  assertEquals(await sweepWith(f, past), 1);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "free");
});

Deno.test("sweepSignalStarts: a run its shutdown cancelled keeps its item for the grace period and once interrupted, and a user's cancel frees it at once", async () => {
  const cancelledAt = new Date(SENT.getTime() + 60_000);
  const past = new Date(
    cancelledAt.getTime() + SIGNAL_START_ABSENT_GRACE_MS + 1,
  );
  const shutdown = {
    status: "cancelled",
    tags: { cancel_reason: SHUTDOWN_ABORT_MESSAGE },
    completedAt: cancelledAt,
  };
  const within = new Date(past.getTime() - 1);
  const cases = [
    { run: shutdown, at: within, started: 1 },
    { run: shutdown, at: past, started: 2 },
    // no cancel time: counted from the claim, so it is never held for good
    { run: { ...shutdown, completedAt: undefined }, at: within, started: 2 },
    { run: { ...shutdown, status: "interrupted" }, at: past, started: 1 },
    {
      run: { ...shutdown, tags: { cancel_reason: "cancelled by user:alice" } },
      at: cancelledAt,
      started: 2,
    },
  ];
  for (const each of cases) {
    const f = fixture();
    assertEquals((await signal(f, "one")).kind, "started");
    assertEquals((await signal(f, "two")).kind, "pending");
    f.runs.set(f.started[0].start.runId, each.run);
    await sweepWith(f, each.at);
    assertEquals(f.started.length, each.started, JSON.stringify(each));
  }
});

Deno.test("signalStartSweeper: sweeps on the first call and then at most once an interval", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  f.runStatus.set(f.started[0].start.runId, "failed");
  const sweep = signalStartSweeper(1000);
  const swept: number[] = [];
  // the default starter is never reached: no held signal remains
  swept.push(await sweep(f.ctx, new Date(SENT.getTime() + 10)));
  swept.push(await sweep(f.ctx, new Date(SENT.getTime() + 500)));
  assertEquals(swept, [1, 0]);
  assert((await currentSignalStart(f.waits, item(f))).kind === "free");
});

Deno.test("sweepSignalStarts: an interrupted run serve will not continue without an operator gives up its item, and a held signal starts the next run", async () => {
  const interruptedAt = "2026-03-01T00:05:00.000Z";
  const cases = [
    { reason: "unguarded_step", refusedThis: true, released: true },
    { reason: "nested_run_unsettled", refusedThis: true, released: false },
    { reason: "unguarded_step", refusedThis: false, released: false },
  ];
  for (const each of cases) {
    const f = fixture();
    assertEquals((await signal(f, "one")).kind, "started");
    assertEquals((await signal(f, "two")).kind, "pending");
    const runId = f.started[0].start.runId;
    f.runs.set(runId, {
      id: runId,
      workflowName: f.workflow.name,
      status: "interrupted",
      continuableSince: new Date(interruptedAt),
      autoContinuation: {
        count: 0,
        refused: {
          at: interruptedAt,
          interruptedAt: each.refusedThis
            ? interruptedAt
            : "2026-03-01T00:01:00.000Z",
          reason: each.reason,
        },
      },
    });
    await sweepWith(f, new Date(SENT.getTime() + 60_000));
    assertEquals(
      f.started.length,
      each.released ? 2 : 1,
      JSON.stringify(each),
    );
    await sweepWith(f, new Date(SENT.getTime() + 120_000));
    assertEquals(
      f.audited.filter((event) =>
        event.action === "workflow.signal.start_released"
      ).length,
      each.released ? 1 : 0,
      JSON.stringify(each),
    );
  }
});

Deno.test("sweepSignalStarts: a release that cannot be written is not reported as made", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  const runId = f.started[0].start.runId;
  const at = "2026-03-01T00:05:00.000Z";
  f.runs.set(runId, {
    id: runId,
    workflowName: f.workflow.name,
    status: "interrupted",
    continuableSince: new Date(at),
    autoContinuation: {
      count: 0,
      refused: { at, interruptedAt: at, reason: "unguarded_step" },
    },
  });
  f.waits.createSignalStartRecord = () =>
    Promise.reject(new Error("bucket unreachable"));

  await sweepWith(f, new Date(SENT.getTime() + 60_000));

  assertEquals(f.audited, []);
});

Deno.test("sweepSignalStarts: a run a gone serve never recorded is started again under its run id with its inputs, before the signal held for it", async () => {
  const f = sharedFixture();
  assertEquals(
    (await signal(f, "Secret title", { owner: THERE })).kind,
    "started",
  );
  assertEquals((await signal(f, "two", { owner: HERE })).kind, "pending");
  const lost = f.started[0].start;

  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 2);
  const again = f.started[1];
  assertEquals(again.start.runId, lost.runId);
  assertEquals(again.start.receiptId, lost.receiptId);
  assertEquals(again.start.submittedBy, "user:alice");
  assertEquals(again.start.owner, HERE);
  assertEquals(again.start.restarts, 1);
  assertEquals(again.inputs, { title: "Secret title", pr: "PR-1" });
  const current = await currentSignalStart(f.waits, item(f));
  assert(current.kind === "held");
  assertEquals(current.start.runId, lost.runId);
  assertEquals(actions(f, "workflow.signal.start_released").length, 1);
  assertStringIncludes(
    actions(f, "workflow.signal.start_released")[0],
    "reason=owner_gone",
  );
  assertEquals(actions(f, "workflow.signal.start_restarted").length, 1);
  assertEquals(JSON.stringify(f.audited).includes("Secret title"), false);

  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 2);
});

Deno.test("sweepSignalStarts: a start with no record keeps its item within the grace period unless its owner is known gone and a missing record means no run", async () => {
  const cases: {
    name: string;
    owner?: OrchestratorOwner;
    sweep: SignalStartSweepOptions;
    authoritative?: false;
  }[] = [
    { name: "a live owner", owner: HERE, sweep: thereGone },
    { name: "no recorded owner", sweep: thereGone },
    { name: "no way to judge", owner: THERE, sweep: {} },
    {
      name: "records that may be elsewhere",
      owner: THERE,
      sweep: thereGone,
      authoritative: false,
    },
  ];
  for (const each of cases) {
    const f = sharedFixture();
    if (each.authoritative === false) {
      Object.assign(f.ctx.repoContext.signalWaits!, {
        localRunAbsenceIsAuthoritative: undefined,
      });
    }
    await signal(f, "one", each.owner ? { owner: each.owner } : {});
    assertEquals(await sweepWith(f, SOON, each.sweep), 0, each.name);
    assertEquals(f.started.length, 1, each.name);
    assertEquals(
      (await currentSignalStart(f.waits, item(f))).kind,
      "held",
      each.name,
    );
  }
});

Deno.test("sweepSignalStarts: a run recorded just before its serve ended keeps its item", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  await sweepWith(f, SOON, {
    ownerAlive: () => {
      f.runStatus.set(f.started[0].start.runId, "running");
      return Promise.resolve(false);
    },
  });
  assertEquals(f.started.length, 1);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
});

Deno.test("sweepSignalStarts: a lost run a user cancelled frees its item and is not started again", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  Object.assign(f.ctx.repoContext, {
    continuationClaims: {
      store: { findCancel: (runId: string) => Promise.resolve({ runId }) },
    },
  });
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "free");
  assertEquals(await f.waits.listSignalStartPayloads(), []);
});

Deno.test("sweepSignalStarts: a lost run with no kept payload frees its item, and the same signal sent again starts a run", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE, idempotencyKey: "k-1" });
  await f.waits.removeSignalStartPayload(f.started[0].start);
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "free");

  const again = await signal(f, "one", { owner: HERE, idempotencyKey: "k-1" });
  assert(again.kind === "started", again.kind);
  assertEquals(f.started.length, 2);
});

Deno.test("sweepSignalStarts: a payload is removed once its run is recorded, and never starts a run an older serve released", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: HERE });
  const start = f.started[0].start;
  await sweepWith(f, SOON, thereGone);
  assertEquals((await f.waits.listSignalStartPayloads()).length, 1);
  f.runStatus.set(start.runId, "running");
  await sweepWith(f, SOON, thereGone);
  assertEquals(await f.waits.listSignalStartPayloads(), []);

  const g = sharedFixture();
  await signal(g, "one", { owner: THERE });
  await endSignalStart(g.waits, g.started[0].start, SOON);
  await sweepWith(g, SOON, thereGone);
  assertEquals(await g.waits.listSignalStartPayloads(), []);
  assertEquals(g.started.length, 1);
});

Deno.test("signalStartSweeper: looks again after recheckMs while a peer's start has no record, and at the full interval otherwise", async () => {
  for (const owner of [THERE, HERE]) {
    const f = sharedFixture();
    await signal(f, "one", { owner });
    let asked = 0;
    const sweep = signalStartSweeper(1000, {
      startRun: f.startRun,
      recheckMs: 100,
      ownerAlive: () => {
        asked++;
        return Promise.resolve(true);
      },
    });
    for (const ms of [0, 50, 100, 150]) {
      await sweep(f.ctx, new Date(SENT.getTime() + ms));
    }
    assertEquals(asked, owner === THERE ? 2 : 1, owner.instanceId);
  }
});

Deno.test("sweepSignalStarts: a payload another serve marks lost while this one looks at it is kept, and its run is started again", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const { start } = f.started[0];
  const list = f.waits.listSignalStartGenerations.bind(f.waits);
  f.waits.listSignalStartGenerations = async (at) => {
    f.waits.listSignalStartGenerations = list;
    await markSignalStartLost(f.waits, start);
    await endSignalStart(f.waits, start, SOON, { notStarted: true });
    return await list(at);
  };
  await sweepWith(f, SOON, thereGone);
  assertEquals((await f.waits.listSignalStartPayloads()).length, 1);
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 2);
  assertEquals(f.started[1].start.runId, start.runId);
});

Deno.test("sweepSignalStarts: a payload written back after its run was recorded never starts a second run", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const { start } = f.started[0];
  await markSignalStartLost(f.waits, start);
  await endSignalStart(f.waits, start, SOON, { notStarted: true });
  f.runStatus.set(start.runId, "succeeded");
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals(await f.waits.listSignalStartPayloads(), []);
});

Deno.test("sweepSignalStarts: a kept payload that cannot be read goes with the item it was kept for", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const [key] = f.waits.signalStartPayloads.keys();
  f.waits.signalStartPayloads.set(key, new TextEncoder().encode("{"));
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "free");
  assertEquals(await f.waits.listSignalStartPayloads(), []);
});

Deno.test("sweepSignalStarts: a workflow that cannot be read for a moment keeps the lost run and the held signal for the next sweep", async () => {
  for (const lostRun of [true, false]) {
    const f = sharedFixture();
    await signal(f, "one", { owner: THERE });
    if (!lostRun) {
      await signal(f, "two", { owner: HERE });
      f.runStatus.set(f.started[0].start.runId, "succeeded");
    }
    const repo = f.ctx.repoContext.workflowRepo;
    const findById = repo.findById;
    repo.findById = () => Promise.reject(new Error("too many open files"));
    await sweepWith(f, SOON, thereGone);
    assertEquals(f.started.length, 1);
    assertEquals(actions(f, "workflow.signal.start_dropped"), []);
    assertEquals(actions(f, "workflow.signal.hold_dropped"), []);

    repo.findById = findById;
    await sweepWith(f, SOON, thereGone);
    assertEquals(f.started.length, 2);
    assertEquals(f.started[1].inputs, {
      title: lostRun ? "one" : "two",
      pr: "PR-1",
    });
  }
});

Deno.test("sweepSignalStarts: a lost run cancelled while it waits for room is not started again", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const { runId } = f.started[0].start;
  await sweepWith(f, SOON, {
    ...thereGone,
    startRun: () => Promise.resolve({ kind: "refused", message: "full." }),
  });
  assertEquals((await f.waits.listSignalStartPayloads()).length, 1);
  Object.assign(f.ctx.repoContext, {
    continuationClaims: {
      store: {
        findCancel: (id: string) =>
          Promise.resolve(id === runId ? { runId } : undefined),
      },
    },
  });
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals(await f.waits.listSignalStartPayloads(), []);
});

Deno.test("sweepSignalStarts: a run a gone serve's shutdown cancelled was recorded, so it keeps its item and is not started again", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const { runId } = f.started[0].start;
  const recorded = {
    status: "cancelled",
    tags: { cancel_reason: SHUTDOWN_ABORT_MESSAGE },
    completedAt: SENT,
  };
  // recorded before the sweep, then only as its serve ends
  for (const before of [true, false]) {
    if (before) f.runs.set(runId, recorded);
    else f.runs.delete(runId);
    await sweepWith(f, SOON, {
      ownerAlive: () => {
        f.runs.set(runId, recorded);
        return Promise.resolve(false);
      },
    });
    assertEquals(f.started.length, 1);
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
  }
});

const AT_LIMIT = new Date(SENT.getTime() + SIGNAL_START_RETENTION_MS);
const PAST_LIMIT = new Date(AT_LIMIT.getTime() + 1);

async function endFirstRun(f: Fixture): Promise<void> {
  const { start } = f.started[0];
  f.runStatus.set(start.runId, "succeeded");
  assertEquals(await endSignalStart(f.waits, start, SENT), "ended");
}

/** items that ended at SENT, each under a scope of its own */
async function endedItems(f: Fixture, count: number): Promise<void> {
  for (let each = 0; each < count; each++) {
    const claim = await claimSignalStart(f.waits, {
      workflowId: f.workflow.id,
      workflowName: f.workflow.name,
      key: KEY,
      scope: `done-${each}`,
      runId: crypto.randomUUID(),
      receiptId: crypto.randomUUID(),
      receivedAt: SENT.toISOString(),
      submittedBy: "user:alice",
    }, SENT);
    assert(claim.kind === "acquired");
    await endSignalStart(f.waits, claim.start, SENT);
  }
}

function heartbeats(capabilities: readonly string[]): ControlPlaneStore {
  const record = new TextEncoder().encode(JSON.stringify({
    instanceId: "peer",
    hostname: "peer-host",
    pid: 1,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    capabilities,
  }));
  return {
    list: () => Promise.resolve(["heartbeats/peer"]),
    get: () => Promise.resolve(record),
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  };
}

Deno.test("sweepSignalStarts: an ended item's records are kept up to the limit and removed past it", async () => {
  const f = fixture();
  await signal(f, "one");
  await endFirstRun(f);
  assertEquals(await sweepWith(f, AT_LIMIT), 0);
  assertEquals(f.waits.signalStartRecords.size, 2);
  assertEquals(await sweepWith(f, PAST_LIMIT), 1);
  assertEquals(f.waits.signalStartRecords.size, 0);
});

Deno.test("sweepSignalStarts: a retry under an idempotency key is answered with its run until the item is removed, then starts a new one", async () => {
  const f = fixture();
  await signal(f, "one", { idempotencyKey: "k-1" });
  await endFirstRun(f);
  await sweepWith(f, AT_LIMIT);
  const within = await signal(f, "one", {
    at: AT_LIMIT,
    idempotencyKey: "k-1",
  });
  assert(within.kind === "started");
  assertEquals(within.data.duplicate, true);

  await sweepWith(f, PAST_LIMIT);
  const past = await signal(f, "one", {
    at: PAST_LIMIT,
    idempotencyKey: "k-1",
  });
  assert(past.kind === "started");
  assertEquals(past.data.duplicate, undefined);
  assertEquals(f.started.length, 2);
});

Deno.test("sweepSignalStarts: an item with a running or suspended run is never removed, however old", async () => {
  for (const status of ["running", "suspended"]) {
    const f = fixture();
    await signal(f, "one");
    f.runStatus.set(f.started[0].start.runId, status);
    await sweepWith(f, PAST_LIMIT);
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
  }
});

Deno.test("sweepSignalStarts: an ended item with a signal still held for it is never removed", async () => {
  const f = fixture();
  await signal(f, "one");
  assertEquals((await signal(f, "two")).kind, "pending");
  await endFirstRun(f);
  const full: SignalRunStarter = () =>
    Promise.resolve({ kind: "refused", message: "full." });
  await sweepSignalStarts(f.ctx, PAST_LIMIT, { startRun: full });
  assert(f.waits.signalStartRecords.size > 0);
  await sweepWith(f, PAST_LIMIT);
  assertEquals(f.started.at(-1)?.inputs, { title: "two", pr: "PR-1" });
});

Deno.test("sweepSignalStarts: a signal held for a run whose item was removed meanwhile still starts the next run", async () => {
  const f = fixture();
  await signal(f, "one");
  assertEquals((await signal(f, "two")).kind, "pending");
  f.waits.signalStartRecords.clear();
  assertEquals(await sweepWith(f, SENT), 1);
  assertEquals(f.started[1].inputs, { title: "two", pr: "PR-1" });
});

Deno.test("sweepSignalStarts: nothing is removed while a live instance cannot do it safely, and an absent run's item is still released", async () => {
  assert(SERVE_INSTANCE_CAPABILITIES.includes(SIGNAL_START_REMOVAL_CAPABILITY));
  const f = fixture();
  await signal(f, "one");
  await endedItems(f, 1);
  const older = {
    ...f.ctx,
    controlPlaneStore: heartbeats(["lifecycle-signals-1"]),
  } as ConnectionContext;
  await sweepSignalStarts(older, PAST_LIMIT, { startRun: f.startRun });
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "free");
  assertEquals(f.waits.signalStartRecords.size, 4);

  const current = {
    ...f.ctx,
    controlPlaneStore: heartbeats(SERVE_INSTANCE_CAPABILITIES),
  } as ConnectionContext;
  const later = new Date(PAST_LIMIT.getTime() + SIGNAL_START_RETENTION_MS + 1);
  await sweepSignalStarts(current, later, { startRun: f.startRun });
  assertEquals(f.waits.signalStartRecords.size, 0);
});

Deno.test("sweepSignalStarts: a pass removes a bounded number of items and says more are left, and each ended record is read once", async () => {
  const f = fixture();
  const count = SIGNAL_START_REMOVALS_PER_PASS + 5;
  await endedItems(f, count);
  const state = newSignalStartSweepState();
  let reads = 0;
  const find = f.waits.findSignalStartRecord.bind(f.waits);
  f.waits.findSignalStartRecord = (at) => {
    reads++;
    return find(at);
  };
  await sweepWith(f, AT_LIMIT, { state });
  assertEquals(reads, count);
  assertEquals(state.more, false);
  await sweepWith(f, AT_LIMIT, { state });
  assertEquals(reads, count);

  assertEquals(
    await sweepWith(f, PAST_LIMIT, { state }),
    SIGNAL_START_REMOVALS_PER_PASS,
  );
  assertEquals(state.more, true);
  assertEquals(
    await sweepWith(f, PAST_LIMIT, { state }),
    5,
  );
  assertEquals(state.more, false);
  assertEquals(f.waits.signalStartRecords.size, 0);
  assertEquals(state.ended.size, count - SIGNAL_START_REMOVALS_PER_PASS);
});

Deno.test("sweepSignalStarts: a stopping serve leaves the rest of the pass", async () => {
  const f = fixture();
  await endedItems(f, 3);
  await sweepWith(f, PAST_LIMIT, { isStopping: () => true });
  assertEquals(f.waits.signalStartRecords.size, 6);
});

Deno.test("sweepSignalStarts: the markers open items are counted from are put right", async () => {
  const f = fixture();
  await signal(f, "one");
  f.runStatus.set(f.started[0].start.runId, "running");
  // open since before markers were kept, and a marker whose run has ended
  f.waits.openSignalStarts.clear();
  await f.waits.markSignalStartOpen({
    ...scopedWaitKey({ ...item(f), scope: "gone" }),
    generation: 1,
  });
  await sweepWith(f, SENT);
  assertEquals(
    (await f.waits.listOpenSignalStarts()).map((at) => at.scopeHash),
    [scopedWaitKey(item(f)).scopeHash],
  );
});

Deno.test("sweepSignalStarts: a lost start claimed over a floor raised since never held the item, so it is removed, not ended, and its run is started again above the floor", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const { start } = f.started[0];
  await raiseSignalStartFloor(f.waits, f.workflow.id, 8);
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 2);
  assertEquals(f.started[1].start.runId, start.runId);
  assertEquals(
    await f.waits.listSignalStartGenerations(scopedWaitKey(item(f))),
    [f.started[1].start.generation],
  );
  assert(f.started[1].start.generation > 8);
});

Deno.test("sweepSignalStarts: an old item is kept while a lost run waits to be started again for it", async () => {
  const f = sharedFixture();
  await signal(f, "one", { owner: THERE });
  const full: SignalStartSweepOptions = {
    ...thereGone,
    startRun: () => Promise.resolve({ kind: "refused", message: "full." }),
  };
  await sweepWith(f, SOON, full);
  const later = new Date(PAST_LIMIT.getTime() + 60_000);
  // each refused start is an end of its own, so age them all past the limit
  for (const [key, bytes] of f.waits.signalStartRecords) {
    const record = JSON.parse(new TextDecoder().decode(bytes));
    f.waits.signalStartRecords.set(
      key,
      new TextEncoder().encode(
        JSON.stringify({ ...record, recordedAt: SENT.toISOString() }),
      ),
    );
  }
  Object.assign(f.ctx.repoContext.workflowRepo, {
    findById: () => Promise.reject(new Error("not now")),
  });
  await sweepWith(f, later, full);
  assert(f.waits.signalStartRecords.size > 0);
  await f.waits.removeSignalStartPayload(f.started[0].start);
  await sweepWith(f, later, full);
  assertEquals(f.waits.signalStartRecords.size, 0);
});

Deno.test("signalRunRecorded: a repository that knows of commits decides, and one that fails is not taken for a record", async () => {
  const run = { workflowId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const answers = (isRunCommitted?: () => Promise<boolean>) =>
    signalRunRecorded({
      repoContext: {
        workflowRunRepo: {
          findById: () => Promise.resolve({ status: "running" }),
          isRunCommitted,
        },
      },
    } as unknown as ConnectionContext, run);
  assertEquals(await answers(() => Promise.resolve(false)), false);
  assertEquals(await answers(() => Promise.resolve(true)), true);
  assertEquals(await answers(() => Promise.reject(new Error("x"))), false);
  assertEquals(await answers(undefined), true);
});

Deno.test("sweepSignalStarts: an ended run frees its item, and a recorded one its payload, only once the record is saved", async () => {
  for (const status of ["succeeded", "running"]) {
    const f = sharedFixture();
    assertEquals((await signal(f, "one", { owner: THERE })).kind, "started");
    const { start } = f.started[0];
    f.runStatus.set(start.runId, status);
    let down = true;
    Object.assign(f.ctx, {
      confirmReplicated: () =>
        down ? Promise.reject(new Error("bucket down")) : Promise.resolve(),
    });
    const kept = async () =>
      (await f.waits.findSignalStartPayload(start)).kind === "found";
    await sweepWith(f, SOON, thereGone);
    assertEquals(await kept(), true);
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
    down = false;
    await sweepWith(f, SOON, thereGone);
    assertEquals(await kept(), false);
    assertEquals(
      (await currentSignalStart(f.waits, item(f))).kind,
      status === "succeeded" ? "free" : "held",
    );
    assertEquals(f.started.length, 1);
  }
});

Deno.test("sweepSignalStarts: a lost run whose record cannot be read keeps its payload, then is started once it can be", async () => {
  const f = sharedFixture();
  assertEquals((await signal(f, "one", { owner: THERE })).kind, "started");
  const { start } = f.started[0];
  const repo = f.ctx.repoContext.workflowRunRepo as unknown as {
    findById: (workflowId: string, runId: string) => Promise<unknown>;
  };
  const read = repo.findById;
  repo.findById = () => Promise.reject(new Error("record unreadable"));
  for (let pass = 0; pass < 2; pass++) await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.length, 1);
  assertEquals((await f.waits.findSignalStartPayload(start)).kind, "found");
  repo.findById = read;
  for (let pass = 0; pass < 2; pass++) await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.map((s) => s.start.runId), [start.runId, start.runId]);
});

Deno.test("sweepSignalStarts: an absent run another serve released as lost meanwhile, and started again, keeps its payload", async () => {
  const f = sharedFixture();
  assertEquals((await signal(f, "one", { owner: THERE })).kind, "started");
  const { start } = f.started[0];
  const create = f.waits.createSignalStartRecord.bind(f.waits);
  const past = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS + 1);
  let stalls = true;
  f.waits.createSignalStartRecord = async (record) => {
    if (stalls) {
      stalls = false;
      // this serve is about to end it as over: another ends it as lost first
      assertEquals(await markSignalStartLost(f.waits, start), true);
      await endSignalStart(f.waits, start, past, { notStarted: true });
      await claimSignalStart(f.waits, {
        ...start,
        owner: { instanceId: "third", pid: 3 },
        restarts: 1,
      }, past);
    }
    return await create(record);
  };
  await sweepWith(f, past, { ownerAlive: () => Promise.resolve(true) });
  const kept = await f.waits.findSignalStartPayload(start);
  assert(kept.kind === "found" && kept.record.lost);
});

/** the run repository answers that the record is, or is not, committed */
function commits(f: Fixture, committed: () => boolean): void {
  Object.assign(f.ctx.repoContext.workflowRunRepo, {
    isRunCommitted: () => Promise.resolve(committed()),
  });
}

Deno.test("sweepSignalStarts: a record whose commit failed frees no item and removes no payload until it is committed", async () => {
  for (const status of ["succeeded", "running"]) {
    const f = sharedFixture();
    let committed = false;
    commits(f, () => committed);
    assertEquals((await signal(f, "one", { owner: HERE })).kind, "started");
    const { start } = f.started[0];
    f.runStatus.set(start.runId, status);
    const kept = async () =>
      (await f.waits.findSignalStartPayload(start)).kind === "found";
    await sweepWith(f, SOON, thereGone);
    assertEquals(await kept(), true);
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
    committed = true;
    await sweepWith(f, SOON, thereGone);
    assertEquals(await kept(), false);
    assertEquals(
      (await currentSignalStart(f.waits, item(f))).kind,
      status === "succeeded" ? "free" : "held",
    );
    assertEquals(f.started.length, 1);
  }
});

Deno.test("sweepSignalStarts: a lost run's payload outlives a record whose commit failed, and starts the run once that file is gone", async () => {
  const f = sharedFixture();
  commits(f, () => false);
  assertEquals((await signal(f, "one", { owner: THERE })).kind, "started");
  const { start } = f.started[0];
  await releaseUnrecordedStart(f.waits, start, SOON, { restart: true });
  f.runStatus.set(start.runId, "failed");
  await sweepWith(f, SOON, thereGone);
  assertEquals((await f.waits.findSignalStartPayload(start)).kind, "found");
  assertEquals(f.started.length, 1);
  f.runStatus.clear();
  await sweepWith(f, SOON, thereGone);
  assertEquals(f.started.map((s) => s.start.runId), [start.runId, start.runId]);
});

Deno.test("createSignalRunStarter: a run that ends with its record uncommitted keeps its item and payload", async () => {
  for (const committed of [false, true]) {
    const f = sharedFixture();
    commits(f, () => committed);
    Object.assign(f.ctx, { repoDir: "/none", authConfig: { mode: "none" } });
    const ended = Promise.withResolvers<void>();
    f.startRun = createSignalRunStarter(
      f.ctx,
      { principal: undefined, sourceIp: "test" },
      (_dir, _repo, _config, input) => {
        f.runStatus.set(input.runId!, "failed");
        ended.resolve();
        return Promise.resolve();
      },
    );
    assertEquals((await signal(f, "one", { owner: HERE })).kind, "started");
    await ended.promise;
    if (committed) {
      await waitFor(
        () => f.waits.signalStartPayloads.size === 0,
        "the payload's removal",
      );
    } else await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      (await currentSignalStart(f.waits, item(f))).kind,
      committed ? "free" : "held",
    );
    assertEquals(f.waits.signalStartPayloads.size, committed ? 0 : 1);
  }
});

/** the item's run is busy with "one", and "two" is held for it */
async function heldBehindRun(f: Fixture, record: Record<string, unknown>) {
  await signal(f, "one");
  await signal(f, "two");
  const { start } = f.started[0];
  const { key, scopeHash } = scopedWaitKey(start);
  f.runs.set(start.runId, {
    id: start.runId,
    workflowId: start.workflowId,
    tags: {},
    signalItem: { key, scopeHash },
    ...record,
  });
  return { workflowId: start.workflowId, runId: start.runId };
}

Deno.test("startSignalsHeldForEndedRun: an ended run frees its item and the signal held for it starts one run, however many look", async () => {
  for (const status of ["succeeded", "failed", "cancelled"]) {
    const f = fixture();
    const ended = await heldBehindRun(f, { status });
    await Promise.all([
      startSignalsHeldForEndedRun(f.ctx, ended, f.startRun),
      startSignalsHeldForEndedRun(f.ctx, ended, f.startRun),
      sweepWith(f, SOON),
    ]);
    await startSignalsHeldForEndedRun(f.ctx, ended, f.startRun);
    assertEquals(f.started.map((s) => s.inputs.title), ["one", "two"], status);
    assertEquals(f.started[1].start.submittedBy, "user:alice");
  }
});

Deno.test("startSignalsHeldForEndedRun: a run that is not over, or that no signal started, starts nothing", async () => {
  const records: Record<string, unknown>[] = [
    { status: "suspended" },
    { status: "running" },
    { status: "interrupted" },
    { status: "cancelled", tags: { cancel_reason: SHUTDOWN_ABORT_MESSAGE } },
    { status: "succeeded", signalItem: undefined },
  ];
  for (const record of records) {
    const f = fixture();
    const at = await heldBehindRun(f, record);
    await startSignalsHeldForEndedRun(f.ctx, at, f.startRun);
    assertEquals(f.started.length, 1, JSON.stringify(record));
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
  }
});

Deno.test("startSignalsHeldForEndedRun: an end not committed, not replicated or not readable starts nothing until it is", async () => {
  const faults: ((f: Fixture, faulty: () => boolean) => void)[] = [
    (f, faulty) => commits(f, () => !faulty()),
    (f, faulty) =>
      Object.assign(f.ctx, {
        confirmReplicated: () =>
          faulty() ? Promise.reject(new Error("no quorum")) : Promise.resolve(),
      }),
    (f, faulty) => {
      const runs = f.ctx.repoContext.workflowRunRepo;
      const findById = runs.findById.bind(runs);
      runs.findById = (workflowId, runId) =>
        faulty()
          ? Promise.reject(new Error("unreadable"))
          : findById(workflowId, runId);
    },
  ];
  for (const inject of faults) {
    const f = fixture();
    const ended = await heldBehindRun(f, { status: "succeeded" });
    let faulty = true;
    inject(f, () => faulty);
    await startSignalsHeldForEndedRun(f.ctx, ended, f.startRun);
    assertEquals(f.started.length, 1);
    assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
    faulty = false;
    await startSignalsHeldForEndedRun(f.ctx, ended, f.startRun);
    assertEquals(f.started.length, 2);
  }
});
