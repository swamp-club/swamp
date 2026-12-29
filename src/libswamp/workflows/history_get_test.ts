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
  acceptedOutcomeFor,
  InMemorySignalWaitStore,
  unsignalledOutcomeFor,
} from "../../domain/workflows/signal_wait_store_test_helpers.ts";
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import { Workflow as RealWorkflow } from "../../domain/workflows/workflow.ts";
import { WorkflowRun as RealWorkflowRun } from "../../domain/workflows/workflow_run.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { StepStart } from "../../domain/workflows/step_start.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { collect } from "../testing.ts";
import {
  FAKE_REAPED_CUTOFF,
  fakeWatermarks,
} from "../retention/reaped_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import { SignalWait } from "../../domain/workflows/signal_wait.ts";
import {
  createWorkflowHistoryGetDeps,
  nestedWaitView,
  receiptsOfRunView,
  workflowHistoryGet,
  type WorkflowHistoryGetDeps,
  type WorkflowHistoryGetEvent,
} from "./history_get.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";

const testWorkflow = {
  id: "wf-1" as unknown as WorkflowId,
  name: "my-workflow",
} as unknown as Workflow;

const testRun = {
  id: "run-1",
  workflowId: "wf-1" as unknown as WorkflowId,
  workflowName: "my-workflow",
  status: "completed",
  startedAt: new Date("2026-01-01T00:00:00Z"),
  completedAt: new Date("2026-01-01T00:01:00Z"),
  jobs: [],
} as unknown as WorkflowRun;

function makeDeps(
  overrides: Partial<WorkflowHistoryGetDeps> = {},
): WorkflowHistoryGetDeps {
  return {
    isPartialId: () => false,
    matchRunByPartialId: () =>
      Promise.resolve({ status: "not_found" as const }),
    findWorkflow: () => Promise.resolve(testWorkflow),
    findLatestRun: () => Promise.resolve(testRun),
    getRunPath: () => "/repo/.swamp/runs/wf-1/run-1",
    resolveStepOutputs: () =>
      Promise.reject(new Error("outputs were not requested")),
    ...overrides,
  };
}

function runWithOneStep(): WorkflowRun {
  const workflow = RealWorkflow.create({
    name: "my-workflow",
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
  const run = RealWorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("write")!;
  step.start();
  step.succeed({ type: "model_method", model: "writer", resources: {} });
  job.succeed();
  run.complete();
  return run;
}

Deno.test("workflowHistoryGet: reads no step outputs unless asked", async () => {
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(runWithOneStep()),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.jobs[0].steps[0].outputs, undefined);
});

Deno.test("workflowHistoryGet: includeOutputs adds the resolved step outputs", async () => {
  const run = runWithOneStep();
  let resolvedRunId: string | undefined;
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(run),
    resolveStepOutputs: (r) => {
      resolvedRunId = r.id;
      return Promise.resolve({
        main: {
          write: {
            outputs: { stdout: "hello" },
            attributesByDataId: {},
          },
        },
      });
    },
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow", {
      includeOutputs: true,
    }),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(resolvedRunId, run.id);
  assertEquals(completed.data.jobs[0].steps[0].outputs, { stdout: "hello" });
});

Deno.test("workflowHistoryGet: passes its signal to step output resolution (swamp-club#3968)", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(runWithOneStep()),
    resolveStepOutputs: (_run, signal) => {
      received = signal;
      return Promise.resolve({});
    },
  });
  await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow", {
      includeOutputs: true,
      signal: controller.signal,
    }),
  );
  assertStrictEquals(received, controller.signal);
});

Deno.test("workflowHistoryGet: yields resolving then completed on happy path", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.id, "run-1");
  assertEquals(completed.data.workflowName, "my-workflow");
});

