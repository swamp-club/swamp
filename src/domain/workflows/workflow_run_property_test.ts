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
  unsignalledOutcomeFor,
} from "./signal_wait_store_test_helpers.ts";
import type { WaitOutcome } from "./signal_wait_records.ts";
import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { Workflow } from "./workflow.ts";
import { StepStart } from "./step_start.ts";
import {
  CANCELLED_STEP_ERROR,
  JobRun,
  StepRun,
  stepRunKey,
  type StepRunRef,
  WorkflowRun,
} from "./workflow_run.ts";
import { SignalWait, WAIT_TIMEOUT_STEP_ERROR } from "./signal_wait.ts";

// Two jobs that share step names, since tracking is per record.
const JOBS = ["a", "b"];
const STEPS = ["x", "y", "z"];

Deno.test("StepRun: failure codes round-trip and reset with their error", () => {
  fc.assert(fc.property(fc.string(), fc.string(), (message, code) => {
    const step = StepRun.pending("call");
    step.fail(message, code);
    const restored = StepRun.fromData(step.toData());
    assertEquals(restored.error, message);
    assertEquals(restored.errorCode, code);
    restored.resetToPending();
    assertEquals(restored.errorCode, undefined);
    assertEquals(restored.toData().errorCode, undefined);
    step.fail("uncoded");
    assertEquals(step.errorCode, undefined);
  }));
});

const TRANSITIONS: ReadonlyArray<(step: StepRun) => void> = [
  (s) => s.start(),
  (s) => s.waitForApproval(),
  (s) => s.succeed(),
  (s) => s.fail("boom"),
  (s) => s.markUnknown(),
  (s) => s.skip({ kind: "dependency" }),
  (s) => s.resetToPending(),
];

function createFailedRun(): WorkflowRun {
  const run = WorkflowRun.create(
    Workflow.create({
      name: "marker-wf",
      jobs: JOBS.map((name) =>
        Job.create({
          name,
          steps: STEPS.map((step) =>
            Step.create({ name: step, task: StepTask.model("m", "run") })
          ),
        })
      ),
    }),
  );
  run.start();
  for (const job of run.jobs) {
    for (const step of job.steps) step.fail("boom");
    job.fail();
  }
  run.complete();
  return run;
}

const arbRef: fc.Arbitrary<StepRunRef> = fc.record({
  jobName: fc.constantFrom(...JOBS),
  stepName: fc.constantFrom(...STEPS),
});

const arbResume = fc.record({
  reset: fc.array(arbRef, { minLength: 1, maxLength: 6 }),
  tracked: fc.array(arbRef, { maxLength: 6 }),
});

const arbTransition = fc.record({
  ref: arbRef,
  transition: fc.nat({ max: TRANSITIONS.length - 1 }),
});

Deno.test("WorkflowRun: a reset marker only marks tracked reset records and never outlives pending", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          resume: arbResume,
          transitions: fc.array(arbTransition, { maxLength: 8 }),
        }),
        { minLength: 1, maxLength: 3 },
      ),
      (resumes) => {
        const run = createFailedRun();
        for (const { resume, transitions } of resumes) {
          const reset = new Set(resume.reset.map(stepRunKey));
          const tracked = resume.tracked.filter((r) =>
            reset.has(stepRunKey(r))
          );
          run.resetForResumeFrom(resume.reset, tracked);

          for (const job of run.jobs) {
            for (const step of job.steps) {
              const isTracked = tracked.some((r) =>
                r.jobName === job.jobName && r.stepName === step.stepName
              );
              assertEquals(step.resetByResume, isTracked);
            }
          }

          for (const { ref, transition } of transitions) {
            TRANSITIONS[transition](
              run.getJob(ref.jobName)!.getStep(ref.stepName)!,
            );
          }
          for (const job of run.jobs) {
            for (const step of job.steps) {
              if (step.resetByResume) assertEquals(step.status, "pending");
            }
          }

          for (const job of run.jobs) {
            const stranded = job.failStrandedResetSteps();
            for (const step of stranded) {
              assertEquals(step.failureKind, "workflow_changed");
              assertEquals(step.allowedFailure, false);
            }
            assert(job.steps.every((s) => !s.resetByResume));
          }
        }
      },
    ),
  );
});

