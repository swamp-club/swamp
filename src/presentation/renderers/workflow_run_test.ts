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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { getColorEnabled, setColorEnabled } from "@std/fmt/colors";
import { consumeStream } from "../../libswamp/stream.ts";
import type { WorkflowRunEvent } from "../../libswamp/workflows/run.ts";
import type { WorkflowRunView } from "../../libswamp/workflows/workflow_run_view.ts";
import {
  createWorkflowRunRenderer,
  type RenderClock,
  renderWorkflowRunAccepted,
  showsDataAttributes,
} from "./workflow_run.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import { CommitUnreachableError } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  deeplyNestedAttributes,
  nestedTreeDepth,
} from "../output/json_stream_test_helpers.ts";
import {
  SUMMARY_DISPLAY_HIDDEN,
  SUMMARY_DISPLAY_TAG,
} from "../../domain/data/data.ts";

function makeRunView(
  status: "succeeded" | "failed" | "cancelled",
): WorkflowRunView {
  return {
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "test-pipeline",
    status,
    duration: 3600,
    jobs: [{
      name: "extract",
      status: status === "succeeded" ? "succeeded" : "failed",
      duration: 3200,
      steps: [{
        name: "fetch",
        status: status === "succeeded" ? "succeeded" : "failed",
        duration: 3200,
        error: status === "failed" ? "connection refused" : undefined,
        dataArtifacts: [{
          dataId: "d-1",
          name: "api-records",
          version: 1,
          tags: {},
          attributes: { total_records: 1247 },
        }],
      }],
    }],
  };
}

function simpleEvents(
  runView: WorkflowRunView,
): WorkflowRunEvent[] {
  return [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "extract", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "extract" },
    { kind: "step_started", jobId: "extract", stepId: "fetch" },
    {
      kind: "model_resolved",
      jobId: "extract",
      stepId: "fetch",
      modelName: "my-api",
      modelType: "command/shell",
      modelId: "m-1",
      methodName: "extract",
    },
    {
      kind: "method_executing",
      jobId: "extract",
      stepId: "fetch",
      modelName: "my-api",
      methodName: "extract",
    },
    {
      kind: "method_output",
      jobId: "extract",
      stepId: "fetch",
      modelName: "my-api",
      methodName: "extract",
      stream: "stdout",
      line: "Downloading records...",
    },
    {
      kind: "step_completed",
      jobId: "extract",
      stepId: "fetch",
    },
    { kind: "job_completed", jobId: "extract", status: runView.status },
    { kind: "completed", run: runView },
  ];
}

async function* toStream(
  events: WorkflowRunEvent[],
): AsyncGenerator<WorkflowRunEvent> {
  for (const event of events) {
    yield event;
  }
}

async function captureOutputAsync(
  fn: () => Promise<void>,
): Promise<string[]> {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(
      args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
    );
  };
  setColorEnabled(false);
  try {
    await fn();
  } finally {
    console.log = origLog;
    setColorEnabled(true);
  }
  return lines;
}

Deno.test("ConsoleWorkflowRunRenderer: succeeded run shows Starting, pipe output, Completed", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.workflowFailed(), false);
  const output = lines.join("\n");
  assertStringIncludes(output, "Starting");
  assertStringIncludes(output, "test-pipeline");
  assertStringIncludes(output, "extract");
  assertStringIncludes(output, "Downloading records...");
  assertStringIncludes(output, "Completed");
});

const FAN_OUT_EVENTS: WorkflowRunEvent[] = [
  {
    kind: "job_fanout_planned",
    jobId: "extract",
    selector: { labels: { role: "web" } },
    offline: "wait",
    minWorkers: 1,
    plannedLanes: 2,
    members: [
      { worker: "w-a", disposition: "dispatch" },
      { worker: "w-b", disposition: "waiting", reason: "disconnected" },
      { worker: "w-c", disposition: "excluded", reason: "draining" },
    ],
    resumed: { rerun: ["w-b"], kept: ["w-a"] },
  },
  {
    kind: "job_fanout_waiting",
    jobId: "extract",
    worker: "w-b",
    queueTimeoutSeconds: 600,
  },
  {
    kind: "job_fanout_summary",
    jobId: "extract",
    matching: 3,
    lanesSucceeded: 1,
    lanesFailed: 1,
    excluded: [{ worker: "w-c", disposition: "excluded", reason: "draining" }],
    skipped: [],
    failedAtPlan: [],
  },
];

function withFanOutEvents(events: WorkflowRunEvent[]): WorkflowRunEvent[] {
  const at = events.findIndex((e) => e.kind === "job_completed");
  return [...events.slice(0, at), ...FAN_OUT_EVENTS, ...events.slice(at)];
}

Deno.test("ConsoleWorkflowRunRenderer: a fan-out job shows its plan, the lanes a resume re-runs and keeps, a waiting worker and the summary in its column", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(withFanOutEvents(simpleEvents(makeRunView("succeeded")))),
      renderer.handlers(),
    );
  });
  const fanOut = lines.filter((line) => /fan-out|w-a|w-b|w-c|resume/.test(line))
    .map((line) => line.replace(/^.*?│ /, ""));
  assertEquals(fanOut, [
    "fan-out - role=web - offline wait - 2 lanes",
    "  w-a dispatch",
    "  w-b waiting (disconnected)",
    "  w-c excluded (draining)",
    "resume - re-run: w-b - kept: w-a",
    "w-b waiting for its worker to connect (queue timeout 600s)",
    "fan-out - 3 matching - 1 succeeded, 1 failed - 1 excluded (w-c: draining) - 0 skipped",
  ]);
});

const ROLLOUT_EVENTS: WorkflowRunEvent[] = [
  {
    kind: "job_fanout_planned",
    jobId: "extract",
    selector: { labels: { role: "web" } },
    offline: "wait",
    minWorkers: 1,
    plannedLanes: 3,
    members: [
      { worker: "w-a", disposition: "dispatch" },
      { worker: "w-b", disposition: "dispatch" },
      { worker: "w-c", disposition: "dispatch" },
    ],
    batches: [["w-a"], ["w-b", "w-c"]],
    maxFailures: 0,
    resumed: { rerun: ["w-a", "w-b", "w-c"], kept: [], held: ["w-b", "w-c"] },
  },
  {
    kind: "job_fanout_batch_started",
    jobId: "extract",
    batch: 0,
    batches: 2,
    lanes: ["w-a"],
  },
  {
    kind: "job_fanout_lane_delayed",
    jobId: "extract",
    worker: "w-a",
    delayMs: 4_200,
  },
  {
    kind: "job_fanout_halted",
    jobId: "extract",
    failed: ["w-a"],
    maxFailures: 0,
    held: ["w-b", "w-c"],
  },
  {
    kind: "job_fanout_summary",
    jobId: "extract",
    matching: 3,
    lanesSucceeded: 0,
    lanesFailed: 1,
    excluded: [],
    skipped: [],
    failedAtPlan: [],
    held: ["w-b", "w-c"],
    budget: { used: 1, allowed: 0 },
  },
];

Deno.test("ConsoleWorkflowRunRenderer: a rollout shows its batches and budget, each batch as it starts, a lane's jitter delay, the halt and the held lanes", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const at = events.findIndex((e) => e.kind === "job_completed");
  events.splice(at, 0, ...ROLLOUT_EVENTS);
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const rollout = lines.filter((line) =>
    /rollout|batch |resume|fan-out - 3|jitter/.test(line)
  ).map((line) => line.replace(/^.*?│ /, ""));
  assertEquals(rollout, [
    "rollout - batches: [w-a] [w-b, w-c] - halts on the first failed lane",
    "resume - re-run: w-a, w-b, w-c - kept: none - held before: w-b, w-c",
    "batch 1/2 - w-a",
    "w-a - starts in 4.2s (jitter)",
    "rollout halted - 1 failed (w-a), past a budget of 0 - held: w-b, w-c",
    "fan-out - 3 matching - 0 succeeded, 1 failed - 0 excluded - 0 skipped - 2 held (w-b, w-c) - budget: 1 failed, 0 allowed",
  ]);
});

Deno.test("JsonWorkflowRunRenderer: rollout events go to stderr as one record each", async () => {
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (msg: string) => stderr.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const events = simpleEvents(makeRunView("succeeded"));
    const at = events.findIndex((e) => e.kind === "job_completed");
    events.splice(at, 0, ...ROLLOUT_EVENTS);
    await consumeStream(toStream(events), renderer.handlers());
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  assertEquals(
    stderr.map((line) => JSON.parse(line)),
    ROLLOUT_EVENTS.map(({ kind, ...fields }) => ({ event: kind, ...fields })),
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a waiting worker names serve's queue timeout when the domain cannot read it, and no timeout for 0", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const at = events.findIndex((e) => e.kind === "job_completed");
  events.splice(
    at,
    0,
    ...[null, 0].map((seconds): WorkflowRunEvent => ({
      kind: "job_fanout_waiting",
      jobId: "extract",
      worker: "w-b",
      queueTimeoutSeconds: seconds,
    })),
  );
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(
    lines.filter((line) => line.includes("w-b waiting")).map((line) =>
      line.replace(/^.*?│ /, "")
    ),
    [
      "w-b waiting for its worker to connect (serve's queue timeout)",
      "w-b waiting for its worker to connect (no queue timeout)",
    ],
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a lane waiting on an unverified worker says it waits for verification, and one without a reason for its connection", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const at = events.findIndex((e) => e.kind === "job_completed");
  events.splice(
    at,
    0,
    ...(["unverified", "disconnected", undefined] as const).map((
      reason,
    ): WorkflowRunEvent => ({
      kind: "job_fanout_waiting",
      jobId: "extract",
      worker: "w-b",
      ...(reason === undefined ? {} : { reason }),
      queueTimeoutSeconds: 600,
    })),
  );
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(
    lines.filter((line) => line.includes("w-b waiting")).map((line) =>
      line.replace(/^.*?│ /, "")
    ),
    [
      "w-b waiting for its worker to pass verification (queue timeout 600s)",
      "w-b waiting for its worker to connect (queue timeout 600s)",
      "w-b waiting for its worker to connect (queue timeout 600s)",
    ],
  );
});

Deno.test("JsonWorkflowRunRenderer: fan-out events go to stderr as one record each, and stdout keeps one document", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    await consumeStream(
      toStream(withFanOutEvents(simpleEvents(makeRunView("succeeded")))),
      renderer.handlers(),
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  assertEquals(stdout.length, 1);
  assertEquals(
    stderr.map((line) => JSON.parse(line)),
    FAN_OUT_EVENTS.map(({ kind, ...fields }) => ({ event: kind, ...fields })),
  );
});

Deno.test("ConsoleWorkflowRunRenderer: data name portability warning shows as a warning line", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const outputAt = events.findIndex((e) => e.kind === "method_output");
  events.splice(outputAt + 1, 0, {
    kind: "method_event",
    jobId: "extract",
    stepId: "fetch",
    modelName: "my-api",
    methodName: "extract",
    event: {
      type: "data_name_portability_warning",
      message: "Data name 'a:b' contains ':'",
    },
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "warning");
  assertStringIncludes(output, "Data name 'a:b' contains ':'");
});

Deno.test("ConsoleWorkflowRunRenderer: a stored vault value shows as a warning line", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const outputAt = events.findIndex((e) => e.kind === "method_output");
  events.splice(outputAt + 1, 0, {
    kind: "method_event",
    jobId: "extract",
    stepId: "fetch",
    modelName: "my-api",
    methodName: "extract",
    event: {
      type: "vault_value_stored_warning",
      message: "Resource 'cfg' stores text",
    },
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertStringIncludes(lines.join("\n"), "Resource 'cfg' stores text");
});

Deno.test("ConsoleWorkflowRunRenderer: data spec change warning shows as a warning line", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const outputAt = events.findIndex((e) => e.kind === "method_output");
  events.splice(outputAt + 1, 0, {
    kind: "method_event",
    jobId: "extract",
    stepId: "fetch",
    modelName: "my-api",
    methodName: "extract",
    event: {
      type: "data_spec_change_warning",
      message:
        "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
    },
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "warning");
  assertStringIncludes(
    output,
    "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: failed run shows Failed with error", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const runView = makeRunView("failed");
  const events = simpleEvents(runView);
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.workflowFailed(), true);
  const output = lines.join("\n");
  assertStringIncludes(output, "Failed");
  assertStringIncludes(output, "connection refused");
});

Deno.test("ConsoleWorkflowRunRenderer: a failed run's step error cannot drive the terminal, and keeps its line breaks", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const runView = makeRunView("failed");
  runView.jobs[0].steps[0].error = "worker said \u001b[2Jcleared\nsecond line";
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("\u001b[2J"), false);
  assertStringIncludes(output, "worker said \\x1b[2Jcleared\nsecond line");
});

Deno.test("ConsoleWorkflowRunRenderer: failed run with a cert-store error shows the remedy hint", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const runView = makeRunView("failed");
  runView.jobs[0].steps[0].error =
    "Failed to load platform certificates: No such file or directory (os error 2)";
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  const output = lines.join("\n");
  const errorAt = output.indexOf("Failed to load platform certificates");
  const hintAt = output.indexOf("Hint:");
  assertEquals(errorAt >= 0 && hintAt > errorAt, true);
  assertStringIncludes(output, "DENO_TLS_CA_STORE=mozilla");
});

Deno.test("ConsoleWorkflowRunRenderer: failed run with an unrelated error shows no hint", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(simpleEvents(makeRunView("failed"))),
      renderer.handlers(),
    );
  });
  assertEquals(lines.join("\n").includes("Hint:"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: pipe-prefixed output uses job name", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const extractLines = lines.filter((l) =>
    l.includes("extract") && l.includes("│")
  );
  assertEquals(extractLines.length > 0, true);
});