Deno.test("workflowHistoryGet: yields error with not_found when workflow not found", async () => {
  const deps = makeDeps({
    findWorkflow: () => Promise.resolve(null),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "unknown-workflow"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test("workflowHistoryGet: yields error with not_found when no runs exist", async () => {
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(null),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_found");
});

Deno.test("workflowHistoryGet: resolves run by partial ID", async () => {
  const deps = makeDeps({
    isPartialId: () => true,
    matchRunByPartialId: () =>
      Promise.resolve({ status: "found" as const, match: testRun }),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "run-1"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.id, "run-1");
});

Deno.test("workflowHistoryGet: yields error on ambiguous partial ID", async () => {
  const deps = makeDeps({
    isPartialId: () => true,
    matchRunByPartialId: () =>
      Promise.resolve({
        status: "ambiguous" as const,
        matches: [
          { id: "run-1", run: testRun },
          { id: "run-2", run: testRun },
        ],
      }),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "run"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("workflowHistoryGet: partial ID not found falls back to workflow name", async () => {
  const deps = makeDeps({
    isPartialId: () => true,
    matchRunByPartialId: () =>
      Promise.resolve({ status: "not_found" as const }),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.id, "run-1");
});

Deno.test("workflowHistoryGet: acts on a passed reference without looking the argument up", async () => {
  const refused = () =>
    Promise.reject(new Error("the argument must not be looked up again"));
  const deps = makeDeps({
    isPartialId: () => {
      throw new Error("the argument must not be parsed again");
    },
    matchRunByPartialId: refused,
    findWorkflow: refused,
    findLatestRun: refused,
  });
  const run = runWithOneStep();
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "abd", {
      reference: { kind: "run", run },
    }),
  );
  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.id, run.id);
});

Deno.test("workflowHistoryGet: reports a passed workflow with no runs as today", async () => {
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), makeDeps(), "my-workflow", {
      reference: { kind: "workflow", workflow: testWorkflow, latest: null },
    }),
  );
  const error = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "error" }
  >;
  assertEquals(
    error.error.message,
    "Workflow run not found: no runs for workflow: my-workflow",
  );
});

function runWaitingForSignal(opened: Date, key?: string): WorkflowRun {
  const workflow = RealWorkflow.create({
    name: "my-workflow",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, { type: "object" }, key),
          }),
        ],
      }),
    ],
  });
  const run = RealWorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const step = job.getStep("review")!;
  step.start();
  step.waitForSignal(
    SignalWait.open({ type: "object" }, 60, opened, undefined, key),
  );
  run.suspend();
  return run;
}

Deno.test("workflowHistoryGet: a step waiting for a signal shows its wait", async () => {
  const run = runWaitingForSignal(new Date("2026-01-01T00:00:00.000Z"));
  const wait = run.getJob("main")!.getStep("review")!.signalWait!;
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({ findLatestRun: () => Promise.resolve(run) }),
      "my-workflow",
    ),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  const step = completed.data.jobs[0].steps[0];
  assertEquals(step.status, "waiting");
  assertEquals(step.wait, {
    id: wait.id,
    deadline: "2026-01-01T00:01:00.000Z",
  });
});

Deno.test("workflowHistoryGet: a keyed step shows its key, and a signal held as pending is marked on the receipt", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const read = async (run: WorkflowRun) => {
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({ findLatestRun: () => Promise.resolve(run) }),
        "my-workflow",
      ),
    );
    const completed = events[1] as Extract<
      WorkflowHistoryGetEvent,
      { kind: "completed" }
    >;
    return completed.data.jobs[0].steps[0].wait;
  };

  const run = runWaitingForSignal(opened, "kitchen-verdict");
  const review = run.getJob("main")!.getStep("review")!;
  assertEquals(await read(run), {
    id: review.signalWait!.id,
    deadline: "2026-01-01T00:01:00.000Z",
    key: "kitchen-verdict",
  });

  const outcome = acceptedOutcomeFor(review.signalWait!, { ok: true }, {
    at: opened,
  });
  const receipt = { ...outcome.receipt, heldAsPending: true as const };
  assertEquals(review.applyWaitOutcome({ ...outcome, receipt }), true);
  const shown = await read(run);
  assertEquals(shown?.key, "kitchen-verdict");
  assertEquals(shown?.receipt, receipt);
});

Deno.test("workflowHistoryGet: a signalled step shows the receipt", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const run = runWaitingForSignal(opened);
  const review = run.getJob("main")!.getStep("review")!;
  const outcome = acceptedOutcomeFor(review.signalWait!, { ok: true }, {
    at: opened,
  });
  assertEquals(review.applyWaitOutcome(outcome), true);
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({ findLatestRun: () => Promise.resolve(run) }),
      "my-workflow",
    ),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.jobs[0].steps[0].wait?.receipt, outcome.receipt);
});

