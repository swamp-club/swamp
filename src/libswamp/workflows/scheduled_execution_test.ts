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

import { CancelIntentRecorder } from "../../domain/workflows/continuation_claim.ts";
import { assert, assertEquals, assertGreater } from "@std/assert";
import { type Span, trace } from "@opentelemetry/api";
import { isInterruption } from "../../domain/workflows/run_interruption.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { withSpan } from "../../infrastructure/tracing/mod.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  normalizeFireTime,
  type PendingRunHook,
  type ScheduledExecutionEvent,
  ScheduledExecutionService,
  type WorkflowExecutor,
} from "./scheduled_execution.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import type {
  SchedulePause,
  SchedulePauseRepository,
} from "../../domain/workflows/schedule_pause.ts";
import { ControlPlaneSchedulePauseRepository } from "../../infrastructure/persistence/control_plane_schedule_pause_repository.ts";
import type { WorkflowRunEvent, WorkflowRunInput } from "./run.ts";

function createTestWorkflow(
  name: string,
  schedule?: string,
  timezone?: string,
): Workflow {
  const step = Step.fromData({
    name: "step1",
    task: {
      type: "model_method",
      modelIdOrName: "test",
      methodName: "execute",
    },
    dependsOn: [],
    weight: 0,
    allowFailure: false,
  });
  const job = Job.fromData({
    name: "job1",
    steps: [step.toData()],
    dependsOn: [],
    weight: 0,
  });
  return Workflow.create({
    name,
    trigger: schedule
      ? { schedule, ...(timezone ? { timezone } : {}) }
      : undefined,
    jobs: [job],
  });
}

function createMockWorkflowRepo(
  workflows: Workflow[],
): WorkflowRepository {
  return {
    findAll: () => Promise.resolve(workflows),
    findById: (id: WorkflowId) =>
      Promise.resolve(workflows.find((w) => w.id === id) ?? null),
    findByName: (name: string) =>
      Promise.resolve(workflows.find((w) => w.name === name) ?? null),
    save: () => Promise.resolve(),
    create: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    nextId: () => crypto.randomUUID() as WorkflowId,
    getPath: () => "",
  };
}

Deno.test("ScheduledExecutionService: registers schedules from existing workflows", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].cronExpression, "0 * * * *");
  assertEquals(schedules[0].workflowName, "scheduled-wf");

  const registered = events.filter((e) => e.kind === "schedule_registered");
  assertEquals(registered.length, 1);

  await service.stop();
});

Deno.test("ScheduledExecutionService: ignores workflows without schedules", async () => {
  const wf = createTestWorkflow("no-schedule-wf");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));

  assertEquals(service.listSchedules().length, 0);
  assertEquals(events.length, 0);

  await service.stop();
});

Deno.test("ScheduledExecutionService: emits schedule_failed when workflow run has failed status", async () => {
  const wf = createTestWorkflow("fail-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (
      _input,
      _signal,
      onEvent: (event: WorkflowRunEvent) => void,
    ) => {
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: "fail-wf",
        jobs: [],
      });
      onEvent({
        kind: "completed",
        run: {
          id: "run-1",
          workflowId: wf.id,
          workflowName: "fail-wf",
          status: "failed",
          jobs: [{
            name: "job1",
            status: "failed",
            steps: [{
              name: "step1",
              status: "failed",
              error: "CEL type mismatch",
            }],
          }],
        },
      });
      return Promise.resolve();
    },
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_failed"),
    "schedule_failed event",
  );
  await service.stop();

  const failed = events.filter((e) => e.kind === "schedule_failed");
  assertEquals(failed.length >= 1, true);
  for (const event of failed) {
    assertEquals(
      (event as { kind: "schedule_failed"; error: string }).error,
      "CEL type mismatch",
    );
  }

  const completed = events.filter((e) => e.kind === "schedule_completed");
  assertEquals(completed.length, 0);
});

Deno.test("ScheduledExecutionService: emits schedule_failed when workflow yields error event without completed", async () => {
  const wf = createTestWorkflow("error-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (
      _input,
      _signal,
      onEvent: (event: WorkflowRunEvent) => void,
    ) => {
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: "error-wf",
        jobs: [],
      });
      onEvent({
        kind: "error",
        error: {
          code: "workflow_execution_failed",
          message: "Unknown model type: @acme/missing",
        },
      });
      return Promise.resolve();
    },
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_failed"),
    "schedule_failed event",
  );
  await service.stop();

  const failed = events.filter((e) => e.kind === "schedule_failed");
  assertEquals(failed.length >= 1, true);
  for (const event of failed) {
    assertEquals(
      (event as { kind: "schedule_failed"; error: string }).error,
      "Unknown model type: @acme/missing",
    );
  }

  const completed = events.filter((e) => e.kind === "schedule_completed");
  assertEquals(completed.length, 0);
});

Deno.test("ScheduledExecutionService: emits schedule_failed when no terminal event is yielded", async () => {
  const wf = createTestWorkflow("silent-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_failed"),
    "schedule_failed event",
  );
  await service.stop();

  const failed = events.filter((e) => e.kind === "schedule_failed");
  assertEquals(failed.length >= 1, true);
  for (const event of failed) {
    assertEquals(
      (event as { kind: "schedule_failed"; error: string }).error,
      "workflow did not complete",
    );
  }

  const completed = events.filter((e) => e.kind === "schedule_completed");
  assertEquals(completed.length, 0);
});

Deno.test("ScheduledExecutionService: emits schedule_suspended when workflow yields suspended event", async () => {
  const wf = createTestWorkflow("gated-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (
      _input,
      _signal,
      onEvent: (event: WorkflowRunEvent) => void,
    ) => {
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: "gated-wf",
        jobs: [],
      });
      onEvent({
        kind: "suspended",
        run: {
          id: "run-1",
          workflowId: wf.id,
          workflowName: "gated-wf",
          status: "suspended",
          jobs: [{
            name: "job1",
            status: "running",
            steps: [{
              name: "step1",
              status: "running",
            }],
          }],
        },
        jobId: "job1",
        stepId: "step1",
        prompt: "Approve deployment?",
      });
      return Promise.resolve();
    },
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_suspended"),
    "schedule_suspended event",
  );
  await service.stop();

  const suspended = events.filter((e) => e.kind === "schedule_suspended");
  assertEquals(suspended.length >= 1, true);
  for (const event of suspended) {
    assertEquals(
      (event as { kind: "schedule_suspended"; runId: string }).runId,
      "run-1",
    );
  }

  const failed = events.filter((e) => e.kind === "schedule_failed");
  assertEquals(failed.length, 0);

  const completed = events.filter((e) => e.kind === "schedule_completed");
  assertEquals(completed.length, 0);
});

Deno.test("ScheduledExecutionService: stop clears schedules", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 * * * *");

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start();
  assertEquals(service.listSchedules().length, 1);

  await service.stop();
  assertEquals(service.listSchedules().length, 0);
});

