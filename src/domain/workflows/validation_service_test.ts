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
import type { InputsSchema } from "../definitions/definition.ts";
import {
  DefaultWorkflowValidationService,
  type MethodResolution,
  type ModelMethodResolver,
  WorkflowValidationResult,
} from "./validation_service.ts";
import { Workflow, type WorkflowInput } from "./workflow.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { TriggerCondition } from "./trigger_condition.ts";
import type { WorkflowRepository } from "./repositories.ts";
import type { WorkflowId } from "./workflow_id.ts";

const service = new DefaultWorkflowValidationService();

function createSimpleWorkflow(): Workflow {
  return Workflow.create({
    name: "simple-workflow",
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
    ],
  });
}

function mockResolver(
  responses: Record<string, MethodResolution>,
): ModelMethodResolver {
  return {
    resolve(modelIdOrName, methodName, _modelType?) {
      const key = `${modelIdOrName}.${methodName}`;
      return Promise.resolve(
        responses[key] ?? { status: "model_not_found" as const },
      );
    },
  };
}

function mockResolverWithType(
  responses: Record<string, MethodResolution>,
): ModelMethodResolver {
  return {
    resolve(_modelIdOrName, methodName, modelType?) {
      const key = modelType
        ? `type:${modelType}.${methodName}`
        : `name:${_modelIdOrName}.${methodName}`;
      return Promise.resolve(
        responses[key] ?? { status: "model_not_found" as const },
      );
    },
  };
}

function mockWorkflowRepo(
  workflows: Record<string, Workflow>,
): WorkflowRepository {
  return {
    findByName: (name) => Promise.resolve(workflows[name] ?? null),
    findById: (_id) => Promise.resolve(null),
    findAll: () => Promise.resolve(Object.values(workflows)),
    save: () => Promise.resolve(),
    create: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    nextId: () => crypto.randomUUID() as WorkflowId,
    getPath: () => "",
  };
}

Deno.test("validates simple valid workflow", async () => {
  const workflow = createSimpleWorkflow();
  const results = await service.validate(workflow);

  const failed = results.filter((r) => !r.passed);
  assertEquals(
    failed.length,
    0,
    `Failed validations: ${failed.map((r) => r.name).join(", ")}`,
  );
});

Deno.test("validates workflow with job dependencies", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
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
            name: "run-tests",
            task: StepTask.model("test-model", "run"),
          }),
        ],
        dependsOn: [
          { job: "build", condition: TriggerCondition.succeeded() },
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const failed = results.filter((r) => !r.passed);
  assertEquals(failed.length, 0);
});

Deno.test("validates workflow with step dependencies", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "build",
        steps: [
          Step.create({
            name: "setup",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "compile",
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              { step: "setup", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const failed = results.filter((r) => !r.passed);
  assertEquals(failed.length, 0);
});

Deno.test("fails on duplicate job names", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [],
  });

  const job1 = Job.create({
    name: "build",
    steps: [
      Step.create({ name: "s1", task: StepTask.model("test-model", "run") }),
    ],
  });
  const job2 = Job.create({
    name: "build",
    steps: [
      Step.create({ name: "s1", task: StepTask.model("test-model", "run") }),
    ],
  });

  // Access private _jobs directly for test purposes
  (workflow as unknown as { _jobs: Job[] })._jobs = [job1, job2];

  const results = await service.validate(workflow);
  const uniqueJobNamesResult = results.find((r) =>
    r.name === "Unique job names"
  );
  assertEquals(uniqueJobNamesResult?.passed, false);
  assertEquals(uniqueJobNamesResult?.error?.includes("build"), true);
});

Deno.test("fails on duplicate step names within job", async () => {
  const step1 = Step.create({
    name: "compile",
    task: StepTask.model("test-model", "run"),
  });
  const step2 = Step.create({
    name: "compile",
    task: StepTask.model("test-model", "run"),
  });

  const job = Job.create({
    name: "build",
    steps: [step1],
  });

  (job as unknown as { _steps: Step[] })._steps = [step1, step2];

  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [job],
  });

  const results = await service.validate(workflow);
  const stepNamesResult = results.find((r) =>
    r.name.includes("Unique step names")
  );
  assertEquals(stepNamesResult?.passed, false);
  assertEquals(stepNamesResult?.error?.includes("compile"), true);
});

Deno.test("fails on invalid job dependency reference", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "test",
        steps: [
          Step.create({
            name: "s1",
            task: StepTask.model("test-model", "run"),
          }),
        ],
        dependsOn: [
          { job: "nonexistent", condition: TriggerCondition.always() },
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const jobRefsResult = results.find((r) =>
    r.name === "Valid job dependency references"
  );
  assertEquals(jobRefsResult?.passed, false);
  assertEquals(jobRefsResult?.error?.includes("nonexistent"), true);
});

Deno.test("fails on invalid step dependency reference", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "build",
        steps: [
          Step.create({
            name: "compile",
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              { step: "nonexistent", condition: TriggerCondition.always() },
            ],
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const stepRefsResult = results.find((r) =>
    r.name.includes("Valid step dependency references")
  );
  assertEquals(stepRefsResult?.passed, false);
  assertEquals(stepRefsResult?.error?.includes("nonexistent"), true);
});

Deno.test("fails on cyclic job dependencies", async () => {
  const jobA = Job.create({
    name: "a",
    steps: [
      Step.create({ name: "s", task: StepTask.model("test-model", "run") }),
    ],
  });
  const jobB = Job.create({
    name: "b",
    steps: [
      Step.create({ name: "s", task: StepTask.model("test-model", "run") }),
    ],
  });

  (jobA as unknown as {
    _dependsOn: { job: string; condition: TriggerCondition }[];
  })._dependsOn = [
    { job: "b", condition: TriggerCondition.always() },
  ];
  (jobB as unknown as {
    _dependsOn: { job: string; condition: TriggerCondition }[];
  })._dependsOn = [
    { job: "a", condition: TriggerCondition.always() },
  ];

  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [jobA, jobB],
  });

  const results = await service.validate(workflow);
  const cycleResult = results.find((r) =>
    r.name === "No cyclic job dependencies"
  );
  assertEquals(cycleResult?.passed, false);
  assertEquals(cycleResult?.error?.includes("Cyclic"), true);
});

Deno.test("fails on cyclic step dependencies", async () => {
  const stepA = Step.create({
    name: "a",
    task: StepTask.model("test-model", "run"),
  });
  const stepB = Step.create({
    name: "b",
    task: StepTask.model("test-model", "run"),
  });

  (stepA as unknown as {
    _dependsOn: { step: string; condition: TriggerCondition }[];
  })._dependsOn = [
    { step: "b", condition: TriggerCondition.always() },
  ];
  (stepB as unknown as {
    _dependsOn: { step: string; condition: TriggerCondition }[];
  })._dependsOn = [
    { step: "a", condition: TriggerCondition.always() },
  ];

  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "build",
        steps: [stepA, stepB],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const cycleResult = results.find((r) =>
    r.name.includes("No cyclic step dependencies")
  );
  assertEquals(cycleResult?.passed, false);
  assertEquals(cycleResult?.error?.includes("Cyclic"), true);
});

