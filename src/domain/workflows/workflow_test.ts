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
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import {
  isFilenameSafeName,
  Workflow,
  workflowDeclaresInputs,
  type WorkflowInput,
  workflowNameViolation,
  WorkflowObjectSchema,
} from "./workflow.ts";
import { WorkflowSchemaError } from "./workflow_schema_error.ts";
import { UserError } from "../errors.ts";
import { Job, JobObjectSchema } from "./job.ts";
import { Step, StepObjectSchema } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { TriggerCondition } from "./trigger_condition.ts";
import type { InputsSchema } from "../definitions/definition.ts";

function createTestWorkflowData() {
  return {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    jobs: [createTestJob("job1").toData()],
  };
}

function createTestJob(name: string): Job {
  return Job.create({
    name,
    steps: [
      Step.create({
        name: "step1",
        task: StepTask.model("test-model", "run"),
      }),
    ],
  });
}

Deno.test("Workflow.create generates UUID if not provided", () => {
  const workflow = Workflow.create({ name: "test-workflow" });
  assertEquals(typeof workflow.id, "string");
  assertEquals(workflow.id.length, 36);
});

Deno.test("Workflow.create uses provided ID", () => {
  const id = "550e8400-e29b-41d4-a716-446655440000";
  const workflow = Workflow.create({ id, name: "test-workflow" });
  assertEquals(workflow.id, id);
});

Deno.test("Workflow.create sets default version to 1", () => {
  const workflow = Workflow.create({ name: "test-workflow" });
  assertEquals(workflow.version, 1);
});

Deno.test("Workflow.create uses provided version", () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    version: 3,
    jobs: [createTestJob("job1")],
  });
  assertEquals(workflow.version, 3);
});

Deno.test("Workflow.create creates workflow with all props", () => {
  const job = createTestJob("build");
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "my-workflow",
    description: "A test workflow",
    jobs: [job],
    version: 2,
  });

  assertEquals(workflow.id, "550e8400-e29b-41d4-a716-446655440000");
  assertEquals(workflow.name, "my-workflow");
  assertEquals(workflow.description, "A test workflow");
  assertEquals(workflow.jobs.length, 1);
  assertEquals(workflow.version, 2);
});

Deno.test("Workflow.create allows empty jobs for initial creation", () => {
  const workflow = Workflow.create({ name: "empty-workflow" });
  assertEquals(workflow.jobs.length, 0);
});

Deno.test("Workflow.getJob finds job by name", () => {
  const job1 = createTestJob("job1");
  const job2 = createTestJob("job2");
  const workflow = Workflow.create({
    name: "test",
    jobs: [job1, job2],
  });

  const found = workflow.getJob("job2");
  assertEquals(found?.name, "job2");

  const notFound = workflow.getJob("nonexistent");
  assertEquals(notFound, undefined);
});

Deno.test("Workflow.addJob adds job to workflow", () => {
  const workflow = Workflow.create({ name: "test" });
  assertEquals(workflow.jobs.length, 0);

  const job = createTestJob("new-job");
  workflow.addJob(job);
  assertEquals(workflow.jobs.length, 1);
  assertEquals(workflow.getJob("new-job")?.name, "new-job");
});

Deno.test("Workflow.addJob throws on duplicate job name", () => {
  const job1 = createTestJob("job1");
  const workflow = Workflow.create({
    name: "test",
    jobs: [job1],
  });

  const duplicate = createTestJob("job1");
  assertThrows(
    () => workflow.addJob(duplicate),
    Error,
    "already exists",
  );
});

Deno.test("Workflow.fromData reconstructs workflow correctly", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    description: "Test description",
    tags: {},
    inputs: undefined,
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 2,
  };

  const workflow = Workflow.fromData(data);
  assertEquals(workflow.id, data.id);
  assertEquals(workflow.name, data.name);
  assertEquals(workflow.description, data.description);
  assertEquals(workflow.jobs.length, 1);
  assertEquals(workflow.version, data.version);
});

Deno.test("Workflow.toData returns correct structure", () => {
  const job = createTestJob("job1");
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    description: "Test description",
    jobs: [job],
    version: 2,
  });

  const data = workflow.toData();
  assertEquals(data.id, "550e8400-e29b-41d4-a716-446655440000");
  assertEquals(data.name, "test-workflow");
  assertEquals(data.description, "Test description");
  assertEquals(data.jobs.length, 1);
  assertEquals(data.jobs[0].name, "job1");
  assertEquals(data.version, 2);
});

Deno.test("Workflow.fromData and toData roundtrip correctly", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "complex-workflow",
    description: "A complex workflow",
    jobs: [
      Job.create({
        name: "build",
        steps: [
          Step.create({
            name: "compile",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
      Job.create({
        name: "test",
        steps: [
          Step.create({
            name: "unit",
            task: StepTask.model("test-model", "run"),
          }),
        ],
        dependsOn: [
          { job: "build", condition: TriggerCondition.succeeded() },
        ],
      }),
    ],
    version: 3,
  });

  const data = original.toData();
  const restored = Workflow.fromData(data);

  assertEquals(restored.id, original.id);
  assertEquals(restored.name, original.name);
  assertEquals(restored.description, original.description);
  assertEquals(restored.jobs.length, original.jobs.length);
  assertEquals(restored.version, original.version);
});

Deno.test("Workflow.create creates workflow with inputs schema", () => {
  const workflow = Workflow.create({
    name: "workflow-with-inputs",
    inputs: {
      properties: {
        environment: {
          type: "string",
          enum: ["dev", "staging", "production"],
          description: "Target environment",
        },
        count: {
          type: "integer",
          default: 1,
        },
      },
      required: ["environment"],
    },
  });

  assertEquals(workflow.inputs !== undefined, true);
  assertEquals(workflow.inputs?.properties?.environment?.type, "string");
  assertEquals(workflow.inputs?.properties?.environment?.enum, [
    "dev",
    "staging",
    "production",
  ]);
  assertEquals(workflow.inputs?.required, ["environment"]);
});

Deno.test("Workflow.create creates workflow without inputs", () => {
  const workflow = Workflow.create({
    name: "workflow-no-inputs",
  });

  assertEquals(workflow.inputs, undefined);
});

Deno.test("Workflow.fromData reconstructs workflow with inputs correctly", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow-inputs",
    description: "Test with inputs",
    tags: {},
    inputs: {
      properties: {
        message: {
          type: "string" as const,
          description: "A message to display",
        },
        verbose: {
          type: "boolean" as const,
          default: false,
        },
      },
      required: ["message"],
    },
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 1,
  };

  const workflow = Workflow.fromData(data);
  assertEquals(workflow.inputs !== undefined, true);
  assertEquals(workflow.inputs?.properties?.message?.type, "string");
  assertEquals(workflow.inputs?.properties?.verbose?.default, false);
  assertEquals(workflow.inputs?.required, ["message"]);
});

