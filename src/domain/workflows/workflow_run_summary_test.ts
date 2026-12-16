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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl } from "@std/path";
import {
  boundIndexedInputs,
  boundSummaryInputs,
  INDEXED_INPUT_MAX_BYTES,
  INDEXED_INPUTS_MAX_BYTES,
  parseWorkflowRunSummary,
} from "./workflow_run_summary.ts";
import { WorkflowRun } from "./workflow_run.ts";

Deno.test("parseWorkflowRunSummary: projects the displayed fields", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    tags: { env: "prod" },
    inputs: { region: "us-east-1" },
  });

  assertEquals(summary.id, "run-1");
  assertEquals(summary.workflowId, "wf-1");
  assertEquals(summary.workflowName, "deploy");
  assertEquals(summary.status, "succeeded");
  assertEquals(summary.startedAt?.toISOString(), "2026-01-01T00:00:00.000Z");
  assertEquals(summary.completedAt?.toISOString(), "2026-01-01T00:01:00.000Z");
  assertEquals(summary.tags, { env: "prod" });
  assertEquals(summary.inputs, { region: "us-east-1" });
});

Deno.test("parseWorkflowRunSummary: defaults tags and inputs to empty objects", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "running",
  });

  assertEquals(summary.tags, {});
  assertEquals(summary.inputs, {});
  assertEquals(summary.startedAt, undefined);
  assertEquals(summary.completedAt, undefined);
});

Deno.test("parseWorkflowRunSummary: never retains the heavy jobs/output subtree", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    jobs: [
      {
        jobName: "job1",
        status: "succeeded",
        steps: [
          { stepName: "step1", status: "succeeded", output: "x".repeat(10000) },
        ],
      },
    ],
    workflowDataArtifacts: [{ some: "artifact" }],
  });

  assert(!("jobs" in summary), "summary must not carry jobs");
  assert(!("output" in summary), "summary must not carry output");
  assert(
    !("workflowDataArtifacts" in summary),
    "summary must not carry data artifacts",
  );
  const allowedKeys = new Set([
    "id",
    "workflowId",
    "workflowName",
    "status",
    "startedAt",
    "completedAt",
    "tags",
    "inputs",
    "instanceId",
    "triggerSource",
    "failedStep",
    "failureReason",
    "approvalRejected",
    "stepProgress",
    "awaitingResume",
    "parentRun",
    "waitingOnRun",
    "waitsOnlyOnNestedRuns",
    "startKeyLookup",
  ]);
  for (const key of Object.keys(summary)) {
    assert(allowedKeys.has(key), `unexpected key "${key}" on summary`);
  }
});

Deno.test("parseWorkflowRunSummary: succeeds even when the jobs subtree is malformed", () => {
  // A record whose heavy subtree would fail full WorkflowRunSchema validation
  // (jobs is not an array; step status is not a valid enum) must still yield a
  // usable summary — proving the summary path does NOT reconstruct the
  // aggregate via WorkflowRun.fromData.
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    jobs: "totally-not-an-array",
  });

  assertEquals(summary.id, "run-1");
  assertEquals(summary.status, "succeeded");
});

Deno.test("parseWorkflowRunSummary: projects instanceId, triggerSource, and failure fields", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "failed",
    startedAt: "2026-01-01T00:00:00.000Z",
    instanceId: "inst-abc",
    triggerSource: "schedule",
    failedStep: "build",
    failureReason: "exit code 1",
    stepProgress: { completed: 2, total: 5 },
    awaitingResume: true,
  });

  assertEquals(summary.awaitingResume, true);
  assertEquals(summary.instanceId, "inst-abc");
  assertEquals(summary.triggerSource, "schedule");
  assertEquals(summary.failedStep, "build");
  assertEquals(summary.failureReason, "exit code 1");
  assertEquals(summary.stepProgress, { completed: 2, total: 5 });
});

Deno.test("parseWorkflowRunSummary: new fields default to undefined when absent", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
  });

  assertEquals(summary.instanceId, undefined);
  assertEquals(summary.triggerSource, undefined);
  assertEquals(summary.failedStep, undefined);
  assertEquals(summary.failureReason, undefined);
  assertEquals(summary.stepProgress, undefined);
  assertEquals(summary.awaitingResume, undefined);
});

Deno.test("parseWorkflowRunSummary: rejects records missing required identity fields", () => {
  assertThrows(() =>
    parseWorkflowRunSummary({
      workflowId: "wf-1",
      workflowName: "deploy",
      status: "succeeded",
    })
  );
});

