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
import { z } from "zod";
import { Job, type JobInput, JobObjectSchema, JobSchema } from "./job.ts";
import { rejectUnknownKeys } from "./unknown_keys.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { TriggerCondition } from "./trigger_condition.ts";

function createTestStep(name: string): Step {
  return Step.create({
    name,
    task: StepTask.model("test-model", "run"),
  });
}

Deno.test("Job.create creates job with minimal props", () => {
  const step = createTestStep("step1");
  const job = Job.create({
    name: "build",
    steps: [step],
  });

  assertEquals(job.name, "build");
  assertEquals(job.description, undefined);
  assertEquals(job.steps.length, 1);
  assertEquals(job.dependsOn.length, 0);
  assertEquals(job.weight, 0);
});

Deno.test("Job.create creates job with all props", () => {
  const step1 = createTestStep("step1");
  const step2 = createTestStep("step2");
  const job = Job.create({
    name: "deploy",
    description: "Deploys the application",
    steps: [step1, step2],
    dependsOn: [
      { job: "build", condition: TriggerCondition.succeeded() },
    ],
    weight: 10,
  });

  assertEquals(job.name, "deploy");
  assertEquals(job.description, "Deploys the application");
  assertEquals(job.steps.length, 2);
  assertEquals(job.dependsOn.length, 1);
  assertEquals(job.dependsOn[0].job, "build");
  assertEquals(job.weight, 10);
});

Deno.test("Job.create throws on empty steps", () => {
  assertThrows(
    () =>
      Job.create({
        name: "empty",
        steps: [],
      }),
    Error,
    "at least one step",
  );
});

Deno.test("Job.getDependencyNames returns job names", () => {
  const step = createTestStep("step1");
  const job = Job.create({
    name: "final",
    steps: [step],
    dependsOn: [
      { job: "job1", condition: TriggerCondition.succeeded() },
      { job: "job2", condition: TriggerCondition.completed() },
    ],
  });

  assertEquals(job.getDependencyNames().sort(), ["job1", "job2"]);
});

Deno.test("Job.getStep finds step by name", () => {
  const step1 = createTestStep("step1");
  const step2 = createTestStep("step2");
  const job = Job.create({
    name: "test",
    steps: [step1, step2],
  });

  const found = job.getStep("step2");
  assertEquals(found?.name, "step2");

  const notFound = job.getStep("nonexistent");
  assertEquals(notFound, undefined);
});

Deno.test("Job.fromData reconstructs job correctly", () => {
  const data = {
    name: "test-job",
    description: "A test job",
    steps: [
      {
        name: "step1",
        task: {
          type: "model_method" as const,
          modelIdOrName: "test-model",
          methodName: "run",
        },
        dependsOn: [],
        weight: 0,
      },
    ],
    dependsOn: [
      {
        job: "prev-job",
        condition: { type: "always" as const },
      },
    ],
    weight: 5,
  };

  const job = Job.fromData(data);
  assertEquals(job.name, "test-job");
  assertEquals(job.description, "A test job");
  assertEquals(job.steps.length, 1);
  assertEquals(job.dependsOn.length, 1);
  assertEquals(job.dependsOn[0].job, "prev-job");
  assertEquals(job.weight, 5);
});

Deno.test("Job.toData returns correct structure", () => {
  const step = createTestStep("step1");
  const job = Job.create({
    name: "test-job",
    description: "Test description",
    steps: [step],
    dependsOn: [
      { job: "dependency", condition: TriggerCondition.always() },
    ],
    weight: 3,
  });

  const data = job.toData();
  assertEquals(data.name, "test-job");
  assertEquals(data.description, "Test description");
  assertEquals(data.steps.length, 1);
  assertEquals(data.steps[0].name, "step1");
  assertEquals(data.dependsOn.length, 1);
  assertEquals(data.dependsOn[0].job, "dependency");
  assertEquals(data.weight, 3);
});