Deno.test("Workflow.toData includes inputs in output", () => {
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    inputs: {
      properties: {
        env: { type: "string" },
      },
    },
    jobs: [createTestJob("job1")],
  });

  const data = workflow.toData();
  assertEquals(data.inputs !== undefined, true);
  assertEquals(data.inputs?.properties?.env?.type, "string");
});

Deno.test("Workflow.fromData and toData roundtrip with inputs", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "roundtrip-inputs",
    inputs: {
      properties: {
        environment: {
          type: "string",
          enum: ["dev", "staging", "production"],
        },
        replicas: {
          type: "integer",
          default: 3,
        },
      },
      required: ["environment"],
    },
    jobs: [createTestJob("deploy")],
  });

  const data = original.toData();
  const restored = Workflow.fromData(data);

  assertEquals(restored.inputs?.properties?.environment?.type, "string");
  assertEquals(restored.inputs?.properties?.environment?.enum, [
    "dev",
    "staging",
    "production",
  ]);
  assertEquals(restored.inputs?.properties?.replicas?.default, 3);
  assertEquals(restored.inputs?.required, ["environment"]);
});

Deno.test("Workflow.create creates workflow with tags", () => {
  const workflow = Workflow.create({
    name: "tagged-workflow",
    tags: { env: "dev", team: "platform" },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.tags, { env: "dev", team: "platform" });
});

Deno.test("Workflow.create defaults tags to empty object", () => {
  const workflow = Workflow.create({
    name: "no-tags-workflow",
  });

  assertEquals(workflow.tags, {});
});

Deno.test("Workflow.toData includes tags in output", () => {
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    tags: { project: "alpha" },
    jobs: [createTestJob("job1")],
  });

  const data = workflow.toData();
  assertEquals(data.tags, { project: "alpha" });
});

Deno.test("Workflow.fromData and toData roundtrip with tags", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "roundtrip-tags",
    tags: { env: "prod", region: "us-east-1" },
    jobs: [createTestJob("deploy")],
  });

  const data = original.toData();
  const restored = Workflow.fromData(data);

  assertEquals(restored.tags, { env: "prod", region: "us-east-1" });
});

Deno.test("isFilenameSafeName: accepts kebab-case names", () => {
  assertEquals(isFilenameSafeName("deploy-pipeline"), true);
  assertEquals(isFilenameSafeName("my-workflow-2"), true);
  assertEquals(isFilenameSafeName("a"), true);
  assertEquals(isFilenameSafeName("123"), true);
});

Deno.test("isFilenameSafeName: rejects non-kebab-case names", () => {
  assertEquals(isFilenameSafeName("My Workflow"), false);
  assertEquals(isFilenameSafeName("UPPER"), false);
  assertEquals(isFilenameSafeName("has_underscores"), false);
  assertEquals(isFilenameSafeName("-starts-hyphen"), false);
  assertEquals(isFilenameSafeName("@john/pod-inventory"), false);
});

Deno.test("isFilenameSafeName: rejects names over 64 characters", () => {
  assertEquals(isFilenameSafeName("a".repeat(64)), true);
  assertEquals(isFilenameSafeName("a".repeat(65)), false);
});

Deno.test("Workflow.create rejects name with '..'", () => {
  assertThrows(
    () =>
      Workflow.create({ name: "../../etc/passwd", jobs: [createTestJob("j")] }),
    Error,
    "path traversal",
  );
});

Deno.test("Workflow.create rejects name with '/'", () => {
  assertThrows(
    () => Workflow.create({ name: "a/b", jobs: [createTestJob("j")] }),
    Error,
  );
});

Deno.test("Workflow.create rejects name with '\\'", () => {
  assertThrows(
    () => Workflow.create({ name: "a\\b", jobs: [createTestJob("j")] }),
    Error,
  );
});

Deno.test("Workflow.create rejects path traversal even without jobs", () => {
  assertThrows(
    () => Workflow.create({ name: "../../../tmp/evil" }),
    Error,
  );
});

Deno.test("Workflow.create enforces lowercase kebab-case", () => {
  assertThrows(
    () => Workflow.create({ name: "My Workflow" }),
    Error,
    "lowercase alphanumeric",
  );
  assertThrows(
    () => Workflow.create({ name: "UPPER" }),
    Error,
    "lowercase alphanumeric",
  );
  assertThrows(
    () => Workflow.create({ name: "has_underscores" }),
    Error,
    "lowercase alphanumeric",
  );
  assertThrows(
    () => Workflow.create({ name: "-starts-with-hyphen" }),
    Error,
    "lowercase alphanumeric",
  );
});

Deno.test("Workflow.create enforces max name length", () => {
  const longName = "a" + "-long".repeat(20);
  assertEquals(longName.length > 64, true);
  assertThrows(
    () => Workflow.create({ name: longName }),
    Error,
    "at most 64",
  );
});

Deno.test("Workflow.create accepts scoped @collective/name", () => {
  const workflow = Workflow.create({ name: "@john/pod-inventory" });
  assertEquals(workflow.name, "@john/pod-inventory");
});

Deno.test("Workflow.fromData accepts scoped @collective/name", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "@john/pod-inventory",
    inputs: undefined,
    version: 1,
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method" as const,
          modelIdOrName: "m",
          methodName: "r",
        },
      }],
    }],
  };
  const workflow = Workflow.fromData(data);
  assertEquals(workflow.name, "@john/pod-inventory");
});

Deno.test("Workflow.fromData accepts scoped name with multiple segments", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "@swamp/aws/ec2",
    inputs: undefined,
    version: 1,
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method" as const,
          modelIdOrName: "m",
          methodName: "r",
        },
      }],
    }],
  };
  const workflow = Workflow.fromData(data);
  assertEquals(workflow.name, "@swamp/aws/ec2");
});

Deno.test("Workflow.fromData rejects malformed scoped names", () => {
  const makeData = (name: string) => ({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name,
    inputs: undefined,
    version: 1,
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method" as const,
          modelIdOrName: "m",
          methodName: "r",
        },
      }],
    }],
  });
  assertThrows(
    () => Workflow.fromData(makeData("@/")),
    Error,
  );
  assertThrows(
    () => Workflow.fromData(makeData("@scope/")),
    Error,
  );
  assertThrows(
    () => Workflow.fromData(makeData("@UPPER/case")),
    Error,
  );
});

Deno.test("Workflow YAML containing 'driver: docker' fails to parse with actionable message", () => {
  const yaml = `
id: 550e8400-e29b-41d4-a716-446655440000
name: legacy-driver-workflow
version: 1
jobs:
  - name: job1
    steps:
      - name: step1
        task:
          type: model_method
          modelIdOrName: test-model
          methodName: run
        driver: docker
        driverConfig:
          image: node:18
`;
  const data = parseYaml(yaml);
  const error = assertThrows(
    () => Workflow.fromData(data as WorkflowInput),
    Error,
  );
  assertStringIncludes(
    error.message,
    "The 'driver' field has been removed — execution drivers are replaced " +
      "by remote execution (see design/enablers/remote-execution.md). Remove the " +
      "field; for isolation, run a containerized worker and use step " +
      "'labels' placement.",
  );
});

