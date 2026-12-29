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

import { SENSITIVE_FORMAT_VERSION } from "../secrets/persisted_sensitive_form.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  CANCELLED_STEP_ERROR,
  isGuardedRunRecord,
  JobRun,
  SERVER_RESTART_REASON,
  StepRun,
  type StepRunData,
  StepSkipReasonSchema,
  STRANDED_STEP_ERROR,
  WorkflowRun,
} from "./workflow_run.ts";
import { Workflow } from "./workflow.ts";
import { StepStart } from "./step_start.ts";
import { RunSensitiveValues, vaultReferenceText } from "../secrets/mod.ts";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { ProvenanceMap } from "../expressions/provenance_map.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { TriggerCondition } from "./trigger_condition.ts";
import {
  SignalWait,
  WAIT_TIMEOUT_STEP_ERROR,
  WAIT_UNREADABLE_STEP_ERROR,
} from "./signal_wait.ts";
import type { WaitOutcome } from "./signal_wait_records.ts";

function createTestWorkflow(): Workflow {
  return Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "step2",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
      Job.create({
        name: "job2",
        steps: [
          Step.create({
            name: "step3",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("StepRun.pending creates pending step run", () => {
  const stepRun = StepRun.pending("step1");
  assertEquals(stepRun.stepName, "step1");
  assertEquals(stepRun.status, "pending");
  assertEquals(stepRun.startedAt, undefined);
  assertEquals(stepRun.completedAt, undefined);
  assertEquals(stepRun.error, undefined);
  assertEquals(stepRun.output, undefined);
});

Deno.test("StepRun.start marks step as running", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  assertEquals(stepRun.status, "running");
  assertEquals(stepRun.startedAt instanceof Date, true);
});

Deno.test("StepRun.succeed marks step as succeeded", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.succeed({ result: "success" });
  assertEquals(stepRun.status, "succeeded");
  assertEquals(stepRun.completedAt instanceof Date, true);
  assertEquals(stepRun.output, { result: "success" });
});

Deno.test("StepRun.fail marks step as failed", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.fail("Something went wrong");
  assertEquals(stepRun.status, "failed");
  assertEquals(stepRun.completedAt instanceof Date, true);
  assertEquals(stepRun.error, "Something went wrong");
});

Deno.test("StepRun.skip marks step as skipped", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip();
  assertEquals(stepRun.status, "skipped");
  assertEquals(stepRun.completedAt instanceof Date, true);
});

Deno.test("StepRun.skip records a guard reason with its expression", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip({ kind: "guarded", expression: "!inputs.runBuild" });

  assertEquals(stepRun.status, "skipped");
  const reason = stepRun.skipReason;
  assertEquals(reason?.kind, "guarded");
  // Narrowed, not asserted: the schema is a discriminated union, so reaching
  // for `expression` without establishing the kind is a compile error.
  assertEquals(
    reason?.kind === "guarded" ? reason.expression : undefined,
    "!inputs.runBuild",
  );
});

Deno.test("StepRun.skip leaves skipReason unset when no reason is given", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip();

  assertEquals(stepRun.status, "skipped");
  assertEquals(stepRun.skipReason, undefined);
});

Deno.test("StepRun round-trips skipReason through toData/fromData", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip({ kind: "guarded", expression: "changed.size() == 0" });

  const restored = StepRun.fromData(stepRun.toData());

  assertEquals(restored.skipReason, {
    kind: "guarded",
    expression: "changed.size() == 0",
  });
});

Deno.test("StepRun round-trips a guard result through toData/fromData", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip({ kind: "guarded", expression: "a < 0.5", result: true });

  const restored = StepRun.fromData(stepRun.toData());

  assertEquals(restored.skipReason, {
    kind: "guarded",
    expression: "a < 0.5",
    result: true,
  });
});

Deno.test("StepRun.fromData strips an unknown skipReason key rather than refusing the record", () => {
  // a newer binary may record a field this one does not know; the run must
  // still load
  const data = StepRun.pending("step1").toData();
  const restored = StepRun.fromData({
    ...data,
    status: "skipped",
    skipReason: {
      kind: "guarded",
      expression: "x",
      future: 1,
    } as unknown as StepRunData["skipReason"],
  });

  assertEquals(restored.skipReason, { kind: "guarded", expression: "x" });
});

Deno.test("StepRun.toData omits skipReason when none was recorded", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.succeed();

  assertEquals("skipReason" in stepRun.toData(), false);
});

Deno.test("StepRun.resetToPending clears a recorded skipReason", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.skip({ kind: "dependency" });
  stepRun.resetToPending();

  assertEquals(stepRun.status, "pending");
  assertEquals(stepRun.skipReason, undefined);
});

Deno.test("StepRun.toData returns correct structure", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.succeed({ value: 42 });

  const data = stepRun.toData();
  assertEquals(data.stepName, "step1");
  assertEquals(data.status, "succeeded");
  assertEquals(typeof data.startedAt, "string");
  assertEquals(typeof data.completedAt, "string");
  assertEquals(data.output, { value: 42 });
});

Deno.test("StepRun.fromData reconstructs step run correctly", () => {
  const data = {
    stepName: "test",
    status: "succeeded" as const,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    output: { value: 42 },
  };

  const stepRun = StepRun.fromData(data);
  assertEquals(stepRun.stepName, "test");
  assertEquals(stepRun.status, "succeeded");
  assertEquals(stepRun.output, { value: 42 });
});

Deno.test("StepRun.allowedFailure defaults to false", () => {
  const stepRun = StepRun.pending("step1");
  assertEquals(stepRun.allowedFailure, false);
});

Deno.test("StepRun.markAllowedFailure sets the flag", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.fail("expected error");
  stepRun.markAllowedFailure();
  assertEquals(stepRun.allowedFailure, true);
});

Deno.test("StepRun.toData includes allowedFailure when true", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.fail("expected error");
  stepRun.markAllowedFailure();

  const data = stepRun.toData();
  assertEquals(data.allowedFailure, true);
});

Deno.test("StepRun.toData omits allowedFailure when false", () => {
  const stepRun = StepRun.pending("step1");
  stepRun.start();
  stepRun.succeed();

  const data = stepRun.toData();
  assertEquals(data.allowedFailure, undefined);
});

Deno.test("StepRun.fromData reconstructs allowedFailure", () => {
  const data = {
    stepName: "test",
    status: "failed" as const,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    error: "expected error",
    allowedFailure: true,
  };

  const stepRun = StepRun.fromData(data);
  assertEquals(stepRun.allowedFailure, true);
});

Deno.test("StepRun.fromData defaults allowedFailure to false when missing", () => {
  const data = {
    stepName: "test",
    status: "succeeded" as const,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
  };

  const stepRun = StepRun.fromData(data);
  assertEquals(stepRun.allowedFailure, false);
});

Deno.test("JobRun.pending creates pending job run with steps", () => {
  const jobRun = JobRun.pending("job1", ["step1", "step2"]);
  assertEquals(jobRun.jobName, "job1");
  assertEquals(jobRun.status, "pending");
  assertEquals(jobRun.steps.length, 2);
  assertEquals(jobRun.steps[0].stepName, "step1");
  assertEquals(jobRun.steps[1].stepName, "step2");
});

Deno.test("JobRun.getStatus returns step status for TriggerEvaluationContext", () => {
  const jobRun = JobRun.pending("job1", ["step1", "step2"]);
  jobRun.getStep("step1")?.start();
  jobRun.getStep("step1")?.succeed();

  assertEquals(jobRun.getStatus("step1"), "succeeded");
  assertEquals(jobRun.getStatus("step2"), "pending");
  assertEquals(jobRun.getStatus("nonexistent"), undefined);
});

Deno.test("JobRun.getStep finds step by name", () => {
  const jobRun = JobRun.pending("job1", ["step1", "step2"]);
  assertEquals(jobRun.getStep("step1")?.stepName, "step1");
  assertEquals(jobRun.getStep("nonexistent"), undefined);
});

Deno.test("JobRun.getStep: a record holding a name twice finds the first, and addExpandedStep adds no third", () => {
  const second = StepRun.pending("deploy");
  second.skip({ kind: "dependency" });
  const data = new JobRun("main", "pending", undefined, undefined, [
    StepRun.pending("deploy"),
    StepRun.pending("verify"),
    second,
  ]).toData();
  const jobRun = JobRun.fromData(data);

  assertEquals(jobRun.getStep("deploy")!.status, "pending");
  assert(jobRun.getStep("deploy") === jobRun.steps[0]);
  assertEquals(jobRun.getStatus("deploy"), "pending");

  jobRun.addExpandedStep("deploy");

  assertEquals(jobRun.steps.map((s) => s.stepName), [
    "deploy",
    "verify",
    "deploy",
  ]);
});

Deno.test("JobRun.getStep: finds iterations and not the template once replaceExpandedSteps runs after a lookup", () => {
  const jobRun = JobRun.pending("main", ["before", "deploy", "after"]);
  assert(jobRun.getStep("deploy") !== undefined);

  jobRun.replaceExpandedSteps("deploy", ["deploy-a", "deploy-b"]);

  assertEquals(jobRun.getStep("deploy"), undefined);
  assert(jobRun.getStep("deploy-a") === jobRun.steps[1]);
  assert(jobRun.getStep("deploy-b") === jobRun.steps[2]);
  assert(jobRun.getStep("after") === jobRun.steps[3]);
});

Deno.test("JobRun.getStep: finds lane records and not authored records once expandLanes runs after a lookup", () => {
  const jobRun = JobRun.pending("patch", ["apply", "verify"]);
  jobRun.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  assert(jobRun.getStep("apply") !== undefined);

  jobRun.expandLanes(["apply[host-a]", "apply[host-b]"]);

  assertEquals(jobRun.getStep("apply"), undefined);
  assertEquals(jobRun.getStep("verify"), undefined);
  assert(jobRun.getStep("apply[host-a]") === jobRun.steps[0]);
  assert(jobRun.getStep("apply[host-b]") === jobRun.steps[1]);
});

Deno.test("JobRun.getStep: finds the template skipEmptyExpansion inserts after a lookup", () => {
  const jobRun = JobRun.pending("main", ["fetch"]);
  assertEquals(jobRun.getStep("fan"), undefined);

  assertEquals(jobRun.skipEmptyExpansion("fan"), true);

  assert(jobRun.getStep("fan") === jobRun.steps[1]);
  assertEquals(jobRun.getStatus("fan"), "skipped");
});

Deno.test("JobRun.start marks job as running", () => {
  const jobRun = JobRun.pending("job1", ["step1"]);
  jobRun.start();
  assertEquals(jobRun.status, "running");
});

Deno.test("JobRun.succeed marks job as succeeded", () => {
  const jobRun = JobRun.pending("job1", ["step1"]);
  jobRun.start();
  jobRun.succeed();
  assertEquals(jobRun.status, "succeeded");
});

Deno.test("JobRun.fail marks job as failed", () => {
  const jobRun = JobRun.pending("job1", ["step1"]);
  jobRun.start();
  jobRun.fail();
  assertEquals(jobRun.status, "failed");
});

Deno.test("JobRun.skip marks job and pending steps as skipped", () => {
  const jobRun = JobRun.pending("job1", ["step1", "step2"]);
  jobRun.getStep("step1")?.start();
  jobRun.getStep("step1")?.succeed();
  jobRun.skip();

  assertEquals(jobRun.status, "skipped");
  assertEquals(jobRun.getStep("step1")?.status, "succeeded");
  assertEquals(jobRun.getStep("step2")?.status, "skipped");
});

Deno.test("JobRun.skip attributes cascaded step skips to the job", () => {
  const jobRun = JobRun.pending("job1", ["step1"]);
  jobRun.skip();

  assertEquals(jobRun.getStep("step1")?.skipReason, { kind: "job_skipped" });
});

Deno.test("JobRun.toData returns correct structure", () => {
  const jobRun = JobRun.pending("job1", ["step1"]);
  jobRun.start();

  const data = jobRun.toData();
  assertEquals(data.jobName, "job1");
  assertEquals(data.status, "running");
  assertEquals(data.steps.length, 1);
});

Deno.test("JobRun.fromData reconstructs job run correctly", () => {
  const data = {
    jobName: "test-job",
    status: "running" as const,
    startedAt: new Date().toISOString(),
    steps: [
      { stepName: "step1", status: "succeeded" as const },
    ],
  };

  const jobRun = JobRun.fromData(data);
  assertEquals(jobRun.jobName, "test-job");
  assertEquals(jobRun.status, "running");
  assertEquals(jobRun.steps.length, 1);
});

Deno.test("WorkflowRun.create initializes from workflow", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  assertEquals(typeof run.id, "string");
  assertEquals(run.workflowId, workflow.id);
  assertEquals(run.workflowName, workflow.name);
  assertEquals(run.status, "pending");
  assertEquals(run.jobs.length, 2);
  assertEquals(run.getJob("job1")?.steps.length, 2);
  assertEquals(run.getJob("job2")?.steps.length, 1);
});

Deno.test("WorkflowRun.getStatus returns job status for TriggerEvaluationContext", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();

  assertEquals(run.getStatus("job1"), "succeeded");
  assertEquals(run.getStatus("job2"), "pending");
  assertEquals(run.getStatus("nonexistent"), undefined);
});

Deno.test("WorkflowRun.getJob finds job by name", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  assertEquals(run.getJob("job1")?.jobName, "job1");
  assertEquals(run.getJob("nonexistent"), undefined);
});

Deno.test("WorkflowRun.start marks run as running", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  assertEquals(run.status, "running");
  assertEquals(run.startedAt instanceof Date, true);
});

Deno.test("WorkflowRun.complete marks run as succeeded when all jobs succeeded", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.start();
  run.getJob("job2")?.succeed();
  run.complete();

  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowRun.complete marks run as failed when any job failed", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.start();
  run.getJob("job2")?.fail();
  run.complete();

  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.complete marks run as failed when a job is still running", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.start();
  // job2 stays "running" — simulates a crashed generator
  run.complete();

  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.complete marks run as failed when a job is still pending", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.complete();

  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.complete marks run as succeeded when all jobs succeeded or skipped", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.skip();
  run.complete();

  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowRun.toData returns correct structure", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();

  const data = run.toData();
  assertEquals(data.workflowId, workflow.id);
  assertEquals(data.workflowName, workflow.name);
  assertEquals(data.status, "running");
  assertEquals(data.jobs.length, 2);
});

Deno.test("WorkflowRun.fromData reconstructs run correctly", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440001",
    workflowId: "550e8400-e29b-41d4-a716-446655440000",
    workflowName: "test-workflow",
    status: "running" as const,
    startedAt: new Date().toISOString(),
    jobs: [
      {
        jobName: "job1",
        status: "succeeded" as const,
        steps: [{ stepName: "step1", status: "succeeded" as const }],
      },
    ],
  };

  const run = WorkflowRun.fromData(data);
  assertEquals(run.id, data.id);
  assertEquals(run.workflowId, data.workflowId);
  assertEquals(run.workflowName, data.workflowName);
  assertEquals(run.status, "running");
  assertEquals(run.jobs.length, 1);
});

Deno.test("WorkflowRun.fromData and toData roundtrip correctly", () => {
  const workflow = createTestWorkflow();
  const original = WorkflowRun.create(workflow);
  original.start();
  original.getJob("job1")?.start();
  original.getJob("job1")?.getStep("step1")?.start();
  original.getJob("job1")?.getStep("step1")?.succeed({ result: "ok" });

  const data = original.toData();
  const restored = WorkflowRun.fromData(data);

  assertEquals(restored.id, original.id);
  assertEquals(restored.workflowId, original.workflowId);
  assertEquals(restored.status, original.status);
  assertEquals(restored.jobs.length, original.jobs.length);
});

Deno.test("WorkflowRun.create with tags stores them", () => {
  const workflow = createTestWorkflow();
  const tags = { env: "prod", region: "us-east-1" };
  const run = WorkflowRun.create(workflow, tags);

  assertEquals(run.tags, { env: "prod", region: "us-east-1" });
});

Deno.test("WorkflowRun.create without tags defaults to empty", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);

  assertEquals(run.tags, {});
});

Deno.test("WorkflowRun.toData includes tags when present", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow, { env: "staging" });
  run.start();

  const data = run.toData();
  assertEquals(data.tags, { env: "staging" });
});

Deno.test("WorkflowRun.toData includes empty tags when none set", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();

  const data = run.toData();
  assertEquals(data.tags, {});
});

Deno.test("WorkflowRun.fromData and toData roundtrip preserves tags", () => {
  const workflow = createTestWorkflow();
  const tags = { env: "prod", team: "platform" };
  const original = WorkflowRun.create(workflow, tags);
  original.start();

  const data = original.toData();
  const restored = WorkflowRun.fromData(data);

  assertEquals(restored.tags, { env: "prod", team: "platform" });
});

Deno.test("WorkflowRun.fromData with missing tags defaults to empty", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440001",
    workflowId: "550e8400-e29b-41d4-a716-446655440000",
    workflowName: "test-workflow",
    status: "running" as const,
    startedAt: new Date().toISOString(),
    jobs: [
      {
        jobName: "job1",
        status: "succeeded" as const,
        steps: [{ stepName: "step1", status: "succeeded" as const }],
      },
    ],
  };

  const run = WorkflowRun.fromData(data);
  assertEquals(run.tags, {});
});

Deno.test("WorkflowRun.create starts with no workflow data artifacts", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  assertEquals(run.workflowDataArtifacts.length, 0);
});

Deno.test("WorkflowRun.addWorkflowDataArtifact stores the ref", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.addWorkflowDataArtifact({
    dataId: "550e8400-e29b-41d4-a716-44665544aaaa",
    name: "report-summary",
    version: 1,
    tags: { type: "report", reportScope: "workflow" },
  });

  assertEquals(run.workflowDataArtifacts.length, 1);
  assertEquals(run.workflowDataArtifacts[0].name, "report-summary");
  assertEquals(run.workflowDataArtifacts[0].tags.reportScope, "workflow");
});

Deno.test("WorkflowRun.toData omits workflowDataArtifacts when empty", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  const data = run.toData();
  assertEquals(data.workflowDataArtifacts, undefined);
});

Deno.test("WorkflowRun.toData includes workflowDataArtifacts when present", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.addWorkflowDataArtifact({
    dataId: "550e8400-e29b-41d4-a716-44665544bbbb",
    name: "report-md",
    version: 2,
    tags: { type: "report" },
  });
  run.addWorkflowDataArtifact({
    dataId: "550e8400-e29b-41d4-a716-44665544cccc",
    name: "report-json",
    version: 1,
    tags: { type: "report" },
  });

  const data = run.toData();
  assertEquals(data.workflowDataArtifacts?.length, 2);
  assertEquals(data.workflowDataArtifacts?.[0].name, "report-md");
  assertEquals(data.workflowDataArtifacts?.[1].name, "report-json");
});

Deno.test("WorkflowRun.fromData with missing workflowDataArtifacts defaults to empty", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440002",
    workflowId: "550e8400-e29b-41d4-a716-446655440000",
    workflowName: "test-workflow",
    status: "succeeded" as const,
    startedAt: new Date().toISOString(),
    jobs: [
      {
        jobName: "job1",
        status: "succeeded" as const,
        steps: [{ stepName: "step1", status: "succeeded" as const }],
      },
    ],
  };

  const run = WorkflowRun.fromData(data);
  assertEquals(run.workflowDataArtifacts.length, 0);
});

Deno.test("WorkflowRun roundtrip preserves workflowDataArtifacts", () => {
  const workflow = createTestWorkflow();
  const original = WorkflowRun.create(workflow);
  original.addWorkflowDataArtifact({
    dataId: "550e8400-e29b-41d4-a716-44665544dddd",
    name: "report-swamp-workflow-summary",
    version: 1,
    tags: {
      type: "report",
      reportName: "@swamp/workflow-summary",
      reportScope: "workflow",
    },
  });

  const data = original.toData();
  const restored = WorkflowRun.fromData(data);

  assertEquals(restored.workflowDataArtifacts.length, 1);
  assertEquals(
    restored.workflowDataArtifacts[0].dataId,
    "550e8400-e29b-41d4-a716-44665544dddd",
  );
  assertEquals(
    restored.workflowDataArtifacts[0].tags.reportName,
    "@swamp/workflow-summary",
  );
});

Deno.test("StepRun: waitForApproval transitions from running to waiting_approval", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  assertEquals(step.status, "running");
  step.waitForApproval();
  assertEquals(step.status, "waiting_approval");
});

Deno.test("StepRun: waitForApproval records the gate's timeout and it survives a round-trip", () => {
  const step = StepRun.pending("approve-prod", "approve-${{ self.env }}");
  step.start();
  step.waitForApproval("Deploy?", 3600);
  assertEquals(step.approvalTimeout, 3600);

  const data = step.toData();
  assertEquals(data.approvalTimeout, 3600);
  assertEquals(StepRun.fromData(data).approvalTimeout, 3600);
});

Deno.test("StepRun: a gate without a timeout records none", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval("Deploy?");
  assertEquals(step.approvalTimeout, undefined);
  assertEquals("approvalTimeout" in step.toData(), false);
});