Deno.test("workflowHistoryGet: a step signalled since the run suspended shows the receipt while it still waits, and the run is not written", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const run = runWaitingForSignal(opened);
  const review = run.getJob("main")!.getStep("review")!;
  const store = new InMemorySignalWaitStore();
  const outcome = acceptedOutcomeFor(review.signalWait!, { ok: true }, {
    at: opened,
    runId: run.id,
  });
  await store.settle(outcome);

  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({
        findLatestRun: () => Promise.resolve(run),
        signalWaits: { supported: true, store },
      }),
      "my-workflow",
    ),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  const step = completed.data.jobs[0].steps[0];
  assertEquals(step.status, "waiting");
  assertEquals(step.wait?.receipt, outcome.receipt);
  assertEquals(review.status, "waiting_signal");
  assertEquals(review.signalWait?.receipt, undefined);
});

Deno.test("workflowHistoryGet: a signal held as pending that settled the wait since the run suspended shows the mark while the step waits", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const run = runWaitingForSignal(opened, "kitchen-verdict");
  const review = run.getJob("main")!.getStep("review")!;
  const store = new InMemorySignalWaitStore();
  const outcome = acceptedOutcomeFor(review.signalWait!, { ok: true }, {
    at: opened,
    runId: run.id,
  });
  const receipt = { ...outcome.receipt, heldAsPending: true as const };
  await store.settle({ ...outcome, receipt });

  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({
        findLatestRun: () => Promise.resolve(run),
        signalWaits: { supported: true, store },
      }),
      "my-workflow",
    ),
  );

  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  const step = completed.data.jobs[0].steps[0];
  assertEquals(step.status, "waiting");
  assertEquals(step.wait?.key, "kitchen-verdict");
  assertEquals(step.wait?.receipt, receipt);
});

Deno.test("workflowHistoryGet: an open wait, a timed-out wait and a store that fails all show the wait without a receipt", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const read = async (signalWaits: WorkflowHistoryGetDeps["signalWaits"]) => {
    const run = runWaitingForSignal(opened);
    const wait = run.getJob("main")!.getStep("review")!.signalWait!;
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({ findLatestRun: () => Promise.resolve(run), signalWaits }),
        "my-workflow",
      ),
    );
    const completed = events[1] as Extract<
      WorkflowHistoryGetEvent,
      { kind: "completed" }
    >;
    return { wait, shown: completed.data.jobs[0].steps[0].wait };
  };

  const open = await read({
    supported: true,
    store: new InMemorySignalWaitStore(),
  });
  assertEquals(open.shown?.receipt, undefined);
  assertEquals(open.shown?.id, open.wait.id);

  const unsupported = await read({ supported: false, reason: "no store" });
  assertEquals(unsupported.shown?.receipt, undefined);

  const failing = new InMemorySignalWaitStore();
  failing.findOutcome = () => Promise.reject(new Error("store is down"));
  const failed = await read({ supported: true, store: failing });
  assertEquals(failed.shown?.receipt, undefined);
  assertEquals(failed.shown?.id, failed.wait.id);
});

Deno.test("workflowHistoryGet: a wait settled as timed out shows no receipt", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const run = runWaitingForSignal(opened);
  const review = run.getJob("main")!.getStep("review")!;
  const store = new InMemorySignalWaitStore();
  await store.settle(
    unsignalledOutcomeFor(review.signalWait!, "timed_out", { runId: run.id }),
  );

  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({
        findLatestRun: () => Promise.resolve(run),
        signalWaits: { supported: true, store },
      }),
      "my-workflow",
    ),
  );
  const completed = events[1] as Extract<
    WorkflowHistoryGetEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.jobs[0].steps[0].wait?.receipt, undefined);
});

