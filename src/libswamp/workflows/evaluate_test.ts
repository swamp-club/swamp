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

import { assertEquals, assertRejects } from "@std/assert";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { ProvenanceMap } from "../../domain/expressions/provenance_map.ts";
import {
  isWorkflowEvaluateAllData,
  workflowEvaluate,
  type WorkflowEvaluateAllData,
  type WorkflowEvaluateDeps,
  type WorkflowEvaluateEvent,
  type WorkflowEvaluateItemData,
} from "./evaluate.ts";
import type { PassEvaluator } from "../../domain/expressions/expression_evaluation_service.ts";
import {
  CelEvaluator,
  prepareExpressionsIn,
} from "../../infrastructure/cel/cel_evaluator.ts";

function passOver(
  evaluate: (expression: string, context: Record<string, unknown>) => unknown,
  evaluateAsync: (
    expression: string,
    context: Record<string, unknown>,
  ) => Promise<unknown> = (expression, context) =>
    Promise.resolve(evaluate(expression, context)),
): WorkflowEvaluateDeps["passEvaluatorFor"] {
  const pass: PassEvaluator = {
    evaluate,
    evaluateAsync,
    validate: () => ({ valid: true }),
    prepare: (content, context) => prepareExpressionsIn(content, context),
  };
  return () => Promise.resolve(pass);
}

function makeWorkflow(overrides?: {
  name?: string;
  id?: string;
}): Workflow {
  return Workflow.fromData({
    id: overrides?.id ?? "00000000-0000-4000-8000-000000000001",
    name: overrides?.name ?? "my-workflow",
    inputs: {},
    jobs: [{
      name: "default",
      steps: [{
        name: "step-1",
        task: {
          type: "model_method",
          modelIdOrName: "test-model",
          methodName: "lookup",
        },
      }],
    }],
  });
}

function makeDeps(
  overrides?: Partial<WorkflowEvaluateDeps>,
): WorkflowEvaluateDeps {
  const workflow = makeWorkflow();

  return {
    findWorkflowById: () => Promise.resolve(workflow),
    findWorkflowByName: () => Promise.resolve(workflow),
    findAllWorkflows: () => Promise.resolve([workflow]),
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {} } as ReturnType<
          WorkflowEvaluateDeps["buildExpressionContext"]
        > extends Promise<infer T> ? T : never,
      ),
    passEvaluatorFor: passOver((expr: string) => expr),
    saveEvaluatedWorkflow: () => Promise.resolve(),
    getEvaluatedPath: (id) =>
      `/tmp/.swamp/workflows-evaluated/workflow-${id}.yaml`,
    ...overrides,
  };
}

Deno.test("workflowEvaluate single workflow yields evaluating then completed", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "my-workflow",
      inputs: {},
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "evaluating" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowEvaluateItemData;
  assertEquals(data.name, "my-workflow");
  assertEquals(typeof data.outputPath, "string");
});

Deno.test("workflowEvaluate single workflow not found yields error", async () => {
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(null),
    findWorkflowById: () => Promise.resolve(null),
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "missing",
      inputs: {},
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[1].kind, "error");
  const error = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "error" }
  >;
  assertEquals(error.error.code, "not_found");
});

Deno.test("workflowEvaluate all workflows yields completed with AllData", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      inputs: {},
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "evaluating" });
  assertEquals(events[1].kind, "completed");
  const completed = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(isWorkflowEvaluateAllData(completed.data), true);
  const data = completed.data as WorkflowEvaluateAllData;
  assertEquals(data.total, 1);
  assertEquals(data.items.length, 1);
});

Deno.test("workflowEvaluate workflow without expressions yields hadExpressions=false", async () => {
  const deps = makeDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "my-workflow",
      inputs: {},
    }),
  );

  const completed = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowEvaluateItemData;
  assertEquals(data.hadExpressions, false);
});

function makeForEachWorkflow(overrides: {
  modelIdOrName: string;
  methodName: string;
  forEachIn: string;
  forEachItem: string;
  stepName: string;
  inputs?: Record<string, unknown>;
}): Workflow {
  return Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000002",
    name: "foreach-workflow",
    inputs: {},
    jobs: [{
      name: "default",
      steps: [{
        name: overrides.stepName,
        forEach: {
          item: overrides.forEachItem,
          in: overrides.forEachIn,
        },
        task: {
          type: "model_method",
          modelIdOrName: overrides.modelIdOrName,
          methodName: overrides.methodName,
          ...(overrides.inputs ? { inputs: overrides.inputs } : {}),
        },
      }],
    }],
  });
}

// deno-lint-ignore no-explicit-any
function contextAwareEvaluateCel(expr: string, ctx?: any): unknown {
  const parts = expr.trim().split(".");
  // deno-lint-ignore no-explicit-any
  let value: any = ctx;
  for (const part of parts) {
    if (value == null) return expr;
    value = value[part];
  }
  return value ?? expr;
}