function createBlockingExecutor() {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const executeWorkflow: WorkflowExecutor = (input, signal, onEvent) => {
    signals.push(signal);
    onEvent({
      kind: "started",
      runId: `run-${signals.length}`,
      workflowName: input.workflowIdOrName,
      jobs: [],
    });
    return new Promise<void>((resolve) => {
      gate.promise.then(resolve);
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  return { executeWorkflow, signals, release: () => gate.resolve() };
}

Deno.test("ScheduledExecutionService.drain: waits for the in-flight run to finish without aborting it", async () => {
  const executor = createBlockingExecutor();
  // A far-off schedule gives the test a visible sign that the drain has
  // stopped the scheduler and reached its wait.
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([
      createTestWorkflow("yearly-wf", "0 0 1 1 *"),
    ]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
  await waitFor(() => executor.signals.length === 1, "run started");

  const order: string[] = [];
  const drain = service.drain(60_000).then(() => order.push("drained"));
  await waitFor(() => service.listSchedules().length === 0, "scheduler stop");

  order.push("released");
  executor.release();
  await drain;
  assertEquals(order, ["released", "drained"]);
  assertEquals(executor.signals[0].aborted, false);
  await service.stop();
});

Deno.test("ScheduledExecutionService.drain: returns at the timeout and stop then aborts the run", async () => {
  const executor = createBlockingExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
  await waitFor(() => executor.signals.length === 1, "run started");

  await service.drain(1);
  assertEquals(executor.signals[0].aborted, false);

  await service.stop();
  assertEquals(executor.signals[0].aborted, true);
});

Deno.test("ScheduledExecutionService.stop: reports the run it aborted, with the server shutdown reason", async () => {
  const executor = createBlockingExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
  await waitFor(() => executor.signals.length === 1, "run started");

  const aborted = await service.stop();

  assertEquals(abortMessage(executor.signals[0]), "server shutdown");
  assertEquals(
    aborted.map(({ runId, workflowName }) => ({ runId, workflowName })),
    [{ runId: "run-1", workflowName: "wf" }],
  );
  assertEquals(aborted[0].startedAt instanceof Date, true);
});

Deno.test("ScheduledExecutionService.stop: with an abort grace, a run that ignores the abort is reported as an interruption and left in flight", async () => {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (input, signal, onEvent) => {
      signals.push(signal);
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: input.workflowIdOrName,
        jobs: [],
      });
      return gate.promise;
    },
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
  await waitFor(() => signals.length === 1, "run started");

  const aborted = await service.stop(10);

  assertEquals(isInterruption(signals[0]), true);
  assertEquals(aborted.map(({ runId }) => runId), ["run-1"]);
  assertEquals(service.hasUnsettledRuns(), true);
  gate.resolve();
  await waitFor(() => !service.hasUnsettledRuns(), "the run settles");
});

Deno.test("ScheduledExecutionService.stop: leaves out a run a user cancelled first, so it stays cancelled", async () => {
  const executor = createBlockingExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
  await waitFor(() => executor.signals.length === 1, "run started");
  assertEquals(service.cancelByRunId("run-1", "cancelled by user:alice"), true);

  assertEquals(await service.stop(), []);
  assertEquals(abortMessage(executor.signals[0]), "cancelled by user:alice");
});

Deno.test("ScheduledExecutionService.stop: a run aborted before its started event is reported once it starts, and one that never starts is not", async () => {
  for (const startsOnAbort of [true, false]) {
    const signals: AbortSignal[] = [];
    const executeWorkflow: WorkflowExecutor = (input, signal, onEvent) => {
      signals.push(signal);
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          if (startsOnAbort) {
            onEvent({
              kind: "started",
              runId: "late-run",
              workflowName: input.workflowIdOrName,
              jobs: [],
            });
          }
          resolve();
        }, { once: true });
      });
    };
    const service = new ScheduledExecutionService({
      workflowRepo: createMockWorkflowRepo([]),
      repoDir: "/tmp/nonexistent-test-repo",
      executeWorkflow,
    });
    await service.start();
    service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
    await waitFor(() => signals.length === 1, "run dequeued");

    const aborted = await service.stop();

    assertEquals(
      aborted.map((run) => run.runId),
      startsOnAbort ? ["late-run"] : [],
    );
  }
});

Deno.test("ScheduledExecutionService.enqueueForReplay: reports whether it queued the run, false once draining or for a run already held (swamp-club#4660)", async () => {
  const executor = createBlockingExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  assertEquals(
    service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" }),
    true,
  );
  assertEquals(
    service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" }),
    false,
  );
  await service.drain(0);
  assertEquals(
    service.enqueueForReplay({ pendingRunId: "p-2", workflowIdOrName: "wf" }),
    false,
  );
  await service.stop();
});

async function withRunInFlight(
  fn: (
    service: ScheduledExecutionService,
    signal: AbortSignal,
  ) => void | Promise<void>,
): Promise<void> {
  const executor = createBlockingExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  try {
    service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf" });
    await waitFor(() => executor.signals.length === 1, "run started");
    await fn(service, executor.signals[0]);
  } finally {
    await service.stop();
  }
}

function abortMessage(signal: AbortSignal): string | undefined {
  return signal.reason instanceof Error ? signal.reason.message : undefined;
}

Deno.test("ScheduledExecutionService.cancelByRunId: aborts the run with the reason given", async () => {
  await withRunInFlight((service, signal) => {
    assertEquals(
      service.cancelByRunId("run-1", "cancelled by user:alice"),
      true,
    );
    assertEquals(abortMessage(signal), "cancelled by user:alice");
  });
});

Deno.test("ScheduledExecutionService.cancelByRunId: leaves the run alone for an unknown id", async () => {
  await withRunInFlight((service, signal) => {
    assertEquals(
      service.cancelByRunId("run-9", "cancelled by user:alice"),
      false,
    );
    assertEquals(signal.aborted, false);
  });
});

Deno.test("ScheduledExecutionService.workflowOfRun: names the workflow holding the run, and none for an unknown or empty id", async () => {
  await withRunInFlight((service) => {
    assertEquals(service.workflowOfRun("run-1")?.id !== undefined, true);
    assertEquals(service.workflowOfRun("run-9"), undefined);
    assertEquals(service.workflowOfRun(""), undefined);
  });
});

Deno.test("ScheduledExecutionService.cancelAllRuns: aborts every run with the reason given", async () => {
  await withRunInFlight((service, signal) => {
    assertEquals(service.cancelAllRuns("cancelled by user:bob"), 1);
    assertEquals(abortMessage(signal), "cancelled by user:bob");
  });
});

Deno.test("ScheduledExecutionService: cancels with the default reason when none is given", async () => {
  await withRunInFlight((service, signal) => {
    assertEquals(service.cancelByRunId("run-1"), true);
    assertEquals(abortMessage(signal), "cancelled by user");
  });
  await withRunInFlight((service, signal) => {
    assertEquals(service.cancelAllRuns(), 1);
    assertEquals(abortMessage(signal), "cancelled by user");
  });
});

Deno.test("ScheduledExecutionService.drain: drops queued runs but keeps their pending entries", async () => {
  const executor = createBlockingExecutor();
  const deleted: string[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    pendingRunHook: {
      enqueue: () => Promise.resolve(),
      delete: (id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    },
  });
  await service.start();
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf-a" });
  service.enqueueForReplay({ pendingRunId: "p-2", workflowIdOrName: "wf-b" });
  await waitFor(() => executor.signals.length === 1, "first run started");

  await service.drain(0);
  service.enqueueForReplay({ pendingRunId: "p-3", workflowIdOrName: "wf-c" });
  executor.release();
  await service.stop();

  assertEquals(executor.signals.length, 1);
  assertEquals(deleted, ["p-1"]);
});

Deno.test("ScheduledExecutionService.drain: waits for a fire claimed as the drain starts to be recorded for replay", async () => {
  // Fires every second, so more than one fire may reach the dedup gate
  // before the drain stops the scheduler; every one must be recorded.
  const wf = createTestWorkflow("drain-fire-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  const dedupGate = Promise.withResolvers<boolean>();
  const enqueueGate = Promise.withResolvers<void>();
  const enqueued: string[] = [];
  const deleted: string[] = [];
  let dedupCalls = 0;
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    cronFireDedup: () => {
      dedupCalls++;
      return dedupGate.promise;
    },
    pendingRunHook: {
      enqueue: async (entry) => {
        await enqueueGate.promise;
        enqueued.push(entry.workflowIdOrName);
      },
      delete: (id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    },
  });
  await service.start((e) => events.push(e));
  await waitFor(() => dedupCalls > 0, "cron fire reached dedup");

  const order: string[] = [];
  const drain = service.drain(0).then(() => order.push("drained"));
  dedupGate.resolve(true);
  await waitFor(() => service.listSchedules().length === 0, "scheduler stop");
  order.push("released");
  enqueueGate.resolve();
  await drain;
  await service.stop();

  assertEquals(order, ["released", "drained"]);
  assertGreater(enqueued.length, 0);
  assertEquals(enqueued.every((name) => name === "drain-fire-wf"), true);
  assertEquals(deleted, []);
  assertEquals(executions, 0);
  assertEquals(events.filter((e) => e.kind === "schedule_fired").length, 0);
});

