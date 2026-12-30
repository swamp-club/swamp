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

import { processHostIdentity } from "../src/infrastructure/runtime/process.ts";
import { join } from "@std/path";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type StepExecutionContext,
  type StepExecutor,
  WorkflowExecutionService,
} from "../src/domain/workflows/execution_service.ts";
import type { WorkflowExecutionEvent } from "../src/domain/workflows/execution_events.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import {
  WAIT_KEY_HELD_STEP_ERROR,
  WAIT_SCOPE_INVALID_STEP_ERROR,
  WAIT_TIMEOUT_STEP_ERROR,
  WAIT_UNREADABLE_STEP_ERROR,
} from "../src/domain/workflows/signal_wait.ts";
import { RunSensitiveValues } from "../src/domain/secrets/run_sensitive_values.ts";
import {
  claimWaitKey,
  encodeWaitKeyRecord,
  releaseKeyClaims,
  WAIT_KEY_UNREGISTERED_GRACE_MS,
  waitKeyAddressOf,
  waitKeyRecordKey,
  type WaitKeyRecords,
  type WaitKeyRequest,
} from "../src/domain/workflows/wait_key_claim.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import {
  decideSignal,
  encodeWaitRecord,
  WAIT_RECORD_MAX_BYTES,
  type WaitOutcome,
  waitOutcomeKey,
} from "../src/domain/workflows/signal_wait_records.ts";
import { UserError } from "../src/domain/errors.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createWorkflowHistoryGetDeps,
  workflowHistoryGet,
} from "../src/libswamp/workflows/history_get.ts";
import { mapWorkflowExecutionEvent } from "../src/libswamp/workflows/run.ts";
import { createRunGcDeps } from "../src/libswamp/data/run_gc.ts";
import {
  createWorkflowApproveDeps,
  workflowApprove,
} from "../src/libswamp/workflows/approve.ts";
import {
  createWorkflowCancelSuspendedDeps,
  workflowCancelSuspended,
} from "../src/libswamp/workflows/cancel_suspended.ts";
import {
  createWorkflowDeleteDeps,
  workflowDelete,
} from "../src/libswamp/workflows/delete.ts";
import {
  createWorkflowRejectDeps,
  workflowReject,
} from "../src/libswamp/workflows/reject.ts";
import {
  createWorkflowSignalDeps,
  signalRefusalKind,
  workflowSignal,
  type WorkflowSignalData,
  type WorkflowSignalEvent,
} from "../src/libswamp/workflows/signal.ts";
import {
  createWorkflowWaitsDeps,
  workflowWaits,
  type WorkflowWaitsData,
} from "../src/libswamp/workflows/waits.ts";
import { supersedeSuspendedRuns } from "../src/libswamp/workflows/supersede.ts";
import type { InputsSchema } from "../src/domain/definitions/definition.ts";
import type { PendingSignal } from "../src/domain/workflows/pending_signal.ts";
import { scopedWaitKey } from "../src/domain/workflows/wait_scope.ts";
import { findUnsettledWait } from "../src/domain/workflows/signal_wait_cleanup.ts";

import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { unclaimedRuns } from "../src/domain/workflows/run_claim.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { RunTrackerStore } from "../src/infrastructure/persistence/run_tracker_store.ts";
import { ActiveRun } from "../src/domain/models/active_run.ts";
import type {
  SignalWaitStore,
  SignalWaitSupport,
} from "../src/domain/workflows/signal_wait_store.ts";
import {
  attachSignalWaits,
  requireInitializedRepoReadOnly,
  resolveSignalWaitSupport,
  signalWaitsOf,
} from "../src/cli/repo_context.ts";
import { resolveResumableRun } from "../src/domain/workflows/suspended_run_resolver.ts";

await initializeLogging({});

class RecordingExecutor implements StepExecutor {
  readonly executed: string[] = [];
  during?: (stepName: string) => Promise<void>;
  async execute(_step: Step, ctx: StepExecutionContext): Promise<unknown> {
    this.executed.push(`${ctx.workflowName}/${ctx.stepName}`);
    await this.during?.(ctx.stepName);
    return { step: ctx.stepName };
  }
}

interface Harness {
  repoDir: string;
  catalogStore: CatalogStore;
  workflowRepo: YamlWorkflowRepository;
  runRepo: YamlWorkflowRunRepository;
  service: WorkflowExecutionService;
  executor: RecordingExecutor;
  waits: SignalWaitStore;
}

function secondContext(h: Harness): Harness {
  const runRepo = new YamlWorkflowRunRepository(h.repoDir);
  const support = waitSupportOf(h.repoDir);
  attachSignalWaits({ workflowRunRepo: runRepo }, support);
  return {
    ...h,
    workflowRepo: new YamlWorkflowRepository(h.repoDir),
    runRepo,
    waits: support.store,
  };
}

function serviceOfAnotherProcess(h: Harness): WorkflowExecutionService {
  const service = new WorkflowExecutionService(
    h.workflowRepo,
    h.runRepo,
    h.repoDir,
    h.executor,
    undefined,
    h.catalogStore,
  );
  service.signalWaits = h.service.signalWaits;
  return service;
}

function waitSupportOf(
  repoDir: string,
): SignalWaitSupport & { supported: true } {
  // The default datastore stores run records itself, as the CLI finds.
  const support = resolveSignalWaitSupport(
    { type: "filesystem", path: join(repoDir, ".swamp") },
    undefined,
    { runsInDatastore: true },
  );
  assert(support.supported);
  return support;
}

async function withHarness(
  workflows: Workflow[],
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-signal-wait-" });
  const catalogStore = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\n",
    );
    const workflowRepo = new YamlWorkflowRepository(repoDir);
    for (const workflow of workflows) await workflowRepo.save(workflow);
    const runRepo = new YamlWorkflowRunRepository(repoDir);
    const support = waitSupportOf(repoDir);
    attachSignalWaits({ workflowRunRepo: runRepo }, support);
    const executor = new RecordingExecutor();
    const service = new WorkflowExecutionService(
      workflowRepo,
      runRepo,
      repoDir,
      executor,
      undefined,
      catalogStore,
    );
    service.signalWaits = support;
    await fn({
      repoDir,
      catalogStore,
      workflowRepo,
      runRepo,
      service,
      executor,
      waits: support.store,
    });
  } finally {
    catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

const VERDICT_SCHEMA: InputsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdict"],
  properties: {
    verdict: { type: "string", enum: ["ship", "fix", "abandon"] },
  },
};

function release(
  name: string,
  options: {
    allowFailure?: boolean;
    reviewGuard?: string;
    key?: string;
    acceptEarly?: number;
  } = {},
): Workflow {
  return Workflow.create({
    name,
    ...(options.reviewGuard
      ? {
        inputs: {
          properties: { skipReview: { type: "boolean", default: false } },
        },
      }
      : {}),
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            allowFailure: options.allowFailure ?? true,
            guard: options.reviewGuard,
            task: StepTask.waitForSignal(
              3600,
              VERDICT_SCHEMA,
              options.key,
              options.acceptEarly,
            ),
          }),
          Step.create({
            name: "ship",
            dependsOn: [{
              step: "review",
              condition: TriggerCondition.succeeded(),
            }],
            guard: '${{ steps.review.outputs.payload.verdict != "ship" }}',
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "escalate",
            dependsOn: [{
              step: "review",
              condition: TriggerCondition.failed(),
            }],
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

async function drain(
  stream: AsyncIterable<WorkflowExecutionEvent>,
): Promise<WorkflowExecutionEvent[]> {
  const events: WorkflowExecutionEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function only(h: Harness, workflow: Workflow): Promise<WorkflowRun> {
  const runs = await h.runRepo.findAllByWorkflowId(workflow.id);
  assertEquals(runs.length, 1);
  return runs[0];
}

function stepOf(run: WorkflowRun, stepName: string, jobName = "release") {
  const step = run.getJob(jobName)?.getStep(stepName);
  assert(step, `step ${stepName} not found`);
  return step;
}

function waitIdOf(run: WorkflowRun, stepName = "review"): string {
  const wait = stepOf(run, stepName).signalWait;
  assert(wait, `step ${stepName} holds no wait`);
  return wait.id;
}

type SignalAddress =
  | string
  | { workflow: string; key: string; scope?: string };

async function signal(
  h: Harness,
  address: SignalAddress,
  payload: unknown,
): Promise<WorkflowSignalEvent> {
  let last: WorkflowSignalEvent | undefined;
  for await (
    const event of workflowSignal(
      createLibSwampContext(),
      createWorkflowSignalDeps(
        h.runRepo,
        { supported: true, store: h.waits },
        h.workflowRepo,
      ),
      typeof address === "string"
        ? { waitId: address, payload, submittedBy: "tester" }
        : { ...address, payload, submittedBy: "tester" },
    )
  ) {
    last = event;
  }
  assert(last);
  return last;
}

async function signalOk(
  h: Harness,
  address: SignalAddress,
  payload: unknown,
): Promise<WorkflowSignalData> {
  const event = await signal(h, address, payload);
  if (event.kind !== "completed") {
    throw new Error(`signal refused: ${JSON.stringify(event)}`);
  }
  return event.data;
}

async function signalError(
  h: Harness,
  address: SignalAddress,
  payload: unknown,
): Promise<{ code: string; message: string; details?: unknown }> {
  const event = await signal(h, address, payload);
  if (event.kind !== "error") {
    throw new Error(`signal accepted: ${JSON.stringify(event)}`);
  }
  return event.error;
}

async function listWaits(h: Harness): Promise<WorkflowWaitsData> {
  for await (
    const event of workflowWaits(
      createLibSwampContext(),
      createWorkflowWaitsDeps(h.runRepo, { supported: true, store: h.waits }),
    )
  ) {
    if (event.kind === "completed") return event.data;
    if (event.kind === "error") throw new Error(event.error.message);
  }
  throw new Error("no completed event");
}

async function expireWaits(h: Harness, run: WorkflowRun): Promise<void> {
  const data = run.toData();
  for (const job of data.jobs) {
    for (const step of job.steps) {
      const wait = step.wait as { id?: string; deadline?: string } | undefined;
      if (!wait) continue;
      wait.deadline = "2020-01-01T00:00:00.000Z";
      if (!wait.id) continue;
      const registration = await h.waits.findRegistration(wait.id);
      if (registration.kind !== "found") continue;
      await h.waits.removeRegistration(wait.id);
      await h.waits.register({
        ...registration.record,
        deadline: wait.deadline,
      });
    }
  }
  await h.runRepo.save(
    createWorkflowId(run.workflowId),
    WorkflowRun.fromData(data),
  );
}

async function reload(h: Harness, run: WorkflowRun): Promise<WorkflowRun> {
  const loaded = await h.runRepo.findById(
    createWorkflowId(run.workflowId),
    run.id,
  );
  assert(loaded);
  return loaded;
}

Deno.test("signal wait: the run suspends on the wait and reports its id", async () => {
  const workflow = release("suspends");
  await withHarness([workflow], async (h) => {
    const events = await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);

    assertEquals(run.status, "suspended");
    assertEquals(stepOf(run, "review").status, "waiting_signal");
    assertEquals(h.executor.executed, []);
    const registration = await h.waits.findRegistration(waitId);
    assert(registration.kind === "found");
    assertEquals(registration.record.runId, run.id);
    assertEquals(registration.record.stepName, "review");
    assertEquals(registration.record.schema, VERDICT_SCHEMA);

    const requested = events.find((e) => e.kind === "signal_wait_requested");
    assert(requested?.kind === "signal_wait_requested");
    assertEquals(requested.waitId, waitId);
    const suspended = events.at(-1);
    assert(suspended?.kind === "suspended");
    assertEquals(suspended.wait?.id, waitId);
    assertEquals(suspended.stepId, "review");

    const { waits } = await listWaits(h);
    assertEquals(waits.length, 1);
    assertEquals(waits[0].waitId, waitId);
    assertEquals(waits[0].workflowName, workflow.name);
    assertEquals(waits[0].stepName, "review");
    assertEquals(waits[0].expired, false);
    assertEquals(waits[0].schema, VERDICT_SCHEMA);
    assertStringIncludes(waits[0].nextCommand, `workflow signal ${waitId}`);

    const summaries = await h.runRepo.findAllSummariesFromIndex(workflow.id);
    assertEquals(summaries.length, 1);
    assertEquals(summaries[0].status, "suspended");
    assertEquals(summaries[0].awaitingResume, undefined);
  });
});

Deno.test("signal wait: a resume refuses while the wait is open and names the signal command", async () => {
  const workflow = release("refuses-resume");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);

    const error = await assertRejects(
      () => drain(h.service.resume(workflow.name, run.id)),
      UserError,
    );
    assertStringIncludes(error.message, "still waiting for a signal");
    assertStringIncludes(
      error.message,
      `swamp workflow signal ${waitIdOf(run)}`,
    );
    assertEquals(
      stepOf(await reload(h, run), "review").status,
      "waiting_signal",
    );
  });
});

Deno.test("signal wait: each refusal is distinct and leaves the wait open", async () => {
  const workflow = release("refusals");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);

    const unknown = await signalError(h, crypto.randomUUID(), {
      verdict: "ship",
    });
    assertEquals(unknown.code, "not_found");

    const wrongEnum = await signalError(h, waitId, { verdict: "maybe" });
    assertEquals(wrongEnum.code, "validation_failed");
    assertStringIncludes(wrongEnum.message, "Payload refused");
    assertStringIncludes(wrongEnum.message, "the wait stays open");

    const extraKey = await signalError(h, waitId, {
      verdict: "ship",
      note: "extra",
    });
    assertStringIncludes(extraKey.message, "note");

    const missing = await signalError(h, waitId, {});
    assertStringIncludes(missing.message, "verdict is required");

    const notObject = await signalError(h, waitId, ["ship"]);
    assertStringIncludes(notObject.message, "must be a JSON object");

    const after = await reload(h, run);
    assertEquals(stepOf(after, "review").status, "waiting_signal");
    assertEquals(stepOf(after, "review").output, undefined);
    assertEquals(waitIdOf(after), waitId);
    assertEquals((await h.waits.findOutcome(waitId)).kind, "absent");
  });
});

Deno.test("signal wait: a signal then a resume runs the branch the payload selects", async () => {
  const workflow = release("ships");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);

    const sent = { verdict: "ship" };
    const data = await signalOk(h, waitId, sent);
    assertEquals(data.runId, run.id);
    assertEquals(data.stepName, "review");
    assertEquals(data.awaitingResume, true);
    assertEquals(data.signal.waitId, waitId);
    assertEquals(data.signal.submittedBy, "tester");
    assertStringIncludes(data.resumeCommand, `--run ${run.id}`);

    // The signal is the wait's outcome record. The run record is untouched:
    // the step still waits there until a resume applies the outcome.
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found" && outcome.record.kind === "accepted");
    assertEquals(outcome.record.payload, sent);
    assertEquals(outcome.record.receipt, data.signal);
    const signalled = await reload(h, run);
    assertEquals(signalled.toData(), run.toData());
    assertEquals(stepOf(signalled, "review").status, "waiting_signal");
    assertEquals((await listWaits(h)).waits, []);

    const again = await signalError(h, waitId, { verdict: "abandon" });
    assertStringIncludes(again.message, "already settled");
    assertStringIncludes(again.message, data.signal.id);

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: sent,
      signal: data.signal,
    });
    // The run ended: its registration is gone and its outcome kept, so a
    // late signal is still answered with the receipt.
    assertEquals((await h.waits.findRegistration(waitId)).kind, "absent");
    assertEquals((await h.waits.findOutcome(waitId)).kind, "found");
    assertStringIncludes(
      (await signalError(h, waitId, { verdict: "fix" })).message,
      data.signal.id,
    );
    assertEquals(stepOf(finished, "ship").status, "succeeded");
    assertEquals(stepOf(finished, "escalate").status, "skipped");
    assertEquals(h.executor.executed, [`${workflow.name}/ship`]);
  });
});

