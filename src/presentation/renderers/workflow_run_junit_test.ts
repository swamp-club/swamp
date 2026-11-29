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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { escapeXml, JUnitWorkflowRunRenderer } from "./workflow_run_junit.ts";
import type { WorkflowRunView } from "../../libswamp/workflows/workflow_run_view.ts";

Deno.test("escapeXml: escapes ampersand", () => {
  assertEquals(escapeXml("a & b"), "a &amp; b");
});

Deno.test("escapeXml: escapes angle brackets", () => {
  assertEquals(escapeXml("<tag>"), "&lt;tag&gt;");
});

Deno.test("escapeXml: escapes quotes", () => {
  assertEquals(escapeXml('say "hello"'), "say &quot;hello&quot;");
  assertEquals(escapeXml("it's"), "it&apos;s");
});

Deno.test("escapeXml: handles empty string", () => {
  assertEquals(escapeXml(""), "");
});

Deno.test("escapeXml: passes through safe strings", () => {
  assertEquals(escapeXml("hello world 123"), "hello world 123");
});

Deno.test("escapeXml: strips XML 1.0 illegal control characters", () => {
  assertEquals(escapeXml("hello\x00world"), "helloworld");
  assertEquals(escapeXml("tab\x08here"), "tabhere");
  assertEquals(escapeXml("a\x0Bb"), "ab");
});

Deno.test("escapeXml: preserves legal whitespace", () => {
  assertEquals(escapeXml("line\nbreak"), "line\nbreak");
  assertEquals(escapeXml("tab\there"), "tab\there");
});

function makeRunView(
  status: "succeeded" | "failed" = "succeeded",
): WorkflowRunView {
  return {
    id: "run-1",
    workflowId: "wf-1",
    workflowName: "test-workflow",
    status,
    jobs: [{
      name: "job1",
      status: "succeeded" as const,
      steps: [],
    }],
    duration: 100,
  };
}

Deno.test("JUnitWorkflowRunRenderer: eval error appears as <error> element", async () => {
  const outFile = await Deno.makeTempFile({ suffix: ".xml" });
  try {
    const renderer = new JUnitWorkflowRunRenderer({ outFile });
    const h = renderer.handlers();

    h.started({
      kind: "started",
      runId: "run-1",
      workflowName: "test-workflow",
      jobs: [{ id: "verify", stepCount: 2, dependsOn: [] }],
    });
    h.step_started({
      kind: "step_started",
      jobId: "verify",
      stepId: "assert-true",
    });
    h.assert_result({
      kind: "assert_result",
      jobId: "verify",
      stepId: "assert-true",
      passed: true,
      message: "trivially true",
      severity: "high",
      expr: "1 == 1",
    });
    h.step_started({
      kind: "step_started",
      jobId: "verify",
      stepId: "assert-error",
    });
    h.assert_result({
      kind: "assert_result",
      jobId: "verify",
      stepId: "assert-error",
      passed: false,
      message: "No such key: attributes",
      severity: "high",
      expr: 'data.latest("m", "s").attributes.x',
      error: "No such key: attributes",
    });

    await h.completed({
      kind: "completed",
      run: makeRunView("failed"),
    });

    const xml = await Deno.readTextFile(outFile);

    assertStringIncludes(xml, 'tests="2"');
    assertStringIncludes(xml, 'errors="1"');
    assertStringIncludes(xml, 'failures="0"');
    assertStringIncludes(xml, "<error message=");
    assertStringIncludes(xml, 'type="ExpressionEvaluationError"');
    assertStringIncludes(xml, 'name="assert-error"');
    assertStringIncludes(xml, 'name="assert-true"');
  } finally {
    await Deno.remove(outFile);
  }
});