Deno.test("WorkflowSchema rejects removed driver field with actionable error", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "test-workflow",
        jobs: [createTestJob("job1").toData()],
        driver: "docker",
      } as unknown as WorkflowInput),
    Error,
  );
  assertStringIncludes(
    error.message,
    "The 'driver' field has been removed",
  );
  assertStringIncludes(error.message, "remote execution");
});

Deno.test("WorkflowSchema rejects removed driverConfig field with actionable error", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "test-workflow",
        jobs: [createTestJob("job1").toData()],
        driverConfig: { timeout: 60 },
      } as unknown as WorkflowInput),
    Error,
  );
  assertStringIncludes(
    error.message,
    "The 'driverConfig' field has been removed",
  );
});

Deno.test("WorkflowSchema accepts workflow-level placement fields", () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    labels: { env: "prod" },
    target: "worker-1",
    platform: "linux/amd64",
    queueTimeout: 30,
    jobs: [createTestJob("job1").toData()],
  } as unknown as WorkflowInput);
  assertEquals(workflow.labels, { env: "prod" });
  assertEquals(workflow.target, "worker-1");
  assertEquals(workflow.platform, "linux/amd64");
  assertEquals(workflow.queueTimeout, 30);
});

Deno.test("Workflow placement: round-trips through toData", () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    labels: { pool: "gke", fleet: "v3" },
    platform: "linux",
    jobs: [createTestJob("job1").toData()],
  } as unknown as WorkflowInput);
  const data = workflow.toData();
  assertEquals(data.labels, { pool: "gke", fleet: "v3" });
  assertEquals(data.platform, "linux");
  const restored = Workflow.fromData(data);
  assertEquals(restored.labels, workflow.labels);
  assertEquals(restored.platform, workflow.platform);
});

Deno.test("Workflow placement: undefined when not set", () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    jobs: [createTestJob("job1").toData()],
  } as unknown as WorkflowInput);
  assertEquals(workflow.placementFields, {
    target: undefined,
    labels: undefined,
    platform: undefined,
    queueTimeout: undefined,
  });
});

Deno.test("Workflow affinity: round-trips through toData", () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    affinity: true,
    labels: { pool: "gpu" },
    jobs: [createTestJob("job1").toData()],
  } as unknown as WorkflowInput);
  assertEquals(workflow.affinity, true);
  const data = workflow.toData();
  assertEquals(data.affinity, true);
  const restored = Workflow.fromData(data);
  assertEquals(restored.affinity, true);
});

Deno.test("Workflow affinity: undefined when not set", () => {
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    jobs: [createTestJob("job1").toData()],
  } as unknown as WorkflowInput);
  assertEquals(workflow.affinity, undefined);
});

Deno.test("WorkflowSchema rejects unknown top-level key with did-you-mean suggestion", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "test-workflow",
        verion: 1,
        jobs: [createTestJob("job1").toData()],
      } as unknown as WorkflowInput),
    Error,
  );
  assertStringIncludes(error.message, "Unknown key 'verion'");
  assertStringIncludes(error.message, "Did you mean 'version'?");
});

Deno.test("Workflow YAML with job-level labels parses and preserves placement", () => {
  const yaml = `
id: 550e8400-e29b-41d4-a716-446655440000
name: variant-a-job-labels
jobs:
  - name: placed
    labels:
      fb28: probe
    steps:
      - name: echo
        task:
          type: model_method
          modelIdOrName: fb28-probe
          methodName: execute
          inputs:
            run: echo "hello"
`;
  const data = parseYaml(yaml);
  const workflow = Workflow.fromData(data as WorkflowInput);
  const job = workflow.getJob("placed");
  assertEquals(job?.labels, { fb28: "probe" });
});

Deno.test("Workflow.create creates workflow with reports", () => {
  const workflow = Workflow.create({
    name: "reported-workflow",
    reports: { require: ["cost-report", { name: "audit", methods: ["run"] }] },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.reports?.require?.length, 2);
  assertEquals(workflow.reports?.require?.[0], "cost-report");
  assertEquals(workflow.reportSelection?.require?.[1], {
    name: "audit",
    methods: ["run"],
  });
});

Deno.test("Workflow.create defaults reports to undefined", () => {
  const workflow = Workflow.create({ name: "no-reports-workflow" });
  assertEquals(workflow.reports, undefined);
  assertEquals(workflow.reportSelection, undefined);
});

Deno.test("Workflow.toData includes reports in output", () => {
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    reports: { require: ["cost-report"], skip: ["verbose-report"] },
    jobs: [createTestJob("job1")],
  });

  const data = workflow.toData();
  assertEquals(data.reports?.require, ["cost-report"]);
  assertEquals(data.reports?.skip, ["verbose-report"]);
});

Deno.test("Workflow.fromData and toData roundtrip with reports", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "roundtrip-reports",
    reports: {
      require: ["cost-report", { name: "audit", methods: ["sync"] }],
      skip: ["debug-report"],
    },
    jobs: [createTestJob("deploy")],
  });

  const data = original.toData();
  const restored = Workflow.fromData(data);

  assertEquals(restored.reports?.require, original.reports?.require);
  assertEquals(restored.reports?.skip, ["debug-report"]);
});

Deno.test("Workflow.create creates workflow with trigger.schedule", () => {
  const workflow = Workflow.create({
    name: "scheduled-workflow",
    trigger: { schedule: "0 3,12 * * *" },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.schedule, "0 3,12 * * *");
});

Deno.test("Workflow.create defaults schedule to undefined", () => {
  const workflow = Workflow.create({ name: "no-schedule-workflow" });
  assertEquals(workflow.schedule, undefined);
});

Deno.test("Workflow.toData includes trigger.schedule in output", () => {
  const workflow = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    trigger: { schedule: "*/15 * * * *" },
    jobs: [createTestJob("job1")],
  });

  const data = workflow.toData();
  assertEquals(data.trigger?.schedule, "*/15 * * * *");
});

Deno.test("Workflow.fromData and toData roundtrip with trigger.schedule", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "roundtrip-schedule",
    trigger: { schedule: "0 * * * *" },
    jobs: [createTestJob("deploy")],
  });

  const data = original.toData();
  const restored = Workflow.fromData(data);

  assertEquals(restored.schedule, "0 * * * *");
});

Deno.test("Workflow.fromData reconstructs workflow without trigger (backward compat)", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "legacy-no-trigger",
    tags: {},
    inputs: undefined,
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 1,
  };

  const workflow = Workflow.fromData(data);
  assertEquals(workflow.schedule, undefined);
});