Deno.test("signal wait: a guard reading the payload skips the branch another verdict excludes", async () => {
  const workflow = release("fixes");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    await signalOk(h, waitIdOf(run), { verdict: "fix" });

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "ship").status, "skipped");
    assertEquals(stepOf(finished, "ship").skipReason?.kind, "guarded");
    assertEquals(h.executor.executed, []);
  });
});

Deno.test("signal wait: past the deadline a signal is refused and a resume fails the step so the failed handler runs", async () => {
  const workflow = release("times-out");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    await expireWaits(h, run);

    const expired = await signalError(h, waitId, { verdict: "ship" });
    assertStringIncludes(expired.message, "expired");
    assertStringIncludes(expired.message, "swamp workflow resume");
    assertEquals(
      stepOf(await reload(h, run), "review").status,
      "waiting_signal",
    );
    // The refusal settled the wait as timed out, so the resume and every
    // other reader decide the same way whatever their clocks say.
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "timed_out");

    const { waits } = await listWaits(h);
    assertEquals(waits.length, 1);
    assertEquals(waits[0].expired, true);
    assertStringIncludes(waits[0].nextCommand, "swamp workflow resume");

    const events = await drain(h.service.resume(workflow.name, run.id));
    const failed = events.find((e) =>
      e.kind === "step_failed" && e.stepId === "review"
    );
    assert(failed?.kind === "step_failed");
    assertEquals(failed.error, WAIT_TIMEOUT_STEP_ERROR);
    assertEquals(failed.allowedFailure, true);

    const finished = await reload(h, run);
    const review = stepOf(finished, "review");
    assertEquals(review.status, "failed");
    assertEquals(review.error, WAIT_TIMEOUT_STEP_ERROR);
    assertEquals(review.allowedFailure, true);
    assertEquals(stepOf(finished, "escalate").status, "succeeded");
    assertEquals(stepOf(finished, "ship").status, "skipped");
    assertEquals(h.executor.executed, [`${workflow.name}/escalate`]);
    assertEquals(finished.status, "succeeded");
  });
});

Deno.test("signal wait: without allowFailure a timeout fails the run, and a retry opens a new wait", async () => {
  const workflow = release("retries", { allowFailure: false });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const firstWaitId = waitIdOf(run);
    await expireWaits(h, run);

    await drain(h.service.resume(workflow.name, run.id));
    const failed = await reload(h, run);
    assertEquals(failed.status, "failed");
    assertEquals(stepOf(failed, "review").error, WAIT_TIMEOUT_STEP_ERROR);

    await drain(h.service.resume(workflow.name, run.id));
    const retried = await reload(h, run);
    assertEquals(retried.status, "suspended");
    const secondWaitId = waitIdOf(retried);
    assertNotEquals(secondWaitId, firstWaitId);

    // A signal for the old attempt is told that wait expired, and is not
    // pointed at a resume: the step has moved on to a new wait.
    assertEquals((await h.waits.findRegistration(firstWaitId)).kind, "absent");
    const stale = await signalError(h, firstWaitId, { verdict: "ship" });
    assertStringIncludes(stale.message, "expired at");
    assertEquals(stale.message.includes("swamp workflow resume"), false);
    assertEquals((await listWaits(h)).waits.map((w) => w.waitId), [
      secondWaitId,
    ]);
    await signalOk(h, secondWaitId, { verdict: "ship" });
  });
});

Deno.test("signal wait: a resume under which the step's guard flips still times the wait out and opens no second wait", async () => {
  // the guard reads env, not an input, because a value the run has cannot
  // change at resume
  const workflow = release("guard-flips", {
    reviewGuard: '${{ env.SWAMP_TEST_SKIP_REVIEW == "1" }}',
  });
  await withHarness([workflow], async (h) => {
    await withMockedEnv(
      { SWAMP_TEST_SKIP_REVIEW: "0" },
      () => drain(h.service.run(workflow.name)),
    );
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    const startedAt = stepOf(run, "review").startedAt;
    await expireWaits(h, run);

    await withMockedEnv(
      { SWAMP_TEST_SKIP_REVIEW: "1" },
      () => drain(h.service.resume(workflow.name, run.id)),
    );
    const finished = await reload(h, run);
    const review = stepOf(finished, "review");
    assertEquals(review.status, "failed");
    assertEquals(review.error, WAIT_TIMEOUT_STEP_ERROR);
    assertEquals(review.signalWait?.id, waitId);
    assertEquals(review.startedAt, startedAt);
    assertEquals(stepOf(finished, "escalate").status, "succeeded");
  });
});

Deno.test("signal wait: a new run does not supersede a run that waits for a signal, expired or not", async () => {
  const workflow = release("not-superseded");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    const supersede = () =>
      supersedeSuspendedRuns(
        workflow,
        {},
        {
          evaluatedCache: () => Promise.resolve(null),
          findSuspendedRuns: (id) => h.runRepo.findAllByWorkflowId(id),
          findEvaluatedWorkflow: () => Promise.resolve(null),
          runClaims: unclaimedRuns,
        },
        h.runRepo,
      );

    let result = await supersede();
    assertEquals(result.cancelledRunIds, []);
    assertEquals(result.skippedRuns, [{ runId: run.id, waitIds: [waitId] }]);
    assertEquals((await reload(h, run)).status, "suspended");

    await expireWaits(h, run);
    result = await supersede();
    assertEquals(result.cancelledRunIds, []);
    assertEquals(result.skippedRuns, [{ runId: run.id, waitIds: [waitId] }]);
    assertEquals(
      stepOf(await reload(h, run), "review").status,
      "waiting_signal",
    );

    const fresh = release("kept-after-signal");
    await h.workflowRepo.save(fresh);
    await drain(h.service.run(fresh.name));
    const freshRun = await only(h, fresh);
    const freshWaitId = waitIdOf(freshRun);
    await signalOk(h, freshWaitId, { verdict: "ship" });
    const after = await supersedeSuspendedRuns(
      fresh,
      {},
      {
        evaluatedCache: () => Promise.resolve(null),
        findSuspendedRuns: (id) => h.runRepo.findAllByWorkflowId(id),
        findEvaluatedWorkflow: () => Promise.resolve(null),
        runClaims: unclaimedRuns,
      },
      h.runRepo,
    );
    assertEquals(after.cancelledRunIds, []);
    assertEquals(after.skippedRuns, [{
      runId: freshRun.id,
      waitIds: [freshWaitId],
    }]);
  });
});

Deno.test("signal wait: cancelling the run leaves no step waiting and closes the wait", async () => {
  const workflow = release("cancelled");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);

    for await (
      const event of workflowCancelSuspended(
        createLibSwampContext(),
        createWorkflowCancelSuspendedDeps(
          h.workflowRepo,
          h.runRepo,
          () => true,
          () => Promise.resolve(null),
        ),
        { runId: run.id, reason: "operator" },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    const cancelled = await reload(h, run);
    assertEquals(cancelled.status, "cancelled");
    assertEquals(
      cancelled.jobs.flatMap((j) => j.steps).filter((s) =>
        s.isSignalWait || s.status === "waiting_approval"
      ),
      [],
    );
    assertEquals(stepOf(cancelled, "review").status, "failed");
    assertEquals((await listWaits(h)).waits, []);
    assertEquals((await h.waits.findRegistration(waitId)).kind, "absent");
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "cancelled");

    const closed = await signalError(h, waitId, { verdict: "ship" });
    assertStringIncludes(closed.message, "closed before a signal arrived");
  });
});

Deno.test("signal wait: rejecting a gate beside the wait leaves no step waiting", async () => {
  const workflow = Workflow.create({
    name: "gate-and-wait",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve the release"),
          }),
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    assertEquals(stepOf(run, "gate").status, "waiting_approval");
    assertEquals(stepOf(run, "review").status, "waiting_signal");

    for await (
      const event of workflowReject(
        createLibSwampContext(),
        createWorkflowRejectDeps(
          h.workflowRepo,
          h.runRepo,
          unclaimedRuns,
          () => Promise.resolve(null),
        ),
        {
          workflowIdOrName: workflow.name,
          stepName: "gate",
          runId: run.id,
          reason: "not today",
        },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    const rejected = await reload(h, run);
    assertEquals(rejected.status, "failed");
    assertEquals(
      rejected.jobs.flatMap((j) => j.steps).filter((s) =>
        s.status === "waiting" || s.status === "waiting_approval"
      ),
      [],
    );
  });
});

Deno.test("signal wait: each forEach iteration gets its own wait, and the run resumes once all are signalled", async () => {
  const workflow = Workflow.create({
    name: "per-region",
    inputs: {
      properties: { regions: { type: "array", items: { type: "string" } } },
    },
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review-${{ self.region }}",
            forEach: { item: "region", in: "${{ inputs.regions }}" },
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(
      h.service.run(workflow.name, { inputs: { regions: ["eu", "us"] } }),
    );
    const run = await only(h, workflow);
    const { waits } = await listWaits(h);
    assertEquals(waits.map((w) => w.stepName).sort(), [
      "review-eu",
      "review-us",
    ]);
    assertNotEquals(waits[0].waitId, waits[1].waitId);

    const first = await signalOk(h, waits[0].waitId, { verdict: "ship" });
    assertEquals(first.awaitingResume, false);
    await assertRejects(
      () => drain(h.service.resume(workflow.name, run.id)),
      UserError,
      "still waiting for a signal",
    );

    const second = await signalOk(h, waits[1].waitId, { verdict: "fix" });
    assertEquals(second.awaitingResume, true);
    await drain(h.service.resume(workflow.name, run.id));
    assertEquals((await reload(h, run)).status, "succeeded");
  });
});

Deno.test("signal wait: an expired iteration a resume no longer expands is timed out, not left waiting in a succeeded run", async () => {
  // the collection reads env, not an input, because a value the run has cannot
  // change at resume
  const perRegion = (name: string, allowFailure: boolean) =>
    Workflow.create({
      name,
      jobs: [
        Job.create({
          name: "release",
          steps: [
            Step.create({
              name: "review-${{ self.region }}",
              forEach: {
                item: "region",
                in:
                  '${{ env.SWAMP_TEST_REGIONS == "both" ? ["eu", "us"] : ["eu"] }}',
              },
              allowFailure,
              task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
            }),
          ],
        }),
      ],
    });
  const strict = perRegion("drops-strict", false);
  const lenient = perRegion("drops-lenient", true);
  await withHarness([strict, lenient], async (h) => {
    for (const workflow of [strict, lenient]) {
      await withMockedEnv(
        { SWAMP_TEST_REGIONS: "both" },
        () => drain(h.service.run(workflow.name)),
      );
      const run = await only(h, workflow);
      await signalOk(h, waitIdOf(run, "review-eu"), { verdict: "ship" });
      await expireWaits(h, run);

      const events = await withMockedEnv(
        { SWAMP_TEST_REGIONS: "one" },
        () => drain(h.service.resume(workflow.name, run.id)),
      );

      const finished = await reload(h, run);
      const dropped = stepOf(finished, "review-us");
      assertEquals(dropped.status, "failed");
      assertEquals(dropped.error, WAIT_TIMEOUT_STEP_ERROR);
      const failed = events.find((e) =>
        e.kind === "step_failed" && e.stepId === "review-us"
      );
      assert(failed?.kind === "step_failed");
      assertEquals(failed.error, WAIT_TIMEOUT_STEP_ERROR);
      const allowed = workflow === lenient;
      assertEquals(dropped.allowedFailure, allowed);
      assertEquals(finished.status, allowed ? "succeeded" : "failed");
    }
  });
});

Deno.test("signal wait: a parent waiting on a nested run names the signal, and adopts the child once it finishes", async () => {
  const child = release("signalled-child");
  const parent = Workflow.create({
    name: "signalling-parent",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-nested",
            task: StepTask.workflow(child.name),
          }),
        ],
      }),
    ],
  });
  await withHarness([parent, child], async (h) => {
    await drain(h.service.run(parent.name));
    const parentRun = await only(h, parent);
    const childRun = await only(h, child);
    const waitId = waitIdOf(childRun);
    assertEquals(parentRun.status, "suspended");

    const error = await assertRejects(
      () => drain(h.service.resume(parent.name, parentRun.id)),
    );
    assertStringIncludes(error instanceof Error ? error.message : "", waitId);
    assertStringIncludes(
      error instanceof Error ? error.message : "",
      "swamp workflow signal",
    );

    await signalOk(h, waitId, { verdict: "ship" });
    await drain(h.service.resume(child.name, childRun.id));
    await drain(h.service.resume(parent.name, parentRun.id));
    assertEquals((await reload(h, parentRun)).status, "succeeded");
  });
});

Deno.test("signal wait: a signal is accepted while the owner still runs the level, and the resume waits until the owner is done or dead", async () => {
  const workflow = Workflow.create({
    name: "abandoned",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          }),
          Step.create({
            name: "sibling",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "ship",
            dependsOn: [
              { step: "review", condition: TriggerCondition.succeeded() },
              { step: "sibling", condition: TriggerCondition.succeeded() },
            ],
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    // What a kill -9 mid-level leaves: the record already says suspended,
    // and the sibling the dead process was running still says running.
    const data = run.toData();
    const sibling = data.jobs[0].steps.find((s) => s.stepName === "sibling")!;
    sibling.status = "running";
    sibling.completedAt = undefined;
    sibling.output = undefined;
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));
    h.executor.executed.length = 0;

    const tracker = RunTrackerStore.fromSwampDir(join(h.repoDir, ".swamp"));
    try {
      const ownerPid = 4242;
      tracker.register(
        ActiveRun.createWorkflowRun({
          id: run.id,
          workflowName: workflow.name,
          pid: ownerPid,
          hostname: "this-host",
        }),
      );
      let ownerDead = false;
      const resuming = new WorkflowExecutionService(
        h.workflowRepo,
        h.runRepo,
        h.repoDir,
        h.executor,
        undefined,
        h.catalogStore,
        undefined,
        undefined,
        undefined,
        undefined,
        tracker,
      );
      resuming.signalWaits = h.service.signalWaits;
      resuming.ownerLiveness = {
        hostname: "this-host",
        hostIdentity: processHostIdentity(),
        isDead: (pid) => pid === ownerPid && ownerDead,
      };

      // The signal no longer waits for the owner: it writes no run record,
      // so nothing the owner saves can erase it.
      await signalOk(h, waitId, { verdict: "ship" });
      assertEquals(
        stepOf(await reload(h, run), "review").status,
        "waiting_signal",
      );

      // The resume does wait: the owner still saves the record.
      const refused = await assertRejects(
        () => drain(resuming.resume(workflow.name, run.id)),
        UserError,
      );
      assertStringIncludes(refused.message, "has not finished suspending");
      assertEquals((await reload(h, run)).status, "suspended");
      assertEquals(h.executor.executed, []);

      ownerDead = true;
      await drain(resuming.resume(workflow.name, run.id));
    } finally {
      tracker.close();
    }
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "sibling").status, "succeeded");
    assertEquals(stepOf(finished, "ship").status, "succeeded");
    assertEquals(h.executor.executed, [
      `${workflow.name}/sibling`,
      `${workflow.name}/ship`,
    ]);
  });
});