Deno.test("JUnitWorkflowRunRenderer: clean failure uses <failure> element", async () => {
  const outFile = await Deno.makeTempFile({ suffix: ".xml" });
  try {
    const renderer = new JUnitWorkflowRunRenderer({ outFile });
    const h = renderer.handlers();

    h.started({
      kind: "started",
      runId: "run-1",
      workflowName: "test-workflow",
      jobs: [{ id: "verify", stepCount: 1, dependsOn: [] }],
    });
    h.step_started({
      kind: "step_started",
      jobId: "verify",
      stepId: "assert-false",
    });
    h.assert_result({
      kind: "assert_result",
      jobId: "verify",
      stepId: "assert-false",
      passed: false,
      message: "expected true",
      severity: "high",
      expr: "1 == 2",
    });

    await h.completed({
      kind: "completed",
      run: makeRunView("failed"),
    });

    const xml = await Deno.readTextFile(outFile);

    assertStringIncludes(xml, 'tests="1"');
    assertStringIncludes(xml, 'failures="1"');
    assertStringIncludes(xml, 'errors="0"');
    assertStringIncludes(xml, "<failure message=");
    assertStringIncludes(xml, 'type="AssertionFailure"');
  } finally {
    await Deno.remove(outFile);
  }
});

Deno.test("JUnitWorkflowRunRenderer: -q silences the stdout notice (swamp-club#2257)", () => {
  const started = {
    kind: "started" as const,
    runId: "run-1",
    workflowName: "test-workflow",
    jobs: [],
  };

  const loud: string[] = [];
  new JUnitWorkflowRunRenderer({ writeStderr: (l) => loud.push(l) })
    .handlers().started(started);
  assertEquals(loud, ["JUnit XML will be written to stdout on completion."]);

  const quiet: string[] = [];
  new JUnitWorkflowRunRenderer({
    quiet: true,
    writeStderr: (l) => quiet.push(l),
  }).handlers().started(started);
  assertEquals(quiet, []);
});

Deno.test("JUnitWorkflowRunRenderer: an assert after a reattach is timed between serve's stamps, from the start first seen", async () => {
  const outFile = await Deno.makeTempFile({ suffix: ".xml" });
  try {
    const renderer = new JUnitWorkflowRunRenderer({ outFile });
    const h = renderer.handlers();
    const t0 = Date.parse("2026-11-24T17:53:50.000Z");
    const stamp = <E extends object>(event: E, at: number): E =>
      Object.assign({}, event, { at: new Date(at).toISOString() });

    h.started({
      kind: "started",
      runId: "run-1",
      workflowName: "test-workflow",
      jobs: [{ id: "verify", stepCount: 1, dependsOn: [] }],
    });
    h.step_started(stamp({
      kind: "step_started",
      jobId: "verify",
      stepId: "check",
      startedAt: new Date(t0).toISOString(),
    }, t0));
    h.step_started(stamp({
      kind: "step_started",
      jobId: "verify",
      stepId: "check",
      startedAt: new Date(t0).toISOString(),
    }, t0 + 5_000));
    h.assert_result(stamp({
      kind: "assert_result",
      jobId: "verify",
      stepId: "check",
      passed: true,
      message: "ok",
      severity: "high",
      expr: "1 == 1",
    }, t0 + 8_000));
    await h.completed({ kind: "completed", run: makeRunView("succeeded") });

    const xml = await Deno.readTextFile(outFile);
    assertStringIncludes(
      xml,
      'name="check" classname="test-workflow.verify" time="8.0"',
    );
  } finally {
    await Deno.remove(outFile);
  }
});

Deno.test("escapeXml: turns CRLF and lone CR into newline and drops DEL and C1", () => {
  assertEquals(escapeXml("a\r\nb\rc"), "a\nb\nc");
  assertEquals(escapeXml("a\x7fb\x9bc\x85d"), "abcd");
});

Deno.test("JUnitWorkflowRunRenderer: escapes the severity of an assertion", async () => {
  const outFile = await Deno.makeTempFile({ suffix: ".xml" });
  try {
    const h = new JUnitWorkflowRunRenderer({ outFile }).handlers();
    h.started({ kind: "started", runId: "r", workflowName: "w", jobs: [] });
    h.assert_result({
      kind: "assert_result",
      jobId: "verify",
      stepId: "s",
      passed: false,
      message: "m",
      severity: "high\x1b[2J</failure>" as never,
      expr: "1 == 2",
      error: "e",
    });
    await h.completed({ kind: "completed", run: makeRunView("failed") });
    const xml = await Deno.readTextFile(outFile);
    assertStringIncludes(xml, "severity: high[2J&lt;/failure&gt;");
    assertEquals(xml.includes("\x1b"), false);
    assertEquals(xml.includes("high[2J</failure>"), false);
  } finally {
    await Deno.remove(outFile);
  }
});