function makeForEachDeps(
  workflow: Workflow,
  overrides?: Partial<WorkflowEvaluateDeps>,
): WorkflowEvaluateDeps {
  return {
    findWorkflowById: () => Promise.resolve(workflow),
    findWorkflowByName: () => Promise.resolve(workflow),
    findAllWorkflows: () => Promise.resolve([workflow]),
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {} } as ReturnType<
          WorkflowEvaluateDeps["buildExpressionContext"]
        > extends Promise<infer T> ? T : never,
      ),
    passEvaluatorFor: passOver(contextAwareEvaluateCel),
    saveEvaluatedWorkflow: () => Promise.resolve(),
    getEvaluatedPath: (id) =>
      `/tmp/.swamp/workflows-evaluated/workflow-${id}.yaml`,
    ...overrides,
  };
}

async function evaluateForEachWorkflow(
  workflow: Workflow,
  overrides?: Partial<WorkflowEvaluateDeps>,
): Promise<WorkflowEvaluateItemData> {
  const deps = makeForEachDeps(workflow, overrides);
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "foreach-workflow",
      inputs: {},
    }),
  );
  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  return completed.data as WorkflowEvaluateItemData;
}

interface ModelMethodTaskData {
  type: "model_method";
  modelIdOrName: string;
  methodName: string;
  inputs?: Record<string, unknown>;
}

function asModelMethodTask(
  // deno-lint-ignore no-explicit-any
  task: any,
): ModelMethodTaskData {
  return task as ModelMethodTaskData;
}

Deno.test("forEach: resolves self.* in modelIdOrName", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "${{ self.region }}",
    methodName: "lookup",
    forEachIn: "${{ items }}",
    forEachItem: "region",
    stepName: "step-${{ self.region }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["us-east-1", "eu-west-1"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  assertEquals(data.forEachExpanded, true);
  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(asModelMethodTask(steps[0].task).modelIdOrName, "us-east-1");
  assertEquals(asModelMethodTask(steps[1].task).modelIdOrName, "eu-west-1");
});

Deno.test("forEach: resolves interpolated self.* in modelIdOrName", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "aws-alarms-${{ self.region }}",
    methodName: "get_summary",
    forEachIn: "${{ items }}",
    forEachItem: "region",
    stepName: "step-${{ self.region }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["us-east-1", "eu-west-1"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(
    asModelMethodTask(steps[0].task).modelIdOrName,
    "aws-alarms-us-east-1",
  );
  assertEquals(
    asModelMethodTask(steps[1].task).modelIdOrName,
    "aws-alarms-eu-west-1",
  );
});

Deno.test("forEach: resolves self.* in methodName", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "my-model",
    methodName: "${{ self.method }}",
    forEachIn: "${{ items }}",
    forEachItem: "method",
    stepName: "step-${{ self.method }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["validate", "transform"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(asModelMethodTask(steps[0].task).methodName, "validate");
  assertEquals(asModelMethodTask(steps[1].task).methodName, "transform");
});

Deno.test("forEach: leaves vault expressions in modelIdOrName unresolved", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "${{ vault.get('model-name') }}",
    methodName: "lookup",
    forEachIn: "${{ items }}",
    forEachItem: "region",
    stepName: "step-${{ self.region }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["us-east-1"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(
    asModelMethodTask(steps[0].task).modelIdOrName,
    "${{ vault.get('model-name') }}",
  );
});

Deno.test("forEach: resolves self.* in modelIdOrName with object iteration", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "device-${{ self.entry.key }}",
    methodName: "scan",
    forEachIn: "${{ items }}",
    forEachItem: "entry",
    stepName: "step-${{ self.entry.key }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: { alpha: "a-config", beta: "b-config" },
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(asModelMethodTask(steps[0].task).modelIdOrName, "device-alpha");
  assertEquals(asModelMethodTask(steps[1].task).modelIdOrName, "device-beta");
});

function makeForEachWorkflowTask(overrides: {
  workflowIdOrName: string;
  stepName: string;
  forEachIn: string;
  forEachItem: string;
  inputs?: Record<string, unknown>;
}): Workflow {
  return Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000003",
    name: "foreach-workflow",
    inputs: {},
    jobs: [{
      name: "default",
      steps: [{
        name: overrides.stepName,
        forEach: {
          item: overrides.forEachItem,
          in: overrides.forEachIn,
        },
        task: {
          type: "workflow",
          workflowIdOrName: overrides.workflowIdOrName,
          ...(overrides.inputs ? { inputs: overrides.inputs } : {}),
        },
      }],
    }],
  });
}

interface WorkflowTaskData {
  type: "workflow";
  workflowIdOrName: string;
  inputs?: Record<string, unknown>;
}

function asWorkflowTask(
  // deno-lint-ignore no-explicit-any
  task: any,
): WorkflowTaskData {
  return task as WorkflowTaskData;
}