Deno.test("signal wait: a schema reading inputs is resolved when the wait is captured", async () => {
  const workflow = Workflow.create({
    name: "schema-from-inputs",
    inputs: { properties: { allowed: { type: "string" } } },
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, {
              type: "object",
              additionalProperties: false,
              required: ["verdict"],
              properties: {
                verdict: { type: "string", enum: ["${{ inputs.allowed }}"] },
              },
            }),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name, { inputs: { allowed: "go" } }));
    const run = await only(h, workflow);
    const wait = stepOf(run, "review").signalWait;
    assert(wait, JSON.stringify(stepOf(run, "review").toData()));

    assertEquals(wait.schema.properties?.verdict.enum, ["go"]);
    const refused = await signalError(h, wait.id, { verdict: "ship" });
    assertStringIncludes(refused.message, "Payload refused");
    await signalOk(h, wait.id, { verdict: "go" });
  });
});

Deno.test("signal wait: a schema still holding an expression fails the step instead of opening a wait nobody can satisfy", async () => {
  const workflow = Workflow.create({
    name: "schema-from-self",
    inputs: {
      properties: { envs: { type: "array", items: { type: "string" } } },
    },
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review-${{ self.env }}",
            forEach: { item: "env", in: "${{ inputs.envs }}" },
            task: StepTask.waitForSignal(3600, {
              type: "object",
              properties: {
                env: { type: "string", enum: ["${{ self.env }}"] },
              },
            }),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    const events = await drain(
      h.service.run(workflow.name, { inputs: { envs: ["dev"] } }),
    );
    const run = await only(h, workflow);
    const review = stepOf(run, "review-dev");

    assertEquals(run.status, "failed");
    assertEquals(review.status, "failed");
    assertEquals(review.signalWait, undefined);
    assertStringIncludes(review.error ?? "", "was not resolved");
    assertStringIncludes(review.error ?? "", "self.env");
    assertEquals(
      events.some((e) => e.kind === "signal_wait_requested"),
      false,
    );
    assertEquals((await listWaits(h)).waits, []);
  });
});

Deno.test("signal wait: a stored wait that cannot be read is listed apart, takes no signal, and fails as unreadable on resume", async () => {
  const workflow = release("unreadable");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    const data = run.toData();
    data.jobs[0].steps[0].wait = { kind: "signal", id: "not-a-uuid" };
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));

    const listed = await listWaits(h);
    assertEquals(listed.waits, []);
    assertEquals(listed.unreadableWaits.length, 1);
    assertEquals(listed.unreadableWaits[0].stepName, "review");
    assertStringIncludes(
      listed.unreadableWaits[0].nextCommand,
      `swamp workflow resume ${workflow.name} --run ${run.id}`,
    );
    // The wait is still registered, but its step could never take the
    // signal, so it is refused instead of accepted and lost.
    const refused = await signalError(h, waitId, { verdict: "ship" });
    assertStringIncludes(refused.message, "cannot be read");
    assertEquals((await h.waits.findOutcome(waitId)).kind, "absent");

    const events = await drain(h.service.resume(workflow.name, run.id));
    const failed = events.find((e) =>
      e.kind === "step_failed" && e.stepId === "review"
    );
    assert(failed?.kind === "step_failed");
    assertEquals(failed.error, WAIT_UNREADABLE_STEP_ERROR);

    const finished = await reload(h, run);
    assertEquals(stepOf(finished, "review").error, WAIT_UNREADABLE_STEP_ERROR);
    assertEquals(stepOf(finished, "review").toData().wait, {
      kind: "signal",
      id: "not-a-uuid",
    });
    assertEquals(stepOf(finished, "escalate").status, "succeeded");
  });
});

function waitBesideSibling(name: string): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          }),
          Step.create({
            name: "sibling",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "ship",
            dependsOn: [
              { step: "review", condition: TriggerCondition.succeeded() },
              { step: "sibling", condition: TriggerCondition.succeeded() },
            ],
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("signal wait: a signal sent while a sibling of the level still runs survives every later save by the owner", async () => {
  const workflow = waitBesideSibling("during-drain");
  await withHarness([workflow], async (h) => {
    let delivered: WorkflowSignalData | undefined;
    // Ordered, not timed: the signal is sent from inside the sibling step,
    // after the wait opened and before the owner's remaining saves.
    h.executor.during = async (stepName) => {
      if (stepName !== "sibling" || delivered) return;
      // The steps of a level start together, so the sibling holds here
      // until the wait beside it has opened.
      await waitFor(
        async () => (await h.waits.listRegistrations()).length === 1,
        "the wait beside the sibling to be registered",
      );
      const [registration] = await h.waits.listRegistrations();
      delivered = await signalOk(h, registration.waitId, { verdict: "ship" });
    };

    await drain(h.service.run(workflow.name));

    assert(delivered);
    const suspended = await only(h, workflow);
    assertEquals(suspended.status, "suspended");
    assertEquals(stepOf(suspended, "sibling").status, "succeeded");
    assertEquals(stepOf(suspended, "review").status, "waiting_signal");
    const outcome = await h.waits.findOutcome(delivered.waitId);
    assert(outcome.kind === "found" && outcome.record.kind === "accepted");

    await drain(h.service.resume(workflow.name, suspended.id));
    const finished = await reload(h, suspended);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: { verdict: "ship" },
      signal: delivered.signal,
    });
    assertEquals(h.executor.executed, [
      `${workflow.name}/sibling`,
      `${workflow.name}/ship`,
    ]);
  });
});

Deno.test("signal wait: a signal sent from a second repository context is applied by the next resume", async () => {
  const workflow = release("second-context");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const other = secondContext(h);

    const { waits } = await listWaits(other);
    assertEquals(waits.map((w) => w.waitId), [waitIdOf(run)]);
    const data = await signalOk(other, waits[0].waitId, { verdict: "ship" });

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: { verdict: "ship" },
      signal: data.signal,
    });
    assertEquals(stepOf(finished, "ship").status, "succeeded");
  });
});

Deno.test("signal wait: a signal against a timeout leaves one outcome, whichever is created first", async () => {
  const signalFirst = release("signal-then-deadline");
  const timeoutFirst = release("deadline-then-signal");
  await withHarness([signalFirst, timeoutFirst], async (h) => {
    await drain(h.service.run(signalFirst.name));
    const signalled = await only(h, signalFirst);
    const data = await signalOk(h, waitIdOf(signalled), { verdict: "ship" });
    await expireWaits(h, signalled);
    assertEquals((await listWaits(h)).waits, []);
    await drain(h.service.resume(signalFirst.name, signalled.id));
    const shipped = await reload(h, signalled);
    assertEquals(stepOf(shipped, "review").status, "succeeded");
    assertEquals(stepOf(shipped, "ship").status, "succeeded");
    assertEquals(stepOf(shipped, "escalate").status, "skipped");

    await drain(h.service.run(timeoutFirst.name));
    const expired = await only(h, timeoutFirst);
    const waitId = waitIdOf(expired);
    await expireWaits(h, expired);
    assertEquals((await listWaits(h)).waits.map((w) => w.expired), [true]);
    const refused = await signalError(h, waitId, { verdict: "ship" });
    assertStringIncludes(refused.message, "expired at");
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "timed_out");
    await drain(h.service.resume(timeoutFirst.name, expired.id));
    const escalated = await reload(h, expired);
    assertEquals(stepOf(escalated, "review").error, WAIT_TIMEOUT_STEP_ERROR);
    assertEquals(stepOf(escalated, "escalate").status, "succeeded");
    assertEquals(
      (await signalError(h, data.waitId, { verdict: "fix" })).message.includes(
        data.signal.id,
      ),
      true,
    );
  });
});

Deno.test("signal wait: a signal against a cancel leaves one outcome, and the loser is answered from it", async () => {
  const workflow = release("signal-then-cancel");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    const data = await signalOk(h, waitId, { verdict: "ship" });

    for await (
      const event of workflowCancelSuspended(
        createLibSwampContext(),
        createWorkflowCancelSuspendedDeps(
          h.workflowRepo,
          h.runRepo,
          () => true,
          () => Promise.resolve(null),
        ),
        { runId: run.id, reason: "operator" },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    assertEquals((await reload(h, run)).status, "cancelled");
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found" && outcome.record.kind === "accepted");
    assertEquals(outcome.record.receipt, data.signal);
    assertEquals((await h.waits.findRegistration(waitId)).kind, "absent");
    assertStringIncludes(
      (await signalError(h, waitId, { verdict: "fix" })).message,
      "already settled",
    );
  });
});

Deno.test("signal wait: a run suspended before waits were registered takes a signal and resumes", async () => {
  const workflow = release("earlier-build");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const fresh = await only(h, workflow);
    const waitId = waitIdOf(fresh);
    // the record in the older format: status waiting, the wait on the step, and
    // nothing in the control-plane store
    const data = fresh.toData();
    data.jobs[0].steps.find((s) => s.stepName === "review")!.status = "waiting";
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));
    await h.waits.removeRegistration(waitId);
    const run = await reload(h, fresh);
    assertEquals(stepOf(run, "review").status, "waiting");

    assertEquals((await listWaits(h)).waits.map((w) => w.waitId), [waitId]);
    await h.waits.removeRegistration(waitId);
    const sent = await signalOk(h, waitId, { verdict: "ship" });
    assertEquals(sent.stepName, "review");

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: { verdict: "ship" },
      signal: sent.signal,
    });
    assertEquals(stepOf(finished, "ship").status, "succeeded");
  });
});

for (const corruption of ["payload", "receipt", "outcome"] as const) {
  for (const allowFailure of [false, true]) {
    Deno.test(`signal wait: unusable accepted ${corruption} fails on resume with allowFailure=${allowFailure}`, async () => {
      const workflow = release("forged-outcome", { allowFailure });
      await withHarness([workflow], async (h) => {
        await drain(h.service.run(workflow.name));
        const run = await only(h, workflow);
        const waitId = waitIdOf(run);
        const wait = stepOf(run, "review").signalWait!;
        const outcome: WaitOutcome = {
          kind: "accepted",
          waitId: corruption === "outcome" ? crypto.randomUUID() : waitId,
          workflowId: run.workflowId,
          runId: run.id,
          deadline: wait.deadline.toISOString(),
          settledAt: new Date().toISOString(),
          receipt: {
            id: crypto.randomUUID(),
            waitId: corruption === "receipt" ? crypto.randomUUID() : waitId,
            receivedAt: new Date().toISOString(),
            submittedBy: "nobody",
          },
          payload: corruption === "payload"
            ? { verdict: "ship", constructor: { prototype: {} } }
            : { verdict: "ship" },
        };
        // Model a malformed write from another datastore writer, including
        // an outcome whose ID disagrees with the key it was stored under.
        const backing = new FileSystemControlPlaneStore(
          join(h.repoDir, ".swamp"),
        );
        const bytes = encodeWaitRecord(outcome);
        await backing.put(waitOutcomeKey(waitId), bytes);

        const events = await drain(h.service.resume(workflow.name, run.id));
        const failed = events.find((e) =>
          e.kind === "step_failed" && e.stepId === "review"
        );
        assert(failed?.kind === "step_failed");
        assertEquals(failed.error, WAIT_UNREADABLE_STEP_ERROR);
        assertEquals(failed.allowedFailure, allowFailure || undefined);
        assertEquals(
          events.some((e) => e.kind === "signal_wait_requested"),
          false,
        );
        const finished = await reload(h, run);
        assertEquals(finished.status, allowFailure ? "succeeded" : "failed");
        assertEquals(stepOf(finished, "review").output, undefined);
        assertEquals(stepOf(finished, "ship").status, "skipped");
        assertEquals(stepOf(finished, "escalate").status, "succeeded");
        assertEquals(h.executor.executed, [`${workflow.name}/escalate`]);
        assertEquals(await backing.get(waitOutcomeKey(waitId)), bytes);
      });
    });
  }
}

Deno.test("signal wait: a workflow with a wait is refused before anything runs where wait records cannot be shared", async () => {
  const workflow = waitBesideSibling("unsupported");
  await withHarness([workflow], async (h) => {
    h.service.signalWaits = {
      supported: false,
      reason:
        'the "@acme/bucket" datastore has no control-plane store shared between hosts',
    };

    const events: WorkflowExecutionEvent[] = [];
    let thrown: unknown;
    try {
      for await (const event of h.service.run(workflow.name)) {
        events.push(event);
      }
    } catch (error) {
      thrown = error;
    }

    const message = thrown instanceof Error
      ? thrown.message
      : JSON.stringify(events.at(-1));
    assertStringIncludes(message, "waits for a signal");
    assertStringIncludes(message, "@acme/bucket");
    assertEquals(h.executor.executed, []);
    assertEquals(await h.runRepo.findAllByWorkflowId(workflow.id), []);
    assertEquals(await h.waits.listRegistrations(), []);
  });
});

