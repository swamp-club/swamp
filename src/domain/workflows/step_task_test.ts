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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  SIGNAL_ACCEPT_EARLY_MAX_SECONDS,
  SIGNAL_WAIT_MAX_TIMEOUT_SECONDS,
} from "./signal_wait.ts";
import { StepTask, StepTaskSchema } from "./step_task.ts";

function refusalOf(input: unknown): string {
  const result = StepTaskSchema.safeParse(input);
  assertEquals(result.success, false);
  assertEquals(result.error?.issues.length, 1);
  return result.error?.issues[0].message ?? "";
}

Deno.test("StepTask.modelMethod creates model method task", () => {
  const task = StepTask.modelMethod("my-model", "run");
  assertEquals(task.data, {
    type: "model_method",
    modelIdOrName: "my-model",
    methodName: "run",
    inputs: undefined,
  });
  assertEquals(task.isModelMethod(), true);
  assertEquals(task.isWorkflow(), false);
});

Deno.test("StepTask.modelMethod creates model method task with inputs", () => {
  const task = StepTask.modelMethod("my-model", "run", {
    environment: "dev",
    count: 5,
  });
  assertEquals(task.data, {
    type: "model_method",
    modelIdOrName: "my-model",
    methodName: "run",
    inputs: {
      environment: "dev",
      count: 5,
    },
  });
  assertEquals(task.isModelMethod(), true);
});

Deno.test("StepTask.model is an alias for modelMethod", () => {
  const task = StepTask.model("my-model", "run");
  assertEquals(task.data.type, "model_method");
  assertEquals(task.isModelMethod(), true);
});

Deno.test("StepTask.workflow creates workflow task", () => {
  const task = StepTask.workflow("deploy-pipeline");
  assertEquals(task.data, {
    type: "workflow",
    workflowIdOrName: "deploy-pipeline",
    inputs: undefined,
  });
  assertEquals(task.isWorkflow(), true);
  assertEquals(task.isModelMethod(), false);
});

Deno.test("StepTask.workflow creates workflow task with inputs", () => {
  const task = StepTask.workflow("deploy-pipeline", {
    environment: "production",
    replicas: 3,
  });
  assertEquals(task.data, {
    type: "workflow",
    workflowIdOrName: "deploy-pipeline",
    inputs: {
      environment: "production",
      replicas: 3,
    },
  });
  assertEquals(task.isWorkflow(), true);
});

Deno.test("StepTask.fromData creates model method task", () => {
  const task = StepTask.fromData({
    type: "model_method",
    modelIdOrName: "my-model",
    methodName: "execute",
  });
  assertEquals(task.isModelMethod(), true);
  assertEquals(task.data.type, "model_method");
});

Deno.test("StepTask.fromData creates workflow task", () => {
  const task = StepTask.fromData({
    type: "workflow",
    workflowIdOrName: "my-workflow",
  });
  assertEquals(task.isWorkflow(), true);
  assertEquals(task.data.type, "workflow");
});

Deno.test("StepTask.toData returns correct structure for model method task", () => {
  const task = StepTask.modelMethod("my-model", "run", { key: "value" });
  const data = task.toData();
  assertEquals(data, {
    type: "model_method",
    modelIdOrName: "my-model",
    methodName: "run",
    inputs: { key: "value" },
  });
});

Deno.test("StepTask.toData returns correct structure for workflow task", () => {
  const task = StepTask.workflow("my-workflow", { env: "dev" });
  const data = task.toData();
  assertEquals(data, {
    type: "workflow",
    workflowIdOrName: "my-workflow",
    inputs: { env: "dev" },
  });
});

Deno.test("StepTask.equals returns true for identical model method tasks", () => {
  const task1 = StepTask.modelMethod("model", "method");
  const task2 = StepTask.modelMethod("model", "method");
  assertEquals(task1.equals(task2), true);
});

Deno.test("StepTask.equals returns false for different model method tasks", () => {
  const task1 = StepTask.modelMethod("model1", "method");
  const task2 = StepTask.modelMethod("model2", "method");
  assertEquals(task1.equals(task2), false);
});