Deno.test("passes all validations for complex valid workflow", async () => {
  const workflow = Workflow.create({
    name: "ci-pipeline",
    description: "Complete CI pipeline",
    jobs: [
      Job.create({
        name: "setup",
        steps: [
          Step.create({
            name: "checkout",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "install",
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              {
                step: "checkout",
                condition: TriggerCondition.succeeded(),
              },
            ],
          }),
        ],
      }),
      Job.create({
        name: "build",
        steps: [
          Step.create({
            name: "compile",
            task: StepTask.model("test-model", "run"),
          }),
        ],
        dependsOn: [
          { job: "setup", condition: TriggerCondition.succeeded() },
        ],
      }),
      Job.create({
        name: "test",
        steps: [
          Step.create({
            name: "unit",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "integration",
            task: StepTask.model("test-model", "run"),
            dependsOn: [
              { step: "unit", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
        dependsOn: [
          { job: "build", condition: TriggerCondition.succeeded() },
        ],
      }),
      Job.create({
        name: "deploy",
        steps: [
          Step.create({
            name: "push",
            task: StepTask.model("test-model", "run"),
          }),
        ],
        dependsOn: [
          { job: "test", condition: TriggerCondition.succeeded() },
        ],
      }),
    ],
    version: 1,
  });

  const results = await service.validate(workflow);
  const failed = results.filter((r) => !r.passed);
  assertEquals(
    failed.length,
    0,
    `Failed: ${failed.map((r) => `${r.name}: ${r.error}`).join("; ")}`,
  );
});

Deno.test("validate returns a promise", async () => {
  const workflow = createSimpleWorkflow();
  const results = await service.validate(workflow);
  assertEquals(Array.isArray(results), true);
  assertEquals(results.length > 0, true);
});

Deno.test("does not produce implicit dependency validation results", async () => {
  const workflow = Workflow.create({
    name: "multi-model-workflow",
    jobs: [
      Job.create({
        name: "infra",
        steps: [
          Step.create({
            name: "step-a",
            task: StepTask.model("model-a", "write"),
          }),
          Step.create({
            name: "step-b",
            task: StepTask.model("model-b", "write"),
            dependsOn: [
              { step: "step-a", condition: TriggerCondition.succeeded() },
            ],
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const implicitResults = results.filter((r) => r.name.includes("implicit"));
  assertEquals(implicitResults.length, 0);
});

Deno.test("passes validation for linear chain that old implicit system would reject", async () => {
  const workflow = Workflow.create({
    name: "stop-allthemons",
    jobs: [
      Job.create({
        name: "shutdown",
        steps: [
          Step.create({
            name: "auth",
            task: StepTask.model("proxmox-auth", "run"),
          }),
          Step.create({
            name: "lookup",
            task: StepTask.model("fleet", "read"),
            dependsOn: [
              { step: "auth", condition: TriggerCondition.succeeded() },
            ],
          }),
          Step.create({
            name: "warn-players",
            task: StepTask.model("allthemonsMinecraft", "warn"),
            dependsOn: [
              { step: "lookup", condition: TriggerCondition.succeeded() },
            ],
          }),
          Step.create({
            name: "stop-minecraft",
            task: StepTask.model("allthemonsMinecraft", "stop"),
            dependsOn: [
              {
                step: "warn-players",
                condition: TriggerCondition.succeeded(),
              },
            ],
          }),
          Step.create({
            name: "stop-vm",
            task: StepTask.model("fleet", "stop"),
            dependsOn: [
              {
                step: "stop-minecraft",
                condition: TriggerCondition.succeeded(),
              },
            ],
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const failed = results.filter((r) => !r.passed);
  assertEquals(
    failed.length,
    0,
    `Should pass but failed: ${
      failed.map((r) => `${r.name}: ${r.error}`).join("; ")
    }`,
  );
});

Deno.test("validation results have equals method", async () => {
  const workflow = createSimpleWorkflow();
  const results = await service.validate(workflow);

  const result1 = results[0];
  const result2 = results[0];
  assertEquals(result1.equals(result2), true);
});

Deno.test("validateStepInputs: fails when required model method arg is missing", async () => {
  const resolver = mockResolver({
    "my-model.deploy": {
      status: "resolved",
      requiredArgs: ["environment", "version"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy", {
              environment: "prod",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("version"), true);
});

Deno.test("validateStepInputs: passes when all required args present", async () => {
  const resolver = mockResolver({
    "my-model.deploy": {
      status: "resolved",
      requiredArgs: ["environment", "version"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy", {
              environment: "prod",
              version: "1.0",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: passes with CEL expression value for required arg", async () => {
  const resolver = mockResolver({
    "my-model.deploy": {
      status: "resolved",
      requiredArgs: ["environment"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy", {
              environment:
                '${{ data.latest("config", "env").attributes.name }}',
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: fails when no inputs but method has required args", async () => {
  const resolver = mockResolver({
    "my-model.deploy": {
      status: "resolved",
      requiredArgs: ["environment"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("environment"), true);
});

Deno.test("validateStepInputs: skipped when no resolver provided", async () => {
  const svc = new DefaultWorkflowValidationService();

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResults = results.filter((r) => r.name.includes("Step inputs"));
  assertEquals(inputResults.length, 0);
});

Deno.test("validateStepInputs: model not found produces warning", async () => {
  const resolver = mockResolver({});
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("missing-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  // a missing model instance is a warning since it may be created at run time,
  // unlike an unresolvable model type, which fails
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, true);
  assertEquals(inputResult?.name.includes("skipped"), false);
  assertEquals(inputResult?.name.includes("behavior not found"), true);
  assertEquals(inputResult?.error?.includes("not found"), true);
});

Deno.test("WorkflowValidationResult.warning: creates result with passed=true and warning=true", () => {
  const result = WorkflowValidationResult.warning("check", "something");
  assertEquals(result.passed, true);
  assertEquals(result.warning, true);
  assertEquals(result.error, "something");
});

Deno.test("WorkflowValidationResult.pass: has warning=false", () => {
  const result = WorkflowValidationResult.pass("check");
  assertEquals(result.passed, true);
  assertEquals(result.warning, false);
  assertEquals(result.error, undefined);
});

Deno.test("WorkflowValidationResult.fail: has warning=false", () => {
  const result = WorkflowValidationResult.fail("check", "error");
  assertEquals(result.passed, false);
  assertEquals(result.warning, false);
  assertEquals(result.error, "error");
});

Deno.test("WorkflowValidationResult.equals: distinguishes warning from pass", () => {
  const warn = WorkflowValidationResult.warning("check", "msg");
  const pass = WorkflowValidationResult.pass("check");
  assertEquals(warn.equals(pass), false);
});

Deno.test("validateStepInputs: method not found on a behavior type fails in behavior words", async () => {
  const resolver = mockResolver({
    "my-model.nonexistent": {
      status: "method_not_found",
      modelType: "test/model",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "nonexistent"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.error,
    "Method 'nonexistent' not found on behavior type 'test/model'",
  );
});

Deno.test("validateStepInputs: method with no required args and no inputs passes", async () => {
  const resolver = mockResolver({
    "my-model.run": { status: "resolved", requiredArgs: [] },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: passes when definition provides all required args", async () => {
  const resolver = mockResolver({
    "shell.execute": {
      status: "resolved",
      requiredArgs: ["run"],
      definitionProvidedArgs: ["run"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("shell", "execute"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: passes when definition and step inputs together cover required args", async () => {
  const resolver = mockResolver({
    "deploy.run": {
      status: "resolved",
      requiredArgs: ["environment", "version"],
      definitionProvidedArgs: ["environment"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("deploy", "run", { version: "1.0" }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: fails only on truly missing args when definition supplies some", async () => {
  const resolver = mockResolver({
    "deploy.run": {
      status: "resolved",
      requiredArgs: ["environment", "version", "region"],
      definitionProvidedArgs: ["environment"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("deploy", "run", { version: "1.0" }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error, "Missing required inputs: region");
});

Deno.test("validateStepInputs: fails a step whose definition holds a literal sensitive global (swamp-club#3555)", async () => {
  const resolver = mockResolver({
    "deploy.run": {
      status: "resolved",
      requiredArgs: ["region"],
      literalSensitiveGlobals: ["apiKey"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);
  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("deploy", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const globalResult = results.find((r) =>
    r.name === "Global arguments for 'step1' in job 'job1' (deploy)"
  );
  assertEquals(globalResult?.passed, false);
  assertStringIncludes(globalResult?.error ?? "", "'apiKey'");
  assertStringIncludes(globalResult?.error ?? "", "vault.get");
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error, "Missing required inputs: region");
});

Deno.test("validateStepInputs: definition and step inputs overlap on the same key (no double-count, still passes)", async () => {
  const resolver = mockResolver({
    "shell.execute": {
      status: "resolved",
      requiredArgs: ["run"],
      definitionProvidedArgs: ["run"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("shell", "execute", {
              run: "echo override",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: missing definitionProvidedArgs field preserves legacy behavior", async () => {
  // mocks may omit definitionProvidedArgs; the validator treats the field as
  // empty so existing behavior is unchanged
  const resolver = mockResolver({
    "my-model.deploy": {
      status: "resolved",
      requiredArgs: ["environment"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "deploy"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("environment"), true);
});

Deno.test("validateStepInputs: skips dynamic CEL model reference", async () => {
  const resolver = mockResolver({});
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("${{ inputs.model_name }}", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, false);
  assertStringIncludes(
    inputResult?.name ?? "",
    "(target resolved at run time, not checked)",
  );
});

function workflowWithInputTarget(
  target: string,
  methodName: string,
  properties: Record<string, Record<string, unknown>>,
  inputs?: Record<string, unknown>,
): Workflow {
  return Workflow.create({
    name: "test",
    inputs: { type: "object", properties },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model(target, methodName, inputs),
          }),
        ],
      }),
    ],
  });
}

const PROBE_INPUT = { instance: { type: "string", default: "probe" } };

Deno.test("validateStepInputs: an input target with a default fails on a method the default's type lacks", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.execuet": { status: "method_not_found", modelType: "command/shell" },
  }));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "execuet", PROBE_INPUT),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.name,
    "Step inputs for 'step1' in job 'job1' (${{ inputs.instance }}.execuet)",
  );
  assertEquals(
    inputResult?.error,
    "With input 'instance' at its default 'probe': " +
      "Method 'execuet' not found on behavior type 'command/shell'",
  );
});

Deno.test("validateStepInputs: an input target in bracket form is checked at its default", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.execuet": { status: "method_not_found", modelType: "command/shell" },
  }));

  const results = await svc.validate(
    workflowWithInputTarget(
      '${{ inputs["instance"] }}',
      "execuet",
      PROBE_INPUT,
    ),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertStringIncludes(inputResult?.error ?? "", "Method 'execuet' not found");
});

Deno.test("validateStepInputs: an input target with a default passes when the method exists", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.execute": { status: "resolved", requiredArgs: [] },
  }));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "execute", PROBE_INPUT),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, false);
  assertEquals(
    inputResult?.name,
    "Step inputs for 'step1' in job 'job1' (${{ inputs.instance }}.execute)",
  );
});

Deno.test("validateStepInputs: an input target whose default names no behavior warns", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({}));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "execute", PROBE_INPUT),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, true);
  assertStringIncludes(inputResult?.name ?? "", "(behavior not found)");
  assertStringIncludes(
    inputResult?.error ?? "",
    "With input 'instance' at its default 'probe': ",
  );
});

Deno.test("validateStepInputs: an input target with a default fails on a missing required argument", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.deploy": { status: "resolved", requiredArgs: ["environment"] },
  }));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "deploy", PROBE_INPUT),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.error,
    "With input 'instance' at its default 'probe': " +
      "Missing required inputs: environment",
  );
});

Deno.test("validateStepInputs: an input target names its default on the default definition's own problems", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.execute": {
      status: "resolved",
      requiredArgs: [],
      literalSensitiveGlobals: ["apiKey"],
      reservedTagRefusal: "reserved tag refused",
    },
  }));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "execute", PROBE_INPUT),
  );
  const globals = results.find((r) => r.name.startsWith("Global arguments"));
  const tags = results.find((r) => r.name.startsWith("Tags for"));
  assertEquals(globals?.passed, false);
  assertStringIncludes(
    globals?.error ?? "",
    "With input 'instance' at its default 'probe': ",
  );
  assertEquals(
    tags?.error,
    "With input 'instance' at its default 'probe': reserved tag refused",
  );
});

Deno.test("validateStepInputs: an input target with a default and a CEL methodName passes", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolver({
    "probe.${{ inputs.method }}": {
      status: "method_not_found",
      modelType: "command/shell",
    },
  }));

  const results = await svc.validate(
    workflowWithInputTarget("${{ inputs.instance }}", "${{ inputs.method }}", {
      ...PROBE_INPUT,
      method: { type: "string" },
    }),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, false);
});

Deno.test("validateStepInputs: a dynamic target that cannot be resolved statically passes as not checked", async () => {
  // Every resolution names a misspelled method, so any target the validator
  // resolved would fail rather than pass.
  const resolver: ModelMethodResolver = {
    resolve: () =>
      Promise.resolve({
        status: "method_not_found",
        modelType: "command/shell",
      }),
  };
  const svc = new DefaultWorkflowValidationService(resolver);
  const cases: Array<[string, Record<string, Record<string, unknown>>]> = [
    ["${{ inputs.instance }}", { instance: { type: "string" } }],
    ["${{ inputs.instance }}", { instance: { type: "number", default: 3 } }],
    ["${{ inputs.instance }}", { instance: { type: "string", default: "" } }],
    [
      "${{ inputs.instance }}",
      { instance: { type: "string", default: "${{ inputs.other }}" } },
    ],
    ["${{ inputs.instance }}", { other: { type: "string", default: "probe" } }],
    ['${{ "probe-" + inputs.instance }}', PROBE_INPUT],
    ["${{ self.item }}", PROBE_INPUT],
  ];

  for (const [target, properties] of cases) {
    const results = await svc.validate(
      workflowWithInputTarget(target, "execuet", properties),
    );
    const inputResult = results.find((r) => r.name.includes("Step inputs"));
    assertEquals(inputResult?.passed, true, target);
    assertEquals(inputResult?.warning, false, target);
    assertEquals(
      inputResult?.name,
      `Step inputs for 'step1' in job 'job1' (${target}.execuet)` +
        " (target resolved at run time, not checked)",
    );
  }
});

Deno.test("validateStepInputs: fails when required workflow input is missing", async () => {
  const nestedWorkflow = Workflow.create({
    name: "deploy-pipeline",
    inputs: {
      type: "object",
      properties: {
        environment: { type: "string" },
        version: { type: "string" },
      },
      required: ["environment", "version"],
    },
    jobs: [
      Job.create({
        name: "deploy",
        steps: [
          Step.create({
            name: "run",
            task: StepTask.model("test", "run"),
          }),
        ],
      }),
    ],
  });

  const repo = mockWorkflowRepo({ "deploy-pipeline": nestedWorkflow });
  const svc = new DefaultWorkflowValidationService(undefined, repo);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.workflow("deploy-pipeline", {
              environment: "prod",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("version"), true);
});

Deno.test("validateStepInputs: passes when all required workflow inputs present", async () => {
  const nestedWorkflow = Workflow.create({
    name: "deploy-pipeline",
    inputs: {
      type: "object",
      properties: {
        environment: { type: "string" },
      },
      required: ["environment"],
    },
    jobs: [
      Job.create({
        name: "deploy",
        steps: [
          Step.create({
            name: "run",
            task: StepTask.model("test", "run"),
          }),
        ],
      }),
    ],
  });

  const repo = mockWorkflowRepo({ "deploy-pipeline": nestedWorkflow });
  const svc = new DefaultWorkflowValidationService(undefined, repo);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.workflow("deploy-pipeline", {
              environment: "prod",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: nested workflow not found produces passing skip", async () => {
  const repo = mockWorkflowRepo({});
  const svc = new DefaultWorkflowValidationService(undefined, repo);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.workflow("nonexistent-workflow"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.name.includes("skipped"), true);
});

Deno.test("validateStepInputs: nested workflow with no required inputs passes", async () => {
  const nestedWorkflow = Workflow.create({
    name: "simple-nested",
    jobs: [
      Job.create({
        name: "deploy",
        steps: [
          Step.create({
            name: "run",
            task: StepTask.model("test", "run"),
          }),
        ],
      }),
    ],
  });

  const repo = mockWorkflowRepo({ "simple-nested": nestedWorkflow });
  const svc = new DefaultWorkflowValidationService(undefined, repo);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.workflow("simple-nested"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

async function nestedInputResult(
  childInputs: Record<string, unknown> | undefined,
  inputs: Record<string, unknown> | string | undefined,
) {
  const child = Workflow.create({
    name: "child",
    inputs: childInputs,
    jobs: [
      Job.create({
        name: "deploy",
        steps: [
          Step.create({ name: "run", task: StepTask.model("test", "run") }),
        ],
      }),
    ],
  });
  const svc = new DefaultWorkflowValidationService(
    undefined,
    mockWorkflowRepo({ child }),
  );
  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.fromData({
              type: "workflow",
              workflowIdOrName: "child",
              inputs,
            }),
          }),
        ],
      }),
    ],
  });
  const results = await svc.validate(workflow);
  return results.find((r) => r.name.includes("Step inputs"));
}

const INPUTS_NOT_CHECKED = "(inputs resolved at run time, not checked)";

Deno.test("validateStepInputs: a nested workflow's inputs given as one expression are not checked", async () => {
  const properties = { decision: { type: "string" } };
  for (
    const childInputs of [
      { properties, required: ["decision"] },
      { properties, additionalProperties: false },
    ]
  ) {
    const result = await nestedInputResult(childInputs, "${{ inputs.answer }}");
    assertEquals(result?.passed, true, result?.error);
    assertEquals(result?.warning, false);
    assertStringIncludes(result?.name ?? "", INPUTS_NOT_CHECKED);
  }
});

Deno.test("validateStepInputs: expression inputs to a nested workflow that declares none pass without the note", async () => {
  const result = await nestedInputResult(undefined, "${{ inputs.answer }}");
  assertEquals(result?.passed, true);
  assertEquals(result?.name.includes(INPUTS_NOT_CHECKED), false);
});

Deno.test("validateStepInputs: omitted inputs and a literal map holding expressions still fail on a nested workflow's missing input", async () => {
  const childInputs = {
    properties: { decision: { type: "string" }, subject: { type: "string" } },
    required: ["decision", "subject"],
  };
  const omitted = await nestedInputResult(childInputs, undefined);
  assertEquals(omitted?.passed, false);
  assertEquals(
    omitted?.error,
    "Missing required workflow inputs: decision, subject",
  );
  const literal = await nestedInputResult(childInputs, {
    decision: "${{ inputs.answer.decision }}",
  });
  assertEquals(literal?.passed, false);
  assertEquals(literal?.error, "Missing required workflow inputs: subject");
});

async function behaviorExpressionInputResults(resolution: MethodResolution) {
  const svc = new DefaultWorkflowValidationService(
    mockResolver({ "my-model.deploy": resolution }),
  );
  return await svc.validate(Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.fromData({
              type: "model_method",
              modelIdOrName: "my-model",
              methodName: "deploy",
              inputs: "${{ inputs.answer }}",
            }),
          }),
        ],
      }),
    ],
  }));
}

Deno.test("validateStepInputs: a behavior step's inputs given as one expression are not checked, and the definition's own problem is still reported", async () => {
  const results = await behaviorExpressionInputResults({
    status: "resolved",
    requiredArgs: ["environment"],
    literalSensitiveGlobals: ["token"],
  });
  const inputs = results.find((r) => r.name.startsWith("Step inputs"));
  assertEquals(inputs?.passed, true, inputs?.error);
  assertStringIncludes(inputs?.name ?? "", INPUTS_NOT_CHECKED);
  const globals = results.find((r) => r.name.startsWith("Global arguments"));
  assertEquals(globals?.passed, false);
});

Deno.test("validateStepInputs: a behavior step with expression inputs still fails on an unknown method", async () => {
  const results = await behaviorExpressionInputResults({
    status: "method_not_found",
    modelType: "my-type",
  });
  const inputs = results.find((r) => r.name.startsWith("Step inputs"));
  assertEquals(inputs?.passed, false);
  assertStringIncludes(inputs?.error ?? "", "Method 'deploy' not found");
});

const objectArgsChild = {
  properties: {
    operation: { type: "string" },
    args: { type: "object", default: {} },
  },
};

Deno.test("validateStepInputs: fails on a :json key whose base name the nested workflow declares, with the hint", async () => {
  const result = await nestedInputResult(objectArgsChild, {
    operation: "x",
    "args:json": "{}",
  });
  assertEquals(result?.passed, false);
  assertStringIncludes(result?.error ?? "", "args:json is not an input");
  assertStringIncludes(result?.error ?? "", "give args its value directly");
});

Deno.test("validateStepInputs: fails on a :json key for a nested workflow written without the properties wrapper", async () => {
  const result = await nestedInputResult({ args: { type: "object" } }, {
    "args:json": "{}",
  });
  assertEquals(result?.passed, false);
  assertStringIncludes(result?.error ?? "", "give args its value directly");
});

Deno.test("validateStepInputs: fails on an undeclared key for a strict nested workflow", async () => {
  const result = await nestedInputResult(
    { ...objectArgsChild, additionalProperties: false },
    { operation: "x", extra: "y" },
  );
  assertEquals(result?.passed, false);
  assertStringIncludes(
    result?.error ?? "",
    "extra is not a valid input property",
  );
});

Deno.test("validateStepInputs: warns on an undeclared key for a nested workflow that leaves additionalProperties unset", async () => {
  const result = await nestedInputResult(objectArgsChild, {
    operation: "x",
    extra: "y",
  });
  assertEquals(result?.passed, true);
  assertEquals(result?.warning, true);
  assertStringIncludes(
    result?.error ?? "",
    'Passes input(s) workflow "child" does not declare: extra (the child still receives them)',
  );
});

Deno.test("validateStepInputs: no warning for undeclared keys to a nested workflow that allows them or declares no inputs", async () => {
  for (
    const childInputs of [
      { ...objectArgsChild, additionalProperties: true },
      { ...objectArgsChild, additionalProperties: { type: "string" } },
      undefined,
    ]
  ) {
    const result = await nestedInputResult(childInputs, { extra: "y" });
    assertEquals(result?.passed, true);
    assertEquals(result?.warning, false);
  }
});

Deno.test("validateStepInputs: a :json key for a required input is explained beside the missing input", async () => {
  const result = await nestedInputResult(
    { ...objectArgsChild, required: ["args"] },
    { operation: "x", "args:json": "{}" },
  );
  assertEquals(result?.passed, false);
  assertStringIncludes(
    result?.error ?? "",
    "Missing required workflow inputs: args",
  );
  assertStringIncludes(result?.error ?? "", "give args its value directly");
});

Deno.test("validateStepInputs: warns on every key to a nested workflow with an empty input schema", async () => {
  const result = await nestedInputResult({}, { a: 1, b: 2 });
  assertEquals(result?.passed, true);
  assertEquals(result?.warning, true);
  assertStringIncludes(result?.error ?? "", "does not declare: a, b");
});

Deno.test("validateStepInputs: declared keys to a nested workflow without required inputs pass", async () => {
  const result = await nestedInputResult(objectArgsChild, {
    operation: "x",
    args: { unit: "u" },
  });
  assertEquals(result?.passed, true);
  assertEquals(result?.warning, false);
});

Deno.test("validateStepInputs: direct-execution step with resolved type and valid inputs passes", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.deploy": {
      status: "resolved",
      requiredArgs: ["region"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "deploy",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.name.includes("skipped"), false);
});

Deno.test("validateStepInputs: direct-execution step with missing required args fails", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.deploy": {
      status: "resolved",
      requiredArgs: ["region", "version"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "deploy",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("version"), true);
});

Deno.test("validateStepInputs: direct-execution step with unresolvable type fails validation", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/nonexistent/type.deploy": {
      status: "type_unresolvable",
      modelType: "@swamp/nonexistent/type",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/nonexistent/type",
              "my-instance",
              "deploy",
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  // an unresolvable type must not silently pass: it hides real contract bugs
  // such as non-existent methods or wrong arg keys
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("could not be resolved"), true);
  assertEquals(inputResult?.error?.includes("@swamp/nonexistent/type"), true);
});

Deno.test("validateStepInputs: name-referenced step with unresolvable type fails validation", async () => {
  const resolver = mockResolver({
    "http-poll.pollUrl": {
      status: "type_unresolvable",
      modelType: "@hivemq/http-poll",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("http-poll", "pollUrl"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("could not be resolved"), true);
});

Deno.test("validateStepInputs: direct-execution step with CEL in modelType skips validation", async () => {
  const resolver = mockResolverWithType({});
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "${{ inputs.model_type }}",
              "my-instance",
              "deploy",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertStringIncludes(
    inputResult?.name ?? "",
    "(target resolved at run time, not checked)",
  );
});

Deno.test("validateStepInputs: direct-execution step with CEL modelName and unresolvable modelType fails", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/nonexistent/type.deploy": {
      status: "type_unresolvable",
      modelType: "@swamp/nonexistent/type",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/nonexistent/type",
              '${{ "sync-" + inputs.host }}',
              "deploy",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("could not be resolved"), true);
  assertEquals(inputResult?.error?.includes("@swamp/nonexistent/type"), true);
});

Deno.test("validateStepInputs: direct-execution step with CEL modelName and valid modelType passes", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.deploy": {
      status: "resolved",
      requiredArgs: ["region"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              '${{ "sync-" + inputs.host }}',
              "deploy",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: direct-execution step with CEL modelName and method not found fails", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.nonexistent": {
      status: "method_not_found",
      modelType: "@swamp/test/model",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              '${{ "sync-" + inputs.host }}',
              "nonexistent",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.error?.includes("Method 'nonexistent' not found"),
    true,
  );
});

Deno.test("validateStepInputs: CEL methodName on a literal model passes", async () => {
  const resolver = mockResolver({
    "my-model.${{ inputs.method }}": {
      status: "method_not_found",
      modelType: "command/shell",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "${{ inputs.method }}"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
  assertEquals(inputResult?.warning, false);
});

Deno.test("validateStepInputs: direct-execution step with CEL methodName passes", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.${{ inputs.method }}": {
      status: "method_not_found",
      modelType: "@swamp/test/model",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "${{ inputs.method }}",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: CEL methodName on a missing model still warns", async () => {
  const resolver = mockResolver({});
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("missing-model", "${{ inputs.method }}"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.warning, true);
  assertEquals(inputResult?.name.includes("behavior not found"), true);
});

Deno.test("validateStepInputs: CEL methodName with an unresolvable modelType fails", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/missing/model.${{ inputs.method }}": {
      status: "type_unresolvable",
      modelType: "@swamp/missing/model",
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/missing/model",
              "my-instance",
              "${{ inputs.method }}",
              {},
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.error?.includes("could not be resolved"),
    true,
  );
});

Deno.test("validateStepInputs: direct-execution step with globalArgs satisfying required arg passes", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.create": {
      status: "resolved",
      requiredArgs: ["name", "region"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "create",
              { region: "us-east-1" },
              { name: "my-resource" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

function directStepWorkflow(
  modelName: string,
  inputs: Record<string, unknown>,
  workflowInputs?: Workflow["inputs"],
): Workflow {
  return Workflow.create({
    name: "test",
    inputs: workflowInputs,
    jobs: [Job.create({
      name: "job1",
      steps: [Step.create({
        name: "step1",
        task: StepTask.directExecution(
          "@swamp/test/model",
          modelName,
          "create",
          inputs,
        ),
      })],
    })],
  });
}

Deno.test("validateStepInputs: a direct-execution step counts what its adopted instance supplies", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolverWithType({
    "type:@swamp/test/model.create": {
      status: "resolved",
      requiredArgs: ["name", "clientId"],
      instanceProvidedArgs: ["clientId"],
    },
  }));
  const results = await svc.validate(
    directStepWorkflow("my-instance", { name: "n" }),
  );
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true, inputResult?.error);
});

Deno.test("validateStepInputs: a direct-execution step naming an instance of another type fails", async () => {
  const svc = new DefaultWorkflowValidationService(mockResolverWithType({
    "type:@swamp/test/model.create": {
      status: "type_mismatch",
      modelType: "@swamp/test/model",
      message: "Definition 'my-instance' exists with type 'x/y'",
    },
  }));
  const results = await svc.validate(directStepWorkflow("my-instance", {}));
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(
    inputResult?.error,
    "Definition 'my-instance' exists with type 'x/y'. " +
      "Delete the existing definition or use a different name",
  );
});

Deno.test("validateStepInputs: a direct-execution step named by an input resolves at its default, else by the expression", async () => {
  const asked: string[] = [];
  const svc = new DefaultWorkflowValidationService({
    resolve(modelIdOrName, _methodName, _modelType, step) {
      asked.push(`${modelIdOrName}:${JSON.stringify(step?.inputs)}`);
      return Promise.resolve({
        status: "resolved" as const,
        requiredArgs: [],
      });
    },
  });
  await svc.validate(directStepWorkflow(
    "${{ inputs.target }}",
    { name: "n" },
    { properties: { target: { type: "string", default: "yt" } } },
  ));
  await svc.validate(directStepWorkflow(
    "${{ inputs.target }}",
    { name: "n" },
    { properties: { target: { type: "string" } } },
  ));
  assertEquals(asked, [
    'yt:{"name":"n"}',
    '${{ inputs.target }}:{"name":"n"}',
  ]);
});

Deno.test("validateStepInputs: direct-execution step with CEL expression in globalArgs passes", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.create": {
      status: "resolved",
      requiredArgs: ["name"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "create",
              undefined,
              { name: '${{ "Swamp Tests " + inputs.suffix }}' },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, true);
});

Deno.test("validateStepInputs: direct-execution step missing required globalArg still fails", async () => {
  const resolver = mockResolverWithType({
    "type:@swamp/test/model.create": {
      status: "resolved",
      requiredArgs: ["name", "region"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.directExecution(
              "@swamp/test/model",
              "my-instance",
              "create",
              { region: "us-east-1" },
            ),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const inputResult = results.find((r) => r.name.includes("Step inputs"));
  assertEquals(inputResult?.passed, false);
  assertEquals(inputResult?.error?.includes("name"), true);
});

Deno.test("validateGlobalArgInputRefs: fails when step does not supply referenced input", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: "echo ${{ inputs.recordHost }} ${{ inputs.dnsZone }}",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute", {
              recordHost: "example.com",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, false);
  assertEquals(result?.error?.includes("dnsZone"), true);
});

Deno.test("validateGlobalArgInputRefs: passes when step supplies all referenced inputs", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: "echo ${{ inputs.recordHost }} ${{ inputs.dnsZone }}",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute", {
              recordHost: "example.com",
              dnsZone: "example.zone",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, true);
});

Deno.test("validateGlobalArgInputRefs: passes when no expressions in globalArguments", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: "echo hello",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, true);
});

Deno.test("validateGlobalArgInputRefs: fails when step has no inputs but globalArguments reference them", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: "${{ inputs.host }}",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, false);
  assertEquals(result?.error?.includes("host"), true);
});

Deno.test("validateGlobalArgInputRefs: skips when model reference contains CEL expression", async () => {
  const resolver = mockResolver({});
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("${{ inputs.model_name }}", "execute"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result, undefined);
});

Deno.test("validateGlobalArgInputRefs: skips when resolution has no definitionProvidedArgValues", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: ["run"],
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute"),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result, undefined);
});

Deno.test("validateGlobalArgInputRefs: handles bracket notation input references", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: '${{ inputs["record-host"] }}',
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "execute", {
              "record-host": "example.com",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, true);
});

Deno.test("validateGlobalArgInputRefs: passes when step supplies model input via expression", async () => {
  const resolver = mockResolver({
    "ssh-host.exec": {
      status: "resolved",
      requiredArgs: ["command"],
      definitionProvidedArgs: ["host", "user"],
      definitionProvidedArgValues: {
        host: "${{ inputs.ip }}",
        user: "root",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    inputs: {
      properties: {
        nodeName: { type: "string" },
      },
    },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("ssh-host", "exec", {
              ip: '${{ data.latest("node", inputs.nodeName).attributes.ipv4 }}',
              command: "docker image prune -f",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result?.passed, true);
});

Deno.test("validateGlobalArgInputRefs: skips when step inputs is a dynamic expression", async () => {
  const resolver = mockResolver({
    "my-model.execute": {
      status: "resolved",
      requiredArgs: [],
      definitionProvidedArgs: ["run"],
      definitionProvidedArgValues: {
        run: "${{ inputs.host }}",
      },
    },
  });
  const svc = new DefaultWorkflowValidationService(resolver);

  const workflow = Workflow.create({
    name: "test",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.fromData({
              type: "model_method",
              modelIdOrName: "my-model",
              methodName: "execute",
              inputs: "${{ steps.previous.output }}",
            }),
          }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);
  const result = results.find((r) =>
    r.name.includes("GlobalArgument input references")
  );
  assertEquals(result, undefined);
});

Deno.test("validate: warns when queueTimeout is set without placement", async () => {
  const workflow = Workflow.create({
    name: "queue-timeout-no-placement",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "misconfig",
            task: StepTask.model("test-model", "run"),
            queueTimeout: 30,
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: no warning when queueTimeout is set with placement", async () => {
  const workflow = Workflow.create({
    name: "queue-timeout-with-placement",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "correct",
            task: StepTask.model("test-model", "run"),
            queueTimeout: 30,
            target: "worker-1",
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: no warning when queueTimeout is on step but placement is inherited from job", async () => {
  const workflow = Workflow.create({
    name: "queue-timeout-inherited",
    jobs: [
      Job.create({
        name: "main",
        labels: { pool: "gke" },
        steps: [
          Step.create({
            name: "inherits",
            task: StepTask.model("test-model", "run"),
            queueTimeout: 30,
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: no warning when queueTimeout is inherited from workflow with placement", async () => {
  const workflow = Workflow.create({
    name: "queue-timeout-workflow",
    labels: { pool: "gke" },
    queueTimeout: 30,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "inherits",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: warns when job clears inherited placement but queueTimeout is still inherited", async () => {
  const workflow = Workflow.create({
    name: "orphaned-queue-timeout",
    labels: { pool: "gke" },
    queueTimeout: 30,
    jobs: [
      Job.create({
        name: "main",
        labels: {},
        steps: [
          Step.create({
            name: "orphaned",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: fails when assert expr is wrapped in interpolation syntax", async () => {
  const workflow = Workflow.create({
    name: "test-assert-wrapped",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "verify",
            task: StepTask.assert("${{ true }}", "should pass", "high"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const assertResult = results.find((r) => r.name.includes("Assert expr"));
  assertEquals(assertResult?.passed, false);
  assertEquals(
    assertResult?.error?.includes("raw CEL expression"),
    true,
  );
});

Deno.test("validate: passes when assert expr is raw CEL", async () => {
  const workflow = Workflow.create({
    name: "test-assert-raw",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "verify",
            task: StepTask.assert("1 == 1", "should pass", "high"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const assertResult = results.find((r) => r.name.includes("Assert expr"));
  assertEquals(assertResult, undefined);
});

Deno.test("validate: fails when assert expr uses multiline interpolation", async () => {
  const workflow = Workflow.create({
    name: "test-assert-multiline",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "verify",
            task: StepTask.assert(
              '${{ data.latest("m", "s").attributes.x == 1 }}',
              "check data",
              "high",
            ),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const assertResult = results.find((r) => r.name.includes("Assert expr"));
  assertEquals(assertResult?.passed, false);
});

Deno.test("validate: warns when workflow affinity is set without placement", async () => {
  const workflow = Workflow.create({
    name: "affinity-no-placement",
    affinity: true,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "local-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("affinity without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: no warning when workflow affinity is set with placement", async () => {
  const workflow = Workflow.create({
    name: "affinity-with-placement",
    affinity: true,
    labels: { pool: "gpu" },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "remote-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("affinity without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: warns when workflow affinity pins only jobs without placement", async () => {
  const workflow = Workflow.create({
    name: "affinity-only-opted-out-placement",
    affinity: true,
    jobs: [
      Job.create({
        name: "local",
        steps: [
          Step.create({
            name: "local-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
      Job.create({
        name: "remote",
        affinity: false,
        labels: { pool: "gpu" },
        steps: [
          Step.create({
            name: "remote-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name === "affinity without placement at workflow level"
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: no workflow affinity warning when a pinned job has placement beside an opted-out job", async () => {
  const workflow = Workflow.create({
    name: "affinity-mixed-opt-out",
    affinity: true,
    labels: { pool: "gpu" },
    jobs: [
      Job.create({
        name: "pinned",
        steps: [
          Step.create({
            name: "remote-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
      Job.create({
        name: "independent",
        affinity: false,
        steps: [
          Step.create({
            name: "other-remote-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("affinity without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: warns when job affinity is set without placement", async () => {
  const workflow = Workflow.create({
    name: "job-affinity-no-placement",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        steps: [
          Step.create({
            name: "local-step",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("affinity without placement in job")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

function placedStep(
  name: string,
  placement: {
    target?: string;
    labels?: Record<string, string>;
    platform?: string;
  } = {},
): Step {
  return Step.create({
    name,
    task: StepTask.model("test-model", "run"),
    ...placement,
  });
}

function mixedPlacementWarnings(
  results: Awaited<ReturnType<typeof service.validate>>,
) {
  return results.filter((r) =>
    r.name.includes("affinity with mixed placement")
  );
}

Deno.test("validate: warns when steps in a job affinity group declare different placement (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "job-affinity-mixed",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        steps: [
          placedStep("bad", { labels: { pool: "worker", slot: "a" } }),
          placedStep("good", { labels: { pool: "worker" } }),
        ],
      }),
    ],
  });

  const warnings = mixedPlacementWarnings(await service.validate(workflow));
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].name, "affinity with mixed placement in job 'main'");
  assertEquals(warnings[0].warning, true);
  assertStringIncludes(
    warnings[0].error!,
    "'bad' (labels pool=worker,slot=a)",
  );
  assertStringIncludes(warnings[0].error!, "'good' (labels pool=worker)");
});

Deno.test("validate: warns once across jobs when workflow affinity groups steps with different placement (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "workflow-affinity-mixed",
    affinity: true,
    labels: { pool: "worker" },
    jobs: [
      Job.create({
        name: "build",
        affinity: true,
        steps: [placedStep("compile")],
      }),
      Job.create({
        name: "deploy",
        affinity: true,
        steps: [placedStep("push", { platform: "windows" })],
      }),
    ],
  });

  const warnings = mixedPlacementWarnings(await service.validate(workflow));
  assertEquals(warnings.length, 1);
  assertEquals(
    warnings[0].name,
    "affinity with mixed placement at workflow level",
  );
  assertStringIncludes(warnings[0].error!, "'build/compile'");
  assertStringIncludes(
    warnings[0].error!,
    "'deploy/push' (labels pool=worker and platform 'windows')",
  );
});

Deno.test("validate: no mixed placement warning for a job that opts out of workflow affinity (swamp-club#4123)", async () => {
  const workflow = Workflow.create({
    name: "workflow-affinity-opt-out",
    affinity: true,
    labels: { pool: "worker" },
    jobs: [
      Job.create({
        name: "build",
        steps: [placedStep("compile")],
      }),
      Job.create({
        name: "deploy",
        affinity: false,
        steps: [placedStep("push", { platform: "windows" })],
      }),
    ],
  });

  assertEquals(
    mixedPlacementWarnings(await service.validate(workflow)).length,
    0,
  );
});

Deno.test("validate: no mixed placement warning when an affinity group agrees on placement (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "affinity-agrees",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        labels: { pool: "worker", slot: "a" },
        steps: [
          placedStep("inherits"),
          placedStep("reordered", { labels: { slot: "a", pool: "worker" } }),
          Step.create({
            name: "local",
            task: StepTask.model("test-model", "run"),
            labels: {},
          }),
        ],
      }),
      Job.create({
        name: "no-affinity",
        steps: [placedStep("elsewhere", { platform: "windows" })],
      }),
    ],
  });

  assertEquals(
    mixedPlacementWarnings(await service.validate(workflow)).length,
    0,
  );
});

Deno.test("validate: no mixed placement warning when steps share a target and differ only in labels it stands in for (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "affinity-shared-target",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        labels: { pool: "build" },
        steps: [
          placedStep("a", { target: "special-host" }),
          placedStep("b", { target: "special-host", labels: { gpu: "true" } }),
        ],
      }),
    ],
  });

  assertEquals(
    mixedPlacementWarnings(await service.validate(workflow)).length,
    0,
  );
});

Deno.test("validate: warns on mixed placement whose labels would read the same as text (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "affinity-label-text",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        steps: [
          placedStep("joined", { labels: { a: "1,b=2" } }),
          placedStep("split", { labels: { a: "1", b: "2" } }),
        ],
      }),
    ],
  });

  assertEquals(
    mixedPlacementWarnings(await service.validate(workflow)).length,
    1,
  );
});

Deno.test("validate: no mixed placement warning when an affinity group's placement holds an expression (swamp-club#4122)", async () => {
  const workflow = Workflow.create({
    name: "affinity-expression",
    jobs: [
      Job.create({
        name: "main",
        affinity: true,
        steps: [
          placedStep("a", { labels: { pool: "${{ inputs.pool }}" } }),
          placedStep("b", { labels: { pool: "worker" } }),
        ],
      }),
    ],
  });

  assertEquals(
    mixedPlacementWarnings(await service.validate(workflow)).length,
    0,
  );
});

Deno.test("validate: accepts a guard that reads a boolean input", async () => {
  // the guard is decided at step time, so its text never takes the input's type
  const workflow = Workflow.create({
    name: "guard-bool",
    inputs: {
      type: "object",
      properties: {
        dryRun: { type: "boolean" },
      },
    },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
            guard: "${{ inputs.dryRun }}",
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const guardFailures = results.filter((r) =>
    !r.passed && /guard/i.test(`${r.name} ${r.error ?? ""}`)
  );
  assertEquals(guardFailures, []);
});

Deno.test("validate: warns when step writes is set without placement", async () => {
  const workflow = Workflow.create({
    name: "writes-no-placement",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
            writes: true,
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("writes without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: no warning when step writes is set with placement", async () => {
  const workflow = Workflow.create({
    name: "writes-with-placement",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
            writes: true,
            target: "deploy-worker",
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("writes without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("validate: warns when job writes is inherited without placement", async () => {
  const workflow = Workflow.create({
    name: "job-writes-no-placement",
    jobs: [
      Job.create({
        name: "main",
        writes: true,
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("writes without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: warns when workflow writes is inherited without placement", async () => {
  const workflow = Workflow.create({
    name: "wf-writes-no-placement",
    writes: true,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "deploy",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("writes without placement")
  );
  assertEquals(warning?.passed, true);
  assertEquals(warning?.warning, true);
});

Deno.test("validate: step writes false overrides job writes true — no warning", async () => {
  const workflow = Workflow.create({
    name: "writes-child-wins",
    jobs: [
      Job.create({
        name: "main",
        writes: true,
        steps: [
          Step.create({
            name: "read-only",
            task: StepTask.model("test-model", "run"),
            writes: false,
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("writes without placement")
  );
  assertEquals(warning, undefined);
});

Deno.test("fails a wait_for_signal schema that reads inputs when the step sets acceptEarly", async () => {
  const schema = {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["${{ inputs.verdict }}"] },
    },
  };
  const early = await service.validate(waitWorkflow(schema, 10));
  const result = early.find((r) => r.name.includes("Wait schema"));
  assertEquals(result?.passed, false);
  assertEquals(result?.name, "Wait schema in job 'release' step 'review'");
  assertEquals(result?.error?.includes("${{ inputs.verdict }}"), true);
  assertEquals(result?.error?.includes("acceptEarly"), true);

  // Without acceptEarly the schema is resolved when the wait captures it.
  const plain = await service.validate(waitWorkflow(schema));
  assertEquals(
    plain.find((r) => r.name.includes("Wait schema") && !r.passed),
    undefined,
  );
  const literal = await service.validate(
    waitWorkflow({ type: "object", required: ["verdict"] }, 10),
  );
  assertEquals(
    literal.find((r) => r.name.includes("Wait schema") && !r.passed),
    undefined,
  );
});

function waitWorkflow(
  schema: Record<string, unknown>,
  acceptEarly?: number,
): Workflow {
  return Workflow.create({
    name: "wait-workflow",
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: acceptEarly === undefined
              ? StepTask.waitForSignal(60, schema)
              : StepTask.waitForSignal(60, schema, "verdict", acceptEarly),
          }),
        ],
      }),
    ],
  });
}

Deno.test("fails a wait_for_signal schema that reads self, steps or data", async () => {
  for (
    const expr of [
      "${{ self.env }}",
      "${{ steps.build.outputs.tag }}",
      '${{ data.latest("m", "x").attributes.v }}',
      "${{ env.REGION }}",
      '${{ vault.get("v", "k") }}',
    ]
  ) {
    const results = await service.validate(waitWorkflow({
      type: "object",
      properties: { verdict: { type: "string", enum: [expr] } },
    }));
    const result = results.find((r) => r.name.includes("Wait schema"));
    assertEquals(result?.passed, false, expr);
    assertEquals(result?.name, "Wait schema in job 'release' step 'review'");
    assertEquals(result?.error?.includes(expr), true, expr);
    assertEquals(result?.error?.includes("inputs.* only"), true);
  }
});

Deno.test("passes a wait_for_signal schema that is literal or reads inputs only", async () => {
  for (
    const enumValue of [
      "ship",
      "${{ inputs.allowed }}",
      "self.env is fine",
      // Inputs whose fields share a name with another root.
      "${{ inputs.env.allowed }}",
      "${{ inputs.data.values[0] }}",
      "${{ inputs.cfg.steps[0] }}",
    ]
  ) {
    const results = await service.validate(waitWorkflow({
      type: "object",
      properties: { verdict: { type: "string", enum: [enumValue] } },
    }));
    assertEquals(
      results.filter((r) => r.name.includes("Wait schema")),
      [],
      enumValue,
    );
  }
});

function vaultsListWorkflow(
  vaults: string[] | undefined,
  inputs: Record<string, unknown>,
  dataOutputOverrides?: { specName: string; vaultName?: string }[],
): Workflow {
  return Workflow.create({
    name: "vaults-check",
    ...(vaults ? { vaults } : {}),
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("my-model", "create", inputs),
            ...(dataOutputOverrides ? { dataOutputOverrides } : {}),
          }),
        ],
      }),
    ],
  });
}

Deno.test("validate: reports a static vault.get outside the workflow's vaults list", async () => {
  const results = await service.validate(vaultsListWorkflow(["roomcontrol"], {
    a: "${{ vault.get('roomcontrol', 'k') }}",
    b: "${{ vault.get('erp', 'k') }}",
    c: "${{ vault.get(inputs.vault, 'k') }}",
  }));
  const failed = results.filter((r) => !r.passed);
  assertEquals(failed.length, 1);
  assertEquals(
    failed[0].name,
    "Vaults the workflow reads are in its vaults list",
  );
  assertEquals(failed[0].error?.includes("'erp'"), true);
  assertEquals(failed[0].error?.includes("'roomcontrol'"), false);
});

Deno.test("validate: reports a bare-token vault.get outside the workflow's vaults list (swamp-club#3360)", async () => {
  const results = await service.validate(vaultsListWorkflow(["roomcontrol"], {
    a: "${{ vault.get(roomcontrol, k) }}",
    b: "${{ vault.get(erp, k) }}",
    c: "${{ vault.get(inputs.vault, k) }}",
  }));
  const failed = results.filter((r) => !r.passed);
  assertEquals(failed.length, 1);
  assertEquals(
    failed[0].name,
    "Vaults the workflow reads are in its vaults list",
  );
  assertEquals(failed[0].error?.includes("'erp'"), true);
  assertEquals(failed[0].error?.includes("'roomcontrol'"), false);
});

Deno.test("validate: no vaults list reports nothing about vaults", async () => {
  const results = await service.validate(vaultsListWorkflow(undefined, {
    b: "${{ vault.get('erp', 'k') }}",
  }));
  assertEquals(results.some((r) => r.name.includes("vaults list")), false);
});

Deno.test("validate: reports a sensitive-output target vault outside the vaults list", async () => {
  const asked: unknown[] = [];
  const svc = new DefaultWorkflowValidationService(undefined, undefined, {
    targetVaults: (step) => {
      asked.push(step);
      return Promise.resolve(["outputs", "erp"]);
    },
  });
  const results = await svc.validate(
    vaultsListWorkflow(["outputs"], {}, [{ specName: "cred" }]),
  );
  const failed = results.filter((r) => !r.passed);
  assertEquals(failed.length, 1);
  assertEquals(
    failed[0].name,
    "Sensitive outputs of step 'step1' in job 'job1' land in its vaults list",
  );
  assertEquals(failed[0].error?.includes("'erp'"), true);
  assertEquals(failed[0].error?.includes("'outputs'"), false);
  assertEquals(asked.length, 1);
  const step = asked[0] as {
    modelIdOrName: string;
    methodName: string;
    dataOutputOverrides: { specName: string }[];
  };
  assertEquals(step.modelIdOrName, "my-model");
  assertEquals(step.methodName, "create");
  assertEquals(step.dataOutputOverrides.map((o) => o.specName), ["cred"]);
});

Deno.test("validate: sensitive-output targets in the vaults list pass", async () => {
  const svc = new DefaultWorkflowValidationService(undefined, undefined, {
    targetVaults: () => Promise.resolve(["outputs"]),
  });
  const results = await svc.validate(vaultsListWorkflow(["outputs"], {}));
  assertEquals(results.every((r) => r.passed), true);
});

function waitWorkflowWith(
  options: { inputs?: boolean; autoResume?: boolean; wait?: boolean },
): Workflow {
  return Workflow.create({
    name: "release",
    ...(options.inputs
      ? { inputs: { properties: { env: { type: "string" } } } }
      : {}),
    ...(options.autoResume !== undefined
      ? { autoResume: options.autoResume }
      : {}),
    jobs: [
      Job.create({
        name: "release",
        steps: [
          Step.create({
            name: "review",
            task: options.wait === false
              ? StepTask.manualApproval("ok?")
              : StepTask.waitForSignal(60, { type: "object" }),
          }),
        ],
      }),
    ],
  });
}

Deno.test("fails a workflow that waits for a signal, declares inputs and leaves autoResume unset", async () => {
  const results = await service.validate(waitWorkflowWith({ inputs: true }));
  const result = results.find((r) => r.name === "Auto-resume for signal waits");
  assertEquals(result?.passed, false);
  assertEquals(result?.error?.includes("autoResume: true"), true);
  assertEquals(result?.error?.includes("autoResume: false"), true);
});

Deno.test("passes a signal wait whose workflow sets autoResume, declares no inputs, or has no wait", async () => {
  for (
    const options of [
      { inputs: true, autoResume: true },
      { inputs: true, autoResume: false },
      { inputs: false },
      { inputs: true, wait: false },
    ]
  ) {
    const results = await service.validate(waitWorkflowWith(options));
    assertEquals(
      results.filter((r) => r.name === "Auto-resume for signal waits"),
      [],
      JSON.stringify(options),
    );
  }
});

function keyedWorkflow(
  steps: { job: string; step: string; key?: string; forEach?: boolean }[],
): Workflow {
  const jobs = [...new Set(steps.map((s) => s.job))];
  return Workflow.create({
    name: "keyed",
    jobs: jobs.map((job) =>
      Job.create({
        name: job,
        steps: steps.filter((s) => s.job === job).map((s) =>
          Step.create({
            name: s.step,
            ...(s.forEach
              ? { forEach: { item: "room", in: "${{ inputs.rooms }}" } }
              : {}),
            task: StepTask.waitForSignal(60, { type: "object" }, s.key),
          })
        ),
      })
    ),
  });
}

function keyFailures(results: WorkflowValidationResult[]) {
  return results.filter((r) => !r.passed && /wait key/i.test(r.name));
}

Deno.test("passes waits with distinct keys, and waits with no key", async () => {
  const results = await service.validate(keyedWorkflow([
    { job: "a", step: "one", key: "kitchen" },
    { job: "a", step: "two", key: "hall" },
    { job: "b", step: "one" },
    { job: "b", step: "two" },
    { job: "b", step: "each", forEach: true },
  ]));
  assertEquals(keyFailures(results), []);
});

Deno.test("fails the same wait key on two steps, in one job or across jobs, naming the steps", async () => {
  const results = await service.validate(keyedWorkflow([
    { job: "a", step: "one", key: "kitchen" },
    { job: "a", step: "two", key: "kitchen" },
    { job: "b", step: "one", key: "hall" },
    { job: "c", step: "one", key: "hall" },
    { job: "c", step: "two", key: "porch" },
  ]));
  assertEquals(
    keyFailures(results).map((r) => [r.name, r.error]),
    [
      [
        "Unique wait key 'kitchen'",
        "The key is declared by job 'a' step 'one' and job 'a' step 'two'. One open wait holds a key at a time, so each wait_for_signal step of a workflow needs its own key",
      ],
      [
        "Unique wait key 'hall'",
        "The key is declared by job 'b' step 'one' and job 'c' step 'one'. One open wait holds a key at a time, so each wait_for_signal step of a workflow needs its own key",
      ],
    ],
  );
});

Deno.test("fails a wait key on a step under forEach, naming the step", async () => {
  const results = await service.validate(keyedWorkflow([
    { job: "a", step: "each", key: "kitchen", forEach: true },
  ]));
  const failures = keyFailures(results);
  assertEquals(failures.map((r) => r.name), [
    "Wait key in job 'a' step 'each'",
  ]);
  assertEquals(
    failures[0].error?.includes(
      "a wait_for_signal step under forEach cannot declare a key",
    ),
    true,
  );
});

function foreignTextWorkflow(task: StepTask): Workflow {
  return Workflow.create({
    name: "foreign",
    jobs: [Job.create({
      name: "build",
      steps: [Step.create({ name: "emit", task })],
    })],
  });
}

Deno.test("warns about another templating system's text in step arguments", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {
      region: "${{ matrix.region }}",
    }, { env: { SHA: "${{ github.sha }}" } }),
  ));
  const warnings = results.filter((r) =>
    r.name.startsWith("Template syntax passed through")
  );
  assertEquals(warnings.map((r) => [r.name, r.passed, r.warning]), [
    ["Template syntax passed through in job 'build' step 'emit'", true, true],
    ["Template syntax passed through in job 'build' step 'emit'", true, true],
  ]);
  assertEquals(warnings[0].error?.startsWith("inputs.region holds"), true);
  assertEquals(
    warnings[1].error?.startsWith("globalArgs.env.SHA holds ${{ github.sha }}"),
    true,
  );
});

Deno.test("fails another templating system's text where a task names what it runs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("${{ github.repository }}", "run"),
  ));
  const failures = results.filter((r) => !r.passed);
  assertEquals(failures.map((r) => r.name), [
    "Task expressions in job 'build' step 'emit'",
  ]);
  assertEquals(
    failures[0].error?.startsWith(
      "modelIdOrName holds ${{ github.repository }}",
    ),
    true,
  );
});

Deno.test("reports nothing for swamp expressions in step tasks", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("${{ inputs.target }}", "run", {
      region: "${{ inputs.region }}",
      sha: "${{ steps.build.outputs.sha }}",
    }),
  ));
  assertEquals(
    results.filter((r) => /Template syntax|Task expressions/.test(r.name)),
    [],
  );
});

Deno.test("fails a root that nearly spells a swamp namespace in step arguments", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("m", "run", {
      region: "${{ input.region }}",
      sha: "${{ github.sha }}",
    }),
  ));
  const failures = results.filter((r) => !r.passed);
  assertEquals(failures.map((r) => [r.name, r.error]), [[
    "Task expressions in job 'build' step 'emit'",
    "inputs.region holds ${{ input.region }}: 'input' is not a swamp namespace or a known templating root, " +
    "so a run fails with \"Unknown variable\". Did you mean 'inputs'? " +
    "If it is another templating system's text, write it with literal()",
  ]]);
  assertEquals(
    results.filter((r) => r.warning).map((r) => r.error?.slice(0, 16)),
    ["inputs.sha holds"],
  );
});

Deno.test("fails an unlisted root in step arguments", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("m", "run", {
      run: "echo ${{ nonexistent.variable }}",
      both: "${{ github.sha + other.x + another.y }}",
    }),
  ));
  assertEquals(
    results.filter((r) => !r.passed).map((r) => [r.name, r.error]),
    [
      [
        "Task expressions in job 'build' step 'emit'",
        "inputs.run holds ${{ nonexistent.variable }}: 'nonexistent' is not a swamp namespace or a known templating root, " +
        'so a run fails with "Unknown variable". ' +
        "If it is another templating system's text, write it with literal()",
      ],
      [
        "Task expressions in job 'build' step 'emit'",
        "inputs.both holds ${{ github.sha + other.x + another.y }}: 'other', 'another' are not swamp namespaces or known templating roots, " +
        'so a run fails with "Unknown variable". ' +
        "If it is another templating system's text, write it with literal()",
      ],
    ],
  );
  assertEquals(results.filter((r) => r.warning), []);
});

Deno.test("fails an unlisted root in a branch a run would not evaluate", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("m", "run", {
      // Evaluates to "x" in a run, which never reads the other branch.
      sha: "${{ true ? 'x' : nonexistent.variable }}",
    }),
  ));
  assertEquals(results.filter((r) => !r.passed).map((r) => r.name), [
    "Task expressions in job 'build' step 'emit'",
  ]);
});

Deno.test("suggests literal() for an unlisted root in a direct step's globalArgs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: { REGION: "${{ nonexistent.region }}" },
    }),
  ));
  assertEquals(results.filter((r) => !r.passed).map((r) => r.error), [
    "globalArgs.env.REGION holds ${{ nonexistent.region }}: 'nonexistent' is not a swamp namespace or a known templating root, " +
    'so a run fails with "Unknown variable". ' +
    "If it is another templating system's text, write it with literal()",
  ]);
});

Deno.test("fails literal() output a run would refuse to save in a direct step's globalArgs", async () => {
  const cases: [string, string, string][] = [
    ["${{ inputs.version }}", "", "reads a swamp namespace"],
    ["${{ a | b }}", "", "does not parse as an expression"],
    ["${{ 1 + 1 }}", "", "cannot be attributed to another templating system"],
    ["${{ inputs.v }}", "'x' + ", "reads a swamp namespace"],
    [
      "${{ needs.build-vault.outputs.url }}",
      "",
      "holds a hyphenated name CEL reads as subtraction (needs.build - vault.outputs.url), so a run would refuse it",
    ],
    [
      "${{ matrix.node-18x }}",
      "",
      "holds a hyphenated name CEL reads as subtraction (matrix.node - 18x), so a run would refuse it",
    ],
    [
      "${{ jobs.build-vault.result }}",
      "",
      "holds a hyphenated name CEL reads as subtraction (jobs.build - vault.result), so a run would refuse it",
    ],
    [
      "${{ needs.deploy-1a.result }}",
      "",
      "holds a hyphenated name CEL reads as subtraction (needs.deploy - 1a.result), so a run would refuse it",
    ],
  ];
  for (const [produced, around, reason] of cases) {
    const results = await service.validate(foreignTextWorkflow(
      StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
        env: { V: `\${{ ${around}literal("${produced}") }}` },
      }),
    ));
    assertEquals(results.filter((r) => !r.passed).map((r) => r.error), [
      "globalArgs.env.V holds literal() output that a run refuses to save in the step's definition:\n" +
      `  globalArgs.env.V: ${produced} (${reason})\n` +
      "A global argument stores another system's expression text as text, and refuses swamp's own expressions. " +
      "Pass the value as a step input for a method argument instead",
    ], produced);
  }
});

Deno.test("fails swamp expression text a constant builds in a direct step's globalArgs", async () => {
  for (
    const value of [
      "${{ literal('${{') }} inputs.version }}",
      "${{ '${{ inputs.version }}' }}",
      "${{ '$' + '{{ inputs.version }}' }}",
      "${{ literal('$') }}{{ inputs.version }}",
    ]
  ) {
    const results = await service.validate(foreignTextWorkflow(
      StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
        env: { V: value },
      }),
    ));
    assertEquals(results.filter((r) => !r.passed).map((r) => r.error), [
      "globalArgs.env.V holds expression text a constant built that a run refuses to save in the step's definition:\n" +
      "  globalArgs.env.V: ${{ inputs.version }} (reads a swamp namespace)\n" +
      "A global argument stores another system's expression text as text, and refuses swamp's own expressions. " +
      "Pass the value as a step input for a method argument instead",
    ], value);
  }
});

Deno.test("passes a constant delimiter beside an expression that reads a binding in a direct step's globalArgs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: { V: "${{ literal('${{') }}${{ inputs.x }}" },
    }),
  ));
  assertEquals(
    results.filter((r) => !r.passed && r.error?.includes("constant built")),
    [],
  );
});

Deno.test("passes a constant delimiter beside a constant that fails to evaluate in a direct step's globalArgs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: { V: "${{ literal('${{') }}${{ int('x') }}" },
    }),
  ));
  assertEquals(
    results.filter((r) => !r.passed && r.error?.includes("constant built")),
    [],
  );
});

Deno.test("reports literal() output in a whole-field record of a direct step's globalArgs once", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: "${{ {'V': literal('${{ inputs.version }}')} }}",
    }),
  ));
  assertEquals(results.filter((r) => !r.passed).length, 1);
});

Deno.test("passes another system's expression text a constant builds in a direct step's globalArgs", async () => {
  for (
    const value of [
      "${{ literal('${{') }} github.sha }}",
      "${{ '${{ github.sha }}' }}",
      "${{ literal('$') }}{{ github.sha }}",
    ]
  ) {
    const results = await service.validate(foreignTextWorkflow(
      StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
        env: { V: value },
      }),
    ));
    assertEquals(results.filter((r) => !r.passed), [], value);
  }
});

Deno.test("passes literal() output of another system's text in a direct step's globalArgs, whatever it would evaluate to", async () => {
  for (
    const produced of [
      "${{ true || github.sha }}",
      "${{ toJSON(matrix) }}",
      "${{ startsWith(github.ref, 'refs/tags') }}",
      "${{ needs.build-env.outputs.url }}",
      "${{ needs.build-2.result }}",
      "${{ needs.e2e-tests.result }}",
      "${{ matrix.os-2022 }}",
      "${{ matrix.target-file }}",
    ]
  ) {
    const results = await service.validate(foreignTextWorkflow(
      StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
        env: { V: `\${{ literal("${produced}") }}` },
      }),
    ));
    assertEquals(results.filter((r) => !r.passed), [], produced);
  }
});

Deno.test("reports literal() output nested too deeply to analyse instead of crashing", async () => {
  const deep = `\${{ ${"-".repeat(3000)}github.sha }}`;
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: { V: `\${{ literal('${deep}') }}` },
    }),
  ));
  assertEquals(results.filter((r) => !r.passed).length, 1);
});

Deno.test("passes literal() output of any text in a step's inputs and a stored step's arguments", async () => {
  for (
    const task of [
      StepTask.directExecution("command/shell", "emit-model", "execute", {
        run: "${{ literal('${{ inputs.version }}') }}",
      }),
      StepTask.model("m", "run", {
        run: "${{ literal('${{ inputs.version }}') }}",
      }),
    ]
  ) {
    const results = await service.validate(foreignTextWorkflow(task));
    assertEquals(results.filter((r) => !r.passed), []);
  }
});

Deno.test("passes literal() around an unlisted root in a direct step's globalArgs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
      env: { REGION: "${{ literal('${{ nonexistent.region }}') }}" },
    }),
  ));
  assertEquals(results.filter((r) => !r.passed), []);
});