Deno.test("forEach: resolves self.* in workflowIdOrName (workflow task)", async () => {
  const workflow = makeForEachWorkflowTask({
    workflowIdOrName: "${{ self.item.implementation.workflowIdOrName }}",
    stepName: "apply-${{ self.item.host }}",
    forEachIn: "${{ items }}",
    forEachItem: "item",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: [
            {
              host: "gitea",
              implementation: { workflowIdOrName: "lab-capability-ssh" },
            },
            {
              host: "bao",
              implementation: { workflowIdOrName: "lab-capability-vault" },
            },
          ],
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(
    asWorkflowTask(steps[0].task).workflowIdOrName,
    "lab-capability-ssh",
  );
  assertEquals(
    asWorkflowTask(steps[1].task).workflowIdOrName,
    "lab-capability-vault",
  );
});

Deno.test("forEach: resolves all expressions in a multi-expression step name", async () => {
  const workflow = makeForEachWorkflowTask({
    workflowIdOrName: "${{ self.item.implementation.workflowIdOrName }}",
    stepName: "apply-${{ self.item.host }}-${{ self.item.capability }}",
    forEachIn: "${{ items }}",
    forEachItem: "item",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: [
            {
              host: "gitea",
              capability: "ssh",
              implementation: { workflowIdOrName: "lab-capability-ssh" },
            },
          ],
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(steps[0].name, "apply-gitea-ssh");
});

Deno.test("forEach: leaves vault expressions in workflowIdOrName unresolved", async () => {
  const workflow = makeForEachWorkflowTask({
    workflowIdOrName: '${{ vault.get("which-workflow") }}',
    stepName: "apply-${{ self.item.host }}",
    forEachIn: "${{ items }}",
    forEachItem: "item",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: [{ host: "gitea" }],
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(
    asWorkflowTask(steps[0].task).workflowIdOrName,
    '${{ vault.get("which-workflow") }}',
  );
});

Deno.test("forEach: resolves self.* in modelName (model task parity)", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000004",
    name: "foreach-workflow",
    inputs: {},
    jobs: [{
      name: "default",
      steps: [{
        name: "scan-${{ self.region }}",
        forEach: { item: "region", in: "${{ items }}" },
        task: {
          type: "model_method",
          modelType: "@acme/scanner",
          modelName: "scanner-${{ self.region }}",
          methodName: "scan",
        },
      }],
    }],
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["us-east-1", "eu-west-1"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  // deno-lint-ignore no-explicit-any
  assertEquals((steps[0].task as any).modelName, "scanner-us-east-1");
  // deno-lint-ignore no-explicit-any
  assertEquals((steps[1].task as any).modelName, "scanner-eu-west-1");
});

Deno.test("forEach: resolves self.* in target", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000010",
    name: "foreach-target",
    inputs: {},
    jobs: [{
      name: "collect",
      steps: [{
        name: "collect-${{ self.worker }}",
        forEach: { item: "worker", in: "${{ items }}" },
        target: "${{ self.worker }}",
        task: {
          type: "model_method",
          modelIdOrName: "inventory",
          methodName: "sync",
        },
      }],
    }],
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["worker-01", "worker-02"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  assertEquals(data.forEachExpanded, true);
  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(steps[0].name, "collect-worker-01");
  assertEquals(steps[0].target, "worker-01");
  assertEquals(steps[1].name, "collect-worker-02");
  assertEquals(steps[1].target, "worker-02");
});

Deno.test("forEach: resolves self.* in labels", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000011",
    name: "foreach-labels",
    inputs: {},
    jobs: [{
      name: "deploy",
      steps: [{
        name: "deploy-${{ self.env }}",
        forEach: { item: "env", in: "${{ items }}" },
        labels: { environment: "${{ self.env }}" },
        task: {
          type: "model_method",
          modelIdOrName: "app",
          methodName: "deploy",
        },
      }],
    }],
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["staging", "production"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  assertEquals(data.forEachExpanded, true);
  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(steps[0].labels, { environment: "staging" });
  assertEquals(steps[1].labels, { environment: "production" });
});

Deno.test("forEach: resolves self.* in platform", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000012",
    name: "foreach-platform",
    inputs: {},
    jobs: [{
      name: "build",
      steps: [{
        name: "build-${{ self.arch }}",
        forEach: { item: "arch", in: "${{ items }}" },
        platform: "${{ self.arch }}",
        task: {
          type: "model_method",
          modelIdOrName: "builder",
          methodName: "compile",
        },
      }],
    }],
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: ["linux/amd64", "linux/arm64"],
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  assertEquals(data.forEachExpanded, true);
  const steps = data.jobs![0].steps;
  assertEquals(steps.length, 2);
  assertEquals(steps[0].platform, "linux/amd64");
  assertEquals(steps[1].platform, "linux/arm64");
});

Deno.test("evaluate: guard expressions remain as strings (not resolved to booleans)", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000020",
    name: "guarded-workflow",
    inputs: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop"], default: "start" },
      },
      required: ["action"],
    },
    jobs: [{
      name: "main",
      steps: [
        {
          name: "on-branch",
          guard: '${{ inputs.action != "start" }}',
          task: { type: "assert", expr: "true", message: "on-branch ran" },
        },
        {
          name: "off-branch",
          guard: '${{ inputs.action != "stop" }}',
          task: { type: "assert", expr: "true", message: "off-branch ran" },
        },
      ],
    }],
  });

  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
    passEvaluatorFor: passOver((expr: string, ctx?: unknown) => {
      const context = ctx as Record<string, Record<string, unknown>>;
      if (expr === 'inputs.action != "start"') {
        return context?.inputs?.action !== "start";
      }
      if (expr === 'inputs.action != "stop"') {
        return context?.inputs?.action !== "stop";
      }
      return expr;
    }),
  });

  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "guarded-workflow",
      inputs: { action: "start" },
    }),
  );

  assertEquals(events[events.length - 1].kind, "completed");
  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowEvaluateItemData;
  const steps = data.jobs![0].steps;
  assertEquals(typeof steps[0].guard, "string");
  assertEquals(steps[0].guard, '${{ inputs.action != "start" }}');
  assertEquals(typeof steps[1].guard, "string");
  assertEquals(steps[1].guard, '${{ inputs.action != "stop" }}');
});