Deno.test("StepTask.equals returns true for identical workflow tasks", () => {
  const task1 = StepTask.workflow("wf", { env: "dev" });
  const task2 = StepTask.workflow("wf", { env: "dev" });
  assertEquals(task1.equals(task2), true);
});

Deno.test("StepTask.equals returns false for different task types", () => {
  const task1 = StepTask.modelMethod("model", "run");
  const task2 = StepTask.workflow("model");
  assertEquals(task1.equals(task2), false);
});

Deno.test("StepTaskSchema rejects empty modelIdOrName", () => {
  assertThrows(() => {
    StepTaskSchema.parse({
      type: "model_method",
      modelIdOrName: "",
      methodName: "run",
    });
  });
});

Deno.test("StepTaskSchema rejects empty methodName", () => {
  assertThrows(() => {
    StepTaskSchema.parse({
      type: "model_method",
      modelIdOrName: "model",
      methodName: "",
    });
  });
});

Deno.test("StepTaskSchema rejects empty workflowIdOrName", () => {
  assertThrows(() => {
    StepTaskSchema.parse({
      type: "workflow",
      workflowIdOrName: "",
    });
  });
});

Deno.test("StepTaskSchema throws clear error for shell type", () => {
  assertStringIncludes(
    refusalOf({ type: "shell", command: "echo" }),
    'Step task type "shell" is no longer supported',
  );
});

Deno.test("StepTaskSchema shell error suggests command/shell model", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "shell",
        command: "echo",
      });
    },
    Error,
    "command/shell",
  );
});

Deno.test("StepTask.directExecution creates direct type execution task", () => {
  const task = StepTask.directExecution(
    "@test/greeter",
    "my-greeter",
    "greet",
    {
      greeting: "Hello",
    },
  );
  assertEquals(task.data.type, "model_method");
  assertEquals(task.isModelMethod(), true);
  assertEquals(task.isDirectExecution(), true);
});

Deno.test("StepTask.isDirectExecution returns false for modelIdOrName tasks", () => {
  const task = StepTask.modelMethod("my-model", "run");
  assertEquals(task.isDirectExecution(), false);
});

Deno.test("StepTaskSchema parses modelType + modelName", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@test/greeter",
    modelName: "my-greeter",
    methodName: "greet",
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(result.modelType, "@test/greeter");
    assertEquals(result.modelName, "my-greeter");
    assertEquals(result.methodName, "greet");
  }
});

Deno.test("StepTaskSchema rejects both modelIdOrName and modelType", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "model_method",
        modelIdOrName: "my-model",
        modelType: "@test/greeter",
        modelName: "my-greeter",
        methodName: "run",
      });
    },
    Error,
    "both modelIdOrName and modelType",
  );
});

Deno.test("StepTaskSchema rejects modelType without modelName", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "model_method",
        modelType: "@test/greeter",
        methodName: "greet",
      });
    },
    Error,
    "modelType requires modelName",
  );
});

Deno.test("StepTaskSchema rejects neither modelIdOrName nor modelType", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "model_method",
        methodName: "run",
      });
    },
    Error,
    "requires either modelIdOrName or modelType",
  );
});

Deno.test("StepTaskSchema parses globalArgs with modelType + modelName", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@test/deployer",
    modelName: "my-deployer",
    methodName: "deploy",
    globalArgs: { region: "us-east-1", account: "123456" },
    inputs: { target: "prod" },
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(result.globalArgs, {
      region: "us-east-1",
      account: "123456",
    });
    assertEquals(result.inputs, { target: "prod" });
  }
});

Deno.test("StepTaskSchema rejects globalArgs with modelIdOrName", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "model_method",
        modelIdOrName: "my-model",
        methodName: "run",
        globalArgs: { region: "us-east-1" },
      });
    },
    Error,
    "globalArgs",
  );
});