Deno.test("ScheduledExecutionService.drain: a run dequeued but not yet started stays pending", async () => {
  const wf = createTestWorkflow("dequeued-wf", "* * * * * *");
  const enqueueGate = Promise.withResolvers<void>();
  let enqueueCalls = 0;
  const deleted: string[] = [];
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    pendingRunHook: {
      enqueue: () => {
        enqueueCalls++;
        return enqueueGate.promise;
      },
      delete: (id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    },
  });
  await service.start();
  // processQueue has taken the fire off the queue and waits on its write.
  await waitFor(() => enqueueCalls > 0, "fire enqueued");

  const drain = service.drain(0);
  enqueueGate.resolve();
  await drain;
  await service.stop();

  assertEquals(executions, 0);
  assertEquals(deleted, []);
});

Deno.test("ScheduledExecutionService: cronFireDedup returning true allows execution", async () => {
  const wf = createTestWorkflow("dedup-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    cronFireDedup: () => Promise.resolve(true),
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_fired"),
    "schedule_fired event",
  );
  await service.stop();

  const fired = events.filter((e) => e.kind === "schedule_fired");
  assertEquals(fired.length >= 1, true);
  const skipped = events.filter((e) =>
    e.kind === "schedule_skipped" &&
    (e as { dedupSkip?: boolean }).dedupSkip === true
  );
  assertEquals(skipped.length, 0);
});

Deno.test("ScheduledExecutionService: cronFireDedup returning false skips execution", async () => {
  const wf = createTestWorkflow("dedup-skip-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  let executionCount = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executionCount++;
      return Promise.resolve();
    },
    cronFireDedup: () => Promise.resolve(false),
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "schedule_skipped event",
  );
  await service.stop();

  const skipped = events.filter((e) =>
    e.kind === "schedule_skipped" &&
    (e as { dedupSkip?: boolean }).dedupSkip === true
  );
  assertEquals(skipped.length >= 1, true);

  const fired = events.filter((e) => e.kind === "schedule_fired");
  assertEquals(fired.length, 0);
  assertEquals(executionCount, 0);
});

Deno.test("ScheduledExecutionService: cronFireDedup error falls through to execution", async () => {
  const wf = createTestWorkflow("dedup-error-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    cronFireDedup: () => Promise.reject(new Error("S3 unreachable")),
  });

  await service.start((e) => events.push(e));

  await waitFor(
    () => events.some((e) => e.kind === "schedule_fired"),
    "schedule_fired event",
  );
  await service.stop();

  const fired = events.filter((e) => e.kind === "schedule_fired");
  assertEquals(fired.length >= 1, true);
  const skipped = events.filter((e) =>
    e.kind === "schedule_skipped" &&
    (e as { dedupSkip?: boolean }).dedupSkip === true
  );
  assertEquals(skipped.length, 0);
});

Deno.test("ScheduledExecutionService: a cronFireDedup that never settles times out and the fire runs", async () => {
  const wf = createTestWorkflow("dedup-hang-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const mockRepo = createMockWorkflowRepo([wf]);
  let executionCount = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executionCount++;
      return Promise.resolve();
    },
    cronFireDedup: () => new Promise<boolean>(() => {}),
    cronFireDedupTimeoutMs: 50,
  });

  await service.start((e) => events.push(e));

  await waitFor(() => executionCount >= 1, "a fire past its stalled claim");
  await service.stop();

  assertGreater(
    events.filter((e) => e.kind === "schedule_fired").length,
    0,
  );
  const skipped = events.filter((e) =>
    e.kind === "schedule_skipped" &&
    (e as { dedupSkip?: boolean }).dedupSkip === true
  );
  assertEquals(skipped.length, 0);
});

Deno.test("ScheduledExecutionService: every fire whose claim stalls still reaches execution", async () => {
  const wf = createTestWorkflow("dedup-hang-many-wf", "* * * * * *");

  const mockRepo = createMockWorkflowRepo([wf]);
  let claims = 0;
  let executionCount = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executionCount++;
      return Promise.resolve();
    },
    cronFireDedup: () => {
      claims++;
      return new Promise<boolean>(() => {});
    },
    cronFireDedupTimeoutMs: 50,
  });

  await service.start(() => {});

  await waitFor(() => claims >= 3, "three stalled claims");
  const made = claims;
  await waitFor(
    () => executionCount >= made,
    "every stalled claim to reach execution",
  );
  await service.stop();
});

Deno.test("ScheduledExecutionService: pendingRunHook delete awaits enqueue before running", async () => {
  const wf = createTestWorkflow("hook-order-wf", "* * * * * *");
  const ops: string[] = [];

  const hook: PendingRunHook = {
    enqueue: async (_entry) => {
      ops.push("enqueue-start");
      await new Promise<void>((r) => setTimeout(r, 50));
      ops.push("enqueue-done");
    },
    delete: (_id) => {
      ops.push("delete");
      return Promise.resolve();
    },
  };

  const mockRepo = createMockWorkflowRepo([wf]);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    pendingRunHook: hook,
  });

  await service.start();
  await waitFor(
    () => ops.includes("delete"),
    "pendingRunHook delete call",
  );
  await service.stop();

  assertGreater(ops.length, 2);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i] === "delete") {
      assertGreater(i, 0);
      assertEquals(ops[i - 1], "enqueue-done");
    }
  }
});

Deno.test("ScheduledExecutionService: trigger override adds schedule to unscheduled workflow", async () => {
  const wf = createTestWorkflow("unscheduled-wf");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["unscheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start((e) => events.push(e));

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].cronExpression, "0 3 * * *");

  await service.stop();
});

Deno.test("ScheduledExecutionService: trigger override replaces existing schedule", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["scheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start((e) => events.push(e));

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].cronExpression, "0 3 * * *");

  await service.stop();
});

Deno.test("ScheduledExecutionService: registers a workflow's schedule in its trigger.timezone", async () => {
  const wf = createTestWorkflow("zoned-wf", "0 7 * * *", "Europe/Berlin");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));

  const [schedule] = service.listSchedules();
  assertEquals(schedule.timezone, "Europe/Berlin");
  const nextRun = schedule.nextRun!;
  assertEquals(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      hour: "2-digit",
      minute: "2-digit",
    }).format(nextRun),
    "07:00",
  );
  const registered = events.find((e) => e.kind === "schedule_registered");
  assertEquals(
    registered?.kind === "schedule_registered" ? registered.timezone : null,
    "Europe/Berlin",
  );

  await service.stop();
});

Deno.test("ScheduledExecutionService: an override schedule is read in the override's zone, never the workflow's", async () => {
  const unzoned = createTestWorkflow("unzoned-wf", "0 12 * * *", "Asia/Tokyo");
  const zoned = createTestWorkflow("zoned-wf", "0 12 * * *", "Asia/Tokyo");
  const inputsOnly = createTestWorkflow(
    "inputs-wf",
    "0 12 * * *",
    "Asia/Tokyo",
  );

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([unzoned, zoned, inputsOnly]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["unzoned-wf", { schedule: "0 3 * * *" }],
      ["zoned-wf", { schedule: "0 3 * * *", timezone: "Europe/Berlin" }],
      ["inputs-wf", { inputs: { a: 1 } }],
    ]),
  });

  await service.start();

  const zones = new Map(
    service.listSchedules().map((s) => [s.workflowName, s.timezone]),
  );
  assertEquals(zones.get("unzoned-wf"), undefined);
  assertEquals(zones.get("zoned-wf"), "Europe/Berlin");
  assertEquals(zones.get("inputs-wf"), "Asia/Tokyo");

  await service.stop();
});

Deno.test("ScheduledExecutionService: trigger override for unknown workflow is skipped", async () => {
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["nonexistent-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start((e) => events.push(e));

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 0);

  await service.stop();
});

Deno.test("ScheduledExecutionService: trigger override inputs are passed to executeWorkflow at fire time", async () => {
  const wf = createTestWorkflow("input-override-wf", "* * * * * *");
  const capturedInputs: WorkflowRunInput[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (input, _signal, onEvent) => {
      capturedInputs.push(input);
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: wf.name,
        jobs: [],
      });
      onEvent({
        kind: "completed",
        run: {
          id: "run-1",
          workflowId: wf.id,
          workflowName: wf.name,
          status: "succeeded",
          jobs: [],
        },
      });
      return Promise.resolve();
    },
    triggerOverrides: new Map([
      ["input-override-wf", { inputs: { channel: "#alerts", count: 5 } }],
    ]),
  });

  await service.start();
  await waitFor(
    () => capturedInputs.length > 0,
    "fire with override inputs",
  );
  await service.stop();

  assertGreater(capturedInputs.length, 0);
  assertEquals(capturedInputs[0].inputs, { channel: "#alerts", count: 5 });
});

