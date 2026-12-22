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
import { z } from "zod";
import {
  ignoredStepTaskKeys,
  ignoredTaskKeyMessage,
  rejectUnknownKeys,
} from "./unknown_keys.ts";
import { STEP_TASK_KEYS } from "./step_task.ts";

const JOB_KEYS = [
  "name",
  "description",
  "steps",
  "dependsOn",
  "weight",
  "concurrency",
  "target",
  "labels",
  "platform",
  "queueTimeout",
];

function run(
  hook: ReturnType<typeof rejectUnknownKeys>,
  data: unknown,
): { data?: unknown; issues: { path: string; message: string }[] } {
  const result = z.preprocess(hook, z.unknown()).safeParse(data);
  return result.success ? { data: result.data, issues: [] } : {
    issues: result.error.issues.map((issue) => ({
      path: z.core.toDotPath(issue.path),
      message: issue.message,
    })),
  };
}

function onlyIssue(
  hook: ReturnType<typeof rejectUnknownKeys>,
  data: unknown,
): { path: string; message: string } {
  const { issues } = run(hook, data);
  assertEquals(issues.length, 1);
  return issues[0];
}

Deno.test("rejectUnknownKeys: passes through objects with only known keys", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const data = { name: "build", steps: [], weight: 1 };
  assertEquals(run(hook, data), { data: data, issues: [] });
});

Deno.test("rejectUnknownKeys: passes through non-object values", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  assertEquals(run(hook, null), { data: null, issues: [] });
  assertEquals(run(hook, undefined), { data: undefined, issues: [] });
  assertEquals(run(hook, "string"), { data: "string", issues: [] });
  assertEquals(run(hook, 42), { data: 42, issues: [] });
  const arr = [{ unknown: true }];
  assertEquals(run(hook, arr), { data: arr, issues: [] });
});

Deno.test("rejectUnknownKeys: accepts placement keys on job", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const data = {
    name: "placed",
    labels: { fb28: "probe" },
    target: "w1",
    platform: "linux",
    queueTimeout: 30,
    steps: [],
  };
  assertEquals(run(hook, data), { data: data, issues: [] });
});

Deno.test("rejectUnknownKeys: accepts placement keys on workflow", () => {
  const WORKFLOW_KEYS = [
    "name",
    "jobs",
    "target",
    "labels",
    "platform",
    "queueTimeout",
  ];
  const hook = rejectUnknownKeys("workflow", WORKFLOW_KEYS);
  for (const key of ["labels", "target", "platform", "queueTimeout"]) {
    const data = { name: "wf", jobs: [], [key]: "x" };
    assertEquals(run(hook, data), { data: data, issues: [] });
  }
});

Deno.test("rejectUnknownKeys: placement keys on a step get the generic unknown-key message", () => {
  // 'labels' etc. ARE step keys; a hook for steps must never see them as
  // unknown. But if a placement-adjacent typo appears, it is a plain
  // unknown key with a suggestion — not the misplaced-property message.
  const hook = rejectUnknownKeys("step", ["name", "task", "labels"]);
  const error = onlyIssue(hook, { name: "echo", task: {}, lables: { a: "b" } });
  assertEquals(error.path, "lables");
  assertStringIncludes(error.message, "Unknown key 'lables' on step 'echo'");
  assertStringIncludes(error.message, "Did you mean 'labels'?");
});

Deno.test("rejectUnknownKeys: unknown key without close match lists valid keys", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const error = onlyIssue(hook, { name: "build", steps: [], zzz_bogus_zzz: 1 });
  assertStringIncludes(error.message, "Unknown key 'zzz_bogus_zzz'");
  assertStringIncludes(
    error.message,
    "Valid job keys: name, description, steps, dependsOn, weight, concurrency, target, labels, platform, queueTimeout",
  );
});

Deno.test("rejectUnknownKeys: leaves driver/driverConfig for the removed-fields hook", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const data = { name: "build", steps: [], driver: "docker" };
  // Must pass through so addRemovedDriverFieldIssues (chained first in the
  // schemas) produces its specific migration message.
  assertEquals(run(hook, data), { data: data, issues: [] });
});

Deno.test("rejectUnknownKeys: omits entity name when data has no string name", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const error = onlyIssue(hook, { steps: [], zzz_bogus: true });
  assertStringIncludes(error.message, "Unknown key 'zzz_bogus' on job");
});

Deno.test("rejectUnknownKeys: reports every unknown key as its own issue (swamp-club#3832)", () => {
  const hook = rejectUnknownKeys("job", JOB_KEYS);
  const { issues } = run(hook, { name: "build", steps: [], aaa: 1, bbb: 2 });
  assertEquals(issues.map((issue) => issue.path), ["aaa", "bbb"]);
  assertStringIncludes(issues[0].message, "Unknown key 'aaa' on job 'build'");
  assertStringIncludes(issues[1].message, "Unknown key 'bbb' on job 'build'");
});

function rawWithTask(task: unknown): Record<string, unknown> {
  return { jobs: [{ name: "main", steps: [{ name: "s", task }] }] };
}