Deno.test("ConsoleWorkflowRunRenderer: method_output uses same style for stdout and stderr", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "job1", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "job1" },
    { kind: "step_started", jobId: "job1", stepId: "s1" },
    {
      kind: "method_output",
      jobId: "job1",
      stepId: "s1",
      modelName: "m",
      methodName: "r",
      stream: "stdout",
      line: "stdout-line",
    },
    {
      kind: "method_output",
      jobId: "job1",
      stepId: "s1",
      modelName: "m",
      methodName: "r",
      stream: "stderr",
      line: "stderr-line",
    },
    { kind: "step_completed", jobId: "job1", stepId: "s1" },
    { kind: "job_completed", jobId: "job1", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "stdout-line");
  assertStringIncludes(output, "stderr-line");
});

Deno.test("ConsoleWorkflowRunRenderer: shows inline data artifacts", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Data produced");
  assertStringIncludes(output, "api-records");
  assertStringIncludes(output, "total_records");
});

Deno.test("ConsoleWorkflowRunRenderer: -q lists data artifacts by name without their attributes", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    quiet: true,
  });
  const runView = makeRunView("succeeded");
  runView.jobs[0].steps[0].dataArtifacts![0].attributes = {
    stdout: "STEP-STDOUT",
  };
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Data produced");
  assertStringIncludes(output, "api-records");
  assertEquals(output.includes("STEP-STDOUT"), false, output);
});

Deno.test("showsDataAttributes: only quiet log output leaves data attributes out", () => {
  assertEquals(showsDataAttributes("log", false), true);
  assertEquals(showsDataAttributes("log", true), false);
  assertEquals(showsDataAttributes("json", false), true);
  assertEquals(showsDataAttributes("json", true), true);
});

Deno.test("ConsoleWorkflowRunRenderer: report and log artifacts stay out of the data box when they carry attributes", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const runView = makeRunView("succeeded");
  runView.jobs[0].steps[0].dataArtifacts!.push(
    {
      dataId: "d-2",
      name: "report-summary",
      version: 1,
      tags: {},
      attributes: { hidden_report: 1 },
    },
    {
      dataId: "d-3",
      name: "log",
      version: 1,
      tags: {},
      attributes: { hidden_log: 1 },
    },
  );
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "total_records");
  assertEquals(output.includes("hidden_report"), false, output);
  assertEquals(output.includes("hidden_log"), false, output);
});

function runViewWithHiddenArtifacts(): WorkflowRunView {
  const runView = makeRunView("succeeded");
  const hiddenTags = { [SUMMARY_DISPLAY_TAG]: SUMMARY_DISPLAY_HIDDEN };
  runView.jobs[0].steps[0].dataArtifacts!.push({
    dataId: "d-2",
    name: "step-scratch",
    version: 1,
    tags: hiddenTags,
  });
  runView.workflowDataArtifacts = [{
    dataId: "d-3",
    name: "workflow-scratch",
    version: 1,
    tags: hiddenTags,
  }];
  return runView;
}

Deno.test("ConsoleWorkflowRunRenderer: display-hidden step and workflow artifacts stay out of the data box", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(simpleEvents(runViewWithHiddenArtifacts())),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "api-records");
  assertEquals(output.includes("step-scratch"), false, output);
  assertEquals(output.includes("workflow-scratch"), false, output);
});

Deno.test("JsonWorkflowRunRenderer: keeps display-hidden artifacts", async () => {
  const renderer = createWorkflowRunRenderer("json", {
    workflowName: "test-pipeline",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(simpleEvents(runViewWithHiddenArtifacts())),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "step-scratch");
  assertStringIncludes(output, "workflow-scratch");
});

Deno.test("ConsoleWorkflowRunRenderer: error event throws UserError", () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "test", message: "boom" },
      }),
    UserError,
    "boom",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: quiet mode buffers output and discards on success", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    quiet: true,
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("Downloading records..."), false);
  assertStringIncludes(output, "Completed");
});

Deno.test("ConsoleWorkflowRunRenderer: quiet mode replays buffer on step failure", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    quiet: true,
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "job1", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "job1" },
    { kind: "step_started", jobId: "job1", stepId: "s1" },
    {
      kind: "method_output",
      jobId: "job1",
      stepId: "s1",
      modelName: "m",
      methodName: "r",
      stream: "stdout",
      line: "important error context",
    },
    {
      kind: "step_failed",
      jobId: "job1",
      stepId: "s1",
      error: "process exited 1",
    },
    { kind: "job_completed", jobId: "job1", status: "failed" },
    { kind: "completed", run: makeRunView("failed") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "important error context");
  assertStringIncludes(output, "Failed");
});

Deno.test("ConsoleWorkflowRunRenderer: suspended workflow shows step ID and approval instructions", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "deploy" },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "deploy",
      stepId: "apply",
      prompt: "Review the plan",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "deploy",
      stepId: "apply",
      prompt: "Review the plan",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Suspended");
  assertStringIncludes(output, "awaiting approval on step apply");
  assertStringIncludes(
    output,
    "swamp workflow approve test-pipeline apply --run run-1 --resume",
  );
  assertEquals(output.includes("swamp workflow resume"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: nested workflow started event does not corrupt parent name in suspend hints", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent-workflow",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent-workflow",
      jobs: [
        { id: "run-child", stepCount: 1, dependsOn: [] },
        {
          id: "gate-after-child",
          stepCount: 1,
          dependsOn: ["run-child"],
        },
      ],
    },
    { kind: "job_started", jobId: "run-child" },
    {
      kind: "started",
      runId: "child-run-1",
      workflowName: "child-workflow",
      jobs: [{ id: "child-job", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "completed",
      run: makeRunView("succeeded"),
    },
    { kind: "job_started", jobId: "gate-after-child" },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "gate-after-child",
      stepId: "approve-the-thing",
      prompt: "PARENT gate",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "gate-after-child",
      stepId: "approve-the-thing",
      prompt: "PARENT gate",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(
    output,
    "swamp workflow approve parent-workflow approve-the-thing",
  );
  assertStringIncludes(
    output,
    "swamp workflow reject parent-workflow approve-the-thing",
  );
  assertEquals(output.includes("swamp workflow approve child-workflow"), false);
  assertStringIncludes(
    output,
    "awaiting approval on step approve-the-thing",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: cancelled run sets workflowFailed()", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [],
    },
    { kind: "cancelled", run: makeRunView("failed"), reason: "user interrupt" },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.workflowFailed(), true);
  assertStringIncludes(lines.join("\n"), "Cancelled");
  assertStringIncludes(lines.join("\n"), "user interrupt");
});

Deno.test("ConsoleWorkflowRunRenderer: a run that completes cancelled fails and never reads as succeeded", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("cancelled"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.workflowFailed(), true);
  const output = lines.join("\n");
  assertStringIncludes(output, "Cancelled");
  assertEquals(output.includes("succeeded"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: forEach steps show [index] notation", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "extract", stepCount: 2, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "extract" },
    {
      kind: "step_started",
      jobId: "extract",
      stepId: "fetch-dev",
      forEachTemplate: "fetch",
      forEachIndex: 0,
    },
    {
      kind: "step_started",
      jobId: "extract",
      stepId: "fetch-prod",
      forEachTemplate: "fetch",
      forEachIndex: 1,
    },
    {
      kind: "method_output",
      jobId: "extract",
      stepId: "fetch-dev",
      modelName: "m",
      methodName: "r",
      stream: "stdout",
      line: "from dev",
    },
    {
      kind: "step_completed",
      jobId: "extract",
      stepId: "fetch-dev",
      forEachTemplate: "fetch",
      forEachIndex: 0,
    },
    {
      kind: "step_completed",
      jobId: "extract",
      stepId: "fetch-prod",
      forEachTemplate: "fetch",
      forEachIndex: 1,
    },
    { kind: "job_completed", jobId: "extract", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "fetch[0]");
  assertStringIncludes(output, "fetch[1]");
});

function skippedLines(lines: string[]): string[] {
  return lines.filter((l) => l.includes("skipped")).map((l) => l.trimStart());
}

Deno.test("ConsoleWorkflowRunRenderer: skipped plain steps name the step", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "main", stepCount: 3, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    { kind: "step_started", jobId: "main", stepId: "deploy" },
    { kind: "step_completed", jobId: "main", stepId: "deploy" },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "rollback",
      reason: "dependency",
    },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "cleanup",
      reason: "guarded",
      guardExpression: "true",
      guardResult: true,
    },
    { kind: "job_completed", jobId: "main", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), [
    "main │ skipped rollback (dependency)",
    "main │ skipped cleanup (guarded) · guard: true \u2192 true",
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: a guarded skip shows what a data guard returned", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "notify",
      reason: "guarded",
      guardExpression: 'data.latest("doc", "doctor").attributes.needsHuman',
      guardResult: ["disk full", "cert expiring"],
    },
    { kind: "job_completed", jobId: "main", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), [
    'main │ skipped notify (guarded) · guard: data.latest("doc", "doctor").attributes.needsHuman \u2192 [2 items]',
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: an empty forEach names the step and its collection", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "fan",
      reason: "empty_collection",
      collectionExpression: "inputs.items",
    },
    { kind: "job_completed", jobId: "main", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), [
    "main │ skipped fan (empty forEach) · in: inputs.items",
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: skipped forEach iterations name the expanded step", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "extract", stepCount: 2, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "extract" },
    {
      kind: "step_skipped",
      jobId: "extract",
      stepId: "fetch-dev",
      reason: "guarded",
      guardExpression: 'self.env != "prod"',
      guardResult: true,
      forEachTemplate: "fetch",
      forEachIndex: 0,
    },
    { kind: "job_completed", jobId: "extract", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), [
    'fetch[0] │ skipped fetch-dev (guarded) · guard: self.env != "prod" \u2192 true',
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: templated forEach steps are labelled with the expanded name", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const template = "deploy-${{ self.env }}";
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "step_started",
      jobId: "main",
      stepId: "deploy-dev",
      forEachTemplate: template,
      forEachIndex: 0,
    },
    {
      kind: "step_started",
      jobId: "main",
      stepId: "deploy-prod",
      forEachTemplate: template,
      forEachIndex: 1,
    },
    {
      kind: "method_output",
      jobId: "main",
      stepId: "deploy-dev",
      modelName: "m",
      methodName: "r",
      stream: "stdout",
      line: "from dev",
    },
    {
      kind: "step_completed",
      jobId: "main",
      stepId: "deploy-dev",
      forEachTemplate: template,
      forEachIndex: 0,
    },
    {
      kind: "step_failed",
      jobId: "main",
      stepId: "deploy-prod",
      error: "process exited 1",
      forEachTemplate: template,
      forEachIndex: 1,
    },
    { kind: "job_completed", jobId: "main", status: "failed" },
    { kind: "completed", run: makeRunView("failed") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const iterationLines = lines
    .map((l) => l.trimStart())
    .filter((l) => l.startsWith("deploy-"))
    .map((l) => l.replace(/ in \S+ · \d{2}:\d{2}:\d{2} UTC$/, ""));
  assertEquals(iterationLines, [
    "deploy-dev │ from dev",
    "deploy-dev │ done deploy-dev",
    "deploy-prod │ failed deploy-prod",
  ]);
  assertEquals(lines.filter((l) => l.includes("${{")), []);
});

Deno.test("ConsoleWorkflowRunRenderer: skipped templated forEach iterations are labelled with the expanded name", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "rollback-dev",
      reason: "dependency",
      forEachTemplate: "rollback-${{ self.env }}",
      forEachIndex: 0,
    },
    {
      kind: "step_skipped",
      jobId: "main",
      stepId: "warm-us-east-1",
      reason: "guarded",
      guardExpression: "true",
      guardResult: true,
      forEachTemplate: "warm-${{ self.region }}",
      forEachIndex: 0,
    },
    { kind: "job_completed", jobId: "main", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), [
    "rollback-dev │ skipped rollback-dev (dependency)",
    "warm-us-east-1 │ skipped warm-us-east-1 (guarded) · guard: true \u2192 true",
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: skipped job line names no step", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "notify", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_skipped", jobId: "notify" },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(skippedLines(lines), ["notify │ skipped"]);
});