Deno.test("ScheduledExecutionService: inputs-only override on unscheduled workflow is a no-op", async () => {
  const wf = createTestWorkflow("unscheduled-wf");

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["unscheduled-wf", { inputs: { channel: "#alerts" } }],
    ]),
  });

  await service.start();

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 0);

  await service.stop();
});

Deno.test("ScheduledExecutionService: no trigger overrides works as before", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 * * * *");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));

  const schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].cronExpression, "0 * * * *");

  await service.stop();
});

Deno.test("getTriggerOverride: returns the override the service applies, before and after an update", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["scheduled-wf", { schedule: "0 3 * * *", inputs: { env: "prod" } }],
    ]),
  });

  await service.start();
  assertEquals(service.getTriggerOverride("scheduled-wf"), {
    schedule: "0 3 * * *",
    inputs: { env: "prod" },
  });
  assertEquals(service.getTriggerOverride("other-wf"), undefined);

  await service.updateTriggerOverrides(new Map());
  assertEquals(service.getTriggerOverride("scheduled-wf"), undefined);

  await service.stop();
});

Deno.test("updateTriggerOverrides: adding a new override registers the schedule", async () => {
  const wf = createTestWorkflow("unscheduled-wf");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start((e) => events.push(e));
  assertEquals(service.listSchedules().length, 0);

  const changed = await service.updateTriggerOverrides(
    new Map([["unscheduled-wf", { schedule: "0 6 * * *" }]]),
  );

  assertEquals(changed, 1);
  const schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].cronExpression, "0 6 * * *");

  await service.stop();
});

Deno.test("updateTriggerOverrides: changing an override re-registers with new schedule", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");
  const events: ScheduledExecutionEvent[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["scheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start((e) => events.push(e));
  assertEquals(service.listSchedules()[0].cronExpression, "0 3 * * *");

  const changed = await service.updateTriggerOverrides(
    new Map([["scheduled-wf", { schedule: "0 6 * * *" }]]),
  );

  assertEquals(changed, 1);
  assertEquals(service.listSchedules()[0].cronExpression, "0 6 * * *");

  await service.stop();
});

Deno.test("updateTriggerOverrides: a zone-only change re-registers the schedule in the new zone", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["scheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start();
  assertEquals(service.listSchedules()[0].timezone, undefined);

  const changed = await service.updateTriggerOverrides(
    new Map([["scheduled-wf", {
      schedule: "0 3 * * *",
      timezone: "America/New_York",
    }]]),
  );

  assertEquals(changed, 1);
  assertEquals(service.listSchedules()[0].timezone, "America/New_York");

  await service.stop();
});

Deno.test("updateTriggerOverrides: removing an override falls back to built-in schedule", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["scheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start();
  assertEquals(service.listSchedules()[0].cronExpression, "0 3 * * *");

  const changed = await service.updateTriggerOverrides(new Map());

  assertEquals(changed, 1);
  assertEquals(service.listSchedules()[0].cronExpression, "0 12 * * *");

  await service.stop();
});

Deno.test("updateTriggerOverrides: removing override for override-only workflow unregisters it", async () => {
  const wf = createTestWorkflow("unscheduled-wf");

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: new Map([
      ["unscheduled-wf", { schedule: "0 3 * * *" }],
    ]),
  });

  await service.start();
  assertEquals(service.listSchedules().length, 1);

  const changed = await service.updateTriggerOverrides(new Map());

  assertEquals(changed, 1);
  assertEquals(service.listSchedules().length, 0);

  await service.stop();
});

Deno.test("updateTriggerOverrides: no-op when overrides unchanged", async () => {
  const wf = createTestWorkflow("scheduled-wf", "0 12 * * *");

  const overrides = new Map([
    ["scheduled-wf", { schedule: "0 3 * * *" }],
  ]);

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    triggerOverrides: overrides,
  });

  await service.start();

  const changed = await service.updateTriggerOverrides(
    new Map([["scheduled-wf", { schedule: "0 3 * * *" }]]),
  );

  assertEquals(changed, 0);

  await service.stop();
});

Deno.test("updateTriggerOverrides: inputs-only change is detected", async () => {
  const wf = createTestWorkflow("scheduled-wf", "* * * * * *");
  const capturedInputs: WorkflowRunInput[] = [];

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (input, _signal, onEvent) => {
      capturedInputs.push(input);
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: wf.name,
        jobs: [],
      });
      onEvent({
        kind: "completed",
        run: {
          id: "run-1",
          workflowId: wf.id,
          workflowName: wf.name,
          status: "succeeded",
          jobs: [],
        },
      });
      return Promise.resolve();
    },
    triggerOverrides: new Map([
      ["scheduled-wf", { inputs: { channel: "#old" } }],
    ]),
  });

  await service.start();

  const changed = await service.updateTriggerOverrides(
    new Map([["scheduled-wf", { inputs: { channel: "#new" } }]]),
  );
  assertEquals(changed, 1);

  await waitFor(
    () => capturedInputs.at(-1)?.inputs?.["channel"] === "#new",
    "fire with updated override inputs",
  );
  await service.stop();

  assertGreater(capturedInputs.length, 0);
  const lastInput = capturedInputs[capturedInputs.length - 1];
  assertEquals(lastInput.inputs, { channel: "#new" });
});

Deno.test("updateTriggerOverrides: override for unknown workflow is skipped", async () => {
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start();

  const changed = await service.updateTriggerOverrides(
    new Map([["nonexistent-wf", { schedule: "0 3 * * *" }]]),
  );

  assertEquals(changed, 0);
  assertEquals(service.listSchedules().length, 0);

  await service.stop();
});

Deno.test("ScheduledExecutionService: rescanWorkflows registers new workflows added after start", async () => {
  const wf1 = createTestWorkflow("existing-wf", "0 * * * *");
  const workflows = [wf1];

  const mockRepo = createMockWorkflowRepo(workflows);
  const service = new ScheduledExecutionService({
    workflowRepo: mockRepo,
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
  });

  await service.start();

  let schedules = service.listSchedules();
  assertEquals(schedules.length, 1);
  assertEquals(schedules[0].workflowName, "existing-wf");

  const wf2 = createTestWorkflow("new-wf", "30 * * * *");
  workflows.push(wf2);

  await service.rescanWorkflows();

  schedules = service.listSchedules();
  assertEquals(schedules.length, 2);
  const names = schedules.map((s) => s.workflowName).sort();
  assertEquals(names, ["existing-wf", "new-wf"]);

  await service.stop();
});

Deno.test("normalizeFireTime: truncates milliseconds and replaces colons for Windows compat", () => {
  assertEquals(
    normalizeFireTime(new Date("2026-08-01T12:30:45.123Z")),
    "2026-08-01T12-30-45Z",
  );
  assertEquals(
    normalizeFireTime(new Date("2026-08-01T00:00:00.000Z")),
    "2026-08-01T00-00-00Z",
  );
  assertEquals(
    normalizeFireTime(new Date("2026-12-31T23:59:59.999Z")),
    "2026-12-31T23-59-59Z",
  );
});

Deno.test("ScheduledExecutionService: records initiatedBy and emits schedule_started with runId and fireTime", async () => {
  const wf = createTestWorkflow("attributed-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  const inputs: WorkflowRunInput[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    initiatedBy: "service:scheduler",
    executeWorkflow: (input, _signal, onEvent) => {
      inputs.push(input);
      onEvent({ kind: "started", runId: "run-1" } as WorkflowRunEvent);
      return Promise.resolve();
    },
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_started"),
    "schedule_started event",
  );
  await service.stop();

  assertEquals(inputs[0].initiatedBy, "service:scheduler");
  const fired = events.find((e) => e.kind === "schedule_fired");
  const started = events.find((e) => e.kind === "schedule_started");
  assertEquals(started?.kind === "schedule_started" && started.runId, "run-1");
  assertEquals(
    started?.kind === "schedule_started" && started.replayed,
    false,
  );
  assertEquals(
    started?.kind === "schedule_started" && fired?.kind === "schedule_fired" &&
      started.fireTime === fired.fireTime,
    true,
  );
});