Deno.test("WorkflowRun: a reset changes only the named records and their jobs, never a same-named record of another job", () => {
  fc.assert(
    fc.property(fc.array(arbRef, { minLength: 1, maxLength: 6 }), (refs) => {
      const run = createFailedRun();
      const before = run.toData();
      run.resetForResumeFrom(refs);
      const after = run.toData();
      const reset = new Set(refs.map(stepRunKey));
      for (const [j, jobBefore] of before.jobs.entries()) {
        const jobAfter = after.jobs[j];
        const named = (stepName: string) =>
          reset.has(stepRunKey({ jobName: jobBefore.jobName, stepName }));
        if (jobBefore.steps.some((s) => named(s.stepName))) {
          assertEquals(jobAfter.status, "pending");
        } else {
          assertEquals(jobAfter, jobBefore);
        }
        for (const [k, stepBefore] of jobBefore.steps.entries()) {
          if (named(stepBefore.stepName)) {
            assertEquals(jobAfter.steps[k].status, "pending");
          } else {
            assertEquals(jobAfter.steps[k], stepBefore);
          }
        }
      }
    }),
  );
});

Deno.test("WorkflowRun: resetting a stranded step clears its failure kind", () => {
  fc.assert(
    fc.property(arbRef, (ref) => {
      const run = createFailedRun();
      run.resetForResumeFrom([ref], [ref]);
      const job = run.getJob(ref.jobName)!;
      assertEquals(job.failStrandedResetSteps().length, 1);
      run.resetForResumeFrom([ref]);
      const step = job.getStep(ref.stepName)!;
      assertEquals(step.failureKind, undefined);
      assertEquals(step.status, "pending");
      assertEquals(step.resetByResume, false);
    }),
  );
});

Deno.test("JobRun: cancelling pending steps settles every named pending step and leaves the rest untouched", () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat({ max: TRANSITIONS.length - 1 }), {
        minLength: STEPS.length,
        maxLength: STEPS.length,
      }),
      fc.subarray(STEPS),
      (transitions, names) => {
        const job = JobRun.pending("a", STEPS);
        STEPS.forEach((name, i) =>
          TRANSITIONS[transitions[i]](job.getStep(name)!)
        );
        const before = new Map(
          job.steps.map((s) => [s.stepName, s.toData()] as const),
        );

        const cancelled = job.cancelPendingSteps(names);

        for (const step of job.steps) {
          const was = before.get(step.stepName)!;
          if (names.includes(step.stepName) && was.status === "pending") {
            assertEquals(step.status, "failed");
            assertEquals(step.error, CANCELLED_STEP_ERROR);
            assertEquals(step.settledByAbort, true);
            assert(cancelled.includes(step));
          } else {
            assertEquals(step.toData(), was);
            assert(!cancelled.includes(step));
          }
        }
      },
    ),
  );
});

Deno.test("JobRun: settling a never-started job is decided by its steps and leaves a started job alone", () => {
  const SETTLED: ReadonlyArray<(step: StepRun) => void> = [
    () => {},
    (s) => s.fail(CANCELLED_STEP_ERROR),
    (s) => s.skip({ kind: "dependency" }),
  ];
  fc.assert(
    fc.property(
      fc.array(fc.nat({ max: SETTLED.length - 1 }), {
        minLength: STEPS.length,
        maxLength: STEPS.length,
      }),
      fc.boolean(),
      (outcomes, started) => {
        const job = JobRun.pending("a", STEPS);
        STEPS.forEach((name, i) => SETTLED[outcomes[i]](job.getStep(name)!));
        if (started) job.start();
        const before = job.toData();
        const statuses = job.steps.map((s) => s.status);

        job.settleNotStarted();

        if (started) {
          assertEquals(job.toData(), before);
        } else if (statuses.includes("pending")) {
          assertEquals(job.status, "pending");
        } else if (statuses.includes("failed")) {
          assertEquals(job.status, "failed");
        } else {
          assertEquals(job.status, "skipped");
        }
        assertEquals(job.steps.map((s) => s.status), statuses);
      },
    ),
  );
});