Deno.test("StepRun: a gate that waits again takes the timeout of the new wait", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval("Deploy?", 3600);
  step.waitForApproval("Deploy?");
  assertEquals(step.approvalTimeout, undefined);
});

Deno.test("StepRun: resetToPending drops the gate's timeout", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval("Deploy?", 3600);
  step.resetToPending();
  assertEquals(step.approvalTimeout, undefined);
  assertEquals("approvalTimeout" in step.toData(), false);
});

Deno.test("StepRun: fromData refuses a gate timeout that is not a positive number", () => {
  const data = StepRun.pending("approval-step").toData();
  assertThrows(() => StepRun.fromData({ ...data, approvalTimeout: 0 }));
  assertThrows(() => StepRun.fromData({ ...data, approvalTimeout: -5 }));
});

Deno.test("StepRun: succeed from waiting_approval transitions to succeeded", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval();
  step.succeed();
  assertEquals(step.status, "succeeded");
});

Deno.test("StepRun: fail from waiting_approval transitions to failed", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval();
  step.fail("Approval rejected");
  assertEquals(step.status, "failed");
  assertEquals(step.error, "Approval rejected");
});

Deno.test("StepRun: waiting_approval round-trips through serialization", () => {
  const step = StepRun.pending("approval-step");
  step.start();
  step.waitForApproval();
  const data = step.toData();
  assertEquals(data.status, "waiting_approval");
  const restored = StepRun.fromData(data);
  assertEquals(restored.status, "waiting_approval");
});

Deno.test("WorkflowRun: suspend sets status to suspended", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.suspend();
  assertEquals(run.status, "suspended");
});

Deno.test("WorkflowRun: suspended round-trips through serialization", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.suspend();
  const data = run.toData();
  assertEquals(data.status, "suspended");
  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.status, "suspended");
});

Deno.test("WorkflowRun: findWaitingApprovalStep finds the correct step", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("job1")!;
  const step = job.getStep("step1")!;
  step.start();
  step.waitForApproval();
  const found = run.findWaitingApprovalStep();
  assertEquals(found, { jobName: "job1", stepName: "step1" });
});

Deno.test("WorkflowRun: findWaitingApprovalStep returns undefined when none waiting", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  assertEquals(run.findWaitingApprovalStep(), undefined);
});

Deno.test("WorkflowRun: findWaitingApprovalSteps lists every waiting gate across jobs", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  assertEquals(run.findWaitingApprovalSteps(), []);
  for (const [job, step] of [["job1", "step1"], ["job2", "step3"]]) {
    const stepRun = run.getJob(job)!.getStep(step)!;
    stepRun.start();
    stepRun.waitForApproval();
  }
  assertEquals(run.findWaitingApprovalSteps(), [
    { jobName: "job1", stepName: "step1" },
    { jobName: "job2", stepName: "step3" },
  ]);
});

Deno.test("WorkflowRun: a fresh run has empty inputs and resumeInputs", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  assertEquals(run.inputs, {});
  assertEquals(run.resumeInputs, []);
});

Deno.test("WorkflowRun.captureInputs: records inputs on the run", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.captureInputs({ workItem: "PLT-1033", region: "us-east-1" });
  assertEquals(run.inputs, { workItem: "PLT-1033", region: "us-east-1" });
});

Deno.test("WorkflowRun.suspend captures the effective inputs", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.suspend({ region: "us-east", count: 3 });
  assertEquals(run.status, "suspended");
  assertEquals(run.inputs, { region: "us-east", count: 3 });
});

Deno.test("WorkflowRun.suspend without inputs leaves inputs empty", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.suspend();
  assertEquals(run.status, "suspended");
  assertEquals(run.inputs, {});
});

Deno.test("WorkflowRun.recordResumeInputs appends and de-duplicates key names", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.recordResumeInputs(["authKey", "region"]);
  run.recordResumeInputs(["authKey", "token"]);
  assertEquals(run.resumeInputs, ["authKey", "region", "token"]);
});

Deno.test("WorkflowRun.toData omits inputs and resumeInputs when empty", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const data = run.toData();
  assertEquals("inputs" in data, false);
  assertEquals("resumeInputs" in data, false);
});

Deno.test("WorkflowRun.toData includes inputs and resumeInputs when present", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.suspend({ region: "us-east" });
  run.recordResumeInputs(["authKey"]);
  const data = run.toData();
  assertEquals(data.inputs, { region: "us-east" });
  assertEquals(data.resumeInputs, ["authKey"]);
});

Deno.test("WorkflowRun: inputs and resumeInputs round-trip through fromData/toData", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.suspend({ region: "us-east", nested: { a: 1 } });
  run.recordResumeInputs(["authKey", "region"]);

  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.inputs, { region: "us-east", nested: { a: 1 } });
  assertEquals(restored.resumeInputs, ["authKey", "region"]);
});

Deno.test("WorkflowRun: inheritedExpressions round-trip through toData/fromData and are omitted when empty", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  assertEquals(run.inheritedExpressions, []);
  assertEquals(run.deferredExpressions, []);
  assertEquals("deferredExpressions" in run.toData(), false);
  assertEquals("inheritedExpressions" in run.toData(), false);

  run.captureInheritedExpressions(new Set(["${{ env.HOME }}"]));
  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.inheritedExpressions, ["${{ env.HOME }}"]);
});

Deno.test("WorkflowRun.fromData tolerates legacy records lacking inputs/resumeInputs", () => {
  const legacy = {
    id: "550e8400-e29b-41d4-a716-446655440099",
    workflowId: "550e8400-e29b-41d4-a716-446655440000",
    workflowName: "test-workflow",
    status: "suspended" as const,
    startedAt: new Date().toISOString(),
    jobs: [
      {
        jobName: "job1",
        status: "running" as const,
        steps: [{ stepName: "step1", status: "waiting_approval" as const }],
      },
    ],
  };

  const run = WorkflowRun.fromData(legacy);
  assertEquals(run.inputs, {});
  assertEquals(run.resumeInputs, []);
});

Deno.test("WorkflowRun.isCancellable: true only while pending, running or suspended", () => {
  const workflow = createTestWorkflow();
  const pending = WorkflowRun.create(workflow);
  assertEquals(pending.isCancellable, true);
  pending.start();
  assertEquals(pending.isCancellable, true);
  pending.suspend();
  assertEquals(pending.isCancellable, true);

  const finished = [
    (run: WorkflowRun) => run.complete(),
    (run: WorkflowRun) => run.endAsCancelled(),
    (run: WorkflowRun) => run.interrupt("server_crash"),
  ];
  for (const finish of finished) {
    const run = WorkflowRun.create(workflow);
    run.start();
    finish(run);
    assertEquals(run.isCancellable, false, run.status);
  }
});

Deno.test("WorkflowRun.endAsCancelled: marks running run as cancelled", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled();
  assertEquals(run.status, "cancelled");
  assertEquals(run.completedAt instanceof Date, true);
});

Deno.test("WorkflowRun.endAsCancelled: stores reason in tags", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled("user requested");
  assertEquals(run.tags.cancel_reason, "user requested");
});

Deno.test("WorkflowRun.endAsCancelled: a cancel with no reason drops the reason an earlier shutdown left", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.endAsCancelled("server shutdown");
  run.interrupt("server_shutdown");
  run.resetUnknownStepsForRecovery();
  assertEquals(run.tags.cancel_reason, "server shutdown");

  run.endAsCancelled();
  assertEquals(run.status, "cancelled");
  assertEquals(run.tags.cancel_reason, undefined);
});

Deno.test("WorkflowRun.endAsCancelled: no-ops on succeeded run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.start();
  run.getJob("job2")?.succeed();
  run.complete();
  run.endAsCancelled();
  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowRun.endAsCancelled: no-ops on failed run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.getJob("job1")?.start();
  run.getJob("job1")?.succeed();
  run.getJob("job2")?.start();
  run.getJob("job2")?.fail();
  run.complete();
  run.endAsCancelled();
  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.endAsCancelled: no-ops on already cancelled run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled();
  run.endAsCancelled();
  assertEquals(run.status, "cancelled");
});

Deno.test("WorkflowRun.endAsCancelled: works on suspended run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.suspend();
  run.endAsCancelled();
  assertEquals(run.status, "cancelled");
});

Deno.test("WorkflowRun.endAsCancelled: works on pending run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.endAsCancelled();
  assertEquals(run.status, "cancelled");
});

Deno.test("WorkflowRun.complete: no-ops on cancelled run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled();
  run.complete();
  assertEquals(run.status, "cancelled");
});

Deno.test("WorkflowRun.recordCancelReason: replaces the reason on a cancelled run", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled("aborted");
  const completedAt = run.completedAt;

  run.recordCancelReason("No longer needed");

  assertEquals(run.status, "cancelled");
  assertEquals(run.tags.cancel_reason, "No longer needed");
  assertEquals(run.completedAt, completedAt);
});

Deno.test("WorkflowRun.recordCancelReason: ignores an empty reason, as cancel does", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled("aborted");

  run.recordCancelReason("");

  assertEquals(run.tags.cancel_reason, "aborted");
});

Deno.test("WorkflowRun.recordCancelReason: no-ops on a run that is not cancelled", () => {
  const workflow = createTestWorkflow();

  const running = WorkflowRun.create(workflow);
  running.start();
  const succeeded = WorkflowRun.create(workflow);
  succeeded.start();
  succeeded.getJob("job1")?.start();
  succeeded.getJob("job1")?.succeed();
  succeeded.getJob("job2")?.start();
  succeeded.getJob("job2")?.succeed();
  succeeded.complete();
  const failed = WorkflowRun.create(workflow);
  failed.start();
  failed.getJob("job1")?.start();
  failed.getJob("job1")?.fail();
  failed.complete();
  const interrupted = WorkflowRun.create(workflow);
  interrupted.start();
  interrupted.interrupt("server_shutdown");

  for (const run of [running, succeeded, failed, interrupted]) {
    const status = run.status;
    run.recordCancelReason("No longer needed");
    assertEquals(run.status, status);
    assertEquals(run.tags.cancel_reason, undefined);
  }
});

Deno.test("WorkflowRun: cancelled round-trips through serialization", () => {
  const workflow = createTestWorkflow();
  const run = WorkflowRun.create(workflow);
  run.start();
  run.endAsCancelled("test reason");

  const data = run.toData();
  const restored = WorkflowRun.fromData(data);

  assertEquals(restored.status, "cancelled");
  assertEquals(restored.tags.cancel_reason, "test reason");
});

Deno.test("StepRun: recordAssertResult persists through toData/fromData", () => {
  const step = StepRun.pending("check-vpc");
  step.start();
  step.recordAssertResult({
    passed: true,
    expr: "1 == 1",
    message: "Math works",
    severity: "high",
  });
  step.succeed();

  const data = step.toData();
  assertEquals(data.assertResult?.passed, true);
  assertEquals(data.assertResult?.expr, "1 == 1");
  assertEquals(data.assertResult?.severity, "high");

  const restored = StepRun.fromData(data);
  assertEquals(restored.assertResult?.passed, true);
  assertEquals(restored.assertResult?.expr, "1 == 1");
  assertEquals(restored.assertResult?.message, "Math works");
  assertEquals(restored.assertResult?.severity, "high");
});

Deno.test("StepRun: assertResult is undefined when not recorded", () => {
  const step = StepRun.pending("normal-step");
  step.start();
  step.succeed();

  assertEquals(step.assertResult, undefined);
  assertEquals(step.toData().assertResult, undefined);
});

Deno.test("StepRun.resetToPending: clears all execution state", () => {
  const step = StepRun.pending("s1");
  step.start();
  step.succeed({ result: 42 });
  step.addDataArtifact({
    dataId: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-artifact",
    version: 1,
    tags: {},
  });

  step.resetToPending();

  assertEquals(step.status, "pending");
  assertEquals(step.startedAt, undefined);
  assertEquals(step.completedAt, undefined);
  assertEquals(step.error, undefined);
  assertEquals(step.output, undefined);
  assertEquals(step.dataArtifacts.length, 0);
  assertEquals(step.allowedFailure, false);
  assertEquals(step.approvalDecision, undefined);
  assertEquals(step.assertResult, undefined);
});

Deno.test("JobRun.resetToPending: resets job status but leaves steps untouched", () => {
  const job = JobRun.pending("j1", ["s1", "s2"]);
  job.start();
  job.steps[0].start();
  job.steps[0].succeed();

  job.resetToPending();

  assertEquals(job.status, "pending");
  assertEquals(job.startedAt, undefined);
  assertEquals(job.completedAt, undefined);
  // Steps are not touched by job reset — caller is responsible
  assertEquals(job.steps[0].status, "succeeded");
});

Deno.test("WorkflowRun.resumeFromFailed: transitions from failed to running", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].fail("boom");
  run.complete();

  assertEquals(run.status, "failed");

  run.resumeFromFailed({ pid: Deno.pid });

  assertEquals(run.status, "running");
  assertEquals(run.completedAt, undefined);
  assertEquals(run.startedAt !== undefined, true);
});

Deno.test("WorkflowRun.resumeFromFailed: records the resuming process as owner", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111);
  run.complete();

  run.resumeFromFailed({ pid: 2222, instanceId: "serve-b" });

  assertEquals(run.pid, 2222);
  assertEquals(run.instanceId, "serve-b");
});

Deno.test("WorkflowRun.resumeFromSuspended: records the resuming process as owner", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111);
  run.suspend();

  run.resumeFromSuspended({ pid: 2222, instanceId: "serve-b" });

  assertEquals(run.status, "running");
  assertEquals(run.pid, 2222);
  assertEquals(run.instanceId, "serve-b");
});

Deno.test("WorkflowRun.resumeFromSuspended: a local resume clears the serve instance id", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111, "serve-a");
  run.suspend();

  run.resumeFromSuspended({ pid: 2222 });

  assertEquals(run.pid, 2222);
  assertEquals(run.instanceId, undefined);
  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.pid, 2222);
  assertEquals(restored.instanceId, undefined);
  assertEquals("instanceId" in run.toData(), false);
});

Deno.test("WorkflowRun.resumeFromFailed: the new owner round-trips through toData", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111);
  run.complete();

  run.resumeFromFailed({ pid: 2222, instanceId: "serve-b" });

  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.pid, 2222);
  assertEquals(restored.instanceId, "serve-b");
});

function resumedRun(): WorkflowRun {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111, "serve-a");
  run.suspend();
  run.resumeFromSuspended({ pid: 2222 });
  return run;
}

Deno.test("WorkflowRun.resumeFromSuspended: keeps the owner aside while the resume runs", () => {
  const run = resumedRun();

  assertEquals(run.toData().ownerBeforeResume, {
    pid: 1111,
    instanceId: "serve-a",
  });
  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.toData().ownerBeforeResume, {
    pid: 1111,
    instanceId: "serve-a",
  });
});

const leaveRunning: [string, (run: WorkflowRun) => void][] = [
  ["suspend", (run) => run.suspend()],
  ["complete", (run) => run.complete()],
  ["cancel", (run) => run.endAsCancelled("stop")],
  ["interrupt", (run) => run.interrupt("server_crash")],
];

for (const [transition, leave] of leaveRunning) {
  Deno.test(`WorkflowRun.${transition}: hands a resumed run back to its owner`, () => {
    const run = WorkflowRun.fromData(resumedRun().toData());

    leave(run);

    assertEquals(run.pid, 1111);
    assertEquals(run.instanceId, "serve-a");
    assertEquals(run.toData().ownerBeforeResume, undefined);
  });
}

Deno.test("WorkflowRun.suspend: leaves a run no resume took over as it is", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1111, "serve-a");

  run.suspend();

  assertEquals(run.pid, 1111);
  assertEquals(run.instanceId, "serve-a");
  assertEquals("ownerBeforeResume" in run.toData(), false);
});

Deno.test("WorkflowRun.resumeFromFailed: keeps the owner a resume already set aside", () => {
  // A run whose resume was interrupted by a process that did not release it.
  const run = WorkflowRun.fromData({
    ...resumedRun().toData(),
    status: "failed",
  });

  run.resumeFromFailed({ pid: 3333, instanceId: "serve-b" });

  assertEquals(run.toData().ownerBeforeResume, {
    pid: 1111,
    instanceId: "serve-a",
  });
});

Deno.test("WorkflowRun.resetForResumeFrom: resets target steps and their containing jobs", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].succeed();
  job.steps[1].start();
  job.steps[1].fail("error");
  job.fail();
  run.complete();

  assertEquals(run.status, "failed");
  assertEquals(job.steps[0].status, "succeeded");
  assertEquals(job.steps[1].status, "failed");

  run.resetForResumeFrom([{ jobName: "job1", stepName: "step2" }]);

  assertEquals(job.steps[0].status, "succeeded");
  assertEquals(job.steps[1].status, "pending");
  assertEquals(job.steps[1].startedAt, undefined);
  assertEquals(job.steps[1].completedAt, undefined);
  assertEquals(job.steps[1].error, undefined);
  assertEquals(job.status, "pending");
});

Deno.test("WorkflowRun.resetForResumeFrom: does not reset jobs without target steps", () => {
  const wf = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440001",
    name: "multi-job",
    jobs: [
      Job.create({
        name: "jobA",
        steps: [
          Step.create({
            name: "stepA",
            task: StepTask.model("m", "run"),
          }),
        ],
      }),
      Job.create({
        name: "jobB",
        steps: [
          Step.create({
            name: "stepB",
            task: StepTask.model("m", "run"),
          }),
        ],
        dependsOn: [{ job: "jobA", condition: TriggerCondition.always() }],
      }),
    ],
  });
  const run = WorkflowRun.create(wf);
  run.start();

  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].succeed();

  run.jobs[1].start();
  run.jobs[1].steps[0].start();
  run.jobs[1].steps[0].fail("error");
  run.jobs[1].fail();
  run.complete();

  run.resetForResumeFrom([{ jobName: "jobB", stepName: "stepB" }]);

  assertEquals(run.jobs[0].status, "succeeded");
  assertEquals(run.jobs[0].steps[0].status, "succeeded");

  assertEquals(run.jobs[1].status, "pending");
  assertEquals(run.jobs[1].steps[0].status, "pending");
});

Deno.test("WorkflowRun.interrupt: marks running run as interrupted with interrupt tag", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();

  run.interrupt("server_shutdown");

  assertEquals(run.status, "interrupted");
  assertEquals(run.tags["interrupt_reason"], "server_shutdown");
  assertEquals(run.completedAt instanceof Date, true);
});

Deno.test("WorkflowRun.interrupt: marks running steps as unknown", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();

  run.interrupt("server_crash");

  assertEquals(run.jobs[0].steps[0].status, "unknown");
  assertEquals(
    run.jobs[0].steps[0].error,
    "interrupted: server_crash",
  );
  assertEquals(run.jobs[0].status, "unknown");
});

Deno.test("WorkflowRun.interrupt: leaves succeeded steps untouched", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();

  run.interrupt("server_shutdown");

  assertEquals(run.jobs[0].steps[0].status, "succeeded");
  assertEquals(run.jobs[0].steps[1].status, "unknown");
});

Deno.test("WorkflowRun.interrupt: no-ops on succeeded run", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();
  run.jobs[0].steps[1].succeed();
  run.jobs[0].succeed();
  run.jobs[1].start();
  run.jobs[1].steps[0].start();
  run.jobs[1].steps[0].succeed();
  run.jobs[1].succeed();
  run.complete();

  run.interrupt("server_shutdown");

  assertEquals(run.status, "succeeded");
});

Deno.test("WorkflowRun.interrupt: no-ops on already failed run", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].fail("original error");
  run.jobs[0].fail();
  run.complete();

  run.interrupt("server_shutdown");

  assertEquals(run.status, "failed");
  assertEquals(run.tags["interrupt_reason"], undefined);
});

Deno.test("WorkflowRun.interrupt: converts cancelled run to interrupted", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.endAsCancelled("user cancelled");

  run.interrupt("server_shutdown");

  assertEquals(run.status, "interrupted");
  assertEquals(run.tags["interrupt_reason"], "server_shutdown");
});

Deno.test("WorkflowRun.interrupt: marks a step the abort stopped in flight unknown, and its job (swamp-club#3369)", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].failStoppedByAbort("Command exited with code -1");
  job.steps[1].skipUnstarted({ kind: "dependency" });
  job.fail();
  run.endAsCancelled("server shutdown");

  run.interrupt("server_shutdown");

  assertEquals(job.steps[0].status, "unknown");
  assertEquals(job.steps[0].error, "interrupted: server_shutdown");
  assertEquals(job.status, "unknown");
  assertEquals(job.steps[1].status, "skipped");
  assertEquals(run.unknownSteps(), ["step1"]);

  // A recovery reopens the step, and the resume the step the abort skipped.
  run.resetUnknownStepsForRecovery();
  run.reopenAbortedWork();
  assertEquals(job.status, "pending");
  assertEquals(job.steps.map((s) => s.status), ["pending", "pending"]);
  assertEquals(job.steps[0].stoppedByAbort, false);
});

Deno.test("WorkflowRun.interrupt: marks the job of a stopped step whose failure was allowed unknown", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].failStoppedByAbort("cancelled");
  job.steps[0].markAllowedFailure();
  job.steps[1].start();
  job.steps[1].succeed();
  job.succeed();
  run.endAsCancelled("server shutdown");

  run.interrupt("server_shutdown");

  assertEquals(job.steps[0].status, "unknown");
  assertEquals(job.status, "unknown");
});