Deno.test("signal wait: a resume after an approval is refused while the owner still runs the level", async () => {
  const workflow = Workflow.create({
    name: "gate-during-drain",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve the release"),
          }),
          Step.create({
            name: "after",
            dependsOn: [{
              step: "gate",
              condition: TriggerCondition.succeeded(),
            }],
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    for await (
      const event of workflowApprove(
        createLibSwampContext(),
        createWorkflowApproveDeps(h.workflowRepo, h.runRepo, unclaimedRuns),
        { workflowIdOrName: workflow.name, stepName: "gate" },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    const tracker = RunTrackerStore.fromSwampDir(join(h.repoDir, ".swamp"));
    try {
      const ownerPid = 4242;
      tracker.register(
        ActiveRun.createWorkflowRun({
          id: run.id,
          workflowName: workflow.name,
          pid: ownerPid,
          hostname: "this-host",
        }),
      );
      const resuming = new WorkflowExecutionService(
        h.workflowRepo,
        h.runRepo,
        h.repoDir,
        h.executor,
        undefined,
        h.catalogStore,
        undefined,
        undefined,
        undefined,
        undefined,
        tracker,
      );
      resuming.signalWaits = h.service.signalWaits;
      resuming.ownerLiveness = {
        hostname: "this-host",
        hostIdentity: processHostIdentity(),
        isDead: () => false,
      };

      const refused = await assertRejects(
        () => drain(resuming.resume(workflow.name, run.id)),
        UserError,
      );
      assertStringIncludes(refused.message, "has not finished suspending");
      assertStringIncludes(refused.message, "must be given again");
      assertEquals(h.executor.executed, []);

      tracker.complete(run.id, "suspended");
      await drain(resuming.resume(workflow.name, run.id));
    } finally {
      tracker.close();
    }
    assertEquals((await reload(h, run)).status, "succeeded");
    assertEquals(h.executor.executed, [`${workflow.name}/after`]);
  });
});

Deno.test("signal wait: deleting a workflow removes the wait records of its runs and no others", async () => {
  const doomed = release("doomed");
  const kept = release("kept");
  await withHarness([doomed, kept], async (h) => {
    await drain(h.service.run(doomed.name));
    await drain(h.service.run(kept.name));
    const doomedRun = await only(h, doomed);
    const keptRun = await only(h, kept);
    await signalOk(h, waitIdOf(doomedRun), { verdict: "ship" });
    await signalOk(h, waitIdOf(keptRun), { verdict: "ship" });

    for await (
      const event of workflowDelete(
        createLibSwampContext(),
        createWorkflowDeleteDeps(h.repoDir, undefined, undefined, undefined, {
          supported: true,
          store: h.waits,
        }),
        { workflowIdOrName: doomed.name },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    assertEquals(await h.runRepo.findAllByWorkflowId(doomed.id), []);
    const doomedWait = waitIdOf(doomedRun);
    assertEquals((await h.waits.findRegistration(doomedWait)).kind, "absent");
    assertEquals((await h.waits.findOutcome(doomedWait)).kind, "absent");
    const keptWait = waitIdOf(keptRun);
    assertEquals((await h.waits.findRegistration(keptWait)).kind, "found");
    assertEquals((await h.waits.findOutcome(keptWait)).kind, "found");
  });
});

Deno.test("signal wait: collecting a run removes its outcome with it, and keeps the outcome of a run that stays", async () => {
  const old = release("collected");
  const live = release("still-waiting");
  await withHarness([old, live], async (h) => {
    await drain(h.service.run(old.name));
    const oldRun = await only(h, old);
    const oldWait = waitIdOf(oldRun);
    await signalOk(h, oldWait, { verdict: "ship" });
    await drain(h.service.resume(old.name, oldRun.id));
    assertEquals((await reload(h, oldRun)).status, "succeeded");
    assertEquals((await h.waits.findOutcome(oldWait)).kind, "found");

    await drain(h.service.run(live.name));
    const liveRun = await only(h, live);
    const liveWait = waitIdOf(liveRun);
    await signalOk(h, liveWait, { verdict: "ship" });

    const gc = createRunGcDeps(h.repoDir, undefined, undefined, {
      supported: true,
      store: h.waits,
    });
    const result = await gc.gcAll({
      workflowRunRetentionDays: 0,
      outputRetentionDays: 0,
      dryRun: false,
    });

    assertEquals(result.workflowRunsDeleted, 1);
    assertEquals(await h.runRepo.findAllByWorkflowId(old.id), []);
    assertEquals((await h.waits.findOutcome(oldWait)).kind, "absent");
    // A suspended run is never collected, and neither are its records.
    assertEquals((await reload(h, liveRun)).status, "suspended");
    assertEquals((await h.waits.findRegistration(liveWait)).kind, "found");
    assertEquals((await h.waits.findOutcome(liveWait)).kind, "found");
  });
});

for (const namespace of [undefined, "team-a"]) {
  for (const cache of ["empty", "stale"] as const) {
    Deno.test(`signal wait: ${cache} custom datastore cache preserves old shared outcomes (namespace=${namespace})`, async () => {
      const workflow = release("shared-outcome");
      await withHarness([workflow], async (h) => {
        const remoteRoot = join(h.repoDir, "remote");
        const cacheDir = join(h.repoDir, "second-host");
        const supportFor = (repoDir: string) =>
          resolveSignalWaitSupport({
            type: "@test/shared",
            config: {},
            datastorePath: "test://shared",
            cachePath: join(repoDir, ".swamp"),
            namespace,
          }, {
            capabilities: () => ({ controlPlane: true }),
            controlPlaneStore: () =>
              new FileSystemControlPlaneStore(
                namespace ? join(remoteRoot, namespace) : remoteRoot,
              ),
            // A pull need not hydrate the owner run into this host's cache.
            pullChanged: () => Promise.resolve(0),
            pushChanged: () => Promise.resolve(0),
            markDirty: () => Promise.resolve(),
          });
        const ownerSupport = supportFor(h.repoDir);
        assert(ownerSupport.supported);
        h.waits = ownerSupport.store;
        h.service.signalWaits = ownerSupport;
        attachSignalWaits({ workflowRunRepo: h.runRepo }, ownerSupport);
        await drain(h.service.run(workflow.name));
        const run = await only(h, workflow);
        // The authoritative wait and its registration are now years past
        // their deadlines; the accepted signal arrived before that deadline.
        await expireWaits(h, run);
        const waitId = waitIdOf(run);
        const registration = await h.waits.findRegistration(waitId);
        assert(registration.kind === "found");
        const decision = decideSignal(
          registration.record,
          { verdict: "ship" },
          "ada",
          new Date("2019-12-31T23:59:59.000Z"),
        );
        assert(decision.accepted);
        await h.waits.settle(decision.outcome);
        const expectedOutcome = await h.waits.findOutcome(waitId);

        const otherSupport = supportFor(cacheDir);
        assert(otherSupport.supported);
        assertEquals(otherSupport.localRunAbsenceIsAuthoritative, undefined);
        const otherRepo = new YamlWorkflowRunRepository(cacheDir);
        if (cache === "stale") {
          // This host knows the suspended run but has never seen its signal.
          await otherRepo.save(workflow.id, await reload(h, run));
        }
        const deps = createWorkflowWaitsDeps(otherRepo, otherSupport);
        for await (
          const event of workflowWaits(createLibSwampContext(), deps)
        ) {
          assert(event.kind !== "error");
          if (event.kind === "completed") assertEquals(event.data.waits, []);
        }
        assertEquals(await h.waits.findRegistration(waitId), registration);
        assertEquals(await h.waits.findOutcome(waitId), expectedOutcome);
        const gc = createRunGcDeps(
          cacheDir,
          undefined,
          undefined,
          otherSupport,
        );
        await gc.gcAll({
          workflowRunRetentionDays: 0,
          outputRetentionDays: 0,
          dryRun: false,
        });
        assertEquals(await h.waits.findRegistration(waitId), registration);
        assertEquals(await h.waits.findOutcome(waitId), expectedOutcome);

        await drain(h.service.resume(workflow.name, run.id));
        const finished = await reload(h, run);
        assertEquals(finished.status, "succeeded");
        assertEquals(stepOf(finished, "review").output, {
          type: "wait_for_signal",
          payload: { verdict: "ship" },
          signal: decision.outcome.receipt,
        });
        assertEquals(await h.waits.findOutcome(waitId), expectedOutcome);
      });
    });
  }
}

Deno.test("signal wait: filesystem listing and GC remove authoritative orphans after the grace period", async () => {
  for (const action of ["list", "gc"]) {
    const workflow = release("orphan");
    await withHarness([workflow], async (h) => {
      await drain(h.service.run(workflow.name));
      const run = await only(h, workflow);
      await expireWaits(h, run);
      const waitId = waitIdOf(run);
      const registration = await h.waits.findRegistration(waitId);
      assert(registration.kind === "found");
      const decision = decideSignal(
        registration.record,
        { verdict: "ship" },
        "ada",
        new Date("2019-12-31T23:59:59.000Z"),
      );
      assert(decision.accepted);
      await h.waits.settle(decision.outcome);
      await h.runRepo.deleteAllByWorkflowId(workflow.id);
      const support = waitSupportOf(h.repoDir);
      if (action === "list") {
        for await (
          const event of workflowWaits(
            createLibSwampContext(),
            createWorkflowWaitsDeps(h.runRepo, support),
          )
        ) {
          assert(event.kind !== "error");
        }
      } else {
        await createRunGcDeps(h.repoDir, undefined, undefined, support).gcAll({
          workflowRunRetentionDays: 0,
          outputRetentionDays: 0,
          dryRun: false,
        });
      }
      assertEquals((await h.waits.findRegistration(waitId)).kind, "absent");
      assertEquals((await h.waits.findOutcome(waitId)).kind, "absent");
    });
  }
});

Deno.test("signal wait: oversized enum registrations fail normally before suspension and a smaller schema accepts signals", async () => {
  for (const large of [true, false]) {
    const schema: InputsSchema = {
      type: "object",
      required: ["verdict"],
      properties: {
        verdict: {
          type: "string",
          enum: large
            ? [
              "ship",
              ...Array.from({ length: 20000 }, (_, i) => `choice-${i}-🐸`),
            ]
            : ["ship"],
        },
      },
    };
    const workflow = Workflow.create({
      name: "enum-registration",
      jobs: [Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, schema),
          }),
        ],
      })],
    });
    await withHarness([workflow], async (h) => {
      const events = await drain(h.service.run(workflow.name));
      const run = await only(h, workflow);
      const review = stepOf(run, "review");
      if (large) {
        assertEquals(run.status, "failed");
        assertEquals(review.status, "failed");
        assertEquals(review.signalWait, undefined);
        assertStringIncludes(
          review.error ?? "",
          `over the ${WAIT_RECORD_MAX_BYTES} byte limit`,
        );
        assertEquals(
          events.some((e) => e.kind === "signal_wait_requested"),
          false,
        );
        assert(
          events.some((e) => e.kind === "step_failed" && e.stepId === "review"),
        );
        assertEquals(await h.waits.listRegistrations(), []);
        assertEquals(await h.waits.listOutcomes(), []);
      } else {
        assertEquals(run.status, "suspended");
        await signalOk(h, waitIdOf(run), { verdict: "ship" });
        await drain(h.service.resume(workflow.name, run.id));
        assertEquals((await reload(h, run)).status, "succeeded");
      }
    });
  }
});

Deno.test("signal wait: a step that runs again after its process died takes over the wait it had registered, so a signal accepted in between is applied", async () => {
  const workflow = release("crashed-after-registering");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    // What a kill between registering the wait and saving the run leaves,
    // once recovered: the registration exists, and the record shows the
    // step not started, with no wait.
    const data = run.toData();
    const review = data.jobs[0].steps.find((s) => s.stepName === "review")!;
    review.status = "pending";
    review.startedAt = undefined;
    review.wait = undefined;
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));
    assertEquals((await listWaits(h)).waits.map((w) => w.waitId), [waitId]);

    const sent = await signalOk(h, waitId, { verdict: "ship" });

    await drain(serviceOfAnotherProcess(h).resume(workflow.name, run.id));
    const again = await reload(h, run);
    assertEquals(again.status, "suspended");
    assertEquals(waitIdOf(again), waitId);
    assertEquals((await h.waits.listRegistrations()).length, 1);

    await drain(serviceOfAnotherProcess(h).resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: { verdict: "ship" },
      signal: sent.signal,
    });
    assertEquals(stepOf(finished, "ship").status, "succeeded");
  });
});

Deno.test("signal wait: a step that runs again does not take over a wait that expired unsignalled; it opens a new one", async () => {
  const workflow = release("crashed-then-expired");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const oldWaitId = waitIdOf(run);
    await expireWaits(h, run);
    const data = (await reload(h, run)).toData();
    const review = data.jobs[0].steps.find((s) => s.stepName === "review")!;
    review.status = "pending";
    review.startedAt = undefined;
    review.wait = undefined;
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));

    await drain(serviceOfAnotherProcess(h).resume(workflow.name, run.id));

    const again = await reload(h, run);
    const newWaitId = waitIdOf(again);
    assertNotEquals(newWaitId, oldWaitId);
    assertEquals(
      (await h.waits.listRegistrations()).map((r) => r.waitId),
      [newWaitId],
    );
    assertStringIncludes(
      (await signalError(h, oldWaitId, { verdict: "ship" })).message,
      "closed before a signal arrived",
    );
    await signalOk(h, newWaitId, { verdict: "ship" });
  });
});

Deno.test("signal wait: a store that turns out unusable when opened refuses the workflow before anything runs", async () => {
  const workflow = waitBesideSibling("unusable-store");
  await withHarness([workflow], async (h) => {
    h.service.signalWaits = {
      supported: true,
      store: h.waits,
      ready: () =>
        Promise.reject(
          new UserError("the store cannot create a record atomically"),
        ),
    };

    const error = await assertRejects(
      () => drain(h.service.run(workflow.name)),
      Error,
    );

    assertStringIncludes(error.message, "waits for a signal");
    assertStringIncludes(error.message, "cannot create a record atomically");
    assertEquals(h.executor.executed, []);
    assertEquals(await h.runRepo.findAllByWorkflowId(workflow.id), []);
  });
});

Deno.test("signal wait: a run left waiting on a datastore that cannot hold wait records still times out on resume, and is refused until then", async () => {
  const workflow = release("unsupported-leftover");
  await withHarness([workflow], async (h) => {
    // Suspended while waits were supported, as by an earlier build.
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    h.service.signalWaits = {
      supported: false,
      reason: "the datastore has no control-plane store shared between hosts",
    };

    const refused = await assertRejects(
      () => drain(h.service.resume(workflow.name, run.id)),
      UserError,
    );
    assertStringIncludes(refused.message, "cannot deliver one");
    assertStringIncludes(refused.message, "cancel the run");
    assertEquals((await reload(h, run)).status, "suspended");

    await expireWaits(h, run);
    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(stepOf(finished, "review").error, WAIT_TIMEOUT_STEP_ERROR);
    assertEquals(stepOf(finished, "escalate").status, "succeeded");
  });
});