Deno.test("WorkflowRun: reopening aborted work resets exactly the settled records and reopens the finished jobs holding aborted work", () => {
  // Each step either took a transition, or was settled by the abort.
  const OUTCOMES: ReadonlyArray<(step: StepRun) => void> = [
    ...TRANSITIONS,
    (s) => s.cancelUnstarted(),
    (s) => s.skipUnstarted({ kind: "dependency" }),
  ];
  const JOB_STATUSES: ReadonlyArray<(job: JobRun) => void> = [
    () => {},
    (j) => j.start(),
    (j) => j.succeed(),
    (j) => j.fail(),
    (j) => j.skip(),
    (j) => j.markUnknown(),
  ];
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          status: fc.nat({ max: JOB_STATUSES.length - 1 }),
          steps: fc.array(fc.nat({ max: OUTCOMES.length - 1 }), {
            minLength: STEPS.length,
            maxLength: STEPS.length,
          }),
        }),
        { minLength: JOBS.length, maxLength: JOBS.length },
      ),
      (jobs) => {
        const run = createFailedRun();
        run.jobs.forEach((job, i) => {
          STEPS.forEach((name, j) => {
            const step = job.getStep(name)!;
            step.resetToPending();
            OUTCOMES[jobs[i].steps[j]](step);
          });
          job.resetToPending();
          JOB_STATUSES[jobs[i].status](job);
        });
        const before = run.jobs.map((job) => job.toData());

        run.reopenAbortedWork();

        run.jobs.forEach((job, i) => {
          const was = before[i];
          const settled = was.steps.some((s) => s.settledByAbort === true);
          // An undecided step the abort left in a job it ended unknown.
          const undecided = was.status === "unknown" &&
            was.steps.some((s) => s.status === "pending");
          job.steps.forEach((step, j) => {
            if (was.steps[j].settledByAbort) {
              assertEquals(step.status, "pending");
              assertEquals(step.settledByAbort, false);
            } else {
              assertEquals(step.toData(), was.steps[j]);
            }
          });
          const finished = ["succeeded", "failed", "skipped", "unknown"]
            .includes(was.status);
          assertEquals(
            job.status,
            (settled || undecided) && finished ? "pending" : was.status,
          );
        });
      },
    ),
  );
});

const arbUuid = fc.uuid();
const arbValidNestedRef = fc.record({
  workflowId: arbUuid,
  workflowName: fc.constantFrom("child", "@acme/child", "deploy-child"),
  runId: arbUuid,
});
const arbRawLink = fc.oneof(
  arbValidNestedRef,
  fc.record({ runId: fc.string(), workflowId: fc.string() }),
  fc.string(),
  fc.integer(),
  fc.constant(null),
  fc.array(fc.string(), { maxLength: 3 }),
);

function nestedStepRun(raw: unknown, status: "waiting_approval" | "failed") {
  return JobRun.fromData({
    jobName: "main",
    status: "running",
    steps: [{ stepName: "call-child", status, nestedRun: raw }],
  }).getStep("call-child")!;
}

Deno.test("StepRun nestedRun: any persisted link survives repeated round-trips unchanged (property)", () => {
  fc.assert(
    fc.property(arbRawLink, (raw) => {
      const once = nestedStepRun(raw, "waiting_approval").toData();
      const twice = nestedStepRun(once.nestedRun, "waiting_approval")
        .toData();
      assertEquals(once.nestedRun, raw);
      assertEquals(twice.nestedRun, raw);
    }),
  );
});