Deno.test("WorkflowRun.interrupt: leaves a step that failed on its own failed", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].fail("boom");
  job.fail();
  run.endAsCancelled("server shutdown");

  run.interrupt("server_shutdown");

  assertEquals(job.steps[0].status, "failed");
  assertEquals(job.steps[0].error, "boom");
  assertEquals(job.status, "failed");
  assertEquals(run.unknownSteps(), []);
});

Deno.test("StepRun.failStoppedByAbort: fails the step with a marker that persists and a reset clears", () => {
  const step = StepRun.pending("step1");
  step.start();
  step.failStoppedByAbort("cancelled");
  assertEquals(step.status, "failed");
  assertEquals(step.error, "cancelled");
  assertEquals(step.stoppedByAbort, true);
  assertEquals(step.settledByAbort, false);

  const restored = StepRun.fromData(step.toData());
  assertEquals(restored.stoppedByAbort, true);

  restored.resetToPending();
  assertEquals(restored.stoppedByAbort, false);
  assertEquals(restored.toData().stoppedByAbort, undefined);
});

Deno.test("StepRun.fail: leaves the step unmarked", () => {
  const step = StepRun.pending("step1");
  step.start();
  step.fail("boom");
  assertEquals(step.stoppedByAbort, false);
  assertEquals(step.toData().stoppedByAbort, undefined);
});

Deno.test("WorkflowRun.interruptOrphaned: marks pending steps unknown in a running job with no step recorded running", () => {
  // A record saved by a swamp that did not save step starts: step1 finished,
  // step2 was in flight but still reads pending.
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();

  run.interruptOrphaned("owner_process_dead", []);

  assertEquals(run.status, "interrupted");
  assertEquals(run.tags["interrupt_reason"], "owner_process_dead");
  assertEquals(run.jobs[0].steps[0].status, "succeeded");
  assertEquals(run.jobs[0].steps[1].status, "unknown");
  assertEquals(
    run.jobs[0].steps[1].error,
    "interrupted: owner_process_dead (start not recorded)",
  );
  assertEquals(run.jobs[0].status, "unknown");
  // job2 never started, so its step is known not to have run.
  assertEquals(run.jobs[1].status, "pending");
  assertEquals(run.jobs[1].steps[0].status, "pending");
  assertEquals(run.unknownSteps(), ["step2"]);
});

Deno.test("WorkflowRun.interruptOrphaned: leaves pending steps alone when a step is recorded running", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();

  run.interruptOrphaned("owner_process_dead", []);

  assertEquals(run.jobs[0].steps[0].status, "unknown");
  assertEquals(
    run.jobs[0].steps[0].error,
    "interrupted: owner_process_dead",
  );
  assertEquals(run.jobs[0].steps[1].status, "pending");
  assertEquals(run.unknownSteps(), ["step1"]);
});

function fanOutRun(): WorkflowRun {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const job = run.jobs[0];
  job.start();
  job.recordFanOutPlan({
    kind: "planned",
    members: ["w-a", "w-b", "w-c"].map((worker) => ({
      worker,
      instanceUuid: `u-${worker}`,
      disposition: "dispatch" as const,
    })),
    plannedLanes: 3,
    maxFailures: null,
  }, [["w-a", "w-b", "w-c"]]);
  job.expandLanes(
    ["w-a", "w-b", "w-c"].flatMap((w) => [`step1[${w}]`, `step2[${w}]`]),
  );
  for (const name of ["step1[w-a]", "step2[w-a]"]) {
    job.getStep(name)!.start();
    job.getStep(name)!.succeed();
  }
  return run;
}

Deno.test("WorkflowRun.interruptOrphaned: in a fan-out job a finished lane keeps its result, an in-flight lane is unknown and an unstarted lane stays pending", () => {
  const run = fanOutRun();
  run.jobs[0].getStep("step1[w-b]")!.start();

  run.interruptOrphaned("server_crash", []);

  const status = (name: string) => run.jobs[0].getStep(name)!.status;
  assertEquals(
    ["step1[w-a]", "step2[w-a]"].map(status),
    ["succeeded", "succeeded"],
  );
  assertEquals(status("step1[w-b]"), "unknown");
  assertEquals(["step2[w-b]", "step1[w-c]", "step2[w-c]"].map(status), [
    "pending",
    "pending",
    "pending",
  ]);
});

Deno.test("WorkflowRun.interruptOrphaned: in a fan-out job with no step recorded running, every pending lane step is unknown as in a plain job, and a finished lane keeps its result", () => {
  const run = fanOutRun();

  run.interruptOrphaned("server_crash", []);

  const status = (name: string) => run.jobs[0].getStep(name)!.status;
  assertEquals(
    ["step1[w-a]", "step2[w-a]"].map(status),
    ["succeeded", "succeeded"],
  );
  assertEquals(
    ["step1[w-b]", "step2[w-b]", "step1[w-c]", "step2[w-c]"].map(status),
    ["unknown", "unknown", "unknown", "unknown"],
  );
});

Deno.test("WorkflowRun.interruptOrphaned: no-ops on a run that is not running", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].fail("boom");
  run.jobs[0].fail();
  run.complete();

  run.interruptOrphaned("owner_process_dead", []);

  assertEquals(run.status, "failed");
  assertEquals(run.jobs[0].steps[1].status, "pending");
  assertEquals(run.tags["interrupt_reason"], undefined);
});

function journalStart(
  run: WorkflowRun,
  jobName: string,
  stepName: string,
  startedAt: number,
): StepStart {
  return StepStart.create({
    workflowId: run.workflowId,
    runId: run.id,
    jobName,
    stepName,
    startedAt,
  });
}

Deno.test("WorkflowRun.applyStepStarts: a step the record shows pending reads running from the start's own time, and so does its job", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const at = Date.parse("2026-11-04T01:02:03.456Z");

  run.applyStepStarts([journalStart(run, "job1", "step1", at)]);

  assertEquals(run.jobs[0].status, "running");
  assertEquals(run.jobs[0].steps[0].status, "running");
  assertEquals(run.jobs[0].steps[0].startedAt?.getTime(), at);
  assertEquals(run.jobs[0].startedAt?.getTime(), at);
  assertEquals(run.jobs[0].steps[1].status, "pending");
  assertEquals(run.jobs[1].status, "pending");
  assertEquals(run.status, "running");
});

Deno.test("WorkflowRun.applyStepStarts: a started forEach iteration the record lacks is added running", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();

  run.applyStepStarts([journalStart(run, "job1", "step1[0]", 1_000)]);

  assertEquals(run.jobs[0].getStep("step1[0]")?.status, "running");
});

Deno.test("WorkflowRun.applyStepStarts: a step settled from an older start reads running for the newer one", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start(new Date(1_000));
  run.jobs[0].steps[0].fail("boom");

  run.applyStepStarts([journalStart(run, "job1", "step1", 2_000)]);

  assertEquals(run.jobs[0].steps[0].status, "running");
  assertEquals(run.jobs[0].steps[0].startedAt?.getTime(), 2_000);
});

Deno.test("WorkflowRun.applyStepStarts: a step re-started from an older settled start keeps nothing of the earlier attempt", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start(new Date(1_000));
  run.jobs[0].steps[0].fail("boom");

  run.applyStepStarts([journalStart(run, "job1", "step1", 2_000)]);

  const step = run.jobs[0].steps[0];
  assertEquals(step.status, "running");
  assertEquals(step.error, undefined);
  assertEquals(step.completedAt, undefined);
});

Deno.test("WorkflowRun.applyStepStarts: a start from before the run's resume is the reset attempt's and is left out", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].fail("boom");
  run.jobs[0].fail();
  run.complete();
  run.resetForResumeFrom([{ jobName: "job1", stepName: "step1" }]);
  run.resumeFromFailed({ pid: 1 });
  const resumed = WorkflowRun.fromData(run.toData());
  const before = Date.parse(resumed.toData().resumedAt!) - 1;

  resumed.applyStepStarts([
    journalStart(resumed, "job1", "step1", before),
    journalStart(resumed, "job1", "step2", before),
  ]);
  assertEquals(resumed.jobs[0].steps[0].status, "pending");
  assertEquals(resumed.jobs[0].steps[1].status, "pending");
  assertEquals(resumed.jobs[0].status, "pending");

  resumed.applyStepStarts([
    journalStart(resumed, "job1", "step1", before + 2),
  ]);
  assertEquals(resumed.jobs[0].steps[0].status, "running");
});

Deno.test("WorkflowRun.applyStepStarts: leaves a step the record settled from the same start, and a running one", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start(new Date(1_000));
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start(new Date(3_000));

  run.applyStepStarts([
    journalStart(run, "job1", "step1", 1_000),
    journalStart(run, "job1", "step2", 2_000),
  ]);

  assertEquals(run.jobs[0].steps[0].status, "succeeded");
  assertEquals(run.jobs[0].steps[1].status, "running");
  assertEquals(run.jobs[0].steps[1].startedAt?.getTime(), 3_000);
});

Deno.test("WorkflowRun.applyStepStarts: the latest of a step's starts is the one shown", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();

  run.applyStepStarts([
    journalStart(run, "job1", "step1", 4_000),
    journalStart(run, "job1", "step1", 5_000),
  ]);

  assertEquals(run.jobs[0].steps[0].startedAt?.getTime(), 5_000);
});

Deno.test("WorkflowRun.applyStepStarts: no-ops on a run that is not running, and ignores another run's start or an unknown job", () => {
  const ended = WorkflowRun.create(createTestWorkflow());
  ended.start();
  ended.complete();
  ended.applyStepStarts([journalStart(ended, "job1", "step1", 1_000)]);
  assertEquals(ended.jobs[0].steps[0].status, "pending");

  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const other = WorkflowRun.create(createTestWorkflow());
  run.applyStepStarts([
    journalStart(other, "job1", "step1", 1_000),
    journalStart(run, "nope", "step1", 1_000),
  ]);
  assertEquals(run.jobs[0].steps[0].status, "pending");
  assertEquals(run.jobs[0].status, "pending");
});

Deno.test("WorkflowRun.applyStepStarts: a later recovery treats the applied start as the same start", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const start = journalStart(run, "job1", "step1", 1_234);
  run.applyStepStarts([start]);
  const saved = WorkflowRun.fromData(run.toData());

  assertEquals(saved.unknownStepsIfOrphaned([start]), ["step1"]);
  saved.interruptOrphaned("owner_process_dead", [start]);
  assertEquals(saved.jobs[0].steps[0].status, "unknown");
  assertEquals(
    saved.jobs[0].steps[0].error,
    "interrupted: owner_process_dead",
  );
});

Deno.test("WorkflowRun.unknownSteps: returns names of unknown steps", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();

  run.interrupt("server_crash");

  assertEquals(run.unknownSteps(), ["step2"]);
});

Deno.test("WorkflowRun.unknownSteps: returns empty array when no unknown steps", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();
  run.jobs[0].steps[1].succeed();
  run.jobs[0].succeed();
  run.jobs[1].start();
  run.jobs[1].steps[0].start();
  run.jobs[1].steps[0].succeed();
  run.jobs[1].succeed();
  run.complete();

  assertEquals(run.unknownSteps(), []);
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: resets unknown steps to pending", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();

  run.interrupt("server_crash");
  assertEquals(run.status, "interrupted");
  assertEquals(run.jobs[0].steps[1].status, "unknown");

  run.resetUnknownStepsForRecovery();

  assertEquals(run.status, "suspended");
  assertEquals(run.jobs[0].steps[0].status, "succeeded");
  assertEquals(run.jobs[0].steps[1].status, "pending");
  assertEquals(run.jobs[0].status, "pending");
  assertEquals(run.completedAt, undefined);
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: marks the run recovered until it is next resumed", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  assertEquals(run.awaitsResumeAfterRecovery, false);
  assertEquals(run.toData().recovered, undefined);

  run.interrupt("server_crash");
  run.resetUnknownStepsForRecovery();

  assertEquals(run.awaitsResumeAfterRecovery, true);
  assertEquals(run.toData().recovered, true);
  const stored = WorkflowRun.fromData(run.toData());
  assertEquals(stored.awaitsResumeAfterRecovery, true);

  stored.resumeFromSuspended({ pid: 1 });
  assertEquals(stored.awaitsResumeAfterRecovery, false);
  assertEquals(stored.toData().recovered, undefined);
  // Suspended again by something else: the recovery is not remembered.
  stored.suspend();
  assertEquals(stored.awaitsResumeAfterRecovery, false);
  assertEquals(stored.toData().recovered, undefined);
});

function interruptedMidStep(): WorkflowRun {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.interrupt("server_crash");
  return run;
}

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: an automatic recovery is finished by serve, not left for an operator", () => {
  const run = interruptedMidStep();
  const at = new Date("2026-11-12T10:00:00.000Z");
  run.markContinuable(at);
  run.resetUnknownStepsForRecovery({ holder: "serve:a", at });

  assertEquals(run.awaitsResumeAfterRecovery, false);
  assertEquals(run.awaitsAutomaticContinuation, true);
  assertEquals(run.continuableSince, undefined);
  assertEquals(run.autoContinuation, {
    count: 1,
    continuedAt: at.toISOString(),
    interruptReason: "server_crash",
    holder: "serve:a",
    resetSteps: [run.jobs[0].steps[0].stepName],
    finishedSteps: 0,
  });
  const data = run.toData();
  assertEquals(data.recovered, true);
  assertEquals(data.recoveredAutomatically, true);
  const stored = WorkflowRun.fromData(data);
  assertEquals(stored.awaitsAutomaticContinuation, true);
  assertEquals(stored.awaitsResumeAfterRecovery, false);

  // a binary that predates the field reads only `recovered` and waits
  const { recoveredAutomatically: _dropped, ...older } = data;
  assertEquals(WorkflowRun.fromData(older).awaitsResumeAfterRecovery, true);

  stored.resumeFromSuspended({ pid: 1 });
  assertEquals(stored.awaitsAutomaticContinuation, false);
  assertEquals(stored.toData().recoveredAutomatically, undefined);
  assertEquals(stored.autoContinuation?.count, 1);
});

Deno.test("WorkflowRun.consecutiveAutoContinuations: counts continuations until a step finishes", () => {
  const run = interruptedMidStep();
  run.resetUnknownStepsForRecovery({
    holder: "serve:a",
    at: new Date("2026-11-12T10:00:00.000Z"),
  });
  run.resumeFromSuspended({ pid: 1 });
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.interrupt("server_crash");
  assertEquals(run.consecutiveAutoContinuations(), 1);
  run.resetUnknownStepsForRecovery({
    holder: "serve:a",
    at: new Date("2026-11-12T10:01:00.000Z"),
  });
  assertEquals(run.autoContinuation?.count, 2);

  run.resumeFromSuspended({ pid: 1 });
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();
  run.interrupt("server_crash");
  assertEquals(run.consecutiveAutoContinuations(), 0);
});

Deno.test("WorkflowRun.consecutiveAutoContinuations: a step finished before the continuation does not reset the count, whatever its clock", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(1, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  run.jobs[0].steps[1].start();
  run.interrupt("server_crash");
  // serve's clock runs behind the clock the step finished on
  run.resetUnknownStepsForRecovery({
    holder: "serve:a",
    at: new Date("2020-01-01T00:00:00.000Z"),
  });
  run.resumeFromSuspended({ pid: 1, instanceId: "serve-a" });
  run.jobs[0].start();
  run.jobs[0].steps[1].start();
  run.interrupt("server_crash");
  assertEquals(run.consecutiveAutoContinuations(), 1);
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: a manual recovery clears the automatic record", () => {
  const run = interruptedMidStep();
  run.resetUnknownStepsForRecovery({
    holder: "serve:a",
    at: new Date("2026-11-12T10:00:00.000Z"),
  });
  run.resumeFromSuspended({ pid: 1 });
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.interrupt("server_crash");
  run.markContinuable(new Date());
  run.resetUnknownStepsForRecovery();

  assertEquals(run.awaitsResumeAfterRecovery, true);
  assertEquals(run.autoContinuation, undefined);
  assertEquals(run.continuableSince, undefined);
  assertEquals(run.consecutiveAutoContinuations(), 0);
});

Deno.test("WorkflowRun.markContinuable: only an interrupted run serve drove is stamped, and the stamp round-trips", () => {
  const running = WorkflowRun.create(createTestWorkflow());
  running.start(1, "serve-a");
  running.markContinuable(new Date());
  assertEquals(running.continuableSince, undefined);

  const local = WorkflowRun.create(createTestWorkflow());
  local.start();
  local.interrupt("owner_process_dead");
  local.markContinuable(new Date());
  assertEquals(local.continuableSince, undefined);

  const run = interruptedMidStep();
  const at = new Date("2026-11-12T10:00:00.000Z");
  run.markContinuable(at);
  assertEquals(
    WorkflowRun.fromData(run.toData()).continuableSince?.toISOString(),
    at.toISOString(),
  );
});

Deno.test("WorkflowRun.recordAutoContinuationRefusal: once per interruption and reason", () => {
  const run = interruptedMidStep();
  const refusal = {
    reason: "unguarded_step",
    steps: ["one"],
    message: "step one has no guard",
  };
  const at = new Date("2026-11-12T10:00:00.000Z");
  assertEquals(run.recordAutoContinuationRefusal(refusal, at), false);

  run.markContinuable(at);
  assertEquals(run.recordAutoContinuationRefusal(refusal, at), true);
  assertEquals(run.recordAutoContinuationRefusal(refusal, at), false);
  assertEquals(
    run.recordAutoContinuationRefusal({ ...refusal, reason: "opted_out" }, at),
    true,
  );
  const stored = WorkflowRun.fromData(run.toData());
  assertEquals(stored.autoContinuation?.refused?.reason, "opted_out");
  assertEquals(
    stored.autoContinuation?.refused?.interruptReason,
    "server_crash",
  );

  // judged again after a later interruption
  stored.markContinuable(new Date("2026-11-12T11:00:00.000Z"));
  assertEquals(
    stored.recordAutoContinuationRefusal(
      { ...refusal, reason: "opted_out" },
      at,
    ),
    true,
  );
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: throws on non-interrupted run", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  assertThrows(
    () => run.resetUnknownStepsForRecovery(),
    Error,
    "Cannot reset unknown steps: run is running, expected interrupted",
  );
});

Deno.test("WorkflowRun: runPlan definitionFingerprint round-trips through serialization", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.captureRunPlan("evaluated-fp", run.id, "definition-fp");

  const data = run.toData();
  assertEquals(data.runPlan?.definitionFingerprint, "definition-fp");

  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.runPlan?.fingerprint, "evaluated-fp");
  assertEquals(restored.runPlan?.evaluatedWorkflowId, run.id);
  assertEquals(restored.runPlan?.definitionFingerprint, "definition-fp");
});

Deno.test("WorkflowRun: runPlan without definitionFingerprint still parses", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  const data = run.toData();
  data.runPlan = { fingerprint: "evaluated-fp", evaluatedWorkflowId: run.id };

  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.runPlan?.fingerprint, "evaluated-fp");
  assertEquals(restored.runPlan?.definitionFingerprint, undefined);
});

Deno.test("StepRun.markUnknown: sets status to unknown with error", () => {
  const step = StepRun.pending("test-step");
  step.start();
  step.markUnknown("interrupted: server_crash");

  assertEquals(step.status, "unknown");
  assertEquals(step.error, "interrupted: server_crash");
  assertEquals(step.completedAt instanceof Date, true);
});

Deno.test("WorkflowRun.endAsCancelled: no-ops on interrupted run", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();
  run.jobs[0].start();
  run.jobs[0].steps[0].start();

  run.interrupt("server_crash");
  run.endAsCancelled("user cancelled");

  assertEquals(run.status, "interrupted");
});

Deno.test("WorkflowRun.create: sets initiatedBy when provided", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf, {}, "user:paul");

  assertEquals(run.initiatedBy, "user:paul");
});

Deno.test("WorkflowRun.create: initiatedBy defaults to undefined", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);

  assertEquals(run.initiatedBy, undefined);
});

Deno.test("WorkflowRun: initiatedBy round-trips through serialization", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf, {}, "user:paul");
  run.start();

  const data = run.toData();
  assertEquals(data.initiatedBy, "user:paul");

  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.initiatedBy, "user:paul");
});

Deno.test("WorkflowRun: absent initiatedBy deserializes as undefined", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const data = run.toData();
  assertEquals(data.initiatedBy, undefined);

  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.initiatedBy, undefined);
});

Deno.test("WorkflowRun.create: accepts triggerSource", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf, {}, undefined, "schedule");

  assertEquals(run.triggerSource, "schedule");
});

Deno.test("WorkflowRun.create: triggerSource defaults to undefined", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);

  assertEquals(run.triggerSource, undefined);
});

Deno.test("WorkflowRun: triggerSource round-trips through serialization", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf, {}, undefined, "webhook");
  run.start();

  const data = run.toData();
  assertEquals(data.triggerSource, "webhook");

  const restored = WorkflowRun.fromData(data);
  assertEquals(restored.triggerSource, "webhook");
});