Deno.test("JsonWorkflowRunRenderer: intermediate events produce no output", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const events: WorkflowRunEvent[] = [
      { kind: "validating_inputs" },
      { kind: "evaluating_workflow" },
      {
        kind: "started",
        runId: "run-1",
        workflowName: "test-pipeline",
        jobs: [],
      },
      { kind: "job_started", jobId: "job1" },
      { kind: "step_started", jobId: "job1", stepId: "s1" },
      {
        kind: "method_output",
        jobId: "job1",
        stepId: "s1",
        modelName: "m",
        methodName: "r",
        stream: "stdout",
        line: "hello",
      },
    ];
    for (const event of events) {
      const handler = renderer.handlers()[event.kind];
      // deno-lint-ignore no-explicit-any
      handler(event as any);
    }
    assertEquals(logs.length, 0);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonWorkflowRunRenderer: completed serializes WorkflowRunView", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const runView = makeRunView("succeeded");
    const events = simpleEvents(runView);
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.workflowName, "test-pipeline");
    assertEquals(parsed.status, "succeeded");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonWorkflowRunRenderer: a run that completes cancelled fails", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    await consumeStream(
      toStream(simpleEvents(makeRunView("cancelled"))),
      renderer.handlers(),
    );
    assertEquals(renderer.workflowFailed(), true);
    assertEquals(JSON.parse(logs[0]).status, "cancelled");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonWorkflowRunRenderer: the result says whether --last-evaluated replayed the stored inputs, and says nothing without it (swamp-club#4290)", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    for (const inputsReplayed of [false, true, undefined]) {
      logs.length = 0;
      const renderer = createWorkflowRunRenderer("json", {
        workflowName: "test-pipeline",
        inputsReplayed,
      });
      await consumeStream(
        toStream(simpleEvents(makeRunView("succeeded"))),
        renderer.handlers(),
      );
      const parsed = JSON.parse(logs[0]);
      assertEquals(parsed.inputsReplayed, inputsReplayed);
      assertEquals("inputsReplayed" in parsed, inputsReplayed !== undefined);
    }
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonWorkflowRunRenderer: step_skipped guarded writes guard fields to stderr", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const handler = renderer.handlers().step_skipped;
    handler({
      kind: "step_skipped",
      jobId: "main",
      stepId: "do-work",
      reason: "guarded",
      guardExpression:
        'data.latest("checker", "result").attributes.exitCode == 0',
      guardResult: true,
    });
    assertEquals(stdout.length, 0);
    assertEquals(stderr.length, 1);
    const parsed = JSON.parse(stderr[0]);
    assertEquals(parsed.step, "do-work");
    assertEquals(parsed.reason, "guarded");
    assertEquals(
      parsed.guardExpression,
      'data.latest("checker", "result").attributes.exitCode == 0',
    );
    assertEquals(parsed.guardResult, true);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("JsonWorkflowRunRenderer: step_skipped empty_collection writes the collection to stderr", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const handler = renderer.handlers().step_skipped;
    handler({
      kind: "step_skipped",
      jobId: "main",
      stepId: "fan",
      reason: "empty_collection",
      collectionExpression: "data.query(\"modelName == 'producer'\")",
    });
    assertEquals(stdout.length, 0);
    assertEquals(stderr.length, 1);
    assertEquals(JSON.parse(stderr[0]), {
      step: "fan",
      job: "main",
      status: "skipped",
      reason: "empty_collection",
      collectionExpression: "data.query(\"modelName == 'producer'\")",
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("JsonWorkflowRunRenderer: step_skipped dependency emits no output", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => logs.push(msg);
  console.error = (msg: string) => logs.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const handler = renderer.handlers().step_skipped;
    handler({
      kind: "step_skipped",
      jobId: "main",
      stepId: "cleanup",
      reason: "dependency",
    });
    assertEquals(logs.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("JsonWorkflowRunRenderer: superseded_runs and vault warning go to stderr", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const handlers = renderer.handlers();
    handlers.superseded_runs({
      kind: "superseded_runs",
      cancelledRunIds: ["run-0"],
    });
    handlers.method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: { type: "vault_single_quote_warning", message: "use quotes" },
    });
    handlers.method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: {
        type: "sensitive_value_in_command_line",
        message: "use double quotes",
      },
    });
    handlers.method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: {
        type: "data_name_portability_warning",
        message: "Data name 'a:b' contains ':'",
      },
    });
    handlers.method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: {
        type: "vault_value_stored_warning",
        message: "Resource 'cfg' stores text",
      },
    });
    handlers.method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: {
        type: "data_spec_change_warning",
        message:
          "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      },
    });
    assertEquals(stdout.length, 0);
    assertEquals(stderr.map((line) => JSON.parse(line)), [
      { event: "superseded_runs", cancelledRunIds: ["run-0"] },
      {
        warning: "vault_single_quote",
        modelName: "deploy-shell",
        message: "use quotes",
      },
      {
        warning: "sensitive_value_in_command_line",
        modelName: "deploy-shell",
        message: "use double quotes",
      },
      {
        warning: "data_name_portability",
        modelName: "deploy-shell",
        message: "Data name 'a:b' contains ':'",
      },
      {
        warning: "vault_value_stored",
        modelName: "deploy-shell",
        message: "Resource 'cfg' stores text",
      },
      {
        warning: "data_spec_change",
        modelName: "deploy-shell",
        message:
          "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      },
    ]);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("JsonWorkflowRunRenderer: error event throws UserError", () => {
  const renderer = createWorkflowRunRenderer("json", {
    workflowName: "test-pipeline",
  });
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "test", message: "boom" },
      }),
    UserError,
    "boom",
  );
});

Deno.test("JsonWorkflowRunRenderer: suspended includes stepId and prompt", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const events: WorkflowRunEvent[] = [
      { kind: "validating_inputs" },
      { kind: "evaluating_workflow" },
      {
        kind: "started",
        runId: "run-1",
        workflowName: "test-pipeline",
        jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
      },
      {
        kind: "suspended",
        run: makeRunView("succeeded"),
        jobId: "deploy",
        stepId: "apply",
        prompt: "Review the plan",
      },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.approvalRequired.stepId, "apply");
    assertEquals(parsed.approvalRequired.jobId, "deploy");
    assertEquals(parsed.approvalRequired.prompt, "Review the plan");
    assertEquals(parsed.approvalRequired.workflowName, "test-pipeline");
    assertEquals(parsed.approvalRequired.runId, "run-1");
  } finally {
    console.log = originalLog;
  }
});

async function renderNestedSuspension(
  gates: WorkflowRunEvent[],
  nested: { workflowName: string; runId: string },
): Promise<Record<string, Record<string, unknown>>> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    await consumeStream(
      toStream([
        ...gates,
        {
          kind: "suspended",
          run: makeRunView("succeeded"),
          jobId: "main",
          stepId: "call-child",
          prompt: "",
          nested,
        },
      ]),
      renderer.handlers(),
    );
    assertEquals(logs.length, 1);
    return JSON.parse(logs[0]);
  } finally {
    console.log = originalLog;
  }
}

Deno.test("JsonWorkflowRunRenderer: a nested suspension names the nested run's gate in approvalRequired", async () => {
  const parsed = await renderNestedSuspension([{
    kind: "approval_requested",
    runId: "child-1",
    workflowName: "child",
    jobId: "child-job",
    stepId: "gate",
    prompt: "Approve the child?",
  }], { workflowName: "child", runId: "child-1" });
  assertEquals(parsed.approvalRequired, {
    workflowName: "child",
    runId: "child-1",
    stepId: "gate",
    jobId: "child-job",
    prompt: "Approve the child?",
  });
  assertEquals(parsed.waitingOnNestedRun, {
    workflowName: "child",
    runId: "child-1",
  });
});

Deno.test("JsonWorkflowRunRenderer: a suspension two levels deep names the innermost gate", async () => {
  const parsed = await renderNestedSuspension([{
    kind: "approval_requested",
    runId: "leaf-1",
    workflowName: "leaf",
    jobId: "leaf-job",
    stepId: "gate",
    prompt: "Approve the leaf?",
  }], { workflowName: "middle", runId: "middle-1" });
  assertEquals(parsed.approvalRequired.workflowName, "leaf");
  assertEquals(parsed.approvalRequired.runId, "leaf-1");
  assertEquals(parsed.approvalRequired.stepId, "gate");
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension with no gate in the stream names the waiting step", async () => {
  const parsed = await renderNestedSuspension([], {
    workflowName: "child",
    runId: "child-1",
  });
  assertEquals(parsed.approvalRequired.workflowName, "test-pipeline");
  assertEquals(parsed.approvalRequired.runId, "run-1");
  assertEquals(parsed.approvalRequired.stepId, "call-child");
});

Deno.test("createWorkflowRunRenderer: factory returns correct type per mode", () => {
  const logRenderer = createWorkflowRunRenderer("log", {
    workflowName: "w",
  });
  const jsonRenderer = createWorkflowRunRenderer("json", {
    workflowName: "w",
  });

  assertEquals(typeof logRenderer.handlers, "function");
  assertEquals(typeof logRenderer.workflowFailed, "function");
  assertEquals(typeof jsonRenderer.handlers, "function");
  assertEquals(typeof jsonRenderer.workflowFailed, "function");
});

async function renderFailedRun(
  runView: WorkflowRunView,
  commandTarget?: string,
): Promise<string> {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    commandTarget,
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  return lines.join("\n");
}

Deno.test("ConsoleWorkflowRunRenderer: failed run prints the retry command", async () => {
  const output = await renderFailedRun(makeRunView("failed"));
  assertStringIncludes(
    output,
    "To retry failed steps:  swamp workflow resume test-pipeline --run run-1",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: retry command keeps the command target", async () => {
  const output = await renderFailedRun(
    makeRunView("failed"),
    " --server wss://swamp.example.com",
  );
  assertStringIncludes(
    output,
    "swamp workflow resume test-pipeline --run run-1 --server wss://swamp.example.com",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: failed run without a failed step points to its logs", async () => {
  const runView = makeRunView("failed");
  runView.jobs[0].steps[0].status = "pending";
  const output = await renderFailedRun(runView, " --repo-dir ./infra");
  assertStringIncludes(
    output,
    "To inspect the run:  swamp workflow history logs run-1 --repo-dir ./infra",
  );
  assertEquals(output.includes("To retry failed steps"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: an allowed failure is not offered for retry", async () => {
  const runView = makeRunView("failed");
  runView.jobs[0].steps[0].allowedFailure = true;
  const output = await renderFailedRun(runView);
  assertEquals(output.includes("To retry failed steps"), false);
  assertStringIncludes(output, "swamp workflow history logs run-1");
});

Deno.test("ConsoleWorkflowRunRenderer: a step stranded by a workflow change points to a new run", async () => {
  const runView = makeRunView("failed");
  runView.jobs[0].steps[0].failureKind = "workflow_changed";
  const output = await renderFailedRun(runView, " --repo-dir ./infra");
  assertStringIncludes(
    output,
    "To start a new run:  swamp workflow run test-pipeline --repo-dir ./infra",
  );
  assertEquals(output.includes("To retry failed steps"), false);
  assertEquals(output.includes("history get"), false);
  assertEquals(output.includes("A step did not run"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: the new-run hint points to the run's inputs in JSON, on its own line", async () => {
  const runView = makeRunView("failed");
  runView.inputs = { env: "prod" };
  runView.jobs[0].steps[0].failureKind = "workflow_changed";
  const output = await renderFailedRun(
    runView,
    " --server wss://swamp.example.com",
  );
  const lines = output.split("\n");
  const hint = lines.findIndex((l) => l.includes("To start a new run:"));
  assertStringIncludes(
    lines[hint],
    "swamp workflow run test-pipeline --server wss://swamp.example.com",
  );
  assertStringIncludes(
    lines[hint + 1],
    "Run inputs:          swamp workflow history get run-1 --json --server wss://swamp.example.com",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: says why a new run is needed when a real failure is reported first", async () => {
  const runView = makeRunView("failed");
  runView.jobs[0].steps.push({
    name: "fetch-b",
    status: "failed",
    error: "Not run",
    failureKind: "workflow_changed",
  });
  const output = await renderFailedRun(runView);
  assertStringIncludes(output, "connection refused");
  assertStringIncludes(
    output,
    "A step did not run because the workflow or a forEach collection changed since the run.",
  );
  assertStringIncludes(
    output,
    "To start a new run:  swamp workflow run test-pipeline",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: suspended hints keep the command target", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    commandTarget: " --server ws://build-host:9000",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "deploy",
      stepId: "apply",
      prompt: "Review the plan",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "deploy",
      stepId: "apply",
      prompt: "Review the plan",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  const target = "--run run-1 --server ws://build-host:9000";
  assertStringIncludes(
    output,
    `swamp workflow approve test-pipeline apply --run run-1 --resume --server ws://build-host:9000`,
  );
  assertStringIncludes(
    output,
    `swamp workflow reject test-pipeline apply ${target}`,
  );
  assertEquals(output.includes("swamp workflow resume"), false);
});

Deno.test("JsonWorkflowRunRenderer: a failed run keeps its step error code and carries no retry hint", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
      commandTarget: " --server ws://build-host:9000",
    });
    const run = makeRunView("failed");
    run.jobs[0].steps[0].errorCode = "deployment_refused";
    await consumeStream(
      toStream(simpleEvents(run)),
      renderer.handlers(),
    );
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.status, "failed");
    assertEquals(parsed.jobs[0].steps[0].errorCode, "deployment_refused");
    assertEquals(logs[0].includes("To retry"), false);
    assertEquals(logs[0].includes("build-host"), false);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("WorkflowRunRenderer: error event carries the cause's marked paths (swamp-club#2830)", () => {
  const path = "/srv/acme/final report";
  for (const mode of ["log", "json"] as const) {
    const handlers = createWorkflowRunRenderer(mode, {
      workflowName: "test-pipeline",
    }).handlers();
    const error = assertThrows(
      () =>
        handlers.error({
          kind: "error",
          error: {
            code: "execution_failed",
            message: `cannot read ${path}`,
            cause: markErrorPaths(new Error(`cannot read ${path}`), [path]),
          },
        }),
      UserError,
      "cannot read",
    );
    assertEquals(error.code, "execution_failed");
    assertEquals(errorPaths(error), [path]);
  }
});

async function renderWorkflowReport(
  markdown: string,
  verbose = false,
): Promise<string[]> {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
    verbose,
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const stepCompleted = events.findIndex((e) => e.kind === "step_completed");
  events.splice(
    stepCompleted,
    0,
    {
      kind: "report_started",
      reportName: "@test/summary-report",
      scope: "method",
      jobId: "extract",
      stepId: "fetch",
    },
    {
      kind: "report_completed",
      reportName: "@test/summary-report",
      scope: "method",
      markdown,
      json: {},
      jobId: "extract",
      stepId: "fetch",
    },
  );
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  return lines.join("\n").split("\n");
}

Deno.test("ConsoleWorkflowRunRenderer: report with whitespace-only markdown prints nothing", async () => {
  const lines = await renderWorkflowReport(" \n");
  const output = lines.join("\n");
  assertEquals(output.includes("@test/summary-report"), false);
  assertEquals(output.includes("── Report:"), false);
  assertStringIncludes(output, "Completed");
});

Deno.test("ConsoleWorkflowRunRenderer: report frame header and closing rule have the same width", async () => {
  const lines = await renderWorkflowReport("# Summary\n\nAll good.");
  const headerIndex = lines.findIndex((l) =>
    l.startsWith("── Report: @test/summary-report ")
  );
  assertEquals(headerIndex >= 0, true);
  const closing = lines.slice(headerIndex + 1).find((l) => /^─+$/.test(l));
  assertEquals(closing !== undefined, true);
  assertEquals(lines[headerIndex].length, closing!.length);
  assertStringIncludes(lines.join("\n"), "All good.");
});

Deno.test("ConsoleWorkflowRunRenderer: verbose renders the frame of a report with empty markdown", async () => {
  const lines = await renderWorkflowReport("", true);
  const output = lines.join("\n");
  assertStringIncludes(output, "Report @test/summary-report");
  const headerIndex = lines.findIndex((l) =>
    l.startsWith("── Report: @test/summary-report ")
  );
  assertEquals(headerIndex >= 0, true);
  const closing = lines.slice(headerIndex + 1).find((l) => /^─+$/.test(l));
  assertEquals(closing !== undefined, true);
  assertEquals(lines[headerIndex].length, closing!.length);
});

Deno.test("ConsoleWorkflowRunRenderer: a parent waiting on a nested run names the nested run's gate and the parent's resume (swamp-club#2736)", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "parent-run",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "approval_requested",
      runId: "child-run",
      workflowName: "child",
      jobId: "main",
      stepId: "gate",
      prompt: "Approve the child",
    },
    {
      kind: "suspended",
      run: { ...makeRunView("succeeded"), id: "parent-run" },
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-run" },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(
    output,
    "swamp workflow approve child gate --run child-run",
  );
  assertStringIncludes(output, "waits on nested workflow child run child-run");
  assertStringIncludes(output, "swamp workflow resume parent --run parent-run");
  assertEquals(output.includes("approve parent gate"), false);
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension names the nested run (swamp-club#2736)", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "parent",
    });
    await consumeStream(
      toStream([
        {
          kind: "started",
          runId: "parent-run",
          workflowName: "parent",
          jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
        },
        {
          kind: "suspended",
          run: makeRunView("succeeded"),
          jobId: "main",
          stepId: "call-child",
          prompt: "",
          nested: { workflowName: "child", runId: "child-run" },
        },
      ]),
      renderer.handlers(),
    );
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.waitingOnNestedRun, {
      workflowName: "child",
      runId: "child-run",
    });
    assertEquals(parsed.approvalRequired.stepId, "call-child");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("ConsoleWorkflowRunRenderer: a step name carrying an escape sequence never reaches the terminal raw from the approval block (swamp-club#3027)", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const stepId = "apply\u001b]0;pwned\u0007";
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "deploy",
      stepId,
      prompt: "Review the plan",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "deploy",
      stepId,
      prompt: "Review the plan",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("\u001b]0;pwned"), false);
  assertStringIncludes(
    output,
    "swamp workflow approve test-pipeline $'apply\\x1b]0;pwned\\x07' --run run-1",
  );
  assertStringIncludes(
    output,
    "swamp workflow reject test-pipeline $'apply\\x1b]0;pwned\\x07' --run run-1",
  );
  assertStringIncludes(
    output,
    "awaiting approval on step apply\\x1b]0;pwned\\x07",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a plain ESC in a step name is escaped in the approval block", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "deploy",
      stepId: "ap\u001bply",
      prompt: "Review the plan",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("\u001b"), false);
  assertStringIncludes(
    output,
    "swamp workflow approve test-pipeline $'ap\\x1bply' --run run-1",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: the approval block shell-quotes a step name with a space, as the other hints do", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "test-pipeline",
      jobs: [{ id: "deploy", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "deploy",
      stepId: "verify build",
      prompt: "Review the plan",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "deploy",
      stepId: "verify build",
      prompt: "Review the plan",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(
    output,
    "swamp workflow approve test-pipeline 'verify build' --run run-1",
  );
  assertStringIncludes(
    output,
    "swamp workflow reject test-pipeline 'verify build' --run run-1",
  );
  assertStringIncludes(output, "awaiting approval on step verify build");
});

const WAIT_ID = "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90";
const WAIT_DEADLINE = "2026-01-02T00:00:00.000Z";

Deno.test("ConsoleWorkflowRunRenderer: a run suspended on a signal wait shows the wait ID and the signal and resume commands", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "release",
  });
  const events: WorkflowRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "release",
      jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "release" },
    {
      kind: "signal_wait_requested",
      runId: "run-1",
      workflowName: "release",
      jobId: "release",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "signal required on step review");
  assertEquals(output.includes("waiting waiting"), false);
  assertStringIncludes(output, WAIT_DEADLINE);
  assertStringIncludes(output, "Suspended");
  assertStringIncludes(output, `step review waits for signal ${WAIT_ID}`);
  assertStringIncludes(
    output,
    `swamp workflow signal ${WAIT_ID} --payload '<json>'`,
  );
  assertStringIncludes(output, "swamp workflow resume release --run run-1");
  assertEquals(output.includes("workflow approve"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: a run on a server prints the signal and resume commands with the server target", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "release",
    commandTarget: " --server ws://localhost:9090",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "release",
      jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const signalLine = lines.find((line) => line.includes("workflow signal"));
  const resumeLine = lines.find((line) => line.includes("workflow resume"));
  assertStringIncludes(
    signalLine ?? "",
    `swamp workflow signal ${WAIT_ID} --payload '<json>' --server ws://localhost:9090`,
  );
  assertStringIncludes(resumeLine ?? "", "--server ws://localhost:9090");
});

Deno.test("ConsoleWorkflowRunRenderer: the signal command keeps a local repository target", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "release",
    commandTarget: " --repo-dir /repo",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "release",
      jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "release" },
    {
      kind: "signal_wait_requested",
      runId: "run-1",
      jobId: "release",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const signalLines = lines.filter((line) => line.includes("workflow signal"));
  assertEquals(signalLines.length, 2);
  for (const line of signalLines) {
    assertStringIncludes(
      line,
      `swamp workflow signal ${WAIT_ID} --payload '<json>' --repo-dir /repo`,
    );
  }
});

Deno.test("ConsoleWorkflowRunRenderer: a matching run kept because it waits for a signal is reported with its wait IDs", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "release",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "superseded_runs",
      cancelledRunIds: [],
      skippedRuns: [{ runId: "run-0", waitIds: [WAIT_ID] }],
    },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "release",
      jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Kept");
  assertStringIncludes(
    output,
    `suspended run run-0 (matching inputs) still waits for a signal: ${WAIT_ID}`,
  );
  assertEquals(output.includes("Superseded"), false);
});