function sharedGuardWorkflow(forEach: boolean): Workflow {
  const shared = "${{ !inputs.apply }}";
  return Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000021",
    name: "shared-guard",
    inputs: {
      type: "object",
      properties: {
        apply: { type: "boolean", default: false },
        regions: { type: "array", default: ["a", "b"] },
      },
    },
    jobs: [{
      name: "main",
      steps: [
        {
          name: "deploy",
          guard: shared,
          ...(forEach
            ? { forEach: { item: "region", in: "${{ inputs.regions }}" } }
            : {}),
          task: { type: "assert", expr: "true", message: "deployed" },
        },
        {
          name: "report",
          task: {
            type: "model_method",
            modelIdOrName: "reporter",
            methodName: "run",
            inputs: { dryRun: shared },
          },
        },
      ],
    }],
  });
}

for (const forEach of [true, false]) {
  for (const apply of [false, true]) {
    Deno.test(`evaluate: a guard keeps its text when the same expression is evaluated in a task input (forEach ${forEach}, apply ${apply})`, async () => {
      const workflow = sharedGuardWorkflow(forEach);
      const deps = makeDeps({
        findWorkflowByName: () => Promise.resolve(workflow),
        findWorkflowById: () => Promise.resolve(workflow),
        passEvaluatorFor: passOver((expr: string, ctx?: unknown) => {
          const inputs = (ctx as { inputs: Record<string, unknown> }).inputs;
          if (expr === "!inputs.apply") return !inputs.apply;
          if (expr === "inputs.regions") return inputs.regions;
          return expr;
        }),
      });

      const events = await collect<WorkflowEvaluateEvent>(
        workflowEvaluate(createLibSwampContext(), deps, {
          workflowIdOrName: "shared-guard",
          inputs: { apply },
        }),
      );

      const completed = events[events.length - 1] as Extract<
        WorkflowEvaluateEvent,
        { kind: "completed" }
      >;
      assertEquals(completed.kind, "completed");
      const steps = (completed.data as WorkflowEvaluateItemData).jobs![0]
        .steps;
      const deploySteps = steps.slice(0, -1);
      assertEquals(
        deploySteps.map((step) => step.name),
        forEach ? ["deploy-a", "deploy-b"] : ["deploy"],
      );
      for (const step of deploySteps) {
        assertEquals(step.guard, "${{ !inputs.apply }}");
      }
      assertEquals(
        (steps[steps.length - 1].task as { inputs: unknown }).inputs,
        { dryRun: !apply },
      );
    });
  }
}

async function evaluateSteps(workflow: Workflow) {
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: workflow.name,
      inputs: { name: "picked" },
    }),
  );
  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  return (completed.data as WorkflowEvaluateItemData).jobs![0].steps;
}

Deno.test("evaluate: task targets defer by the same rule as a workflow run", async () => {
  // The evaluated cache feeds --last-evaluated, so it must leave the same
  // targets raw as the run path does. The identity CEL stub turns an
  // evaluated expression into its bare CEL text.
  const dataTarget =
    "${{ data.latest('driver', 'next').?attributes.?workflow.orValue('a') }}";
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000030",
    name: "deferred-targets",
    // Shares the data target's text and is evaluated eagerly, so without
    // path-scoped substitution its value would overwrite the deferred target.
    description: dataTarget,
    inputs: {
      type: "object",
      properties: { name: { type: "string", default: "picked" } },
    },
    jobs: [{
      name: "main",
      steps: [
        {
          name: "data-target",
          task: { type: "workflow", workflowIdOrName: dataTarget },
        },
        {
          name: "guarded-target",
          guard: "${{ true }}",
          task: { type: "workflow", workflowIdOrName: "${{ inputs.name }}" },
        },
        {
          name: "plain-target",
          task: { type: "workflow", workflowIdOrName: "${{ inputs.name }}" },
        },
      ],
    }],
  });

  const steps = await evaluateSteps(workflow);
  const targetOf = (index: number) =>
    (steps[index].task as { workflowIdOrName: string }).workflowIdOrName;
  assertEquals(targetOf(0), dataTarget);
  assertEquals(targetOf(1), "${{ inputs.name }}");
  assertEquals(targetOf(2), "inputs.name");
});

Deno.test("evaluate: text deferred to step time keeps its text when the same expression is evaluated in another field", async () => {
  const shared = "${{ data.latest('w1', 'main').attributes.v }}";
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000032",
    name: "shared-step-output",
    description: shared,
    inputs: {},
    jobs: [{
      name: "main",
      steps: [
        {
          name: "w2",
          task: {
            type: "model_method",
            modelType: "@acme/reader",
            modelName: "reader",
            methodName: "run",
            inputs: { v: shared },
            globalArgs: { v: shared },
          },
        },
        {
          name: "check",
          task: { type: "assert", expr: "true", message: `got ${shared}` },
        },
      ],
    }],
  });
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
    // stands in for the previous run's record, read at evaluate time
    passEvaluatorFor: passOver(() => "stale"),
  });

  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "shared-step-output",
      inputs: {},
    }),
  );

  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  const steps = (completed.data as WorkflowEvaluateItemData).jobs![0].steps;
  const task = steps[0].task as { inputs?: unknown; globalArgs?: unknown };
  assertEquals(task.inputs, { v: shared });
  assertEquals(task.globalArgs, { v: shared });
  assertEquals(
    (steps[1].task as { message?: unknown }).message,
    `got ${shared}`,
  );
});