Deno.test("Workflow.fromData rejects invalid cron expression", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "bad-schedule",
    trigger: { schedule: "not a cron expression" },
    tags: {},
    inputs: undefined,
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 1,
  };

  assertThrows(
    () => Workflow.fromData(data),
    Error,
  );
});

Deno.test("Workflow.fromData parses trigger.catchUp and exposes it as catchUp", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    inputs: undefined,
    trigger: {
      schedule: "0 9 1 * *",
      catchUp: { policy: "latest", maxDelay: "6h" },
    },
  });
  assertEquals(workflow.catchUp, { policy: "latest", maxDelay: "6h" });

  const restored = Workflow.fromData(workflow.toData());
  assertEquals(restored.catchUp, { policy: "latest", maxDelay: "6h" });
});

Deno.test("Workflow.catchUp is undefined without trigger.catchUp", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    inputs: undefined,
    trigger: { schedule: "0 9 1 * *" },
  });
  assertEquals(workflow.catchUp, undefined);
});

Deno.test("Workflow.fromData rejects trigger.catchUp without trigger.schedule", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        inputs: undefined,
        trigger: { catchUp: { policy: "latest", maxDelay: "6h" } },
      }),
    Error,
  );
  assertStringIncludes(
    error.message,
    "trigger.catchUp requires trigger.schedule",
  );
});

Deno.test("Workflow.fromData rejects an invalid trigger.catchUp", () => {
  assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        inputs: undefined,
        trigger: { schedule: "0 9 1 * *", catchUp: { policy: "latest" } },
      }),
    Error,
  );
});

Deno.test("Workflow.fromData parses trigger.timezone and exposes it as timezone", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    inputs: undefined,
    trigger: { schedule: "0 7 * * *", timezone: "Europe/Berlin" },
  });
  assertEquals(workflow.timezone, "Europe/Berlin");

  const restored = Workflow.fromData(workflow.toData());
  assertEquals(restored.timezone, "Europe/Berlin");
});

Deno.test("Workflow.timezone is undefined without trigger.timezone", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    inputs: undefined,
    trigger: { schedule: "0 7 * * *" },
  });
  assertEquals(workflow.timezone, undefined);
});

Deno.test("Workflow.fromData rejects trigger.timezone without trigger.schedule", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        inputs: undefined,
        trigger: { timezone: "Europe/Berlin" },
      }),
    Error,
  );
  assertStringIncludes(
    error.message,
    "trigger.timezone requires trigger.schedule",
  );
});

Deno.test("Workflow.fromData parses trigger.jitter and exposes it as jitter", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    inputs: undefined,
    trigger: { schedule: "0 7 * * *", jitter: 15 },
  });
  assertEquals(workflow.jitter, 15);
  assertEquals(Workflow.fromData(workflow.toData()).jitter, 15);
});

Deno.test("Workflow.fromData rejects trigger.jitter without trigger.schedule", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        inputs: undefined,
        trigger: { jitter: 15 },
      }),
    Error,
  );
  assertStringIncludes(
    error.message,
    "trigger.jitter requires trigger.schedule",
  );
});

Deno.test("Workflow.fromData rejects a trigger.jitter that is not whole seconds from 1 to 3600", () => {
  for (const jitter of [0, -1, 2.5, 3601, "15s"]) {
    assertThrows(
      () =>
        Workflow.fromData(
          {
            ...createTestWorkflowData(),
            inputs: undefined,
            trigger: { schedule: "0 7 * * *", jitter },
          } as Parameters<typeof Workflow.fromData>[0],
        ),
      Error,
      undefined,
      String(jitter),
    );
  }
});

Deno.test("Workflow.fromData rejects an unknown trigger.timezone", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        inputs: undefined,
        trigger: { schedule: "0 7 * * *", timezone: "+02:00" },
      }),
    Error,
  );
  assertStringIncludes(error.message, "IANA time zone name");
});