Deno.test("nestedWaitView: a run with a finished nested run is not awaiting resume while a step waits for a signal", async () => {
  const childWorkflow = RealWorkflow.create({
    name: "child",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "work", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const parentWorkflow = RealWorkflow.create({
    name: "parent",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "call", task: StepTask.workflow("child") }),
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(60, { type: "object" }),
          }),
        ],
      }),
    ],
  });
  const parent = RealWorkflowRun.create(parentWorkflow);
  parent.start();
  const child = RealWorkflowRun.create(childWorkflow);
  child.recordParentRun({
    workflowId: parentWorkflow.id,
    workflowName: parentWorkflow.name,
    runId: parent.id,
    jobName: "main",
    stepName: "call",
    nestingDepth: 1,
    ancestorWorkflowNames: [parentWorkflow.name],
  });
  child.start();
  child.complete();
  const job = parent.getJob("main")!;
  job.start();
  job.getStep("call")!.waitForNestedRun({
    workflowId: childWorkflow.id,
    workflowName: childWorkflow.name,
    runId: child.id,
  });
  const review = job.getStep("review")!;
  review.waitForSignal(SignalWait.open({ type: "object" }, 60, new Date()));
  parent.suspend();
  const deps = {
    runRepo: {
      findById: () => Promise.resolve(child),
      recordsAreForwarded: false,
    },
    workflowRepo: { findById: () => Promise.resolve(childWorkflow) },
  };

  const waiting = await nestedWaitView(deps, parent);
  assertEquals(waiting.nestedWaits?.length, 1);
  assertEquals(waiting.awaitingResume, undefined);

  review.applyWaitOutcome(acceptedOutcomeFor(review.signalWait!, {}));
  assertEquals((await nestedWaitView(deps, parent)).awaitingResume, true);
});

Deno.test("workflowHistoryGet: a missing run says runs before the retention cutoff were reaped", async () => {
  const deps = makeDeps({
    findWorkflow: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["workflowRuns"]),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "abc"),
  );
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.error.code, "not_found");
  assertEquals(
    last.error.message,
    `No workflow run or workflow found: abc; runs before ${FAKE_REAPED_CUTOFF} have been reaped by retention (14d)`,
  );
  assertEquals(last.error.details, {
    entityType: "Workflow run or workflow",
    idOrName: "abc",
    reapedBefore: FAKE_REAPED_CUTOFF,
    retention: "14d",
  });
});

Deno.test("workflowHistoryGet: a workflow with no runs left says runs were reaped", async () => {
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["workflowRuns"]),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.error.code, "not_found");
  assertEquals(
    (last.error.details as Record<string, unknown>).reapedBefore,
    FAKE_REAPED_CUTOFF,
  );
});

Deno.test("workflowHistoryGet: without a watermark for runs the not-found is unchanged", async () => {
  const deps = makeDeps({
    findWorkflow: () => Promise.resolve(null),
    retentionWatermarks: fakeWatermarks(["data"]),
  });
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "abc"),
  );
  const last = events[1] as Extract<WorkflowHistoryGetEvent, { kind: "error" }>;
  assertEquals(last.error.message, "No workflow run or workflow found: abc");
  assertEquals(last.error.details, {
    entityType: "Workflow run or workflow",
    idOrName: "abc",
  });
});

const GET_SPAN = "swamp.workflow.history.get";
const STEP_OUTPUTS_SPAN = "swamp.workflow.step_outputs.resolve";
const NESTED_WAITS_SPAN = "swamp.workflow.nested_waits.resolve";
const SIGNAL_WAITS_SPAN = "swamp.workflow.signal_waits.resolve";

function runWaitingOnNestedRun(): {
  parent: WorkflowRun;
  nestedLink: NonNullable<WorkflowHistoryGetDeps["nestedLink"]>;
} {
  const childWorkflow = RealWorkflow.create({
    name: "child",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "work", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const parentWorkflow = RealWorkflow.create({
    name: "parent",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "call", task: StepTask.workflow("child") }),
        ],
      }),
    ],
  });
  const parent = RealWorkflowRun.create(parentWorkflow);
  parent.start();
  const child = RealWorkflowRun.create(childWorkflow);
  child.recordParentRun({
    workflowId: parentWorkflow.id,
    workflowName: parentWorkflow.name,
    runId: parent.id,
    jobName: "main",
    stepName: "call",
    nestingDepth: 1,
    ancestorWorkflowNames: [parentWorkflow.name],
  });
  child.start();
  child.complete();
  const job = parent.getJob("main")!;
  job.start();
  job.getStep("call")!.waitForNestedRun({
    workflowId: childWorkflow.id,
    workflowName: childWorkflow.name,
    runId: child.id,
  });
  parent.suspend();
  return {
    parent,
    nestedLink: {
      runRepo: {
        findById: () => Promise.resolve(child),
        recordsAreForwarded: false,
      },
      workflowRepo: { findById: () => Promise.resolve(childWorkflow) },
    },
  };
}