Deno.test("evaluate: steps.* references stay raw", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000031",
    name: "steps-namespace",
    inputs: {},
    jobs: [{
      name: "main",
      steps: [
        {
          name: "write",
          task: {
            type: "model_method",
            modelIdOrName: "writer",
            methodName: "run",
          },
        },
        {
          name: "consume",
          task: {
            type: "model_method",
            modelIdOrName: "consumer",
            methodName: "run",
            inputs: { status: "${{ steps.write.status }}" },
          },
        },
      ],
    }],
  });

  const steps = await evaluateSteps(workflow);
  assertEquals(
    (steps[1].task as { inputs: Record<string, unknown> }).inputs.status,
    "${{ steps.write.status }}",
  );
});

Deno.test("evaluate: clock reads stay raw so a --last-evaluated replay reads the clock again", async () => {
  const sinceInput = "${{ (now() - duration('72h')).format('%Y-%m-%d') }}";
  const mixedInput = "${{ inputs.name + ' at ' + now().format('%T') }}";
  const stepName = "probe-${{ now().format('%F') }}";
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000041",
    name: "clock-reads",
    inputs: {},
    jobs: [{
      name: "main",
      steps: [{
        name: "probe",
        guard: "${{ now().getHours() > 25 }}",
        task: {
          type: "model_method",
          modelIdOrName: "reader",
          methodName: "run",
          inputs: { since: sinceInput, mixed: mixedInput, label: stepName },
        },
      }],
    }],
  });
  const evaluator = new CelEvaluator();
  const seen: string[] = [];
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
    passEvaluatorFor: passOver((expr, ctx) => {
      seen.push(expr);
      return evaluator.evaluate(expr, ctx);
    }),
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: workflow.name,
      inputs: { name: "picked" },
    }),
  );
  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  const step = (completed.data as WorkflowEvaluateItemData).jobs![0].steps[0];
  assertEquals(
    (step.task as { inputs: Record<string, unknown> }).inputs,
    { since: sinceInput, mixed: mixedInput, label: stepName },
  );
  assertEquals(step.guard, "${{ now().getHours() > 25 }}");
  assertEquals(seen.filter((expr) => expr.includes("now(")), []);
});

Deno.test("evaluate: a forEach whose items read the clock is left for run-time expansion", async () => {
  const clockIn = "${{ [now().format('%F'), 'fixed'] }}";
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000042",
    name: "clock-foreach",
    inputs: {},
    jobs: [{
      name: "main",
      steps: [
        {
          name: "per-${{ self.day }}",
          forEach: { item: "day", in: clockIn },
          task: {
            type: "model_method",
            modelIdOrName: "reader",
            methodName: "run",
            inputs: { day: "${{ self.day }}" },
          },
        },
        {
          name: "plain-${{ self.n }}",
          forEach: { item: "n", in: "${{ ['a', 'b'] }}" },
          task: {
            type: "model_method",
            modelIdOrName: "reader",
            methodName: "run",
            inputs: { n: "${{ self.n }}" },
          },
        },
      ],
    }],
  });
  const evaluator = new CelEvaluator();
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
    passEvaluatorFor: passOver(
      (expr, ctx) => evaluator.evaluate(expr, ctx),
      (expr, ctx) => evaluator.evaluateAsync(expr, ctx),
    ),
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: workflow.name,
      inputs: {},
    }),
  );
  const completed = events[events.length - 1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  const steps = (completed.data as WorkflowEvaluateItemData).jobs![0].steps;
  assertEquals(steps.map((step) => step.name), [
    "per-${{ self.day }}",
    "plain-a",
    "plain-b",
  ]);
  assertEquals(steps[0].forEach, { item: "day", in: clockIn });
  assertEquals(
    (steps[0].task as { inputs: Record<string, unknown> }).inputs,
    { day: "${{ self.day }}" },
  );
});

Deno.test("evaluate: string boolean inputs are coerced to native booleans", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000021",
    name: "bool-input-workflow",
    inputs: {
      type: "object",
      properties: {
        dryRun: { type: "boolean", default: false },
      },
    },
    jobs: [{
      name: "main",
      steps: [{
        name: "check",
        task: { type: "assert", expr: "true", message: "check ran" },
      }],
    }],
  });

  let capturedInputs: Record<string, unknown> | undefined;

  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    findWorkflowById: () => Promise.resolve(workflow),
    buildExpressionContext: () => {
      const ctx = { model: {}, env: {}, inputs: {} } as ReturnType<
        WorkflowEvaluateDeps["buildExpressionContext"]
      > extends Promise<infer T> ? T : never;
      return Promise.resolve(
        new Proxy(ctx, {
          set(target, prop, value) {
            if (prop === "inputs") {
              capturedInputs = value as Record<string, unknown>;
            }
            // deno-lint-ignore no-explicit-any
            (target as any)[prop] = value;
            return true;
          },
        }),
      );
    },
  });

  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "bool-input-workflow",
      inputs: { dryRun: "true" },
    }),
  );

  assertEquals(events[events.length - 1].kind, "completed");
  assertEquals(capturedInputs?.dryRun, true);
});