Deno.test("StepTask.directExecution creates task with globalArgs", () => {
  const task = StepTask.directExecution(
    "@test/deployer",
    "my-deployer",
    "deploy",
    { target: "prod" },
    { region: "us-east-1" },
  );
  assertEquals(task.data.type, "model_method");
  assertEquals(task.isDirectExecution(), true);
  if (task.data.type === "model_method") {
    assertEquals(task.data.globalArgs, { region: "us-east-1" });
    assertEquals(task.data.inputs, { target: "prod" });
  }
});

Deno.test("StepTaskSchema parses globalArgs without inputs", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@test/deployer",
    modelName: "my-deployer",
    methodName: "deploy",
    globalArgs: { region: "us-east-1" },
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(result.globalArgs, { region: "us-east-1" });
    assertEquals(result.inputs, undefined);
  }
});

Deno.test("StepTask.manualApproval creates manual approval task", () => {
  const task = StepTask.manualApproval("Verify SSH access before proceeding");
  assertEquals(task.data, {
    type: "manual_approval",
    prompt: "Verify SSH access before proceeding",
    timeout: undefined,
  });
  assertEquals(task.isManualApproval(), true);
  assertEquals(task.isModelMethod(), false);
  assertEquals(task.isWorkflow(), false);
});

Deno.test("StepTask.manualApproval creates task with timeout", () => {
  const task = StepTask.manualApproval("Approve deployment", 3600);
  assertEquals(task.data, {
    type: "manual_approval",
    prompt: "Approve deployment",
    timeout: 3600,
  });
});

Deno.test("StepTask.fromData creates manual approval task", () => {
  const task = StepTask.fromData({
    type: "manual_approval",
    prompt: "Check the dashboard",
  });
  assertEquals(task.isManualApproval(), true);
});

Deno.test("StepTask.toData returns correct structure for manual approval task", () => {
  const task = StepTask.manualApproval("Verify deploy", 300);
  const data = task.toData();
  assertEquals(data, {
    type: "manual_approval",
    prompt: "Verify deploy",
    timeout: 300,
  });
});

Deno.test("StepTask.equals returns true for identical manual approval tasks", () => {
  const task1 = StepTask.manualApproval("Check", 60);
  const task2 = StepTask.manualApproval("Check", 60);
  assertEquals(task1.equals(task2), true);
});

Deno.test("StepTaskSchema rejects empty prompt for manual_approval", () => {
  assertThrows(() => {
    StepTaskSchema.parse({ type: "manual_approval", prompt: "" });
  });
});

Deno.test("StepTaskSchema rejects negative timeout for manual_approval", () => {
  assertThrows(() => {
    StepTaskSchema.parse({
      type: "manual_approval",
      prompt: "Check",
      timeout: -1,
    });
  });
});

Deno.test("StepTaskSchema throws clear error for arguments instead of inputs", () => {
  assertStringIncludes(
    refusalOf({
      type: "model_method",
      modelIdOrName: "my-model",
      methodName: "run",
      arguments: { key: "value" },
    }),
    'Did you mean "inputs"',
  );
});

Deno.test("StepTaskSchema accepts expression string for model_method inputs", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@foo/bar",
    modelName: "test",
    methodName: "run",
    inputs: "${{ self.item.implementation.inputs }}",
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(result.inputs, "${{ self.item.implementation.inputs }}");
  }
});

Deno.test("StepTaskSchema accepts expression string for model_method globalArgs", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@foo/bar",
    modelName: "test",
    methodName: "run",
    globalArgs: "${{ self.item.implementation.globalArgs }}",
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(
      result.globalArgs,
      "${{ self.item.implementation.globalArgs }}",
    );
  }
});

Deno.test("StepTaskSchema accepts expression string for workflow inputs", () => {
  const result = StepTaskSchema.parse({
    type: "workflow",
    workflowIdOrName: "my-workflow",
    inputs: "${{ self.item.inputs }}",
  });
  assertEquals(result.type, "workflow");
  if (result.type === "workflow") {
    assertEquals(result.inputs, "${{ self.item.inputs }}");
  }
});