Deno.test("StepRun nestedRun: a malformed link reads broken and still waits on a nested run, never as a gate (property)", () => {
  fc.assert(
    fc.property(arbRawLink, (raw) => {
      const step = nestedStepRun(raw, "waiting_approval");
      assertEquals(step.isNestedWait, true);
      assert(
        step.nestedRun?.kind === "valid" || step.nestedRun?.kind === "broken",
      );
      const run = WorkflowRun.fromData({
        id: "33333333-3333-4333-8333-333333333333",
        workflowId: "44444444-4444-4444-8444-444444444444",
        workflowName: "parent",
        status: "suspended",
        jobs: [{
          jobName: "main",
          status: "running",
          steps: [{
            stepName: "call-child",
            status: "waiting_approval",
            nestedRun: raw,
          }],
        }],
      });
      assertEquals(run.findWaitingApprovalStep(), undefined);
      assertEquals(run.findNestedWaits().length, 1);
    }),
  );
});

const NESTED_TRANSITIONS: ReadonlyArray<
  (run: WorkflowRun, step: StepRun) => void
> = [
  (_, s) =>
    s.waitForNestedRun({
      workflowId: "11111111-1111-4111-8111-111111111111",
      workflowName: "child",
      runId: "22222222-2222-4222-8222-222222222222",
    }),
  (_, s) => s.waitForApproval(),
  (_, s) => s.succeed(),
  (_, s) => s.fail("boom"),
  (_, s) => s.resetToPending(),
  (run) => run.suspend(),
  (run) => run.endAsCancelled("stop"),
  (run) => run.complete(),
];

Deno.test("WorkflowRun nested waits: a finished run never keeps a step waiting on a nested run, and resetToPending always drops the link (property)", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          op: fc.nat({ max: NESTED_TRANSITIONS.length - 1 }),
          step: fc.constantFrom(...STEPS),
        }),
        { maxLength: 20 },
      ),
      (ops) => {
        const run = WorkflowRun.create(
          Workflow.create({
            name: "nested-wf",
            jobs: [
              Job.create({
                name: "main",
                steps: STEPS.map((step) =>
                  Step.create({ name: step, task: StepTask.workflow("child") })
                ),
              }),
            ],
          }),
        );
        run.start();
        for (const { op, step } of ops) {
          const stepRun = run.getJob("main")!.getStep(step)!;
          const ended = run.status === "succeeded" ||
            run.status === "failed" || run.status === "cancelled";
          NESTED_TRANSITIONS[op](run, stepRun);
          if (NESTED_TRANSITIONS[op] === NESTED_TRANSITIONS[4]) {
            assertEquals(stepRun.nestedRun, undefined);
          }
          if (op >= 6 && !ended && run.status !== "suspended") {
            assertEquals(run.findNestedWaits(), []);
          }
          const gate = run.findWaitingApprovalStep();
          if (gate) {
            assert(!run.getJob("main")!.getStep(gate.stepName)!.isNestedWait);
          }
          if (run.findNestedWaits().length > 0) {
            assertEquals(run.isAwaitingResume(), false);
          }
          const restored = WorkflowRun.fromData(run.toData());
          assertEquals(restored.toData(), run.toData());
        }
      },
    ),
  );
});

const WAIT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};
const WAIT_OPENED = new Date("2026-01-01T00:00:00.000Z");

function accepted(step: StepRun, payload: Record<string, unknown>) {
  const wait = step.signalWait;
  return wait ? acceptedOutcomeFor(wait, payload) : undefined;
}

function unsignalled(step: StepRun, kind: "timed_out" | "cancelled") {
  const wait = step.signalWait;
  return wait ? unsignalledOutcomeFor(wait, kind) : undefined;
}

function apply(step: StepRun, outcome: WaitOutcome | undefined): boolean {
  return outcome !== undefined && step.applyWaitOutcome(outcome);
}

const WAIT_TRANSITIONS: ReadonlyArray<(step: StepRun) => void> = [
  ...TRANSITIONS,
  (s) => s.waitForSignal(SignalWait.open(WAIT_SCHEMA, 60, WAIT_OPENED)),
  (s) => apply(s, accepted(s, { verdict: "ship" })),
  (s) => apply(s, accepted(s, { verdict: "nope" })),
  (s) => apply(s, unsignalled(s, "timed_out")),
  (s) => apply(s, unsignalled(s, "cancelled")),
  (s) => s.cancelOpenWait(),
  (s) => s.cancelUndecidedApproval(),
  (s) => s.failUnreadableWait(),
  (s) => s.failUnusableOutcome(),
];