Deno.test("Workflow.create creates workflow with trigger.inputs", () => {
  const workflow = Workflow.create({
    name: "scheduled-with-inputs",
    trigger: {
      schedule: "0 3 * * *",
      inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
    },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.triggerInputs, {
    projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e",
  });
});

Deno.test("Workflow.triggerInputs is undefined when no trigger inputs", () => {
  const workflow = Workflow.create({
    name: "scheduled-no-inputs",
    trigger: { schedule: "0 3 * * *" },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.triggerInputs, undefined);
});

Deno.test("Workflow.toData and fromData roundtrip with trigger.inputs", () => {
  const original = Workflow.create({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "roundtrip-trigger-inputs",
    trigger: {
      schedule: "0 * * * *",
      inputs: { count: 5, dryRun: true, nested: { region: "us" } },
    },
    jobs: [createTestJob("job1")],
  });

  const data = original.toData();
  assertEquals(data.trigger?.inputs, {
    count: 5,
    dryRun: true,
    nested: { region: "us" },
  });

  const restored = Workflow.fromData(data);
  assertEquals(restored.triggerInputs, {
    count: 5,
    dryRun: true,
    nested: { region: "us" },
  });
});

Deno.test("Workflow.baselineInputs returns caller inputs when no trigger inputs", () => {
  const workflow = Workflow.create({
    name: "no-trigger-inputs",
    trigger: { schedule: "0 3 * * *" },
    jobs: [createTestJob("job1")],
  });

  assertEquals(
    workflow.baselineInputs({ foo: "bar" }, { triggerFired: true }),
    { foo: "bar" },
  );
});

Deno.test("Workflow.baselineInputs returns trigger inputs when caller is empty", () => {
  const workflow = Workflow.create({
    name: "trigger-inputs-only",
    trigger: { schedule: "0 3 * * *", inputs: { projectId: "p1", count: 3 } },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.baselineInputs({}, { triggerFired: true }), {
    projectId: "p1",
    count: 3,
  });
});

Deno.test("Workflow.baselineInputs lets caller inputs override trigger inputs", () => {
  const workflow = Workflow.create({
    name: "caller-overrides-trigger",
    trigger: {
      schedule: "0 3 * * *",
      inputs: { projectId: "p1", region: "us" },
    },
    jobs: [createTestJob("job1")],
  });

  assertEquals(
    workflow.baselineInputs({ projectId: "p2" }, { triggerFired: true }),
    {
      projectId: "p2",
      region: "us",
    },
  );
});

Deno.test("Workflow.baselineInputs preserves non-string trigger input types", () => {
  const workflow = Workflow.create({
    name: "typed-trigger-inputs",
    trigger: {
      schedule: "0 3 * * *",
      inputs: { count: 5, enabled: false, ratio: 1.5, items: ["a", "b"] },
    },
    jobs: [createTestJob("job1")],
  });

  const result = workflow.baselineInputs({}, { triggerFired: true });
  assertEquals(result.count, 5);
  assertEquals(result.enabled, false);
  assertEquals(result.ratio, 1.5);
  assertEquals(result.items, ["a", "b"]);
});

Deno.test("Workflow.baselineInputs uses resolvedTriggerInputs over raw trigger inputs", () => {
  const workflow = Workflow.create({
    name: "resolved-trigger-inputs",
    trigger: {
      inputs: { identifier: "${{ webhook.body.id }}" },
    },
    jobs: [createTestJob("job1")],
  });

  // The webhook path resolves trigger.inputs against the payload first and
  // passes the resolved values as the baseline layer.
  assertEquals(
    workflow.baselineInputs({}, {
      triggerFired: true,
      resolvedTriggerInputs: { identifier: "PLT-1057" },
    }),
    { identifier: "PLT-1057" },
  );
});

Deno.test("Workflow.baselineInputs lets caller override resolvedTriggerInputs", () => {
  const workflow = Workflow.create({
    name: "resolved-trigger-inputs-override",
    trigger: { inputs: { identifier: "${{ webhook.body.id }}" } },
    jobs: [createTestJob("job1")],
  });

  assertEquals(
    workflow.baselineInputs({ identifier: "OVERRIDE" }, {
      triggerFired: true,
      resolvedTriggerInputs: { identifier: "PLT-1057" },
    }),
    { identifier: "OVERRIDE" },
  );
});

Deno.test("Workflow.baselineInputs ignores trigger inputs for a run that is not trigger-fired", () => {
  const workflow = Workflow.create({
    name: "manual-run-skips-trigger-inputs",
    trigger: {
      schedule: "0 3 * * *",
      inputs: { dryRun: false, region: "us" },
    },
    jobs: [createTestJob("job1")],
  });

  assertEquals(workflow.baselineInputs({}, { triggerFired: false }), {});
  assertEquals(
    workflow.baselineInputs({ region: "eu" }, { triggerFired: false }),
    { region: "eu" },
  );
});

Deno.test("Workflow.baselineInputs ignores resolvedTriggerInputs for a run that is not trigger-fired", () => {
  const workflow = Workflow.create({
    name: "manual-run-skips-resolved-trigger-inputs",
    trigger: { inputs: { identifier: "${{ webhook.body.id }}" } },
    jobs: [createTestJob("job1")],
  });

  assertEquals(
    workflow.baselineInputs({}, {
      triggerFired: false,
      resolvedTriggerInputs: { identifier: "PLT-1057" },
    }),
    {},
  );
});

Deno.test("Workflow.fromData handles missing tags (backward compat)", () => {
  const data = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "legacy-workflow",
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 1,
  };

  // Cast to bypass TypeScript requiring tags — tests runtime backward compat
  const workflow = Workflow.fromData(
    data as unknown as import("./workflow.ts").WorkflowData,
  );
  assertEquals(workflow.tags, {});
});

Deno.test("Workflow: writes field roundtrips through toData", () => {
  const workflow = Workflow.create({
    name: "wf-writes",
    writes: true,
    jobs: [createTestJob("main")],
  });
  assertEquals(workflow.writes, true);
  const data = workflow.toData();
  assertEquals(data.writes, true);
  const restored = Workflow.fromData(data);
  assertEquals(restored.writes, true);
});

Deno.test("Workflow: writes field is undefined when absent", () => {
  const workflow = Workflow.create({
    name: "wf-no-writes",
    jobs: [createTestJob("main")],
  });
  assertEquals(workflow.writes, undefined);
});

Deno.test("toData serialises every schema field at each level", () => {
  // requiresModelNamespace() scans workflow.toData() to pick the expression
  // context; a schema field toData() forgets would evaluate against an empty
  // model namespace, so the key sets are pinned
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "coverage-workflow",
    inputs: undefined,
    jobs: [
      {
        name: "job1",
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
        dependsOn: [],
        weight: 0,
      },
    ],
    version: 2,
  });

  const data = workflow.toData();
  const job = data.jobs[0];
  const step = job.steps[0];

  const missing = (
    shape: Record<string, unknown>,
    serialised: Record<string, unknown>,
  ) => Object.keys(shape).filter((key) => !(key in serialised)).sort();

  assertEquals(
    missing(WorkflowObjectSchema.shape, data),
    [],
    "Workflow.toData() drops schema fields",
  );
  assertEquals(
    missing(JobObjectSchema.shape, job as Record<string, unknown>),
    [],
    "Job.toData() drops schema fields",
  );
  assertEquals(
    missing(StepObjectSchema.shape, step as Record<string, unknown>),
    [],
    "Step.toData() drops schema fields",
  );
});

Deno.test("Workflow autoResume: round-trips through toData", () => {
  const workflow = Workflow.create({
    name: "gated",
    jobs: [createTestJob("main")],
    autoResume: true,
  });
  assertEquals(workflow.autoResume, true);
  const data = workflow.toData();
  assertEquals(data.autoResume, true);
  assertEquals(Workflow.fromData(data).autoResume, true);
});

Deno.test("Workflow autoResume: undefined when not set", () => {
  const workflow = Workflow.create({
    name: "gated",
    jobs: [createTestJob("main")],
  });
  assertEquals(workflow.autoResume, undefined);
  assertEquals(workflow.toData().autoResume, undefined);
});

Deno.test("Workflow autoContinue: round-trips through toData and opts out", () => {
  const workflow = Workflow.create({
    name: "kept",
    jobs: [createTestJob("main")],
    autoContinue: false,
  });
  assertEquals(workflow.shouldAutoContinue(), false);
  const data = workflow.toData();
  assertEquals(data.autoContinue, false);
  assertEquals(Workflow.fromData(data).shouldAutoContinue(), false);
});

Deno.test("Workflow.shouldAutoContinue: on when unset, whatever the inputs", () => {
  const workflow = Workflow.create({
    name: "kept",
    jobs: [createTestJob("main")],
    inputs: { type: "object", properties: { key: { type: "string" } } },
  });
  assertEquals(workflow.autoContinue, undefined);
  assertEquals(workflow.toData().autoContinue, undefined);
  assertEquals(workflow.shouldAutoContinue(), true);
});

Deno.test("workflowDeclaresInputs: detects named and open-ended inputs", () => {
  assertEquals(workflowDeclaresInputs(undefined), false);
  assertEquals(workflowDeclaresInputs({ type: "object" }), false);
  assertEquals(
    workflowDeclaresInputs({ type: "object", properties: {} }),
    false,
  );
  assertEquals(
    workflowDeclaresInputs({ type: "object", additionalProperties: false }),
    false,
  );
  assertEquals(
    workflowDeclaresInputs({
      type: "object",
      properties: { authKey: { type: "string" } },
    }),
    true,
  );
  assertEquals(
    workflowDeclaresInputs({ type: "object", additionalProperties: true }),
    true,
  );
});