// oom guard: yaml scalars are sliced strings pinning the source buffer, so a
// projection that stops detaching them keeps every run file alive; runs in a
// child so the heap cap is isolated
Deno.test("parseWorkflowRunSummary: does not retain the parsed source buffer (OOM guard)", async () => {
  const summaryModule = import.meta.resolve("./workflow_run_summary.ts");
  const denoConfig = fromFileUrl(import.meta.resolve("../../../deno.json"));

  // retained source buffers dwarf what detached summaries need, so a tight
  // old-space cap passes when detached and OOMs when not
  const child = `
    import { parse as parseYaml } from "@std/yaml";
    import { parseWorkflowRunSummary } from ${JSON.stringify(summaryModule)};
    const summaries = [];
    for (let i = 0; i < 6000; i++) {
      const source = [
        "id: run-" + i,
        "workflowId: wf-1",
        "workflowName: deploy",
        "status: succeeded",
        "startedAt: '2026-01-01T00:00:00.000Z'",
        "jobs: '" + "x".repeat(80000) + "'",
        "tags: {}",
      ].join("\\n") + "\\n";
      summaries.push(parseWorkflowRunSummary(parseYaml(source)));
    }
    if (summaries.length !== 6000) throw new Error("unexpected count");
    console.log("RETENTION_OK");
  `;

  const command = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--config",
      denoConfig,
      "--v8-flags=--max-old-space-size=128",
      "-",
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const process = command.spawn();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(child));
  await writer.close();
  const { code, stdout } = await process.output();
  const out = new TextDecoder().decode(stdout);

  assertEquals(
    code,
    0,
    "child OOMed or errored — summary projection likely retains parsed source buffers",
  );
  assert(out.includes("RETENTION_OK"), "child did not complete the loop");
});

Deno.test("parseWorkflowRunSummary: derives awaitingResume for a legacy approved run", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "suspended",
    jobs: [{
      jobName: "main",
      steps: [
        { stepName: "gate", status: "succeeded" },
        { stepName: "deploy", status: "pending" },
      ],
    }],
  });

  assertEquals(summary.awaitingResume, true);
});

Deno.test("parseWorkflowRunSummary: a legacy run still waiting at a gate is not awaiting resume", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "suspended",
    jobs: [{
      jobName: "main",
      steps: [
        { stepName: "gate", status: "waiting_approval" },
        { stepName: "deploy", status: "pending" },
      ],
    }],
  });

  assertEquals(summary.awaitingResume, undefined);
});

Deno.test("parseWorkflowRunSummary: only a suspended run can be awaiting resume", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
    jobs: [{
      jobName: "main",
      steps: [{ stepName: "gate", status: "succeeded" }],
    }],
  });

  assertEquals(summary.awaitingResume, undefined);
});

Deno.test("parseWorkflowRunSummary: reads the nested run links (swamp-club#2736)", () => {
  const parentRun = {
    workflowId: "11111111-1111-4111-8111-111111111111",
    workflowName: "parent",
    runId: "22222222-2222-4222-8222-222222222222",
    jobName: "main",
    stepName: "run-child",
    nestingDepth: 1,
    ancestorWorkflowNames: ["parent"],
  };
  const child = {
    workflowId: "33333333-3333-4333-8333-333333333333",
    workflowName: "child",
    runId: "44444444-4444-4444-8444-444444444444",
  };
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "middle",
    status: "suspended",
    parentRun,
    jobs: [{
      jobName: "main",
      status: "running",
      steps: [{
        stepName: "run-grandchild",
        status: "waiting_approval",
        nestedRun: child,
      }],
    }],
  });
  assertEquals(summary.parentRun, parentRun);
  assertEquals(summary.waitingOnRun, [child]);
  assertEquals(summary.waitsOnlyOnNestedRuns, true);
  // A nested wait is not a decided gate: the run is not awaiting a resume
  // until its child finishes, which is derived elsewhere.
  assertEquals(summary.awaitingResume, undefined);
});

Deno.test("parseWorkflowRunSummary: a gate beside a nested wait, and malformed links, are not nested-only", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "parent",
    status: "suspended",
    parentRun: { runId: "../escape" },
    jobs: [{
      jobName: "main",
      status: "running",
      steps: [
        { stepName: "gate", status: "waiting_approval" },
        {
          stepName: "run-child",
          status: "waiting_approval",
          nestedRun: { runId: "not-a-uuid" },
        },
      ],
    }],
  });
  assertEquals(summary.parentRun, undefined);
  assertEquals(summary.waitingOnRun, undefined);
  assertEquals(summary.waitsOnlyOnNestedRuns, undefined);
});

function suspendedRecord(steps: unknown[]): Record<string, unknown> {
  return {
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "release",
    status: "suspended",
    jobs: [{ jobName: "release", status: "running", steps }],
  };
}