Deno.test("WorkflowRun.toData: includes failedStep and failureReason when a step fails", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].succeed(undefined);
  job.steps[1].start();
  job.steps[1].fail("connection refused");
  job.fail();

  run.complete();

  const data = run.toData();
  assertEquals(data.failedStep, "step2");
  assertEquals(data.failureReason, "connection refused");
});

Deno.test("WorkflowRun.toData: reports a real failure over a step the run's end settled before it", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job = run.jobs[0];
  job.start();
  job.steps[0].cancelUnstarted();
  job.steps[1].start();
  job.steps[1].fail("Approval rejected");
  job.fail();
  run.complete();

  const data = run.toData();
  assertEquals(data.failedStep, "step2");
  assertEquals(data.failureReason, "Approval rejected");
});

Deno.test("WorkflowRun.toData: reports a settled step when no other step failed", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job = run.jobs[0];
  job.start();
  job.steps[0].start();
  job.steps[0].succeed(undefined);
  job.steps[1].cancelUnstarted();
  job.fail();
  run.complete();

  const data = run.toData();
  assertEquals(data.failedStep, "step2");
  assertEquals(data.failureReason, CANCELLED_STEP_ERROR);
});

Deno.test("WorkflowRun.toData: omits failedStep when all steps succeed", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  for (const job of run.jobs) {
    job.start();
    for (const step of job.steps) {
      step.start();
      step.succeed(undefined);
    }
    job.succeed();
  }

  run.complete();

  const data = run.toData();
  assertEquals(data.failedStep, undefined);
  assertEquals(data.failureReason, undefined);
});

Deno.test("WorkflowRun.toData: includes stepProgress reflecting completion state", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job1 = run.jobs[0];
  job1.start();
  job1.steps[0].start();
  job1.steps[0].succeed(undefined);

  const data = run.toData();
  assertEquals(data.stepProgress, { completed: 1, total: 3 });
});

Deno.test("WorkflowRun.toData: stepProgress shows all completed after success", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  for (const job of run.jobs) {
    job.start();
    for (const step of job.steps) {
      step.start();
      step.succeed(undefined);
    }
    job.succeed();
  }

  run.complete();

  const data = run.toData();
  assertEquals(data.stepProgress, { completed: 3, total: 3 });
});

Deno.test("WorkflowRun.toData: stepProgress counts failed steps as completed", () => {
  const wf = createTestWorkflow();
  const run = WorkflowRun.create(wf);
  run.start();

  const job1 = run.jobs[0];
  job1.start();
  job1.steps[0].start();
  job1.steps[0].succeed(undefined);
  job1.steps[1].start();
  job1.steps[1].fail("error");
  job1.fail();

  run.complete();

  const data = run.toData();
  assertEquals(data.stepProgress, { completed: 2, total: 3 });
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — all succeeded", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.start();
  jobRun.getStep("deploy-qa")!.succeed();

  assertEquals(jobRun.getStatus("deploy"), "succeeded");
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — any failed", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.start();
  jobRun.getStep("deploy-qa")!.fail("connection timeout");

  assertEquals(jobRun.getStatus("deploy"), "failed");
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — all skipped", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.skip();
  jobRun.getStep("deploy-qa")!.skip();

  assertEquals(jobRun.getStatus("deploy"), "skipped");
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — mixed succeeded and skipped", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.skip();

  assertEquals(jobRun.getStatus("deploy"), "succeeded");
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — any still running", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();

  assertEquals(jobRun.getStatus("deploy"), "running");
});

Deno.test("JobRun.getStatus: aggregates forEach expanded steps — failed with sibling still running", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", [
    "deploy-dev",
    "deploy-qa",
    "deploy-staging",
  ]);
  jobRun.registerForEachExpansion("deploy", [
    "deploy-dev",
    "deploy-qa",
    "deploy-staging",
  ]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.fail("timeout");
  jobRun.getStep("deploy-qa")!.start();

  assertEquals(jobRun.getStatus("deploy"), "running");
});

Deno.test("JobRun.getStatus: empty forEach expansion returns undefined", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", []);
  jobRun.registerForEachExpansion("deploy", []);

  assertEquals(jobRun.getStatus("deploy"), undefined);
});

Deno.test("JobRun.skipEmptyExpansion: keeps the template as a skipped step", () => {
  const jobRun = JobRun.pending("main", ["fetch", "fan", "after"]);

  assertEquals(jobRun.skipEmptyExpansion("fan"), true);
  jobRun.registerForEachExpansion("fan", []);

  assertEquals(jobRun.steps.map((s) => s.stepName), ["fetch", "fan", "after"]);
  assertEquals(jobRun.getStep("fan")!.status, "skipped");
  assertEquals(jobRun.getStep("fan")!.skipReason, undefined);
  assertEquals(jobRun.getStatus("fan"), "skipped");
  assertEquals(jobRun.skippedByGuard("fan"), false);
});

Deno.test("JobRun.skipEmptyExpansion: inserts a template a record lacks", () => {
  const jobRun = JobRun.pending("main", ["fetch"]);

  assertEquals(jobRun.skipEmptyExpansion("fan"), true);

  assertEquals(jobRun.getStep("fan")!.status, "skipped");
});

Deno.test("JobRun.skipEmptyExpansion: adds no template beside iterations of an earlier expansion", () => {
  const jobRun = JobRun.pending("main", ["fan"]);
  jobRun.replaceExpandedSteps("fan", ["fan-a"]);

  assertEquals(jobRun.skipEmptyExpansion("fan"), false);
  jobRun.registerForEachExpansion("fan", []);

  assertEquals(jobRun.steps.map((s) => s.stepName), ["fan-a"]);
  assertEquals(jobRun.getStatus("fan"), undefined);
});

Deno.test("JobRun.skipEmptyExpansion: leaves a settled template and reports no change", () => {
  const jobRun = JobRun.pending("main", ["fan"]);
  jobRun.skipEmptyExpansion("fan");
  const completedAt = jobRun.getStep("fan")!.completedAt;

  assertEquals(jobRun.skipEmptyExpansion("fan"), false);
  assertEquals(jobRun.getStep("fan")!.completedAt, completedAt);
});

Deno.test("JobRun.skipEmptyExpansion: a skipped condition matches and succeeded does not", () => {
  const jobRun = JobRun.pending("main", ["fan"]);
  jobRun.skipEmptyExpansion("fan");
  jobRun.registerForEachExpansion("fan", []);

  assertEquals(
    TriggerCondition.skipped().evaluate(jobRun, "fan"),
    true,
  );
  assertEquals(
    TriggerCondition.succeeded().evaluate(jobRun, "fan"),
    false,
  );
});

Deno.test("JobRun.getStatus: unknown template returns undefined (no regression)", () => {
  const jobRun = JobRun.pending("main", ["step1"]);

  assertEquals(jobRun.getStatus("nonexistent"), undefined);
});

Deno.test("JobRun.getStatus: direct match takes priority over forEach mapping", () => {
  const jobRun = JobRun.pending("main", ["step1", "deploy"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev"]);

  jobRun.getStep("deploy")!.start();
  jobRun.getStep("deploy")!.fail("error");

  assertEquals(jobRun.getStatus("deploy"), "failed");
});

Deno.test("JobRun.getStatus: forEach aggregation works with trigger conditions", () => {
  const jobRun = JobRun.pending("main", ["deploy", "after"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.start();
  jobRun.getStep("deploy-qa")!.succeed();

  const succeeded = TriggerCondition.succeeded();
  assertEquals(succeeded.evaluate(jobRun, "deploy"), true);

  const failed = TriggerCondition.failed();
  assertEquals(failed.evaluate(jobRun, "deploy"), false);

  const completed = TriggerCondition.completed();
  assertEquals(completed.evaluate(jobRun, "deploy"), true);

  const skipped = TriggerCondition.skipped();
  assertEquals(skipped.evaluate(jobRun, "deploy"), false);
});

Deno.test("JobRun.getStatus: forEach aggregation with failed iteration triggers conditions correctly", () => {
  const jobRun = JobRun.pending("main", ["deploy", "cleanup"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.start();
  jobRun.getStep("deploy-qa")!.fail("timeout");

  const succeeded = TriggerCondition.succeeded();
  assertEquals(succeeded.evaluate(jobRun, "deploy"), false);

  const failed = TriggerCondition.failed();
  assertEquals(failed.evaluate(jobRun, "deploy"), true);

  const completed = TriggerCondition.completed();
  assertEquals(completed.evaluate(jobRun, "deploy"), true);
});

Deno.test("JobRun.getStatus: registerForEachExpansion is idempotent on re-registration", () => {
  const jobRun = JobRun.pending("main", ["deploy"]);
  jobRun.replaceExpandedSteps("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);
  jobRun.registerForEachExpansion("deploy", ["deploy-dev", "deploy-qa"]);

  jobRun.getStep("deploy-dev")!.start();
  jobRun.getStep("deploy-dev")!.succeed();
  jobRun.getStep("deploy-qa")!.start();
  jobRun.getStep("deploy-qa")!.succeed();

  assertEquals(jobRun.getStatus("deploy"), "succeeded");
});

Deno.test("StepSkipReasonSchema: an expression is only representable on a guard", () => {
  // the skip reason is a discriminated union, so an expression is only
  // representable on a guard
  assertEquals(
    StepSkipReasonSchema.safeParse({
      kind: "guarded",
      expression: "files.size() == 0",
    }).success,
    true,
  );
  assertEquals(
    StepSkipReasonSchema.safeParse({ kind: "dependency" }).success,
    true,
  );
  // an expression on a non-guard is stripped, not rejected: these schemas parse
  // older run records and a strict shape would fail them when a field is added;
  // no consumer can read the value back
  const parsed = StepSkipReasonSchema.safeParse({
    kind: "dependency",
    expression: "oops",
  });
  assertEquals(parsed.success, true);
  assertEquals(parsed.success && "expression" in parsed.data, false);

  assertEquals(
    StepSkipReasonSchema.safeParse({ kind: "nonsense" }).success,
    false,
  );
});

function createGatedWorkflow(): Workflow {
  return Workflow.create({
    name: "gated",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "gate-a",
            task: StepTask.manualApproval("Approve a"),
          }),
          Step.create({
            name: "gate-b",
            task: StepTask.manualApproval("Approve b"),
          }),
        ],
      }),
    ],
  });
}

Deno.test("WorkflowRun: isAwaitingResume is true only once every gate is decided", () => {
  const run = WorkflowRun.create(createGatedWorkflow());
  run.start();
  const job = run.getJob("main")!;
  job.start();
  for (const name of ["gate-a", "gate-b"]) {
    const step = job.getStep(name)!;
    step.start();
    step.waitForApproval();
  }
  run.suspend();
  assertEquals(run.isAwaitingResume(), false);
  assertEquals(run.toData().awaitingResume, undefined);

  job.getStep("gate-a")!.succeed();
  assertEquals(run.isAwaitingResume(), false);

  job.getStep("gate-b")!.succeed();
  assertEquals(run.isAwaitingResume(), true);
  assertEquals(run.toData().awaitingResume, true);
});

Deno.test("WorkflowRun: isAwaitingResume is false for a run that is not suspended", () => {
  const run = WorkflowRun.create(createGatedWorkflow());
  run.start();
  assertEquals(run.isAwaitingResume(), false);
  assertEquals(run.toData().awaitingResume, undefined);
});

Deno.test("WorkflowRun.failedSteps: lists failed steps in stored order with their job", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.getJob("job1")!.getStep("step1")!.succeed();
  run.getJob("job1")!.getStep("step2")!.fail("boom");
  run.getJob("job2")!.getStep("step3")!.fail("bang");

  assertEquals(run.failedSteps(), [
    { jobName: "job1", stepName: "step2", approvalRejected: false },
    { jobName: "job2", stepName: "step3", approvalRejected: false },
  ]);
});

Deno.test("WorkflowRun.failedSteps: excludes recorded allowed failures", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  const step = run.getJob("job1")!.getStep("step1")!;
  step.fail("tolerated");
  step.markAllowedFailure();

  assertEquals(run.failedSteps(), []);
});

Deno.test("WorkflowRun.failedSteps: carries the forEach template of an expanded step", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  const job = run.getJob("job1")!;
  job.replaceExpandedSteps("step1", ["step1-a", "step1-b"]);
  job.getStep("step1-a")!.succeed();
  job.getStep("step1-b")!.fail("boom");

  assertEquals(run.failedSteps(), [
    {
      jobName: "job1",
      stepName: "step1-b",
      forEachTemplate: "step1",
      approvalRejected: false,
    },
  ]);
});

Deno.test("WorkflowRun.failedSteps: flags a rejected approval", () => {
  const run = WorkflowRun.create(createGatedWorkflow());
  const step = run.getJob("main")!.getStep("gate-a")!;
  step.recordApprovalDecision({
    approved: false,
    decidedAt: new Date().toISOString(),
  });
  step.fail("Approval rejected");

  assertEquals(run.failedSteps(), [
    { jobName: "main", stepName: "gate-a", approvalRejected: true },
  ]);
});

Deno.test("WorkflowRun.failedSteps: does not mutate the run", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.getJob("job1")!.getStep("step2")!.fail("boom");
  const before = run.toData();
  run.failedSteps();
  assertEquals(run.toData(), before);
});