Deno.test("Workflow.shouldAutoResume: explicit setting wins, server default only covers input-less workflows", () => {
  const withInputs: InputsSchema = {
    type: "object",
    properties: { authKey: { type: "string" } },
  };
  const cases: Array<{
    autoResume: boolean | undefined;
    inputs: InputsSchema | undefined;
    serverDefault: boolean;
    expected: boolean;
  }> = [
    {
      autoResume: true,
      inputs: undefined,
      serverDefault: false,
      expected: true,
    },
    {
      autoResume: true,
      inputs: withInputs,
      serverDefault: false,
      expected: true,
    },
    {
      autoResume: false,
      inputs: undefined,
      serverDefault: true,
      expected: false,
    },
    {
      autoResume: false,
      inputs: withInputs,
      serverDefault: true,
      expected: false,
    },
    {
      autoResume: undefined,
      inputs: undefined,
      serverDefault: true,
      expected: true,
    },
    {
      autoResume: undefined,
      inputs: undefined,
      serverDefault: false,
      expected: false,
    },
    {
      autoResume: undefined,
      inputs: withInputs,
      serverDefault: true,
      expected: false,
    },
    {
      autoResume: undefined,
      inputs: withInputs,
      serverDefault: false,
      expected: false,
    },
  ];
  for (const c of cases) {
    const workflow = Workflow.create({
      name: "gated",
      jobs: [createTestJob("main")],
      autoResume: c.autoResume,
      inputs: c.inputs,
    });
    assertEquals(
      workflow.shouldAutoResume(c.serverDefault),
      c.expected,
      JSON.stringify(c),
    );
  }
});

Deno.test("workflowNameViolation: accepts names Workflow.create accepts", () => {
  for (const name of ["deploy-pipeline", "a1", "@acme/deploy_pipeline"]) {
    assertEquals(workflowNameViolation(name), undefined, name);
    Workflow.create({ name });
  }
  assertEquals(workflowNameViolation("a".repeat(64)), undefined);
});

Deno.test("workflowNameViolation: returns the rule a name breaks", () => {
  const lowercaseRule =
    "Workflow name must be lowercase alphanumeric with hyphens (e.g. 'deploy-pipeline'). Must start with a letter or number.";
  assertEquals(workflowNameViolation("WfUpper"), lowercaseRule);
  assertEquals(workflowNameViolation("snake_case"), lowercaseRule);
  assertEquals(
    workflowNameViolation("a".repeat(65)),
    "Workflow name must be at most 64 characters.",
  );
  assertStringIncludes(workflowNameViolation("..") ?? "", "path traversal");
  assertEquals(typeof workflowNameViolation(""), "string");
  for (const name of ["WfUpper", "snake_case", "a".repeat(65), "..", ""]) {
    assertThrows(() => Workflow.create({ name }));
  }
});

Deno.test("Workflow.fromData: reports a schema failure as a readable WorkflowSchemaError", () => {
  const data = createTestWorkflowData();
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...data,
        jobs: [{
          ...data.jobs[0],
          weight: "heavy",
          steps: [{ ...data.jobs[0].steps[0], allowFailure: "maybe" }],
        }],
      } as unknown as WorkflowInput),
    WorkflowSchemaError,
  );
  assertEquals(error instanceof UserError, true);
  assertEquals(
    error.message,
    "jobs[0].steps[0].allowFailure: Invalid input: expected boolean, received string; " +
      "jobs[0].weight: Invalid input: expected number, received string",
  );
});

Deno.test("Workflow.fromData: reports a top-level schema failure with its path", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        id: "not-a-uuid",
      } as unknown as WorkflowInput),
    WorkflowSchemaError,
  );
  assertEquals(error.issues.map((issue) => issue.path), ["id"]);
});

Deno.test("Workflow.fromData: keeps the step name rule and escapes the offending name's path", () => {
  const data = createTestWorkflowData();
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...data,
        jobs: [{
          ...data.jobs[0],
          steps: [{ ...data.jobs[0].steps[0], name: "gate\u001b]0;x\u0007" }],
        }],
      } as unknown as WorkflowInput),
    WorkflowSchemaError,
  );
  assertEquals(
    error.message,
    "jobs[0].steps[0].name: Step name must not contain control characters, " +
      "tab or newline; space is the only whitespace allowed",
  );
});

Deno.test("Workflow.fromData: passes a non-schema error through unchanged", () => {
  const data = createTestWorkflowData();
  const job = { ...data.jobs[0] };
  // a read that throws is not a schema failure, so it is not reworded; a
  // throwing getter on a field the schema reads is how a test raises such an
  // error
  Object.defineProperty(job, "steps", {
    enumerable: true,
    get() {
      throw new Error("steps could not be read");
    },
  });
  const error = assertThrows(
    () =>
      Workflow.fromData({ ...data, jobs: [job] } as unknown as WorkflowInput),
    Error,
  );
  assertEquals(error instanceof WorkflowSchemaError, false);
  assertEquals(error.message, "steps could not be read");
});

function withFirstStep(change: Record<string, unknown>): WorkflowInput {
  const data = createTestWorkflowData();
  return {
    ...data,
    jobs: [{
      ...data.jobs[0],
      steps: [{ ...data.jobs[0].steps[0], ...change }],
    }],
  } as unknown as WorkflowInput;
}

function schemaErrorOf(data: WorkflowInput): WorkflowSchemaError {
  return assertThrows(() => Workflow.fromData(data), WorkflowSchemaError);
}

Deno.test("Workflow.fromData: each string-form step dependsOn entry is a schema error on one line (swamp-club#3832)", () => {
  const error = schemaErrorOf(
    withFirstStep({
      dependsOn: [
        "host",
        { step: "fine", condition: { type: "succeeded" } },
        "disk",
      ],
    }),
  );
  assertEquals(error.issues.map((issue) => issue.path), [
    "jobs[0].steps[0].dependsOn[0]",
    "jobs[0].steps[0].dependsOn[2]",
  ]);
  assertEquals(
    error.message,
    'jobs[0].steps[0].dependsOn[0]: Step "step1": dependsOn entries must be ' +
      'objects, not strings. Replace "- host" with "- step: host" plus ' +
      '"condition: { type: succeeded }".; ' +
      'jobs[0].steps[0].dependsOn[2]: Step "step1": dependsOn entries must be ' +
      'objects, not strings. Replace "- disk" with "- step: disk" plus ' +
      '"condition: { type: succeeded }".',
  );
});

Deno.test("Workflow.fromData: a string-form job dependsOn is a schema error (swamp-club#3832)", () => {
  const data = createTestWorkflowData();
  const error = schemaErrorOf({
    ...data,
    jobs: [{ ...data.jobs[0], dependsOn: ["setup"] }],
  } as unknown as WorkflowInput);
  assertEquals(error.issues.length, 1);
  assertEquals(error.issues[0].path, "jobs[0].dependsOn[0]");
  assertStringIncludes(
    error.message,
    'Job "job1": dependsOn entries must be objects, not strings. ' +
      'Replace "- setup" with "- job: setup"',
  );
});