Deno.test("ScheduledExecutionService: skipped fires carry the fire time", async () => {
  const wf = createTestWorkflow("skip-time-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    cronFireDedup: () => Promise.resolve(false),
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "schedule_skipped event",
  );
  await service.stop();

  const skipped = events.find((e) => e.kind === "schedule_skipped");
  assertEquals(
    skipped?.kind === "schedule_skipped" &&
      !Number.isNaN(Date.parse(skipped.fireTime ?? "")),
    true,
  );
});

Deno.test("ScheduledExecutionService: a refused run never reaches the executor", async () => {
  const wf = createTestWorkflow("refused-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    authorizeRun: (request) =>
      Promise.resolve({
        allowed: false,
        workflowIdOrName: request.workflowName,
        reason: "denied",
      }),
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_denied"),
    "schedule_denied event",
  );
  await service.stop();

  assertEquals(executions, 0);
  const denied = events.find((e) => e.kind === "schedule_denied");
  assertEquals(denied?.kind === "schedule_denied" && denied.reason, "denied");
  assertEquals(
    denied?.kind === "schedule_denied" && typeof denied.fireTime,
    "string",
  );
});

Deno.test("ScheduledExecutionService: replayed runs are authorized and run the authorized workflow", async () => {
  const requests: { workflowName: string; replayed: boolean }[] = [];
  const executed: string[] = [];
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (input, _signal, onEvent) => {
      executed.push(input.workflowIdOrName);
      onEvent({ kind: "started", runId: "run-r" } as WorkflowRunEvent);
      return Promise.resolve();
    },
    authorizeRun: (request) => {
      requests.push({
        workflowName: request.workflowName,
        replayed: request.replayed,
      });
      return Promise.resolve({
        allowed: true,
        workflowIdOrName: "canonical-wf",
      });
    },
  });

  await service.start((e) => events.push(e));
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "wf-id" });
  await waitFor(() => executed.length === 1, "replayed run executed");
  await service.stop();

  assertEquals(requests, [{ workflowName: "wf-id", replayed: true }]);
  assertEquals(executed, ["canonical-wf"]);
  const started = events.find((e) => e.kind === "schedule_started");
  assertEquals(started?.kind === "schedule_started" && started.replayed, true);
  assertEquals(
    started?.kind === "schedule_started" && started.workflowName,
    "canonical-wf",
  );
  assertEquals(
    started?.kind === "schedule_started" && started.fireTime,
    undefined,
  );
});

Deno.test("ScheduledExecutionService: a throwing authorizer refuses the run and the queue keeps going", async () => {
  const executed: string[] = [];
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (input) => {
      executed.push(input.workflowIdOrName);
      return Promise.resolve();
    },
    authorizeRun: (request) =>
      request.workflowName === "broken"
        ? Promise.reject(new Error("policy exploded"))
        : Promise.resolve({
          allowed: true,
          workflowIdOrName: request.workflowName,
        }),
  });

  await service.start((e) => events.push(e));
  service.enqueueForReplay({ pendingRunId: "p-1", workflowIdOrName: "broken" });
  service.enqueueForReplay({ pendingRunId: "p-2", workflowIdOrName: "fine" });
  await waitFor(() => executed.length === 1, "second run executed");
  await service.stop();

  assertEquals(executed, ["fine"]);
  const denied = events.find((e) => e.kind === "schedule_denied");
  assertEquals(
    denied?.kind === "schedule_denied" &&
      denied.reason.includes("policy exploded"),
    true,
  );
});

Deno.test("ScheduledExecutionService: a nested workflow's started event does not retarget the run (swamp-club#2470)", async () => {
  const wf = createTestWorkflow("nested-started-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  let aborted = false;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: (_input, signal, onEvent) => {
      onEvent({ kind: "started", runId: "parent-1" } as WorkflowRunEvent);
      onEvent(
        {
          kind: "started",
          runId: "child-1",
          parentRunId: "parent-1",
        } as WorkflowRunEvent,
      );
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
    },
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_started"),
    "schedule_started event",
  );

  assertEquals(service.cancelByRunId("child-1"), false);
  assertEquals(service.cancelByRunId("parent-1"), true);
  await waitFor(() => aborted, "the parent run to be aborted");
  await service.stop();

  const started = events.filter((e) => e.kind === "schedule_started");
  assertEquals(started.length, 1);
  assertEquals(
    started[0].kind === "schedule_started" && started[0].runId,
    "parent-1",
  );
});

Deno.test("ScheduledExecutionService: each fire is the root of its own trace", async () => {
  const wf = createTestWorkflow("traced-wf", "* * * * * *");
  const dedupActiveSpans: (Span | undefined)[] = [];

  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      const service = new ScheduledExecutionService({
        workflowRepo: createMockWorkflowRepo([wf]),
        repoDir: "/tmp/nonexistent-test-repo",
        cronFireDedup: () => {
          dedupActiveSpans.push(trace.getActiveSpan());
          return Promise.resolve(true);
        },
        executeWorkflow: (_input, _signal, onEvent) =>
          withSpan("swamp.workflow.run", {}, () => {
            onEvent({
              kind: "started",
              runId: crypto.randomUUID(),
              workflowName: "traced-wf",
              jobs: [],
            });
            return Promise.resolve();
          }),
      });
      await service.start();
      await waitFor(
        () =>
          spans.filter((s) => s.name === "swamp.scheduled.fire").length >= 2,
        "two scheduled fires",
      );
      await service.stop();
    });

    const cli = findSpan(spans, "swamp.cli");
    const fires = spans.filter((s) => s.name === "swamp.scheduled.fire");
    const traceIds = new Set(fires.map((f) => f.spanContext().traceId));
    assertEquals(traceIds.size, fires.length);
    for (const fire of fires) {
      assertEquals(fire.parentSpanId, undefined);
      assert(fire.spanContext().traceId !== cli.spanContext().traceId);
    }
    for (const run of spans.filter((s) => s.name === "swamp.workflow.run")) {
      assert(fires.some((fire) => isChildOf(run, fire)));
    }
    assert(dedupActiveSpans.length >= 2);
    for (const active of dedupActiveSpans) assertEquals(active, undefined);
  });
});

interface HeldRun {
  workflow: string;
  signal: AbortSignal;
  release: () => void;
}

function createPerRunExecutor() {
  const runs: HeldRun[] = [];
  const inFlight = new Map<string, number>();
  let active = 0;
  let maxActive = 0;
  let maxSameWorkflow = 0;
  let finished = 0;
  const executeWorkflow: WorkflowExecutor = (input, signal, onEvent) => {
    const workflow = input.workflowIdOrName;
    const count = (inFlight.get(workflow) ?? 0) + 1;
    inFlight.set(workflow, count);
    maxSameWorkflow = Math.max(maxSameWorkflow, count);
    active++;
    maxActive = Math.max(maxActive, active);
    const done = Promise.withResolvers<void>();
    runs.push({ workflow, signal, release: () => done.resolve() });
    signal.addEventListener("abort", () => done.resolve(), { once: true });
    onEvent({
      kind: "started",
      runId: `run-${runs.length}`,
      workflowName: workflow,
      jobs: [],
    });
    return done.promise.then(() => {
      inFlight.set(workflow, (inFlight.get(workflow) ?? 1) - 1);
      active--;
      finished++;
    });
  };
  return {
    executeWorkflow,
    runs,
    maxActive: () => maxActive,
    maxSameWorkflow: () => maxSameWorkflow,
    finished: () => finished,
  };
}

function replay(service: ScheduledExecutionService, ...names: string[]) {
  for (const name of names) {
    service.enqueueForReplay({
      pendingRunId: crypto.randomUUID(),
      workflowIdOrName: name,
    });
  }
}