Deno.test("passes literal() around an unlisted root in step inputs", async () => {
  const results = await service.validate(foreignTextWorkflow(
    StepTask.model("m", "run", {
      run: "${{ literal('${{ nonexistent.variable }}') }}",
    }),
  ));
  assertEquals(
    results.filter((r) => /Template syntax|Task expressions/.test(r.name)),
    [],
  );
});

const RESERVED_TAG = { "_swamp.sensitiveFields": JSON.stringify(["stdout"]) };

function twoStepWorkflow(
  props: {
    tags?: Record<string, string>;
    overrideTags?: Record<string, string>;
  },
): Workflow {
  return Workflow.create({
    name: "two-steps",
    ...(props.tags ? { tags: props.tags } : {}),
    jobs: [
      Job.create({
        name: "a",
        steps: [
          Step.create({ name: "a", task: StepTask.model("probe", "run") }),
        ],
      }),
      Job.create({
        name: "b",
        steps: [
          Step.create({
            name: "b",
            task: StepTask.model("probe", "run"),
            ...(props.overrideTags
              ? {
                dataOutputOverrides: [{
                  specName: "result",
                  tags: props.overrideTags,
                }],
              }
              : {}),
          }),
        ],
      }),
    ],
  });
}

Deno.test("validate: Tags passes when the workflow declares no reserved tag", async () => {
  const results = await service.validate(
    twoStepWorkflow({ tags: { team: "infra" }, overrideTags: { tier: "1" } }),
  );
  assertEquals(results.find((r) => r.name === "Tags")?.passed, true);
  assertEquals(results.some((r) => r.name.startsWith("Tags for")), false);
});

