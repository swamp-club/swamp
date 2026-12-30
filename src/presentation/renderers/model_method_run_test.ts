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
  markModelWording,
  type WordedText,
  wordedText,
} from "../../domain/behavior_wording.ts";
import { envVarWarningText } from "../../domain/models/validation_service.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { getColorEnabled, setColorEnabled } from "@std/fmt/colors";
import { consumeStream } from "../../libswamp/stream.ts";
import type { ModelMethodRunEvent } from "../../libswamp/models/run.ts";
import type { ModelMethodRunView } from "../../libswamp/models/model_method_run_view.ts";
import { createModelMethodRunRenderer } from "./model_method_run.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  SUMMARY_DISPLAY_HIDDEN,
  SUMMARY_DISPLAY_TAG,
} from "../../domain/data/data.ts";

function makeRunView(
  status: ModelMethodRunView["status"],
): ModelMethodRunView {
  return {
    modelId: "def-1",
    modelName: "test-model",
    modelType: "test/type",
    methodName: "run",
    status,
    duration: 100,
    outputId: "out-1",
    logFile: "/tmp/test.log",
    dataArtifacts: [{
      id: "art-1",
      name: "result",
      path: "/data/result/v1",
      attributes: { exitCode: 0 },
    }],
  };
}

function fullEventStream(
  runView: ModelMethodRunView,
): ModelMethodRunEvent[] {
  return [
    { kind: "validating_inputs" },
    { kind: "resolving_model", modelIdOrName: "test-model" },
    {
      kind: "model_resolved",
      modelName: "test-model",
      modelType: "test/type",
      modelId: "test-model-id",
      methodName: "run",
    },
    { kind: "evaluating_expressions", lastEvaluated: false },
    { kind: "executing", modelName: "test-model", methodName: "run" },
    {
      kind: "method_output",
      modelName: "test-model",
      methodName: "run",
      stream: "stdout",
      line: "hello world",
    },
    {
      kind: "data_artifact_saved",
      name: "result",
      path: "/data/result/v1",
    },
    { kind: "completed", run: runView },
  ];
}

async function* toStream(
  events: ModelMethodRunEvent[],
): AsyncGenerator<ModelMethodRunEvent> {
  for (const event of events) {
    yield event;
  }
}

function captureOutput(fn: () => void): string[] {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(
      args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
    );
  };
  setColorEnabled(false);
  try {
    fn();
  } finally {
    console.log = origLog;
    setColorEnabled(true);
  }
  return lines;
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

Deno.test("ConsoleModelMethodRunRenderer: succeeded run shows Resolved, Executing, Completed", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events = fullEventStream(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.runFailed(), false);
  const output = lines.join("\n");
  assertStringIncludes(output, "Resolved");
  assertStringIncludes(output, "test-model");
  assertStringIncludes(output, "(test/type)");
  assertStringIncludes(output, "Executing");
  assertStringIncludes(output, "hello world");
  assertStringIncludes(output, "Completed");
  assertStringIncludes(output, "run on test-model");
});

Deno.test("ConsoleModelMethodRunRenderer: failed run shows Failed with log path", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events: ModelMethodRunEvent[] = [
    { kind: "validating_inputs" },
    {
      kind: "model_resolved",
      modelName: "test-model",
      modelType: "test/type",
      modelId: "id",
      methodName: "run",
    },
    { kind: "completed", run: makeRunView("failed") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.runFailed(), true);
  const output = lines.join("\n");
  assertStringIncludes(output, "Failed");
  assertStringIncludes(output, "/tmp/test.log");
});

Deno.test("ConsoleModelMethodRunRenderer: method_output writes both stdout and stderr without color distinction", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events: ModelMethodRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "executing", modelName: "test-model", methodName: "run" },
    {
      kind: "method_output",
      modelName: "test-model",
      methodName: "run",
      stream: "stdout",
      line: "stdout-line",
    },
    {
      kind: "method_output",
      modelName: "test-model",
      methodName: "run",
      stream: "stderr",
      line: "stderr-line",
    },
    { kind: "completed", run: makeRunView("succeeded") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "stdout-line");
  assertStringIncludes(output, "stderr-line");
});