const WAITING = ["waiting_signal", "waiting"];

Deno.test("StepRun signal wait: only a waiting step takes an outcome, only one its wait accepts, and a refusal changes nothing (property)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat(WAIT_TRANSITIONS.length - 1), { maxLength: 12 }),
      fc.constantFrom<Record<string, unknown>>(
        { verdict: "ship" },
        { verdict: "nope" },
        { verdict: "ship", extra: 1 },
      ),
      fc.boolean(),
      fc.boolean(),
      (ops, payload, wrongOutcome, wrongReceipt) => {
        const run = createFailedRun();
        const step = run.jobs[0].steps[0];
        step.resetToPending();
        for (const op of ops) WAIT_TRANSITIONS[op](step);

        const before = step.toData();
        const wait = step.signalWait;
        const waiting = WAITING.includes(step.status) && wait !== undefined;
        const outcome = acceptedOutcomeFor(
          wait ?? SignalWait.open(WAIT_SCHEMA, 60, WAIT_OPENED),
          payload,
        );
        if (wrongOutcome) outcome.waitId = crypto.randomUUID();
        if (wrongReceipt) outcome.receipt.waitId = crypto.randomUUID();
        const canApply = step.canApplyWaitOutcome(outcome);
        assertEquals(step.toData(), before);
        const applied = step.applyWaitOutcome(outcome);
        assertEquals(applied, canApply);

        const valid = payload.verdict === "ship" &&
          Object.keys(payload).length === 1;
        assertEquals(
          applied,
          waiting && valid && !wrongOutcome && !wrongReceipt,
        );
        if (applied) {
          assertEquals(step.status, "succeeded");
          assertEquals(step.signalWait?.receipt, outcome.receipt);
          assertEquals(step.output, {
            type: "wait_for_signal",
            payload,
            signal: outcome.receipt,
          });
        } else {
          assertEquals(step.toData(), before);
        }
      },
    ),
  );
});

Deno.test("StepRun signal wait: a settled wait never reopens, and resetToPending always drops the wait (property)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat(WAIT_TRANSITIONS.length - 1), { maxLength: 16 }),
      (ops) => {
        const run = createFailedRun();
        const step = run.jobs[0].steps[0];
        step.resetToPending();
        let settledId: string | undefined;
        for (const op of ops) {
          WAIT_TRANSITIONS[op](step);
          const wait = step.signalWait;
          if (settledId !== undefined && wait?.id === settledId) {
            assert(wait.isSettled);
            assert(!apply(step, accepted(step, { verdict: "fix" })));
            assert(!apply(step, unsignalled(step, "timed_out")));
          }
          if (wait?.isSettled) settledId = wait.id;
        }

        assertEquals(
          WorkflowRun.fromData(run.toData()).toData().jobs,
          run.toData().jobs,
        );

        step.resetToPending();
        assertEquals(step.signalWait, undefined);
        assertEquals(step.toData().wait, undefined);
        assertEquals(step.status, "pending");
      },
    ),
  );
});

Deno.test("StepRun signal wait: timing out and cancelling only ever act on a waiting step (property)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat(WAIT_TRANSITIONS.length - 1), { maxLength: 12 }),
      fc.constantFrom<"cancel" | "cancelled" | "timed_out">(
        "cancel",
        "cancelled",
        "timed_out",
      ),
      (ops, how) => {
        const run = createFailedRun();
        const step = run.jobs[0].steps[0];
        step.resetToPending();
        for (const op of ops) WAIT_TRANSITIONS[op](step);

        const before = step.toData();
        const wasWaiting = WAITING.includes(step.status);
        if (how === "cancel") {
          step.cancelOpenWait();
          if (wasWaiting) {
            assertEquals(step.status, "failed");
            assertEquals(step.error, CANCELLED_STEP_ERROR);
          } else {
            assertEquals(step.toData(), before);
          }
          return;
        }
        const settles = wasWaiting && step.signalWait !== undefined;
        assertEquals(apply(step, unsignalled(step, how)), settles);
        if (settles) {
          assertEquals(step.status, "failed");
          assertEquals(
            step.error,
            how === "timed_out"
              ? WAIT_TIMEOUT_STEP_ERROR
              : CANCELLED_STEP_ERROR,
          );
        } else {
          assertEquals(step.toData(), before);
        }
      },
    ),
  );
});