Deno.test("JobSchema rejects removed driver field with actionable error", () => {
  const step = createTestStep("step1");
  const error = assertThrows(
    () =>
      Job.fromData({
        name: "test",
        steps: [step.toData()],
        driver: "docker",
      } as unknown as JobInput),
    Error,
  );
  assertStringIncludes(
    error.message,
    "The 'driver' field has been removed",
  );
});

Deno.test("JobSchema rejects removed driverConfig field with actionable error", () => {
  const step = createTestStep("step1");
  const error = assertThrows(
    () =>
      Job.fromData({
        name: "test",
        steps: [step.toData()],
        driverConfig: { image: "node:18" },
      } as unknown as JobInput),
    Error,
  );
  assertStringIncludes(
    error.message,
    "The 'driverConfig' field has been removed",
  );
});

Deno.test("Job.fromData and toData roundtrip correctly", () => {
  const original = Job.create({
    name: "complex-job",
    description: "A complex job",
    steps: [
      Step.create({
        name: "step1",
        task: StepTask.model("test-model", "run"),
      }),
      Step.create({
        name: "step2",
        task: StepTask.model("model", "run"),
        dependsOn: [
          { step: "step1", condition: TriggerCondition.succeeded() },
        ],
      }),
    ],
    dependsOn: [
      { job: "setup", condition: TriggerCondition.succeeded() },
      {
        job: "check",
        condition: TriggerCondition.or([
          TriggerCondition.succeeded(),
          TriggerCondition.skipped(),
        ]),
      },
    ],
    weight: 50,
  });

  const data = original.toData();
  const restored = Job.fromData(data);

  assertEquals(restored.name, original.name);
  assertEquals(restored.description, original.description);
  assertEquals(restored.steps.length, original.steps.length);
  assertEquals(restored.dependsOn.length, original.dependsOn.length);
  assertEquals(restored.weight, original.weight);
});