Deno.test("ScheduledExecutionService: by default runs one at a time in queue order", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  try {
    replay(service, "wf-a", "wf-b", "wf-c");
    for (const expected of [1, 2, 3]) {
      await waitFor(() => executor.runs.length === expected, "next run");
      executor.runs[expected - 1].release();
    }
    await waitFor(() => executor.finished() === 3, "all runs finished");
    assertEquals(executor.runs.map((run) => run.workflow), [
      "wf-a",
      "wf-b",
      "wf-c",
    ]);
    assertEquals(executor.maxActive(), 1);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: by default a queued run of another workflow waits for the in-flight one", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
  });
  await service.start();
  try {
    replay(service, "wf-a", "wf-b");
    await waitFor(() => executor.runs.length === 1, "first run");
    assertEquals(service.queueStatus("wf-b" as WorkflowId).queued, 1);
    executor.runs[0].release();
    await waitFor(() => executor.runs.length === 2, "second run");
    assertEquals(executor.runs[1].workflow, "wf-b");
    assertEquals(executor.maxActive(), 1);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: maxConcurrentRuns starts different workflows together", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 2,
  });
  await service.start();
  try {
    replay(service, "wf-a", "wf-b", "wf-c");
    await waitFor(() => executor.runs.length === 2, "two runs in flight");
    assertEquals(executor.runs.map((run) => run.workflow), ["wf-a", "wf-b"]);
    assertEquals(service.queueStatus("wf-c" as WorkflowId).queued, 1);
    executor.runs[1].release();
    await waitFor(() => executor.runs.length === 3, "third run");
    assertEquals(executor.runs[2].workflow, "wf-c");
    assertEquals(executor.maxActive(), 2);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a workflow never overlaps itself while others start", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 3,
  });
  await service.start();
  try {
    replay(service, "wf-a", "wf-a", "wf-b");
    await waitFor(() => executor.runs.length === 2, "two runs in flight");
    assertEquals(executor.runs.map((run) => run.workflow), ["wf-a", "wf-b"]);
    executor.runs[0].release();
    await waitFor(() => executor.runs.length === 3, "second wf-a");
    assertEquals(executor.runs[2].workflow, "wf-a");
    assertEquals(executor.maxSameWorkflow(), 1);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a replayed run waits for a fired run of the same workflow", async () => {
  const wf = createTestWorkflow("fired-wf", "* * * * * *");
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 3,
  });
  await service.start();
  try {
    // A cron fire (keyed by the workflow's id) is in flight.
    await waitFor(() => executor.runs.length === 1, "fired run");
    // The replay is keyed by name; another workflow queued after it runs.
    replay(service, "fired-wf", "other-wf");
    await waitFor(
      () => executor.runs.some((run) => run.workflow === "other-wf"),
      "other workflow run",
    );
    assertEquals(
      executor.runs.filter((run) => run.workflow === "fired-wf").length,
      1,
    );
    executor.runs[0].release();
    await waitFor(
      () =>
        executor.runs.filter((run) => run.workflow === "fired-wf").length >= 2,
      "replayed run",
    );
    assertEquals(executor.maxSameWorkflow(), 1);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a failed pending-run delete is logged and the queue keeps going", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    pendingRunHook: {
      enqueue: () => Promise.resolve(),
      delete: (id) =>
        id === "p-bad"
          ? Promise.reject(new Error("store down"))
          : Promise.resolve(),
    },
  });
  await service.start();
  try {
    service.enqueueForReplay({ pendingRunId: "p-bad", workflowIdOrName: "wf" });
    service.enqueueForReplay({ pendingRunId: "p-ok", workflowIdOrName: "wf" });
    await waitFor(() => executor.runs.length === 1, "next run");
    assertEquals(executor.runs[0].workflow, "wf");
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a rejected pending-run write is logged and the queue keeps going", async () => {
  const wf = createTestWorkflow("enqueue-fail-wf", "* * * * * *");
  let enqueueCalls = 0;
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    pendingRunHook: {
      enqueue: () =>
        ++enqueueCalls === 1
          ? Promise.reject(new Error("store down"))
          : Promise.resolve(),
      delete: () => Promise.resolve(),
    },
  });
  await service.start();
  try {
    await waitFor(() => executor.runs.length === 1, "a later fire runs");
    assertGreater(enqueueCalls, 1);
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a run that throws frees its workflow for the next run", async () => {
  let calls = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      calls++;
      return calls === 1
        ? Promise.reject(new Error("boom"))
        : Promise.resolve();
    },
    maxConcurrentRuns: 2,
  });
  await service.start();
  try {
    replay(service, "wf", "wf");
    await waitFor(() => calls === 2, "second run");
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService.drain: waits for every in-flight run", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 2,
  });
  await service.start();
  replay(service, "wf-a", "wf-b");
  await waitFor(() => executor.runs.length === 2, "two runs in flight");

  let drained = false;
  const drain = service.drain(60_000).then(() => drained = true);
  executor.runs[0].release();
  await waitFor(() => executor.finished() === 1, "first run finished");
  assertEquals(drained, false);
  executor.runs[1].release();
  await drain;
  assertEquals(executor.runs.some((run) => run.signal.aborted), false);
  await service.stop();
});

Deno.test("ScheduledExecutionService.stop: aborts every in-flight run", async () => {
  const executor = createPerRunExecutor();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 2,
  });
  await service.start();
  replay(service, "wf-a", "wf-b", "wf-c");
  await waitFor(() => executor.runs.length === 2, "two runs in flight");
  await service.stop();
  assertEquals(executor.runs.length, 2);
  assertEquals(executor.runs.every((run) => run.signal.aborted), true);
});

Deno.test("ScheduledExecutionService.queueStatus: reports waiting fires and the last start delay", async () => {
  const wf = createTestWorkflow("status-wf", "0 0 1 1 *");
  const executor = createPerRunExecutor();
  const events: ScheduledExecutionEvent[] = [];
  let now = 1_000;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    now: () => now,
  });
  await service.start((e) => events.push(e));
  try {
    assertEquals(service.queueStatus(wf.id), {
      queued: 0,
      oldestQueuedAt: null,
      lastQueueDelayMs: null,
    });
    replay(service, "blocker-wf");
    await waitFor(() => executor.runs.length === 1, "blocker run");
    replay(service, "status-wf");
    now = 2_000;
    replay(service, "status-wf");
    assertEquals(service.queueStatus(wf.id), {
      queued: 2,
      oldestQueuedAt: new Date(1_000).toISOString(),
      lastQueueDelayMs: null,
    });

    now = 5_000;
    executor.runs[0].release();
    await waitFor(() => executor.runs.length === 2, "status-wf run");
    assertEquals(service.queueStatus(wf.id), {
      queued: 1,
      oldestQueuedAt: new Date(2_000).toISOString(),
      lastQueueDelayMs: 4_000,
    });
    const started = events.filter((e) =>
      e.kind === "schedule_started" && e.workflowName === "status-wf"
    );
    assertEquals(
      started[0]?.kind === "schedule_started" && started[0].queueDelayMs,
      4_000,
    );
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService.queueStatus: records the delay of a replay that names the workflow by id", async () => {
  const wf = createTestWorkflow("id-replay-wf", "0 0 1 1 *");
  const executor = createPerRunExecutor();
  let now = 1_000;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    now: () => now,
  });
  await service.start();
  try {
    replay(service, "blocker-wf", wf.id);
    await waitFor(() => executor.runs.length === 1, "blocker run");
    now = 3_500;
    executor.runs[0].release();
    await waitFor(() => executor.runs.length === 2, "replayed run");
    assertEquals(service.queueStatus(wf.id).lastQueueDelayMs, 2_500);
  } finally {
    await service.stop();
  }
});

function createPauseRepo(pauses: SchedulePause[] = []) {
  const records = new Map(pauses.map((p) => [p.workflowId, p]));
  const state = { failReads: false, reads: 0 };
  const repo: SchedulePauseRepository = {
    get: (id) => {
      state.reads++;
      if (state.failReads) return Promise.reject(new Error("store down"));
      return Promise.resolve(records.get(id) ?? null);
    },
    list: () => Promise.resolve([...records.values()]),
    save: (pause) => {
      records.set(pause.workflowId, pause);
      return Promise.resolve();
    },
    delete: (id) => {
      records.delete(id);
      return Promise.resolve();
    },
  };
  return { repo, records, state };
}