Deno.test("StepRun gate timeout: it is the timeout of the latest wait, survives a round-trip, and resetToPending always drops it (property)", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.oneof(
          fc.record({
            op: fc.constant("wait" as const),
            timeout: fc.option(fc.integer({ min: 1, max: 86400 }), {
              nil: undefined,
            }),
          }),
          fc.record({
            op: fc.constantFrom("start" as const, "reset" as const),
          }),
        ),
        { maxLength: 20 },
      ),
      (ops) => {
        let step = StepRun.pending("gate");
        let expected: number | undefined;
        for (const o of ops) {
          if (o.op === "wait") {
            step.waitForApproval("Approve?", o.timeout);
            expected = o.timeout;
          } else if (o.op === "start") {
            step.start();
          } else {
            step.resetToPending();
            expected = undefined;
          }
          assertEquals(step.approvalTimeout, expected);
          step = StepRun.fromData(step.toData());
          assertEquals(step.approvalTimeout, expected);
        }
      },
    ),
  );
});

Deno.test("WorkflowRun: the initiator and decider usernames survive repeated round-trips, and an absent one writes no key (property)", () => {
  const optionalName = fc.option(fc.string({ minLength: 1 }), {
    nil: undefined,
  });
  fc.assert(
    fc.property(
      optionalName,
      optionalName,
      fc.boolean(),
      (initiatedByUsername, decidedByUsername, approved) => {
        const run = WorkflowRun.fromData({
          id: "33333333-4444-4555-8666-777777777778",
          workflowId: "22222222-3333-4444-8555-666666666667",
          workflowName: "gated",
          status: "running",
          tags: {},
          initiatedBy: "user:0f3a-sub",
          ...(initiatedByUsername === undefined ? {} : { initiatedByUsername }),
          jobs: [{
            jobName: "main",
            status: "running",
            steps: [{
              stepName: "gate",
              status: approved ? "succeeded" : "failed",
              approvalDecision: {
                approved,
                decidedBy: "user:0f3a-sub",
                ...(decidedByUsername === undefined
                  ? {}
                  : { decidedByUsername }),
                decidedAt: "2026-11-13T00:00:00.000Z",
              },
            }],
          }],
        });
        const once = run.toData();
        const twice = WorkflowRun.fromData(once).toData();
        for (const data of [once, twice]) {
          assertEquals(data.initiatedByUsername, initiatedByUsername);
          assertEquals(
            "initiatedByUsername" in data,
            initiatedByUsername !== undefined,
          );
          const decision = data.jobs[0].steps[0].approvalDecision!;
          assertEquals(decision.decidedByUsername, decidedByUsername);
          assertEquals(
            "decidedByUsername" in decision,
            decidedByUsername !== undefined,
          );
          assertEquals(data.initiatedBy, "user:0f3a-sub");
          assertEquals(decision.decidedBy, "user:0f3a-sub");
        }
      },
    ),
  );
});

const LANE_STEPS = ["apply", "verify"];
const LANE_WORKERS = ["w-a", "w-b", "w-c"];
const LANE_NAMES = LANE_WORKERS.flatMap((worker) =>
  LANE_STEPS.map((step) => `${step}[${worker}]`)
);