Deno.test("StepTaskSchema rejects non-expression string for inputs", () => {
  assertThrows(
    () => {
      StepTaskSchema.parse({
        type: "model_method",
        modelType: "@foo/bar",
        modelName: "test",
        methodName: "run",
        inputs: "not an expression",
      });
    },
  );
});

Deno.test("StepTaskSchema accepts expression with optional chaining", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelType: "@foo/bar",
    modelName: "test",
    methodName: "run",
    inputs: "${{ self?.item?.implementation?.inputs }}",
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(
      result.inputs,
      "${{ self?.item?.implementation?.inputs }}",
    );
  }
});

Deno.test("StepTaskSchema still accepts record inputs", () => {
  const result = StepTaskSchema.parse({
    type: "model_method",
    modelIdOrName: "my-model",
    methodName: "run",
    inputs: { foo: "bar", count: 42 },
  });
  assertEquals(result.type, "model_method");
  if (result.type === "model_method") {
    assertEquals(result.inputs, { foo: "bar", count: 42 });
  }
});

Deno.test("StepTask.assert: creates assert task with defaults", () => {
  const task = StepTask.assert("1 == 1", "Math check");
  assertEquals(task.data.type, "assert");
  assertEquals(task.isAssert(), true);
  assertEquals(task.isModelMethod(), false);
  if (task.data.type === "assert") {
    assertEquals(task.data.expr, "1 == 1");
    assertEquals(task.data.message, "Math check");
    assertEquals(task.data.severity, "high");
  }
});

Deno.test("StepTask.assert: accepts explicit severity", () => {
  const task = StepTask.assert("true", "msg", "low");
  if (task.data.type === "assert") {
    assertEquals(task.data.severity, "low");
  }
});

Deno.test("StepTaskSchema: parses assert task from raw data", () => {
  const result = StepTaskSchema.parse({
    type: "assert",
    expr: "size(items) > 0",
    message: "No items found",
    severity: "medium",
  });
  assertEquals(result.type, "assert");
  if (result.type === "assert") {
    assertEquals(result.expr, "size(items) > 0");
    assertEquals(result.message, "No items found");
    assertEquals(result.severity, "medium");
  }
});

Deno.test("StepTaskSchema: assert defaults severity to high", () => {
  const result = StepTaskSchema.parse({
    type: "assert",
    expr: "true",
    message: "check",
  });
  if (result.type === "assert") {
    assertEquals(result.severity, "high");
  }
});

Deno.test("StepTaskSchema: rejects assert with empty expr", () => {
  assertThrows(() =>
    StepTaskSchema.parse({
      type: "assert",
      expr: "",
      message: "check",
    })
  );
});

Deno.test("StepTask.assert: value equality works", () => {
  const a = StepTask.assert("true", "msg", "high");
  const b = StepTask.assert("true", "msg", "high");
  assertEquals(a.equals(b), true);
});

Deno.test("StepTask.waitForSignal: creates a wait for signal task", () => {
  const schema = {
    type: "object" as const,
    required: ["verdict"],
    properties: { verdict: { type: "string" as const, enum: ["ship"] } },
  };
  const task = StepTask.waitForSignal(600, schema);

  assertEquals(task.isWaitForSignal(), true);
  assertEquals(task.isManualApproval(), false);
  assertEquals(task.toData(), {
    type: "wait_for_signal",
    timeout: 600,
    schema,
  });
  assertEquals(StepTask.fromData(task.toData()).equals(task), true);
});

Deno.test("StepTaskSchema: wait_for_signal requires a positive timeout and a schema", () => {
  const schema = { properties: { verdict: { type: "string" } } };

  assertEquals(
    StepTaskSchema.safeParse({ type: "wait_for_signal", timeout: 60, schema })
      .success,
    true,
  );
  for (
    const bad of [
      { type: "wait_for_signal", schema },
      { type: "wait_for_signal", timeout: 0, schema },
      { type: "wait_for_signal", timeout: -5, schema },
      { type: "wait_for_signal", timeout: 60 },
      { type: "wait_for_signal", timeout: 60, schema: "object" },
      {
        type: "wait_for_signal",
        timeout: 60,
        schema: { properties: { verdict: { type: "verdict" } } },
      },
    ]
  ) {
    assertEquals(
      StepTaskSchema.safeParse(bad).success,
      false,
      JSON.stringify(bad),
    );
  }
});