Deno.test("validate: fails a reserved key in the workflow's tags", async () => {
  const results = await service.validate(
    twoStepWorkflow({ tags: RESERVED_TAG }),
  );
  const tags = results.find((r) => r.name === "Tags");
  assertEquals(tags?.passed, false);
  assertStringIncludes(
    tags?.error ?? "",
    "Tag '_swamp.sensitiveFields' from the workflow's tags is reserved",
  );
  assertEquals((tags?.error ?? "").includes('["stdout"]'), false);
});

Deno.test("validate: fails a reserved key in a later step's data output override", async () => {
  const results = await service.validate(
    twoStepWorkflow({ overrideTags: RESERVED_TAG }),
  );
  const tags = results.find((r) => r.name === "Tags for 'b' in job 'b'");
  assertEquals(tags?.passed, false);
  assertStringIncludes(
    tags?.error ?? "",
    "from the data output override for spec 'result' is reserved",
  );
  assertEquals(results.find((r) => r.name === "Tags"), undefined);
});

Deno.test("validate: a modelName in the workflow's tags or a step's data output override warns it is not written to the data, without failing", async () => {
  const results = await service.validate(
    twoStepWorkflow({
      tags: { modelName: "forged-workflow-name" },
      overrideTags: { modelName: "forged-override-name" },
    }),
  );
  const warnings = results.filter((r) => r.warning);
  const own = warnings.find((r) => r.name === "Tags");
  const step = warnings.find((r) => r.name === "Tags for 'b' in job 'b'");
  assertEquals(own?.passed, true);
  assertStringIncludes(
    own?.error ?? "",
    "Tag 'modelName' from the workflow's tags is not written to the data",
  );
  assertEquals(step?.passed, true);
  assertStringIncludes(
    step?.error ?? "",
    "from the data output override for spec 'result' is not written to the data",
  );
  assertEquals(
    warnings.some((r) => (r.error ?? "").includes("forged-")),
    false,
  );
  assertEquals(results.every((r) => r.passed), true);
});

