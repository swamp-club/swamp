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
import { collect } from "../libswamp/testing.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import {
  workflowSignal,
  type WorkflowSignalDeps,
  type WorkflowSignalEvent,
} from "../libswamp/workflows/signal.ts";
import type {
  SignalRunStart,
  SignalRunStarter,
} from "../libswamp/workflows/signal_trigger_start.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { InMemorySignalWaitStore } from "../domain/workflows/signal_wait_store_test_helpers.ts";
import { SHUTDOWN_ABORT_MESSAGE } from "../domain/workflows/run_interruption.ts";
import { currentSignalStart } from "../domain/workflows/signal_start_claim.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import {
  SIGNAL_START_ABSENT_GRACE_MS,
  signalStartSweeper,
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

async function signal(f: Fixture, title: string): Promise<WorkflowSignalEvent> {
  const deps: WorkflowSignalDeps = {
    now: () => SENT,
    findWorkflow: () => Promise.resolve(f.workflow),
    signalWaits: { supported: true, store: f.waits },
    runRepo: {
      findById: () => Promise.resolve(null),
      findGlobalByStatus: () => Promise.resolve([]),
      findAllGlobal: () => Promise.resolve([]),
    } as unknown as WorkflowSignalDeps["runRepo"],
    startRun: f.startRun,
  };
  const events = await collect<WorkflowSignalEvent>(
    workflowSignal(createLibSwampContext(), deps, {
      workflow: f.workflow.name,
      key: KEY,
      scope: "PR-1",
      payload: { title },
      submittedBy: "user:alice",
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
  assertEquals(await sweepSignalStarts(f.ctx, later, f.startRun), 2);
  assertEquals(f.started.length, 2);
  assertEquals(f.started[1].inputs, { title: "two", pr: "PR-1" });

  assertEquals(await sweepSignalStarts(f.ctx, later, f.startRun), 0);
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
    () =>
      Promise.resolve({ kind: "refused", message: "denied.", denied: true }),
  );

  const dropped = f.audited.filter((event) =>
    event.action === "workflow.signal.hold_dropped"
  );
  assertEquals(dropped.length, 1);
  assertStringIncludes(dropped[0].detail ?? "", "sender=user:alice");
  assertStringIncludes(dropped[0].detail ?? "", "reason=start_denied");
  assertEquals(await sweepSignalStarts(f.ctx, later, f.startRun), 0);
  assertEquals(f.started.length, 1);
});

Deno.test("sweepSignalStarts: a suspended run keeps its item", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  f.runStatus.set(f.started[0].start.runId, "suspended");
  const later = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS * 2);
  assertEquals(await sweepSignalStarts(f.ctx, later, f.startRun), 0);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");
});

Deno.test("sweepSignalStarts: a start with no run record is kept within the grace period and released past it", async () => {
  const f = fixture();
  assertEquals((await signal(f, "one")).kind, "started");
  const within = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS);
  assertEquals(await sweepSignalStarts(f.ctx, within, f.startRun), 0);
  assertEquals((await currentSignalStart(f.waits, item(f))).kind, "held");

  const past = new Date(SENT.getTime() + SIGNAL_START_ABSENT_GRACE_MS + 1);
  assertEquals(await sweepSignalStarts(f.ctx, past, f.startRun), 1);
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
    await sweepSignalStarts(f.ctx, each.at, f.startRun);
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
    await sweepSignalStarts(
      f.ctx,
      new Date(SENT.getTime() + 60_000),
      f.startRun,
    );
    assertEquals(
      f.started.length,
      each.released ? 2 : 1,
      JSON.stringify(each),
    );
    await sweepSignalStarts(
      f.ctx,
      new Date(SENT.getTime() + 120_000),
      f.startRun,
    );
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

  await sweepSignalStarts(f.ctx, new Date(SENT.getTime() + 60_000), f.startRun);

  assertEquals(f.audited, []);
});