function laneRun(): WorkflowRun {
  const run = WorkflowRun.fromData({
    id: "33333333-4444-4555-8666-777777777777",
    workflowId: "22222222-3333-4444-8555-666666666666",
    workflowName: "fleet",
    status: "running",
    startedAt: "2026-11-07T00:00:00.000Z",
    tags: {},
    jobs: [{
      jobName: "patch",
      status: "running",
      startedAt: "2026-11-07T00:00:00.000Z",
      steps: LANE_STEPS.map((stepName) => ({ stepName, status: "pending" })),
    }],
  });
  const job = run.getJob("patch")!;
  job.recordFanOutPlan({
    kind: "planned",
    members: LANE_WORKERS.map((worker) => ({
      worker,
      instanceUuid: `u-${worker}`,
      disposition: "dispatch" as const,
    })),
    plannedLanes: LANE_WORKERS.length,
    maxFailures: null,
  }, [LANE_WORKERS]);
  job.expandLanes(LANE_NAMES);
  return run;
}

type LaneOp =
  | { kind: "start"; lane: number }
  | { kind: "finish"; lane: number; ok: boolean }
  | { kind: "save" };

const laneOp: fc.Arbitrary<LaneOp> = fc.oneof(
  fc.record({
    kind: fc.constant("start" as const),
    lane: fc.nat(LANE_NAMES.length - 1),
  }),
  fc.record({
    kind: fc.constant("finish" as const),
    lane: fc.nat(LANE_NAMES.length - 1),
    ok: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("save" as const) }),
);

Deno.test("WorkflowRun (property): lane step starts in the journal land on their own lane step after a crash, and no authored step reappears", () => {
  fc.assert(
    fc.property(fc.array(laneOp, { maxLength: 30 }), (ops) => {
      const live = laneRun();
      let committed = live.toData();
      const starts: StepStart[] = [];
      let clock = Date.parse("2026-11-07T00:00:01.000Z");
      for (const op of ops) {
        if (op.kind === "save") {
          committed = live.toData();
          continue;
        }
        const step = live.getJob("patch")!.getStep(LANE_NAMES[op.lane])!;
        if (op.kind === "start" && step.status === "pending") {
          clock += 1000;
          step.start(new Date(clock));
          starts.push(StepStart.create({
            workflowId: live.workflowId,
            runId: live.id,
            jobName: "patch",
            stepName: step.stepName,
            startedAt: clock,
          }));
        } else if (op.kind === "finish" && step.status === "running") {
          if (op.ok) step.succeed();
          else step.fail("broke");
        }
      }

      const recovered = WorkflowRun.fromData(
        JSON.parse(JSON.stringify(committed)),
      );
      const before = new Map(
        recovered.getJob("patch")!.steps.map((s) => [s.stepName, s.status]),
      );
      recovered.interruptOrphaned("crash", starts);
      const after = recovered.getJob("patch")!.steps;

      assertEquals(after.map((s) => s.stepName), LANE_NAMES);
      const journalled = new Set(starts.map((start) => start.stepName));
      for (const step of after) {
        const was = before.get(step.stepName)!;
        if (was === "succeeded" || was === "failed") {
          assertEquals(step.status, was, step.stepName);
        } else if (journalled.has(step.stepName) || was === "running") {
          assertEquals(step.status, "unknown", step.stepName);
        }
      }
    }),
    { numRuns: 1000 },
  );
});

function runningRun(): WorkflowRun {
  const run = WorkflowRun.create(
    Workflow.create({
      name: "park-wf",
      jobs: JOBS.map((name) =>
        Job.create({
          name,
          steps: STEPS.map((step) =>
            Step.create({ name: step, task: StepTask.model("m", "run") })
          ),
        })
      ),
    }),
  );
  run.start(4242, "serve-a");
  for (const job of run.jobs) job.start();
  return run;
}

Deno.test("WorkflowRun.park: a park leaves nothing unknown and keeps every outcome, or refuses a run with a step in flight", () => {
  fc.assert(
    fc.property(fc.array(arbTransition, { maxLength: 20 }), (moves) => {
      const run = runningRun();
      for (const { ref, transition } of moves) {
        const step = run.getJob(ref.jobName)!.getStep(ref.stepName)!;
        try {
          TRANSITIONS[transition](step);
        } catch (error) {
          assert(error instanceof Error);
        }
      }
      const before = run.jobs.flatMap((job) =>
        job.steps.map((step) => step.status)
      );
      const inFlight = before.includes("running");
      const unknownBefore = before.includes("unknown");
      try {
        run.park({ instanceId: "serve-a", pid: 4242 }, new Date());
      } catch {
        assert(inFlight, "a park was refused with no step in flight");
        assertEquals(run.status, "running");
        return;
      }
      assert(!inFlight, "a run with a step in flight was parked");
      assertEquals(
        run.jobs.flatMap((job) => job.steps.map((step) => step.status)),
        before,
      );
      assertEquals(run.status, "interrupted");
      assertEquals(run.isParked, !unknownBefore);
      assert(run.continuableSince !== undefined);
    }),
  );
});