Deno.test("StepTaskSchema: a wait_for_signal timeout is at most one year", () => {
  const schema = { type: "object" };
  const parse = (timeout: number) =>
    StepTaskSchema.safeParse({ type: "wait_for_signal", timeout, schema })
      .success;

  assertEquals(parse(SIGNAL_WAIT_MAX_TIMEOUT_SECONDS), true);
  assertEquals(parse(SIGNAL_WAIT_MAX_TIMEOUT_SECONDS + 1), false);
  assertEquals(parse(99999999999999), false);
  assertEquals(parse(Infinity), false);
});

Deno.test("StepTaskSchema: a wait_for_signal schema keyword no payload is checked against is refused by name", () => {
  const error = assertThrows(
    () =>
      StepTaskSchema.parse({
        type: "wait_for_signal",
        timeout: 60,
        schema: {
          type: "object",
          required: ["sha"],
          properties: {
            sha: { type: "string", pattern: "^[0-9a-f]{40}$" },
          },
        },
      }),
    Error,
    "may only use keywords a payload is checked against",
  );
  assertEquals(
    error.message.includes(
      "schema.properties.sha.pattern: not a supported keyword",
    ),
    true,
  );
  assertEquals(error.message.includes("Supported keywords: type, enum"), true);
});

Deno.test("StepTaskSchema: a wait_for_signal schema with a default or an empty enum is refused", () => {
  for (
    const [property, reason] of [
      [{ type: "string", default: "fix" }, "default: a default is never"],
      [{ type: "string", enum: [] }, "enum: an empty enum is not checked"],
    ] as const
  ) {
    assertThrows(
      () =>
        StepTaskSchema.parse({
          type: "wait_for_signal",
          timeout: 60,
          schema: { type: "object", properties: { verdict: property } },
        }),
      Error,
      `schema.properties.verdict.${reason}`,
    );
  }
});

Deno.test("StepTaskSchema: a wait_for_signal schema in the flat form is refused with the nested form shown", () => {
  for (
    const schema of [
      { verdict: { type: "string" } },
      { verdict: { type: "string" }, required: ["verdict"] },
      {},
    ]
  ) {
    assertStringIncludes(
      refusalOf({ type: "wait_for_signal", timeout: 60, schema }),
      'must declare "type: object" or "properties"',
    );
  }
});

Deno.test("StepTaskSchema: a wait_for_signal schema with type object or properties is accepted", () => {
  for (
    const schema of [
      { type: "object" },
      { properties: { verdict: { type: "string" } } },
      { type: "object", properties: {}, additionalProperties: false },
    ]
  ) {
    assertEquals(
      StepTaskSchema.safeParse({ type: "wait_for_signal", timeout: 60, schema })
        .success,
      true,
      JSON.stringify(schema),
    );
  }
});

Deno.test("StepTask.waitForSignal: carries a key, and leaves the field off when none is given", () => {
  const keyed = StepTask.waitForSignal(
    60,
    { type: "object" },
    "kitchen-verdict",
  );
  assertEquals(keyed.data, {
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    key: "kitchen-verdict",
  });
  assertEquals(StepTask.fromData(keyed.toData()).equals(keyed), true);
  assertEquals(
    "key" in StepTask.waitForSignal(60, { type: "object" }).data,
    false,
  );
});