Deno.test("isWorkflowEvaluateAllData: returns true for AllData, false for ItemData", () => {
  const allData: WorkflowEvaluateAllData = {
    items: [],
    total: 0,
    evaluated: 0,
  };
  assertEquals(isWorkflowEvaluateAllData(allData), true);

  const itemData: WorkflowEvaluateItemData = {
    id: "test",
    name: "test",
    hadExpressions: false,
  };
  assertEquals(isWorkflowEvaluateAllData(itemData), false);
});

function makeCollidingDeps(): {
  deps: WorkflowEvaluateDeps;
  target: Workflow;
  impostor: Workflow;
  saved: string[];
} {
  const target = makeWorkflow({
    id: crypto.randomUUID(),
    name: "target-workflow",
  });
  const impostor = makeWorkflow({ id: crypto.randomUUID(), name: target.id });
  const workflows = [target, impostor];
  const saved: string[] = [];
  return {
    target,
    impostor,
    saved,
    deps: makeDeps({
      findWorkflowByName: (name) =>
        Promise.resolve(workflows.find((w) => w.name === name) ?? null),
      findWorkflowById: (id) =>
        Promise.resolve(workflows.find((w) => w.id === id) ?? null),
      saveEvaluatedWorkflow: (workflow) => {
        saved.push(workflow.id);
        return Promise.resolve();
      },
    }),
  };
}

Deno.test("workflowEvaluate: byId evaluates the workflow whose id matches, not one named with that id", async () => {
  const { deps, target, saved } = makeCollidingDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: target.id,
      inputs: {},
      byId: true,
    }),
  );

  const last = events.at(-1);
  assertEquals(last?.kind, "completed");
  if (last?.kind === "completed") {
    assertEquals((last.data as WorkflowEvaluateItemData).name, target.name);
  }
  assertEquals(saved, [target.id]);
});

Deno.test("workflowEvaluate: without byId a workflow named with the id wins", async () => {
  const { deps, target, impostor, saved } = makeCollidingDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: target.id,
      inputs: {},
    }),
  );

  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(saved, [impostor.id]);
});

Deno.test("workflowEvaluate: byId does not fall back to a name lookup", async () => {
  const { deps, saved } = makeCollidingDeps();
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "target-workflow",
      inputs: {},
      byId: true,
    }),
  );

  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "not_found");
  }
  assertEquals(saved, []);
});

Deno.test("workflowEvaluate all with include evaluates only accepted workflows", async () => {
  const keep = makeWorkflow({ name: "keep" });
  const skip = makeWorkflow({
    name: "skip",
    id: "00000000-0000-4000-8000-000000000002",
  });
  const saved: string[] = [];
  const deps = makeDeps({
    findAllWorkflows: () => Promise.resolve([keep, skip]),
    saveEvaluatedWorkflow: (workflow) => {
      saved.push(workflow.name);
      return Promise.resolve();
    },
  });

  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      inputs: {},
      include: (workflow) => workflow.name === "keep",
    }),
  );

  const completed = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowEvaluateAllData;
  assertEquals(data.items.map((i) => i.name), ["keep"]);
  assertEquals(data.total, 1);
  assertEquals(saved, ["keep"]);
});

Deno.test("forEach: resolves self._index in the step name and task fields (swamp-club#2348)", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "processor-${{ self._index }}",
    methodName: "run",
    forEachIn: "${{ items }}",
    forEachItem: "file",
    stepName: "process-${{ self._index }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        { model: {}, env: {}, self: {}, items: ["src/a.ts", "src/b/c.ts"] } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(steps.map((s) => s.name), ["process-0", "process-1"]);
  assertEquals(
    steps.map((s) => asModelMethodTask(s.task).modelIdOrName),
    ["processor-0", "processor-1"],
  );
});

Deno.test("forEach: resolves self._index in object iteration (swamp-club#2348)", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "device-${{ self._index }}",
    methodName: "scan",
    forEachIn: "${{ items }}",
    forEachItem: "entry",
    stepName: "step-${{ self.entry.key }}",
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: { alpha: "a-config", beta: "b-config" },
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  const steps = data.jobs![0].steps;
  assertEquals(
    steps.map((s) => asModelMethodTask(s.task).modelIdOrName),
    ["device-0", "device-1"],
  );
});

Deno.test("forEach: a control character in an item value is escaped in the evaluated step name instead of failing the schema (swamp-club#3027)", async () => {
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000027",
    name: "foreach-control-char",
    inputs: {},
    jobs: [{
      name: "deploy",
      steps: [{
        name: "deploy-${{ self.host }}",
        forEach: { item: "host", in: "${{ items }}" },
        task: {
          type: "model_method",
          modelIdOrName: "infra",
          methodName: "create",
        },
      }],
    }],
  });

  const data = await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(
        {
          model: {},
          env: {},
          self: {},
          items: ["a\nb", "ok"],
        } as // deno-lint-ignore no-explicit-any
        any,
      ),
  });

  assertEquals(data.forEachExpanded, true);
  const steps = data.jobs![0].steps;
  assertEquals(steps.map((s) => s.name), ["deploy-a\\x0ab", "deploy-ok"]);
});