function createSharedNameRun(): WorkflowRun {
  const run = WorkflowRun.create(
    Workflow.create({
      name: "shared",
      jobs: [
        Job.create({
          name: "a",
          steps: [
            Step.create({ name: "x", task: StepTask.model("m", "run") }),
            Step.create({ name: "y", task: StepTask.model("m", "run") }),
          ],
        }),
        Job.create({
          name: "b",
          steps: [Step.create({ name: "x", task: StepTask.model("m", "run") })],
        }),
      ],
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

Deno.test("WorkflowRun.resetForResumeFrom: resets and marks only the named records, by job", () => {
  const run = createSharedNameRun();
  const ax = { jobName: "a", stepName: "x" };
  run.resetForResumeFrom([ax], [ax]);
  assertEquals(run.getJob("a")!.getStep("x")!.status, "pending");
  assertEquals(run.getJob("a")!.status, "pending");
  assertEquals(run.getJob("a")!.getStep("x")!.resetByResume, true);
  // Step names are unique only within a job: b's x is another step.
  assertEquals(run.getJob("b")!.getStep("x")!.status, "failed");
  assertEquals(run.getJob("b")!.status, "failed");
  assertEquals(run.getJob("b")!.getStep("x")!.resetByResume, false);
});

Deno.test("WorkflowRun.resetForResumeFrom: tracks a record by job even when another job resets a same-named one", () => {
  const run = createSharedNameRun();
  run.resetForResumeFrom(
    [{ jobName: "a", stepName: "x" }, { jobName: "b", stepName: "x" }],
    [{ jobName: "a", stepName: "x" }],
  );
  assertEquals(run.getJob("b")!.getStep("x")!.status, "pending");
  assertEquals(run.getJob("a")!.getStep("x")!.resetByResume, true);
  assertEquals(run.getJob("b")!.getStep("x")!.resetByResume, false);
});

Deno.test("WorkflowRun.resetForResumeFrom: clears markers an earlier resume left", () => {
  const run = createSharedNameRun();
  const bx = { jobName: "b", stepName: "x" };
  const ay = { jobName: "a", stepName: "y" };
  run.resetForResumeFrom([bx], [bx]);
  run.resetForResumeFrom([ay], [ay]);
  assertEquals(run.getJob("b")!.getStep("x")!.resetByResume, false);
  assertEquals(run.getJob("a")!.getStep("y")!.resetByResume, true);
});

Deno.test("StepRun: every transition out of pending clears the reset marker", () => {
  const transitions: [string, (step: StepRun) => void][] = [
    ["start", (s) => s.start()],
    ["waitForApproval", (s) => s.waitForApproval("ok?")],
    ["succeed", (s) => s.succeed()],
    ["fail", (s) => s.fail("boom")],
    ["markUnknown", (s) => s.markUnknown()],
    ["skip", (s) => s.skip({ kind: "dependency" })],
    ["resetToPending", (s) => s.resetToPending()],
  ];
  for (const [name, transition] of transitions) {
    const step = StepRun.pending("x");
    step.markResetByResume();
    transition(step);
    assertEquals(step.resetByResume, false, name);
  }
});

Deno.test("JobRun.failStrandedResetSteps: fails marked steps as workflow_changed, never allowed", () => {
  const run = createSharedNameRun();
  const refs = [
    { jobName: "a", stepName: "x" },
    { jobName: "a", stepName: "y" },
  ];
  run.resetForResumeFrom(refs, refs);
  const job = run.getJob("a")!;
  job.getStep("y")!.succeed();
  job.getStep("x")!.markAllowedFailure();

  const stranded = job.failStrandedResetSteps();

  assertEquals(stranded.map((s) => s.stepName), ["x"]);
  const x = job.getStep("x")!;
  assertEquals(x.status, "failed");
  assertEquals(x.error, STRANDED_STEP_ERROR);
  assertEquals(x.failureKind, "workflow_changed");
  assertEquals(x.allowedFailure, false);
  assertEquals(x.resetByResume, false);
  assertEquals(job.getStep("y")!.failureKind, undefined);
  assertEquals(
    run.failedSteps().find((s) => s.jobName === "a")?.failureKind,
    "workflow_changed",
  );
});

Deno.test("StepRun.resetToPending: clears a structural failure kind", () => {
  const step = StepRun.pending("x");
  step.markResetByResume();
  step.failStranded();
  step.resetToPending();
  assertEquals(step.failureKind, undefined);
  assertEquals(step.error, undefined);
});

Deno.test("StepRun: the reset marker and failure kind survive persistence", () => {
  const marked = StepRun.pending("x");
  marked.markResetByResume();
  assertEquals(StepRun.fromData(marked.toData()).resetByResume, true);

  const stranded = StepRun.pending("y", "tmpl");
  stranded.markResetByResume();
  stranded.failStranded();
  const restored = StepRun.fromData(stranded.toData());
  assertEquals(restored.failureKind, "workflow_changed");
  assertEquals(restored.resetByResume, false);
  assertEquals(restored.forEachTemplate, "tmpl");

  const plain = StepRun.pending("z").toData();
  assertEquals("resetByResume" in plain, false);
  assertEquals("failureKind" in plain, false);
});

Deno.test("JobRun.replaceExpandedSteps: expands more steps than fit in a spread call", () => {
  // spreading insertions into splice throws RangeError for very large
  // expansions
  const count = 150_000;
  const jobRun = JobRun.pending("main", ["before", "deploy", "after"]);
  const steps = jobRun.steps;
  const names = Array.from({ length: count }, (_, i) => `deploy-${i}`);

  jobRun.replaceExpandedSteps("deploy", names);

  assertEquals(jobRun.steps.length, count + 2);
  assertEquals(jobRun.steps[0].stepName, "before");
  assertEquals(jobRun.steps[1].stepName, "deploy-0");
  assertEquals(jobRun.steps[count].stepName, `deploy-${count - 1}`);
  assertEquals(jobRun.steps[count + 1].stepName, "after");
  assertEquals(jobRun.getStep("deploy"), undefined);
  // Edited in place: a steps array read before the call sees the expansion.
  assertEquals(steps.length, count + 2);
});

Deno.test("JobRun.cancelPendingSteps: fails only the named pending steps as cancelled", () => {
  const job = JobRun.pending("main", ["a", "b", "c", "d"]);
  job.start();
  job.getStep("a")!.start();
  job.getStep("b")!.succeed();

  const cancelled = job.cancelPendingSteps(["a", "b", "c", "missing"]);

  assertEquals(cancelled.map((s) => s.stepName), ["c"]);
  const c = job.getStep("c")!;
  assertEquals(c.status, "failed");
  assertEquals(c.error, CANCELLED_STEP_ERROR);
  assertEquals(c.startedAt, undefined);
  assertEquals(job.getStep("a")!.status, "running");
  assertEquals(job.getStep("b")!.status, "succeeded");
  assertEquals(job.getStep("d")!.status, "pending");
  assertEquals(job.status, "running");
});

Deno.test("JobRun.cancelPendingSteps: a forEach dependency aggregates to failed once its queued iterations are cancelled", () => {
  const job = JobRun.pending("main", ["build-1", "build-2", "build-3"]);
  job.registerForEachExpansion("build", ["build-1", "build-2", "build-3"]);
  job.getStep("build-1")!.fail(CANCELLED_STEP_ERROR);
  assertEquals(job.getStatus("build"), "running");

  job.cancelPendingSteps(["build-1", "build-2", "build-3"]);

  assertEquals(job.getStatus("build"), "failed");
});

Deno.test("JobRun.settleNotStarted: fails a job when any of its steps failed", () => {
  const job = JobRun.pending("j2", ["create", "delete"]);
  job.cancelPendingSteps(["create"]);
  job.getStep("delete")!.skip({ kind: "dependency" });

  job.settleNotStarted();

  assertEquals(job.status, "failed");
  assertEquals(job.startedAt, undefined);
});

Deno.test("JobRun.settleNotStarted: skips a job when every step was skipped", () => {
  const job = JobRun.pending("j2", ["delete"]);
  job.getStep("delete")!.skip({ kind: "dependency" });

  job.settleNotStarted();

  assertEquals(job.status, "skipped");
});

Deno.test("JobRun.settleNotStarted: leaves a job pending while a step is undecided", () => {
  // A guarded step whose guard never ran stays pending, so nothing about the
  // job can be concluded and no condition on it may fire.
  const job = JobRun.pending("j2", ["create", "delete"]);
  job.getStep("delete")!.skip({ kind: "dependency" });

  job.settleNotStarted();

  assertEquals(job.status, "pending");
  assertEquals(job.getStep("create")!.status, "pending");
});

Deno.test("JobRun.settleNotStarted: leaves a job that is not pending alone", () => {
  for (
    const settle of [
      (j: JobRun) => j.start(),
      (j: JobRun) => j.succeed(),
      (j: JobRun) => j.skip(),
      (j: JobRun) => j.markUnknown(),
    ]
  ) {
    const job = JobRun.pending("j1", ["s1"]);
    settle(job);
    job.getStep("s1")!.fail("boom");
    const before = job.toData();

    job.settleNotStarted();

    assertEquals(job.toData(), before);
  }
});

Deno.test("JobRun.settleNotStarted: keeps a job pending while a step is undecided, even beside a cancelled step", () => {
  const job = JobRun.pending("j2", ["create", "notify"]);
  job.cancelPendingSteps(["notify"]);

  job.settleNotStarted();

  assertEquals(job.status, "pending");
});

Deno.test("StepRun.cancelUndecidedApproval: fails a waiting gate as cancelled, marked settledByAbort", () => {
  const job = JobRun.pending("main", ["gate"]);
  const gate = job.getStep("gate")!;
  gate.waitForApproval("go?");

  gate.cancelUndecidedApproval();

  assertEquals(gate.status, "failed");
  assertEquals(gate.error, CANCELLED_STEP_ERROR);
  assertEquals(gate.settledByAbort, true);
});

Deno.test("StepRun.cancelUndecidedApproval: leaves a step that is not waiting alone", () => {
  const job = JobRun.pending("main", ["pending", "approved"]);
  job.getStep("approved")!.succeed();

  for (const step of job.steps) step.cancelUndecidedApproval();

  assertEquals(job.getStep("pending")!.status, "pending");
  assertEquals(job.getStep("approved")!.status, "succeeded");
  assertEquals(job.getStep("pending")!.settledByAbort, false);
});

Deno.test("JobRun.hasForEachExpansion: true once an expansion is registered", () => {
  const job = JobRun.pending("main", ["build"]);
  assertEquals(job.hasForEachExpansion("build"), false);

  job.registerForEachExpansion("build", ["build-1"]);

  assertEquals(job.hasForEachExpansion("build"), true);
});

function inheritedJob(steps: string[]): JobRun {
  const job = JobRun.pending("main", ["gate", ...steps]);
  job.start();
  job.getStep("gate")!.succeed();
  return job;
}

Deno.test("JobRun.settleNotResumed: fails a job when a step failed", () => {
  const job = inheritedJob(["post"]);
  job.cancelPendingSteps(["post"]);

  job.settleNotResumed();

  assertEquals(job.status, "failed");
  assertEquals(job.completedAt !== undefined, true);
});

Deno.test("JobRun.settleNotResumed: succeeds a job whose only failure was allowed", () => {
  const job = inheritedJob(["post"]);
  job.getStep("gate")!.fail("boom");
  job.getStep("gate")!.markAllowedFailure();
  job.getStep("post")!.skipUnstarted({ kind: "dependency" });

  job.settleNotResumed();

  assertEquals(job.status, "succeeded");
});

Deno.test("JobRun.settleNotResumed: succeeds a job when every unfinished step was skipped", () => {
  const job = inheritedJob(["post"]);
  job.getStep("post")!.skipUnstarted({ kind: "dependency" });

  job.settleNotResumed();

  assertEquals(job.status, "succeeded");
});

Deno.test("JobRun.settleNotResumed: marks a job unknown while a step is undecided", () => {
  // A guarded step whose guard never ran stays pending: the job did not
  // finish its work, but nothing in it failed.
  const job = inheritedJob(["post"]);

  job.settleNotResumed();

  assertEquals(job.status, "unknown");
  assertEquals(job.getStep("post")!.status, "pending");
});

Deno.test("JobRun.settleNotResumed: marks a job unknown while a step awaits approval", () => {
  const job = inheritedJob(["second"]);
  job.getStep("second")!.waitForApproval("again?");

  job.settleNotResumed();

  assertEquals(job.status, "unknown");
});

Deno.test("JobRun.settleNotResumed: leaves a job that is not running alone", () => {
  for (
    const settle of [
      (_j: JobRun) => {},
      (j: JobRun) => j.succeed(),
      (j: JobRun) => j.fail(),
      (j: JobRun) => j.skip(),
      (j: JobRun) => j.markUnknown(),
    ]
  ) {
    const job = JobRun.pending("j1", ["s1"]);
    settle(job);
    job.getStep("s1")!.fail("boom");
    const before = job.toData();

    job.settleNotResumed();

    assertEquals(job.toData(), before);
  }
});

Deno.test("StepRun: work an abort settles is marked, persisted, and cleared by a reset", () => {
  const cancelled = StepRun.pending("a");
  cancelled.cancelUnstarted();
  assertEquals(cancelled.status, "failed");
  assertEquals(cancelled.error, CANCELLED_STEP_ERROR);
  assertEquals(cancelled.startedAt, undefined);
  assertEquals(cancelled.settledByAbort, true);

  const skipped = StepRun.pending("b");
  skipped.skipUnstarted({ kind: "dependency" });
  assertEquals(skipped.status, "skipped");
  assertEquals(skipped.skipReason, { kind: "dependency" });
  assertEquals(skipped.settledByAbort, true);

  assertEquals(StepRun.fromData(cancelled.toData()).settledByAbort, true);
  assertEquals("settledByAbort" in StepRun.pending("c").toData(), false);
  // An in-flight step the abort stopped ran, so it is not marked.
  const inFlight = StepRun.pending("d");
  inFlight.start();
  inFlight.fail(CANCELLED_STEP_ERROR);
  assertEquals(inFlight.settledByAbort, false);

  cancelled.resetToPending();
  assertEquals(cancelled.settledByAbort, false);
  assertEquals(cancelled.error, undefined);
});

Deno.test("JobRun: cancelling and skipping a never-started job marks each step it settles", () => {
  const cancelled = JobRun.pending("j1", ["a", "b"]);
  cancelled.getStep("a")!.succeed();
  cancelled.cancelPendingSteps(["a", "b"]);
  assertEquals(cancelled.getStep("a")!.settledByAbort, false);
  assertEquals(cancelled.getStep("b")!.settledByAbort, true);

  const skipped = JobRun.pending("j2", ["c", "d"]);
  skipped.getStep("c")!.skipUnstarted({ kind: "dependency" });
  skipped.skipNotStarted();
  assertEquals(skipped.status, "skipped");
  assertEquals(skipped.getStep("c")!.skipReason, { kind: "dependency" });
  assertEquals(skipped.getStep("d")!.skipReason, { kind: "job_skipped" });
  assertEquals(skipped.steps.every((s) => s.settledByAbort), true);
});

Deno.test("WorkflowRun.reopenAbortedWork: resets settled steps and re-enters their finished jobs", () => {
  const workflow = Workflow.create({
    name: "settled-wf",
    jobs: ["done", "failed", "running", "pending", "clean"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({ name: "x", task: StepTask.model("m", "run") }),
          Step.create({ name: "y", task: StepTask.model("m", "run") }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  // A job whose only settled step was skipped can still have succeeded.
  const done = run.getJob("done")!;
  done.start();
  done.getStep("x")!.succeed();
  done.getStep("y")!.skipUnstarted({ kind: "dependency" });
  done.succeed();
  const failed = run.getJob("failed")!;
  failed.start();
  failed.getStep("x")!.start();
  failed.getStep("x")!.fail(CANCELLED_STEP_ERROR);
  failed.cancelPendingSteps(["y"]);
  failed.fail();
  const running = run.getJob("running")!;
  running.start();
  running.getStep("x")!.succeed();
  running.cancelPendingSteps(["y"]);
  run.getJob("pending")!.cancelPendingSteps(["x"]);
  const clean = run.getJob("clean")!;
  clean.start();
  clean.getStep("x")!.fail("boom");
  clean.getStep("y")!.succeed();
  clean.fail();
  run.suspend();

  run.reopenAbortedWork();

  assertEquals(done.status, "pending");
  assertEquals(done.getStep("x")!.status, "succeeded");
  assertEquals(done.getStep("y")!.status, "pending");
  assertEquals(failed.status, "pending");
  assertEquals(failed.getStep("x")!.status, "failed");
  assertEquals(failed.getStep("y")!.status, "pending");
  assertEquals(running.status, "running");
  assertEquals(running.getStep("y")!.status, "pending");
  assertEquals(run.getJob("pending")!.status, "pending");
  assertEquals(run.getJob("pending")!.getStep("x")!.status, "pending");
  assertEquals(clean.status, "failed");
  assertEquals(clean.getStep("x")!.status, "failed");
  for (const job of run.jobs) {
    assertEquals(job.steps.some((s) => s.settledByAbort), false, job.jobName);
  }
});

Deno.test("WorkflowRun.reopenAbortedWork: re-enters a job the abort ended unknown with an undecided step", () => {
  const workflow = Workflow.create({
    name: "undecided-wf",
    jobs: ["undecided", "interrupted"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({ name: "x", task: StepTask.model("m", "run") }),
          Step.create({ name: "y", task: StepTask.model("m", "run") }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const undecided = run.getJob("undecided")!;
  undecided.start();
  undecided.getStep("x")!.succeed();
  undecided.markUnknown();
  const interrupted = run.getJob("interrupted")!;
  interrupted.start();
  interrupted.getStep("x")!.succeed();
  interrupted.getStep("y")!.markUnknown("interrupted: server_crash");
  interrupted.markUnknown();
  run.suspend();
  assertEquals(undecided.holdsAbortedWork, true);
  assertEquals(interrupted.holdsAbortedWork, false);

  run.reopenAbortedWork();

  assertEquals(undecided.status, "pending");
  assertEquals(undecided.getStep("x")!.status, "succeeded");
  assertEquals(undecided.getStep("y")!.status, "pending");
  assertEquals(interrupted.status, "unknown");
  assertEquals(interrupted.getStep("y")!.status, "unknown");
});

Deno.test("WorkflowRun.reopenAbortedWork: leaves a same-named step in another job alone", () => {
  const workflow = Workflow.create({
    name: "same-name-wf",
    jobs: ["pre", "main"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({ name: "notify", task: StepTask.model("m", "run") }),
        ],
      })
    ),
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const pre = run.getJob("pre")!;
  pre.start();
  pre.getStep("notify")!.succeed();
  pre.succeed();
  const main = run.getJob("main")!;
  main.start();
  main.cancelPendingSteps(["notify"]);
  main.fail();
  run.complete();

  run.reopenAbortedWork();

  assertEquals(pre.status, "succeeded");
  assertEquals(pre.getStep("notify")!.status, "succeeded");
  assertEquals(main.status, "pending");
  assertEquals(main.getStep("notify")!.status, "pending");
});

Deno.test("WorkflowRun.toPersistedData: writes references at value positions only (swamp-club#2171)", () => {
  const workflow = Workflow.create({
    name: "persisted",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
    })],
  });
  const run = WorkflowRun.create(workflow);
  const values = new RunSensitiveValues();
  values.addSecret("true", { vaultName: "v", key: "flag" });
  values.addSecret("Pl41n-s3cret", { vaultName: "v", key: "tok" });
  const sentinel = new VaultSecretBag(values.sentinels).addDataReference({
    vaultName: "v",
    key: "tok",
  }, "inputs");
  run.attachSensitiveValues(values);
  run.captureInputs({ token: `Bearer ${sentinel}`, enabled: true });
  run.start();
  const step = run.getJob("main")!.getStep("s")!;
  step.start();
  step.fail(`rejected ${sentinel}`);

  const persisted = run.toPersistedData();
  const text = JSON.stringify(persisted);
  assertEquals(text.includes("Pl41n-s3cret"), false);
  assertEquals(
    persisted.inputs?.token,
    "Bearer ${{ vault.get('v', 'tok') }}",
  );
  assertEquals(persisted.inputs?.enabled, true);
  assertEquals(persisted.id, run.id);
  assertEquals(persisted.sensitiveFormat, SENSITIVE_FORMAT_VERSION);
  assertEquals(
    (persisted.writtenReferences ?? []).map((r) => r.path.join(".")).sort(),
    [
      "failureReason",
      "inputs.token",
      "jobs.0.steps.0.error",
    ],
  );
});

Deno.test("WorkflowRun.toPersistedData: without a record the stored references are written back unchanged", () => {
  const workflow = Workflow.create({
    name: "carried",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
    })],
  });
  const withRecord = WorkflowRun.create(workflow);
  const values = new RunSensitiveValues();
  values.addSecret("Pl41n-s3cret", { vaultName: "v", key: "tok" });
  withRecord.attachSensitiveValues(values);
  withRecord.captureInputs({ token: "Pl41n-s3cret" });
  const stored = withRecord.toPersistedData();

  // A later process (approve, cancel) loads and saves it without a record.
  const reloaded = WorkflowRun.fromData(stored);
  assertEquals(reloaded.toPersistedData(), stored);
});

const CHILD_REF = {
  workflowId: "11111111-1111-4111-8111-111111111111",
  workflowName: "child",
  runId: "22222222-2222-4222-8222-222222222222",
};

function gateAndNestedRun(): WorkflowRun {
  const run = WorkflowRun.create(
    Workflow.create({
      name: "parent",
      jobs: [
        Job.create({
          name: "a-nested",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child"),
            }),
          ],
        }),
        Job.create({
          name: "b-gate",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
          ],
        }),
      ],
    }),
  );
  run.start();
  run.getJob("a-nested")!.start();
  run.getJob("a-nested")!.getStep("call-child")!.waitForNestedRun(CHILD_REF);
  run.getJob("b-gate")!.start();
  run.getJob("b-gate")!.getStep("gate")!.waitForApproval("Approve");
  run.suspend();
  return run;
}

Deno.test("WorkflowRun: a nested wait is not an approval gate and keeps the run from awaiting resume", () => {
  const run = gateAndNestedRun();
  assertEquals(run.findWaitingApprovalStep(), {
    jobName: "b-gate",
    stepName: "gate",
  });
  assertEquals(run.findNestedWaits().map((w) => w.stepName), ["call-child"]);
  assertEquals(run.findWaitingApprovalSteps(), [
    { jobName: "b-gate", stepName: "gate" },
  ]);
  run.getJob("b-gate")!.getStep("gate")!.succeed();
  assertEquals(run.findWaitingApprovalStep(), undefined);
  assertEquals(run.isAwaitingResume(), false);
  assertEquals(run.toData().awaitingResume, undefined);
});

Deno.test("WorkflowRun.complete: a reject detaches the nested wait, settles its job, and reports the rejected gate", () => {
  const run = gateAndNestedRun();
  const gateJob = run.getJob("b-gate")!;
  gateJob.getStep("gate")!.fail("Approval rejected");
  gateJob.fail();
  run.complete();

  assertEquals(run.status, "failed");
  const step = run.getJob("a-nested")!.getStep("call-child")!;
  assertEquals(step.status, "failed");
  assertEquals(step.detachedNestedRun, true);
  assertEquals(step.settledByAbort, true);
  assertEquals(run.getJob("a-nested")!.status, "failed");
  assertEquals(run.detachedNestedRuns(), [
    { jobName: "a-nested", stepName: "call-child", child: CHILD_REF },
  ]);
  // The run failed because of the gate, not because it ended.
  const data = run.toData();
  assertEquals(data.failedStep, "gate");
  assertEquals(data.failureReason, "Approval rejected");
  run.reopenAbortedWork();
  assertEquals(step.status, "pending");
  assertEquals(step.nestedRun, undefined);
  assertEquals(step.detachedNestedRun, false);
});

Deno.test("WorkflowRun.interrupt: keeps waiting on the nested run, since an interrupted run is recovered", () => {
  const run = gateAndNestedRun();
  run.interrupt("serve restarted");
  assertEquals(run.findNestedWaits().length, 1);
  assertEquals(run.detachedNestedRuns(), []);
});

function cutOffParentAndChild(
  stepStartedAt: Date = new Date(Date.now() - 60_000),
): { parent: WorkflowRun; child: WorkflowRun } {
  const parent = WorkflowRun.create(
    Workflow.create({
      name: "parent",
      jobs: [
        Job.create({
          name: "main",
          steps: [
            Step.create({
              name: "call-child",
              task: StepTask.workflow("child"),
            }),
          ],
        }),
      ],
    }),
  );
  parent.start();
  parent.getJob("main")!.start();
  parent.getJob("main")!.getStep("call-child")!.start(stepStartedAt);
  const child = WorkflowRun.create(createTestWorkflow());
  child.recordParentRun({
    workflowId: parent.workflowId,
    workflowName: parent.workflowName,
    runId: parent.id,
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 1,
    ancestorWorkflowNames: ["parent"],
  });
  child.start();
  const step = parent.getJob("main")!.getStep("call-child")!;
  step.failStoppedByAbort('Nested workflow "child" was cancelled.');
  step.markAllowedFailure();
  parent.interrupt("server_shutdown");
  return { parent, child };
}

Deno.test("WorkflowRun.startedByStepOf: names the step only for a child whose parentRun names the parent", () => {
  const { parent, child } = cutOffParentAndChild();
  assertEquals(child.startedByStepOf(parent), {
    jobName: "main",
    stepName: "call-child",
  });

  const other = cutOffParentAndChild().parent;
  assertEquals(child.startedByStepOf(other), undefined);

  const sameIdOtherWorkflow = WorkflowRun.fromData({
    ...parent.toData(),
    workflowId: "55555555-5555-4555-8555-555555555555",
  });
  assertEquals(child.startedByStepOf(sameIdOtherWorkflow), undefined);

  const broken = WorkflowRun.fromData({
    ...child.toData(),
    parentRun: { runId: parent.id },
  });
  assertEquals(broken.startedByStepOf(parent), undefined);
  assertEquals(
    WorkflowRun.create(createTestWorkflow()).startedByStepOf(parent),
    undefined,
  );
});

Deno.test("WorkflowRun.awaitCutOffNestedRun: the cut-off step waits on its child again, and a recovery keeps the wait", () => {
  const { parent, child } = cutOffParentAndChild();

  assertEquals(parent.awaitCutOffNestedRun(child), true);

  const step = parent.getJob("main")!.getStep("call-child")!;
  assertEquals(step.status, "waiting_approval");
  assertEquals(step.isNestedWait, true);
  assertEquals(step.error, undefined);
  assertEquals(step.allowedFailure, false);
  assertEquals(step.stoppedByAbort, false);
  assertEquals(parent.findNestedWaits(), [{
    jobName: "main",
    stepName: "call-child",
    link: {
      kind: "valid",
      ref: {
        workflowId: child.workflowId,
        workflowName: child.workflowName,
        runId: child.id,
      },
    },
  }]);

  parent.resetUnknownStepsForRecovery();
  const recovered = WorkflowRun.fromData(parent.toData());
  assertEquals(recovered.getJob("main")!.status, "pending");
  assertEquals(recovered.findNestedWaits().length, 1);
  assertEquals(recovered.unknownSteps(), []);
});

Deno.test("WorkflowRun.awaitCutOffNestedRun: leaves the step alone unless the run is interrupted, the step unknown and the child of this attempt", () => {
  const running = cutOffParentAndChild();
  const notInterrupted = WorkflowRun.fromData({
    ...running.parent.toData(),
    status: "cancelled",
  });
  assertEquals(notInterrupted.awaitCutOffNestedRun(running.child), false);

  const settled = cutOffParentAndChild();
  settled.parent.getJob("main")!.getStep("call-child")!.fail("failed");
  assertEquals(settled.parent.awaitCutOffNestedRun(settled.child), false);
  assertEquals(
    settled.parent.getJob("main")!.getStep("call-child")!.status,
    "failed",
  );

  const earlier = cutOffParentAndChild(new Date(Date.now() + 60_000));
  assertEquals(earlier.parent.awaitCutOffNestedRun(earlier.child), false);
  assertEquals(
    earlier.parent.getJob("main")!.getStep("call-child")!.status,
    "unknown",
  );

  const stranger = cutOffParentAndChild();
  assertEquals(
    stranger.parent.awaitCutOffNestedRun(cutOffParentAndChild().child),
    false,
  );
});

Deno.test("WorkflowRun.parentRun: round-trips, and a malformed link is kept as written", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.recordParentRun({
    workflowId: "33333333-3333-4333-8333-333333333333",
    workflowName: "@acme/parent",
    runId: "44444444-4444-4444-8444-444444444444",
    jobName: "main",
    stepName: "call-child",
    nestingDepth: 2,
    ancestorWorkflowNames: ["root", "@acme/parent"],
  });
  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.parentRun, run.parentRun);

  const raw = { runId: "../../etc", nestingDepth: 99 };
  const broken = WorkflowRun.fromData({ ...run.toData(), parentRun: raw });
  assertEquals(broken.parentRun, { kind: "broken", raw });
  assertEquals(broken.toData().parentRun, raw);
});