Deno.test("StepTaskSchema: acceptEarly is a bounded number of seconds on a keyed wait_for_signal", () => {
  const task = (extra: Record<string, unknown>) => ({
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    ...extra,
  });
  for (const acceptEarly of [0.5, 10, SIGNAL_ACCEPT_EARLY_MAX_SECONDS]) {
    const parsed = StepTaskSchema.safeParse(
      task({ key: "kitchen-verdict", acceptEarly }),
    );
    assertEquals(parsed.success, true, String(acceptEarly));
  }
  for (
    const acceptEarly of [
      0,
      -1,
      SIGNAL_ACCEPT_EARLY_MAX_SECONDS + 1,
      "10",
      "${{ inputs.early }}",
    ]
  ) {
    const parsed = StepTaskSchema.safeParse(
      task({ key: "kitchen-verdict", acceptEarly }),
    );
    assertEquals(parsed.success, false, String(acceptEarly));
  }
  assertThrows(
    () => StepTaskSchema.parse(task({ acceptEarly: 10 })),
    Error,
    "must declare a key",
  );
});

Deno.test("StepTask.waitForSignal: carries acceptEarly, and leaves the field off when none is given", () => {
  const early = StepTask.waitForSignal(
    60,
    { type: "object" },
    "kitchen-verdict",
    10,
  );
  assertEquals(early.data, {
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    key: "kitchen-verdict",
    acceptEarly: 10,
  });
  assertEquals(StepTask.fromData(early.toData()).equals(early), true);
  assertEquals(
    "acceptEarly" in
      StepTask.waitForSignal(60, { type: "object" }, "kitchen-verdict").data,
    false,
  );
});

Deno.test("StepTaskSchema: a wait_for_signal key is a literal of lowercase letters, digits, hyphens and underscores", () => {
  const task = (key: unknown) => ({
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    key,
  });
  for (const key of ["a", "kitchen-verdict", "door_2", "0", "a".repeat(64)]) {
    assertEquals(StepTaskSchema.safeParse(task(key)).success, true, key);
  }
  for (
    const key of [
      "",
      "Kitchen",
      "-verdict",
      "_verdict",
      "a b",
      "a/b",
      "a.b",
      "..",
      "a".repeat(65),
      "${{ inputs.room }}",
      "room-${{ inputs.room }}",
      7,
    ]
  ) {
    const parsed = StepTaskSchema.safeParse(task(key));
    assertEquals(parsed.success, false, String(key));
  }
  const refused = StepTaskSchema.safeParse(task("${{ inputs.room }}"));
  assertEquals(
    refused.success ? "" : refused.error.issues[0].message,
    "A wait_for_signal key must be 1 to 64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit, and not a Windows device name (con, prn, aux, nul, com0 to com9, lpt0 to lpt9). It takes no expression.",
  );
});

Deno.test("StepTaskSchema: a wait_for_signal key that is a Windows device name is refused, and a name that only contains one is accepted", () => {
  const task = (key: string) => ({
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    key,
  });
  for (
    const key of ["con", "prn", "aux", "nul", "com0", "com1", "com9", "lpt1"]
  ) {
    const parsed = StepTaskSchema.safeParse(task(key));
    assertEquals(parsed.success, false, key);
    assertEquals(
      parsed.success ? false : parsed.error.issues[0].message.includes(
        "not a Windows device name",
      ),
      true,
    );
  }
  for (
    const key of ["console", "nul-verdict", "com10", "com", "lpt", "a-con"]
  ) {
    assertEquals(StepTaskSchema.safeParse(task(key)).success, true, key);
  }
});