Deno.test("workflowHistoryGet: records the argument and the run on the span", async () => {
  await withCapturedSpans(async (spans) => {
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(createLibSwampContext(), makeDeps(), "my-workflow"),
    );
    assertEquals(events[1].kind, "completed");
    const span = findSpan(spans, GET_SPAN);
    assertEquals(span.attributes["workflow.id_or_name"], "my-workflow");
    assertEquals(span.attributes["history.include_outputs"], false);
    assertEquals(span.attributes["workflow.name"], "my-workflow");
    assertEquals(span.attributes["workflow.id"], "wf-1");
    assertEquals(span.attributes["workflow.run_id"], "run-1");
    assertEquals(span.attributes["workflow.run.status"], "completed");
    const resolve = findSpan(spans, "swamp.workflow.run_reference.resolve");
    assertEquals(isChildOf(resolve, span), true);
    assertEquals(spans.some((s) => s.name === STEP_OUTPUTS_SPAN), false);
    assertEquals(spans.some((s) => s.name === NESTED_WAITS_SPAN), false);
    assertEquals(spans.some((s) => s.name === SIGNAL_WAITS_SPAN), false);
  });
});

Deno.test("workflowHistoryGet: records a long argument on the span cut to 256 characters", async () => {
  const long = `wf-${crypto.randomUUID()}-`.padEnd(300, "x");
  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(createLibSwampContext(), makeDeps(), long),
    );
    const span = findSpan(spans, GET_SPAN);
    assertEquals(span.attributes["workflow.id_or_name"], long.slice(0, 256));
  });
});

Deno.test("workflowHistoryGet: records no run on the span when nothing is found", async () => {
  const deps = makeDeps({ findWorkflow: () => Promise.resolve(null) });
  await withCapturedSpans(async (spans) => {
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(createLibSwampContext(), deps, "unknown-workflow"),
    );
    assertEquals(events[1].kind, "error");
    const span = findSpan(spans, GET_SPAN);
    assertEquals(span.attributes["workflow.id_or_name"], "unknown-workflow");
    assertEquals("workflow.run_id" in span.attributes, false);
    assertEquals("workflow.name" in span.attributes, false);
    assertEquals("workflow.run.status" in span.attributes, false);
  });
});

Deno.test("workflowHistoryGet: includeOutputs records the option and resolves step outputs in a child span", async () => {
  const run = runWithOneStep();
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(run),
    resolveStepOutputs: () => Promise.resolve({}),
  });
  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(createLibSwampContext(), deps, "my-workflow", {
        includeOutputs: true,
      }),
    );
    const span = findSpan(spans, GET_SPAN);
    assertEquals(span.attributes["history.include_outputs"], true);
    assertEquals(span.attributes["workflow.run_id"], run.id);
    assertEquals(span.attributes["workflow.run.status"], run.status);
    const outputs = findSpan(spans, STEP_OUTPUTS_SPAN);
    assertEquals(isChildOf(outputs, span), true);
  });
});

Deno.test("workflowHistoryGet: resolves nested waits in a child span only when the run has them", async () => {
  const { parent, nestedLink } = runWaitingOnNestedRun();
  await withCapturedSpans(async (spans) => {
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({ findLatestRun: () => Promise.resolve(parent), nestedLink }),
        "parent",
      ),
    );
    const completed = events[1] as Extract<
      WorkflowHistoryGetEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.data.nestedWaits?.length, 1);
    const span = findSpan(spans, GET_SPAN);
    assertEquals(span.attributes["workflow.run.status"], "suspended");
    assertEquals(isChildOf(findSpan(spans, NESTED_WAITS_SPAN), span), true);
  });

  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(runWithOneStep()),
          nestedLink,
        }),
        "my-workflow",
      ),
    );
    assertEquals(spans.some((s) => s.name === NESTED_WAITS_SPAN), false);
  });
});