function pauseOf(wf: Workflow, extra: Partial<SchedulePause> = {}) {
  return {
    workflowId: wf.id,
    workflowName: wf.name,
    pausedBy: "user:ops",
    pausedAt: new Date().toISOString(),
    ...extra,
  };
}

Deno.test("ScheduledExecutionService: a paused schedule's fires are skipped with the pause reason", async () => {
  const wf = createTestWorkflow("paused-wf", "* * * * * *");
  const pauses = createPauseRepo([pauseOf(wf, { reason: "incident 3518" })]);
  const events: ScheduledExecutionEvent[] = [];
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "schedule_skipped event",
  );
  await service.stop();

  assertEquals(executions, 0);
  assertEquals(events.some((e) => e.kind === "schedule_fired"), false);
  const skipped = events.find((e) => e.kind === "schedule_skipped");
  assert(skipped?.kind === "schedule_skipped");
  assertEquals(skipped.reason, "paused (incident 3518)");
  assertEquals(skipped.paused, {
    reason: "incident 3518",
    pausedBy: "user:ops",
    until: undefined,
  });
  assertEquals(typeof skipped.fireTime, "string");
});

Deno.test("ScheduledExecutionService: a pause whose until has passed lets the fire run", async () => {
  const wf = createTestWorkflow("lapsed-wf", "* * * * * *");
  const pauses = createPauseRepo([
    pauseOf(wf, { until: new Date(Date.now() - 60_000).toISOString() }),
  ]);
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_fired"),
    "schedule_fired event",
  );
  await service.stop();

  assertEquals(events.some((e) => e.kind === "schedule_skipped"), false);
});

Deno.test("ScheduledExecutionService: an unpaused workflow fires though another is paused", async () => {
  const paused = createTestWorkflow("held-wf", "* * * * * *");
  const free = createTestWorkflow("free-wf", "* * * * * *");
  const pauses = createPauseRepo([pauseOf(paused)]);
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([paused, free]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () =>
      events.some((e) =>
        e.kind === "schedule_fired" && e.workflowName === "free-wf"
      ) &&
      events.some((e) =>
        e.kind === "schedule_skipped" && e.workflowName === "held-wf"
      ),
    "free fired and held skipped",
  );
  await service.stop();

  assertEquals(
    events.some((e) =>
      e.kind === "schedule_fired" && e.workflowName === "held-wf"
    ),
    false,
  );
});

Deno.test("ScheduledExecutionService: an unreadable pause store keeps the pause last read", async () => {
  const wf = createTestWorkflow("flaky-wf", "* * * * * *");
  const pauses = createPauseRepo([pauseOf(wf)]);
  const events: ScheduledExecutionEvent[] = [];
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "first skip read from the store",
  );
  pauses.state.failReads = true;
  const readsBefore = pauses.state.reads;
  await waitFor(
    () =>
      pauses.state.reads > readsBefore &&
      events.filter((e) => e.kind === "schedule_skipped").length >= 2,
    "a skip while the store is unreadable",
  );
  await service.stop();

  assertEquals(executions, 0);
});

Deno.test("ScheduledExecutionService: with no pause read yet, an unreadable store fires the workflow", async () => {
  const wf = createTestWorkflow("cold-wf", "* * * * * *");
  const pauses = createPauseRepo([pauseOf(wf)]);
  pauses.state.failReads = true;
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_fired"),
    "schedule_fired event",
  );
  await service.stop();
});

Deno.test("ScheduledExecutionService: a replayed fire of a paused workflow is skipped and its pending entry consumed", async () => {
  const wf = createTestWorkflow("replay-paused-wf", "0 0 1 1 *");
  const pauses = createPauseRepo([pauseOf(wf, { reason: "hold" })]);
  const events: ScheduledExecutionEvent[] = [];
  const deleted: string[] = [];
  let executions = 0;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => {
      executions++;
      return Promise.resolve();
    },
    pendingRunHook: {
      enqueue: () => Promise.resolve(),
      delete: (id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    },
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  service.enqueueForReplay({
    pendingRunId: "pending-1",
    workflowIdOrName: wf.name,
  });
  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "replayed skip",
  );
  await service.stop();

  assertEquals(executions, 0);
  assertEquals(deleted, ["pending-1"]);
  const skipped = events.find((e) => e.kind === "schedule_skipped");
  assert(skipped?.kind === "schedule_skipped");
  assertEquals(skipped.replayed, true);
  assertEquals(skipped.workflowId, wf.id);
  assertEquals(skipped.fireTime, undefined);
});

Deno.test("ScheduledExecutionService: fires queued before a pause are skipped when dequeued", async () => {
  const wf = createTestWorkflow("queued-paused-wf", "* * * * * *");
  const pauses = createPauseRepo();
  const executor = createPerRunExecutor();
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    schedulePauses: pauses.repo,
  });
  await service.start((e) => events.push(e));
  try {
    // The blocker holds the single slot while ordinary fires queue up.
    replay(service, "blocker-wf");
    await waitFor(() => executor.runs.length === 1, "blocker run");
    await waitFor(
      () => service.queueStatus(wf.id).queued >= 2,
      "two ordinary fires queued",
    );
    await pauses.repo.save(pauseOf(wf, { reason: "maintenance" }));
    const queuedFires = events.flatMap((e) =>
      e.kind === "schedule_fired" && e.workflowId === wf.id ? [e.fireTime] : []
    );
    const pausedSkips = () =>
      events.flatMap((e) =>
        e.kind === "schedule_skipped" && e.paused !== undefined
          ? [e.fireTime]
          : []
      );
    executor.runs[0].release();
    await waitFor(
      () =>
        executor.runs.length > 1 ||
        queuedFires.every((fireTime) => pausedSkips().includes(fireTime)),
      "every queued fire skipped, or a paused run started",
    );
  } finally {
    await service.stop();
  }

  assertEquals(executor.runs.map((run) => run.workflow), ["blocker-wf"]);
  for (const skip of events) {
    if (skip.kind !== "schedule_skipped") continue;
    assertEquals(skip.reason, "paused (maintenance)");
    assertEquals(typeof skip.fireTime, "string");
    assertEquals(skip.replayed, undefined);
  }
});

Deno.test("ScheduledExecutionService: a pause follows the workflow id, not its name", async () => {
  const wf = createTestWorkflow("renamed-wf", "* * * * * *");
  // Paused under an earlier name: the id still matches.
  const pauses = createPauseRepo([
    pauseOf(wf, { workflowName: "old-name" }),
  ]);
  const events: ScheduledExecutionEvent[] = [];
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: () => Promise.resolve(),
    schedulePauses: pauses.repo,
  });

  await service.start((e) => events.push(e));
  await waitFor(
    () => events.some((e) => e.kind === "schedule_skipped"),
    "schedule_skipped event",
  );
  await service.stop();

  assertEquals(events.some((e) => e.kind === "schedule_fired"), false);
});

Deno.test("ScheduledExecutionService: a pause read that never settles is bounded: the last read pause holds, and a cold boot fires", async () => {
  const wf = createTestWorkflow("hung-store-wf", "* * * * * *");
  const record = new TextEncoder().encode(JSON.stringify(pauseOf(wf)));
  const state = { hang: false };
  const hangingStore = {
    put: () => Promise.resolve(),
    get: () =>
      state.hang ? new Promise<Uint8Array | null>(() => {}) : Promise.resolve(
        record,
      ),
    delete: () => Promise.resolve(),
    list: () => Promise.resolve([]),
  };
  const run = async (hangFromStart: boolean) => {
    state.hang = hangFromStart;
    const events: ScheduledExecutionEvent[] = [];
    let executions = 0;
    const service = new ScheduledExecutionService({
      workflowRepo: createMockWorkflowRepo([wf]),
      repoDir: "/tmp/nonexistent-test-repo",
      executeWorkflow: () => {
        executions++;
        return Promise.resolve();
      },
      schedulePauses: new ControlPlaneSchedulePauseRepository(
        hangingStore,
        20,
      ),
    });
    await service.start((e) => events.push(e));
    return { service, events, executions: () => executions };
  };

  // A read before the hang: later fires keep that pause.
  const warm = await run(false);
  await waitFor(
    () => warm.events.some((e) => e.kind === "schedule_skipped"),
    "skip from a settled read",
  );
  state.hang = true;
  await waitFor(
    () => warm.events.filter((e) => e.kind === "schedule_skipped").length >= 2,
    "skip while the read hangs",
  );
  await warm.service.stop();
  assertEquals(warm.executions(), 0);

  // No read ever settled: the fire goes ahead.
  const cold = await run(true);
  await waitFor(
    () => cold.events.some((e) => e.kind === "schedule_fired"),
    "fire on a cold boot with a hung store",
  );
  await cold.service.stop();
});