Deno.test("WorkflowRun.inheritedPlacement: round-trips, and a record written before it reads as none", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  assertEquals(run.toData().inheritedPlacement, undefined);
  const inherited = {
    fields: { target: "w-a", labels: { fleet: "web" }, queueTimeout: 30 },
    affinityKey: "44444444-4444-4444-8444-444444444444",
    source: { workflowName: "caddy", jobName: "install", stepName: "sudo" },
  };
  run.recordInheritedPlacement(inherited);
  inherited.fields.labels.fleet = "changed";

  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.inheritedPlacement, {
    ...inherited,
    fields: { ...inherited.fields, labels: { fleet: "web" } },
  });

  const older = run.toData();
  delete older.inheritedPlacement;
  assertEquals(WorkflowRun.fromData(older).inheritedPlacement, undefined);
});

const WAIT_NOW = new Date("2026-01-01T00:00:00.000Z");
const VERDICT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};

function waitingStep(): { step: StepRun; wait: SignalWait } {
  const step = StepRun.pending("review");
  step.start();
  const wait = SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW);
  step.waitForSignal(wait);
  return { step, wait };
}

const RUN_OF_WAIT = {
  workflowId: "wf-1",
  runId: "00000000-0000-4000-8000-000000000001",
};

function acceptedOutcome(
  wait: SignalWait,
  payload: Record<string, unknown>,
  at: Date = WAIT_NOW,
): Extract<WaitOutcome, { kind: "accepted" }> {
  return {
    kind: "accepted",
    waitId: wait.id,
    ...RUN_OF_WAIT,
    deadline: wait.deadline.toISOString(),
    settledAt: at.toISOString(),
    receipt: {
      id: crypto.randomUUID(),
      waitId: wait.id,
      receivedAt: at.toISOString(),
      submittedBy: "ada",
    },
    payload,
  };
}

function unsignalledOutcome(
  wait: SignalWait,
  kind: "timed_out" | "cancelled",
): WaitOutcome {
  return {
    kind,
    waitId: wait.id,
    ...RUN_OF_WAIT,
    deadline: wait.deadline.toISOString(),
    settledAt: new Date(wait.deadline.getTime() + 1).toISOString(),
  };
}

Deno.test("StepRun.waitForSignal: the step waits, holds the wait, and round-trips", () => {
  const { step, wait } = waitingStep();

  assertEquals(step.status, "waiting_signal");
  assertEquals(step.isSignalWait, true);
  assertEquals(step.isNestedWait, false);
  assertEquals(step.signalWait?.id, wait.id);

  const loaded = StepRun.fromData(step.toData());
  assertEquals(loaded.status, "waiting_signal");
  assertEquals(loaded.signalWait?.equals(wait), true);
  assertEquals(loaded.toData(), step.toData());
});

Deno.test("StepRun: a step stored as waiting by an earlier build is a signal wait too", () => {
  const { step, wait } = waitingStep();
  const earlier = StepRun.fromData({ ...step.toData(), status: "waiting" });

  assertEquals(earlier.status, "waiting");
  assertEquals(earlier.isSignalWait, true);
  assertEquals(earlier.toData().status, "waiting");
  assertEquals(
    earlier.applyWaitOutcome(acceptedOutcome(wait, { verdict: "ship" })),
    true,
  );
  assertEquals(earlier.status, "succeeded");
});

Deno.test("StepRun.applyWaitOutcome: an accepted signal succeeds the step with its payload and receipt", () => {
  const { step, wait } = waitingStep();
  const outcome = acceptedOutcome(
    wait,
    { verdict: "ship" },
    new Date(WAIT_NOW.getTime() + 1000),
  );

  assertEquals(step.applyWaitOutcome(outcome), true);

  assertEquals(step.status, "succeeded");
  assertEquals(step.isSignalWait, false);
  assertEquals(step.output, {
    type: "wait_for_signal",
    payload: { verdict: "ship" },
    signal: outcome.receipt,
  });
  assertEquals(step.signalWait?.receipt, outcome.receipt);
  assertEquals(StepRun.fromData(step.toData()).toData(), step.toData());
});

Deno.test("StepRun.applyWaitOutcome: a signal held as pending keeps the mark on the wait's receipt and not in the step's output", () => {
  const { step, wait } = waitingStep();
  const outcome = acceptedOutcome(
    wait,
    { verdict: "ship" },
    new Date(WAIT_NOW.getTime() + 1000),
  );
  const held = {
    ...outcome,
    receipt: { ...outcome.receipt, heldAsPending: true as const },
  };

  assertEquals(step.applyWaitOutcome(held), true);

  assertEquals(step.output, {
    type: "wait_for_signal",
    payload: { verdict: "ship" },
    signal: outcome.receipt,
  });
  assertEquals(step.signalWait?.receipt, held.receipt);
  assertEquals(
    StepRun.fromData(step.toData()).signalWait?.receipt,
    held.receipt,
  );
});

Deno.test("StepRun.applyWaitOutcome: an outcome whose payload the captured schema refuses is not applied", () => {
  const { step, wait } = waitingStep();
  const before = step.toData();

  // The record is read from a store other writers can reach.
  for (
    const payload of [
      { verdict: "maybe" },
      { verdict: "ship", extra: true },
      { verdict: "ship", constructor: {} },
    ]
  ) {
    assertEquals(step.applyWaitOutcome(acceptedOutcome(wait, payload)), false);
    assertEquals(step.toData(), before);
  }
  assertEquals(
    step.applyWaitOutcome(acceptedOutcome(wait, { verdict: "fix" })),
    true,
  );
});

Deno.test("StepRun.applyWaitOutcome: an outcome of another wait is not applied", () => {
  const { step } = waitingStep();
  const other = SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW);
  const before = step.toData();

  assertEquals(
    step.applyWaitOutcome(acceptedOutcome(other, { verdict: "ship" })),
    false,
  );
  assertEquals(
    step.applyWaitOutcome(unsignalledOutcome(other, "timed_out")),
    false,
  );
  // A receipt written for another wait is refused under the right key too.
  const forged = acceptedOutcome(step.signalWait!, { verdict: "ship" });
  forged.receipt.waitId = other.id;
  assertEquals(step.applyWaitOutcome(forged), false);
  assertEquals(step.toData(), before);
});

Deno.test("StepRun.applyWaitOutcome: a timeout fails the step with wait_timeout", () => {
  const { step, wait } = waitingStep();

  assertEquals(
    step.applyWaitOutcome(unsignalledOutcome(wait, "timed_out")),
    true,
  );

  assertEquals(step.status, "failed");
  assertEquals(step.error, WAIT_TIMEOUT_STEP_ERROR);
  assertEquals(step.settledByAbort, false);
  assertEquals(step.signalWait?.id, wait.id);
});

Deno.test("StepRun.applyWaitOutcome: a cancel fails the step as cancelled", () => {
  const { step, wait } = waitingStep();

  assertEquals(
    step.applyWaitOutcome(unsignalledOutcome(wait, "cancelled")),
    true,
  );

  assertEquals(step.status, "failed");
  assertEquals(step.error, CANCELLED_STEP_ERROR);
  assertEquals(step.settledByAbort, true);
});

Deno.test("StepRun.applyWaitOutcome: a step that is not waiting takes no outcome", () => {
  const never = StepRun.pending("review");
  const { step: cancelled, wait } = waitingStep();
  cancelled.cancelOpenWait();
  const { step: settled, wait: settledWait } = waitingStep();
  settled.applyWaitOutcome(acceptedOutcome(settledWait, { verdict: "ship" }));

  for (
    const [step, of] of [
      [never, wait],
      [cancelled, wait],
      [settled, settledWait],
    ] as const
  ) {
    const before = step.toData();
    assertEquals(
      step.applyWaitOutcome(acceptedOutcome(of, { verdict: "fix" })),
      false,
    );
    assertEquals(step.toData(), before);
  }
});

Deno.test("StepRun: a waiting step whose stored wait cannot be read fails as unreadable, not as a timeout", () => {
  const { step, wait } = waitingStep();
  const broken = StepRun.fromData({ ...step.toData(), wait: { kind: "?" } });

  assertEquals(broken.status, "waiting_signal");
  assertEquals(broken.signalWait, undefined);
  assertEquals(broken.toData().wait, { kind: "?" });
  assertEquals(
    broken.applyWaitOutcome(acceptedOutcome(wait, { verdict: "ship" })),
    false,
  );
  assertEquals(
    broken.applyWaitOutcome(unsignalledOutcome(wait, "timed_out")),
    false,
  );
  assertEquals(broken.status, "waiting_signal");
  assertEquals(broken.failUnreadableWait(), true);
  assertEquals(broken.status, "failed");
  assertEquals(broken.error, WAIT_UNREADABLE_STEP_ERROR);
});

Deno.test("StepRun.failUnreadableWait: leaves a step with a readable wait, or no wait, alone", () => {
  const { step } = waitingStep();
  assertEquals(step.failUnreadableWait(), false);
  assertEquals(step.status, "waiting_signal");

  const pending = StepRun.pending("other");
  assertEquals(pending.failUnreadableWait(), false);
  assertEquals(pending.status, "pending");

  const { step: signalled, wait } = waitingStep();
  signalled.applyWaitOutcome(acceptedOutcome(wait, { verdict: "ship" }));
  assertEquals(signalled.failUnreadableWait(), false);
  assertEquals(signalled.status, "succeeded");
});

Deno.test("StepRun.failUnusableOutcome: fails a waiting step as unreadable and leaves any other status alone", () => {
  const { step } = waitingStep();
  assertEquals(step.failUnusableOutcome(), true);
  assertEquals(step.status, "failed");
  assertEquals(step.error, WAIT_UNREADABLE_STEP_ERROR);

  const pending = StepRun.pending("other");
  assertEquals(pending.failUnusableOutcome(), false);
  assertEquals(pending.status, "pending");
});

Deno.test("StepRun.cancelOpenWait: fails a waiting step as cancelled and leaves any other status alone", () => {
  const { step } = waitingStep();
  step.cancelOpenWait();
  assertEquals(step.status, "failed");
  assertEquals(step.error, CANCELLED_STEP_ERROR);
  assertEquals(step.settledByAbort, true);

  const gate = StepRun.pending("gate");
  gate.waitForApproval("ok?");
  gate.cancelOpenWait();
  assertEquals(gate.status, "waiting_approval");

  const { step: signalled, wait } = waitingStep();
  signalled.applyWaitOutcome(acceptedOutcome(wait, { verdict: "ship" }));
  signalled.cancelOpenWait();
  assertEquals(signalled.status, "succeeded");
});

Deno.test("StepRun.cancelUndecidedApproval: leaves a step waiting for a signal alone", () => {
  const { step } = waitingStep();
  step.cancelUndecidedApproval();
  assertEquals(step.status, "waiting_signal");
});

Deno.test("StepRun.resetToPending: clears the wait, so a retry opens a new one", () => {
  const { step, wait } = waitingStep();
  step.applyWaitOutcome(unsignalledOutcome(wait, "timed_out"));

  step.resetToPending();

  assertEquals(step.status, "pending");
  assertEquals(step.signalWait, undefined);
  assertEquals(step.toData().wait, undefined);
});

function signalAndGateRun(): WorkflowRun {
  const run = WorkflowRun.create(
    Workflow.create({
      name: "release",
      jobs: [
        Job.create({
          name: "a-review",
          steps: [
            Step.create({
              name: "review",
              task: StepTask.waitForSignal(60, VERDICT_SCHEMA),
            }),
          ],
        }),
        Job.create({
          name: "b-gate",
          steps: [
            Step.create({
              name: "gate",
              task: StepTask.manualApproval("Approve"),
            }),
          ],
        }),
      ],
    }),
  );
  run.start();
  run.getJob("a-review")!.start();
  const review = run.getJob("a-review")!.getStep("review")!;
  review.start();
  review.waitForSignal(SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW));
  run.getJob("b-gate")!.start();
  run.getJob("b-gate")!.getStep("gate")!.waitForApproval("Approve");
  run.suspend();
  return run;
}

Deno.test("WorkflowRun: a signal wait is not an approval gate and keeps the run from awaiting resume", () => {
  const run = signalAndGateRun();
  const review = run.getJob("a-review")!.getStep("review")!;

  assertEquals(run.findWaitingApprovalStep(), {
    jobName: "b-gate",
    stepName: "gate",
  });
  assertEquals(
    run.findSignalWaits().map((w) => [w.jobName, w.stepName, w.wait?.id]),
    [["a-review", "review", review.signalWait?.id]],
  );
  assertEquals(run.findNestedWaits(), []);

  run.getJob("b-gate")!.getStep("gate")!.succeed();
  assertEquals(run.isAwaitingResume(), false);
  assertEquals(run.toData().awaitingResume, undefined);

  review.applyWaitOutcome(
    acceptedOutcome(review.signalWait!, { verdict: "ship" }),
  );
  assertEquals(run.findSignalWaits(), []);
  assertEquals(run.isAwaitingResume(), true);
  assertEquals(run.toData().awaitingResume, true);
});

Deno.test("WorkflowRun.findOpenSignalWait: a wait past its deadline is not open, but still keeps the run from awaiting resume", () => {
  const run = signalAndGateRun();
  run.getJob("b-gate")!.getStep("gate")!.succeed();
  const wait = run.getJob("a-review")!.getStep("review")!.signalWait!;

  assertEquals(run.findOpenSignalWait(WAIT_NOW)?.wait.id, wait.id);
  const late = new Date(wait.deadline.getTime() + 1);
  assertEquals(run.findOpenSignalWait(late), undefined);
  assertEquals(run.findSignalWaits().length, 1);
  assertEquals(run.isAwaitingResume(), false);
});

Deno.test("JobRun.getStatus: a forEach template with an iteration waiting for a signal reads as running", () => {
  const job = JobRun.pending("release", ["review-eu", "review-us"]);
  job.registerForEachExpansion("review", ["review-eu", "review-us"]);
  job.getStep("review-eu")!.succeed();
  job.getStep("review-us")!.waitForSignal(
    SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW),
  );

  assertEquals(job.getStatus("review"), "running");
});

Deno.test("JobRun.settleNotResumed: a job with a step waiting for a signal is unknown, not succeeded", () => {
  const job = JobRun.pending("release", ["done", "review"]);
  job.start();
  job.getStep("done")!.succeed();
  job.getStep("review")!.waitForSignal(
    SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW),
  );

  job.settleNotResumed();

  assertEquals(job.status, "unknown");
});

Deno.test("WorkflowRun.recordTriggeringPrincipal: survives a save and load, and is absent unless recorded", () => {
  const run = WorkflowRun.create(createTestWorkflow(), {}, "user:bot");
  assertEquals(run.toData().triggeringPrincipal, undefined);
  const principal = {
    kind: "user" as const,
    id: "bot",
    tokenBinding: {
      name: "ci",
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:bot",
    },
    membership: {
      localGroups: ["bots"],
      idpGroups: ["ci"],
      collectives: ["acme"],
    },
  };
  run.recordTriggeringPrincipal(principal);
  const loaded = WorkflowRun.fromData(run.toData());
  assertEquals(loaded.triggeringPrincipal, principal);
  assertEquals(loaded.toData().triggeringPrincipal, principal);
});

Deno.test("WorkflowRun.recordAllowedVaults: survives a save and load, and is absent unless recorded", () => {
  const run = WorkflowRun.create(createTestWorkflow(), {});
  assertEquals(run.allowedVaults, undefined);
  assertEquals(run.toData().allowedVaults, undefined);
  assertEquals(WorkflowRun.fromData(run.toData()).allowedVaults, undefined);
  run.recordAllowedVaults(new Set(["prod", "shared"]));
  const loaded = WorkflowRun.fromData(run.toData());
  assertEquals(loaded.allowedVaults, ["prod", "shared"]);
  assertEquals(loaded.toData().allowedVaults, ["prod", "shared"]);
  // An empty list is a list that allows nothing, not an absent one.
  const none = WorkflowRun.create(createTestWorkflow(), {});
  none.recordAllowedVaults([]);
  assertEquals(WorkflowRun.fromData(none.toData()).allowedVaults, []);
});

function succeededRun(): WorkflowRun {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  for (const job of run.jobs) {
    job.start();
    for (const step of job.steps) {
      step.start();
      step.succeed();
    }
    job.succeed();
  }
  run.complete();
  return run;
}

const REFUSED_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

Deno.test("WorkflowRun.failStepsNamingRefusedData: fails the steps naming a refused version, their job, and a succeeded run", () => {
  const run = succeededRun();
  const step2 = run.getJob("job1")!.getStep("step2")!;
  step2.addDataArtifact({
    dataId: REFUSED_ID,
    name: "state",
    version: 2,
    tags: {},
  });
  // The same data at a version that landed is not refused.
  run.getJob("job2")!.getStep("step3")!.addDataArtifact({
    dataId: REFUSED_ID,
    name: "state",
    version: 1,
    tags: {},
  });

  const failed = run.failStepsNamingRefusedData(
    [{ dataId: REFUSED_ID, version: 2 }],
    "refused",
  );

  assertEquals(failed.map((step) => step.stepName), ["step2"]);
  assertEquals(step2.status, "failed");
  assertEquals(step2.error, "refused");
  assertEquals(run.getJob("job1")!.status, "failed");
  assertEquals(run.getJob("job2")!.status, "succeeded");
  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.failStepsNamingRefusedData: a run naming no refused version is unchanged; a report artifact fails the run", () => {
  const run = succeededRun();
  assertEquals(
    run.failStepsNamingRefusedData([{ dataId: REFUSED_ID, version: 1 }], "x"),
    [],
  );
  assertEquals(run.status, "succeeded");

  run.addWorkflowDataArtifact({
    dataId: REFUSED_ID,
    name: "report",
    version: 1,
    tags: {},
  });
  assertEquals(
    run.failStepsNamingRefusedData([{ dataId: REFUSED_ID, version: 1 }], "x"),
    [],
  );
  assertEquals(run.status, "failed");
});

Deno.test("WorkflowRun.failStepsNamingRefusedData: a step that already failed keeps its own error", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start();
  const step = run.getJob("job1")!.getStep("step1")!;
  step.start();
  step.addDataArtifact({ dataId: REFUSED_ID, name: "s", version: 1, tags: {} });
  step.fail("the method failed");

  assertEquals(
    run.failStepsNamingRefusedData([{ dataId: REFUSED_ID, version: 1 }], "x"),
    [],
  );
  assertEquals(step.error, "the method failed");
});

Deno.test("WorkflowRun.toPersistedData: a typed run writes its inputs map in the written inputs' coordinates, exact at each reference, and a later process keeps it (typed-secrets 4.4)", () => {
  const workflow = Workflow.create({
    name: "typed-inputs",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "s", task: StepTask.model("m", "run") })],
    })],
  });
  const run = WorkflowRun.create(workflow);
  const values = new RunSensitiveValues(
    undefined,
    new SecretBagRegistry(),
  );
  const bag = new VaultSecretBag(values.sentinels);
  const a = bag.addSecret({ vaultName: "v", key: "a" }, "inputs.token");
  const b = bag.addSecret({ vaultName: "v", key: "b" }, "inputs.token");
  run.attachSensitiveValues(values);
  const token = `x ${a} y ${b} ${"${{ env.X }}"}`;
  run.captureInputs({ token, plain: "data" });
  run.captureInputsProvenance(
    ProvenanceMap.authored().withRanges("token", [
      [2, 2 + a.length],
      [5 + a.length, 5 + a.length + b.length],
    ]).withWholeData("plain"),
  );
  const persisted = run.toPersistedData();
  const refA = vaultReferenceText({ vaultName: "v", key: "a" });
  const refB = vaultReferenceText({ vaultName: "v", key: "b" });
  assertEquals(
    persisted.inputs?.token,
    `x ${refA} y ${refB} ${"${{ env.X }}"}`,
  );
  const map = ProvenanceMap.fromData(persisted.persistedInputsProvenance!);
  assertEquals(map.rangesAt("token"), [
    [2, 2 + refA.length],
    [5 + refA.length, 5 + refA.length + refB.length],
  ]);
  assertEquals(map.isWholeDataAt("plain"), true);
  const written = persisted.inputs!.token as string;
  assertEquals(
    map.overlapsData("token", written.lastIndexOf("${{"), written.length),
    false,
  );
  assertEquals(
    ProvenanceMap.fromData(persisted.inputsProvenance!).rangesAt("token"),
    [[2, 2 + a.length], [5 + a.length, 5 + a.length + b.length]],
  );
  const reloaded = WorkflowRun.fromData(persisted);
  assertEquals(reloaded.persistedInputsProvenance?.toData(), map.toData());
  assertEquals(reloaded.toPersistedData(), persisted);
  const unmapped = WorkflowRun.create(workflow);
  unmapped.attachSensitiveValues(values);
  unmapped.captureInputs({ token });
  assertEquals(unmapped.toPersistedData().persistedInputsProvenance, undefined);
});