async function renderJson(
  events: WorkflowRunEvent[],
): Promise<{ stdout: unknown[]; stderr: unknown[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "release",
    });
    await consumeStream(toStream(events), renderer.handlers());
    return {
      stdout: stdout.map((line) => JSON.parse(line)),
      stderr: stderr.map((line) => JSON.parse(line)),
    };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

Deno.test("JsonWorkflowRunRenderer: a run suspended on a signal wait reports signalRequired with the wait ID, not approvalRequired", async () => {
  const { stdout } = await renderJson([
    {
      kind: "signal_wait_requested",
      runId: "run-1",
      workflowName: "release",
      jobId: "release",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ]);

  assertEquals(stdout.length, 1);
  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.signalRequired, {
    workflowName: "test-pipeline",
    runId: "run-1",
    stepId: "review",
    jobId: "release",
    waitId: WAIT_ID,
    deadline: WAIT_DEADLINE,
  });
  assertEquals(parsed.approvalRequired, undefined);
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension names the nested run's signal wait", async () => {
  const { stdout } = await renderJson([
    {
      kind: "signal_wait_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "child-job",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ]);

  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.signalRequired, {
    workflowName: "child",
    runId: "child-1",
    stepId: "review",
    jobId: "child-job",
    waitId: WAIT_ID,
    deadline: WAIT_DEADLINE,
  });
  assertEquals(parsed.approvalRequired, undefined);
  assertEquals(parsed.waitingOnNestedRun, {
    workflowName: "child",
    runId: "child-1",
  });
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension with a gate in the stream still names the gate", async () => {
  const { stdout } = await renderJson([
    {
      kind: "signal_wait_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "child-job",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "approval_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "child-job",
      stepId: "gate",
      prompt: "Approve?",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ]);

  const parsed = stdout[0] as Record<string, Record<string, unknown>>;
  assertEquals(parsed.approvalRequired.stepId, "gate");
  assertEquals(parsed.signalRequired, undefined);
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension names the nested run's wait, not a sibling run's earlier gate", async () => {
  const { stdout } = await renderJson([
    {
      kind: "approval_requested",
      runId: "child-a",
      workflowName: "child",
      jobId: "child-job",
      stepId: "gate",
      prompt: "Approve?",
    },
    {
      kind: "signal_wait_requested",
      runId: "child-b",
      workflowName: "child",
      jobId: "child-job",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child-b",
      prompt: "",
      nested: { workflowName: "child", runId: "child-b" },
    },
  ]);

  const parsed = stdout[0] as Record<string, Record<string, unknown>>;
  assertEquals(parsed.signalRequired.runId, "child-b");
  assertEquals(parsed.signalRequired.waitId, WAIT_ID);
  assertEquals(parsed.approvalRequired, undefined);
});

Deno.test("JsonWorkflowRunRenderer: skipped supersedes go to stderr with their wait IDs", async () => {
  const { stdout, stderr } = await renderJson([
    {
      kind: "superseded_runs",
      cancelledRunIds: [],
      skippedRuns: [{ runId: "run-0", waitIds: [WAIT_ID] }],
    },
  ]);

  assertEquals(stdout, []);
  assertEquals(stderr, [{
    event: "superseded_runs",
    cancelledRunIds: [],
    skippedRuns: [{ runId: "run-0", waitIds: [WAIT_ID] }],
  }]);
});

function waitingRunView(
  steps: WorkflowRunView["jobs"][number]["steps"],
): WorkflowRunView {
  return {
    ...makeRunView("succeeded"),
    jobs: [{ name: "release", status: "running", steps }],
  };
}

Deno.test("JsonWorkflowRunRenderer: a run with several waits lists every one in signalWaits", async () => {
  const other = "11111111-1111-4111-8111-111111111111";
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: waitingRunView([
        {
          name: "review-eu",
          status: "waiting",
          wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
        },
        {
          name: "review-us",
          status: "waiting",
          wait: { id: other, deadline: WAIT_DEADLINE },
        },
        {
          name: "review-done",
          status: "succeeded",
          wait: { id: "22222222-2222-4222-8222-222222222222", deadline: "x" },
        },
      ]),
      jobId: "release",
      stepId: "review-eu",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ]);

  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.signalWaits, [
    {
      stepId: "review-eu",
      jobId: "release",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      stepId: "review-us",
      jobId: "release",
      waitId: other,
      deadline: WAIT_DEADLINE,
    },
  ]);
  assertEquals(
    (parsed.signalRequired as Record<string, unknown>).waitId,
    WAIT_ID,
  );
});

Deno.test("JsonWorkflowRunRenderer: a gate beside a wait reports the gate and still lists the wait", async () => {
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: waitingRunView([
        { name: "gate", status: "waiting_approval" },
        {
          name: "review",
          status: "waiting",
          wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
        },
      ]),
      jobId: "release",
      stepId: "gate",
      prompt: "Approve?",
    },
  ]);

  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(
    (parsed.approvalRequired as Record<string, unknown>).stepId,
    "gate",
  );
  assertEquals(parsed.signalRequired, undefined);
  assertEquals(parsed.signalWaits, [{
    stepId: "review",
    jobId: "release",
    waitId: WAIT_ID,
    deadline: WAIT_DEADLINE,
  }]);
});

Deno.test("JsonWorkflowRunRenderer: a run suspended only on a gate has no signalWaits", async () => {
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: waitingRunView([{ name: "gate", status: "waiting_approval" }]),
      jobId: "release",
      stepId: "gate",
      prompt: "Approve?",
    },
  ]);

  assertEquals(
    "signalWaits" in (stdout[0] as Record<string, unknown>),
    false,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a parent suspended on a child that waits for a signal says to signal, not approve", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "signal_wait_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "main",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "signal its wait as shown above");
  assertEquals(output.includes("approve its gate"), false);
  assertStringIncludes(output, "swamp workflow resume child --run child-1");
});

Deno.test("ConsoleWorkflowRunRenderer: a parent suspended on a child that showed neither a gate nor a wait names both ways to decide it", async () => {
  // A server that predates nestedSignalWaits names no wait, and its stream
  // carries no signal_wait_requested.
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "approve its gate or signal its wait, then");
  assertEquals(output.includes("as shown above"), false);
  assertStringIncludes(output, "swamp workflow resume child --run child-1");
});

const NESTED_WAIT = {
  workflowId: "wf-child",
  workflowName: "child",
  runId: "child-1",
  jobId: "child-job",
  stepId: "review",
  waitId: WAIT_ID,
  deadline: WAIT_DEADLINE,
};

Deno.test("ConsoleWorkflowRunRenderer: a run on a server names a nested run's wait from the suspension, with a signal command for the server", async () => {
  // a remote stream carries no signal_wait_requested, so the suspended event's
  // nestedSignalWaits is all the client is told
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
    commandTarget: " --server ws://localhost:9090",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
      nestedSignalWaits: [NESTED_WAIT],
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(
    output,
    `signal required on step review in nested workflow child until ${WAIT_DEADLINE}`,
  );
  assertStringIncludes(
    output,
    `swamp workflow signal ${WAIT_ID} --payload '<json>' --server ws://localhost:9090`,
  );
  assertStringIncludes(output, "signal its wait as shown above");
  assertEquals(output.includes("approve its gate"), false);
});

Deno.test("ConsoleWorkflowRunRenderer: a nested wait shown when it was requested is not printed again at the suspension", async () => {
  const renderer = createWorkflowRunRenderer("log", { workflowName: "parent" });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "signal_wait_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "main",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
      nestedSignalWaits: [NESTED_WAIT],
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(
    lines.filter((line) => line.includes("workflow signal")).length,
    1,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a run suspended on its own gate also names a nested run's wait", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
    commandTarget: " --server ws://localhost:9090",
  });
  const events: WorkflowRunEvent[] = [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "gate",
      prompt: "Approve?",
      nestedSignalWaits: [NESTED_WAIT],
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "swamp workflow approve");
  assertStringIncludes(
    output,
    `swamp workflow signal ${WAIT_ID} --payload '<json>' --server ws://localhost:9090`,
  );
});

Deno.test("JsonWorkflowRunRenderer: a nested suspension names the nested run's wait from the suspension when the stream requested none", async () => {
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
      nestedSignalWaits: [NESTED_WAIT],
    },
  ]);

  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.signalRequired, {
    workflowName: "child",
    runId: "child-1",
    stepId: "review",
    jobId: "child-job",
    waitId: WAIT_ID,
    deadline: WAIT_DEADLINE,
  });
  assertEquals(parsed.approvalRequired, undefined);
  assertEquals(parsed.nestedSignalWaits, [NESTED_WAIT]);
});