Deno.test("signal wait: a new run opens its waits without reading every registration, and a resumed run looks for one to take over", async () => {
  const workflow = release("no-scan-on-new-run");
  await withHarness([workflow], async (h) => {
    let listed = 0;
    const counting: SignalWaitStore = {
      register: (r) => h.waits.register(r),
      findRegistration: (id) => h.waits.findRegistration(id),
      listRegistrations: () => {
        listed++;
        return h.waits.listRegistrations();
      },
      findOutcome: (id) => h.waits.findOutcome(id),
      listOutcomes: () => h.waits.listOutcomes(),
      settle: (o) => h.waits.settle(o),
      removeRegistration: (id) => h.waits.removeRegistration(id),
      removeOutcome: (id) => h.waits.removeOutcome(id),
      highestKeyRecord: (at) => h.waits.highestKeyRecord(at),
      createKeyRecord: (r) => h.waits.createKeyRecord(r),
      findKeyRecord: (at) => h.waits.findKeyRecord(at),
      listKeyRecords: () => h.waits.listKeyRecords(),
      listKeyScopes: (w, k) => h.waits.listKeyScopes(w, k),
      removeKeyRecord: (at) => h.waits.removeKeyRecord(at),
      removeKeyRecordsOfWorkflow: (w) => h.waits.removeKeyRecordsOfWorkflow(w),
      createSignalStartRecord: (r) => h.waits.createSignalStartRecord(r),
      findSignalStartRecord: (at) => h.waits.findSignalStartRecord(at),
      listSignalStartItems: (w) => h.waits.listSignalStartItems(w),
      listOpenSignalStarts: () => h.waits.listOpenSignalStarts(),
      markSignalStartOpen: (at) => h.waits.markSignalStartOpen(at),
      unmarkSignalStartOpen: (at) => h.waits.unmarkSignalStartOpen(at),
      listSignalStartFloors: (w) => h.waits.listSignalStartFloors(w),
      createSignalStartFloor: (w, f) => h.waits.createSignalStartFloor(w, f),
      removeSignalStartFloor: (w, f) => h.waits.removeSignalStartFloor(w, f),
      countOpenSignalStarts: (w) => h.waits.countOpenSignalStarts(w),
      listSignalStartGenerations: (at) =>
        h.waits.listSignalStartGenerations(at),
      removeSignalStartRecord: (at) => h.waits.removeSignalStartRecord(at),
      removeSignalStartRecordsOfWorkflow: (w) =>
        h.waits.removeSignalStartRecordsOfWorkflow(w),
      saveSignalStartPayload: (r) => h.waits.saveSignalStartPayload(r),
      findSignalStartPayload: (at) => h.waits.findSignalStartPayload(at),
      listSignalStartPayloads: () => h.waits.listSignalStartPayloads(),
      removeSignalStartPayload: (at) => h.waits.removeSignalStartPayload(at),
      highestPendingRecord: (at) => h.waits.highestPendingRecord(at),
      createPendingRecord: (r) => h.waits.createPendingRecord(r),
      findPendingRecord: (at) => h.waits.findPendingRecord(at),
      listPendingAddresses: (at) => h.waits.listPendingAddresses(at),
      listPendingScopes: (w, k) => h.waits.listPendingScopes(w, k),
      removePendingRecord: (at) => h.waits.removePendingRecord(at),
      removePendingRecordsOfWorkflow: (w) =>
        h.waits.removePendingRecordsOfWorkflow(w),
    };
    h.service.signalWaits = { supported: true, store: counting };

    await drain(h.service.run(workflow.name));
    assertEquals(listed, 0);

    // A step that runs again in a run taken up later does look.
    const run = await only(h, workflow);
    const data = run.toData();
    const review = data.jobs[0].steps.find((s) => s.stepName === "review")!;
    review.status = "pending";
    review.startedAt = undefined;
    review.wait = undefined;
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));
    const resuming = new WorkflowExecutionService(
      h.workflowRepo,
      h.runRepo,
      h.repoDir,
      h.executor,
      undefined,
      h.catalogStore,
    );
    resuming.signalWaits = { supported: true, store: counting };
    await drain(resuming.resume(workflow.name, run.id));
    assertEquals(listed, 1);
    assertEquals(waitIdOf(await reload(h, run)), waitIdOf(run));
  });
});

Deno.test("signal wait: a resume opens the wait store before anything runs, and a network failure is not reported as a missing capability", async () => {
  const workflow = Workflow.create({
    name: "gate-then-wait",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "gate",
            task: StepTask.manualApproval("Approve"),
          }),
          Step.create({
            name: "build",
            dependsOn: [{
              step: "gate",
              condition: TriggerCondition.succeeded(),
            }],
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "review",
            dependsOn: [{
              step: "build",
              condition: TriggerCondition.succeeded(),
            }],
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    for await (
      const event of workflowApprove(
        createLibSwampContext(),
        createWorkflowApproveDeps(h.workflowRepo, h.runRepo, unclaimedRuns),
        { workflowIdOrName: workflow.name, stepName: "gate" },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    h.service.signalWaits = {
      supported: true,
      store: h.waits,
      ready: () =>
        Promise.reject(new UserError("the store cannot create atomically")),
    };
    const refused = await assertRejects(
      () => drain(h.service.resume(workflow.name, run.id)),
      UserError,
    );
    assertStringIncludes(refused.message, "cannot support");
    assertEquals(h.executor.executed, []);
    assertEquals((await reload(h, run)).status, "suspended");

    h.service.signalWaits = {
      supported: true,
      store: h.waits,
      ready: () => Promise.reject(new Error("connection reset")),
    };
    const failed = await assertRejects(
      () => drain(h.service.resume(workflow.name, run.id)),
      Error,
      "connection reset",
    );
    assertEquals(failed.message.includes("cannot support"), false);
    assertEquals(h.executor.executed, []);
  });
});

function calling(name: string, child: Workflow, gate = false): Workflow {
  return Workflow.create({
    name,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "call-nested",
            task: StepTask.workflow(child.name),
          }),
          ...(gate
            ? [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("Ship it?"),
              }),
            ]
            : []),
        ],
      }),
    ],
  });
}

function suspendedOf(events: WorkflowExecutionEvent[]) {
  const suspended = events.findLast((e) => e.kind === "suspended");
  assert(suspended?.kind === "suspended");
  return suspended;
}

Deno.test("signal wait: a parent's suspension names the open wait of its nested run, and publishes it (swamp-club#3110)", async () => {
  const child = release("named-child");
  const parent = calling("naming-parent", child);
  await withHarness([parent, child], async (h) => {
    const events = await drain(h.service.run(parent.name));
    const childRun = await only(h, child);
    const wait = stepOf(childRun, "review").signalWait!;

    const suspended = suspendedOf(events);
    assertEquals(suspended.nested?.runId, childRun.id);
    assertEquals(suspended.nestedSignalWaits, [{
      workflowId: child.id,
      workflowName: child.name,
      runId: childRun.id,
      jobId: "release",
      stepId: "review",
      waitId: wait.id,
      deadline: wait.deadline.toISOString(),
    }]);

    // What a client is sent: the wait is in the suspended event, which is
    // the only place a run on a server learns of it.
    const published = mapWorkflowExecutionEvent(suspended, h.runRepo);
    assert(published.kind === "suspended");
    assertEquals(published.nestedSignalWaits, suspended.nestedSignalWaits);
  });
});

Deno.test("signal wait: a parent's suspension names a wait two levels down, under the workflow it belongs to", async () => {
  const leaf = release("leaf");
  const middle = calling("middle", leaf);
  const top = calling("top", middle);
  await withHarness([top, middle, leaf], async (h) => {
    const events = await drain(h.service.run(top.name));
    const leafRun = await only(h, leaf);
    const middleRun = await only(h, middle);

    const suspended = suspendedOf(events);
    assertEquals(suspended.nested?.runId, middleRun.id);
    assertEquals(
      suspended.nestedSignalWaits?.map((w) => [
        w.workflowId,
        w.workflowName,
        w.runId,
        w.waitId,
      ]),
      [[leaf.id, leaf.name, leafRun.id, waitIdOf(leafRun)]],
    );
  });
});

Deno.test("signal wait: a parent suspended on its own gate still names its nested run's wait", async () => {
  const child = release("beside-gate-child");
  const parent = calling("gated-parent", child, true);
  await withHarness([parent, child], async (h) => {
    const events = await drain(h.service.run(parent.name));
    const childRun = await only(h, child);

    const suspended = suspendedOf(events);
    assertEquals(suspended.stepId, "gate");
    assertEquals(suspended.nested, undefined);
    assertEquals(
      suspended.nestedSignalWaits?.map((w) => w.waitId),
      [waitIdOf(childRun)],
    );
  });
});

Deno.test("signal wait: a suspension names no nested wait once the wait is signalled, and none for a run with no nested run", async () => {
  const child = release("settled-child");
  const parent = calling("settled-parent", child);
  await withHarness([parent, child], async (h) => {
    const alone = suspendedOf(await drain(h.service.run(child.name)));
    assertEquals(alone.wait !== undefined, true);
    assertEquals(alone.nestedSignalWaits, undefined);
  });
  await withHarness([parent, child], async (h) => {
    await drain(h.service.run(parent.name));
    const parentRun = await only(h, parent);
    const childRun = await only(h, child);
    await signalOk(h, waitIdOf(childRun), { verdict: "ship" });

    // The child now needs a resume, not a signal: the refusal names no wait.
    const error = await assertRejects(
      () => drain(h.service.resume(parent.name, parentRun.id)),
    );
    const message = error instanceof Error ? error.message : "";
    assertEquals(message.includes("swamp workflow signal"), false);
    assertStringIncludes(
      message,
      `swamp workflow resume ${child.name} --run ${childRun.id}`,
    );
  });
});

Deno.test("signal wait: history get and the waits listing show a signal before the resume applies it", async () => {
  const workflow = release("receipt-shown");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const waitId = waitIdOf(run);
    const support = { supported: true as const, store: h.waits };

    const view = async () => {
      for await (
        const event of workflowHistoryGet(
          createLibSwampContext(),
          createWorkflowHistoryGetDeps(
            h.repoDir,
            undefined,
            h.workflowRepo,
            undefined,
            support,
          ),
          run.id,
        )
      ) {
        if (event.kind === "completed") return event.data;
        if (event.kind === "error") throw new Error(event.error.message);
      }
      throw new Error("no completed event");
    };
    const listed = async () => {
      for await (
        const event of workflowWaits(
          createLibSwampContext(),
          createWorkflowWaitsDeps(h.runRepo, support),
          { includeSignalled: true },
        )
      ) {
        if (event.kind === "completed") return event.data;
        if (event.kind === "error") throw new Error(event.error.message);
      }
      throw new Error("no completed event");
    };
    const reviewOf = (data: Awaited<ReturnType<typeof view>>) =>
      data.jobs[0].steps.find((s) => s.name === "review")!;

    assertEquals(reviewOf(await view()).wait?.receipt, undefined);
    assertEquals((await listed()).signalled, []);

    const delivered = await signalOk(h, waitId, { verdict: "ship" });

    const review = reviewOf(await view());
    assertEquals(review.status, "waiting");
    assertEquals(review.wait?.receipt?.id, delivered.signal.id);
    const after = await listed();
    assertEquals(after.waits, []);
    assertEquals(
      after.signalled?.map((w) => [w.waitId, w.signal.id, w.awaitingResume]),
      [[waitId, delivered.signal.id, true]],
    );
    assertEquals(
      stepOf(await reload(h, run), "review").status,
      "waiting_signal",
    );

    await drain(h.service.resume(workflow.name, run.id));
    assertEquals((await listed()).signalled, []);
  });
});

async function resumeRefusal(
  h: Harness,
  parent: Workflow,
  parentRun: WorkflowRun,
  signalWaits?: SignalWaitSupport,
): Promise<string> {
  const error = await assertRejects(() =>
    resolveResumableRun(
      h.workflowRepo,
      h.runRepo,
      parent.name,
      parentRun.id,
      { signalWaits },
    )
  );
  return error instanceof Error ? error.message : "";
}

Deno.test("signal wait: the refusal to resume a parent asks the wait store, so a signalled nested wait is not named again", async () => {
  const child = release("asked-child");
  const parent = calling("asking-parent", child);
  await withHarness([parent, child], async (h) => {
    await drain(h.service.run(parent.name));
    const parentRun = await only(h, parent);
    const childRun = await only(h, child);
    const waitId = waitIdOf(childRun);
    const support = { supported: true as const, store: h.waits };

    assertStringIncludes(
      await resumeRefusal(h, parent, parentRun, support),
      `swamp workflow signal ${waitId}`,
    );

    await signalOk(h, waitId, { verdict: "ship" });

    const settled = await resumeRefusal(h, parent, parentRun, support);
    assertEquals(settled.includes("swamp workflow signal"), false);
    assertStringIncludes(settled, "is ready to resume");
    assertStringIncludes(
      settled,
      `swamp workflow resume ${child.name} --run ${childRun.id}`,
    );
    // Without the store only the child's record is read, which shows the
    // wait open until the child is resumed.
    assertStringIncludes(
      await resumeRefusal(h, parent, parentRun),
      `swamp workflow signal ${waitId}`,
    );
  });
});

Deno.test("signal wait: with two nested waits, the refusal names the one still open after the first is signalled", async () => {
  const child = Workflow.create({
    name: "two-waits-child",
    jobs: [
      Job.create({
        name: "release",
        steps: ["first", "second"].map((name) =>
          Step.create({
            name,
            allowFailure: true,
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA),
          })
        ),
      }),
    ],
  });
  const parent = calling("two-waits-parent", child);
  await withHarness([parent, child], async (h) => {
    await drain(h.service.run(parent.name));
    const parentRun = await only(h, parent);
    const childRun = await only(h, child);
    const first = waitIdOf(childRun, "first");
    const second = waitIdOf(childRun, "second");
    const support = { supported: true as const, store: h.waits };

    assertStringIncludes(
      await resumeRefusal(h, parent, parentRun, support),
      `swamp workflow signal ${first}`,
    );
    await signalOk(h, first, { verdict: "ship" });

    const refusal = await resumeRefusal(h, parent, parentRun, support);
    assertStringIncludes(refusal, `swamp workflow signal ${second}`);
    assertEquals(refusal.includes(first), false);
  });
});

Deno.test("signal wait: a read-only repository context shows a signal's receipt, as workflow history get builds it", async () => {
  const workflow = release("read-only-receipt");
  await withHarness([workflow], async (h) => {
    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    const delivered = await signalOk(h, waitIdOf(run), { verdict: "ship" });

    const { repoDir, repoContext, datastoreResolver } =
      await requireInitializedRepoReadOnly({
        repoDir: h.repoDir,
        outputMode: "json",
      });
    const support = signalWaitsOf(repoContext);
    assertEquals(support.supported, true);
    const deps = createWorkflowHistoryGetDeps(
      repoDir,
      datastoreResolver,
      repoContext.workflowRepo,
      undefined,
      support,
    );

    let receiptId: string | undefined;
    for await (
      const event of workflowHistoryGet(createLibSwampContext(), deps, run.id)
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
      if (event.kind === "completed") {
        receiptId = event.data.jobs[0].steps.find((s) => s.name === "review")
          ?.wait?.receipt?.id;
      }
    }
    assertEquals(receiptId, delivered.signal.id);
  });
});

Deno.test("signal wait: a run still suspends, naming no nested wait, when its nested run cannot be read back", async () => {
  const child = release("unreadable-child");
  const parent = calling("unreadable-parent", child);
  await withHarness([parent, child], async (h) => {
    // The nested step holds the child in memory; only the walk that names
    // its wait reads it back from the repository.
    const original = h.runRepo.findById.bind(h.runRepo);
    h.runRepo.findById = (workflowId, runId) =>
      workflowId === child.id
        ? Promise.reject(new Error("run record cannot be read"))
        : original(workflowId, runId);

    const events = await drain(h.service.run(parent.name));

    const suspended = suspendedOf(events);
    assertEquals(suspended.nested !== undefined, true);
    assertEquals(suspended.nestedSignalWaits, undefined);
    h.runRepo.findById = original;
    assertEquals((await only(h, parent)).status, "suspended");
  });
});

async function startRun(h: Harness, workflow: Workflow): Promise<WorkflowRun> {
  const before = new Set(
    (await h.runRepo.findAllByWorkflowId(workflow.id)).map((run) => run.id),
  );
  await drain(h.service.run(workflow.name));
  const started = (await h.runRepo.findAllByWorkflowId(workflow.id)).filter(
    (run) => !before.has(run.id),
  );
  assertEquals(started.length, 1);
  return started[0];
}