Deno.test("parseWorkflowRunSummary: a run suspended only on a signal wait is not awaiting resume", () => {
  const summary = parseWorkflowRunSummary(suspendedRecord([
    { stepName: "review", status: "waiting", wait: { kind: "signal" } },
    { stepName: "ship", status: "pending" },
  ]));

  assertEquals(summary.awaitingResume, undefined);
});

Deno.test("parseWorkflowRunSummary: a run whose signal wait settled is awaiting resume", () => {
  const summary = parseWorkflowRunSummary(suspendedRecord([
    { stepName: "review", status: "succeeded", wait: { kind: "signal" } },
    { stepName: "ship", status: "pending" },
  ]));

  assertEquals(summary.awaitingResume, true);
});

Deno.test("parseWorkflowRunSummary: a run with a nested wait and a signal wait does not wait only on nested runs", () => {
  const nestedRun = {
    workflowId: "11111111-1111-4111-8111-111111111111",
    workflowName: "child",
    runId: "22222222-2222-4222-8222-222222222222",
  };
  const both = parseWorkflowRunSummary(suspendedRecord([
    { stepName: "call-child", status: "waiting_approval", nestedRun },
    { stepName: "review", status: "waiting", wait: { kind: "signal" } },
  ]));
  const nestedOnly = parseWorkflowRunSummary(suspendedRecord([
    { stepName: "call-child", status: "waiting_approval", nestedRun },
  ]));

  assertEquals(both.waitingOnRun, [nestedRun]);
  assertEquals(both.waitsOnlyOnNestedRuns, undefined);
  assertEquals(nestedOnly.waitsOnlyOnNestedRuns, true);
});

Deno.test("boundIndexedInputs: keeps small values and omits one over the per-value limit", () => {
  const big = "x".repeat(INDEXED_INPUT_MAX_BYTES);
  const bounded = boundIndexedInputs({ region: "eu", count: 3, intent: big });

  assertEquals(bounded.inputs, { region: "eu", count: 3 });
  assertEquals(bounded.omitted, ["intent"]);
});

Deno.test("boundIndexedInputs: measures encoded UTF-8 bytes, not characters", () => {
  // Each "é" is two bytes, so this fits in characters but not in bytes.
  const value = "é".repeat(INDEXED_INPUT_MAX_BYTES / 2);
  assertEquals(boundIndexedInputs({ v: value }).omitted, ["v"]);
});

Deno.test("boundIndexedInputs: omits keys past the total budget in key order", () => {
  const chunk = "y".repeat(INDEXED_INPUT_MAX_BYTES - 2);
  const inputs: Record<string, unknown> = {};
  const fitting = INDEXED_INPUTS_MAX_BYTES / INDEXED_INPUT_MAX_BYTES;
  for (let i = 0; i < fitting + 2; i++) inputs[`k${i}`] = chunk;

  const bounded = boundIndexedInputs(inputs);

  assertEquals(Object.keys(bounded.inputs).length, fitting);
  assertEquals(bounded.omitted, [`k${fitting}`, `k${fitting + 1}`]);
});

Deno.test("boundIndexedInputs: omits a value that cannot be encoded instead of throwing", () => {
  const bounded = boundIndexedInputs({ n: 10n, ok: true });
  assertEquals(bounded.inputs, { ok: true });
  assertEquals(bounded.omitted, ["n"]);
});

Deno.test("boundIndexedInputs: keeps an input named __proto__ as an own key", () => {
  const bounded = boundIndexedInputs(JSON.parse('{"__proto__":"a"}'));
  assertEquals(Object.hasOwn(bounded.inputs, "__proto__"), true);
  assertEquals(Object.getPrototypeOf(bounded.inputs), Object.prototype);
});

Deno.test("boundSummaryInputs: lists the omitted keys and returns a small summary unchanged", () => {
  const summary = parseWorkflowRunSummary({
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "deploy",
    status: "succeeded",
    inputs: { region: "eu", body: "z".repeat(INDEXED_INPUT_MAX_BYTES * 2) },
  });

  const bounded = boundSummaryInputs(summary);

  assertEquals(bounded.inputs, { region: "eu" });
  assertEquals(bounded.inputsOmitted, ["body"]);
  const small = { ...summary, inputs: { region: "eu" } };
  assertEquals(boundSummaryInputs(small), small);
});

const REJECTED = {
  approved: false,
  decidedAt: "2026-12-01T00:00:00.000Z",
};
const APPROVED = { ...REJECTED, approved: true };

function runRecord(
  status: string,
  steps: unknown[],
  job: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workflowName: "release",
    status,
    jobs: [{ jobName: "release", status, steps, ...job }],
  };
}