Deno.test("Workflow.fromData: a string-form dependsOn entry has its control characters escaped (swamp-club#3832)", () => {
  const error = schemaErrorOf(withFirstStep({ dependsOn: ["ho\u001b]0;st"] }));
  assertEquals(error.message.includes("\u001b"), false);
  assertStringIncludes(error.message, '"- ho\\x1b]0;st"');
});

Deno.test("Workflow.fromData: each unknown key is a schema issue with its key escaped (swamp-club#3832)", () => {
  const error = schemaErrorOf(
    withFirstStep({ lables: {}, "bad\u001bkey": true }),
  );
  assertEquals(
    error.issues.map((issue) => issue.path),
    ["jobs[0].steps[0].lables", 'jobs[0].steps[0]["bad\\u001bkey"]'],
  );
  assertStringIncludes(error.message, "Did you mean 'labels'?");
  assertStringIncludes(error.message, "Unknown key 'bad\\x1bkey' on step");
  assertEquals(error.message.includes("\u001b"), false);
});

Deno.test("Workflow.fromData: a removed driver field on a step is a schema error and suppresses the unknown-key check (swamp-club#3832)", () => {
  const error = schemaErrorOf(withFirstStep({ driver: "docker", lables: {} }));
  assertEquals(error.issues.length, 1);
  assertEquals(error.issues[0].path, "jobs[0].steps[0].driver");
  assertStringIncludes(error.message, "The 'driver' field has been removed");
});

Deno.test("Workflow.fromData: a refused step task is a schema error (swamp-club#3832)", () => {
  const error = schemaErrorOf(withFirstStep({ task: { type: "shell" } }));
  assertEquals(error.issues.length, 1);
  assertEquals(error.issues[0].path, "jobs[0].steps[0].task");
  assertStringIncludes(
    error.message,
    'Step task type "shell" is no longer supported',
  );
});

Deno.test("Workflow vaults: round-trips through create, toData and fromData", () => {
  const workflow = Workflow.create({
    name: "scoped",
    jobs: [createTestJob("main")],
    vaults: ["roomcontrol", "outputs"],
  });
  assertEquals(workflow.vaults, ["roomcontrol", "outputs"]);
  const data = workflow.toData();
  assertEquals(data.vaults, ["roomcontrol", "outputs"]);
  assertEquals(Workflow.fromData(data).vaults, ["roomcontrol", "outputs"]);
});

Deno.test("Workflow vaults: absent when not declared", () => {
  const workflow = Workflow.create({
    name: "unscoped",
    jobs: [createTestJob("main")],
  });
  assertEquals(workflow.vaults, undefined);
  assertEquals(workflow.toData().vaults, undefined);
});

Deno.test("Workflow vaults: an empty list is kept (allows no vault)", () => {
  const workflow = Workflow.fromData({
    ...Workflow.create({ name: "none", jobs: [createTestJob("main")] })
      .toData(),
    vaults: [],
  });
  assertEquals(workflow.vaults, []);
});

Deno.test("WorkflowSchema: rejects an empty vault name in vaults", () => {
  const data = Workflow.create({ name: "bad", jobs: [createTestJob("main")] })
    .toData();
  assertThrows(() => Workflow.fromData({ ...data, vaults: [""] }));
});

Deno.test("Workflow.fromData: fanOut on the workflow or on a step is an unknown key (swamp-club#4379)", () => {
  const job = createTestJob("job1").toData();
  const onWorkflow = assertThrows(
    () =>
      Workflow.fromData({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "test-workflow",
        fanOut: "all",
        jobs: [job],
      } as unknown as WorkflowInput),
    Error,
  );
  assertStringIncludes(onWorkflow.message, "Unknown key 'fanOut'");
  const onStep = assertThrows(
    () =>
      Workflow.fromData({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "test-workflow",
        jobs: [{ ...job, steps: [{ ...job.steps[0], fanOut: "all" }] }],
      } as unknown as WorkflowInput),
    Error,
  );
  assertStringIncludes(onStep.message, "Unknown key 'fanOut'");
});

Deno.test("Workflow.fromData: a job with fanOut and labels round-trips through toData (swamp-club#4379)", () => {
  const job = createTestJob("job1").toData();
  const workflow = Workflow.fromData({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "test-workflow",
    labels: { role: "web" },
    jobs: [{
      ...job,
      fanOut: { offline: "fail", minWorkers: 2 },
      steps: [{
        ...job.steps[0],
        task: {
          type: "model_method",
          modelType: "command/shell",
          modelName: "patch",
          methodName: "execute",
        },
      }],
    }],
  } as unknown as WorkflowInput);
  const again = Workflow.fromData(workflow.toData());
  assertEquals(again.jobs[0].fanOut, { offline: "fail", minWorkers: 2 });
});

const GUIDANCE = {
  description: "Use when a member asks to roll back a release.",
  body: "# Rollback\n\nConfirm the service with the member first.\n",
};

Deno.test("Workflow.fromData: keeps guidance through toData", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    guidance: GUIDANCE,
  } as WorkflowInput);
  assertEquals(workflow.guidance, GUIDANCE);
  assertEquals(workflow.toData().guidance, GUIDANCE);
  assertEquals(Workflow.fromData(workflow.toData()).guidance, GUIDANCE);
});

Deno.test("Workflow.fromData: a workflow without guidance has none", () => {
  const workflow = Workflow.fromData(createTestWorkflowData() as WorkflowInput);
  assertEquals(workflow.guidance, undefined);
  assertEquals(workflow.toData().guidance, undefined);
});

Deno.test("Workflow.fromData: refuses oversized guidance with a schema error", () => {
  const error = assertThrows(
    () =>
      Workflow.fromData({
        ...createTestWorkflowData(),
        guidance: { description: "d", body: "a".repeat(32 * 1024 + 1) },
      } as WorkflowInput),
    WorkflowSchemaError,
  );
  assertStringIncludes(error.message, "guidance.body must be at most 32 KiB");
});

Deno.test("Workflow.create: refuses guidance without a description", () => {
  assertThrows(() =>
    Workflow.create({
      name: "test-workflow",
      jobs: [createTestJob("job1")],
      guidance: { body: "text" } as unknown as typeof GUIDANCE,
    })
  );
});

Deno.test("Workflow.fromData: reads guidance written as YAML block scalars", () => {
  const data = parseYaml(`
id: 550e8400-e29b-41d4-a716-446655440000
name: test-workflow
guidance:
  description: Use when a member asks to roll back a release.
  body: |
    # Rollback

    Show \${{ inputs.service }} back to the member before you run it.
jobs:
  - name: job1
    steps:
      - name: step1
        task:
          type: model_method
          modelIdOrName: test-model
          methodName: run
`) as WorkflowInput;
  const workflow = Workflow.fromData(data);
  assertStringIncludes(workflow.guidance?.body ?? "", "${{ inputs.service }}");
});