Deno.test("JobRun: step lookups agree with the step list and with a freshly loaded copy after every reshape", () => {
  const TEMPLATES = ["t", "u"];
  const ITERATIONS = ["t-0", "t-1", "t-2", "u-0", "u-1", "u-2"];
  const LANES = ["t[host-a]", "u[host-a]"];
  const NAMES = [...TEMPLATES, "v", ...ITERATIONS, ...LANES, "absent"];
  const arbName = fc.constantFrom(...NAMES);
  const arbOp = fc.oneof(
    fc.record({ kind: fc.constant("lookup" as const), name: arbName }),
    fc.record({ kind: fc.constant("add" as const), name: arbName }),
    fc.record({
      kind: fc.constant("expand" as const),
      template: fc.constantFrom(...TEMPLATES),
      count: fc.nat({ max: 3 }),
    }),
    fc.record({
      kind: fc.constant("transition" as const),
      name: arbName,
      transition: fc.nat({ max: TRANSITIONS.length - 1 }),
    }),
  );

  const start = (kind: "pending" | "duplicates" | "lanes"): JobRun => {
    if (kind === "pending") return JobRun.pending("j", ["t", "u", "v"]);
    if (kind === "lanes") {
      const job = JobRun.pending("j", ["t", "u"]);
      job.recordFanOutPlan({
        kind: "planned",
        members: [{
          worker: "host-a",
          instanceUuid: "uuid-a",
          disposition: "dispatch",
        }],
        plannedLanes: 1,
        maxFailures: 0,
      }, [["host-a"]]);
      job.expandLanes(LANES);
      return job;
    }
    const second = StepRun.pending("t");
    second.skip({ kind: "dependency" });
    return JobRun.fromData(
      new JobRun("j", "pending", undefined, undefined, [
        StepRun.pending("t"),
        StepRun.pending("v"),
        second,
      ]).toData(),
    );
  };

  fc.assert(
    fc.property(
      fc.constantFrom(
        "pending" as const,
        "duplicates" as const,
        "lanes" as const,
      ),
      fc.array(arbOp, { maxLength: 25 }),
      (startKind, ops) => {
        const job = start(startKind);
        const expansions = new Map<string, readonly string[]>();
        for (const op of ops) {
          if (op.kind === "lookup") {
            job.getStep(op.name);
          } else if (op.kind === "add") {
            job.addExpandedStep(op.name);
          } else if (op.kind === "expand") {
            const names = ITERATIONS.filter((name) =>
              name.startsWith(`${op.template}-`)
            ).slice(0, op.count);
            if (names.length === 0) {
              job.skipEmptyExpansion(op.template);
            } else {
              job.replaceExpandedSteps(op.template, names);
              job.registerForEachExpansion(op.template, names);
              expansions.set(op.template, names);
            }
          } else {
            const step = job.getStep(op.name);
            if (step !== undefined) {
              try {
                TRANSITIONS[op.transition](step);
              } catch (error) {
                assert(error instanceof Error);
              }
            }
          }

          const cold = JobRun.fromData(job.toData());
          for (const [template, names] of expansions) {
            cold.registerForEachExpansion(template, names);
          }
          for (const name of NAMES) {
            assert(
              job.getStep(name) ===
                job.steps.find((step) => step.stepName === name),
              `getStep(${name}) disagrees with the step list`,
            );
            assertEquals(job.getStatus(name), cold.getStatus(name));
          }
        }
      },
    ),
  );
});