Deno.test("ConsoleModelMethodRunRenderer: shows inline data artifacts on success", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events = fullEventStream(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Data produced");
  assertStringIncludes(output, "result");
  assertStringIncludes(output, "exitCode");
});

function runViewWithHiddenArtifact(): ModelMethodRunView {
  const view = makeRunView("succeeded");
  view.dataArtifacts.push(
    {
      id: "art-2",
      name: "scratch",
      path: "/data/scratch/v1",
      tags: { [SUMMARY_DISPLAY_TAG]: SUMMARY_DISPLAY_HIDDEN },
    },
    { id: "art-3", name: "report-summary", path: "/data/report-summary/v1" },
    { id: "art-4", name: "log", path: "/data/log/v1" },
  );
  return view;
}

Deno.test("ConsoleModelMethodRunRenderer: leaves display-hidden, report and log artifacts out of the data box", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events = fullEventStream(runViewWithHiddenArtifact()).filter((e) =>
    e.kind !== "data_artifact_saved"
  );
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Data produced");
  assertStringIncludes(output, "result");
  assertEquals(output.includes("scratch"), false);
  assertEquals(output.includes("report-summary"), false);
});

Deno.test("JsonModelMethodRunRenderer: keeps a display-hidden artifact and its tags", async () => {
  const renderer = createModelMethodRunRenderer("json", {
    modelName: "test-model",
    methodName: "run",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream([{ kind: "completed", run: runViewWithHiddenArtifact() }]),
      renderer.handlers(),
    );
  });
  const parsed = JSON.parse(lines.join("\n")) as ModelMethodRunView;
  const scratch = parsed.dataArtifacts.find((a) => a.name === "scratch");
  assertEquals(scratch?.tags?.[SUMMARY_DISPLAY_TAG], SUMMARY_DISPLAY_HIDDEN);
});

Deno.test("ConsoleModelMethodRunRenderer: error event throws UserError", () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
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

Deno.test("ConsoleModelMethodRunRenderer: quiet mode buffers output and discards on success", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
    quiet: true,
  });
  const events = fullEventStream(makeRunView("succeeded"));
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertEquals(output.includes("hello world"), false);
  assertStringIncludes(output, "Completed");
});

Deno.test("ConsoleModelMethodRunRenderer: quiet mode replays buffer on failure", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
    quiet: true,
  });
  const events: ModelMethodRunEvent[] = [
    { kind: "validating_inputs" },
    { kind: "executing", modelName: "test-model", methodName: "run" },
    {
      kind: "method_output",
      modelName: "test-model",
      methodName: "run",
      stream: "stdout",
      line: "important output",
    },
    { kind: "completed", run: makeRunView("failed") },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "important output");
  assertStringIncludes(output, "Failed");
});

Deno.test("ConsoleModelMethodRunRenderer: handles cancelled run", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const events: ModelMethodRunEvent[] = [
    { kind: "validating_inputs" },
    {
      kind: "cancelled",
      run: makeRunView("cancelled"),
      reason: "user interrupt",
    },
  ];
  const lines = await captureOutputAsync(async () => {
    await consumeStream(toStream(events), renderer.handlers());
  });
  assertEquals(renderer.runFailed(), true);
  const output = lines.join("\n");
  assertStringIncludes(output, "Cancelled");
  assertStringIncludes(output, "user interrupt");
});

Deno.test("ConsoleModelMethodRunRenderer: handles method_event types", () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const handlers = renderer.handlers();
  const lines = captureOutput(() => {
    handlers.method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "vault_secret_stored",
        fieldPath: "password",
        vaultName: "default",
        vaultKey: "key",
      },
    });
    handlers.method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "schema_validation_warning",
        specName: "resource",
        instanceName: "inst",
        error: "field required",
      },
    });
    handlers.method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "data_name_portability_warning",
        message: "Data name 'a:b' contains ':'",
      },
    });
    handlers.method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "vault_value_stored_warning",
        message: "Resource 'cfg' stores text",
      },
    });
    handlers.method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "data_spec_change_warning",
        message:
          "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      },
    });
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "password");
  assertStringIncludes(output, "Warning");
  assertStringIncludes(output, "field required");
  assertStringIncludes(output, "Resource 'cfg' stores text");
  assertStringIncludes(output, "Data name 'a:b' contains ':'");
  assertStringIncludes(
    output,
    "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
  );
});