Deno.test("validateStepInputs: fails a step whose type's spec defaults hold a reserved tag", async () => {
  const refusal =
    "Tag '_swamp.sensitiveFields' from the default tags of resource spec 'result' in behavior type 'command/shell' is reserved: tag keys starting with '_swamp.' are written by swamp alone. The behavior type's author must remove it.";
  const svc = new DefaultWorkflowValidationService(
    mockResolver({
      "probe.run": {
        status: "resolved",
        requiredArgs: [],
        reservedTagRefusal: refusal,
      },
    }),
  );

  const results = await svc.validate(twoStepWorkflow({}));

  for (const step of ["a", "b"]) {
    const tags = results.find((r) =>
      r.name === `Tags for '${step}' in job '${step}' (probe)`
    );
    assertEquals(tags?.passed, false);
    assertEquals(tags?.error, refusal);
  }
  assertEquals(
    results.find((r) => r.name === "Step inputs for 'a' in job 'a' (probe.run)")
      ?.passed,
    true,
  );
});

Deno.test("validate: fails a step whose stored definition holds a reserved tag, direct type steps included", async () => {
  const svc = new DefaultWorkflowValidationService(
    undefined,
    undefined,
    undefined,
    (name) =>
      Promise.resolve(
        name === "tagged" ? { name, tags: RESERVED_TAG } : null,
      ),
  );
  const workflow = Workflow.create({
    name: "defs",
    jobs: [
      Job.create({
        name: "job",
        steps: [
          Step.create({ name: "named", task: StepTask.model("tagged", "run") }),
          Step.create({
            name: "direct",
            task: StepTask.fromData({
              type: "model_method",
              modelType: "command/shell",
              modelName: "tagged",
              methodName: "execute",
            }),
          }),
          Step.create({ name: "clean", task: StepTask.model("other", "run") }),
        ],
      }),
    ],
  });

  const results = await svc.validate(workflow);

  for (const step of ["named", "direct"]) {
    const tags = results.find((r) =>
      r.name === `Tags for '${step}' in job 'job'`
    );
    assertEquals(tags?.passed, false);
    assertStringIncludes(
      tags?.error ?? "",
      "Tag '_swamp.sensitiveFields' from the tags of behavior definition 'tagged' is reserved",
    );
  }
  assertEquals(
    results.some((r) => r.name === "Tags for 'clean' in job 'job'"),
    false,
  );
});