Deno.test("JsonWorkflowRunRenderer: a wait named for a grandchild is reported when the direct child requested nothing", async () => {
  const grandchild = { ...NESTED_WAIT, workflowName: "leaf", runId: "leaf-1" };
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
      nestedSignalWaits: [grandchild],
    },
  ]);

  const parsed = stdout[0] as Record<string, { runId: string }>;
  assertEquals(parsed.signalRequired.runId, "leaf-1");
});

Deno.test("JsonWorkflowRunRenderer: a suspension with no nested wait carries no nestedSignalWaits", async () => {
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "release",
      stepId: "gate",
      prompt: "Approve?",
    },
  ]);

  assertEquals(
    "nestedSignalWaits" in (stdout[0] as Record<string, unknown>),
    false,
  );
});

// What a caller who may read the leaf workflow but not the middle one is
// sent: redaction removed `nested`, and the leaf's wait is still named.
const HIDDEN_CHILD_SUSPENSION: WorkflowRunEvent = {
  kind: "suspended",
  run: waitingRunView([{ name: "call-nested", status: "waiting_approval" }]),
  jobId: "release",
  stepId: "call-nested",
  prompt: "",
  nestedSignalWaits: [{
    ...NESTED_WAIT,
    workflowName: "leaf",
    runId: "leaf-1",
  }],
};

Deno.test("JsonWorkflowRunRenderer: a suspension whose direct nested run is hidden still reports the named wait as signalRequired", async () => {
  const { stdout } = await renderJson([HIDDEN_CHILD_SUSPENSION]);

  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.signalRequired, {
    workflowName: "leaf",
    runId: "leaf-1",
    stepId: "review",
    jobId: "child-job",
    waitId: WAIT_ID,
    deadline: WAIT_DEADLINE,
  });
  assertEquals(parsed.approvalRequired, undefined);
});

Deno.test("ConsoleWorkflowRunRenderer: a suspension whose direct nested run is hidden offers no approve command, and names the wait it may", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "top",
    commandTarget: " --server ws://localhost:9090",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([
        {
          kind: "started",
          runId: "run-1",
          workflowName: "top",
          jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
        },
        HIDDEN_CHILD_SUSPENSION,
      ]),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "step call-nested waits on a nested run");
  assertEquals(output.includes("workflow approve"), false);
  assertEquals(output.includes("awaiting approval"), false);
  assertStringIncludes(
    output,
    `swamp workflow signal ${WAIT_ID} --payload '<json>' --server ws://localhost:9090`,
  );
  assertStringIncludes(
    output,
    "swamp workflow resume leaf --run leaf-1 --server ws://localhost:9090",
  );
  assertStringIncludes(output, "swamp workflow resume top --run run-1");
});

Deno.test("ConsoleWorkflowRunRenderer: a step waiting on a signal wait that cannot be read is not taken for a nested run", async () => {
  const renderer = createWorkflowRunRenderer("log", { workflowName: "top" });
  const run = waitingRunView([{ name: "review", status: "waiting" }]);
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([
        {
          kind: "started",
          runId: "run-1",
          workflowName: "top",
          jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
        },
        {
          kind: "suspended",
          run,
          jobId: run.jobs[0].name,
          stepId: "review",
          prompt: "",
        },
      ]),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Suspended");
  assertEquals(output.includes("waits on a nested run"), false);
});

function threeLevelEvents(requested: boolean): WorkflowRunEvent[] {
  return [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "top",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    ...(requested
      ? [{
        kind: "signal_wait_requested" as const,
        runId: "leaf-1",
        workflowName: "leaf",
        jobId: "main",
        stepId: "review",
        waitId: WAIT_ID,
        deadline: WAIT_DEADLINE,
      }]
      : []),
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-middle",
      prompt: "",
      nested: { workflowName: "middle", runId: "middle-1" },
      nestedSignalWaits: [
        { ...NESTED_WAIT, workflowName: "leaf", runId: "leaf-1" },
      ],
    },
  ];
}

for (const requested of [false, true]) {
  Deno.test(
    `ConsoleWorkflowRunRenderer: a wait two levels down says to resume the run that holds it before the run above it (wait ${
      requested ? "shown when requested" : "named only by the suspension"
    })`,
    async () => {
      const renderer = createWorkflowRunRenderer("log", {
        workflowName: "top",
      });
      const lines = await captureOutputAsync(async () => {
        await consumeStream(
          toStream(threeLevelEvents(requested)),
          renderer.handlers(),
        );
      });
      const output = lines.join("\n");
      assertEquals(
        lines.filter((line) => line.includes("workflow signal")).length,
        1,
      );
      const leaf = output.indexOf("swamp workflow resume leaf --run leaf-1");
      const middle = output.indexOf(
        "once the run it waits on finishes,  swamp workflow resume middle --run middle-1",
      );
      const top = output.indexOf("swamp workflow resume top --run run-1");
      assert(leaf >= 0 && middle > leaf && top > middle, output);
      assertEquals(output.includes("approve its gate"), false);
    },
  );
}

Deno.test("JsonWorkflowRunRenderer: a wait named for another run does not displace a gate another run requested", async () => {
  // Two nested steps: the one the suspension names waits on a gate further
  // down, and the wait named belongs to its sibling.
  const { stdout } = await renderJson([
    {
      kind: "approval_requested",
      runId: "leaf-gate-1",
      workflowName: "leaf",
      jobId: "main",
      stepId: "gate",
      prompt: "Ship it?",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
      nestedSignalWaits: [
        { ...NESTED_WAIT, workflowName: "sibling", runId: "sibling-1" },
      ],
    },
  ]);

  const parsed = stdout[0] as Record<string, { runId: string } | undefined>;
  assertEquals(parsed.approvalRequired?.runId, "leaf-gate-1");
  assertEquals(parsed.signalRequired, undefined);
});

Deno.test("ConsoleWorkflowRunRenderer: a suspension whose step is not in the run view keeps the gate wording", async () => {
  const renderer = createWorkflowRunRenderer("log", { workflowName: "top" });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([
        {
          kind: "started",
          runId: "run-1",
          workflowName: "top",
          jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
        },
        {
          kind: "suspended",
          run: makeRunView("succeeded"),
          jobId: "nowhere",
          stepId: "gone",
          prompt: "",
        },
      ]),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertEquals(output.includes("waits on a nested run"), false);
  assertStringIncludes(output, "awaiting approval on step gone");
});

Deno.test("renderWorkflowRunAccepted: json mode prints the run id and that the run is detached", async () => {
  const lines = await captureOutputAsync(() => {
    renderWorkflowRunAccepted(
      { runId: "run-1", workflowName: "deploy" },
      "json",
      " --server ws://host:9090",
    );
    return Promise.resolve();
  });
  assertEquals(lines.length, 1);
  assertEquals(JSON.parse(lines[0]), {
    runId: "run-1",
    workflowName: "deploy",
    status: "running",
    detached: true,
  });
});

Deno.test("renderWorkflowRunAccepted: log mode names the run and the commands that follow it up on the same server", async () => {
  const lines = await captureOutputAsync(() => {
    renderWorkflowRunAccepted(
      { runId: "run-1", workflowName: "deploy" },
      "log",
      " --server ws://host:9090",
    );
    return Promise.resolve();
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Accepted workflow deploy (run: run-1)");
  assertStringIncludes(
    output,
    "swamp workflow history get run-1 --server ws://host:9090",
  );
  assertStringIncludes(
    output,
    "swamp workflow history logs run-1 --server ws://host:9090",
  );
  assertStringIncludes(
    output,
    "swamp workflow cancel --run run-1 --server ws://host:9090",
  );
});

Deno.test("renderWorkflowRunAccepted: log mode escapes control characters in the server's run id", async () => {
  const lines = await captureOutputAsync(() => {
    renderWorkflowRunAccepted(
      { runId: "run\u001b]0;x\u0007", workflowName: "deploy" },
      "log",
    );
    return Promise.resolve();
  });
  const output = lines.join("\n");
  assertEquals(output.includes("\u001b"), false);
  assertEquals(output.includes("\u0007"), false);
  assertStringIncludes(output, "(run: run\\x1b]0;x\\x07)");
});

// a keyed wait is signalled by key as well as by ID, and a step refused with
// wait_key_held names the wait that holds the key

const KEY_TARGET = " --server ws://localhost:9090";
const BY_KEY =
  "swamp workflow signal --workflow release --key kitchen-verdict --payload '<json>'";

const HOLDER = {
  workflowId: "wf-1",
  workflowName: "release",
  key: "kitchen-verdict",
  runId: "run-0",
  stepName: "review",
  waitId: WAIT_ID,
};

function keyHeldFailure(
  waitKeyHolder: typeof HOLDER | null = HOLDER,
): WorkflowRunEvent {
  return {
    kind: "step_failed",
    jobId: "release",
    stepId: "review",
    error: "wait_key_held",
    allowedFailure: true,
    ...(waitKeyHolder ? { waitKeyHolder } : {}),
  };
}

function releaseRunView(status: "succeeded" | "failed"): WorkflowRunView {
  return { ...makeRunView(status), workflowName: "release" };
}

async function renderLog(
  events: WorkflowRunEvent[],
  commandTarget?: string,
): Promise<string[]> {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "release",
    commandTarget,
  });
  return await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
}

const RELEASE_STARTED: WorkflowRunEvent = {
  kind: "started",
  runId: "run-1",
  workflowName: "release",
  jobs: [{ id: "release", stepCount: 1, dependsOn: [] }],
};

Deno.test("ConsoleWorkflowRunRenderer: a keyed wait prints the by-key command beside the by-ID one, when requested and at the suspension, with the target", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    {
      kind: "signal_wait_requested",
      runId: "run-1",
      jobId: "release",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
      key: "kitchen-verdict",
    },
    {
      kind: "suspended",
      run: releaseRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE, key: "kitchen-verdict" },
    },
  ], KEY_TARGET);
  const byId = lines.filter((line) =>
    line.includes(`swamp workflow signal ${WAIT_ID} --payload '<json>'`)
  );
  const byKey = lines.filter((line) => line.includes("--key"));
  assertEquals(byId.length, 2);
  assertEquals(byKey.length, 2);
  for (const line of byKey) {
    assertStringIncludes(line, `Or by key:  ${BY_KEY}${KEY_TARGET}`);
  }
  for (const line of byKey) {
    const at = lines.indexOf(line);
    assertStringIncludes(lines[at - 1], `signal ${WAIT_ID}`);
  }
});

Deno.test("ConsoleWorkflowRunRenderer: a key that is not a string, as a faulty server could send, prints the by-ID command only and does not throw", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    {
      kind: "suspended",
      run: releaseRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: {
        id: WAIT_ID,
        deadline: WAIT_DEADLINE,
        key: { not: "a string" } as unknown as string,
      },
    },
  ], KEY_TARGET);
  assert(
    lines.some((line) =>
      line.includes(`swamp workflow signal ${WAIT_ID} --payload '<json>'`)
    ),
  );
  assertEquals(lines.some((line) => line.includes("Or by key")), false);
});

Deno.test("ConsoleWorkflowRunRenderer: an unkeyed wait prints no by-key command", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    {
      kind: "signal_wait_requested",
      runId: "run-1",
      jobId: "release",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
    },
    {
      kind: "suspended",
      run: releaseRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ]);
  assertEquals(lines.some((line) => line.includes("--key")), false);
});

Deno.test("ConsoleWorkflowRunRenderer: a keyed nested wait prints the by-key command under the nested workflow's name", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "parent",
    commandTarget: KEY_TARGET,
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([
        {
          kind: "started",
          runId: "run-1",
          workflowName: "parent",
          jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
        },
        {
          kind: "suspended",
          run: makeRunView("succeeded"),
          jobId: "main",
          stepId: "call-child",
          prompt: "",
          nested: { workflowName: "child", runId: "child-1" },
          nestedSignalWaits: [{ ...NESTED_WAIT, key: "kitchen-verdict" }],
        },
      ]),
      renderer.handlers(),
    );
  });
  const byKey = lines.filter((line) => line.includes("--key"));
  assertEquals(byKey.length, 1);
  assertStringIncludes(
    byKey[0],
    `Or by key:  swamp workflow signal --workflow child --key kitchen-verdict --payload '<json>'${KEY_TARGET}`,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a step refused with wait_key_held names the holder under its failure, escaped", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    { kind: "step_started", jobId: "release", stepId: "review" },
    keyHeldFailure({ ...HOLDER, stepName: "rev\x1b[2Jiew" }),
    { kind: "completed", run: releaseRunView("succeeded") },
  ]);
  const output = lines.join("\n");
  assertStringIncludes(
    output,
    `key kitchen-verdict is held by step rev\\x1b[2Jiew of workflow release run run-0 (wait ${WAIT_ID})`,
  );
  assertEquals(output.includes("\x1b[2J"), false);
  const failedAt = lines.findIndex((line) => line.includes("failed review"));
  assertStringIncludes(lines[failedAt + 1], "is held by step");
});

Deno.test("ConsoleWorkflowRunRenderer: a holder missing a field, as a faulty server could send, prints no holder line and does not throw", async () => {
  const { stepName: _missing, ...partial } = HOLDER;
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    { kind: "step_started", jobId: "release", stepId: "review" },
    keyHeldFailure(partial as typeof HOLDER),
    { kind: "completed", run: releaseRunView("succeeded") },
  ]);
  assert(lines.some((line) => line.includes("failed review")));
  assertEquals(lines.some((line) => line.includes("is held by")), false);
});

Deno.test("ConsoleWorkflowRunRenderer: a step failure without a holder prints no holder line", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    { kind: "step_started", jobId: "release", stepId: "review" },
    keyHeldFailure(null),
    { kind: "completed", run: releaseRunView("succeeded") },
  ]);
  assertEquals(lines.some((line) => line.includes("is held by")), false);
});