Deno.test("JobSchema accepts job-level placement fields", () => {
  const data = JobSchema.parse({
    name: "placed",
    labels: { pool: "gke", fleet: "v3" },
    target: "worker-1",
    platform: "linux/amd64",
    queueTimeout: 30,
    steps: [{
      name: "echo",
      task: {
        type: "model_method",
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(data.labels, { pool: "gke", fleet: "v3" });
  assertEquals(data.target, "worker-1");
  assertEquals(data.platform, "linux/amd64");
  assertEquals(data.queueTimeout, 30);
});

Deno.test("Job placement: round-trips through toData/fromData", () => {
  const job = Job.fromData({
    name: "remote-job",
    labels: { env: "prod", region: "us-east" },
    platform: "linux",
    steps: [{
      name: "step1",
      task: {
        type: "model_method" as const,
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(job.labels, { env: "prod", region: "us-east" });
  assertEquals(job.platform, "linux");
  assertEquals(job.target, undefined);

  const data = job.toData();
  assertEquals(data.labels, { env: "prod", region: "us-east" });
  assertEquals(data.platform, "linux");

  const restored = Job.fromData(data);
  assertEquals(restored.labels, job.labels);
  assertEquals(restored.platform, job.platform);
});

Deno.test("Job placementFields: returns all placement fields", () => {
  const job = Job.fromData({
    name: "placed",
    target: "w1",
    labels: { env: "prod" },
    platform: "linux",
    queueTimeout: 60,
    steps: [{
      name: "step1",
      task: {
        type: "model_method" as const,
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(job.placementFields, {
    target: "w1",
    labels: { env: "prod" },
    platform: "linux",
    queueTimeout: 60,
  });
});

Deno.test("Job placement: undefined when not set", () => {
  const job = Job.fromData({
    name: "local-job",
    steps: [{
      name: "step1",
      task: {
        type: "model_method" as const,
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(job.placementFields, {
    target: undefined,
    labels: undefined,
    platform: undefined,
    queueTimeout: undefined,
  });
});

Deno.test("Job affinity: round-trips through toData/fromData", () => {
  const job = Job.fromData({
    name: "build",
    affinity: true,
    labels: { gpu: "true" },
    steps: [{
      name: "step1",
      task: {
        type: "model_method" as const,
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(job.affinity, true);
  const data = job.toData();
  assertEquals(data.affinity, true);
  const restored = Job.fromData(data);
  assertEquals(restored.affinity, true);
});

Deno.test("Job affinity: undefined when not set", () => {
  const job = Job.fromData({
    name: "local-job",
    steps: [{
      name: "step1",
      task: {
        type: "model_method" as const,
        modelIdOrName: "my-model",
        methodName: "run",
      },
    }],
  });
  assertEquals(job.affinity, undefined);
});

Deno.test("JobSchema rejects unknown key with did-you-mean suggestion", () => {
  const error = assertThrows(
    () =>
      JobSchema.parse({
        name: "build",
        descripton: "typo",
        steps: [{
          name: "step1",
          task: {
            type: "model_method",
            modelIdOrName: "my-model",
            methodName: "run",
          },
        }],
      }),
    Error,
  );
  assertStringIncludes(error.message, "Unknown key 'descripton'");
  assertStringIncludes(error.message, "Did you mean 'description'?");
});

Deno.test("JobSchema throws clear error for string dependsOn entries", () => {
  assertThrows(
    () => {
      JobSchema.parse({
        name: "deploy",
        steps: [{
          name: "step1",
          task: {
            type: "model_method",
            modelIdOrName: "my-model",
            methodName: "run",
          },
        }],
        dependsOn: ["build-job"],
      });
    },
    Error,
    "dependsOn entries must be objects, not strings",
  );
});

Deno.test("Job: writes field roundtrips through toData", () => {
  const step = Step.create({
    name: "deploy",
    task: StepTask.model("test-model", "run"),
  });
  const job = Job.create({ name: "main", steps: [step], writes: true });
  assertEquals(job.writes, true);
  const data = job.toData();
  assertEquals(data.writes, true);
  const restored = Job.fromData(data);
  assertEquals(restored.writes, true);
});

Deno.test("JobSchema throws clear error for string dependsOn entries with job name", () => {
  const result = JobSchema.safeParse({
    name: "build-job",
    steps: [{
      name: "step1",
      task: {
        type: "model_method",
        modelIdOrName: "test-model",
        methodName: "run",
      },
    }],
    dependsOn: ["setup-job"],
  });
  assertEquals(result.success, false);
  const issues = result.error?.issues ?? [];
  assertEquals(issues.length, 1);
  assertEquals(issues[0].path, ["dependsOn", 0]);
  assertEquals(
    issues[0].message,
    'Job "build-job": dependsOn entries must be objects, not strings. ' +
      'Replace "- setup-job" with "- job: setup-job" plus "condition: { type: succeeded }".',
  );
});

Deno.test("Job: writes field is undefined when absent", () => {
  const step = Step.create({
    name: "deploy",
    task: StepTask.model("test-model", "run"),
  });
  const job = Job.create({ name: "main", steps: [step] });
  assertEquals(job.writes, undefined);
});

Deno.test("Job.create: rejects a name holding a control character, tab or newline", () => {
  const step = createTestStep("step1");
  for (
    const name of ["build\u001b]0;pwned\u0007", "a\tb", "a\nb", "a\u009bb"]
  ) {
    const error = assertThrows(() => Job.create({ name, steps: [step] }));
    assertStringIncludes(
      String(error),
      "Job name must not contain control characters, tab or newline; space is the only whitespace allowed",
      JSON.stringify(name),
    );
  }
});

Deno.test("Job.create: accepts spaces and Unicode in a name", () => {
  const step = createTestStep("step1");
  for (const name of ["build and test", "construção"]) {
    assertEquals(Job.create({ name, steps: [step] }).name, name);
  }
});

Deno.test("Job.fromData: rejects a persisted job whose name holds a control character", () => {
  const data: JobInput = {
    name: "build\u001b",
    steps: [{
      name: "s",
      task: { type: "model_method", modelIdOrName: "m", methodName: "run" },
    }],
  };
  const error = assertThrows(() => Job.fromData(data));
  assertStringIncludes(
    String(error),
    "Job name must not contain control characters",
  );
});

function fanOutJob(fanOut: unknown): JobInput {
  return {
    name: "patch",
    labels: { role: "web" },
    fanOut,
    steps: [{
      name: "apply",
      task: {
        type: "model_method",
        modelType: "command/shell",
        modelName: "patch",
        methodName: "execute",
      },
    }],
  } as unknown as JobInput;
}

Deno.test("Job.fromData: fanOut all parses, round-trips as all, and resolves to the default policy", () => {
  const job = Job.fromData(fanOutJob("all"));
  assertEquals(job.fanOut, "all");
  assertEquals(job.toData().fanOut, "all");
  assertEquals(job.fanOutPolicy, { offline: "wait", minWorkers: 1 });
});

Deno.test("Job.fromData: the fanOut object form parses with its defaults and rollout", () => {
  const job = Job.fromData(fanOutJob({
    offline: "skip",
    rollout: { batches: [1, "100%"], maxFailures: "10%" },
  }));
  assertEquals(job.fanOutPolicy, {
    offline: "skip",
    minWorkers: 1,
    rollout: { batches: [1, "100%"], maxFailures: "10%" },
  });
  assertEquals(Job.fromData(job.toData()).fanOutPolicy, job.fanOutPolicy);
});

Deno.test("Job.fromData: a job without fanOut has no fan-out policy", () => {
  const job = Job.fromData(fanOutJob(undefined));
  assertEquals(job.fanOut, undefined);
  assertEquals(job.fanOutPolicy, undefined);
});

Deno.test("JobSchema: fanOut values the fan-out policy schemas refuse are rejected", () => {
  for (
    const bad of [
      "some",
      { offline: "retry" },
      { minWorkers: 0 },
      { rollout: { batches: [] } },
      { rollout: { batches: [1, 2] } },
      { rollout: { batches: ["100%", 1] } },
      { rollout: { batches: ["0%", "100%"] } },
    ]
  ) {
    assertThrows(() => JobSchema.parse(fanOutJob(bad)), Error);
  }
});

Deno.test("JobSchema: an older parser without fanOut refuses it as an unknown key", () => {
  const { fanOut: _fanOut, ...olderShape } = JobObjectSchema.shape;
  const olderJobSchema = z.preprocess(
    rejectUnknownKeys("job", Object.keys(olderShape)),
    z.object(olderShape),
  );
  const error = assertThrows(
    () => olderJobSchema.parse(fanOutJob("all")),
    Error,
  );
  assertStringIncludes(error.message, "Unknown key 'fanOut'");
});

Deno.test("JobSchema: an unknown key in the fanOut object or its rollout is refused, not dropped", () => {
  for (
    const [bad, key] of [
      [{ ofline: "skip" }, "ofline"],
      [{ rollout: { batches: ["100%"], maxFailure: 1 } }, "maxFailure"],
    ] as const
  ) {
    const error = assertThrows(() => JobSchema.parse(fanOutJob(bad)), Error);
    assertStringIncludes(error.message, key);
  }
});

Deno.test("Job.fromData: fanOut jitter parses and round-trips beside rollout", () => {
  const job = Job.fromData(fanOutJob({
    jitter: 15,
    rollout: { batches: [1, "100%"] },
  }));
  assertEquals(job.fanOutPolicy, {
    offline: "wait",
    minWorkers: 1,
    jitter: 15,
    rollout: { batches: [1, "100%"] },
  });
  assertEquals(Job.fromData(job.toData()).fanOutPolicy, job.fanOutPolicy);
});

Deno.test("JobSchema: fanOut jitter refuses zero, fractions, values above 3600 and a misplaced rollout key", () => {
  for (
    const bad of [
      { jitter: 0 },
      { jitter: 1.5 },
      { jitter: 3601 },
      { jitter: "15s" },
      { rollout: { batches: ["100%"], jitter: 15 } },
    ]
  ) {
    assertThrows(() => JobSchema.parse(fanOutJob(bad)), Error);
  }
});