Deno.test("parseWorkflowRunSummary: marks a failed run whose gate was rejected", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [
    { stepName: "build", status: "succeeded" },
    { stepName: "approve", status: "failed", approvalDecision: REJECTED },
    { stepName: "ship", status: "skipped" },
  ]));

  assertEquals(summary.approvalRejected, true);
});

Deno.test("parseWorkflowRunSummary: marks a run whose fan-out gate was rejected", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [
    {
      stepName: "release[approve-plan]",
      status: "failed",
      approvalDecision: REJECTED,
    },
    { stepName: "release[w1]", status: "skipped" },
  ], { fanOutPlan: { lanes: [{ worker: "w1" }] } }));

  assertEquals(summary.approvalRejected, true);
});

Deno.test("parseWorkflowRunSummary: marks a parent failed by a rejected nested run", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [{
    stepName: "call-child",
    status: "failed",
    approvalDecision: REJECTED,
    nestedRun: {
      workflowId: "11111111-1111-4111-8111-111111111111",
      workflowName: "child",
      runId: "22222222-2222-4222-8222-222222222222",
    },
  }]));

  assertEquals(summary.approvalRejected, true);
});

Deno.test("parseWorkflowRunSummary: a run that failed on an error is not marked rejected", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [
    { stepName: "lookup", status: "failed", error: "not found" },
  ]));

  assertEquals(summary.approvalRejected, undefined);
});

Deno.test("parseWorkflowRunSummary: a rejection on an allowed failure leaves the run's own failure", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [
    {
      stepName: "optional-gate",
      status: "failed",
      allowedFailure: true,
      approvalDecision: REJECTED,
    },
    { stepName: "lookup", status: "failed", error: "not found" },
  ]));

  assertEquals(summary.approvalRejected, undefined);
});

Deno.test("parseWorkflowRunSummary: a gate the abort settled is not the failure when another step failed", () => {
  const summary = parseWorkflowRunSummary(runRecord("failed", [
    {
      stepName: "approve",
      status: "failed",
      settledByAbort: true,
      approvalDecision: REJECTED,
    },
    { stepName: "lookup", status: "failed", error: "not found" },
  ]));

  assertEquals(summary.approvalRejected, undefined);
});

Deno.test("parseWorkflowRunSummary: only a failed run is marked rejected", () => {
  const rejectedGate = {
    stepName: "approve",
    status: "failed",
    approvalDecision: REJECTED,
  };
  for (const status of ["cancelled", "succeeded", "running", "suspended"]) {
    const summary = parseWorkflowRunSummary(runRecord(status, [rejectedGate]));
    assertEquals(summary.approvalRejected, undefined, status);
  }
});

Deno.test("parseWorkflowRunSummary: an approved or undecided gate is not a rejection", () => {
  const approved = parseWorkflowRunSummary(runRecord("failed", [
    { stepName: "approve", status: "failed", approvalDecision: APPROVED },
  ]));
  const undecided = parseWorkflowRunSummary(runRecord("failed", [
    { stepName: "approve", status: "failed" },
  ]));
  const malformed = parseWorkflowRunSummary(runRecord("failed", [
    { stepName: "approve", status: "failed", approvalDecision: "no" },
    null,
  ]));

  assertEquals(approved.approvalRejected, undefined);
  assertEquals(undecided.approvalRejected, undefined);
  assertEquals(malformed.approvalRejected, undefined);
});

Deno.test("parseWorkflowRunSummary: approvalRejected describes the step failureInfo names", () => {
  const fixtures: Record<string, unknown>[][] = [
    [{ stepName: "a", status: "failed", approvalDecision: REJECTED }],
    [
      { stepName: "a", status: "failed", error: "boom" },
      { stepName: "b", status: "failed", approvalDecision: REJECTED },
    ],
    [
      { stepName: "a", status: "failed", allowedFailure: true, error: "x" },
      { stepName: "b", status: "failed", approvalDecision: REJECTED },
    ],
    [
      {
        stepName: "a",
        status: "failed",
        settledByAbort: true,
        approvalDecision: REJECTED,
      },
      { stepName: "b", status: "failed", error: "boom" },
    ],
    [
      {
        stepName: "a",
        status: "failed",
        settledByAbort: true,
        approvalDecision: REJECTED,
      },
    ],
  ];
  for (const steps of fixtures) {
    const run = WorkflowRun.fromData(
      runRecord("failed", steps) as Parameters<typeof WorkflowRun.fromData>[0],
    );
    const named = run.failureInfo().failedStep;
    const step = run.jobs.flatMap((job) => job.steps).find((s) =>
      s.stepName === named
    );
    const summary = parseWorkflowRunSummary(run.toPersistedData());

    assertEquals(summary.failedStep, named);
    assertEquals(
      summary.approvalRejected === true,
      step?.approvalDecision?.approved === false,
      JSON.stringify(steps),
    );
  }
});