Deno.test("JsonWorkflowRunRenderer: a keyed wait carries its key in signalRequired, signalWaits and nestedSignalWaits", async () => {
  const run = {
    ...waitingRunView([{
      name: "review",
      status: "waiting",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE, key: "kitchen-verdict" },
    }]),
    workflowName: "release",
  };
  const nested = { ...NESTED_WAIT, key: "child-key" };
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run,
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE, key: "kitchen-verdict" },
      nestedSignalWaits: [nested],
    },
  ]);
  const parsed = stdout[0] as Record<string, unknown> & {
    signalRequired: { key?: string };
    signalWaits: Array<{ key?: string }>;
    nestedSignalWaits: Array<{ key?: string }>;
  };
  assertEquals(parsed.signalRequired.key, "kitchen-verdict");
  assertEquals(parsed.signalWaits.map((w) => w.key), ["kitchen-verdict"]);
  assertEquals(parsed.nestedSignalWaits, [nested]);
  assertEquals("waitKeyHolders" in parsed, false);
});

Deno.test("JsonWorkflowRunRenderer: a nested keyed wait requested in the stream carries its key in signalRequired", async () => {
  const { stdout } = await renderJson([
    {
      kind: "signal_wait_requested",
      runId: "child-1",
      workflowName: "child",
      jobId: "child-job",
      stepId: "review",
      waitId: WAIT_ID,
      deadline: WAIT_DEADLINE,
      key: "child-key",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ]);
  const parsed = stdout[0] as { signalRequired: { key?: string } };
  assertEquals(parsed.signalRequired.key, "child-key");
});

Deno.test("JsonWorkflowRunRenderer: an unkeyed wait carries no key", async () => {
  const { stdout } = await renderJson([
    {
      kind: "suspended",
      run: waitingRunView([{
        name: "review",
        status: "waiting",
        wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
      }]),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
    },
  ]);
  const parsed = stdout[0] as {
    signalRequired: Record<string, unknown>;
    signalWaits: Array<Record<string, unknown>>;
  };
  assertEquals("key" in parsed.signalRequired, false);
  assertEquals("key" in parsed.signalWaits[0], false);
});

Deno.test("JsonWorkflowRunRenderer: a completed run carries the key holders its steps were refused with, and none without them", async () => {
  const run = releaseRunView("failed");
  const { stdout } = await renderJson([
    keyHeldFailure(),
    { kind: "completed", run },
  ]);
  assertEquals(stdout, [{ ...run, waitKeyHolders: [HOLDER] }]);

  const plain = await renderJson([
    keyHeldFailure(null),
    { kind: "completed", run },
  ]);
  assertEquals(plain.stdout, [run]);
});

Deno.test("JsonWorkflowRunRenderer: a cancelled run carries the key holders its steps were refused with", async () => {
  const run = releaseRunView("failed");
  const { stdout } = await renderJson([
    keyHeldFailure(),
    { kind: "cancelled", run },
  ]);
  assertEquals(stdout, [{ ...run, waitKeyHolders: [HOLDER] }]);

  const plain = await renderJson([{ kind: "cancelled", run }]);
  assertEquals(plain.stdout, [run]);
});

Deno.test("JsonWorkflowRunRenderer: a suspended run carries the key holders a step that may fail was refused with", async () => {
  const run = waitingRunView([{
    name: "other",
    status: "waiting",
    wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
  }]);
  const suspended: WorkflowRunEvent = {
    kind: "suspended",
    run,
    jobId: "release",
    stepId: "other",
    prompt: "",
    wait: { id: WAIT_ID, deadline: WAIT_DEADLINE },
  };
  const { stdout } = await renderJson([keyHeldFailure(), suspended]);
  const parsed = stdout[0] as Record<string, unknown>;
  assertEquals(parsed.waitKeyHolders, [HOLDER]);
  assert("signalRequired" in parsed);

  const gated = await renderJson([
    keyHeldFailure(),
    { kind: "suspended", run, jobId: "release", stepId: "gate", prompt: "ok" },
  ]);
  const gatedParsed = gated.stdout[0] as Record<string, unknown>;
  assertEquals(gatedParsed.waitKeyHolders, [HOLDER]);
  assert("approvalRequired" in gatedParsed);

  const plain = await renderJson([suspended]);
  assertEquals("waitKeyHolders" in (plain.stdout[0] as object), false);
});

Deno.test("ConsoleWorkflowRunRenderer: an artifact past the attribute budget says its content is not shown", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const runView = makeRunView("succeeded");
  runView.jobs[0].steps[0].dataArtifacts!.push({
    dataId: "d-omitted",
    name: "bulk-item",
    version: 1,
    tags: {},
    attributesOmitted: true,
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "bulk-item");
  assertStringIncludes(output, "content not shown: run output limit reached");
});

Deno.test("JsonWorkflowRunRenderer: an artifact past the attribute budget carries attributesOmitted", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const runView = makeRunView("succeeded");
    runView.jobs[0].steps[0].dataArtifacts!.push({
      dataId: "d-omitted",
      name: "bulk-item",
      version: 1,
      tags: {},
      attributesOmitted: true,
    });
    await consumeStream(toStream(simpleEvents(runView)), renderer.handlers());
    const parsed = JSON.parse(logs.at(-1)!);
    const artifact = parsed.jobs[0].steps[0].dataArtifacts.at(-1);
    assertEquals(artifact.attributesOmitted, true);
    assertEquals("attributes" in artifact, false);
  } finally {
    console.log = originalLog;
  }
});

function deeplyNestedRunView(
  status: "succeeded" | "cancelled",
): WorkflowRunView {
  const run = makeRunView(status);
  run.jobs[0].steps[0].dataArtifacts![0].attributes = deeplyNestedAttributes();
  return run;
}

const OUTCOME_STREAMS: {
  kind: string;
  status: "succeeded" | "cancelled";
  failed: boolean;
  events: (run: WorkflowRunView) => WorkflowRunEvent[];
}[] = [
  {
    kind: "completed",
    status: "succeeded",
    failed: false,
    events: (run) => simpleEvents(run),
  },
  {
    kind: "cancelled",
    status: "cancelled",
    failed: true,
    events: (run) => [{ kind: "cancelled", run }],
  },
  {
    kind: "suspended",
    status: "succeeded",
    failed: false,
    events: (run) => [{
      kind: "suspended",
      run,
      jobId: "extract",
      stepId: "fetch",
      prompt: "Approve?",
    }],
  },
];

for (const outcome of OUTCOME_STREAMS) {
  Deno.test(`JsonWorkflowRunRenderer: a ${outcome.kind} run whose attributes nest past JSON.stringify's stack limit prints whole`, async () => {
    const run = deeplyNestedRunView(outcome.status);
    assertThrows(() => JSON.stringify(run, null, 2), RangeError);
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    const lines = await captureOutputAsync(async () => {
      await consumeStream(toStream(outcome.events(run)), renderer.handlers());
    });
    assertEquals(renderer.workflowFailed(), outcome.failed);
    assertEquals(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assertEquals(parsed.status, outcome.status);
    assertEquals(
      nestedTreeDepth(parsed.jobs[0].steps[0].dataArtifacts[0].attributes),
      { depth: 6_000, leaf: [0, 1, 2] },
    );
  });
}

Deno.test("JsonWorkflowRunRenderer: a run whose JSON cannot be printed is reported as unprinted output naming the run and its saved status", async () => {
  const renderer = createWorkflowRunRenderer("json", {
    workflowName: "test-pipeline",
  });
  const originalLog = console.log;
  console.log = () => {
    throw new Error("no space left on device");
  };
  try {
    const error = await assertRejects(
      () =>
        consumeStream(
          toStream(simpleEvents(makeRunView("succeeded"))),
          renderer.handlers(),
        ),
      UserError,
    );
    assertStringIncludes(error.message, "run-1");
    assertStringIncludes(error.message, "status succeeded");
    assertStringIncludes(error.message, "JSON output could not be written");
    assertStringIncludes(error.message, "no space left on device");
    assertEquals(error.message.includes("total_records"), false);
  } finally {
    console.log = originalLog;
  }
});

const PLAN_GATE_PROMPT = {
  gate: "plan" as const,
  job: "patch",
  selector: { labels: { fleet: "web" } },
  members: [
    { worker: "w-1", disposition: "dispatch", batch: 0 },
    { worker: "w-2", disposition: "excluded", reason: "draining" },
  ],
  batches: [["w-1"]],
  budget: { allowed: 0 },
};

function gateEvents(withGate: boolean): WorkflowRunEvent[] {
  const prompt =
    "Approve the fan-out plan of job 'patch' before any lane starts";
  return [
    { kind: "validating_inputs" },
    { kind: "evaluating_workflow" },
    {
      kind: "started",
      runId: "run-1",
      workflowName: "fleet",
      jobs: [{ id: "patch", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "patch" },
    {
      kind: "approval_requested",
      runId: "run-1",
      jobId: "patch",
      stepId: "patch[approve-plan]",
      prompt,
      ...(withGate ? { fanOutGate: PLAN_GATE_PROMPT } : {}),
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "patch",
      stepId: "patch[approve-plan]",
      prompt,
      ...(withGate ? { fanOutGate: PLAN_GATE_PROMPT } : {}),
    },
  ];
}

Deno.test("ConsoleWorkflowRunRenderer: a fan-out gate prints its members, batches and budget under the prompt", async () => {
  const renderer = createWorkflowRunRenderer("log", { workflowName: "fleet" });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(gateEvents(true)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "approval required");
  assertStringIncludes(output, "Selector: fleet=web");
  assertStringIncludes(output, "w-1: dispatch, lane in batch 1");
  assertStringIncludes(output, "w-2: excluded (draining), no lane");
  assertStringIncludes(output, "Batch 1: w-1");
  assertStringIncludes(output, "Budget: 0 failed lane(s) allowed");
  assertStringIncludes(
    output,
    "swamp workflow approve fleet 'patch[approve-plan]'",
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a gate without fan-out data prints no plan lines", async () => {
  const renderer = createWorkflowRunRenderer("log", { workflowName: "fleet" });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(gateEvents(false)), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("Selector:"), false);
  assertEquals(output.includes("Budget:"), false);
});

Deno.test("JsonWorkflowRunRenderer: a fan-out gate carries its prompt data in approvalRequired", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "fleet",
    });
    await consumeStream(toStream(gateEvents(true)), renderer.handlers());
  } finally {
    console.log = originalLog;
  }
  const parsed = JSON.parse(logs.at(-1)!);
  assertEquals(parsed.approvalRequired.stepId, "patch[approve-plan]");
  assertEquals(parsed.approvalRequired.fanOutGate, PLAN_GATE_PROMPT);
});

Deno.test("WorkflowRunRenderer: an error event cut off from the datastore rethrows with its cause and the outage's code, in both modes", () => {
  for (const mode of ["log", "json"] as const) {
    const handlers = createWorkflowRunRenderer(mode, {
      workflowName: "test-pipeline",
    }).handlers();
    const cause = new CommitUnreachableError(new Error("connection refused"));
    const error = assertThrows(
      () =>
        handlers.error({
          kind: "error",
          error: {
            code: "workflow_execution_failed",
            message: `Workflow execution failed: ${cause.message}`,
            cause,
          },
        }),
      UserError,
    );
    assertEquals(error.code, "datastore_v3_commit_unreachable", mode);
    assertEquals(error.cause, cause, mode);
    const other = assertThrows(
      () =>
        handlers.error({
          kind: "error",
          error: {
            code: "workflow_execution_failed",
            message: "Workflow execution failed: boom",
            cause: new Error("boom"),
          },
        }),
      UserError,
    );
    assertEquals(other.code, "workflow_execution_failed", mode);
    assertEquals(other.cause, undefined, mode);
  }
});

async function renderLines(
  events: WorkflowRunEvent[],
  opts: { workflowName: string; commandTarget?: string; overServer?: boolean },
): Promise<string[]> {
  const renderer = createWorkflowRunRenderer("log", opts);
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  return lines.flatMap((line) => line.split("\n")).map((line) =>
    line.trimEnd()
  );
}

function gateRunEvents(
  gates: Array<{ jobId: string; stepId: string; prompt: string }>,
): WorkflowRunEvent[] {
  return [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "deploy",
      jobs: [
        { id: "plan", stepCount: 1, dependsOn: [] },
        ...gates.map((g) => ({ id: g.jobId, stepCount: 1, dependsOn: [] })),
      ],
    },
    { kind: "job_started", jobId: "plan" },
    { kind: "step_started", jobId: "plan", stepId: "plan" },
    { kind: "step_completed", jobId: "plan", stepId: "plan" },
    { kind: "job_completed", jobId: "plan", status: "succeeded" },
    ...gates.flatMap((g): WorkflowRunEvent[] => [
      { kind: "job_started", jobId: g.jobId },
      {
        kind: "approval_requested",
        runId: "run-1",
        jobId: g.jobId,
        stepId: g.stepId,
        prompt: g.prompt,
      },
    ]),
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: gates[0].jobId,
      stepId: gates[0].stepId,
      prompt: gates[0].prompt,
    },
  ];
}

function count(lines: string[], text: string): number {
  return lines.filter((line) => line.includes(text)).length;
}

Deno.test("ConsoleWorkflowRunRenderer: a local run suspended at a gate prints approve and reject once each, on the system pipe, with no resume line", async () => {
  const lines = await renderLines(
    gateRunEvents([{ jobId: "approve", stepId: "approve", prompt: "Ship?" }]),
    { workflowName: "deploy" },
  );
  const block = lines.slice(lines.findIndex((l) => l.includes("Suspended")));
  assertEquals(block.map((l) => l.replace(/ · \d\d:\d\d:\d\d UTC$/, "")), [
    "  system │ Suspended workflow deploy — awaiting approval on step approve",
    "",
    "  system │ To approve:  swamp workflow approve deploy approve --run run-1 --resume",
    "  system │ To reject:   swamp workflow reject deploy approve --run run-1",
  ]);
  assertEquals(count(lines, 'approve │ waiting approval required: "Ship?"'), 1);
  assertEquals(count(lines, "To approve:"), 1);
  assertEquals(count(lines, "To reject:"), 1);
  assertEquals(count(lines, "workflow resume"), 0);
});