type EvaluateContext = ReturnType<
  WorkflowEvaluateDeps["buildExpressionContext"]
> extends Promise<infer T> ? T : never;

function preparingContext(log: string[], extra?: Record<string, unknown>) {
  return {
    model: {},
    env: {},
    ...extra,
    data: {
      prepare: (expression: string) => {
        log.push(`prepare:${expression}`);
        return Promise.resolve();
      },
    },
  } as unknown as EvaluateContext;
}

Deno.test("workflowEvaluate: prepares each expression before evaluating it synchronously", async () => {
  const cel = 'model["vpc"].resource.state.main.attributes.vpcId';
  const workflow = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000003",
    name: "reads-vpc",
    inputs: {},
    jobs: [{
      name: "default",
      steps: [{
        name: "step-1",
        task: {
          type: "model_method",
          modelIdOrName: "consumer",
          methodName: "run",
          inputs: { vpcId: `\${{ ${cel} }}` },
        },
      }],
    }],
  });
  const log: string[] = [];
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    buildExpressionContext: () => Promise.resolve(preparingContext(log)),
    passEvaluatorFor: passOver((expr: string) => {
      log.push(`eval:${expr}`);
      return "vpc-0abc123";
    }),
  });
  await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "reads-vpc",
      inputs: {},
    }),
  );
  assertEquals(log, [`prepare:${cel}`, `eval:${cel}`]);
});

Deno.test("forEach: prepares each of the step's expressions once before resolving the items", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "${{ self.env }}",
    methodName: "run",
    forEachIn: '${{ ["a", "b"] }}',
    forEachItem: "env",
    stepName: "deploy-${{ self.env }}",
  });
  const log: string[] = [];
  await evaluateForEachWorkflow(workflow, {
    buildExpressionContext: () =>
      Promise.resolve(preparingContext(log, { self: {} })),
    passEvaluatorFor: passOver(
      (expr: string, ctx?: unknown) => {
        log.push(`eval:${expr}`);
        return contextAwareEvaluateCel(expr, ctx);
      },
      () => Promise.resolve(["a", "b"]),
    ),
  });
  // Once for the expression the step's name and target share, before
  // either item is resolved — not once per item or per occurrence.
  assertEquals(log, [
    "prepare:self.env",
    "eval:self.env",
    "eval:self.env",
  ]);
});

Deno.test("workflowEvaluate: the cache records the inputs it was evaluated with (swamp-club#3583)", async () => {
  const recorded: unknown[] = [];
  const deps = makeDeps({
    saveEvaluatedWorkflow: (
      _workflow,
      _provenance,
      _authored,
      _references,
      evaluatedInputs,
    ) => {
      recorded.push(evaluatedInputs);
      return Promise.resolve();
    },
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "my-workflow",
      inputs: { target: "scratch" },
    }),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(recorded, [{
    inputs: { target: "scratch" },
    provenance: ProvenanceMap.authored().withWholeData("target"),
  }]);
});

Deno.test("workflowEvaluate: the cache records schema defaults, with no expressions and no inputs too (swamp-club#3583)", async () => {
  // A fresh run records its defaults, so the cache must too, or a replay
  // would run without them and supersede on a different set.
  const workflow = Workflow.fromData({
    ...makeWorkflow().toData(),
    name: "defaults-only",
    inputs: {
      properties: { region: { type: "string", default: "us-east-1" } },
    },
    jobs: [{
      name: "main",
      steps: [{
        name: "s",
        task: { type: "model_method", modelIdOrName: "m", methodName: "run" },
      }],
    }],
  });
  const recorded: unknown[] = [];
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(workflow),
    saveEvaluatedWorkflow: (_w, _p, _a, _r, inputs) => {
      recorded.push(inputs);
      return Promise.resolve();
    },
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "defaults-only",
      inputs: {},
    }),
  );
  assertEquals(events.at(-1)?.kind, "completed");
  assertEquals(recorded, [{
    inputs: { region: "us-east-1" },
    provenance: ProvenanceMap.authored(),
  }]);
});

for (const all of [false, true]) {
  Deno.test(`workflowEvaluate: validates coerced inputs before saving (${all ? "all" : "single"})`, async () => {
    const workflow = Workflow.fromData({
      ...makeWorkflow().toData(),
      inputs: {
        properties: {
          n: { type: "integer" },
          cfg: { type: "object" },
          enabled: { type: "boolean", default: false },
        },
        required: ["n", "cfg", "enabled"],
      },
    });
    const saved: unknown[] = [];
    const deps = makeDeps({
      findWorkflowByName: () => Promise.resolve(workflow),
      findAllWorkflows: () => Promise.resolve([workflow]),
      saveEvaluatedWorkflow: (_w, _p, _a, _r, inputs) => {
        saved.push(inputs);
        return Promise.resolve();
      },
    });
    const evaluate = (inputs: Record<string, unknown>) =>
      collect(workflowEvaluate(createLibSwampContext(), deps, {
        workflowIdOrName: all ? undefined : workflow.name,
        inputs,
      }));
    const events = await evaluate({ n: "3", cfg: '{"a":1}' });
    assertEquals(events.at(-1)?.kind, "completed");
    // the caller's object is data whole: no schema property describes its keys
    assertEquals(saved, [{
      inputs: { n: 3, cfg: { a: 1 }, enabled: false },
      provenance: ProvenanceMap.authored().withWholeData("n").withWholeData(
        "cfg",
      ),
    }]);

    for (const inputs of [{}, { n: "bad", cfg: "{}" }]) {
      const error = await assertRejects(
        () => evaluate(inputs),
        Error,
        "Input validation failed",
      );
      assertEquals(
        (error as { code?: string }).code,
        "input_validation_failed",
      );
    }
    assertEquals(saved.length, 1);
  });
}