async function highestOf(h: Harness, workflow: Workflow, key: string) {
  const highest = await h.waits.highestKeyRecord(
    scopedWaitKey({ workflowId: workflow.id, key }),
  );
  assert(highest.kind === "found", `no readable record of key ${key}`);
  return highest.record;
}

async function cancelRun(h: Harness, run: WorkflowRun): Promise<void> {
  for await (
    const event of workflowCancelSuspended(
      createLibSwampContext(),
      createWorkflowCancelSuspendedDeps(
        h.workflowRepo,
        h.runRepo,
        () => true,
        () => Promise.resolve(null),
      ),
      { runId: run.id, reason: "operator" },
    )
  ) {
    if (event.kind === "error") throw new Error(event.error.message);
  }
}

Deno.test("wait key: the first run holds the key, and a second run's step fails with wait_key_held while the first wait stays open", async () => {
  const workflow = release("keyed-held", { key: "kitchen-verdict" });
  await withHarness([workflow], async (h) => {
    const first = await startRun(h, workflow);
    const firstWait = waitIdOf(first);
    const second = await startRun(h, workflow);

    const review = stepOf(second, "review");
    assertEquals(review.status, "failed");
    assertEquals(review.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(review.signalWait, undefined);
    assertEquals(stepOf(second, "escalate").status, "succeeded");
    assertEquals(second.status, "succeeded");

    assertEquals((await reload(h, first)).status, "suspended");
    assertEquals((await h.waits.findOutcome(firstWait)).kind, "absent");
    assertEquals(
      (await h.waits.listRegistrations()).map((r) => r.waitId),
      [firstWait],
    );
    const claim = await highestOf(h, workflow, "kitchen-verdict");
    assert(claim.kind === "claim");
    assertEquals(claim.generation, 1);
    assertEquals(claim.waitId, firstWait);

    const listed = await listWaits(h);
    assertEquals(listed.waits.map((w) => [w.waitId, w.key]), [
      [firstWait, "kitchen-verdict"],
    ]);
    await signalOk(h, firstWait, { verdict: "ship" });
  });
});

for (const release_ of ["signalled", "timed out", "cancelled"] as const) {
  Deno.test(`wait key: once the holder is ${release_}, the next run's wait claims the key`, async () => {
    const workflow = release(`keyed-${release_.replace(" ", "-")}`, {
      key: "verdict",
    });
    await withHarness([workflow], async (h) => {
      const first = await startRun(h, workflow);
      const firstWait = waitIdOf(first);
      if (release_ === "signalled") {
        // Not resumed: the outcome frees the key, not the run record.
        await signalOk(h, firstWait, { verdict: "ship" });
      } else if (release_ === "timed out") {
        await expireWaits(h, first);
        await drain(h.service.resume(workflow.name, first.id));
        assertEquals(
          stepOf(await reload(h, first), "review").error,
          WAIT_TIMEOUT_STEP_ERROR,
        );
      } else {
        await cancelRun(h, first);
      }

      const next = await startRun(h, workflow);
      assertEquals(next.status, "suspended");
      const nextWait = waitIdOf(next);
      assertNotEquals(nextWait, firstWait);
      const claim = await highestOf(h, workflow, "verdict");
      assert(claim.kind === "claim");
      assertEquals([claim.generation, claim.waitId], [2, nextWait]);
      await signalOk(h, nextWait, { verdict: "ship" });
    });
  });
}

Deno.test("wait key: a step that is reset claims its key again, as a new claim with a new wait", async () => {
  const workflow = release("keyed-retried", {
    allowFailure: false,
    key: "verdict",
  });
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const firstWait = waitIdOf(run);
    await expireWaits(h, run);
    await drain(h.service.resume(workflow.name, run.id));
    assertEquals((await reload(h, run)).status, "failed");

    await drain(h.service.resume(workflow.name, run.id));
    const retried = await reload(h, run);
    assertEquals(retried.status, "suspended");
    const secondWait = waitIdOf(retried);
    assertNotEquals(secondWait, firstWait);
    const claim = await highestOf(h, workflow, "verdict");
    assert(claim.kind === "claim");
    assertEquals([claim.generation, claim.waitId], [2, secondWait]);
    assertEquals(stepOf(retried, "review").signalWait?.key, "verdict");
    await signalOk(h, secondWait, { verdict: "ship" });
  });
});

function requestFor(workflow: Workflow, key: string): WaitKeyRequest {
  return {
    workflowId: workflow.id,
    key,
    waitId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    jobName: "release",
    stepName: "review",
    deadline: "2999-01-01T00:00:00.000Z",
  };
}

function heldAfterRead(
  store: SignalWaitStore,
  go: Promise<void>,
): { store: WaitKeyRecords; read: Promise<void> } {
  let read!: () => void;
  const hasRead = new Promise<void>((resolve) => read = resolve);
  let first = true;
  return {
    read: hasRead,
    store: {
      highestKeyRecord: async (at) => {
        const highest = await store.highestKeyRecord(at);
        if (first) {
          first = false;
          read();
          await go;
        }
        return highest;
      },
      createKeyRecord: (r) => store.createKeyRecord(r),
      findKeyRecord: (at) => store.findKeyRecord(at),
      listKeyRecords: () => store.listKeyRecords(),
      listKeyScopes: (w, k) => store.listKeyScopes(w, k),
      removeKeyRecord: (at) => store.removeKeyRecord(at),
      removeKeyRecordsOfWorkflow: (w) => store.removeKeyRecordsOfWorkflow(w),
      findOutcome: (id) => store.findOutcome(id),
      settle: (o) => store.settle(o),
      findRegistration: (id) => store.findRegistration(id),
      highestPendingRecord: (at) => store.highestPendingRecord(at),
    },
  };
}

Deno.test("wait key: two waits that claim a free key at the same moment get exactly one claim", async () => {
  const workflow = release("keyed-race", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    let release!: () => void;
    const go = new Promise<void>((resolve) => release = resolve);
    const a = heldAfterRead(h.waits, go);
    const b = heldAfterRead(secondContext(h).waits, go);
    const now = new Date();
    const claims = [
      claimWaitKey(a.store, requestFor(workflow, "verdict"), now),
      claimWaitKey(b.store, requestFor(workflow, "verdict"), now),
    ];
    // Both have read the key as free before either creates its claim.
    await Promise.all([a.read, b.read]);
    release();

    const kinds = (await Promise.all(claims)).map((c) => c.kind).sort();
    assertEquals(kinds, ["acquired", "held"]);
    assertEquals((await h.waits.listKeyRecords()).length, 1);
  });
});

Deno.test("wait key: collecting the holder's run while two waits claim leaves one holder, and the collected claim's number is not used again", async () => {
  const workflow = release("keyed-gc-race", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const ended = await startRun(h, workflow);
    await signalOk(h, waitIdOf(ended), { verdict: "ship" });
    await drain(h.service.resume(workflow.name, ended.id));
    assertEquals((await reload(h, ended)).status, "succeeded");

    let release!: () => void;
    const go = new Promise<void>((resolve) => release = resolve);
    const slow = heldAfterRead(h.waits, go);
    const now = new Date();
    const slowClaim = claimWaitKey(
      slow.store,
      requestFor(workflow, "verdict"),
      now,
    );
    await slow.read;

    // ...the run is collected, with its claim and its outcome. A run is
    // collected once the clock has moved past the moment it ended, so the
    // collection is asked again until it has taken the run.
    const gc = createRunGcDeps(h.repoDir, undefined, undefined, {
      supported: true,
      store: h.waits,
    });
    await waitFor(async () => {
      await gc.gcAll({
        workflowRunRetentionDays: 0,
        outputRetentionDays: 0,
        dryRun: false,
      });
      return (await h.runRepo.findAllByWorkflowId(workflow.id)).length === 0;
    }, "the ended run to be collected");
    const released = await highestOf(h, workflow, "verdict");
    assertEquals([released.kind, released.generation], ["release", 2]);
    assertEquals((await h.waits.listKeyRecords()).length, 1);

    const quick = await claimWaitKey(
      h.waits,
      requestFor(workflow, "verdict"),
      now,
    );
    assert(quick.kind === "acquired");
    assertEquals(quick.claim.generation, 3);

    release();
    const late = await slowClaim;
    assert(late.kind === "held");
    assertEquals(late.claim.waitId, quick.claim.waitId);
  });
});

Deno.test("wait key: a step whose process died between its claim and its registration takes over the wait it claimed", async () => {
  const workflow = release("keyed-crashed", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const waitId = waitIdOf(run);
    await h.waits.removeRegistration(waitId);
    const data = run.toData();
    const review = data.jobs[0].steps.find((s) => s.stepName === "review")!;
    review.status = "pending";
    review.startedAt = undefined;
    review.wait = undefined;
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));

    await drain(serviceOfAnotherProcess(h).resume(workflow.name, run.id));

    const again = await reload(h, run);
    assertEquals(again.status, "suspended");
    assertEquals(waitIdOf(again), waitId);
    const registration = await h.waits.findRegistration(waitId);
    assert(registration.kind === "found");
    assertEquals(registration.record.key, "verdict");
    assertEquals((await h.waits.listKeyRecords()).length, 1);
    await signalOk(h, waitId, { verdict: "ship" });
  });
});

Deno.test("wait key: deleting a workflow removes its key records and no others", async () => {
  const doomed = release("keyed-doomed", { key: "verdict" });
  const kept = release("keyed-kept", { key: "verdict" });
  await withHarness([doomed, kept], async (h) => {
    await drain(h.service.run(doomed.name));
    await drain(h.service.run(kept.name));
    const keptWait = waitIdOf(await only(h, kept));

    for await (
      const event of workflowDelete(
        createLibSwampContext(),
        createWorkflowDeleteDeps(h.repoDir, undefined, undefined, undefined, {
          supported: true,
          store: h.waits,
        }),
        { workflowIdOrName: doomed.name },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }

    const records = await h.waits.listKeyRecords();
    assertEquals(records.map((r) => [r.workflowId, r.kind]), [
      [kept.id, "claim"],
    ]);
    assertEquals((await highestOf(h, kept, "verdict")).kind, "claim");
    await signalOk(h, keptWait, { verdict: "ship" });
  });
});

Deno.test("wait key: a wait without a key writes no key record", async () => {
  const workflow = release("unkeyed");
  await withHarness([workflow], async (h) => {
    const first = await startRun(h, workflow);
    const second = await startRun(h, workflow);
    assertEquals(first.status, "suspended");
    assertEquals(second.status, "suspended");
    assertEquals(await h.waits.listKeyRecords(), []);
    assertEquals((await listWaits(h)).waits.map((w) => w.key), [
      undefined,
      undefined,
    ]);
  });
});

Deno.test("wait key: a run collected by a build from before key claims leaves a claim with no outcome, and the next run still takes the key once the claim has aged", async () => {
  const workflow = release("keyed-old-gc", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const ended = await startRun(h, workflow);
    const endedWait = waitIdOf(ended);
    await signalOk(h, endedWait, { verdict: "ship" });
    await drain(h.service.resume(workflow.name, ended.id));
    assertEquals((await reload(h, ended)).status, "succeeded");

    // What that build's collection does: the run and its wait records go,
    // and the claim, which it does not know, stays.
    await h.runRepo.deleteAllByWorkflowId(workflow.id);
    await h.waits.removeRegistration(endedWait);
    await h.waits.removeOutcome(endedWait);
    const orphan = await highestOf(h, workflow, "verdict");
    assert(orphan.kind === "claim");
    assertEquals(orphan.waitId, endedWait);

    // Still inside the grace period, the claim reads as a wait about to be
    // registered, and holds the key.
    const early = await startRun(h, workflow);
    assertEquals(stepOf(early, "review").error, WAIT_KEY_HELD_STEP_ERROR);

    const aged = {
      ...orphan,
      recordedAt: new Date(
        Date.now() - WAIT_KEY_UNREGISTERED_GRACE_MS - 60_000,
      ).toISOString(),
    };
    await new FileSystemControlPlaneStore(join(h.repoDir, ".swamp")).put(
      waitKeyRecordKey(waitKeyAddressOf(aged)),
      encodeWaitKeyRecord(aged),
    );

    const next = await startRun(h, workflow);
    assertEquals(next.status, "suspended");
    const claim = await highestOf(h, workflow, "verdict");
    assert(claim.kind === "claim");
    assertEquals([claim.generation, claim.waitId], [2, waitIdOf(next)]);
    const closed = await h.waits.findOutcome(endedWait);
    assert(closed.kind === "found");
    assertEquals(closed.record.kind, "cancelled");
    await signalOk(h, waitIdOf(next), { verdict: "ship" });
  });
});

Deno.test("signal by key: the holder takes the signal, and after a resume the step's outputs are those of a signal by ID", async () => {
  const keyed = release("by-key", { key: "release-verdict" });
  const plain = release("by-id");
  await withHarness([keyed, plain], async (h) => {
    const run = await startRun(h, keyed);
    const waitId = waitIdOf(run);
    const sent = { verdict: "ship" };

    const data = await signalOk(
      h,
      { workflow: keyed.name, key: "release-verdict" },
      sent,
    );
    assertEquals(data.waitId, waitId);
    assertEquals(data.key, "release-verdict");
    assertEquals(data.runId, run.id);
    assertEquals(data.signal.waitId, waitId);
    // Only the outcome was written: the run record and the claim are as
    // they were.
    assertEquals((await reload(h, run)).toData(), run.toData());
    const claim = await highestOf(h, keyed, "release-verdict");
    assertEquals([claim.kind, claim.generation], ["claim", 1]);

    await drain(h.service.resume(keyed.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(stepOf(finished, "review").output, {
      type: "wait_for_signal",
      payload: sent,
      signal: data.signal,
    });
    assertEquals(stepOf(finished, "ship").status, "succeeded");

    const other = await startRun(h, plain);
    const byId = await signalOk(h, waitIdOf(other), sent);
    assertEquals("key" in byId, false);
    await drain(h.service.resume(plain.name, other.id));
    assertEquals(stepOf(await reload(h, other), "review").output, {
      type: "wait_for_signal",
      payload: sent,
      signal: byId.signal,
    });
  });
});

Deno.test("signal by key: the workflow may be named by its ID, and a keyed wait still takes a signal by wait ID", async () => {
  const workflow = release("by-key-id", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const first = await startRun(h, workflow);
    const data = await signalOk(
      h,
      { workflow: workflow.id, key: "verdict" },
      { verdict: "fix" },
    );
    assertEquals(data.waitId, waitIdOf(first));

    const second = await startRun(h, workflow);
    const byId = await signalOk(h, waitIdOf(second), { verdict: "ship" });
    assertEquals(byId.key, "verdict");
  });
});

Deno.test("signal by key: a payload the schema refuses is refused with its errors, and the wait stays open under its key", async () => {
  const workflow = release("by-key-invalid", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const waitId = waitIdOf(run);
    const address = { workflow: workflow.name, key: "verdict" };

    const refused = await signalError(h, address, { verdict: "maybe" });
    assertEquals(refused.code, "validation_failed");
    assertStringIncludes(refused.message, "Payload refused");
    assertStringIncludes(refused.message, "verdict");
    // The ID was not typed, so no message carries it.
    assertEquals(refused.message.includes(waitId), false);
    assertEquals(
      (refused.details as { refusal?: string; waitId?: string }).refusal,
      "invalid_payload",
    );
    assertEquals((refused.details as { waitId?: string }).waitId, waitId);
    assertEquals((await h.waits.findOutcome(waitId)).kind, "absent");
    assertEquals((await listWaits(h)).waits.map((w) => w.waitId), [waitId]);

    const data = await signalOk(h, address, { verdict: "ship" });
    assertEquals(data.waitId, waitId);
  });
});