Deno.test("ScheduledExecutionService: a run serve continued holds off its workflow's fires, across a rebuilt scheduler, until it ends", async () => {
  const wf = createTestWorkflow("continued-wf", "* * * * * *");
  // kept by serve, outside any one scheduler
  let continuing = true;
  const build = (executor: ReturnType<typeof createPerRunExecutor>) =>
    new ScheduledExecutionService({
      workflowRepo: createMockWorkflowRepo([wf]),
      repoDir: "/tmp/nonexistent-test-repo",
      executeWorkflow: executor.executeWorkflow,
      continuing: (identity) => continuing && identity.includes(wf.id),
    });
  const before = createPerRunExecutor();
  const first = build(before);
  const events: ScheduledExecutionEvent[] = [];
  await first.start((e) => events.push(e));
  try {
    await waitFor(
      () => events.some((e) => e.kind === "schedule_skipped"),
      "a fire skipped as overlap",
    );
    assertEquals(before.runs.length, 0);
  } finally {
    await first.stop();
  }

  const after = createPerRunExecutor();
  const rebuilt = build(after);
  const later: ScheduledExecutionEvent[] = [];
  await rebuilt.start((e) => later.push(e));
  try {
    await waitFor(
      () => later.some((e) => e.kind === "schedule_skipped"),
      "the rebuilt scheduler skips the fire too",
    );
    assertEquals(after.runs.length, 0);
    continuing = false;
    await waitFor(() => after.runs.length > 0, "a fire after the run ended");
  } finally {
    await rebuilt.stop();
  }
});

Deno.test("ScheduledExecutionService: a replayed run waits while serve drives a continued run of its workflow", async () => {
  const executor = createPerRunExecutor();
  let continuing = true;
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    maxConcurrentRuns: 2,
    continuing: (identity) => continuing && identity.includes("wf-held"),
  });
  await service.start();
  try {
    replay(service, "wf-held", "wf-free");
    await waitFor(() => executor.runs.length === 1, "the free workflow runs");
    assertEquals(executor.runs[0].workflow, "wf-free");
    continuing = false;
    service.admitQueued();
    await waitFor(() => executor.runs.length === 2, "the held workflow runs");
    assertEquals(executor.runs[1].workflow, "wf-held");
  } finally {
    await service.stop();
  }
});

Deno.test("ScheduledExecutionService: a run a user cancelled stays out of the shutdown's aborted runs while its cancel record is still being written", async () => {
  const executor = createPerRunExecutor();
  const write = Promise.withResolvers<void>();
  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([]),
    repoDir: "/tmp/nonexistent-test-repo",
    executeWorkflow: executor.executeWorkflow,
    cancelIntents: new CancelIntentRecorder(() => write.promise, () => {}),
  });
  await service.start();
  replay(service, "wf-cancelled");
  await waitFor(() => executor.runs.length === 1, "the run started");
  const runId = crypto.randomUUID();
  // the executor named its run "run-1"; the cancel needs a run id it can record
  (service as unknown as {
    running: Map<string, { runId: string; startedAt?: Date }>;
  }).running.forEach((entry) => {
    entry.runId = runId;
    entry.startedAt = new Date();
  });
  assert(service.cancelByRunId(runId, "cancelled by user"));
  const stopping = service.stop();
  write.resolve();
  const aborted = await stopping;
  assertEquals(aborted.map((r) => r.runId), []);
  assertEquals(
    (executor.runs[0].signal.reason as Error).message,
    "cancelled by user",
  );
});

Deno.test("ScheduledExecutionService: a run parked for a restart is reported neither failed nor completed", async () => {
  const wf = createTestWorkflow("parked-wf", "* * * * * *");
  const events: ScheduledExecutionEvent[] = [];
  let settled = 0;

  const service = new ScheduledExecutionService({
    workflowRepo: createMockWorkflowRepo([wf]),
    repoDir: "/tmp/nonexistent-test-repo",
    onRunSettled: () => {
      settled++;
    },
    executeWorkflow: (
      _input,
      _signal,
      onEvent: (event: WorkflowRunEvent) => void,
    ) => {
      onEvent({
        kind: "started",
        runId: "run-1",
        workflowName: "parked-wf",
        jobs: [],
      });
      onEvent({
        kind: "parked",
        run: {
          id: "run-1",
          workflowId: wf.id,
          workflowName: "parked-wf",
          status: "interrupted",
          parked: true,
          jobs: [],
        },
      });
      return Promise.resolve();
    },
  });

  await service.start((e) => events.push(e));
  await waitFor(() => settled >= 1, "the scheduled run to settle");
  await service.stop();

  assertEquals(
    events.filter((e) =>
      e.kind === "schedule_failed" || e.kind === "schedule_completed"
    ),
    [],
  );
});

Deno.test("ScheduledExecutionService: a kept entry is deleted once its run is saved, and the run has the entry's id", async () => {
  for (const outcome of ["saved", "over", undefined] as const) {
    const deleted: string[] = [];
    const inputs: { runId?: string; runIdRequired?: boolean }[] = [];
    const held = new Set<string>();
    const service = new ScheduledExecutionService({
      workflowRepo: createMockWorkflowRepo([createTestWorkflow("wf")]),
      repoDir: "/tmp/nonexistent-test-repo",
      keepsUntilSaved: true,
      heldPendingIds: held,
      executeWorkflow: (input, _signal, _onEvent, onAccepted) => {
        assertEquals(deleted, []);
        inputs.push(input);
        if (outcome !== undefined) onAccepted?.(outcome);
        return Promise.resolve();
      },
      pendingRunHook: {
        enqueue: () => Promise.resolve(),
        delete: (id) => {
          deleted.push(id);
          return Promise.resolve();
        },
      },
    });
    const entry = { pendingRunId: "p-1", workflowIdOrName: "wf" };
    assertEquals(service.enqueueForReplay(entry), true);
    assertEquals(held.has("p-1"), true);
    await waitFor(() => held.size === 0, "the run's end");
    await service.stop();
    assertEquals(deleted, outcome === undefined ? [] : ["p-1"]);
    assertEquals(
      inputs.map(({ runId, runIdRequired }) => [
        runId,
        runIdRequired,
      ]),
      [["p-1", true]],
    );
  }
});

Deno.test("ScheduledExecutionService: a rebuilt scheduler starts no run the one before it still runs, and takes what that one dropped", async () => {
  const held = new Set<string>();
  const runs: (string | undefined)[] = [];
  const gate = Promise.withResolvers<void>();
  const build = () =>
    new ScheduledExecutionService({
      workflowRepo: createMockWorkflowRepo([createTestWorkflow("wf")]),
      repoDir: "/tmp/nonexistent-test-repo",
      keepsUntilSaved: true,
      heldPendingIds: held,
      executeWorkflow: async (input) => {
        runs.push(input.runId);
        await gate.promise;
      },
      pendingRunHook: {
        enqueue: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
    });
  const first = build();
  const running = { pendingRunId: "p-1", workflowIdOrName: "wf" };
  const waiting = { pendingRunId: "p-2", workflowIdOrName: "wf" };
  first.enqueueForReplay(running);
  first.enqueueForReplay(waiting);
  await waitFor(() => runs.length === 1, "the first run");
  await first.drain(0);
  const second = build();
  assertEquals(second.enqueueForReplay(running), false);
  assertEquals(second.enqueueForReplay(waiting), true);
  gate.resolve();
  await waitFor(() => held.size === 0, "both runs' end");
  await first.stop();
  await second.stop();
  assertEquals(runs, ["p-1", "p-2"]);
});