Deno.test("validate: fails a reserved tag inside a nested workflow, naming the path", async () => {
  const child = Workflow.create({
    name: "child",
    jobs: [
      Job.create({
        name: "inner",
        steps: [
          Step.create({
            name: "deep",
            task: StepTask.model("probe", "run"),
            dataOutputOverrides: [{ specName: "result", tags: RESERVED_TAG }],
          }),
        ],
      }),
    ],
  });
  const parent = Workflow.create({
    name: "parent",
    jobs: [
      Job.create({
        name: "outer",
        steps: [
          Step.create({ name: "call", task: StepTask.workflow("child") }),
        ],
      }),
    ],
  });
  const svc = new DefaultWorkflowValidationService(
    undefined,
    mockWorkflowRepo({ child }),
  );

  const results = await svc.validate(parent);

  const tags = results.find((r) =>
    r.name === "Tags for 'call' in job 'outer' (workflow 'child')"
  );
  assertEquals(tags?.passed, false);
  assertStringIncludes(
    tags?.error ?? "",
    "Step 'deep' in job 'inner': Tag '_swamp.sensitiveFields' from the data output override for spec 'result' is reserved",
  );
});

function typeCheckingService(
  checked: string[],
): DefaultWorkflowValidationService {
  return new DefaultWorkflowValidationService(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (expression) => {
      checked.push(expression);
      return expression.includes("range(")
        ? "found no matching overload for 'range(int, int)'"
        : undefined;
    },
  );
}