Deno.test("signal by key: a declared key with no open wait is refused as such and nothing is stored", async () => {
  const workflow = release("by-key-early", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const address = { workflow: workflow.name, key: "verdict" };
    const refusalOf = async () => {
      const refused = await signalError(h, address, { verdict: "ship" });
      assertStringIncludes(refused.message, 'No open wait holds key "verdict"');
      return (refused.details as { refusal?: string }).refusal;
    };

    assertEquals(await refusalOf(), "no_open_wait");
    assertEquals(
      (await h.waits.highestKeyRecord(
        scopedWaitKey({ workflowId: workflow.id, key: "verdict" }),
      )).kind,
      "none",
    );
    assertEquals(await h.waits.listOutcomes(), []);

    const signalled = await startRun(h, workflow);
    await signalOk(h, address, { verdict: "ship" });
    assertEquals(await refusalOf(), "no_open_wait");
    const stored = await h.waits.findOutcome(waitIdOf(signalled));
    assert(stored.kind === "found" && stored.record.kind === "accepted");
    assertEquals(stored.record.payload, { verdict: "ship" });

    const cancelled = await startRun(h, workflow);
    await cancelRun(h, cancelled);
    assertEquals(await refusalOf(), "no_open_wait");
  });
});

Deno.test("signal by key: a holder past its deadline is settled as timed out and answered expired", async () => {
  const workflow = release("by-key-expired", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const waitId = waitIdOf(run);
    await expireWaits(h, run);
    // expireWaits moves the registration's deadline; the claim keeps the
    // one it was made with, and the lookup settles nothing either way.
    const refused = await signalError(
      h,
      { workflow: workflow.name, key: "verdict" },
      { verdict: "ship" },
    );
    assertEquals((refused.details as { refusal?: string }).refusal, "expired");
    const outcome = await h.waits.findOutcome(waitId);
    assert(outcome.kind === "found");
    assertEquals(outcome.record.kind, "timed_out");
  });
});

Deno.test("signal by key: an undeclared key and an unknown workflow are not found, in the same words", async () => {
  const workflow = release("by-key-unknown", { key: "verdict" });
  const unkeyed = release("by-key-unkeyed");
  await withHarness([workflow, unkeyed], async (h) => {
    await startRun(h, workflow);
    await startRun(h, unkeyed);
    for (
      const address of [
        { workflow: workflow.name, key: "other" },
        { workflow: unkeyed.name, key: "verdict" },
        { workflow: "no-such-workflow", key: "verdict" },
        { workflow: workflow.name, key: "Verdict" },
        { workflow: workflow.name, key: "../verdict" },
      ]
    ) {
      const refused = await signalError(h, address, { verdict: "ship" });
      assertEquals(refused.code, "not_found");
      assertEquals(
        refused.message,
        `Signal wait not found: key "${address.key}" of workflow "${address.workflow}"`,
      );
    }
    assertEquals(await h.waits.listOutcomes(), []);
  });
});

Deno.test("signal by key: a holder settled between resolving and delivering is answered from what is stored, and the wait that took the key since gets nothing", async () => {
  const workflow = release("by-key-race", { key: "verdict" });
  await withHarness([workflow], async (h) => {
    const first = await startRun(h, workflow);
    const firstWait = waitIdOf(first);
    let next: WorkflowRun | undefined;
    // The lookup reads the highest record twice. After the second read the
    // holder is known; before the signal is delivered its run is cancelled
    // and the next run's wait claims the key.
    const original = h.waits.highestKeyRecord.bind(h.waits);
    let reads = 0;
    h.waits.highestKeyRecord = async (at) => {
      const highest = await original(at);
      if (++reads === 2) {
        h.waits.highestKeyRecord = original;
        await cancelRun(h, first);
        next = await startRun(h, workflow);
      }
      return highest;
    };
    let refused;
    try {
      refused = await signalError(
        h,
        { workflow: workflow.name, key: "verdict" },
        { verdict: "ship" },
      );
    } finally {
      h.waits.highestKeyRecord = original;
    }

    assertEquals((refused.details as { refusal?: string }).refusal, "closed");
    assertEquals((refused.details as { waitId?: string }).waitId, firstWait);
    assert(next);
    const nextWait = waitIdOf(next);
    assertNotEquals(nextWait, firstWait);
    assertEquals((await h.waits.findOutcome(nextWait)).kind, "absent");
    const stored = await h.waits.findOutcome(firstWait);
    assert(stored.kind === "found");
    assertEquals(stored.record.kind, "cancelled");

    const data = await signalOk(
      h,
      { workflow: workflow.name, key: "verdict" },
      { verdict: "ship" },
    );
    assertEquals(data.waitId, nextWait);
  });
});

// the executor and signals read the real clock, so early means sent before the
// run starts; a too-old signal is sent with a clock set back, never by waiting

const EARLY_KEY = "kitchen-verdict";

function earlyRelease(name: string, acceptEarly = 600): Workflow {
  return release(name, { key: EARLY_KEY, acceptEarly });
}

async function signalByKeyAt(
  h: Harness,
  workflow: Workflow,
  payload: unknown,
  now?: Date,
): Promise<WorkflowSignalEvent> {
  let last: WorkflowSignalEvent | undefined;
  for await (
    const event of workflowSignal(
      createLibSwampContext(),
      {
        ...createWorkflowSignalDeps(
          h.runRepo,
          { supported: true, store: h.waits },
          h.workflowRepo,
        ),
        ...(now ? { now: () => now } : {}),
      },
      { workflow: workflow.name, key: EARLY_KEY, payload, submittedBy: "cam" },
    )
  ) {
    last = event;
  }
  assert(last);
  return last;
}

/**
 * stores a signal in the run's wait slot as a signaller that read the key
 * before the step claimed it would; the step has already read its slot and
 * found nothing
 */
async function leavePendingFor(
  h: Harness,
  workflow: Workflow,
  run: WorkflowRun,
  receivedAt: Date,
): Promise<PendingSignal> {
  const early = stepOf(run, "review").signalWait?.early;
  assert(early, "the wait keeps where its pending signal is");
  const record: PendingSignal = {
    kind: "pending",
    workflowId: workflow.id,
    key: EARLY_KEY,
    slot: early.generation,
    number: 1,
    receiptId: crypto.randomUUID(),
    receivedAt: receivedAt.toISOString(),
    submittedBy: "cam",
    payload: { verdict: "ship" },
    acceptEarly: 600,
  };
  const stored = await h.waits.createPendingRecord(record);
  assert(stored.kind === "found");
  return record;
}

Deno.test("early signal: a signal sent before the run reaches its wait is the step's output as soon as the step opens it, and the run never suspends there", async () => {
  const workflow = earlyRelease("early-taken");
  const plain = release("early-plain", { key: "plain-verdict" });
  await withHarness([workflow, plain], async (h) => {
    const sent = await signalByKeyAt(h, workflow, { verdict: "ship" });
    assert(sent.kind === "pending", `got ${sent.kind}`);
    assertEquals(sent.data.workflowName, workflow.name);
    assertEquals((await h.waits.listRegistrations()).length, 0);

    const events = await drain(h.service.run(workflow.name));
    assertEquals(
      events.some((event) => event.kind === "signal_wait_requested"),
      false,
    );
    const run = await only(h, workflow);
    assertEquals(run.status, "succeeded");
    const review = stepOf(run, "review");
    assertEquals(review.status, "succeeded");
    assertEquals(review.output, {
      type: "wait_for_signal",
      payload: { verdict: "ship" },
      signal: { ...sent.data.signal, waitId: waitIdOf(run) },
    });
    assertEquals(stepOf(run, "ship").status, "succeeded");
    assertEquals(h.executor.executed, [`${workflow.name}/ship`]);

    const other = await startRun(h, plain);
    const byId = await signalOk(h, waitIdOf(other), { verdict: "ship" });
    await drain(h.service.resume(plain.name, other.id));
    assertEquals(
      Object.keys(stepOf(await reload(h, other), "review").output ?? {}),
      Object.keys(review.output ?? {}),
    );
    assertEquals(
      Object.keys(byId.signal).sort(),
      Object.keys(
        (review.output as { signal: Record<string, unknown> }).signal,
      ).sort(),
    );

    // a retry of the early signal finds no open wait and is held for the next
    // run; its answer names the wait the first one settled, so the sender can
    // tell the first landed
    const retry = await signalByKeyAt(h, workflow, { verdict: "ship" });
    assert(retry.kind === "pending", `got ${retry.kind}`);
    assertEquals(retry.data.lastWait?.waitId, waitIdOf(run));
    assertEquals(retry.data.lastWait?.settledAs, "accepted");
    assertEquals(retry.data.lastWait?.receipt?.id, sent.data.signal.id);
  });
});

Deno.test("early signal: the steps after a step that took a pending signal as it opened read the documented receipt, without heldAsPending (swamp-club#3214)", async () => {
  const workflow = Workflow.create({
    name: "early-live-outputs",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(3600, VERDICT_SCHEMA, EARLY_KEY, 600),
          }),
          Step.create({
            name: "ship",
            dependsOn: [{
              step: "review",
              condition: TriggerCondition.succeeded(),
            }],
            guard: '${{ "heldAsPending" in steps.review.outputs.signal || ' +
              '!("receivedAt" in steps.review.outputs.signal) }}',
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  await withHarness([workflow], async (h) => {
    const sent = await signalByKeyAt(h, workflow, { verdict: "ship" });
    assert(sent.kind === "pending", `got ${sent.kind}`);

    await drain(h.service.run(workflow.name));
    const run = await only(h, workflow);
    assertEquals(run.status, "succeeded");
    assertEquals(stepOf(run, "ship").status, "succeeded");
    assertEquals(h.executor.executed, [`${workflow.name}/ship`]);
    assertEquals(
      stepOf(run, "review").signalWait?.receipt?.heldAsPending,
      true,
    );
  });
});

Deno.test("early signal: a pending signal older than the limit is ignored, the wait opens, and it takes a later signal", async () => {
  const workflow = earlyRelease("early-too-old", 10);
  await withHarness([workflow], async (h) => {
    const stale = await signalByKeyAt(
      h,
      workflow,
      { verdict: "abandon" },
      new Date(Date.now() - 60_000),
    );
    assert(stale.kind === "pending");

    const run = await startRun(h, workflow);
    assertEquals(run.status, "suspended");
    assertEquals(stepOf(run, "review").status, "waiting_signal");
    assertEquals((await h.waits.findOutcome(waitIdOf(run))).kind, "absent");

    const data = await signalOk(
      h,
      { workflow: workflow.name, key: EARLY_KEY },
      { verdict: "ship" },
    );
    assertEquals(data.waitId, waitIdOf(run));
    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(
      (stepOf(finished, "review").output as { payload: unknown }).payload,
      { verdict: "ship" },
    );
  });
});

Deno.test("early signal: an early payload the schema refuses is refused on arrival and nothing is stored", async () => {
  const workflow = earlyRelease("early-refused");
  await withHarness([workflow], async (h) => {
    const refused = await signalByKeyAt(h, workflow, { verdict: "maybe" });
    assert(refused.kind === "error");
    assertEquals(
      (refused.error.details as { refusal?: string }).refusal,
      "invalid_payload",
    );
    assertEquals(await h.waits.listPendingAddresses(), []);
    assertEquals(await h.waits.listOutcomes(), []);
  });
});

Deno.test("early signal: a keyed wait without acceptEarly refuses an early signal and stores nothing", async () => {
  const workflow = release("early-not-declared", { key: EARLY_KEY });
  await withHarness([workflow], async (h) => {
    const refused = await signalByKeyAt(h, workflow, { verdict: "ship" });
    assert(refused.kind === "error");
    assertEquals(
      (refused.error.details as { refusal?: string }).refusal,
      "no_open_wait",
    );
    assertEquals(await h.waits.listPendingAddresses(), []);
    assertEquals((await startRun(h, workflow)).status, "suspended");
  });
});

Deno.test("early signal: a signal stored after the step read its slot is applied by the next resume, and never lost", async () => {
  const workflow = earlyRelease("early-after-read");
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    assertEquals(run.status, "suspended");
    // The signaller's create lands after that read; it stops before it
    // reads the key again.
    const pending = await leavePendingFor(h, workflow, run, new Date());
    assertEquals((await h.waits.findOutcome(waitIdOf(run))).kind, "absent");

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    assertEquals(
      (stepOf(finished, "review").output as { signal: { id: string } })
        .signal.id,
      pending.receiptId,
    );
  });
});

Deno.test("early signal: the check workflow resume runs first lets through a wait whose signaller stopped after storing its signal (swamp-club#3309)", async () => {
  const workflow = earlyRelease("early-resume-check");
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const waitId = waitIdOf(run);
    assertEquals(
      (await findUnsettledWait(h.waits, run, new Date()))?.wait.id,
      waitId,
    );
    const pending = await leavePendingFor(h, workflow, run, new Date());

    // the command's check only reads a wait that has its signal; the resume
    // below takes the signal
    assertEquals(await findUnsettledWait(h.waits, run, new Date()), undefined);
    assertEquals((await h.waits.findOutcome(waitId)).kind, "absent");

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    assertEquals(finished.status, "succeeded");
    const output = stepOf(finished, "review").output as {
      payload: unknown;
      signal: { id: string };
    };
    assertEquals(output.payload, pending.payload);
    assertEquals(output.signal.id, pending.receiptId);
  });
});

Deno.test("early signal: a signaller that reads the key after the step claimed it delivers its own stored signal", async () => {
  const workflow = earlyRelease("early-signaller-finishes");
  await withHarness([workflow], async (h) => {
    // The step opens its wait between the signal's create and its second
    // read of the key.
    const original = h.waits.createPendingRecord.bind(h.waits);
    let started: WorkflowRun | undefined;
    h.waits.createPendingRecord = async (record) => {
      const stored = await original(record);
      if (!started) started = await startRun(h, workflow);
      return stored;
    };
    let sent: WorkflowSignalEvent;
    try {
      sent = await signalByKeyAt(h, workflow, { verdict: "ship" });
    } finally {
      h.waits.createPendingRecord = original;
    }
    assert(started);
    assert(sent.kind === "completed", `got ${sent.kind}`);
    assertEquals(sent.data.waitId, waitIdOf(started));
    assertEquals(sent.data.runId, started.id);
    assertEquals(started.status, "succeeded");
    assertEquals(
      (stepOf(started, "review").output as { signal: { id: string } })
        .signal.id,
      sent.data.signal.id,
    );
  });
});