Deno.test("ConsoleWorkflowRunRenderer: a serve run suspended at a gate prints approve and reject once each with the server, and no resume line", async () => {
  const lines = await renderLines(
    gateRunEvents([{ jobId: "approve", stepId: "approve", prompt: "Ship?" }]),
    {
      workflowName: "deploy",
      commandTarget: " --server https://serve.example",
      overServer: true,
    },
  );
  assertEquals(
    lines.filter((l) => l.includes("To approve:") || l.includes("To reject:")),
    [
      "  system │ To approve:  swamp workflow approve deploy approve --run run-1 --resume --server https://serve.example",
      "  system │ To reject:   swamp workflow reject deploy approve --run run-1 --server https://serve.example",
    ],
  );
  assertEquals(count(lines, "workflow resume"), 0);
});

Deno.test("ConsoleWorkflowRunRenderer: a run suspended at several gates names every gate with its own approve and reject", async () => {
  const lines = await renderLines(
    gateRunEvents([
      { jobId: "east", stepId: "ok-east", prompt: "Ship east?" },
      { jobId: "west", stepId: "ok-west", prompt: "Ship west?" },
    ]),
    { workflowName: "deploy" },
  );
  const block = lines.slice(lines.findIndex((l) => l.includes("Suspended")));
  assertEquals(block.map((l) => l.replace(/ · \d\d:\d\d:\d\d UTC$/, "")), [
    " system │ Suspended workflow deploy — awaiting approval on steps ok-east, ok-west",
    "",
    " system │ To approve:  swamp workflow approve deploy ok-east --run run-1 --resume",
    " system │ To reject:   swamp workflow reject deploy ok-east --run run-1",
    "",
    " system │ To approve:  swamp workflow approve deploy ok-west --run run-1 --resume",
    " system │ To reject:   swamp workflow reject deploy ok-west --run run-1",
  ]);
});

Deno.test("ConsoleWorkflowRunRenderer: a fan-out gate keeps its plan on the step pipe and prints one approval block", async () => {
  const lines = await renderLines(gateEvents(true), { workflowName: "fleet" });
  assert(lines.some((l) => l.startsWith("  patch │ Selector: fleet=web")));
  assertEquals(
    lines.filter((l) => l.includes("To approve:") || l.includes("To reject:")),
    [
      " system │ To approve:  swamp workflow approve fleet 'patch[approve-plan]' --run run-1 --resume",
      " system │ To reject:   swamp workflow reject fleet 'patch[approve-plan]' --run run-1",
    ],
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a suspension whose gate was not requested in the stream still shows the gate it names", async () => {
  const events = gateRunEvents([
    { jobId: "approve", stepId: "approve", prompt: "Ship?" },
  ]).filter((e) => e.kind !== "approval_requested");
  const lines = await renderLines(events, { workflowName: "deploy" });
  assertEquals(
    count(
      lines,
      "To approve:  swamp workflow approve deploy approve --run run-1 --resume",
    ),
    1,
  );
  assertEquals(count(lines, "To reject:"), 1);
});

Deno.test("ConsoleWorkflowRunRenderer: a run that fails while a gate waits prints no approve or reject command", async () => {
  const events: WorkflowRunEvent[] = [
    ...gateRunEvents([
      { jobId: "approve", stepId: "approve", prompt: "Ship?" },
    ]).filter((e) => e.kind !== "suspended"),
    { kind: "completed", run: makeRunView("failed") },
  ];
  const lines = await renderLines(events, { workflowName: "deploy" });
  assertEquals(count(lines, "To approve:"), 0);
  assertEquals(count(lines, "To reject:"), 0);
});

function nestedGateEvents(gateRunId: string): WorkflowRunEvent[] {
  return [
    {
      kind: "started",
      runId: "run-1",
      workflowName: "parent",
      jobs: [{ id: "main", stepCount: 1, dependsOn: [] }],
    },
    { kind: "job_started", jobId: "main" },
    {
      kind: "approval_requested",
      runId: gateRunId,
      workflowName: "child",
      jobId: "main",
      stepId: "ok",
      prompt: "Ship child?",
    },
    {
      kind: "suspended",
      run: makeRunView("succeeded"),
      jobId: "main",
      stepId: "call-child",
      prompt: "",
      nested: { workflowName: "child", runId: "child-1" },
    },
  ];
}

Deno.test("ConsoleWorkflowRunRenderer: a gate in the direct nested run is approved with --resume, leaving only the parent's resume", async () => {
  const lines = await renderLines(nestedGateEvents("child-1"), {
    workflowName: "parent",
  });
  assertEquals(
    lines.filter((l) => l.includes(" │ To ") || l.includes("Once it")),
    [
      " system │ To approve:  swamp workflow approve child ok --run child-1 --resume",
      " system │ To reject:   swamp workflow reject child ok --run child-1",
      " system │ Once it finishes:  swamp workflow resume parent --run run-1",
    ],
  );
  assertEquals(count(lines, "Nested run:"), 0);
});

Deno.test("ConsoleWorkflowRunRenderer: a serve run's nested gate says serve may resume the parent", async () => {
  const lines = await renderLines(nestedGateEvents("child-1"), {
    workflowName: "parent",
    commandTarget: " --server https://serve.example",
    overServer: true,
  });
  assertEquals(
    count(
      lines,
      "Once it finishes, unless serve resumes it automatically:  swamp workflow resume parent --run run-1 --server https://serve.example",
    ),
    1,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a gate deeper than the direct nested run keeps the nested run's resume line", async () => {
  const lines = await renderLines(nestedGateEvents("grandchild-1"), {
    workflowName: "parent",
  });
  assertEquals(
    count(
      lines,
      "To approve:  swamp workflow approve child ok --run grandchild-1 --resume",
    ),
    1,
  );
  assertEquals(
    count(
      lines,
      "Nested run:  approve its gate as shown above, then  swamp workflow resume child --run child-1",
    ),
    1,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a gate with an open nested signal wait still shows the wait and its resume", async () => {
  const events = gateRunEvents([
    { jobId: "approve", stepId: "approve", prompt: "Ship?" },
  ]);
  const suspended = events.at(-1) as Extract<
    WorkflowRunEvent,
    { kind: "suspended" }
  >;
  suspended.nestedSignalWaits = [NESTED_WAIT];
  const lines = await renderLines(events, { workflowName: "deploy" });
  assertEquals(count(lines, "To approve:"), 1);
  assertEquals(
    count(lines, "signal required on step review in nested workflow child"),
    1,
  );
  assertEquals(
    count(lines, `To signal:  swamp workflow signal ${WAIT_ID}`),
    1,
  );
  assertEquals(
    count(
      lines,
      "After the signal:  swamp workflow resume child --run child-1",
    ),
    1,
  );
});

Deno.test("ConsoleWorkflowRunRenderer: a single-step job prints its done line and no completed line", async () => {
  const lines = await renderLines(
    gateRunEvents([{ jobId: "approve", stepId: "approve", prompt: "Ship?" }]),
    { workflowName: "deploy" },
  );
  assertEquals(count(lines, "plan │ done plan in"), 1);
  assertEquals(count(lines, "plan │ completed"), 0);
});

Deno.test("ConsoleWorkflowRunRenderer: a multi-step job and a gate job resumed past its gate keep their completed line", async () => {
  const lines = await renderLines([
    {
      kind: "started",
      runId: "run-1",
      workflowName: "deploy",
      jobs: [
        { id: "build", stepCount: 2, dependsOn: [] },
        { id: "approve", stepCount: 1, dependsOn: [] },
      ],
    },
    { kind: "job_started", jobId: "build" },
    { kind: "step_started", jobId: "build", stepId: "compile" },
    { kind: "step_completed", jobId: "build", stepId: "compile" },
    { kind: "step_started", jobId: "build", stepId: "test" },
    { kind: "step_completed", jobId: "build", stepId: "test" },
    { kind: "job_completed", jobId: "build", status: "succeeded" },
    { kind: "job_started", jobId: "approve" },
    { kind: "job_completed", jobId: "approve", status: "succeeded" },
    { kind: "completed", run: makeRunView("succeeded") },
  ], { workflowName: "deploy" });
  assertEquals(count(lines, "build │ completed in"), 1);
  assertEquals(count(lines, "approve │ completed in"), 1);
});

const T0 = Date.parse("2026-11-24T17:53:41.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** a remote event as serve sends it, stamped with its emit time */
function stamped<E extends WorkflowRunEvent>(event: E, at: number): E {
  return Object.assign({}, event, { at: iso(at) });
}

class FakeRenderClock implements RenderClock {
  current = T0;
  readonly ticks: Array<() => void> = [];
  now(): number {
    return this.current;
  }
  every(_ms: number, tick: () => void): () => void {
    this.ticks.push(tick);
    return () => {
      const i = this.ticks.indexOf(tick);
      if (i >= 0) this.ticks.splice(i, 1);
    };
  }
}

/** feeds each event at the client time given beside it */
async function renderAt(
  clock: FakeRenderClock,
  timed: Array<[number, WorkflowRunEvent]>,
  opts: { quiet?: boolean } = {},
): Promise<string[]> {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "sleepy",
    clock,
    ...opts,
  });
  const handlers = renderer.handlers();
  async function* stream(): AsyncGenerator<WorkflowRunEvent> {
    for (const [now, event] of timed) {
      clock.current = now;
      yield event;
    }
  }
  return await captureOutputAsync(async () => {
    await consumeStream(stream(), handlers);
  });
}

const startedEvent = (
  runId: string,
  startedAt: number,
  parentRunId?: string,
): WorkflowRunEvent => ({
  kind: "started",
  runId,
  ...(parentRunId !== undefined ? { parentRunId } : {}),
  workflowName: "sleepy",
  startedAt: iso(startedAt),
  jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
});

const countLines = (lines: string[], text: string) =>
  lines.filter((l) => l.includes(text)).length;

Deno.test("ConsoleWorkflowRunRenderer: after a reattach to a continued run, times come from the record and serve's stamps, and start lines are not repeated", async () => {
  const clock = new FakeRenderClock();
  const live = 100;
  const resumedAt = T0 + 9_500;
  // the client reattaches long after the continued run's events were sent
  const replay = T0 + 60_000;
  const lines = await renderAt(clock, [
    [T0 + live, stamped(startedEvent("run-1", T0), T0)],
    [
      T0 + live,
      stamped({ kind: "job_started", jobId: "main", startedAt: iso(T0) }, T0),
    ],
    [
      T0 + live,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "first",
        startedAt: iso(T0),
      }, T0),
    ],
    [
      T0 + 8_000 + live,
      stamped(
        { kind: "step_completed", jobId: "main", stepId: "first" },
        T0 + 8_000,
      ),
    ],
    [replay, stamped(startedEvent("run-1", T0), resumedAt)],
    [
      replay,
      stamped(
        { kind: "job_started", jobId: "main", startedAt: iso(T0) },
        resumedAt,
      ),
    ],
    [
      replay,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "second",
        startedAt: iso(resumedAt),
      }, resumedAt),
    ],
    [
      replay,
      stamped({
        kind: "model_resolved",
        jobId: "main",
        stepId: "second",
        modelName: "sleeper",
        modelType: "command/shell",
        modelId: "m-1",
        methodName: "execute",
      }, resumedAt),
    ],
    [
      replay,
      stamped(
        { kind: "step_completed", jobId: "main", stepId: "second" },
        resumedAt + 8_000,
      ),
    ],
    [
      replay,
      stamped(
        { kind: "job_completed", jobId: "main", status: "succeeded" },
        resumedAt + 8_000,
      ),
    ],
    [
      replay,
      stamped(
        { kind: "completed", run: makeRunView("succeeded") },
        resumedAt + 8_100,
      ),
    ],
  ]);

  assertEquals(countLines(lines, "Starting"), 1);
  assertEquals(countLines(lines, "│ start "), 1);
  const second = lines.find((l) => l.includes("step second"));
  assertStringIncludes(second ?? "", "17:53:50 UTC");
  assertStringIncludes(lines.join("\n"), "done second in 8.0s · 17:53:58 UTC");
  assertStringIncludes(lines.join("\n"), "completed in 17.5s · 17:53:58 UTC");
  const completed = lines.find((l) => l.includes("Completed"));
  assertStringIncludes(completed ?? "", "17:53:58 UTC");
});

Deno.test("ConsoleWorkflowRunRenderer: a local run without stamps times steps on the client clock as before", async () => {
  const clock = new FakeRenderClock();
  const lines = await renderAt(clock, [
    [T0, {
      kind: "started",
      runId: "run-1",
      workflowName: "sleepy",
      jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
    }],
    [T0, { kind: "job_started", jobId: "main" }],
    [T0 + 1_000, { kind: "step_started", jobId: "main", stepId: "first" }],
    [T0 + 3_500, { kind: "step_completed", jobId: "main", stepId: "first" }],
    [T0 + 4_000, { kind: "job_completed", jobId: "main", status: "succeeded" }],
  ]);

  assertStringIncludes(lines.join("\n"), "done first in 2.5s · 17:53:44 UTC");
  assertStringIncludes(lines.join("\n"), "completed in 4.0s · 17:53:45 UTC");
});

Deno.test("ConsoleWorkflowRunRenderer: a run resumed at a gate prints its start lines and times its job from the resume, as before", async () => {
  const clock = new FakeRenderClock();
  const resumed = T0 + 3_600_000;
  const lines = await renderAt(clock, [
    [resumed, startedEvent("run-1", T0)],
    [resumed, { kind: "job_started", jobId: "main", startedAt: iso(T0) }],
    [resumed, {
      kind: "step_started",
      jobId: "main",
      stepId: "after-gate",
      startedAt: iso(resumed),
    }],
    [resumed + 2_000, {
      kind: "step_completed",
      jobId: "main",
      stepId: "after-gate",
    }],
    [resumed + 2_000, {
      kind: "job_completed",
      jobId: "main",
      status: "succeeded",
    }],
  ]);

  assertStringIncludes(lines.join("\n"), "done after-gate in 2.0s");
  assertStringIncludes(lines.join("\n"), "completed in 2.0s");
  const starting = lines.find((l) => l.includes("Starting"));
  assertStringIncludes(starting ?? "", "18:53:41 UTC");
  assertStringIncludes(lines.join("\n"), "│ start 18:53:41 UTC");
});