Deno.test("WorkflowRun.unknownStepsIfOrphaned: names what interruptOrphaned then unknownSteps would, for every step, job and run status, and changes nothing (swamp-club#3882)", () => {
  const base = WorkflowRun.create(createTestWorkflow()).toData();
  const stepStates = [
    "pending",
    "running",
    "succeeded",
    "failed",
    "stopped",
    "unknown",
    "skipped",
  ] as const;
  const jobStates = ["running", "succeeded", "failed"] as const;
  const runStates = [
    "pending",
    "running",
    "succeeded",
    "failed",
    "interrupted",
    "cancelled",
  ] as const;
  let checked = 0;
  for (const runStatus of runStates) {
    for (const job1 of jobStates) {
      for (const job2 of jobStates) {
        for (const s1 of stepStates) {
          for (const s2 of stepStates) {
            for (const s3 of stepStates) {
              const step = (
                data: (typeof base.jobs)[number]["steps"][number],
                state: (typeof stepStates)[number],
              ) => ({
                ...data,
                status: state === "stopped" ? "failed" as const : state,
                ...(state === "stopped" ? { stoppedByAbort: true } : {}),
              });
              const data = {
                ...base,
                status: runStatus,
                jobs: [
                  {
                    ...base.jobs[0],
                    status: job1,
                    steps: [
                      step(base.jobs[0].steps[0], s1),
                      step(base.jobs[0].steps[1], s2),
                    ],
                  },
                  {
                    ...base.jobs[1],
                    status: job2,
                    steps: [step(base.jobs[1].steps[0], s3)],
                  },
                ],
              };
              const run = WorkflowRun.fromData(data);
              const before = JSON.stringify(run.toData());
              const named = run.unknownStepsIfOrphaned([]);
              assertEquals(JSON.stringify(run.toData()), before);
              const orphaned = WorkflowRun.fromData(data);
              orphaned.interruptOrphaned("owner_process_dead", []);
              assertEquals(
                named,
                orphaned.unknownSteps(),
                `${runStatus} ${job1}/${job2} ${s1},${s2},${s3}`,
              );
              checked++;
            }
          }
        }
      }
    }
  }
  assertEquals(checked, 6 * 9 * 343);
});

// --- Run-record probe, fleet fan-out baseline (swamp-club#4271) ---
//
// Fan-out stores its plan on the job run. These pin what a binary built
// from this schema does with a stored job run carrying a field it does not
// know: it reads the run, and drops the field when it writes the run back.

function storedRunWithUnknownJobField(): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workflowName: "fleet",
    status: "failed",
    jobs: [{
      jobName: "patch",
      status: "failed",
      fanOut: {
        planned: [{ worker: "host-a", disposition: "dispatch" }],
      },
      steps: [{ stepName: "apply", status: "failed", error: "boom" }],
    }],
  };
}

Deno.test("WorkflowRun.fromData: a stored job run with an unknown optional field is read, not refused", () => {
  const data = storedRunWithUnknownJobField();
  const run = WorkflowRun.fromData(
    data as Parameters<typeof WorkflowRun.fromData>[0],
  );
  assertEquals(run.status, "failed");
  assertEquals(run.jobs.map((job) => job.jobName), ["patch"]);
  assertEquals(run.getJob("patch")?.getStep("apply")?.error, "boom");
});

Deno.test("WorkflowRun.toData: an unknown job-run field read from a stored run is dropped when the run is written back", () => {
  const data = storedRunWithUnknownJobField();
  const run = WorkflowRun.fromData(
    data as Parameters<typeof WorkflowRun.fromData>[0],
  );
  const job = run.toData().jobs[0] as Record<string, unknown>;
  assertEquals("fanOut" in job, false);
  assertEquals(job.jobName, "patch");
});

Deno.test("JobRun.fromData: an unknown optional field is read and dropped, not refused", () => {
  const job = JobRun.fromData(
    {
      jobName: "patch",
      status: "succeeded",
      fanOut: { planned: [] },
      steps: [],
    } as Parameters<typeof JobRun.fromData>[0],
  );
  assertEquals(job.status, "succeeded");
  assertEquals("fanOut" in (job.toData() as Record<string, unknown>), false);
});

Deno.test("isGuardedRunRecord: a run serve drives or one holding a decision is guarded; a member's undecided run is not (swamp-club#4290)", () => {
  const step = (fields: Record<string, unknown> = {}) => ({
    stepName: "gate",
    status: "succeeded",
    ...fields,
  });
  const run = (
    fields: Record<string, unknown> = {},
    steps = [step()],
  ) =>
    ({
      jobs: [{ jobName: "main", status: "running", steps }],
      ...fields,
    }) as unknown as Parameters<typeof isGuardedRunRecord>[0];
  assertEquals(isGuardedRunRecord(run()), false);
  assertEquals(isGuardedRunRecord(run({}, [])), false);
  assertEquals(isGuardedRunRecord(run({ instanceId: "node" })), true);
  assertEquals(
    isGuardedRunRecord(run({ triggeringPrincipal: { kind: "user" } })),
    true,
  );
  assertEquals(
    isGuardedRunRecord(
      run({}, [
        step(),
        step({
          approvalDecision: {
            approved: false,
            decidedAt: "2026-11-02T00:00:00.000Z",
          },
        }),
      ]),
    ),
    true,
  );
});

function plannedFanOut() {
  return {
    kind: "planned" as const,
    members: [
      {
        worker: "host-b",
        instanceUuid: "uuid-b",
        disposition: "waiting" as const,
        reason: "disconnected" as const,
      },
      {
        worker: "host-a",
        instanceUuid: "uuid-a",
        disposition: "dispatch" as const,
      },
      {
        worker: "host-c",
        instanceUuid: "uuid-c",
        disposition: "skipped" as const,
        reason: "draining" as const,
      },
    ],
    plannedLanes: 2,
    maxFailures: 0,
  };
}

Deno.test("JobRun.recordFanOutPlan: records members with their batch and one lane per laned member in batch order", () => {
  const job = JobRun.pending("patch", ["apply", "verify"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  const plan = job.fanOutPlan!;
  assertEquals(plan.plannedLanes, 2);
  assertEquals(plan.maxFailures, 0);
  assertEquals(plan.batches, [["host-a"], ["host-b"]]);
  assertEquals(plan.members, [
    {
      worker: "host-b",
      instanceUuid: "uuid-b",
      disposition: "waiting",
      reason: "disconnected",
      batch: 1,
    },
    {
      worker: "host-a",
      instanceUuid: "uuid-a",
      disposition: "dispatch",
      batch: 0,
    },
    {
      worker: "host-c",
      instanceUuid: "uuid-c",
      disposition: "skipped",
      reason: "draining",
    },
  ]);
  assertEquals(
    plan.lanes.map((lane) => [lane.name, lane.worker, lane.instanceUuid]),
    [
      ["patch[host-a]", "host-a", "uuid-a"],
      ["patch[host-b]", "host-b", "uuid-b"],
    ],
  );
  assertEquals(
    job.toData().fanOutPlan?.lanes.map((lane) => lane.steps),
    [[], []],
  );
});

Deno.test("JobRun.recordFanOutPlan: a second plan is refused", () => {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a", "host-b"]]);
  assertThrows(
    () => job.recordFanOutPlan(plannedFanOut(), [["host-a", "host-b"]]),
    Error,
    "already holds a fan-out plan",
  );
});

Deno.test("JobRun.recordFanOutPlan: a worker listed twice, among members or across batches, is refused", () => {
  const twice = plannedFanOut();
  const duplicated = {
    ...twice,
    members: [...twice.members, { ...twice.members[1] }],
  };
  assertThrows(
    () =>
      JobRun.pending("patch", ["apply"]).recordFanOutPlan(duplicated, [[
        "host-a",
        "host-b",
      ]]),
    Error,
    "lists 'host-a' more than once",
  );
  assertThrows(
    () =>
      JobRun.pending("patch", ["apply"]).recordFanOutPlan(plannedFanOut(), [
        ["host-a"],
        ["host-a", "host-b"],
      ]),
    Error,
    "lists 'host-a' in more than one batch",
  );
});

Deno.test("JobRun.recordFanOutPlan: a laned member missing from every batch is refused", () => {
  const job = JobRun.pending("patch", ["apply"]);
  assertThrows(
    () => job.recordFanOutPlan(plannedFanOut(), [["host-a"]]),
    Error,
    "has lane 'host-b' in no batch",
  );
  assertEquals(job.fanOutPlan, undefined);
});

Deno.test("JobRun: a recorded fan-out plan round-trips through toData and fromData", () => {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  const data = job.toData();
  const again = JobRun.fromData(JSON.parse(JSON.stringify(data)));
  assertEquals(
    JSON.parse(JSON.stringify(again.toData())),
    JSON.parse(JSON.stringify(data)),
  );
  assertEquals(again.fanOutPlan?.lanes[1].worker, "host-b");
});

Deno.test("JobRun: a fan-out snapshot recorded with the plan round-trips beside it, outside the plan", () => {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]], {
    selector: { labels: { fleet: "web" } },
    workers: [{
      name: "host-a",
      labels: { fleet: "web" },
      platform: "linux",
      arch: "x86_64",
    }],
  });
  const data = JSON.parse(JSON.stringify(job.toData()));
  assertEquals("selector" in data.fanOutPlan, false);
  const again = JobRun.fromData(data);
  assertEquals(again.fanOutSnapshot?.selector, { labels: { fleet: "web" } });
  assertEquals(JSON.parse(JSON.stringify(again.toData())), data);
});

Deno.test("JobRun: a job run recorded before fan-out plans loads and saves without the key", () => {
  const stored = {
    jobName: "plain",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    steps: [{ stepName: "apply", status: "succeeded" }],
  };
  const job = JobRun.fromData(stored as Parameters<typeof JobRun.fromData>[0]);
  assertEquals(job.fanOutPlan, undefined);
  const written = JSON.parse(JSON.stringify(job.toData()));
  assertEquals("fanOutPlan" in written, false);
  assertEquals(
    JSON.parse(JSON.stringify(JobRun.fromData(written).toData())),
    written,
  );
});

Deno.test("WorkflowRun: records the client that started it and round-trips it", () => {
  const run = WorkflowRun.create(
    createGatedWorkflow(),
    {},
    "user:alice",
    "api",
    "integration:ops-slack",
  );
  assertEquals(run.client, "integration:ops-slack");
  const data = run.toData();
  assertEquals(data.client, "integration:ops-slack");
  assertEquals(WorkflowRun.fromData(data).client, "integration:ops-slack");
});

Deno.test("WorkflowRun: a run with no client writes no client key, and an older record loads", () => {
  const data = WorkflowRun.create(createGatedWorkflow()).toData();
  assertEquals("client" in data, false);
  assertEquals(WorkflowRun.fromData(data).client, undefined);
});

Deno.test("WorkflowRun: a gate decision round-trips the client behind it", () => {
  const run = WorkflowRun.create(createGatedWorkflow());
  const step = run.getJob("main")!.getStep("gate-a")!;
  step.recordApprovalDecision({
    approved: true,
    decidedBy: "user:bob",
    client: "direct:cli",
    decidedAt: new Date().toISOString(),
  });
  const loaded = WorkflowRun.fromData(run.toData());
  assertEquals(
    loaded.getJob("main")!.getStep("gate-a")!.approvalDecision?.client,
    "direct:cli",
  );
});

Deno.test("WorkflowRun: records the username serve gave for the initiator and round-trips it", () => {
  const run = WorkflowRun.create(
    createGatedWorkflow(),
    {},
    "user:0f3a-sub",
    "api",
    "direct:cli",
    undefined,
    { initiatedByUsername: "alice" },
  );
  assertEquals(run.initiatedByUsername, "alice");
  const data = run.toData();
  assertEquals(data.initiatedBy, "user:0f3a-sub");
  assertEquals(data.initiatedByUsername, "alice");
  assertEquals(WorkflowRun.fromData(data).initiatedByUsername, "alice");
});

Deno.test("WorkflowRun: a run with no initiator username writes no key, and an older record loads", () => {
  const data = WorkflowRun.create(createGatedWorkflow(), {}, "user:bob")
    .toData();
  assertEquals("initiatedByUsername" in data, false);
  assertEquals(WorkflowRun.fromData(data).initiatedByUsername, undefined);
});

Deno.test("WorkflowRun: a gate decision round-trips the username of who decided it", () => {
  const run = WorkflowRun.create(createGatedWorkflow());
  const step = run.getJob("main")!.getStep("gate-a")!;
  step.recordApprovalDecision({
    approved: true,
    decidedBy: "user:0f3a-sub",
    decidedByUsername: "bob",
    decidedAt: new Date().toISOString(),
  });
  const loaded = WorkflowRun.fromData(run.toData());
  const decision = loaded.getJob("main")!.getStep("gate-a")!.approvalDecision;
  assertEquals(decision?.decidedBy, "user:0f3a-sub");
  assertEquals(decision?.decidedByUsername, "bob");
});

Deno.test("WorkflowRun: an unfamiliar client value still loads, so a record never fails on it", () => {
  const data = {
    ...WorkflowRun.create(createGatedWorkflow()).toData(),
    client: "future-kind:thing",
  };
  assertEquals(WorkflowRun.fromData(data).client, "future-kind:thing");
});