Deno.test("forEach: object items under a plain step name expand with the index as the suffix, as the run path names them (typed-secrets 4.4)", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "consumer",
    methodName: "run",
    forEachIn: "${{ rows }}",
    forEachItem: "row",
    stepName: "deploy",
    inputs: { host: "${{ self.row.host }}" },
  });
  const data = await evaluateForEachWorkflow(workflow, {
    passEvaluatorFor: passOver(
      contextAwareEvaluateCel,
      () => Promise.resolve([{ host: "a" }, { host: "b" }]),
    ),
  });
  assertEquals(data.jobs![0].steps.map((s) => s.name), [
    "deploy-0",
    "deploy-1",
  ]);
  assertEquals(
    data.jobs![0].steps.map((s) =>
      (s.task as { inputs?: { host: string } }).inputs?.host
    ),
    ["a", "b"],
  );
});

Deno.test("forEach: a step name whose expression fails to evaluate keeps the raw name with the index as the suffix, not the item's text (typed-secrets 4.4)", async () => {
  const workflow = makeForEachWorkflow({
    modelIdOrName: "consumer",
    methodName: "run",
    forEachIn: '${{ ["x", "y"] }}',
    forEachItem: "env",
    stepName: "deploy-${{ self.env.missing() }}",
  });
  const data = await evaluateForEachWorkflow(workflow, {
    passEvaluatorFor: passOver(
      (expr: string, ctx?: unknown) => {
        if (expr === "self.env.missing()") throw new Error("no such function");
        return contextAwareEvaluateCel(expr, ctx);
      },
      () => Promise.resolve(["x", "y"]),
    ),
  });
  assertEquals(data.jobs![0].steps.map((s) => s.name), [
    "deploy-${{ self.env.missing() }}-0",
    "deploy-${{ self.env.missing() }}-1",
  ]);
});

Deno.test("workflowEvaluate: persist leaves a rejected workflow unsaved, with and without inputs (swamp-club#3940)", async () => {
  const saved: unknown[] = [];
  const deps = makeDeps({
    saveEvaluatedWorkflow: (...args) => {
      saved.push(args);
      return Promise.resolve();
    },
  });
  const seen: string[] = [];
  const persist = ({ name }: { name: string }) => {
    seen.push(name);
    return false;
  };

  for (const inputs of [{}, { msg: "planted" }]) {
    const events = await collect<WorkflowEvaluateEvent>(
      workflowEvaluate(createLibSwampContext(), deps, {
        workflowIdOrName: "my-workflow",
        inputs,
        persist,
      }),
    );
    const completed = events[1] as Extract<
      WorkflowEvaluateEvent,
      { kind: "completed" }
    >;
    const data = completed.data as WorkflowEvaluateItemData;
    assertEquals(data.saved, false);
    assertEquals(data.outputPath, undefined);
  }

  const all = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, { inputs: {}, persist }),
  );
  const completed = all[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  const data = completed.data as WorkflowEvaluateAllData;
  assertEquals(data.items.map((i) => i.saved), [false]);
  assertEquals(seen, ["my-workflow", "my-workflow", "my-workflow"]);
  assertEquals(saved, []);

  await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "my-workflow",
      inputs: { msg: "chosen" },
      persist: () => true,
    }),
  );
  assertEquals(saved.length, 1);
});

Deno.test("workflowEvaluate never evaluates guidance and saves the evaluated workflow without it", async () => {
  const guided = Workflow.fromData({
    id: "00000000-0000-4000-8000-000000000002",
    name: "guided",
    inputs: {},
    guidance: {
      description: "Use when rolling back.",
      body: "Show ${{ inputs.service }} to the member; an unclosed ${{ stays.",
    },
    jobs: [{
      name: "default",
      steps: [{
        name: "step-1",
        task: {
          type: "model_method",
          modelIdOrName: "test-model",
          methodName: "lookup",
        },
      }],
    }],
  });
  const saved: Workflow[] = [];
  const deps = makeDeps({
    findWorkflowByName: () => Promise.resolve(guided),
    passEvaluatorFor: passOver(() => {
      throw new Error("guidance was evaluated");
    }),
    saveEvaluatedWorkflow: (workflow) => {
      saved.push(workflow);
      return Promise.resolve();
    },
  });
  const events = await collect<WorkflowEvaluateEvent>(
    workflowEvaluate(createLibSwampContext(), deps, {
      workflowIdOrName: "guided",
      inputs: {},
    }),
  );

  const completed = events[1] as Extract<
    WorkflowEvaluateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(
    (completed.data as WorkflowEvaluateItemData).hadExpressions,
    false,
  );
  for (const workflow of saved) assertEquals(workflow.guidance, undefined);
});