Deno.test("ignoredStepTaskKeys: reports an unknown key with its path, suggestion and the task type's keys", () => {
  const [ignored, ...rest] = ignoredStepTaskKeys(rawWithTask({
    type: "behavior",
    behaviorType: "command/shell",
    behaviorName: "probe",
    methodName: "execute",
    inptus: {},
  }));
  assertEquals(rest, []);
  assertEquals(ignored.key, "inptus");
  assertEquals(ignored.path, "jobs[0].steps[0].task.inptus");
  assertEquals(ignored.jobName, "main");
  assertEquals(ignored.stepName, "s");
  assertEquals(ignored.taskType, "behavior");
  assertEquals(ignored.suggestion, "inputs");
  assertEquals(ignored.validKeys, STEP_TASK_KEYS.behavior);
});

Deno.test("ignoredStepTaskKeys: reports every unknown key of every task type, and nothing for its own keys", () => {
  const types = [
    "model_method",
    "behavior",
    "workflow",
    "manual_approval",
    "assert",
    "wait_for_signal",
  ];
  assertEquals(Object.keys(STEP_TASK_KEYS).sort(), [...types].sort());
  for (const type of types) {
    const known = Object.fromEntries(
      STEP_TASK_KEYS[type].map((key) => [key, key === "type" ? type : 1]),
    );
    assertEquals(ignoredStepTaskKeys(rawWithTask(known)), [], type);
    const found = ignoredStepTaskKeys(
      rawWithTask({ ...known, tags: { team: "alpha" }, bogusKey: 1 }),
    );
    assertEquals(found.map((f) => f.key), ["tags", "bogusKey"], type);
  }
});

Deno.test("STEP_TASK_KEYS: holds each task schema's own fields", () => {
  assertEquals(STEP_TASK_KEYS.model_method, [
    "type",
    "modelIdOrName",
    "modelType",
    "modelName",
    "methodName",
    "inputs",
    "globalArgs",
    "definitionTags",
  ]);
  assertEquals(STEP_TASK_KEYS.behavior, [
    "type",
    "behavior",
    "behaviorType",
    "behaviorName",
    "methodName",
    "inputs",
    "globalArgs",
    "definitionTags",
  ]);
  for (
    const key of ["timeout", "schema", "key", "scope", "acceptEarly"]
  ) {
    assertEquals(STEP_TASK_KEYS.wait_for_signal.includes(key), true, key);
  }
});

Deno.test("ignoredStepTaskKeys: a behavior-spelled key on a model_method task is reported, since that schema drops it", () => {
  const found = ignoredStepTaskKeys(rawWithTask({
    type: "model_method",
    modelIdOrName: "m",
    methodName: "run",
    behaviorName: "other",
  }));
  assertEquals(found.map((f) => f.key), ["behaviorName"]);
});

Deno.test("ignoredStepTaskKeys: counts positions across jobs and steps", () => {
  const found = ignoredStepTaskKeys({
    jobs: [
      {
        name: "a",
        steps: [{
          name: "a1",
          task: { type: "assert", expr: "true", message: "m" },
        }],
      },
      {
        name: "b",
        steps: [
          { name: "b1", task: { type: "manual_approval", prompt: "p" } },
          { name: "b2", task: { type: "assert", expr: "true", message: "m" } },
          {
            name: "b3",
            task: { type: "workflow", workflowIdOrName: "w", tag: 1 },
          },
        ],
      },
    ],
  });
  assertEquals(found.map((f) => [f.jobName, f.stepName, f.path]), [
    ["b", "b3", "jobs[1].steps[2].task.tag"],
  ]);
});

Deno.test("ignoredStepTaskKeys: skips what the schema refuses or cannot hold a task", () => {
  for (
    const raw of [
      null,
      "text",
      [],
      {},
      { jobs: "x" },
      { jobs: [null, { steps: "x" }, { steps: [null, { task: "x" }] }] },
      rawWithTask({ methodName: "run", bogusKey: 1 }),
      rawWithTask({ type: "shell", bogusKey: 1 }),
      rawWithTask({ type: "constructor", bogusKey: 1 }),
      rawWithTask(["type"]),
      rawWithTask({
        type: "workflow",
        workflowIdOrName: "w",
        bogusKey: undefined,
      }),
    ]
  ) {
    assertEquals(ignoredStepTaskKeys(raw), [], JSON.stringify(raw));
  }
});

Deno.test("ignoredTaskKeyMessage: names the key, step, job and path, says the step runs without it, and offers a suggestion only when one is close", () => {
  const [close] = ignoredStepTaskKeys(rawWithTask({
    type: "workflow",
    workflowIdOrName: "w",
    inptus: {},
  }));
  const message = ignoredTaskKeyMessage(close);
  assertStringIncludes(message, "Unknown key 'inptus'");
  assertStringIncludes(message, "step 's' in job 'main'");
  assertStringIncludes(message, "(jobs[0].steps[0].task.inptus)");
  assertStringIncludes(message, "the step runs without it");
  assertStringIncludes(message, "Did you mean 'inputs'?");
  assertStringIncludes(
    message,
    "Valid workflow task keys: type, workflowIdOrName, inputs",
  );

  const [far] = ignoredStepTaskKeys(rawWithTask({
    type: "workflow",
    workflowIdOrName: "w",
    zzzzzzzzzz: 1,
  }));
  assertEquals(far.suggestion, undefined);
  assertEquals(ignoredTaskKeyMessage(far).includes("Did you mean"), false);
});