Deno.test("validateExpressionTypes: a refused expression in forEach.in, a guard, an assert or a task input fails at its step", async () => {
  const workflow = Workflow.create({
    name: "typed",
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "fan",
          forEach: { item: "n", in: "${{ range(1, 9) }}" },
          guard: "range(1, 2) == []",
          task: StepTask.model("echoer", "run", {
            cmd: "echo ${{ range(1, 3) }}",
          }),
        }),
        Step.create({
          name: "check",
          task: StepTask.assert("range(1, 4) == []", "never"),
        }),
      ],
    })],
  });
  const results = await typeCheckingService([]).validate(workflow);
  const failures = results.filter((r) => !r.passed);
  assertEquals(failures.map((r) => [r.name, r.error]), [
    [
      "Task expressions in job 'main' step 'fan'",
      "inputs.cmd holds ${{ range(1, 3) }}, which a run refuses: found no matching overload for 'range(int, int)'. swamp's CEL has no function or overload that takes these arguments",
    ],
    [
      "Task expressions in job 'main' step 'fan'",
      "forEach.in holds ${{ range(1, 9) }}, which a run refuses: found no matching overload for 'range(int, int)'. swamp's CEL has no function or overload that takes these arguments; build the list from a literal, an input or data",
    ],
    [
      "Task expressions in job 'main' step 'fan'",
      "guard holds range(1, 2) == [], which a run refuses: found no matching overload for 'range(int, int)'. swamp's CEL has no function or overload that takes these arguments",
    ],
    [
      "Task expressions in job 'main' step 'check'",
      "task.expr holds range(1, 4) == [], which a run refuses: found no matching overload for 'range(int, int)'. swamp's CEL has no function or overload that takes these arguments",
    ],
  ]);
});

Deno.test("validateExpressionTypes: input schema defaults, trigger.inputs, descriptions and foreign text are not checked", async () => {
  const checked: string[] = [];
  const workflow = Workflow.create({
    name: "inert",
    trigger: { inputs: { start: "${{ range(1, 9) }}" } },
    inputs: {
      properties: {
        list: { type: "string", default: "${{ range(1, 9) }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      description: "uses ${{ range(1, 9) }}",
      steps: [Step.create({
        name: "emit",
        description: "documents ${{ range(1, 9) }}",
        task: StepTask.directExecution("command/shell", "emit", "execute", {
          sha: "${{ github.sha }}",
          n: "${{ inputs.n }}",
        }),
      })],
    })],
  });
  const results = await typeCheckingService(checked).validate(workflow);
  assertEquals(checked, ["inputs.n"]);
  assertEquals(
    results.filter((r) => r.name.includes("expressions")).map((r) => r.passed),
    [],
  );
});

Deno.test("validateExpressionTypes: without a checker nothing is reported", async () => {
  const workflow = Workflow.create({
    name: "unchecked",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "fan",
        forEach: { item: "n", in: "${{ range(1, 9) }}" },
        task: StepTask.model("echoer", "run"),
      })],
    })],
  });
  const results = await service.validate(workflow);
  assertEquals(results.filter((r) => !r.passed), []);
});

Deno.test("validateExpressionTypes: a workflow whose expressions check gains no rows", async () => {
  const workflow = createSimpleWorkflow();
  const plain = await service.validate(workflow);
  const checked = await typeCheckingService([]).validate(workflow);
  assertEquals(checked.map((r) => r.name), plain.map((r) => r.name));
});

Deno.test("validateExpressionTypes: an assert expr wrapped in ${{ }} is not reported twice", async () => {
  const checked: string[] = [];
  const workflow = Workflow.create({
    name: "wrapped",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "check",
        task: StepTask.assert("${{ range(1, 2) == [] }}", "never"),
      })],
    })],
  });
  await typeCheckingService(checked).validate(workflow);
  assertEquals(checked, []);
});

function sameJobForEach(
  inExpression: string,
  dependsOn: string[],
  extraJob?: Job,
): Workflow {
  const producer = (name: string, after: string[] = []) =>
    Step.create({
      name,
      task: StepTask.model("producer", "run"),
      dependsOn: after.map((step) => ({
        step,
        condition: TriggerCondition.succeeded(),
      })),
    });
  return Workflow.create({
    name: "foreach-same-job",
    jobs: [
      ...(extraJob ? [extraJob] : []),
      Job.create({
        name: "main",
        steps: [
          producer("produce"),
          producer("enrich", ["produce"]),
          Step.create({
            name: "fan",
            task: StepTask.model("consumer", "run"),
            forEach: { item: "p", in: inExpression },
            dependsOn: dependsOn.map((step) => ({
              step,
              condition: TriggerCondition.succeeded(),
            })),
          }),
        ],
        ...(extraJob
          ? {
            dependsOn: [{
              job: extraJob.name,
              condition: TriggerCondition.succeeded(),
            }],
          }
          : {}),
      }),
    ],
  });
}

async function sameJobWarnings(workflow: Workflow) {
  const results = await service.validate(workflow);
  return results.filter((r) => r.name.startsWith("forEach.in in job"));
}

Deno.test("validate: forEach.in reading data after a same-job step warns", async () => {
  const warnings = await sameJobWarnings(sameJobForEach(
    `\${{ data.query('modelName == "producer"') }}`,
    ["produce"],
  ));
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].warning, true);
  assertEquals(warnings[0].passed, true);
  assertEquals(warnings[0].name, "forEach.in in job 'main' step 'fan'");
  assertStringIncludes(warnings[0].error!, "before step 'produce' runs, so");
  assertStringIncludes(warnings[0].error!, "a truthy guard skips");
});

Deno.test("validate: forEach.in warning names every transitive same-job dependency", async () => {
  const warnings = await sameJobWarnings(sameJobForEach(
    `\${{ data.findBySpec("producer", "result") }}`,
    ["enrich"],
  ));
  assertEquals(warnings.length, 1);
  assertStringIncludes(
    warnings[0].error!,
    "before steps 'enrich', 'produce' run, so",
  );
});

Deno.test("validate: forEach.in reading the model or file namespace after a same-job step warns", async () => {
  for (
    const expr of [
      "${{ model.producer.resource.result.items }}",
      '${{ file.contents("producer", "log").split("\\n") }}',
    ]
  ) {
    const warnings = await sameJobWarnings(sameJobForEach(expr, ["produce"]));
    assertEquals(warnings.length, 1, expr);
  }
});

Deno.test("validate: forEach.in reading no stored data does not warn", async () => {
  const warnings = await sameJobWarnings(
    sameJobForEach("${{ inputs.items }}", ["produce"]),
  );
  assertEquals(warnings, []);
});

Deno.test("validate: forEach.in reading data without a same-job dependency does not warn", async () => {
  const warnings = await sameJobWarnings(
    sameJobForEach(`\${{ data.query('modelName == "producer"') }}`, []),
  );
  assertEquals(warnings, []);
});

Deno.test("validate: forEach.in reading data written by an earlier job does not warn", async () => {
  const earlier = Job.create({
    name: "earlier",
    steps: [
      Step.create({ name: "write", task: StepTask.model("producer", "run") }),
    ],
  });
  const warnings = await sameJobWarnings(sameJobForEach(
    `\${{ data.query('modelName == "producer"') }}`,
    [],
    earlier,
  ));
  assertEquals(warnings, []);
});

function tokenStepWorkflow(placement: {
  workflow?: { target?: string; labels?: Record<string, string> };
  job?: { platform?: string; labels?: Record<string, string> };
  step?: {
    target?: string;
    platform?: string;
    labels?: Record<string, string>;
  };
}): Workflow {
  return Workflow.create({
    name: "rotate-fleet",
    ...placement.workflow,
    jobs: [
      Job.create({
        name: "main",
        ...placement.job,
        steps: [
          Step.create({
            name: "rotate",
            task: StepTask.model("fleet", "rotate"),
            ...placement.step,
          }),
        ],
      }),
    ],
  });
}

const tokenResolver = () =>
  mockResolver({
    "fleet.rotate": {
      status: "resolved",
      requiredArgs: [],
      modelType: "swamp/enrollment-token",
    },
  });

Deno.test("validateStepInputs: refuses an enrollment token step with inherited placement and names where each field comes from", async () => {
  const svc = new DefaultWorkflowValidationService(tokenResolver());
  const results = await svc.validate(
    tokenStepWorkflow({
      workflow: { target: "w1" },
      job: { platform: "linux" },
    }),
  );
  const placement = results.find((r) => r.name.startsWith("Placement for"));
  assertEquals(placement?.passed, false);
  assertStringIncludes(placement?.error ?? "", "target set on the workflow");
  assertStringIncludes(placement?.error ?? "", "platform set on job 'main'");
});

Deno.test("validateStepInputs: an enrollment token step whose inherited labels are cleared on the step passes", async () => {
  const svc = new DefaultWorkflowValidationService(tokenResolver());
  const results = await svc.validate(
    tokenStepWorkflow({
      job: { labels: { pool: "gke" } },
      step: { labels: {} },
    }),
  );
  assertEquals(
    results.find((r) => r.name.startsWith("Placement for")),
    undefined,
  );
});

Deno.test("validateStepInputs: an enrollment token step that clears an inherited target and platform with empty values passes", async () => {
  const svc = new DefaultWorkflowValidationService(tokenResolver());
  const results = await svc.validate(
    tokenStepWorkflow({
      workflow: { target: "w1" },
      job: { platform: "linux" },
      step: { target: "", platform: "" },
    }),
  );
  assertEquals(
    results.find((r) => r.name.startsWith("Placement for")),
    undefined,
  );
});

Deno.test("validateStepInputs: the enrollment token refusal says an inherited target or platform is cleared with an empty value", async () => {
  const svc = new DefaultWorkflowValidationService(tokenResolver());
  const results = await svc.validate(
    tokenStepWorkflow({ workflow: { target: "w1" } }),
  );
  const placement = results.find((r) => r.name.startsWith("Placement for"));
  assertStringIncludes(
    placement?.error ?? "",
    "an inherited target or platform by setting it to the empty string",
  );
});

function placementInputWorkflow(
  worker: Record<string, unknown>,
  placement: {
    target?: string;
    labels?: Record<string, string>;
    stepTarget?: string;
  },
): Workflow {
  return Workflow.create({
    name: "placement-input",
    inputs: { properties: { worker } },
    ...(placement.labels ? { labels: placement.labels } : {}),
    jobs: [
      Job.create({
        name: "main",
        ...(placement.target !== undefined ? { target: placement.target } : {}),
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
            ...(placement.stepTarget !== undefined
              ? { target: placement.stepTarget }
              : {}),
          }),
        ],
      }),
    ],
  });
}

async function placementInputWarnings(workflow: Workflow): Promise<string[]> {
  return (await service.validate(workflow))
    .filter((r) => r.warning && r.name.endsWith(" may be empty"))
    .map((r) => r.name);
}

const WORKER = "${{ inputs.worker }}";

Deno.test("validate: warns when a placement field is exactly an input a caller can set to the empty string", async () => {
  assertEquals(
    await placementInputWarnings(
      placementInputWorkflow({ type: "string" }, { target: WORKER }),
    ),
    ["Placement target on job 'main' may be empty"],
  );
  assertEquals(
    await placementInputWarnings(
      placementInputWorkflow({ type: "string" }, { labels: { host: WORKER } }),
    ),
    ["Placement labels.host on the workflow may be empty"],
  );
  assertEquals(
    await placementInputWarnings(
      placementInputWorkflow({ type: "string" }, { stepTarget: WORKER }),
    ),
    ["Placement target on step 'collect' in job 'main' may be empty"],
  );
});