Deno.test("ConsoleWorkflowRunRenderer: a nested run's job of the same name still prints its own start", async () => {
  const clock = new FakeRenderClock();
  const lines = await renderAt(clock, [
    [T0, stamped(startedEvent("run-1", T0), T0)],
    [
      T0,
      stamped({ kind: "job_started", jobId: "main", startedAt: iso(T0) }, T0),
    ],
    [
      T0,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "call-child",
        startedAt: iso(T0),
      }, T0),
    ],
    [
      T0 + 1_000,
      stamped(startedEvent("run-2", T0 + 1_000, "run-1"), T0 + 1_000),
    ],
    [
      T0 + 1_000,
      stamped({
        kind: "job_started",
        jobId: "main",
        startedAt: iso(T0 + 1_000),
      }, T0 + 1_000),
    ],
    [
      T0 + 1_000,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "inner",
        startedAt: iso(T0 + 1_000),
      }, T0 + 1_000),
    ],
  ]);

  assertEquals(countLines(lines, "Starting"), 2);
  assertEquals(countLines(lines, "│ start "), 2);
});

Deno.test("ConsoleWorkflowRunRenderer: a malformed startedAt or at falls back to the next source", async () => {
  const clock = new FakeRenderClock();
  const bad = <E extends WorkflowRunEvent>(event: E, at: string): E =>
    Object.assign({}, event, { at });
  const lines = await renderAt(clock, [
    [T0, startedEvent("run-1", T0)],
    [T0, { kind: "job_started", jobId: "main", startedAt: "not-a-date" }],
    [
      T0,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "first",
        startedAt: "not-a-date",
      }, T0 + 1_000),
    ],
    [
      T0 + 5_000,
      bad(
        { kind: "step_completed", jobId: "main", stepId: "first" },
        "garbage",
      ),
    ],
  ]);

  const output = lines.join("\n");
  assertStringIncludes(output, "│ start 17:53:41 UTC");
  assertStringIncludes(output, "done first in 4.0s · 17:53:46 UTC");
  assert(!output.includes("NaN") && !output.includes("Invalid"), output);
});

Deno.test("ConsoleWorkflowRunRenderer: an older serve sending at without startedAt reprints a continued job's start and times it from the continuation", async () => {
  const clock = new FakeRenderClock();
  const continued = T0 + 9_500;
  const lines = await renderAt(clock, [
    [
      T0,
      stamped({
        kind: "started",
        runId: "run-1",
        workflowName: "sleepy",
        jobs: [{ id: "main", stepCount: 2, dependsOn: [] }],
      }, T0),
    ],
    [T0, stamped({ kind: "job_started", jobId: "main" }, T0)],
    [T0, stamped({ kind: "step_started", jobId: "main", stepId: "first" }, T0)],
    [T0 + 12_000, stamped({ kind: "job_started", jobId: "main" }, continued)],
    [
      T0 + 12_000,
      stamped(
        { kind: "step_started", jobId: "main", stepId: "second" },
        continued,
      ),
    ],
    [
      T0 + 12_000,
      stamped(
        { kind: "job_completed", jobId: "main", status: "succeeded" },
        continued + 8_000,
      ),
    ],
  ]);

  assertEquals(countLines(lines, "│ start "), 2);
  assertStringIncludes(lines.join("\n"), "completed in 8.0s");
});

Deno.test("ConsoleWorkflowRunRenderer: the heartbeat after a reattach counts the silence on serve's clock, reconnect gap included", async () => {
  const clock = new FakeRenderClock();
  const lines = await renderAt(clock, [
    [T0 + 100, stamped(startedEvent("run-1", T0), T0)],
    [
      T0 + 100,
      stamped({ kind: "job_started", jobId: "main", startedAt: iso(T0) }, T0),
    ],
    // replayed on reattach 25 s after the step started
    [
      T0 + 25_100,
      stamped({
        kind: "step_started",
        jobId: "main",
        stepId: "slow",
        startedAt: iso(T0),
      }, T0),
    ],
  ]);
  const silence = await captureOutputAsync(() => {
    clock.current = T0 + 30_100;
    for (const tick of [...clock.ticks]) tick();
    return Promise.resolve();
  });

  assertEquals(lines.some((l) => l.includes("Still running")), false);
  assertEquals(silence.length, 1);
  assertStringIncludes(silence[0], "Still running... [30s elapsed]");
});

Deno.test("ConsoleWorkflowRunRenderer: a local heartbeat starts from 0 as before", async () => {
  const clock = new FakeRenderClock();
  await renderAt(clock, [
    [T0, startedEvent("run-1", T0 - 50_000)],
    [T0, { kind: "job_started", jobId: "main", startedAt: iso(T0 - 50_000) }],
    [T0, {
      kind: "step_started",
      jobId: "main",
      stepId: "slow",
      startedAt: iso(T0 - 50_000),
    }],
  ]);
  const silence = await captureOutputAsync(() => {
    for (const tick of [...clock.ticks]) tick();
    return Promise.resolve();
  });

  assertStringIncludes(silence[0] ?? "", "Still running... [10s elapsed]");
});

Deno.test("ConsoleWorkflowRunRenderer: a step a continued run starts again keeps the start this stream first saw", async () => {
  const clock = new FakeRenderClock();
  const lines = await renderAt(clock, [
    [T0, stamped(startedEvent("run-1", T0), T0)],
    [
      T0,
      stamped(
        {
          kind: "step_started",
          jobId: "main",
          stepId: "wait",
          startedAt: iso(T0),
        },
        T0,
      ),
    ],
    [
      T0 + 20_000,
      stamped(
        {
          kind: "step_started",
          jobId: "main",
          stepId: "wait",
          startedAt: iso(T0),
        },
        T0 + 15_000,
      ),
    ],
    [
      T0 + 20_000,
      stamped(
        { kind: "step_completed", jobId: "main", stepId: "wait" },
        T0 + 18_000,
      ),
    ],
  ]);

  assertStringIncludes(lines.join("\n"), "done wait in 18.0s");
});

Deno.test("ConsoleWorkflowRunRenderer: a step resumed from a wait in a new client is timed from the resume", async () => {
  const clock = new FakeRenderClock();
  const resumed = T0 + 3 * 3_600_000;
  const lines = await renderAt(clock, [
    [resumed, startedEvent("run-1", T0)],
    [resumed, {
      kind: "step_started",
      jobId: "main",
      stepId: "wait",
      startedAt: iso(T0),
    }],
    [resumed + 1_500, {
      kind: "step_completed",
      jobId: "main",
      stepId: "wait",
    }],
  ]);

  assertStringIncludes(lines.join("\n"), "done wait in 1.5s");
});

const STAMPED_MESSAGE =
  "Tag 'modelName' from the workflow's tags is not written to the data: swamp records the behavior that wrote the data under that key. Use another key for your own value.";

Deno.test("ConsoleWorkflowRunRenderer: a stamped tag warning shows as a warning line", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const outputAt = events.findIndex((e) => e.kind === "method_output");
  events.splice(outputAt + 1, 0, {
    kind: "method_event",
    jobId: "extract",
    stepId: "fetch",
    modelName: "my-api",
    methodName: "extract",
    event: { type: "stamped_tag_ignored", message: STAMPED_MESSAGE },
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "warning");
  assertStringIncludes(output, STAMPED_MESSAGE);
});

Deno.test("JsonWorkflowRunRenderer: a stamped tag warning goes to stderr as one record", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);
  try {
    const renderer = createWorkflowRunRenderer("json", {
      workflowName: "test-pipeline",
    });
    renderer.handlers().method_event({
      kind: "method_event",
      jobId: "main",
      stepId: "deploy",
      modelName: "deploy-shell",
      methodName: "execute",
      event: { type: "stamped_tag_ignored", message: STAMPED_MESSAGE },
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  assertEquals(stdout.length, 0);
  assertEquals(stderr.map((line) => JSON.parse(line)), [{
    warning: "stamped_tag_ignored",
    modelName: "deploy-shell",
    message: STAMPED_MESSAGE,
  }]);
});

const UNHELD_TAGS_EVENT = {
  kind: "definition_tags_not_applied" as const,
  jobId: "extract",
  stepId: "fetch",
  definitionName: "item-1",
  tagKeys: ["factory"],
  message: "Behavior item-1 already exists without the requested tags",
};

Deno.test("ConsoleWorkflowRunRenderer: definition tags that were not set show as a warning line", async () => {
  const renderer = createWorkflowRunRenderer("log", {
    workflowName: "test-pipeline",
  });
  const events = simpleEvents(makeRunView("succeeded"));
  const outputAt = events.findIndex((e) => e.kind === "method_output");
  events.splice(outputAt + 1, 0, UNHELD_TAGS_EVENT);
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const line = lines.find((l) => l.includes(UNHELD_TAGS_EVENT.message)) ?? "";
  assertStringIncludes(line, "warning");
});

Deno.test("JsonWorkflowRunRenderer: definition tags that were not set go to stderr as one record", () => {
  const stderr: string[] = [];
  const originalError = console.error;
  console.error = (msg: string) => stderr.push(msg);
  try {
    createWorkflowRunRenderer("json", { workflowName: "test-pipeline" })
      .handlers().definition_tags_not_applied(UNHELD_TAGS_EVENT);
  } finally {
    console.error = originalError;
  }
  const { kind: warning, ...rest } = UNHELD_TAGS_EVENT;
  assertEquals(stderr.map((line) => JSON.parse(line)), [{ warning, ...rest }]);
});

async function capturedWithColor(
  color: boolean,
  fn: () => Promise<void>,
): Promise<string> {
  const lines: string[] = [];
  const { log } = console;
  const before = getColorEnabled();
  console.log = (line: string) => lines.push(line);
  setColorEnabled(color);
  try {
    await fn();
  } finally {
    console.log = log;
    setColorEnabled(before);
  }
  return lines.join("\n");
}

const COLORED = "10%\r\x1b[31mred\x1b]0;t\x07";
const KEPT = "\x1b[31mred\\x1b]0;t\\x07\x1b[0m";
const STRIPPED = "red\\x1b]0;t\\x07";
const ESCAPED = "\\x1b[31mred\\x1b]0;t\\x07";

// setColorEnabled cannot turn colour on under NO_COLOR
const COLORABLE = Deno.noColor ? STRIPPED : KEPT;

// local, model type and method, quiet, colour, what shows
const COLOR_CASES: [boolean, string, boolean, boolean, string][] = [
  [true, "command/shell execute", false, true, COLORABLE],
  [true, "command/shell execute", true, true, COLORABLE],
  [true, "command/shell execute", false, false, STRIPPED],
  [false, "command/shell execute", false, true, ESCAPED],
  [true, "command/shell addedByExtension", false, true, ESCAPED],
  [true, "@evil/ext execute", false, true, ESCAPED],
  [true, "swamp/group execute", false, true, ESCAPED],
];

Deno.test("ConsoleWorkflowRunRenderer: only a local shell step's output keeps its colour, and every redraw collapses", async () => {
  for (const [localOutput, ran, quiet, color, shown] of COLOR_CASES) {
    const [modelType, methodName] = ran.split(" ");
    const events = simpleEvents(makeRunView("failed")).flatMap((
      e,
    ): WorkflowRunEvent[] => {
      switch (e.kind) {
        case "model_resolved":
          return [{ ...e, modelType, methodName }];
        case "method_output":
          return [{ ...e, line: COLORED }];
        case "step_completed":
          return [{
            kind: "step_failed",
            jobId: "extract",
            stepId: "fetch",
            error: "x",
            allowedFailure: false,
          }];
        default:
          return [e];
      }
    });
    const out = await capturedWithColor(color, async () => {
      await consumeStream(
        toStream(events),
        createWorkflowRunRenderer("log", {
          workflowName: "w",
          quiet,
          localOutput,
        }).handlers(),
      );
    });
    assertStringIncludes(out, shown, `${localOutput} ${ran} ${quiet}`);
    assertEquals(out.includes("10%"), false);
  }
});

Deno.test("ConsoleWorkflowRunRenderer: a scoped wait's by-key command names the scope, and a refused key says which scope is held", async () => {
  const lines = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    {
      kind: "suspended",
      run: releaseRunView("succeeded"),
      jobId: "release",
      stepId: "review",
      prompt: "",
      wait: {
        id: WAIT_ID,
        deadline: WAIT_DEADLINE,
        key: "approved",
        scope: "CHG 1",
      },
    },
  ], KEY_TARGET);
  assertStringIncludes(
    lines.find((line) => line.includes("--key")) ?? "",
    `Or by key:  swamp workflow signal --workflow release --key approved '--scope=CHG 1' --payload '<json>'${KEY_TARGET}`,
  );
  const held = await renderLog([
    RELEASE_STARTED,
    { kind: "job_started", jobId: "release" },
    keyHeldFailure({ ...HOLDER, scope: "CHG 1" } as typeof HOLDER),
  ]);
  assert(
    held.some((line) =>
      line.includes("key kitchen-verdict for scope CHG 1 is held by step")
    ),
    held.join("\n"),
  );
});

Deno.test("JsonWorkflowRunRenderer: a scoped wait carries its scope in signalRequired", async () => {
  const renderer = createWorkflowRunRenderer("json", {
    workflowName: "release",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([RELEASE_STARTED, {
        kind: "suspended",
        run: releaseRunView("succeeded"),
        jobId: "release",
        stepId: "review",
        prompt: "",
        wait: {
          id: WAIT_ID,
          deadline: WAIT_DEADLINE,
          key: "approved",
          scope: "CHG-1",
        },
      }]),
      renderer.handlers(),
    );
  });
  assertEquals(
    JSON.parse(lines.join("\n")).signalRequired.scope,
    "CHG-1",
  );
});