Deno.test("JobRun.expandLanes: replaces the authored step records with lane records that carry no forEach template", () => {
  const job = JobRun.pending("patch", ["apply", "verify"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  job.expandLanes(["apply[host-a]", "verify[host-a]", "apply[host-b]"]);
  assertEquals(
    job.steps.map((step) => [step.stepName, step.status, step.forEachTemplate]),
    [
      ["apply[host-a]", "pending", undefined],
      ["verify[host-a]", "pending", undefined],
      ["apply[host-b]", "pending", undefined],
    ],
  );
  assertEquals(job.getStatus("apply"), undefined);
});

Deno.test("JobRun.expandLanes: refused without a plan, or once a step has left pending", () => {
  assertThrows(
    () => JobRun.pending("patch", ["apply"]).expandLanes(["apply[host-a]"]),
    Error,
    "has no fan-out plan",
  );
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a", "host-b"]]);
  job.getStep("apply")!.start();
  assertThrows(
    () => job.expandLanes(["apply[host-a]"]),
    Error,
    "step 'apply' is already running",
  );
});

Deno.test("JobRun.laneView: a lane reads its own steps' status and guard skips, never another lane's", () => {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a", "host-b"]]);
  job.expandLanes(["apply[host-a]", "apply[host-b]"]);
  job.getStep("apply[host-a]")!.start();
  job.getStep("apply[host-a]")!.succeed();
  job.getStep("apply[host-b]")!.skip({ kind: "guarded" });
  const a = job.laneView((step) => `${step}[host-a]`);
  const b = job.laneView((step) => `${step}[host-b]`);
  assertEquals(a.getStatus("apply"), "succeeded");
  assertEquals(a.skippedByGuard("apply"), false);
  assertEquals(b.getStatus("apply"), "skipped");
  assertEquals(b.skippedByGuard("apply"), true);
  assertEquals(a.getStatus("verify"), undefined);
});

Deno.test("JobRun: a stored lane record holding step records is refused", () => {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a", "host-b"]]);
  const data = JSON.parse(JSON.stringify(job.toData()));
  data.fanOutPlan.lanes[0].steps = [{ stepName: "apply", status: "succeeded" }];
  assertThrows(() => JobRun.fromData(data));
});

function haltedJob(): JobRun {
  const job = JobRun.pending("patch", ["apply"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  job.expandLanes(["apply[host-a]", "apply[host-b]"]);
  job.start();
  job.getStep("apply[host-a]")!.start();
  job.getStep("apply[host-a]")!.fail("boom");
  return job;
}

Deno.test("JobRun.haltFanOut: holds the unstarted lanes, records the halt and fails the job together", () => {
  const job = haltedJob();
  const halt = {
    batch: 1,
    maxFailures: 0,
    failed: ["host-a"],
    held: ["host-b"],
  };
  job.haltFanOut(halt, ["apply[host-b]"]);
  const held = job.getStep("apply[host-b]")!;
  assertEquals(held.status, "skipped");
  assertEquals(held.skipReason, { kind: "job_skipped" });
  assertEquals(held.settledByAbort, true);
  assertEquals(job.status, "failed");
  assertEquals(job.fanOutHalts, [halt]);
  const data = job.toData();
  assertEquals(data.fanOutHalts, [halt]);
  assertEquals(JobRun.fromData(data).fanOutHalts, [halt]);
});

Deno.test("JobRun.haltFanOut: refuses to hold a step that started, and changes nothing", () => {
  const job = haltedJob();
  assertThrows(
    () =>
      job.haltFanOut(
        { batch: 1, maxFailures: 0, failed: ["host-a"], held: ["host-a"] },
        ["apply[host-b]", "apply[host-a]"],
      ),
    Error,
    "cannot hold step 'apply[host-a]'",
  );
  assertEquals(job.getStep("apply[host-b]")!.status, "pending");
  assertEquals(job.fanOutHalts, []);
  assertEquals(job.status, "running");
});

Deno.test("JobRun.haltFanOut: a job without a fan-out plan cannot halt", () => {
  const job = JobRun.pending("patch", ["apply"]);
  assertThrows(
    () =>
      job.haltFanOut(
        { batch: 0, maxFailures: 0, failed: [], held: ["host-a"] },
        [],
      ),
    Error,
    "has no fan-out plan",
  );
});

function gatedJob(): JobRun {
  const job = JobRun.pending("patch", ["apply", "verify"]);
  job.recordFanOutPlan(plannedFanOut(), [["host-a"], ["host-b"]]);
  job.expandLanes(
    ["apply[host-a]", "verify[host-a]", "apply[host-b]", "verify[host-b]"],
    ["patch[approve-plan]", "patch[approve-canary]"],
  );
  job.start();
  return job;
}

Deno.test("JobRun.expandLanes: adds the gate records, pending, beside the lanes", () => {
  const job = gatedJob();
  assertEquals(job.steps.map((step) => [step.stepName, step.status]), [
    ["patch[approve-plan]", "pending"],
    ["patch[approve-canary]", "pending"],
    ["apply[host-a]", "pending"],
    ["verify[host-a]", "pending"],
    ["apply[host-b]", "pending"],
    ["verify[host-b]", "pending"],
  ]);
});

Deno.test("JobRun.rejectFanOutGate: records the rejection, holds every lane still to run and fails the job together", () => {
  const job = gatedJob();
  job.getStep("patch[approve-plan]")!.recordApprovalDecision({
    approved: true,
    decidedAt: new Date().toISOString(),
  });
  job.getStep("patch[approve-plan]")!.succeed();
  for (const name of ["apply[host-a]", "verify[host-a]"]) {
    job.getStep(name)!.start();
    job.getStep(name)!.succeed();
  }
  job.getStep("patch[approve-canary]")!.waitForApproval("go?", 60);
  const decidedAt = new Date().toISOString();
  const held = job.rejectFanOutGate(
    "patch[approve-canary]",
    {
      approved: false,
      reason: "canary looks off",
      decidedBy: "ops",
      decidedAt,
    },
    "canary looks off",
  );
  assertEquals(held, ["host-b"]);
  const gate = job.getStep("patch[approve-canary]")!;
  assertEquals(gate.status, "failed");
  assertEquals(gate.approvalDecision?.approved, false);
  assertEquals(gate.approvalDecision?.decidedBy, "ops");
  for (const name of ["apply[host-b]", "verify[host-b]"]) {
    const step = job.getStep(name)!;
    assertEquals(step.status, "skipped");
    assertEquals(step.skipReason, { kind: "job_skipped" });
    assertEquals(step.settledByAbort, true);
  }
  assertEquals(job.getStep("apply[host-a]")!.status, "succeeded");
  assertEquals(job.status, "failed");
  assertEquals(job.getStep("patch[approve-plan]")!.status, "succeeded");
  // the failed gate is the record of the rejection
  assertEquals("fanOutHalts" in job.toData(), false);
});

Deno.test("JobRun.rejectFanOutGate: rejecting the plan gate holds the canary gate it never reached", () => {
  const job = gatedJob();
  job.getStep("patch[approve-plan]")!.waitForApproval("go?");
  const held = job.rejectFanOutGate(
    "patch[approve-plan]",
    { approved: false, decidedAt: new Date().toISOString() },
    "no",
  );
  assertEquals(held, ["host-a", "host-b"]);
  const canary = job.getStep("patch[approve-canary]")!;
  assertEquals(canary.status, "skipped");
  assertEquals(canary.settledByAbort, true);
  assertEquals(job.steps.some((step) => step.status === "pending"), false);
});

Deno.test("JobRun.rejectFanOutGate: refuses a gate that is not waiting or not a gate, and changes nothing", () => {
  const job = gatedJob();
  const decision = { approved: false, decidedAt: new Date().toISOString() };
  assertThrows(
    () => job.rejectFanOutGate("patch[approve-plan]", decision, "no"),
    Error,
    "is not waiting for a decision",
  );
  job.getStep("apply[host-a]")!.waitForApproval("x");
  assertThrows(
    () => job.rejectFanOutGate("apply[host-a]", decision, "no"),
    Error,
    "is not an approval gate",
  );
  assertEquals(job.getStep("apply[host-b]")!.status, "pending");
  assertEquals(job.status, "running");
});

Deno.test("JobRun.holdUnreachedFanOutGates: holds a pending gate, leaves decided gates and lanes, records no halt and keeps the job status", () => {
  const job = gatedJob();
  job.getStep("patch[approve-plan]")!.recordApprovalDecision({
    approved: true,
    decidedAt: new Date().toISOString(),
  });
  job.getStep("patch[approve-plan]")!.succeed();
  for (const name of ["apply[host-a]", "verify[host-a]"]) {
    job.getStep(name)!.start();
    job.getStep(name)!.fail("boom");
  }
  job.getStep("apply[host-b]")!.fail("offline");
  job.getStep("verify[host-b]")!.fail("offline");
  job.fail();
  const held = job.holdUnreachedFanOutGates();
  assertEquals(held, ["patch[approve-canary]"]);
  const canary = job.getStep("patch[approve-canary]")!;
  assertEquals(canary.status, "skipped");
  assertEquals(canary.skipReason, { kind: "job_skipped" });
  assertEquals(canary.settledByAbort, true);
  assertEquals(job.getStep("patch[approve-plan]")!.status, "succeeded");
  assertEquals(job.getStep("apply[host-b]")!.status, "failed");
  assertEquals(job.status, "failed");
  assertEquals("fanOutHalts" in job.toData(), false);
});

Deno.test("JobRun.holdUnreachedFanOutGates: leaves a waiting gate and a pending lane step, and holds nothing", () => {
  const job = gatedJob();
  job.getStep("patch[approve-plan]")!.waitForApproval("go?");
  job.getStep("patch[approve-canary]")!.recordApprovalDecision({
    approved: true,
    decidedAt: new Date().toISOString(),
  });
  job.getStep("patch[approve-canary]")!.succeed();
  assertEquals(job.holdUnreachedFanOutGates(), []);
  assertEquals(
    job.getStep("patch[approve-plan]")!.status,
    "waiting_approval",
  );
  assertEquals(job.getStep("apply[host-b]")!.status, "pending");
  assertEquals(job.status, "running");
});

Deno.test("JobRun.holdUnreachedFanOutGates: a job without a fan-out plan cannot hold gates", () => {
  const job = JobRun.pending("patch", ["apply"]);
  assertThrows(
    () => job.holdUnreachedFanOutGates(),
    Error,
    "has no fan-out plan",
  );
});

Deno.test("JobRun.toData: a job that never halted writes no fanOutHalts key", () => {
  const job = haltedJob();
  assertEquals("fanOutHalts" in job.toData(), false);
});

Deno.test("WorkflowRun.toData: names the input leaves the display view masks as a literal, never a vault value", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  const values = new RunSensitiveValues();
  values.addSecret("vault-held-value", { vaultName: "v", key: "k" });
  run.attachSensitiveValues(values);
  run.captureInputs({
    token: "typed-in-token",
    creds: { user: "bob", password: "typed-in-token" },
    list: ["plain", "typed-in-token"],
    fromVault: "vault-held-value",
  });
  values.addDisplayLiteral("typed-in-token");

  const data = run.toData();
  assertEquals(data.displayMaskedInputPaths, [
    ["token"],
    ["creds", "password"],
    ["list", "1"],
  ]);
  assertEquals(
    JSON.stringify(data.displayMaskedInputPaths).includes("typed-in"),
    false,
  );
});

Deno.test("WorkflowRun.attachSensitiveValues: a stored run masks the inputs its record names again", () => {
  const original = WorkflowRun.create(createTestWorkflow());
  const first = new RunSensitiveValues();
  original.attachSensitiveValues(first);
  original.captureInputs({
    token: "typed-in-token",
    creds: { user: "bob", password: "typed-in-pass" },
  });
  first.addDisplayLiteral("typed-in-token");
  first.addDisplayLiteral("typed-in-pass");

  const reloaded = WorkflowRun.fromData(original.toData());
  assertEquals(reloaded.maskedInputs(), reloaded.inputs);
  reloaded.attachSensitiveValues(new RunSensitiveValues());
  assertEquals(reloaded.maskedInputs(), {
    token: "***",
    creds: { user: "bob", password: "***" },
  });
  assertEquals(reloaded.toData().displayMaskedInputPaths, [
    ["token"],
    ["creds", "password"],
  ]);
});

Deno.test("WorkflowRun.attachSensitiveValues: a stored path never reaches a prototype or a missing input", () => {
  const data = WorkflowRun.create(createTestWorkflow()).toData();
  const run = WorkflowRun.fromData({
    ...data,
    inputs: { token: "typed-in-token" },
    displayMaskedInputPaths: [["__proto__", "polluted"], ["missing"], [
      "token",
      "deeper",
    ]],
  });
  const values = new RunSensitiveValues();
  run.attachSensitiveValues(values);
  assertEquals(values.maskedForDisplay("typed-in-token"), "typed-in-token");
});

function parkableRun(): WorkflowRun {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(Deno.pid, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  return run;
}

const PARKER = { instanceId: "serve-a", pid: 4242, host: "h", eventSeq: 9 };

Deno.test("WorkflowRun.park: stops a run between steps with nothing unknown and stamps it continuable", () => {
  const run = parkableRun();
  const at = new Date("2026-11-16T12:00:00Z");

  run.park(PARKER, at);

  assertEquals(run.status, "interrupted");
  assertEquals(run.tags["interrupt_reason"], SERVER_RESTART_REASON);
  assertEquals(run.unknownSteps(), []);
  assertEquals(run.jobs[0].status, "running");
  assertEquals(run.jobs[1].status, "pending");
  assertEquals(run.continuableSince, at);
  assert(run.isParked);
  assertEquals(run.parker, PARKER);
});

Deno.test("WorkflowRun.park: refuses a run with a step still running", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(Deno.pid, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();

  assertThrows(() => run.park(PARKER, new Date()), Error, "is running");
  assertEquals(run.status, "running");
});

Deno.test("WorkflowRun.park: refuses a run that is not running", () => {
  const run = parkableRun();
  run.suspend();

  assertThrows(() => run.park(PARKER, new Date()), Error, "suspended");
});

Deno.test("WorkflowRun.isParked: a run interrupted with a step cut off is not parked", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(Deno.pid, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.interrupt(SERVER_RESTART_REASON);

  assertEquals(run.isParked, false);
  assertEquals(run.parker, undefined);
});

Deno.test("WorkflowRun.park: the parked record round-trips, parker included", () => {
  const run = parkableRun();
  run.park(PARKER, new Date());

  const restored = WorkflowRun.fromData(run.toData());

  assert(restored.isParked);
  assertEquals(restored.parker, PARKER);
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: continuing a parked run leaves the repeat count as it was", () => {
  const run = parkableRun();
  run.park(PARKER, new Date());

  run.resetUnknownStepsForRecovery({ holder: "serve:b", at: new Date() });

  assertEquals(run.autoContinuation?.count, 0);
  assertEquals(run.autoContinuation?.resetSteps, []);
  assertEquals(run.status, "suspended");
});

Deno.test("WorkflowRun.resetUnknownStepsForRecovery: an interruption that cut a step off still counts", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  run.start(Deno.pid, "serve-a");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.interrupt("server_shutdown");
  run.markContinuable(new Date());

  run.resetUnknownStepsForRecovery({ holder: "serve:b", at: new Date() });

  assertEquals(run.autoContinuation?.count, 1);
});

function twoWaitRun(): WorkflowRun {
  return WorkflowRun.create(Workflow.create({
    name: "woken",
    jobs: [
      Job.create({
        name: "main",
        steps: ["first", "second"].map((name) =>
          Step.create({
            name,
            task: StepTask.waitForSignal(60, VERDICT_SCHEMA),
          })
        ),
      }),
    ],
  }));
}

function wake(
  run: WorkflowRun,
  stepName: string,
  chain?: { id: string; depth: number },
  receivedAt: Date = WAIT_NOW,
): void {
  const step = run.getJob("main")!.getStep(stepName)!;
  step.start();
  const wait = SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW);
  step.waitForSignal(wait);
  const outcome = acceptedOutcome(wait, { verdict: "ship" }, receivedAt);
  assertEquals(
    step.applyWaitOutcome({
      ...outcome,
      receipt: { ...outcome.receipt, ...(chain ? { chain } : {}) },
    }),
    true,
  );
}

function completedAt(
  run: WorkflowRun,
  times: Record<string, string>,
): WorkflowRun {
  const data = run.toData();
  for (const job of data.jobs) {
    for (const step of job.steps) {
      const at = times[step.stepName];
      if (at !== undefined) step.completedAt = at;
    }
  }
  return WorkflowRun.fromData(data);
}

const CHAIN = { id: "behavior-1:v3", depth: 2 };

Deno.test("WorkflowRun.wokenChain: undefined until a signal settles a wait", () => {
  const run = twoWaitRun();
  assertEquals(run.wokenChain(), undefined);
  const step = run.getJob("main")!.getStep("first")!;
  step.start();
  const wait = SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW);
  step.waitForSignal(wait);
  assertEquals(run.wokenChain(), undefined);
});

Deno.test("WorkflowRun.wokenChain: a lifecycle signal's chain, and none after a person's", () => {
  const lifecycle = twoWaitRun();
  wake(lifecycle, "first", CHAIN);
  assertEquals(lifecycle.wokenChain(), { chain: CHAIN });

  const person = twoWaitRun();
  wake(person, "first");
  assertEquals(person.wokenChain(), {});
});

Deno.test("WorkflowRun.wokenChain: the wait settled last decides, by when it settled, not when its signal arrived", () => {
  const run = twoWaitRun();
  // the lifecycle signal was held before the person's arrived, and taken after
  wake(run, "first", undefined, new Date("2026-01-01T00:00:20.000Z"));
  wake(run, "second", CHAIN, new Date("2026-01-01T00:00:05.000Z"));
  const later = completedAt(run, {
    first: "2026-01-01T00:00:21.000Z",
    second: "2026-01-01T00:00:30.000Z",
  });
  assertEquals(later.wokenChain(), { chain: CHAIN });

  const earlier = completedAt(run, {
    first: "2026-01-01T00:00:40.000Z",
    second: "2026-01-01T00:00:30.000Z",
  });
  assertEquals(earlier.wokenChain(), {});
});

Deno.test("WorkflowRun.wokenChain: a timed-out wait after a wake leaves its chain", () => {
  const run = twoWaitRun();
  wake(run, "first", CHAIN);
  const step = run.getJob("main")!.getStep("second")!;
  step.start();
  const wait = SignalWait.open(VERDICT_SCHEMA, 60, WAIT_NOW);
  step.waitForSignal(wait);
  assertEquals(
    step.applyWaitOutcome(unsignalledOutcome(wait, "timed_out")),
    true,
  );
  assertEquals(run.wokenChain(), { chain: CHAIN });
});

Deno.test("WorkflowRun.wokenChain: survives the run's stored form", () => {
  const run = twoWaitRun();
  wake(run, "first", CHAIN);
  assertEquals(WorkflowRun.fromData(run.toData()).wokenChain(), {
    chain: CHAIN,
  });
});

Deno.test("WorkflowRun.wokenChain: a nested run carries its inherited chain, through its stored form, until a wake of its own", () => {
  const run = twoWaitRun();
  run.recordInheritedChain({ chain: CHAIN });
  assertEquals(run.wokenChain(), { chain: CHAIN });
  const stored = WorkflowRun.fromData(run.toData());
  assertEquals(stored.wokenChain(), { chain: CHAIN });

  wake(stored, "first");
  assertEquals(stored.wokenChain(), {});

  const cleared = twoWaitRun();
  cleared.recordInheritedChain({});
  assertEquals(WorkflowRun.fromData(cleared.toData()).wokenChain(), {});
});

Deno.test("WorkflowRun.wokenChain: a stored chain out of these limits reads as none rather than making the run unreadable", () => {
  for (
    const bad of [{ id: "c".repeat(300), depth: 1 }, { id: "c", depth: 0 }]
  ) {
    const run = twoWaitRun();
    wake(run, "first", CHAIN);
    const data = run.toData() as unknown as Record<string, unknown>;
    data.inheritedChain = { chain: bad };
    const job = (data.jobs as { steps: Record<string, unknown>[] }[])[0];
    const wait = job.steps[0].wait as {
      receipt: Record<string, unknown>;
    };
    wait.receipt.chain = bad;
    const stored = WorkflowRun.fromData(
      data as unknown as ReturnType<WorkflowRun["toData"]>,
    );
    assertEquals(stored.wokenChain(), {});
  }
  const unwoken = twoWaitRun().toData() as unknown as Record<string, unknown>;
  unwoken.inheritedChain = "not-an-object";
  assertEquals(
    WorkflowRun.fromData(
      unwoken as unknown as ReturnType<WorkflowRun["toData"]>,
    ).wokenChain(),
    undefined,
  );
});

function settleNested(
  run: WorkflowRun,
  stepName: string,
  chain?: { id: string; depth: number },
): void {
  const step = run.getJob("main")!.getStep(stepName)!;
  step.start();
  step.recordNestedWake(chain ? { chain } : {});
  step.succeed();
}

Deno.test("WorkflowRun.latestWake: a nested child's wake recorded on a settled step counts, through the stored form", () => {
  const lifecycle = twoWaitRun();
  settleNested(lifecycle, "first", CHAIN);
  assertEquals(lifecycle.latestWake(), { chain: CHAIN });
  assertEquals(WorkflowRun.fromData(lifecycle.toData()).wokenChain(), {
    chain: CHAIN,
  });

  const person = twoWaitRun();
  person.recordInheritedChain({ chain: CHAIN });
  settleNested(person, "first");
  assertEquals(WorkflowRun.fromData(person.toData()).wokenChain(), {});

  const unsettled = twoWaitRun();
  unsettled.getJob("main")!.getStep("first")!.recordNestedWake({
    chain: CHAIN,
  });
  assertEquals(unsettled.latestWake(), undefined);
});

Deno.test("WorkflowRun.latestWake: a nested wake and the run's own wait, whichever step settled last decides, the later step on a tie", () => {
  const run = twoWaitRun();
  settleNested(run, "first", CHAIN);
  wake(run, "second");
  const at = (first: string, second: string) =>
    completedAt(run, {
      first: `2026-01-01T00:00:${first}.000Z`,
      second: `2026-01-01T00:00:${second}.000Z`,
    }).wokenChain();
  assertEquals(at("20", "10"), { chain: CHAIN });
  assertEquals(at("20", "30"), {});
  assertEquals(at("20", "20"), {});

  const nestedLast = twoWaitRun();
  wake(nestedLast, "first");
  settleNested(nestedLast, "second", CHAIN);
  assertEquals(
    completedAt(nestedLast, {
      first: "2026-01-01T00:00:20.000Z",
      second: "2026-01-01T00:00:20.000Z",
    }).wokenChain(),
    { chain: CHAIN },
  );
});

Deno.test("WorkflowRun.latestWake: never the chain the run inherited from its parent", () => {
  const run = twoWaitRun();
  run.recordInheritedChain({ chain: CHAIN });
  assertEquals(run.latestWake(), undefined);
  assertEquals(run.wokenChain(), { chain: CHAIN });
});

Deno.test("StepRun.resetToPending: a retried nested step forgets its child's wake", () => {
  const run = twoWaitRun();
  settleNested(run, "first", CHAIN);
  const step = run.getJob("main")!.getStep("first")!;
  step.resetToPending();
  assertEquals(step.nestedWake, undefined);
  assertEquals(run.latestWake(), undefined);
});

Deno.test("StepRun.fromData: a malformed nested wake reads as none, and its chain out of these limits as cleared", () => {
  const run = twoWaitRun();
  run.recordInheritedChain({ chain: CHAIN });
  settleNested(run, "first", CHAIN);
  const data = run.toData() as unknown as Record<string, unknown>;
  const step = (data.jobs as { steps: Record<string, unknown>[] }[])[0]
    .steps[0];

  step.nestedWake = { chain: { id: "c", depth: 0 } };
  const outOfLimits = WorkflowRun.fromData(
    data as unknown as ReturnType<WorkflowRun["toData"]>,
  );
  assertEquals(outOfLimits.wokenChain(), {});

  step.nestedWake = "not-an-object";
  const malformed = WorkflowRun.fromData(
    data as unknown as ReturnType<WorkflowRun["toData"]>,
  );
  assertEquals(malformed.latestWake(), undefined);
  assertEquals(malformed.wokenChain(), { chain: CHAIN });
});

Deno.test("WorkflowRun: approval receipts survive serialization and gate reset", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  const receipt = {
    key: "decision-1",
    principal: "user:alice",
    jobName: "job1",
    stepName: "step1",
    suspendedAt: "2026-01-01T00:00:00.000Z",
    decision: {
      approved: true,
      decidedBy: "user:alice",
      decidedAt: "2026-01-01T00:01:00.000Z",
    },
  };
  run.addApprovalReceipt(receipt);
  run.getJob("job1")?.getStep("step1")?.resetToPending();
  const restored = WorkflowRun.fromData(run.toData());
  assertEquals(restored.approvalReceipts, [receipt]);
  assertEquals(
    restored.findApprovalReceipt(
      "decision-1",
      "user:alice",
      "step1",
      "2026-01-01T00:00:00.000Z",
      "job1",
    ),
    receipt,
  );
  assertEquals(
    restored.findApprovalReceipt(
      "decision-1",
      "user:bob",
      "step1",
      "2026-01-01T00:00:00.000Z",
    ),
    undefined,
  );
  assertEquals(
    restored.findApprovalReceipt(
      "decision-1",
      "user:alice",
      "step1",
      "2026-01-02T00:00:00.000Z",
    ),
    undefined,
  );
  const read = restored.approvalReceipts;
  read[0].decision.decidedBy = "changed";
  assertEquals(restored.approvalReceipts, [receipt]);
});

Deno.test("WorkflowRun.findApprovalReceipt: an unnamed job cannot choose between matching receipts", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  const base = {
    key: "key-1",
    principal: "user:alice",
    stepName: "gate",
    suspendedAt: "2026-01-01T00:00:00.000Z",
    decision: { approved: true, decidedAt: "2026-01-01T00:01:00.000Z" },
  };
  run.addApprovalReceipt({ ...base, jobName: "one" });
  run.addApprovalReceipt({ ...base, jobName: "two" });
  assertEquals(
    run.findApprovalReceipt(
      base.key,
      base.principal,
      base.stepName,
      base.suspendedAt,
    ),
    "ambiguous",
  );
  assertEquals(
    run.findApprovalReceipt(
      base.key,
      base.principal,
      base.stepName,
      base.suspendedAt,
      "two",
    ),
    { ...base, jobName: "two" },
  );
});

Deno.test("WorkflowRun: the item a signal started the run for round-trips, and a run without one records none", () => {
  const run = WorkflowRun.create(createTestWorkflow());
  assertEquals(run.toData().signalItem, undefined);
  run.recordSignalItem({ key: "pr-opened", scopeHash: "0a1b2c" });
  const back = WorkflowRun.fromData(run.toData());
  assertEquals(back.signalItem, { key: "pr-opened", scopeHash: "0a1b2c" });
});

function waitingBesideCutOff(): WorkflowRun {
  const step = (name: string) =>
    Step.create({ name, task: StepTask.manualApproval("ok?") });
  const run = WorkflowRun.create(Workflow.create({
    name: "waiting-wf",
    jobs: [
      Job.create({ name: "main", steps: [step("slow")] }),
      Job.create({ name: "gate", steps: [step("approve")] }),
    ],
  }));
  run.start(1, "serve-a");
  for (const job of run.jobs) {
    job.start();
    job.steps[0].start();
  }
  run.jobs[1].steps[0].waitForApproval("ok?");
  run.suspend();
  run.jobs[0].steps[0].failStoppedByAbort("aborted");
  run.jobs[0].fail();
  return run;
}

Deno.test("WorkflowRun.holdsCutOffStep: a step the abort stopped or left running counts, one that failed by itself does not", () => {
  const run = waitingBesideCutOff();
  assertEquals(run.holdsCutOffStep, true);
  const slow = run.jobs[0].steps[0];
  slow.fail("its own error");
  const own = run.toData();
  own.jobs[0].steps[0].stoppedByAbort = undefined;
  assertEquals(WorkflowRun.fromData(own).holdsCutOffStep, false);
  own.jobs[0].steps[0].status = "running";
  assertEquals(WorkflowRun.fromData(own).holdsCutOffStep, true);
});

for (const by of ["serve", "an operator"] as const) {
  Deno.test(`WorkflowRun.resetUnknownStepsForRecovery: a run ${by} recovers beside its own wait is suspended as before it was cut off`, () => {
    const run = waitingBesideCutOff();
    run.interrupt("server_shutdown");
    assertEquals(run.unknownSteps(), ["slow"]);
    assertEquals(run.holdsOwnWait, true);

    run.resetUnknownStepsForRecovery(
      by === "serve" ? { holder: "serve:a", at: new Date() } : undefined,
    );

    const stored = WorkflowRun.fromData(run.toData());
    assertEquals(stored.status, "suspended");
    assertEquals(stored.jobs[0].steps[0].status, "pending");
    assertEquals(stored.jobs[1].steps[0].status, "waiting_approval");
    assertEquals(stored.awaitsResumeAfterRecovery, false);
    assertEquals(stored.awaitsAutomaticContinuation, false);
  });
}