Deno.test("validate: warns when platform is exactly an input a caller can set to the empty string", async () => {
  const workflow = Workflow.create({
    name: "placement-input",
    inputs: { properties: { os: { type: "string" } } },
    platform: "${{ inputs.os }}",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  assertEquals(await placementInputWarnings(workflow), [
    "Placement platform on the workflow may be empty",
  ]);
});

Deno.test("validate: a non-empty default does not silence the placement input warning, since a caller can still pass an empty string", async () => {
  for (
    const worker of [
      { type: "string", default: "w1" },
      { type: "string", pattern: ".*" },
      {},
    ]
  ) {
    assertEquals(
      await placementInputWarnings(
        placementInputWorkflow(worker, { target: WORKER }),
      ),
      ["Placement target on job 'main' may be empty"],
      JSON.stringify(worker),
    );
  }
});

Deno.test("validate: no placement input warning when the input opts in with default '' or cannot be empty", async () => {
  for (
    const worker of [
      { type: "string", default: "" },
      { type: "string", enum: ["w1", "w2"] },
      { type: "string", enum: ["", "w1"] },
      { type: "string", const: "w1" },
      { type: "string", minLength: 1 },
      { type: "string", pattern: "^w" },
      { type: "boolean" },
      { type: "integer" },
    ]
  ) {
    assertEquals(
      await placementInputWarnings(
        placementInputWorkflow(worker, { target: WORKER }),
      ),
      [],
      JSON.stringify(worker),
    );
  }
});

Deno.test("validate: no placement input warning for a level every step overrides", async () => {
  const workflow = Workflow.create({
    name: "placement-input",
    inputs: { properties: { worker: { type: "string" } } },
    target: WORKER,
    jobs: [
      Job.create({
        name: "main",
        target: "w1",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  assertEquals(await placementInputWarnings(workflow), []);
});

Deno.test("validate: no label placement input warning for a step with a named target, which stands in for labels", async () => {
  const workflow = Workflow.create({
    name: "placement-input",
    inputs: { properties: { worker: { type: "string" } } },
    labels: { host: WORKER },
    jobs: [
      Job.create({
        name: "main",
        target: "w1",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  assertEquals(await placementInputWarnings(workflow), []);
});

Deno.test("validate: a placement input warning names one source once, however many steps use it", async () => {
  const workflow = Workflow.create({
    name: "placement-input",
    inputs: { properties: { worker: { type: "string" } } },
    target: WORKER,
    jobs: ["a", "b"].map((name) =>
      Job.create({
        name,
        steps: [
          Step.create({
            name: "one",
            task: StepTask.model("test-model", "run"),
          }),
          Step.create({
            name: "two",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      })
    ),
  });
  assertEquals(await placementInputWarnings(workflow), [
    "Placement target on the workflow may be empty",
  ]);
});

Deno.test("validate: a label placement input warning says the label is dropped, not that the step is unplaced", async () => {
  const result = (await service.validate(
    placementInputWorkflow({ type: "string" }, { labels: { host: WORKER } }),
  )).find((r) =>
    r.name === "Placement labels.host on the workflow may be empty"
  );
  assertStringIncludes(
    result?.error ?? "",
    "drops that label from the selector",
  );
});

Deno.test("validate: no placement input warning for an expression that is more than a bare input", async () => {
  assertEquals(
    await placementInputWarnings(
      placementInputWorkflow({ type: "string" }, {
        target: "${{ 'w-' + inputs.worker }}",
      }),
    ),
    [],
  );
});

Deno.test("validate: warns when queueTimeout is set and the only placement is an empty target", async () => {
  const workflow = Workflow.create({
    name: "test-workflow",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
            queueTimeout: 30,
            target: "",
          }),
        ],
      }),
    ],
  });

  const results = await service.validate(workflow);
  const warning = results.find((r) =>
    r.name.includes("queueTimeout without placement")
  );
  assertEquals(warning?.warning, true);
});

Deno.test("validateStepInputs: another type's step keeps its inherited placement", async () => {
  const svc = new DefaultWorkflowValidationService(
    mockResolver({
      "fleet.rotate": {
        status: "resolved",
        requiredArgs: [],
        modelType: "command/shell",
      },
    }),
  );
  const results = await svc.validate(
    tokenStepWorkflow({ workflow: { target: "w1" } }),
  );
  assertEquals(
    results.find((r) => r.name.startsWith("Placement for")),
    undefined,
  );
});

function inputSchemaWorkflow(inputs: InputsSchema): Workflow {
  return Workflow.create({
    name: "input-schema",
    inputs,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

async function inputSchemaResults(workflow: Workflow) {
  return (await service.validate(workflow)).filter((r) =>
    r.name === "Input schema"
  );
}

Deno.test("validate: Input schema passes for enforced keywords and is absent without inputs", async () => {
  const results = await inputSchemaResults(inputSchemaWorkflow({
    properties: { sha: { type: "string", pattern: "^[0-9a-f]{40}$" } },
  }));
  assertEquals(results.map((r) => [r.passed, r.warning]), [[true, false]]);
  const none = Workflow.create({
    name: "no-inputs",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
  assertEquals(await inputSchemaResults(none), []);
});

Deno.test("validate: Input schema fails a pattern that does not compile and a default its schema refuses", async () => {
  const [result] = await inputSchemaResults(inputSchemaWorkflow({
    properties: {
      branch: { type: "string", pattern: "([a-z]" },
      sha: { type: "string", pattern: "^[0-9a-f]+$", default: "XYZ" },
    },
  }));
  assertEquals(result.passed, false);
  assertStringIncludes(
    result.error ?? "",
    "inputs.branch.pattern: pattern is not a valid regular expression",
  );
  assertStringIncludes(result.error ?? "", "inputs.sha.default:");
});

Deno.test("validate: Input schema warns on a keyword that is not enforced", async () => {
  const results = await inputSchemaResults(inputSchemaWorkflow({
    properties: { email: { type: "string", format: "email" } },
  }));
  assertEquals(results.map((r) => [r.passed, r.warning]), [
    [true, false],
    [true, true],
  ]);
  assertStringIncludes(results[1].error ?? "", "inputs.email.format");
});

function scopedWorkflow(
  scope: string,
  inputs?: InputsSchema,
): Workflow {
  return Workflow.create({
    name: "change",
    ...(inputs ? { inputs } : {}),
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "approval",
        task: StepTask.waitForSignal(
          60,
          { type: "object" },
          "approved",
          undefined,
          scope,
        ),
      })],
    })],
  });
}

const scopeResults = async (workflow: Workflow) =>
  (await service.validate(workflow)).filter((r) =>
    r.name.startsWith("Wait scope in")
  );

Deno.test("accepts a wait scope that names a string input every run has", async () => {
  assertEquals(
    await scopeResults(scopedWorkflow("change", {
      required: ["change"],
      properties: { change: { type: "string" } },
    })),
    [],
  );
  assertEquals(
    await scopeResults(scopedWorkflow("change", {
      properties: { change: { type: "string", default: "main" } },
    })),
    [],
  );
});

Deno.test("fails a wait scope that names no declared input, or one that is not a string", async () => {
  for (
    const [workflow, reason] of [
      [scopedWorkflow("change"), "not an input"],
      [
        scopedWorkflow("toString", {
          properties: { change: { type: "string" } },
        }),
        "not an input",
      ],
      [
        scopedWorkflow("change", {
          required: ["change"],
          properties: { change: { type: "integer" } },
        }),
        "type: string",
      ],
    ] as const
  ) {
    const results = await scopeResults(workflow);
    assertEquals(results.length, 1);
    assertEquals(results[0].passed, false);
    assertEquals(results[0].error?.includes(reason), true, results[0].error);
  }
});

Deno.test("warns about a wait scope whose input a run may leave out", async () => {
  const results = await scopeResults(scopedWorkflow("change", {
    properties: { change: { type: "string" } },
  }));
  assertEquals(results.length, 1);
  assertEquals(results[0].warning, true);
});

function signalTriggerWorkflow(options: {
  trigger: { key: string; scope?: string; inputs?: Record<string, unknown> };
  inputs?: InputsSchema;
  waitScope?: string;
  modelArgs?: Record<string, unknown>;
}): Workflow {
  return Workflow.create({
    name: "on-pr",
    ...(options.inputs ? { inputs: options.inputs } : {}),
    trigger: { signal: options.trigger },
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "build",
          task: StepTask.model(
            "test-model",
            "run",
            options.modelArgs,
          ),
        }),
        ...(options.waitScope !== undefined ||
            options.trigger.scope === undefined
          ? [Step.create({
            name: "next",
            task: StepTask.waitForSignal(
              60,
              { type: "object" },
              options.trigger.key,
              undefined,
              options.waitScope,
            ),
          })]
          : []),
      ],
    })],
  });
}

const PR_INPUTS: InputsSchema = {
  required: ["pr"],
  properties: { pr: { type: "string" }, title: { type: "string" } },
};

const signalTriggerResults = async (workflow: Workflow) =>
  (await service.validate(workflow)).filter((r) =>
    !r.passed &&
    (r.name.startsWith("Signal") || r.name.startsWith("Signal trigger"))
  );

Deno.test("validate: a scoped signal trigger whose scope names a string input passes", async () => {
  assertEquals(
    await signalTriggerResults(signalTriggerWorkflow({
      trigger: {
        key: "pr-opened",
        scope: "pr",
        inputs: { title: "${{ signal.payload.title }}" },
      },
      inputs: PR_INPUTS,
      waitScope: "pr",
    })),
    [],
  );
});

Deno.test("validate: a signal trigger scope that names no string input fails", async () => {
  for (
    const [inputs, reason] of [
      [undefined, "not an input"],
      [
        { properties: { pr: { type: "integer" } } } as InputsSchema,
        "type: string",
      ],
    ] as const
  ) {
    const results = await signalTriggerResults(signalTriggerWorkflow({
      trigger: { key: "pr-opened", scope: "pr" },
      ...(inputs ? { inputs } : {}),
    }));
    assertEquals(results.length, 1, JSON.stringify(results));
    assertStringIncludes(results[0].error ?? "", reason);
  }
});

Deno.test("validate: a signal trigger that maps its scope input in inputs fails", async () => {
  const results = await signalTriggerResults(signalTriggerWorkflow({
    trigger: {
      key: "pr-opened",
      scope: "pr",
      inputs: { pr: "${{ signal.payload.pr }}" },
    },
    inputs: PR_INPUTS,
  }));
  assertEquals(results.map((r) => r.name), ["Signal trigger inputs"]);
});

Deno.test("validate: a step that waits on the trigger key under another scope fails", async () => {
  const results = await signalTriggerResults(signalTriggerWorkflow({
    trigger: { key: "pr-opened", scope: "pr" },
    inputs: { ...PR_INPUTS, required: ["pr", "title"] },
    waitScope: "title",
  }));
  assertEquals(results.map((r) => r.name), ["Signal trigger key 'pr-opened'"]);
});

Deno.test("validate: the signal namespace outside trigger.signal.inputs fails", async () => {
  const results = await signalTriggerResults(signalTriggerWorkflow({
    trigger: { key: "pr-opened" },
    modelArgs: { title: "${{ signal.payload.title }}" },
  }));
  assertEquals(results.length, 1, JSON.stringify(results));
  assertStringIncludes(results[0].name, "Signal expression at");
});

Deno.test("Workflow: a signal trigger refuses a key that is not a wait key and a scope that is an expression", () => {
  const parse = (signal: Record<string, unknown>) =>
    Workflow.fromData(
      {
        id: crypto.randomUUID(),
        name: "bad-trigger",
        trigger: { signal },
        jobs: [{
          name: "main",
          steps: [{
            name: "build",
            task: {
              type: "model_method",
              modelIdOrName: "m",
              methodName: "run",
            },
          }],
        }],
      } as unknown as Parameters<typeof Workflow.fromData>[0],
    );
  assertEquals(
    parse({ key: "pr-opened", scope: "pr", inputs: { a: 1 } }).signalTrigger,
    { key: "pr-opened", scope: "pr", inputs: { a: 1 } },
  );
  for (
    const signal of [
      { key: "has space" },
      { key: "pr-opened", scope: "${{ inputs.pr }}" },
      { key: "pr-opened", extra: true },
    ]
  ) {
    let threw = false;
    try {
      parse(signal);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, JSON.stringify(signal));
  }
});

Deno.test("validate: an unknown task key is a warning naming its path, and the workflow still passes", async () => {
  const workflow = Workflow.fromData({
    id: crypto.randomUUID(),
    name: "ignored-task-keys",
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: {
          type: "behavior",
          behavior: "probe-shell",
          methodName: "execute",
          tags: { team: "alpha" },
          bogusKey: 1,
        },
      }],
    }],
  } as unknown as WorkflowInput);

  const results = await service.validate(workflow);
  const ignored = results.filter((r) =>
    r.name === "Task keys for 's' in job 'main'"
  );

  assertEquals(ignored.map((r) => [r.passed, r.warning]), [
    [true, true],
    [true, true],
  ]);
  assertStringIncludes(ignored[0].error ?? "", "jobs[0].steps[0].task.tags");
  assertStringIncludes(ignored[0].error ?? "", "the step runs without it");
  assertStringIncludes(
    ignored[1].error ?? "",
    "jobs[0].steps[0].task.bogusKey",
  );
  assertEquals(results.every((r) => r.passed), true);
});

Deno.test("validate: a workflow whose tasks hold only their own keys has no task key warning", async () => {
  const results = await service.validate(Workflow.fromData({
    id: crypto.randomUUID(),
    name: "clean-task-keys",
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: { type: "behavior", behavior: "probe", methodName: "execute" },
      }],
    }],
  } as unknown as WorkflowInput));
  assertEquals(results.filter((r) => r.name.startsWith("Task keys")), []);
});