Deno.test("StepTaskSchema: every refusal is one schema issue on one line (swamp-club#3832)", () => {
  // A refusal that threw escaped the workflow schema error and crashed
  // workflow validate with a stack trace. Schema errors escape control
  // characters, so a newline would print as an escape.
  const refused: Record<string, unknown>[] = [
    { type: "shell", command: "echo" },
    {
      type: "model_method",
      modelIdOrName: "m",
      methodName: "run",
      arguments: {},
    },
    { type: "wait_for_signal", timeout: 60, acceptEarly: 10 },
    { type: "wait_for_signal", timeout: 60, schema: { verdict: {} } },
    {
      type: "wait_for_signal",
      timeout: 60,
      schema: {
        type: "object",
        properties: { v: { type: "string" } },
        oneOf: [],
      },
    },
    {
      type: "model_method",
      modelIdOrName: "m",
      modelType: "@a/b",
      modelName: "n",
      methodName: "run",
    },
    { type: "model_method", methodName: "run" },
    { type: "model_method", modelType: "@a/b", methodName: "run" },
    {
      type: "model_method",
      modelIdOrName: "m",
      methodName: "run",
      globalArgs: { a: 1 },
    },
    { type: "behavior", behavior: "b", modelIdOrName: "m", methodName: "run" },
    {
      type: "behavior",
      behavior: "b",
      behaviorType: "@a/b",
      methodName: "run",
    },
    { type: "behavior", methodName: "run" },
    { type: "behavior", behaviorType: "@a/b", methodName: "run" },
    {
      type: "behavior",
      behavior: "b",
      methodName: "run",
      globalArgs: { a: 1 },
    },
  ];
  for (const input of refused) {
    const message = refusalOf(input);
    assertEquals(message.includes("\n"), false, message);
  }
});

Deno.test("StepTaskSchema: scope is the literal name of an input, on a keyed wait_for_signal only", () => {
  const task = (extra: Record<string, unknown>) => ({
    type: "wait_for_signal",
    timeout: 60,
    schema: { type: "object" },
    ...extra,
  });
  assertEquals(
    StepTaskSchema.safeParse(task({ key: "approved", scope: "change" }))
      .success,
    true,
  );
  for (const scope of ["", 7, "${{ inputs.change }}"]) {
    assertEquals(
      StepTaskSchema.safeParse(task({ key: "approved", scope })).success,
      false,
      String(scope),
    );
  }
  assertThrows(
    () => StepTaskSchema.parse(task({ scope: "change" })),
    Error,
    "must declare a key",
  );
});

Deno.test("StepTask.waitForSignal: carries scope, and leaves the field off when none is given", () => {
  const schema = { type: "object" as const };
  const scoped = StepTask.waitForSignal(60, schema, "approved", 10, "change");
  assertEquals(scoped.data, {
    type: "wait_for_signal",
    timeout: 60,
    schema,
    key: "approved",
    scope: "change",
    acceptEarly: 10,
  });
  assertEquals(StepTask.fromData(scoped.toData()).equals(scoped), true);
  const bare = StepTask.waitForSignal(60, schema, "approved", 10);
  assertEquals("scope" in bare.data, false);
  assertEquals(scoped.equals(bare), false);
});

Deno.test("StepTaskSchema: definitionTags parse in both spellings, with numbers and booleans as text", () => {
  const definitionTags = { factory: "a", tier: 1, live: true };
  const expected = { factory: "a", tier: "1", live: "true" };
  for (
    const task of [
      {
        type: "behavior",
        behaviorType: "t/x",
        behaviorName: "n",
        methodName: "run",
        definitionTags,
      },
      {
        type: "model_method",
        modelType: "t/x",
        modelName: "n",
        methodName: "run",
        definitionTags,
      },
    ]
  ) {
    const parsed = StepTaskSchema.parse(task);
    assertEquals(
      parsed.type === "model_method" && parsed.definitionTags,
      expected,
    );
  }
});

Deno.test("StepTaskSchema: definitionTags are refused on an existing definition and with a value that is not text", () => {
  const refused: Array<[Record<string, unknown>, string]> = [
    [
      { type: "behavior", behavior: "n", definitionTags: { a: "b" } },
      "behaviorType",
    ],
    [
      { type: "model_method", modelIdOrName: "n", definitionTags: { a: "b" } },
      "modelType",
    ],
    [{
      type: "behavior",
      behaviorType: "t/x",
      behaviorName: "n",
      definitionTags: { a: null },
    }, "definitionTags"],
  ];
  for (const [task, text] of refused) {
    const result = StepTaskSchema.safeParse({ methodName: "run", ...task });
    assertEquals(result.success, false);
    assertStringIncludes(JSON.stringify(result.error?.issues), text);
  }
});