Deno.test("workflowHistoryGet: reads signal waits in a child span only for a suspended run with a store", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  const supported = {
    supported: true as const,
    store: new InMemorySignalWaitStore(),
  };
  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(runWaitingForSignal(opened)),
          signalWaits: supported,
        }),
        "my-workflow",
      ),
    );
    const span = findSpan(spans, GET_SPAN);
    assertEquals(isChildOf(findSpan(spans, SIGNAL_WAITS_SPAN), span), true);
  });

  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(runWaitingForSignal(opened)),
          signalWaits: { supported: false, reason: "no store" },
        }),
        "my-workflow",
      ),
    );
    assertEquals(spans.some((s) => s.name === SIGNAL_WAITS_SPAN), false);
  });

  await withCapturedSpans(async (spans) => {
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(runWithOneStep()),
          signalWaits: supported,
        }),
        "my-workflow",
      ),
    );
    assertEquals(spans.some((s) => s.name === SIGNAL_WAITS_SPAN), false);
  });
});

Deno.test("createWorkflowHistoryGetDeps: the run repository it builds carries the forwarded flag, so a forged link shows as no child (swamp-club#4245)", () => {
  const flagOf = (forwarded?: boolean) =>
    createWorkflowHistoryGetDeps(
      "/nonexistent",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      forwarded,
    ).nestedLink?.runRepo.recordsAreForwarded;
  assertEquals(flagOf(true), true);
  assertEquals(flagOf(), false);
});

Deno.test("workflowHistoryGet: a checkout that cannot read wait outcomes shows a receipt another copy of the run holds, only on the wait it names (swamp-club#4338)", async () => {
  const opened = new Date("2026-01-01T00:00:00.000Z");
  type Receipt = ReturnType<typeof acceptedOutcomeFor>["receipt"];
  const read = async (
    receiptsFor: (waitId: string, receipt: Receipt) => Promise<
      Map<string, Receipt>
    >,
  ) => {
    const run = runWaitingForSignal(opened);
    const review = run.getJob("main")!.getStep("review")!;
    const { receipt } = acceptedOutcomeFor(review.signalWait!, { ok: true }, {
      at: opened,
      runId: run.id,
    });
    const asked: string[] = [];
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(run),
          signalWaits: { supported: false, reason: "team mode" },
          acceptedReceipts: (runId) => {
            asked.push(runId);
            return receiptsFor(review.signalWait!.id, receipt);
          },
        }),
        "my-workflow",
      ),
    );
    const completed = events[1] as Extract<
      WorkflowHistoryGetEvent,
      { kind: "completed" }
    >;
    assertEquals(asked, [run.id]);
    return { receipt, review, step: completed.data.jobs[0].steps[0] };
  };

  const shown = await read((waitId, receipt) =>
    Promise.resolve(new Map([[waitId, receipt]]))
  );
  assertEquals(shown.step.status, "waiting");
  assertEquals(shown.step.wait?.receipt, shown.receipt);
  assertEquals(shown.review.signalWait?.receipt, undefined);

  const otherWait = await read((_waitId, receipt) =>
    Promise.resolve(new Map([[crypto.randomUUID(), receipt]]))
  );
  assertEquals(otherWait.step.wait?.receipt, undefined);

  const failed = await read(() => Promise.reject(new Error("serve is down")));
  assertEquals(failed.step.wait?.receipt, undefined);
});

Deno.test("receiptsOfRunView: takes the receipts on steps still waiting in the view of that run, keyed by wait id (swamp-club#4338)", () => {
  const runId = crypto.randomUUID();
  const waiting = crypto.randomUUID();
  const moved = crypto.randomUUID();
  const receipt = {
    id: crypto.randomUUID(),
    waitId: waiting,
    receivedAt: "2026-01-01T00:00:00.000Z",
    submittedBy: "user:member-1",
  };
  const view = {
    id: runId,
    status: "suspended",
    jobs: [{
      name: "main",
      steps: [
        { name: "review", status: "waiting", wait: { id: waiting, receipt } },
        {
          name: "done",
          status: "succeeded",
          wait: { id: moved, receipt: { ...receipt, waitId: moved } },
        },
        { name: "odd", status: "waiting", wait: { id: moved, receipt } },
      ],
    }],
  };
  assertEquals([...receiptsOfRunView(view, runId).entries()], [[
    waiting,
    receipt,
  ]]);
  assertEquals(receiptsOfRunView(view, crypto.randomUUID()).size, 0);
  assertEquals(receiptsOfRunView(null, runId).size, 0);
  assertEquals(receiptsOfRunView({ id: runId, jobs: "x" }, runId).size, 0);
});