Deno.test("Workflow.withoutGuidance: drops guidance and keeps everything else", () => {
  const workflow = Workflow.fromData({
    ...createTestWorkflowData(),
    description: "Rolls back",
    tags: { team: "ops" },
    vaults: ["ops"],
    guidance: GUIDANCE,
  } as unknown as WorkflowInput);
  const stripped = workflow.withoutGuidance();
  const { guidance: _dropped, ...rest } = workflow.toData();
  assertEquals(stripped.guidance, undefined);
  assertEquals({ ...stripped.toData(), guidance: undefined }, {
    ...rest,
    guidance: undefined,
  });
  assertEquals(workflow.guidance, GUIDANCE);
});

Deno.test("Workflow.withoutGuidance: returns the same workflow when it has none", () => {
  const workflow = Workflow.fromData(createTestWorkflowData() as WorkflowInput);
  assertEquals(workflow.withoutGuidance(), workflow);
});

Deno.test("Workflow garbageCollection: round-trips through toData", () => {
  const workflow = Workflow.create({
    name: "reconciler",
    jobs: [createTestJob("main")],
    garbageCollection: "14d",
  });
  assertEquals(workflow.garbageCollection, "14d");
  const data = workflow.toData();
  assertEquals(data.garbageCollection, "14d");
  assertEquals(Workflow.fromData(data).garbageCollection, "14d");
  assertEquals(workflow.withoutGuidance().garbageCollection, "14d");
});

Deno.test("Workflow garbageCollection: unset stays unset", () => {
  const workflow = Workflow.fromData(
    createTestWorkflowData() as unknown as WorkflowInput,
  );
  assertEquals(workflow.garbageCollection, undefined);
  assertEquals(workflow.toData().garbageCollection, undefined);
});

Deno.test("Workflow garbageCollection: refuses a count, zero, a bad unit and an over-cap value", () => {
  for (
    const [value, message] of [
      [10, "takes a duration like 14d"],
      ["0d", "greater than zero"],
      ["14x", "must be a duration"],
      ["1001y", "at most 1000y"],
    ] as const
  ) {
    const error = assertThrows(
      () =>
        Workflow.fromData({
          ...createTestWorkflowData(),
          garbageCollection: value,
        } as unknown as WorkflowInput),
      WorkflowSchemaError,
    );
    assertStringIncludes(error.message, message);
  }
});

Deno.test("Workflow.fromSnapshot: every workflow file in the repo rebuilds equal to its schema-built self", async () => {
  const root = fromFileUrl(new URL("../../../", import.meta.url));
  const files: string[] = [];
  for (
    const dir of [
      "verification",
      "tools/swamp-eval/internal/efficiency/fixture/workflows",
    ]
  ) {
    for await (const entry of Deno.readDir(join(root, dir))) {
      if (entry.isFile && /^workflow-.*\.yaml$/.test(entry.name)) {
        files.push(join(root, dir, entry.name));
      }
    }
  }
  assert(files.length > 0);
  let checked = 0;
  for (const path of files) {
    const data = parseYaml(await Deno.readTextFile(path));
    let workflow: Workflow;
    try {
      workflow = Workflow.fromData(data as WorkflowInput);
    } catch {
      continue;
    }
    assertEquals(Workflow.fromSnapshot(workflow.snapshot()), workflow, path);
    checked++;
  }
  assert(checked > 0);
});

Deno.test("WorkflowObjectSchema: a refused cron schedule reports the same issue it always has", () => {
  const result = WorkflowObjectSchema.safeParse({
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "bad-schedule",
    trigger: { schedule: "not a cron expression" },
    jobs: [],
  });
  assertEquals(result.success, false);
  const issues = result.error!.issues.filter((issue) =>
    issue.path.join(".") === "trigger.schedule"
  );
  assertEquals(
    issues.map((issue) => ({
      code: issue.code,
      path: issue.path,
      message: issue.message,
    })),
    [{
      code: "custom",
      path: ["trigger", "schedule"],
      message: "Invalid cron expression",
    }],
  );
});

Deno.test("Workflow.declaresSignalKey: finds a key on a wait step or on trigger.signal, and no other", () => {
  const data = createTestWorkflowData();
  const waiting = Workflow.fromData(
    {
      ...data,
      trigger: { signal: { key: "start" } },
      jobs: [{
        name: "main",
        steps: [
          {
            name: "gate",
            task: {
              type: "wait_for_signal",
              timeout: 60,
              key: "approved",
              schema: { type: "object", properties: {} },
            },
          },
          {
            name: "unkeyed",
            task: {
              type: "wait_for_signal",
              timeout: 60,
              schema: { type: "object", properties: {} },
            },
          },
        ],
      }],
    } as unknown as Parameters<typeof Workflow.fromData>[0],
  );
  assert(waiting.declaresSignalKey("approved"));
  assert(waiting.declaresSignalKey("start"));
  assertEquals(waiting.declaresSignalKey("other"), false);
  assertEquals(
    Workflow.create({ name: "plain", jobs: [createTestJob("job1")] })
      .declaresSignalKey("approved"),
    false,
  );
});

function workflowWithIgnoredTaskKeys(): Workflow {
  return Workflow.fromData({
    id: crypto.randomUUID(),
    name: "ignored-task-keys",
    guidance: { description: "For agents", body: "Run it." },
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: {
          type: "behavior",
          behaviorType: "command/shell",
          behaviorName: "probe-shell",
          methodName: "execute",
          tags: { team: "alpha" },
          inputs: { run: "echo hi" },
        },
      }],
    }],
  } as unknown as WorkflowInput);
}

Deno.test("Workflow.fromData: keeps the task keys its schema dropped, and never writes them back", () => {
  const workflow = workflowWithIgnoredTaskKeys();
  assertEquals(workflow.ignoredTaskKeys.map((k) => k.path), [
    "jobs[0].steps[0].task.tags",
  ]);
  const task = workflow.toData().jobs[0].steps[0].task as Record<
    string,
    unknown
  >;
  assertEquals("tags" in task, false);
  assertEquals(Workflow.fromData(workflow.toData()).ignoredTaskKeys, []);
});

Deno.test("Workflow: the ignored task keys survive a snapshot and withoutGuidance, and a created workflow has none", () => {
  const workflow = workflowWithIgnoredTaskKeys();
  const rebuilt = Workflow.fromSnapshot(workflow.snapshot());
  assertEquals(rebuilt, workflow);
  assertEquals(rebuilt.ignoredTaskKeys, workflow.ignoredTaskKeys);
  assertEquals(
    workflow.withoutGuidance().ignoredTaskKeys,
    workflow.ignoredTaskKeys,
  );
  assertEquals(Workflow.create({ name: "built-in-code" }).ignoredTaskKeys, []);
});