Deno.test("early signal: a wait at its deadline with a pending signal received before it succeeds", async () => {
  const workflow = earlyRelease("early-deadline");
  await withHarness([workflow], async (h) => {
    const run = await startRun(h, workflow);
    const claim = await highestOf(h, workflow, EARLY_KEY);
    assert(claim.kind === "claim");
    // The deadline is moved to just before the claim, so it has passed;
    // the signal was received at that same moment, which is not after it.
    const deadline = new Date(new Date(claim.recordedAt).getTime() - 1);
    const data = run.toData();
    const wait = data.jobs[0].steps.find((s) => s.stepName === "review")!
      .wait as { id: string; deadline: string };
    wait.deadline = deadline.toISOString();
    const registration = await h.waits.findRegistration(wait.id);
    assert(registration.kind === "found");
    await h.waits.removeRegistration(wait.id);
    await h.waits.register({
      ...registration.record,
      deadline: wait.deadline,
    });
    await h.runRepo.save(workflow.id, WorkflowRun.fromData(data));
    const pending = await leavePendingFor(h, workflow, run, deadline);

    await drain(h.service.resume(workflow.name, run.id));
    const finished = await reload(h, run);
    const review = stepOf(finished, "review");
    assertEquals(review.status, "succeeded");
    assertEquals(
      (review.output as { signal: { id: string } }).signal.id,
      pending.receiptId,
    );
    assertEquals(stepOf(finished, "ship").status, "succeeded");
    assertEquals(stepOf(finished, "escalate").status, "skipped");
  });
});

Deno.test("early signal: of two early signals at once exactly one is stored, and the other is told which", async () => {
  const workflow = earlyRelease("early-two-signals");
  await withHarness([workflow], async (h) => {
    const [a, b] = await Promise.all([
      signalByKeyAt(h, workflow, { verdict: "ship" }),
      signalByKeyAt(h, workflow, { verdict: "fix" }),
    ]);
    const held = [a, b].filter((event) => event.kind === "pending");
    const refused = [a, b].filter((event) => event.kind === "error");
    assertEquals([held.length, refused.length], [1, 1]);
    assert(held[0].kind === "pending" && refused[0].kind === "error");
    assertEquals(
      (refused[0].error.details as { refusal?: string }).refusal,
      "already_pending",
    );
    assertEquals(
      (refused[0].error.details as { receipt?: { id: string } }).receipt?.id,
      held[0].data.signal.id,
    );
    assertEquals((await h.waits.listPendingAddresses()).length, 1);
  });
});

Deno.test("early signal: of two steps opening at once with one pending signal, only the step that wins the claim takes it", async () => {
  const workflow = earlyRelease("early-two-steps");
  await withHarness([workflow], async (h) => {
    const sent = await signalByKeyAt(h, workflow, { verdict: "ship" });
    assert(sent.kind === "pending");

    await Promise.all([
      drain(h.service.run(workflow.name)),
      drain(serviceOfAnotherProcess(h).run(workflow.name)),
    ]);
    const runs = await h.runRepo.findAllByWorkflowId(workflow.id);
    assertEquals(runs.length, 2);
    const reviews = runs.map((run) => stepOf(run, "review"));
    const took = reviews.filter((step) => step.status === "succeeded");
    const lost = reviews.filter((step) => step.status !== "succeeded");
    assertEquals(took.length, 1);
    assertEquals(
      (took[0].output as { signal: { id: string } }).signal.id,
      sent.data.signal.id,
    );
    // The other step either lost the claim, or claimed the key once the
    // winner's wait was settled and found its own slot empty. It never has
    // the signal.
    assertEquals(lost.length, 1);
    assert(
      lost[0].error === WAIT_KEY_HELD_STEP_ERROR ||
        lost[0].status === "waiting_signal",
      `the other step is ${lost[0].status} (${lost[0].error})`,
    );
    const outcomes = (await h.waits.listOutcomes()).filter((o) =>
      o.kind === "accepted"
    );
    assertEquals(outcomes.length, 1);
  });
});

Deno.test("early signal: deleting a workflow removes its pending signals and no others", async () => {
  const doomed = earlyRelease("early-doomed");
  const kept = earlyRelease("early-kept");
  await withHarness([doomed, kept], async (h) => {
    assertEquals(
      (await signalByKeyAt(h, doomed, { verdict: "ship" })).kind,
      "pending",
    );
    assertEquals(
      (await signalByKeyAt(h, kept, { verdict: "ship" })).kind,
      "pending",
    );
    for await (
      const event of workflowDelete(
        createLibSwampContext(),
        createWorkflowDeleteDeps(h.repoDir, undefined, undefined, undefined, {
          supported: true,
          store: h.waits,
        }),
        { workflowIdOrName: doomed.name },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }
    assertEquals(
      (await h.waits.listPendingAddresses()).map((at) => at.workflowId),
      [kept.id],
    );
  });
});

const SCOPE_KEY = "approved";

/** each run waits on one key for its own change */
function scopedChange(
  name: string,
  options: { acceptEarly?: number } = {},
): Workflow {
  return Workflow.create({
    name,
    inputs: {
      properties: {
        change: { type: "string" },
      },
    },
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: StepTask.waitForSignal(
              3600,
              VERDICT_SCHEMA,
              SCOPE_KEY,
              options.acceptEarly,
              "change",
            ),
          }),
        ],
      }),
    ],
  });
}

async function startFor(
  h: Harness,
  workflow: Workflow,
  change?: string,
): Promise<WorkflowRun> {
  const before = new Set(
    (await h.runRepo.findAllByWorkflowId(workflow.id)).map((run) => run.id),
  );
  await drain(
    h.service.run(workflow.name, {
      ...(change !== undefined ? { inputs: { change } } : {}),
    }),
  );
  const started = (await h.runRepo.findAllByWorkflowId(workflow.id)).filter(
    (run) => !before.has(run.id),
  );
  assertEquals(started.length, 1);
  return started[0];
}

Deno.test("wait scope: twenty runs wait on one key at once, and a signal for one value wakes only that run", async () => {
  const workflow = scopedChange("scope-twenty");
  await withHarness([workflow], async (h) => {
    const changes = Array.from({ length: 20 }, (_, n) => `CHG-${n}`);
    const waits = new Map<string, string>();
    for (const change of changes) {
      const run = await startFor(h, workflow, change);
      assertEquals(run.status, "suspended");
      assertEquals(stepOf(run, "review").signalWait?.scope, change);
      waits.set(change, waitIdOf(run));
    }
    const listed = await listWaits(h);
    assertEquals(
      new Map(listed.waits.map((w) => [w.scope!, w.waitId])),
      waits,
    );
    assertEquals(
      listed.waits.find((w) => w.scope === "CHG-7")?.signalByKeyCommand,
      `swamp workflow signal --workflow ${workflow.name} --key ${SCOPE_KEY} --scope=CHG-7 --payload '<json>'`,
    );

    const delivered = await signalOk(h, {
      workflow: workflow.name,
      key: SCOPE_KEY,
      scope: "CHG-7",
    }, { verdict: "ship" });
    assertEquals(delivered.waitId, waits.get("CHG-7"));
    assertEquals(delivered.scope, "CHG-7");
    assertEquals(
      (await h.waits.listOutcomes()).map((outcome) => outcome.waitId),
      [waits.get("CHG-7")],
    );
    assertEquals((await listWaits(h)).waits.length, 19);
  });
});

Deno.test("wait scope: a second run for the same value fails with wait_key_held and names the holder, and takes the key once it is free", async () => {
  const workflow = scopedChange("scope-held");
  await withHarness([workflow], async (h) => {
    const first = await startFor(h, workflow, "CHG-1");
    const events = await drain(
      h.service.run(workflow.name, { inputs: { change: "CHG-1" } }),
    );
    const failed = events.find((event) => event.kind === "step_failed");
    assert(failed?.kind === "step_failed");
    assertEquals(failed.error, WAIT_KEY_HELD_STEP_ERROR);
    assertEquals(failed.waitKeyHolder?.scope, "CHG-1");
    assertEquals(failed.waitKeyHolder?.waitId, waitIdOf(first));

    await cancelRun(h, first);
    const next = await startFor(h, workflow, "CHG-1");
    assertEquals(next.status, "suspended");
  });
});

Deno.test("wait scope: an early signal is held for its value and taken by that value's run, not another's", async () => {
  const workflow = scopedChange("scope-early", { acceptEarly: 600 });
  await withHarness([workflow], async (h) => {
    const sent = await signal(h, {
      workflow: workflow.name,
      key: SCOPE_KEY,
      scope: "CHG-1",
    }, { verdict: "ship" });
    assert(sent.kind === "pending", `got ${sent.kind}`);
    assertEquals(sent.data.scope, "CHG-1");

    const other = await startFor(h, workflow, "CHG-2");
    assertEquals(other.status, "suspended");
    const own = await startFor(h, workflow, "CHG-1");
    assertEquals(own.status, "succeeded");
    assertEquals(
      (stepOf(own, "review").output as { signal: { id: string } }).signal.id,
      sent.data.signal.id,
    );
  });
});

Deno.test("wait scope: the idempotency key of a signal is remembered for its own value only", async () => {
  const workflow = scopedChange("scope-retry");
  await withHarness([workflow], async (h) => {
    const send = async (scope: string) => {
      let last: WorkflowSignalEvent | undefined;
      for await (
        const event of workflowSignal(
          createLibSwampContext(),
          createWorkflowSignalDeps(
            h.runRepo,
            { supported: true, store: h.waits },
            h.workflowRepo,
          ),
          {
            workflow: workflow.name,
            key: SCOPE_KEY,
            scope,
            payload: { verdict: "ship" },
            submittedBy: "tester",
            idempotencyKey: "retry-1",
          },
        )
      ) last = event;
      assert(last?.kind === "completed", JSON.stringify(last));
      return last.data;
    };
    await startFor(h, workflow, "CHG-1");
    const two = await startFor(h, workflow, "CHG-2");
    const first = await send("CHG-1");
    const again = await send("CHG-1");
    assertEquals(again.duplicate, true);
    assertEquals(again.signal.id, first.signal.id);
    const other = await send("CHG-2");
    assertEquals(other.duplicate, undefined);
    assertEquals(other.waitId, waitIdOf(two));
  });
});

Deno.test("wait scope: a run whose input is missing, out of form or a secret fails the step, opens no wait and never shows the value", async () => {
  const workflow = scopedChange("scope-invalid");
  await withHarness([workflow], async (h) => {
    const sensitiveValues = new RunSensitiveValues();
    sensitiveValues.addSecret("hunter2-token", {
      vaultName: "main",
      key: "token",
    });
    for (
      const options of [
        {},
        { inputs: { change: "" } },
        { inputs: { change: "a\nb" } },
        { inputs: { change: "x".repeat(257) } },
        { inputs: { change: "for hunter2-token" }, sensitiveValues },
      ]
    ) {
      const events = await drain(h.service.run(workflow.name, options));
      const failed = events.find((event) => event.kind === "step_failed");
      assert(failed?.kind === "step_failed", JSON.stringify(options));
      assertEquals(failed.error, WAIT_SCOPE_INVALID_STEP_ERROR);
    }
    assertEquals(await h.waits.listKeyRecords(), []);
    assertEquals(await h.waits.listRegistrations(), []);
  });
});

Deno.test("wait scope: a resumed run keeps the scope its wait opened with", async () => {
  const workflow = scopedChange("scope-resume");
  await withHarness([workflow], async (h) => {
    const run = await startFor(h, workflow, "CHG-1");
    const sent = await signalOk(h, {
      workflow: workflow.name,
      key: SCOPE_KEY,
      scope: "CHG-1",
    }, { verdict: "ship" });
    await drain(h.service.resume(workflow.name, run.id));
    const resumed = await reload(h, run);
    assertEquals(resumed.status, "succeeded");
    assertEquals(stepOf(resumed, "review").signalWait?.scope, "CHG-1");
    assertEquals(
      (stepOf(resumed, "review").output as { signal: { id: string } }).signal
        .id,
      sent.signal.id,
    );
  });
});

Deno.test("wait scope: a signal that does not fit the step's declaration, or whose scope is out of form, is refused with nothing stored and no scope in the message", async () => {
  const scoped = scopedChange("scope-mismatch", { acceptEarly: 600 });
  const bare = release("scope-none", { key: SCOPE_KEY, acceptEarly: 600 });
  await withHarness([scoped, bare], async (h) => {
    const payload = { verdict: "ship" };
    const messages: string[] = [];
    const refused = async (
      address: SignalAddress,
      with_: unknown = payload,
    ) => {
      const error = await signalError(h, address, with_);
      messages.push(error.message);
      return error;
    };
    const at = (workflow: Workflow, scope?: string) => ({
      workflow: workflow.name,
      key: SCOPE_KEY,
      ...(scope !== undefined ? { scope } : {}),
    });
    for (const address of [at(scoped), at(bare, "zq")]) {
      assertEquals(
        signalRefusalKind(await refused(address)),
        "scope_mismatch",
      );
    }
    for (const scope of ["", "zq\n", `zq${"x".repeat(256)}`]) {
      assertEquals(
        (await refused(at(scoped, scope))).code,
        "validation_failed",
      );
    }
    assertEquals(await h.waits.listPendingAddresses(), []);

    await refused(at(scoped, "zq"), { verdict: "maybe" });
    await signal(h, at(scoped, "zq"), payload);
    assertEquals(
      signalRefusalKind(await refused(at(scoped, "zq"))),
      "already_pending",
    );
    await refused({ workflow: "absent", key: SCOPE_KEY, scope: "zq" });
    for (const message of messages) {
      assertEquals(message.includes("zq"), false, message);
    }
  });
});

Deno.test("wait scope: deleting a workflow removes the records of every value, and collecting one value's run leaves the others held", async () => {
  const workflow = scopedChange("scope-cleanup", { acceptEarly: 600 });
  const other = scopedChange("scope-kept", { acceptEarly: 600 });
  await withHarness([workflow, other], async (h) => {
    const one = await startFor(h, workflow, "CHG-1");
    await startFor(h, workflow, "CHG-2");
    await startFor(h, other, "CHG-1");
    await signal(h, {
      workflow: workflow.name,
      key: SCOPE_KEY,
      scope: "CHG-3",
    }, { verdict: "ship" });
    await cancelRun(h, one);
    await releaseKeyClaims(
      h.waits,
      (claim) => claim.runId === one.id,
      new Date(),
    );
    const error = await signalError(h, {
      workflow: workflow.name,
      key: SCOPE_KEY,
      scope: "CHG-2",
    }, { verdict: "maybe" });
    assertEquals(signalRefusalKind(error), "invalid_payload");

    for await (
      const event of workflowDelete(
        createLibSwampContext(),
        createWorkflowDeleteDeps(h.repoDir, undefined, undefined, undefined, {
          supported: true,
          store: h.waits,
        }),
        { workflowIdOrName: workflow.name },
      )
    ) {
      if (event.kind === "error") throw new Error(event.error.message);
    }
    assertEquals(
      (await h.waits.listKeyRecords()).map((r) => r.workflowId),
      [other.id],
    );
    assertEquals(await h.waits.listPendingAddresses(), []);
  });
});