function runInFlight(): { run: WorkflowRun; start: StepStart } {
  const workflow = RealWorkflow.create({
    name: "my-workflow",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
          Step.create({ name: "t", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const run = RealWorkflowRun.create(workflow);
  run.start();
  const start = StepStart.create({
    workflowId: run.workflowId,
    runId: run.id,
    jobName: "main",
    stepName: "s",
    startedAt: Date.parse("2026-11-04T01:00:00.000Z"),
  });
  return { run, start };
}

function completedView(events: WorkflowHistoryGetEvent[]) {
  const completed = events.find((event) => event.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("no completed event");
  return completed.data;
}

Deno.test("workflowHistoryGet: a running run's step the start journal shows started reads running, and its job", async () => {
  const { run, start } = runInFlight();
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(run),
    findStepStarts: () => Promise.resolve([start]),
  });

  const view = completedView(
    await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
    ),
  );

  assertEquals(view.jobs[0].status, "running");
  assertEquals(
    view.jobs[0].steps.map((step) => [step.name, step.status]),
    [["s", "running"], ["t", "pending"]],
  );
});

Deno.test("workflowHistoryGet: reads no start journal for a run that is not running", async () => {
  let read = 0;
  const deps = makeDeps({
    findLatestRun: () => Promise.resolve(runWithOneStep()),
    findStepStarts: () => {
      read++;
      return Promise.resolve([]);
    },
  });
  await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(createLibSwampContext(), deps, "my-workflow"),
  );
  assertEquals(read, 0);
});

Deno.test("createWorkflowHistoryGetDeps: a run recorded with its step pending reads running from the start journal the repository holds", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp_history_get_starts_" });
  try {
    const { run, start } = runInFlight();
    const runRepo = new YamlWorkflowRunRepository(dir);
    await runRepo.save(run.workflowId as WorkflowId, run);
    await runRepo.writeStepStart(start);

    const view = completedView(
      await collect<WorkflowHistoryGetEvent>(
        workflowHistoryGet(
          createLibSwampContext(),
          createWorkflowHistoryGetDeps(dir),
          run.id,
        ),
      ),
    );

    assertEquals(view.status, "running");
    assertEquals(view.jobs[0].status, "running");
    assertEquals(view.jobs[0].steps[0].status, "running");
    assertEquals(view.jobs[0].steps[0].startedAt, "2026-11-04T01:00:00.000Z");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

function fanOutRun(options: { evaluated?: boolean } = {}): {
  run: WorkflowRun;
  workflow: Workflow;
} {
  const workflow = RealWorkflow.create({
    name: "fleet",
    jobs: [
      Job.create({
        name: "patch",
        fanOut: { offline: "skip", minWorkers: 2 },
        labels: { role: "web" },
        steps: [
          Step.create({
            name: "apply",
            task: StepTask.directExecution("command/shell", "host", "run"),
          }),
        ],
      }),
    ],
  });
  const data = RealWorkflowRun.create(workflow).toData();
  data.status = "failed";
  data.jobs = [{
    jobName: "patch",
    status: "failed",
    steps: [
      {
        stepName: "patch[approve-plan]",
        status: "succeeded",
        startedAt: "2026-01-01T00:00:00.000Z",
        approvalDecision: {
          approved: true,
          decidedAt: "2026-01-01T00:00:30.000Z",
          decidedBy: "user-1",
          decidedByUsername: "ops",
          reason: "canary looked fine",
        },
      },
      {
        stepName: "apply[a]",
        status: "failed",
        startedAt: "2026-01-01T00:01:00.000Z",
        error: "boom",
      },
      {
        stepName: "apply[b]",
        status: "skipped",
        skipReason: { kind: "job_skipped" },
      },
    ],
    fanOutPlan: {
      members: [
        {
          worker: "a",
          instanceUuid: "uuid-a",
          disposition: "dispatch",
          batch: 0,
        },
        {
          worker: "b",
          instanceUuid: "uuid-b",
          disposition: "dispatch",
          batch: 1,
        },
      ],
      plannedLanes: 2,
      maxFailures: 0,
      batches: [["a"], ["b"]],
      lanes: ["a", "b"].map((worker) => ({
        name: `patch[${worker}]`,
        worker,
        instanceUuid: `uuid-${worker}`,
        steps: [],
      })),
    },
    fanOutSnapshot: { selector: { labels: { role: "web" } }, workers: [] },
    fanOutHalts: [{ batch: 1, maxFailures: 0, failed: ["a"], held: ["b"] }],
  }];
  if (options.evaluated !== false) {
    data.runPlan = { fingerprint: "fp", evaluatedWorkflowId: data.id };
  }
  return { run: RealWorkflowRun.fromData(data), workflow };
}

Deno.test("workflowHistoryGet: a fan-out job shows its plan, lanes, halt and gate, with the policy from the run's evaluated workflow", async () => {
  const { run, workflow } = fanOutRun();
  const looked: string[] = [];
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({
        findLatestRun: () => Promise.resolve(run),
        findEvaluatedWorkflow: (id) => {
          looked.push(id);
          return Promise.resolve(workflow);
        },
      }),
      "fleet",
    ),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("not completed");
  const fanOut = completed.data.jobs[0].fanOut!;
  assertEquals(looked, [run.id]);
  assertEquals(fanOut.policy, { offline: "skip", minWorkers: 2 });
  assertEquals(fanOut.selector, { labels: { role: "web" } });
  assertEquals(fanOut.budget, { allowed: 0, used: 1 });
  assertEquals(
    fanOut.members.map((member) => [member.worker, member.lane]),
    [["a", "failed"], ["b", "held"]],
  );
  assertEquals(fanOut.halts, [{
    reason: "budget",
    batch: 1,
    maxFailures: 0,
    failed: ["a"],
    held: ["b"],
  }]);
  assertEquals(fanOut.gates.length, 1);
  assertEquals(fanOut.gates[0].status, "approved");
  assertEquals(fanOut.gates[0].approval?.approvedByUsername, "ops");
  assertEquals(fanOut.gates[0].approval?.reason, "canary looked fine");
  assertEquals(JSON.stringify(completed.data).includes("uuid-"), false);
});

Deno.test("workflowHistoryGet: a fan-out run whose evaluated workflow is gone or unreadable shows no policy and still completes", async () => {
  for (
    const lookup of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error("unreadable")),
    ]
  ) {
    const { run } = fanOutRun();
    const events = await collect<WorkflowHistoryGetEvent>(
      workflowHistoryGet(
        createLibSwampContext(),
        makeDeps({
          findLatestRun: () => Promise.resolve(run),
          findEvaluatedWorkflow: lookup,
        }),
        "fleet",
      ),
    );
    const completed = events.find((e) => e.kind === "completed");
    if (completed?.kind !== "completed") throw new Error("not completed");
    assertEquals(completed.data.jobs[0].fanOut?.policy, undefined);
    assertEquals(completed.data.jobs[0].fanOut?.plannedLanes, 2);
  }
});

Deno.test("workflowHistoryGet: a run with no fan-out job gets no fanOut and reads no evaluated workflow", async () => {
  const run = runWithOneStep();
  run.captureRunPlan("fp", run.id);
  let looked = 0;
  const events = await collect<WorkflowHistoryGetEvent>(
    workflowHistoryGet(
      createLibSwampContext(),
      makeDeps({
        findLatestRun: () => Promise.resolve(run),
        findEvaluatedWorkflow: () => {
          looked++;
          return Promise.resolve(null);
        },
      }),
      "my-workflow",
    ),
  );
  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind !== "completed") throw new Error("not completed");
  assertEquals(looked, 0);
  assertEquals("fanOut" in completed.data.jobs[0], false);
});