Deno.test("JsonModelMethodRunRenderer: intermediate events produce no output", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    const events: ModelMethodRunEvent[] = [
      { kind: "validating_inputs" },
      { kind: "resolving_model", modelIdOrName: "test-model" },
      {
        kind: "model_resolved",
        modelName: "test-model",
        modelType: "test/type",
        modelId: "test-model-id",
        methodName: "run",
      },
      { kind: "evaluating_expressions", lastEvaluated: false },
      { kind: "executing", modelName: "test-model", methodName: "run" },
      {
        kind: "method_output",
        modelName: "test-model",
        methodName: "run",
        stream: "stdout",
        line: "hello",
      },
      {
        kind: "method_event",
        modelName: "test-model",
        methodName: "run",
        event: {
          type: "vault_secret_stored",
          fieldPath: "p",
          vaultName: "v",
          vaultKey: "k",
        },
      },
      {
        kind: "data_artifact_saved",
        name: "result",
        path: "/data/result/v1",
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

Deno.test("JsonModelMethodRunRenderer: vault single-quote warning goes to stderr", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: { type: "vault_single_quote_warning", message: "use quotes" },
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "sensitive_value_in_command_line",
        message: "use double quotes",
      },
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "data_name_portability_warning",
        message: "Data name 'a:b' contains ':'",
      },
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "vault_value_stored_warning",
        modelName: "nested-model",
        message: "Resource 'cfg' stores text",
      },
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: {
        type: "data_spec_change_warning",
        message:
          "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      },
    });
    assertEquals(stdout.length, 0);
    assertEquals(stderr.map((line) => JSON.parse(line)), [
      {
        warning: "vault_single_quote",
        modelName: "test-model",
        message: "use quotes",
      },
      {
        warning: "sensitive_value_in_command_line",
        modelName: "test-model",
        message: "use double quotes",
      },
      {
        warning: "data_name_portability",
        modelName: "test-model",
        message: "Data name 'a:b' contains ':'",
      },
      {
        warning: "vault_value_stored",
        modelName: "nested-model",
        message: "Resource 'cfg' stores text",
      },
      {
        warning: "data_spec_change",
        modelName: "test-model",
        message:
          "Data name 'x' was version 1 of spec 'metrics'; this write of spec 'server' is now its latest.",
      },
    ]);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("JsonModelMethodRunRenderer: completed serializes ModelMethodRunView", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    const runView = makeRunView("succeeded");
    const events = fullEventStream(runView);
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.modelId, "def-1");
    assertEquals(parsed.modelName, "test-model");
    assertEquals(parsed.dataArtifacts[0].attributes.exitCode, 0);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonModelMethodRunRenderer: the result says whether --last-evaluated replayed the stored inputs, and says nothing without it (swamp-club#4290)", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    for (const inputsReplayed of [false, true, undefined]) {
      logs.length = 0;
      const renderer = createModelMethodRunRenderer("json", {
        modelName: "test-model",
        methodName: "run",
        inputsReplayed,
      });
      await consumeStream(
        toStream(fullEventStream(makeRunView("succeeded"))),
        renderer.handlers(),
      );
      const parsed = JSON.parse(logs[0]);
      assertEquals(parsed.inputsReplayed, inputsReplayed);
      assertEquals("inputsReplayed" in parsed, inputsReplayed !== undefined);
      assertEquals(parsed.modelName, "test-model");
    }
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonModelMethodRunRenderer: cancelled run prints the run and sets runFailed() (swamp-club#3317)", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    const events: ModelMethodRunEvent[] = [
      { kind: "validating_inputs" },
      { kind: "cancelled", run: makeRunView("cancelled"), reason: "timed out" },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(renderer.runFailed(), true);
    assertEquals(logs.length, 1);
    assertEquals(JSON.parse(logs[0]).status, "cancelled");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonModelMethodRunRenderer: failed run sets runFailed()", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    const events: ModelMethodRunEvent[] = [
      { kind: "validating_inputs" },
      { kind: "completed", run: makeRunView("failed") },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(renderer.runFailed(), true);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonModelMethodRunRenderer: error event throws UserError", () => {
  const renderer = createModelMethodRunRenderer("json", {
    modelName: "test-model",
    methodName: "run",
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

Deno.test("JsonModelMethodRunRenderer: auto_gc_completed does not write to stdout", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    const runView = makeRunView("succeeded");
    const events: ModelMethodRunEvent[] = [
      ...fullEventStream(runView),
      {
        kind: "auto_gc_completed",
        versionsDeleted: 3,
        bytesReclaimed: 4096,
        dataEntriesExpired: 0,
      },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("createModelMethodRunRenderer: factory returns correct type per mode", () => {
  const logRenderer = createModelMethodRunRenderer("log", {
    modelName: "m",
    methodName: "r",
  });
  const jsonRenderer = createModelMethodRunRenderer("json", {
    modelName: "m",
    methodName: "r",
  });

  assertEquals(typeof logRenderer.handlers, "function");
  assertEquals(typeof logRenderer.runFailed, "function");
  assertEquals(typeof jsonRenderer.handlers, "function");
  assertEquals(typeof jsonRenderer.runFailed, "function");
});

Deno.test("ModelMethodRunRenderer: error event carries the cause's marked paths (swamp-club#2830)", () => {
  const path = "/srv/acme/final report";
  for (const mode of ["log", "json"] as const) {
    const handlers = createModelMethodRunRenderer(mode, {
      modelName: "test-model",
      methodName: "run",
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

function streamWithReports(
  reports: Array<{ name: string; markdown: string }>,
): ModelMethodRunEvent[] {
  const events = fullEventStream(makeRunView("succeeded"));
  const completed = events.pop()!;
  for (const report of reports) {
    events.push(
      { kind: "report_started", reportName: report.name, scope: "method" },
      {
        kind: "report_completed",
        reportName: report.name,
        scope: "method",
        markdown: report.markdown,
        json: {},
      },
    );
  }
  events.push(completed);
  return events;
}

async function renderReports(
  reports: Array<{ name: string; markdown: string }>,
  verbose = false,
): Promise<string> {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
    verbose,
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(streamWithReports(reports)),
      renderer.handlers(),
    );
  });
  return lines.join("\n");
}

Deno.test("ConsoleModelMethodRunRenderer: report with empty markdown prints nothing", async () => {
  const output = await renderReports([
    { name: "@test/quiet-report", markdown: "" },
  ]);
  assertEquals(output.includes("── Report:"), false);
  assertEquals(output.includes("@test/quiet-report"), false);
  assertStringIncludes(output, "Completed");
});

Deno.test("ConsoleModelMethodRunRenderer: report with whitespace-only markdown prints nothing", async () => {
  const output = await renderReports([
    { name: "@test/quiet-report", markdown: "  \n\n" },
  ]);
  assertEquals(output.includes("── Report:"), false);
  assertEquals(output.includes("@test/quiet-report"), false);
});

Deno.test("ConsoleModelMethodRunRenderer: report with markdown renders its frame", async () => {
  const output = await renderReports([
    { name: "@test/summary-report", markdown: "# Summary\n\nAll good." },
  ]);
  assertStringIncludes(output, "Report");
  assertStringIncludes(output, "── Report: @test/summary-report ");
  assertStringIncludes(output, "All good.");
});

Deno.test("ConsoleModelMethodRunRenderer: mixed reports render only those with markdown", async () => {
  const output = await renderReports([
    { name: "@test/quiet-report", markdown: "" },
    { name: "@test/summary-report", markdown: "All good." },
  ]);
  assertEquals(output.includes("@test/quiet-report"), false);
  assertStringIncludes(output, "── Report: @test/summary-report ");
  assertStringIncludes(output, "All good.");
});

Deno.test("ConsoleModelMethodRunRenderer: verbose renders the frame of a report with empty markdown", async () => {
  const output = await renderReports(
    [{ name: "@test/quiet-report", markdown: "" }],
    true,
  );
  assertStringIncludes(output, "Report");
  assertStringIncludes(output, "── Report: @test/quiet-report ");
});

const RUN_ENV_VAR_WARNING = envVarWarningText();

const SHORT_WARNING = wordedText((w) =>
  `Data stored under this ${w.noun} will vary.`
);

function envVarWarning(
  surface?: "model" | "behavior",
  worded: WordedText = SHORT_WARNING,
): string[] {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "my-model",
    methodName: "run",
    ...(surface ? { surface } : {}),
  });
  return captureOutput(() =>
    renderer.handlers().env_var_warning(markModelWording({
      kind: "env_var_warning" as const,
      modelName: "my-model",
      envVars: [{ path: "globalArguments.region", envVar: "AWS_REGION" }],
      message: worded.text,
    }, worded.modelText))
  );
}

Deno.test("ConsoleModelMethodRunRenderer: the legacy env-var warning keeps its exact text", () => {
  assertEquals(envVarWarning(), [
    "    Warning   Environment variables detected in model definition",
    "              globalArguments.region uses AWS_REGION",
    "              Data stored under this model will vary.",
  ]);
  assertEquals(envVarWarning("model"), envVarWarning());
});

Deno.test("ConsoleModelMethodRunRenderer: the legacy env-var warning keeps the full libswamp text", () => {
  assertEquals(envVarWarning("model", RUN_ENV_VAR_WARNING), [
    "    Warning   Environment variables detected in model definition",
    "              globalArguments.region uses AWS_REGION",
    `              ${RUN_ENV_VAR_WARNING.modelText}`,
  ]);
});

Deno.test("ConsoleModelMethodRunRenderer: the behavior surface says behavior definition", () => {
  assertEquals(envVarWarning("behavior"), [
    "    Warning   Environment variables detected in behavior definition",
    "              globalArguments.region uses AWS_REGION",
    "              Data stored under this behavior will vary.",
  ]);
});

Deno.test("ConsoleModelMethodRunRenderer: the behavior surface words the libswamp warning for behaviors (swamp-club#3409)", () => {
  assertEquals(envVarWarning("behavior", RUN_ENV_VAR_WARNING), [
    "    Warning   Environment variables detected in behavior definition",
    "              globalArguments.region uses AWS_REGION",
    "              Data stored under this behavior will vary depending on these environment variables at runtime. Consider using separate behaviors per environment, or vault.get() for sensitive values.",
  ]);
});

Deno.test("ModelMethodRunRenderer: a destination refusal is an error carrying its code and no value, in log and json modes (typed-secrets 3.4)", () => {
  for (const mode of ["log", "json"] as const) {
    const renderer = createModelMethodRunRenderer(mode, {
      modelName: "test-model",
      methodName: "run",
    });
    const error = assertThrows(
      () =>
        renderer.handlers().error({
          kind: "error",
          error: {
            code: "secret_destination_refused",
            message: "Refused to deliver secret 'DB_PASS' in vault 'prod' to " +
              "method argument 'workingDir' (at " +
              "methods.execute.arguments.workingDir): the field refuses secrets",
          },
        }),
      UserError,
    );
    assertEquals(error.code, "secret_destination_refused", mode);
    assertStringIncludes(error.message, "method argument 'workingDir'");
    assertStringIncludes(error.message, "secret 'DB_PASS' in vault 'prod'");
  }
});

function makeOmittedRunView(): ModelMethodRunView {
  return {
    ...makeRunView("succeeded"),
    dataArtifacts: [
      {
        id: "art-1",
        name: "first",
        path: "/data/first/v1",
        attributes: { exitCode: 0 },
      },
      {
        id: "art-2",
        name: "second",
        path: "/data/second/v1",
        attributesOmitted: true,
      },
    ],
  };
}

Deno.test("JsonModelMethodRunRenderer: an artifact past the attribute budget carries attributesOmitted and no attributes", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    await consumeStream(
      toStream(fullEventStream(makeOmittedRunView())),
      renderer.handlers(),
    );
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.status, "succeeded");
    assertEquals(parsed.dataArtifacts[0].attributes, { exitCode: 0 });
    assertEquals(parsed.dataArtifacts[1].attributesOmitted, true);
    assertEquals("attributes" in parsed.dataArtifacts[1], false);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("ConsoleModelMethodRunRenderer: an artifact past the attribute budget says its content is not shown and how to read it", async () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const lines = await captureOutputAsync(async () => {
    await consumeStream(
      toStream(fullEventStream(makeOmittedRunView())),
      renderer.handlers(),
    );
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "content not shown: run output limit reached");
  assertStringIncludes(
    output,
    `1 artifact not shown; read one with swamp data query 'modelName == "test-model" && name == "second"' --select content`,
  );
});

const STAMPED_MESSAGE =
  "Tag 'modelName' from --tag is not written to the data: swamp records the behavior that wrote the data under that key. Use another key for your own value.";

Deno.test("ConsoleModelMethodRunRenderer: a stamped tag warning shows as a Warning line", () => {
  const renderer = createModelMethodRunRenderer("log", {
    modelName: "test-model",
    methodName: "run",
  });
  const lines = captureOutput(() => {
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: { type: "stamped_tag_ignored", message: STAMPED_MESSAGE },
    });
  });
  const output = lines.join("\n");
  assertStringIncludes(output, "Warning");
  assertStringIncludes(output, STAMPED_MESSAGE);
});

Deno.test("JsonModelMethodRunRenderer: a stamped tag warning goes to stderr as one record", () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (msg: string) => stdout.push(msg);
  console.error = (msg: string) => stderr.push(msg);
  try {
    const renderer = createModelMethodRunRenderer("json", {
      modelName: "test-model",
      methodName: "run",
    });
    renderer.handlers().method_event({
      kind: "method_event",
      modelName: "test-model",
      methodName: "run",
      event: { type: "stamped_tag_ignored", message: STAMPED_MESSAGE },
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  assertEquals(stdout.length, 0);
  assertEquals(stderr.map((line) => JSON.parse(line)), [{
    warning: "stamped_tag_ignored",
    modelName: "test-model",
    message: STAMPED_MESSAGE,
  }]);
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

Deno.test("ConsoleModelMethodRunRenderer: only a local shell's output keeps its colour, and every redraw collapses", async () => {
  for (const [localOutput, ran, quiet, color, shown] of COLOR_CASES) {
    const [modelType, methodName] = ran.split(" ");
    const out = await capturedWithColor(color, async () => {
      await consumeStream(
        toStream([
          {
            kind: "model_resolved",
            modelName: "m",
            modelType,
            modelId: "i",
            methodName,
          },
          {
            kind: "method_output",
            modelName: "m",
            methodName: "run",
            stream: "stdout",
            line: COLORED,
          },
          { kind: "completed", run: makeRunView("failed") },
        ]),
        createModelMethodRunRenderer("log", {
          modelName: "m",
          methodName: "run",
          quiet,
          localOutput,
        }).handlers(),
      );
    });
    assertStringIncludes(out, shown, `${localOutput} ${ran} ${quiet}`);
    assertEquals(out.includes("10%"), false);
  }
});

Deno.test("createModelMethodRunRenderer: definition tags that were not set are a JSON warning on stderr, in the surface's words", async () => {
  const worded = wordedText((w) => `${w.Noun} item-1 already exists`);
  for (
    const [surface, message] of [
      ["behavior", worded.text],
      ["model", worded.modelText],
    ] as const
  ) {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      const renderer = createModelMethodRunRenderer("json", {
        modelName: "item-1",
        methodName: "open",
        surface,
      });
      await renderer.handlers().definition_tags_not_applied(
        markModelWording({
          kind: "definition_tags_not_applied" as const,
          definitionName: "item-1",
          tagKeys: ["factory"],
          message: worded.text,
        }, worded.modelText),
      );
    } finally {
      console.error = original;
    }
    assertEquals(errors.map((line) => JSON.parse(line)), [{
      warning: "definition_tags_not_applied",
      definitionName: "item-1",
      tagKeys: ["factory"],
      message,
    }]);
  }
});

Deno.test("createModelMethodRunRenderer: arguments given for one run are said in log and JSON output, by name", async () => {
  const event = {
    kind: "global_args_run_only" as const,
    definitionName: "job",
    definitionPath: "/repo/models/x/job.yaml",
    argumentNames: ["v"],
    message: "v given for this run only",
  };
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    await createModelMethodRunRenderer("json", {
      modelName: "job",
      methodName: "write",
    }).handlers().global_args_run_only(event);
  } finally {
    console.log = original;
  }
  const { kind, ...rest } = event;
  assertEquals(lines.map((line) => JSON.parse(line)), [{
    event: kind,
    ...rest,
  }]);
});
