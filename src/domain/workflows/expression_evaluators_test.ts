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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  collectWorkflowAuthoredExpressions,
  createTaskTargetDeferral,
  DefinitionExpressionEvaluator,
  findForeignTaskText,
  WorkflowExpressionEvaluator,
} from "./expression_evaluators.ts";
import { Workflow } from "./workflow.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { Definition } from "../definitions/definition.ts";
import { CelEvaluator } from "../../infrastructure/cel/cel_evaluator.ts";
import type { CelExpressionEvaluator } from "../expressions/cel_runtime.ts";
import type { ExpressionContext } from "../expressions/model_resolver.ts";
import { attachSensitiveValues } from "../expressions/sensitive_context.ts";
import { RunSensitiveValues } from "../secrets/mod.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { ProvenanceMap } from "../expressions/provenance_map.ts";

const REF = { vaultName: "v", key: "k" };

function emptyContext(): ExpressionContext {
  return { model: {}, env: {} };
}

// stub that injects errors deterministically, reserved for strict-vs-lenient
// error handling; other cases use the real CelEvaluator
class ThrowingEvaluator implements CelExpressionEvaluator {
  evaluate(): unknown {
    throw new Error("sync stub does not evaluate");
  }
  evaluateAsync(_expr: string): Promise<unknown> {
    return Promise.reject(new Error("forced eval failure"));
  }
  validate(): { valid: boolean } {
    return { valid: true };
  }
}

Deno.test("WorkflowExpressionEvaluator: returns workflow unchanged when no expressions", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "no-expr",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  assertEquals(result.workflow.name, "no-expr");
  assertEquals(result.diagnostics, {
    expressionOccurrences: 0,
    distinctExpressions: 0,
    celEvaluations: 0,
    modelKeys: 0,
    celDurationMs: 0,
    provenanceDurationMs: 0,
  });
});

Deno.test("WorkflowExpressionEvaluator: diagnostics count repeated attempts after provenance gating and before deferral", async () => {
  const repeated = "${{ inputs.value }}";
  const workflow = Workflow.create({
    name: "diagnostics",
    description: repeated,
    jobs: [Job.create({
      name: "j",
      steps: [
        Step.create({
          name: "plain",
          task: StepTask.model("m", "run", {
            value: repeated,
            runtime: "${{ env.X }}",
            injected: "${{ nonexistent.value }}",
          }),
        }),
        Step.create({
          name: "guarded",
          guard: "${{ inputs.guard }}",
          task: StepTask.model(repeated, "run"),
        }),
      ],
    })],
  });
  const cel = new CelEvaluator();
  const calls: string[] = [];
  const evaluator = new WorkflowExpressionEvaluator({
    evaluate: cel.evaluate.bind(cel),
    async evaluateAsync(expression, context) {
      calls.push(expression);
      return await cel.evaluateAsync(expression, context);
    },
  });
  const result = await evaluator.evaluate(
    workflow,
    { ...emptyContext(), inputs: { value: "m", guard: true } },
    "unrestricted",
    ProvenanceMap.fromEntries(["jobs[0].steps[0].task.inputs.injected"], []),
  );
  assertEquals(calls, ["inputs.value", "inputs.value"]);
  assertEquals(result.expressionsEvaluated, 1);
  const { celDurationMs: _cel, provenanceDurationMs: _provenance, ...counts } =
    result.diagnostics;
  assertEquals(counts, {
    expressionOccurrences: 5,
    distinctExpressions: 3,
    celEvaluations: 2,
    modelKeys: 0,
  });
  assertEquals(
    result.workflow.jobs[0].steps[1].task.data,
    StepTask.model(repeated, "run").data,
  );
  assertEquals(
    result.workflow.jobs[0].steps[0].task.data,
    StepTask.model("m", "run", {
      value: "m",
      runtime: "${{ env.X }}",
      injected: "${{ nonexistent.value }}",
    }).data,
  );
});

Deno.test("WorkflowExpressionEvaluator: skips runtime expressions (vault/env)", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "runtime-expr",
    description: "${{ vault.get('v', 'k') }}",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  assertStringIncludes(
    result.workflow.description ?? "",
    "vault.get",
  );
});

Deno.test("WorkflowExpressionEvaluator: skips self.* (forEach variables resolved at runtime)", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "self-expr",
    description: "Run for ${{ self.env }}",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  assertStringIncludes(result.workflow.description ?? "", "self.env");
});

Deno.test("WorkflowExpressionEvaluator: skips run.* (resolved at step execution time)", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "run-expr",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({
            name: "s",
            task: StepTask.model("m", "run", {
              resourceKey: "vms-${{ run.id }}",
              wfName: "${{ run.workflowName }}",
            }),
          }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  const step = result.workflow.jobs[0].steps[0];
  const inputs =
    (("inputs" in step.task.data ? step.task.data.inputs : {}) ?? {}) as Record<
      string,
      unknown
    >;
  assertEquals(inputs["resourceKey"], "vms-${{ run.id }}");
  assertEquals(inputs["wfName"], "${{ run.workflowName }}");
});

Deno.test("WorkflowExpressionEvaluator: skips bare workflowRunId (resolved at step execution time)", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "wfrunid-expr",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({
            name: "s",
            task: StepTask.model("m", "run", {
              runId: "${{ workflowRunId }}",
            }),
          }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  const step = result.workflow.jobs[0].steps[0];
  const inputs =
    (("inputs" in step.task.data ? step.task.data.inputs : {}) ?? {}) as Record<
      string,
      unknown
    >;
  assertEquals(inputs["runId"], "${{ workflowRunId }}");
});

Deno.test("WorkflowExpressionEvaluator: skips forEach.in expressions (must remain string for expansion)", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "foreach-expr",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({
            name: "s-${{ self.env }}",
            forEach: { item: "env", in: "${{ ['dev', 'prod'] }}" },
            task: StepTask.model("m", "run"),
          }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  const step = result.workflow.jobs[0].steps[0];
  assertEquals(step.forEach?.in, "${{ ['dev', 'prod'] }}");
});

Deno.test("WorkflowExpressionEvaluator: skips task.inputs that depend on step outputs", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "step-output-dep",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({
            name: "produce",
            task: StepTask.model("vpc", "create"),
          }),
          Step.create({
            name: "consume",
            task: StepTask.model("subnet", "create", {
              vpc_id: "${{ model.vpc.resource.vpc.attributes.vpc_id }}",
            }),
          }),
        ],
      }),
    ],
  });
  // Empty model context — would cause an error if evaluated, but the
  // skip rule prevents that.
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
});

Deno.test("WorkflowExpressionEvaluator: skips assert task.message that depends on step outputs", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = Workflow.create({
    name: "assert-msg-deferred",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({
            name: "collect",
            task: StepTask.model("server", "run"),
          }),
          Step.create({
            name: "verify",
            task: StepTask.assert(
              'data.latest("server", "result").attributes.exitCode == 0',
              'Exit code was ${{ data.latest("server", "result").attributes.exitCode }}',
            ),
          }),
        ],
      }),
    ],
  });
  const result = await evaluator.evaluate(
    workflow,
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  const assertStep = result.workflow.jobs[0].steps[1];
  const task = assertStep.task.data as { message: string };
  assertStringIncludes(task.message, "${{ data.latest");
});

Deno.test("WorkflowExpressionEvaluator: preserves raw assert CEL even when its literals also appear in messages", async () => {
  const predicate = 'size("${{ inputs.value }}") > 0';
  const workflow = Workflow.create({
    name: "assert-literals",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "verify",
        task: StepTask.assert(predicate, "Value: ${{ inputs.value }}"),
      })],
    })],
  });
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(
      workflow,
      { ...emptyContext(), inputs: { value: "resolved" } },
      "unrestricted",
    );
  assertEquals(result.workflow.jobs[0].steps[0].task.data, {
    type: "assert",
    expr: predicate,
    message: "Value: resolved",
    severity: "high",
  });
});

function secretNamedWorkflow(): Workflow {
  return Workflow.create({
    name: "secret-names",
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({
          name: "p-${{ inputs.secret }}-${{ inputs.region }}",
          task: StepTask.model("writer", "consume", {
            password: "${{ inputs.secret }}",
          }),
          forEach: { item: "c", in: "${{ inputs.items }}" },
        }),
        Step.create({
          name: "${{ inputs.secret }}",
          task: StepTask.model("writer", "consume", {}),
        }),
      ],
    })],
  });
}

const stepNamesOf = (workflow: Workflow) =>
  workflow.jobs[0].steps.map((s) => s.name);
const passwordOf = (workflow: Workflow) =>
  (workflow.jobs[0].steps[0].task.data as unknown as {
    inputs: { password: string };
  }).inputs.password;

Deno.test("WorkflowExpressionEvaluator: a recorded sensitive value spliced into a step name becomes the sensitive-<vault>.<key> stand-in, while the same expression in a task input keeps the value", async () => {
  const secret = `hunter-${crypto.randomUUID()}`;
  const values = new RunSensitiveValues();
  values.addSecret(secret, REF);
  const context = attachSensitiveValues(
    { ...emptyContext(), inputs: { secret, region: "eu", items: [1] } },
    values,
  );
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(secretNamedWorkflow(), context, "unrestricted");
  assertEquals(stepNamesOf(result.workflow), [
    "p-sensitive-v.k-eu",
    "sensitive-v.k",
  ]);
  assertEquals(passwordOf(result.workflow), secret);
});

Deno.test("WorkflowExpressionEvaluator: in a typed run a sentinel spliced into a step name becomes the stand-in of its reference, taken from the sentinel", async () => {
  const registry = new SecretBagRegistry();
  const sentinel = new VaultSecretBag(registry).addSecret(REF, "inputs");
  const context = attachSensitiveValues(
    {
      ...emptyContext(),
      inputs: { secret: sentinel, region: "eu", items: [1] },
    },
    new RunSensitiveValues(undefined, registry),
  );
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(secretNamedWorkflow(), context, "unrestricted");
  assertEquals(stepNamesOf(result.workflow), [
    "p-sensitive-v.k-eu",
    "sensitive-v.k",
  ]);
  assertEquals(passwordOf(result.workflow), sentinel);
});

Deno.test("WorkflowExpressionEvaluator: a step name holding no secret is spliced as it always was", async () => {
  const context = attachSensitiveValues(
    {
      ...emptyContext(),
      inputs: { secret: "plain", region: "eu", items: [1] },
    },
    new RunSensitiveValues(),
  );
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(secretNamedWorkflow(), context, "unrestricted");
  assertEquals(stepNamesOf(result.workflow), ["p-plain-eu", "plain"]);
});

Deno.test("WorkflowExpressionEvaluator: does not evaluate interpolation inside raw assert CEL", async () => {
  const predicate = 'size("${{ missing.value }}") > 0';
  const workflow = Workflow.create({
    name: "assert-literal-only",
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "verify",
        task: StepTask.assert(predicate, "literal"),
      })],
    })],
  });
  const result = await new WorkflowExpressionEvaluator(new ThrowingEvaluator())
    .evaluate(workflow, emptyContext(), "unrestricted");
  assertEquals(result.expressionsEvaluated, 0);
  assertEquals(result.workflow.toData(), workflow.toData());
  assertEquals(
    collectWorkflowAuthoredExpressions(workflow),
    new Set([predicate]),
  );
});

Deno.test("WorkflowExpressionEvaluator: STRICT — per-expression eval error propagates", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new ThrowingEvaluator());
  const workflow = Workflow.create({
    name: "boom",
    description: "${{ inputs.thing }}",
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  await assertRejects(
    () => evaluator.evaluate(workflow, emptyContext(), "unrestricted"),
    Error,
    "forced eval failure",
  );
});

function foreignWorkflow(task: StepTask, description?: string): Workflow {
  return Workflow.create({
    name: "foreign",
    ...(description ? { description } : {}),
    jobs: [
      Job.create({
        name: "build",
        steps: [Step.create({ name: "emit", task })],
      }),
    ],
  });
}

Deno.test("WorkflowExpressionEvaluator: leaves another templating system's text in step arguments raw", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const workflow = foreignWorkflow(
    StepTask.directExecution(
      "command/shell",
      "emit-model",
      "execute",
      { note: "ref ${{ github.ref }}", region: "${{ inputs.region }}" },
      { env: { SHA: "${{ github.sha }}" }, list: ["${{ matrix.os }}"] },
    ),
  );
  const result = await evaluator.evaluate(
    workflow,
    { ...emptyContext(), inputs: { region: "eu" } },
    "unrestricted",
  );
  const task = result.workflow.jobs[0].steps[0].task.data as {
    inputs: Record<string, unknown>;
    globalArgs: Record<string, unknown>;
  };
  assertEquals(task.inputs, { note: "ref ${{ github.ref }}", region: "eu" });
  assertEquals(task.globalArgs, {
    env: { SHA: "${{ github.sha }}" },
    list: ["${{ matrix.os }}"],
  });
  assertEquals(result.expressionsEvaluated, 1);
  assertEquals(result.diagnostics.expressionOccurrences, 4);
  assertEquals(result.diagnostics.distinctExpressions, 4);
  assertEquals(result.diagnostics.celEvaluations, 4);
  assertEquals(result.foreignTaskArguments, [
    {
      jobName: "build",
      stepName: "emit",
      path: "inputs.note",
      text: "${{ github.ref }}",
    },
    {
      jobName: "build",
      stepName: "emit",
      path: "globalArgs.env.SHA",
      text: "${{ github.sha }}",
    },
    {
      jobName: "build",
      stepName: "emit",
      path: "globalArgs.list[0]",
      text: "${{ matrix.os }}",
    },
  ]);
  assertEquals(
    result.provenance.hasDataAtOrBelow(
      "jobs[0].steps[0].task.globalArgs.env.SHA",
    ),
    false,
  );
});

Deno.test("WorkflowExpressionEvaluator: reports another templating system's text deferred to step time", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const result = await evaluator.evaluate(
    foreignWorkflow(
      StepTask.model("m", "run", {
        os: "${{ self.h + matrix.os }}",
        sha: "${{ has(steps.first.outputs) ? github.sha : 'n' }}",
        host: "${{ self.h }}",
      }),
    ),
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  assertEquals(result.foreignTaskArguments, [
    {
      jobName: "build",
      stepName: "emit",
      path: "inputs.os",
      text: "${{ self.h + matrix.os }}",
      deferred: true,
    },
    {
      jobName: "build",
      stepName: "emit",
      path: "inputs.sha",
      text: "${{ has(steps.first.outputs) ? github.sha : 'n' }}",
      deferred: true,
    },
  ]);
});

Deno.test("WorkflowExpressionEvaluator: an error other than the unknown foreign root still throws", async () => {
  const forced = new WorkflowExpressionEvaluator(new ThrowingEvaluator());
  await assertRejects(
    () =>
      forced.evaluate(
        foreignWorkflow(
          StepTask.model("m", "run", { sha: "${{ github.sha }}" }),
        ),
        emptyContext(),
        "unrestricted",
      ),
    Error,
    "forced eval failure",
  );
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  await assertRejects(
    () =>
      evaluator.evaluate(
        foreignWorkflow(
          StepTask.model("m", "run", {
            dir:
              "${{ inputs.cache.dir != '' ? inputs.cache.dir : github.workspace }}",
          }),
        ),
        { ...emptyContext(), inputs: {} },
        "unrestricted",
      ),
    Error,
  );
});

Deno.test("WorkflowExpressionEvaluator: a failed swamp expression in step arguments still throws", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  for (
    const text of ["${{ inputs.region }}", "${{ inputs.count + 1 }}"]
  ) {
    await assertRejects(
      () =>
        evaluator.evaluate(
          foreignWorkflow(StepTask.model("m", "run", { region: text })),
          emptyContext(),
          "unrestricted",
        ),
      Error,
    );
  }
});

Deno.test("WorkflowExpressionEvaluator: another templating system's text outside step arguments still throws", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const rejected = [
    foreignWorkflow(StepTask.model("${{ github.repository }}", "run")),
    foreignWorkflow(StepTask.model("m", "${{ github.job }}")),
    foreignWorkflow(
      StepTask.fromData({
        type: "model_method",
        modelIdOrName: "m",
        methodName: "run",
        inputs: "${{ github.event }}",
      }),
    ),
    foreignWorkflow(StepTask.model("m", "run"), "${{ github.sha }}"),
    foreignWorkflow(
      StepTask.model("${{ github.sha }}", "run", { sha: "${{ github.sha }}" }),
    ),
  ];
  for (const workflow of rejected) {
    await assertRejects(
      () => evaluator.evaluate(workflow, emptyContext(), "unrestricted"),
      Error,
      "github",
    );
  }
});

Deno.test("WorkflowExpressionEvaluator: an unlisted root in step arguments throws Unknown variable", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const cases: [StepTask, string][] = [
    [
      StepTask.model("m", "run", { run: "echo ${{ nonexistent.variable }}" }),
      "Unknown variable: nonexistent",
    ],
    [
      StepTask.model("m", "run", { region: "${{ input.region }}" }),
      "Unknown variable: input",
    ],
    [
      StepTask.directExecution("command/shell", "emit-model", "execute", {}, {
        env: { REGION: "${{ nonexistent.region }}" },
      }),
      "Unknown variable: nonexistent",
    ],
    // CEL stops at the known root, yet the unlisted one beside it still
    // fails the run, and is the one the error names.
    [
      StepTask.model("m", "run", { sha: "${{ github.sha + nonexistent.x }}" }),
      "Unknown variable: nonexistent",
    ],
  ];
  for (const [task, message] of cases) {
    await assertRejects(
      () =>
        evaluator.evaluate(
          foreignWorkflow(task),
          emptyContext(),
          "unrestricted",
        ),
      Error,
      message,
    );
  }
});

Deno.test("WorkflowExpressionEvaluator: an unlisted root in a branch that is not evaluated does not fail the run", async () => {
  // Validate fails this text; it reads the roots as written.
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const result = await evaluator.evaluate(
    foreignWorkflow(
      StepTask.model("m", "run", {
        sha: "${{ true ? 'x' : nonexistent.variable }}",
      }),
    ),
    emptyContext(),
    "unrestricted",
  );
  const task = result.workflow.jobs[0].steps[0].task.data as {
    inputs: Record<string, unknown>;
  };
  assertEquals(task.inputs, { sha: "x" });
});

Deno.test("WorkflowExpressionEvaluator: literal() around an unlisted root in step inputs evaluates to the text", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const result = await evaluator.evaluate(
    foreignWorkflow(
      StepTask.model("m", "run", {
        run: "${{ literal('${{ nonexistent.variable }}') }}",
      }),
    ),
    emptyContext(),
    "unrestricted",
  );
  const task = result.workflow.jobs[0].steps[0].task.data as {
    inputs: Record<string, unknown>;
  };
  assertEquals(task.inputs, { run: "${{ nonexistent.variable }}" });
  assertEquals(result.foreignTaskArguments, []);
});

Deno.test("WorkflowExpressionEvaluator: does not report deferred text that reads an unlisted root", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new CelEvaluator());
  const result = await evaluator.evaluate(
    foreignWorkflow(
      StepTask.model("m", "run", {
        os: "${{ self.h + nonexistent.os }}",
        sha: "${{ self.h + github.sha }}",
      }),
    ),
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.foreignTaskArguments, [{
    jobName: "build",
    stepName: "emit",
    path: "inputs.sha",
    text: "${{ self.h + github.sha }}",
    deferred: true,
  }]);
});

Deno.test("findForeignTaskText: separates step arguments from what a run must resolve", () => {
  const workflow = foreignWorkflow(
    StepTask.fromData({
      type: "model_method",
      modelIdOrName: "${{ github.repository }}",
      methodName: "run",
      inputs: {
        sha: "${{ github.sha }}",
        version: "${{ inputs.version }}",
        out: "${{ steps.build.outputs.sha }}",
        run: "${{ nonexistent.variable }}",
        region: "${{ github.ref + input.region }}",
      },
    }),
  );
  assertEquals(findForeignTaskText(workflow), {
    arguments: [{
      jobName: "build",
      stepName: "emit",
      path: "inputs.sha",
      text: "${{ github.sha }}",
    }],
    unlisted: [
      {
        jobName: "build",
        stepName: "emit",
        path: "inputs.run",
        text: "${{ nonexistent.variable }}",
        roots: ["nonexistent"],
      },
      {
        jobName: "build",
        stepName: "emit",
        path: "inputs.region",
        text: "${{ github.ref + input.region }}",
        roots: ["input"],
        misspelt: { root: "input", namespace: "inputs" },
      },
    ],
    unresolvable: [{
      jobName: "build",
      stepName: "emit",
      path: "modelIdOrName",
      text: "${{ github.repository }}",
    }],
  });
});

Deno.test("DefinitionExpressionEvaluator: returns definition unchanged when no expressions", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "no-expr",
    methods: { run: { arguments: { hello: "world" } } },
  });
  const result = await evaluator.evaluate(def, emptyContext(), "unrestricted");
  assertEquals(result.definition.name, "no-expr");
  assertEquals(result.definition.getMethodArguments("run"), { hello: "world" });
});

Deno.test("DefinitionExpressionEvaluator: skips runtime expressions (vault/env)", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "vault-leaf",
    methods: {
      run: {
        arguments: { token: "${{ vault.get('v', 'tok') }}" },
      },
    },
  });
  const result = await evaluator.evaluate(def, emptyContext(), "unrestricted");
  assertEquals(
    result.definition.getMethodArguments("run"),
    { token: "${{ vault.get('v', 'tok') }}" },
  );
});

Deno.test("DefinitionExpressionEvaluator: LENIENT — per-expression eval error is swallowed", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new ThrowingEvaluator());
  const def = Definition.create({
    name: "lenient",
    inputs: { properties: { thing: { type: "string" } } },
    methods: {
      run: { arguments: { thing: "${{ inputs.thing }}" } },
    },
  });
  const result = await evaluator.evaluate(def, emptyContext(), "unrestricted");
  // The expression is left raw, and the failure is returned so the caller
  // can fail the step if the method it runs uses the value.
  assertEquals(
    result.definition.getMethodArguments("run"),
    { thing: "${{ inputs.thing }}" },
  );
  assertEquals(
    result.failedExpressions.get("${{ inputs.thing }}")?.message,
    "forced eval failure",
  );
});

Deno.test("DefinitionExpressionEvaluator: skips expressions referencing missing model resource data", async () => {
  // Without a populated model context, `model.foo.resource.bar.X` is
  // missing-model-dep. Lenient skip; expression stays raw rather than
  // forcing the executor to crash.
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "missing-dep",
    methods: {
      run: {
        arguments: {
          vpc_id: "${{ model.foo.resource.bar.attributes.vpc_id }}",
        },
      },
    },
  });
  const result = await evaluator.evaluate(def, emptyContext(), "unrestricted");
  assertEquals(
    result.definition.getMethodArguments("run"),
    { vpc_id: "${{ model.foo.resource.bar.attributes.vpc_id }}" },
  );
  assertEquals(
    result.failedExpressions.get(
      "${{ model.foo.resource.bar.attributes.vpc_id }}",
    )?.message,
    "Behavior foo has no resource data",
  );
});

// A syntax check that parses differently from evaluation must never stop an
// expression that evaluates from resolving.
Deno.test("DefinitionExpressionEvaluator: resolves expressions naming a hyphenated model", async () => {
  const modelData = (id: string) => ({
    input: {
      id,
      name: id,
      version: 1,
      tags: {},
      globalArguments: {},
    },
    resource: {
      state: {
        main: { attributes: { id } },
      },
    },
  });
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "hyphenated",
    methods: {
      run: {
        arguments: {
          a: "${{ model.web-1a.resource.state.main.attributes.id }}",
          b: "${{ model.web-1.resource.state.main.attributes.id }}",
        },
      },
    },
  });
  const result = await evaluator.evaluate(
    def,
    {
      ...emptyContext(),
      model: {
        "web-1a": modelData("web-1a"),
        "web-1": modelData("web-1"),
      } as unknown as ExpressionContext["model"],
    },
    "unrestricted",
  );
  assertEquals(result.definition.getMethodArguments("run"), {
    a: "web-1a",
    b: "web-1",
  });
  assertEquals(result.failedExpressions.size, 0);
});

Deno.test("DefinitionExpressionEvaluator: leaves another templating system's expressions in place unrecorded", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  // inputs and steps are also GitHub Actions contexts; this definition
  // declares no `version` input and the context binds no steps.
  const run =
    "echo ${{ github.sha }} ${{ matrix.os }} ${{ secrets.TOKEN }} ${{ inputs.version }} ${{ steps.build.outputs.sha }}";
  const result = await evaluator.evaluate(
    Definition.create({
      name: "gha-writer",
      methods: { run: { arguments: { run } } },
    }),
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.definition.getMethodArguments("run"), { run });
  assertEquals(result.failedExpressions.size, 0);
});

Deno.test("DefinitionExpressionEvaluator: does not record runtime, invalid-syntax or unauthored expressions as failures", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new ThrowingEvaluator());
  const def = Definition.create({
    name: "not-failures",
    methods: {
      run: {
        arguments: {
          token: "${{ vault.get('v', 'tok') }}",
          injected: "${{ inputs.note }}",
        },
      },
    },
  });
  const result = await evaluator.evaluate(
    def,
    emptyContext(),
    new Set(["${{ vault.get('v', 'tok') }}"]),
  );
  assertEquals(result.failedExpressions.size, 0);

  const prose = await new DefinitionExpressionEvaluator(new CelEvaluator())
    .evaluate(
      Definition.create({
        name: "prose",
        methods: {
          run: { arguments: { body: "use ${{ not valid cel !!! }} here" } },
        },
      }),
      emptyContext(),
      "unrestricted",
    );
  assertEquals(prose.failedExpressions.size, 0);
});

Deno.test("DefinitionExpressionEvaluator: self.globalArguments sees evaluated global arguments without mutating the caller's context (swamp-club#2455)", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "global-copy",
    globalArguments: { target: "${{ 'web-' + inputs.host }}" },
    methods: {
      run: { arguments: { run: "echo ${{ self.globalArguments.target }}" } },
    },
  });
  const rawGlobals = def.globalArguments;
  const context: ExpressionContext = {
    ...emptyContext(),
    inputs: { host: "a" },
    self: {
      id: def.id,
      name: def.name,
      version: def.version,
      tags: def.tags,
      globalArguments: rawGlobals,
    },
  };
  const result = await evaluator.evaluate(def, context, "unrestricted");
  assertEquals(result.definition.globalArguments.target, "web-a");
  assertEquals(result.definition.getMethodArguments("run"), {
    run: "echo web-a",
  });
  assertEquals(context.self?.globalArguments, rawGlobals);
});

Deno.test("DefinitionExpressionEvaluator: refuses an expression absent from the authored set", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  // Stands in for a direct-execution definition synthesised from step inputs
  // the workflow evaluator already substituted data into.
  const def = Definition.create({
    name: "injected",
    methods: {
      run: { arguments: { run: "echo ${{ inputs.note }}" } },
    },
  });
  const result = await evaluator.evaluate(
    def,
    { ...emptyContext(), inputs: { note: "leaked" } },
    new Set<string>(),
  );
  assertEquals(
    result.definition.getMethodArguments("run"),
    { run: "echo ${{ inputs.note }}" },
  );
});

Deno.test("DefinitionExpressionEvaluator: resolves an authored expression and refuses an injected one side by side", async () => {
  const evaluator = new DefinitionExpressionEvaluator(new CelEvaluator());
  const def = Definition.create({
    name: "mixed",
    methods: {
      run: {
        arguments: {
          authored: "${{ inputs.ok }}",
          injected: "${{ inputs.bad }}",
        },
      },
    },
  });
  const result = await evaluator.evaluate(
    def,
    { ...emptyContext(), inputs: { ok: "fine", bad: "leaked" } },
    new Set(["${{ inputs.ok }}"]),
  );
  assertEquals(
    result.definition.getMethodArguments("run"),
    { authored: "fine", injected: "${{ inputs.bad }}" },
  );
});

function targetOf(
  step: { task: { data: { type: string } } },
): string | undefined {
  const data = step.task.data;
  if (data.type !== "model_method") throw new Error("not a model_method task");
  return (data as { modelIdOrName?: string }).modelIdOrName;
}

function targetOnlyWorkflow(target: string, guard?: string): Workflow {
  return Workflow.create({
    name: "target-deferral",
    inputs: {
      type: "object",
      properties: { name: { type: "string", default: "picked" } },
    },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            guard,
            task: StepTask.model(target, "run"),
          }),
        ],
      }),
    ],
  });
}

async function evaluateTarget(
  target: string,
  guard?: string,
): Promise<string | undefined> {
  const workflow = targetOnlyWorkflow(target, guard);
  const authored = collectWorkflowAuthoredExpressions(workflow);
  const context = emptyContext();
  context.inputs = { name: "picked" };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, authored);

  return targetOf(evaluated.jobs[0].steps[0]);
}

Deno.test("target deferral: unguarded and static resolves at run start", async () => {
  // Neither condition applies, so the target resolves eagerly and a mistyped
  // name fails where the error is cheapest.
  assertEquals(await evaluateTarget("${{ inputs.name }}"), "picked");
});

Deno.test("target deferral: a guard defers an otherwise resolvable target", async () => {
  // The step may not run, so resolving its target is exactly the defect.
  assertEquals(
    await evaluateTarget("${{ inputs.name }}", "${{ true }}"),
    "${{ inputs.name }}",
  );
});

Deno.test("target deferral: a step-output dependency defers without any guard", async () => {
  // The data does not exist yet, so this defers on its own merits.
  const target = "${{ data.latest('m', 'rec').?attributes.?name.orValue('') }}";
  assertEquals(await evaluateTarget(target), target);
});

Deno.test("target deferral: both conditions together still defer", async () => {
  const target = "${{ data.latest('m', 'rec').?attributes.?name.orValue('') }}";
  assertEquals(await evaluateTarget(target, "${{ true }}"), target);
});

Deno.test("target deferral: a guard on one step does not defer another step's target", async () => {
  // Prefix matching is positional, so it must not leak across steps.
  const workflow = Workflow.create({
    name: "mixed-guards",
    inputs: {
      type: "object",
      properties: { name: { type: "string", default: "picked" } },
    },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "guarded",
            guard: "${{ true }}",
            task: StepTask.model("${{ inputs.name }}", "run"),
          }),
          Step.create({
            name: "plain",
            task: StepTask.model("${{ inputs.name }}", "run"),
          }),
        ],
      }),
    ],
  });
  const authored = collectWorkflowAuthoredExpressions(workflow);
  const context = emptyContext();
  context.inputs = { name: "picked" };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, authored);

  const steps = evaluated.jobs[0].steps;
  assertEquals(targetOf(steps[0]), "${{ inputs.name }}");
  assertEquals(targetOf(steps[1]), "picked");
});

Deno.test("WorkflowExpressionEvaluator: a guard keeps its text when the same expression is evaluated in a task input", async () => {
  const shared = "${{ !inputs.apply }}";
  const workflow = Workflow.create({
    name: "shared-guard",
    inputs: {
      type: "object",
      properties: { apply: { type: "boolean", default: false } },
    },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "guarded",
            guard: shared,
            task: StepTask.model("deployer", "run", { flag: shared }),
          }),
          Step.create({
            name: "report",
            task: StepTask.model("reporter", "run", { dryRun: shared }),
          }),
        ],
      }),
    ],
  });
  const authored = collectWorkflowAuthoredExpressions(workflow);
  const context = emptyContext();
  context.inputs = { apply: false };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, authored);

  const steps = evaluated.toData().jobs[0].steps;
  const inputsOf = (index: number) =>
    (steps[index].task as { inputs?: unknown }).inputs;
  assertEquals(steps[0].guard, shared);
  assertEquals(inputsOf(0), { flag: true });
  assertEquals(inputsOf(1), { dryRun: true });
});

Deno.test("WorkflowExpressionEvaluator: a key named guard outside a step's guard field resolves at run start", async () => {
  const pool = "${{ inputs.pool }}";
  const workflow = Workflow.create({
    name: "guard-keys",
    labels: { guard: pool },
    inputs: {
      type: "object",
      properties: { pool: { type: "string", default: "gpu" } },
    },
    jobs: [
      Job.create({
        name: "job1",
        labels: { guard: pool },
        steps: [
          Step.create({
            name: "s",
            labels: { guard: pool },
            task: StepTask.model("m", "run", { guard: pool }),
          }),
        ],
      }),
    ],
  });
  const authored = collectWorkflowAuthoredExpressions(workflow);
  const context = emptyContext();
  context.inputs = { pool: "gpu" };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, authored);

  const data = evaluated.toData();
  assertEquals(data.labels, { guard: "gpu" });
  assertEquals(data.jobs[0].labels, { guard: "gpu" });
  assertEquals(data.jobs[0].steps[0].labels, { guard: "gpu" });
  assertEquals(
    (data.jobs[0].steps[0].task as { inputs?: unknown }).inputs,
    { guard: "gpu" },
  );
});

Deno.test("WorkflowExpressionEvaluator: text deferred to step time keeps its text when the same expression is evaluated in another field", async () => {
  const shared = "${{ data.latest('w1', 'main').attributes.v }}";
  const workflow = Workflow.create({
    name: "shared-step-output",
    description: shared,
    trigger: { schedule: "0 0 * * *", inputs: { v: shared } },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "w2",
            task: StepTask.model("reader", "run", { v: shared }),
          }),
          Step.create({
            name: "check",
            task: StepTask.assert("true", `got ${shared}`),
          }),
        ],
      }),
    ],
  });
  const authored = collectWorkflowAuthoredExpressions(workflow);
  // stands in for the previous run's record, read when the run starts
  const stale: CelExpressionEvaluator = {
    evaluate: () => "stale",
    evaluateAsync: () => Promise.resolve("stale"),
  };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(stale)
    .evaluate(workflow, emptyContext(), authored);

  const data = evaluated.toData();
  const steps = data.jobs[0].steps;
  assertEquals(data.description, "stale");
  assertEquals((steps[0].task as { inputs?: unknown }).inputs, { v: shared });
  assertEquals(
    (steps[1].task as { message?: unknown }).message,
    `got ${shared}`,
  );
  assertEquals(data.trigger?.inputs, { v: shared });
});

Deno.test("target deferral: the direct-execution form defers its modelName too", async () => {
  // modelName is the riskier half: it names a definition to auto-create, so the
  // direct-execution form defers it too
  const workflow = Workflow.create({
    name: "direct-execution-target",
    inputs: {
      type: "object",
      properties: { name: { type: "string", default: "picked" } },
    },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "guarded",
            guard: "${{ true }}",
            task: StepTask.directExecution(
              "command/shell",
              "${{ inputs.name }}",
              "execute",
            ),
          }),
          Step.create({
            name: "plain",
            task: StepTask.directExecution(
              "command/shell",
              "${{ inputs.name }}",
              "execute",
            ),
          }),
        ],
      }),
    ],
  });
  const authored = collectWorkflowAuthoredExpressions(workflow);
  const context = emptyContext();
  context.inputs = { name: "picked" };

  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, authored);

  const nameOf = (step: { task: { data: { type: string } } }) => {
    const data = step.task.data;
    if (data.type !== "model_method") throw new Error("not a model_method");
    return (data as { modelName?: string }).modelName;
  };

  assertEquals(nameOf(evaluated.jobs[0].steps[0]), "${{ inputs.name }}");
  assertEquals(nameOf(evaluated.jobs[0].steps[1]), "picked");
});

function workflowTargetOf(step: Step): string {
  const data = step.task.data;
  if (data.type !== "workflow") throw new Error("not a workflow task");
  return data.workflowIdOrName;
}

async function evaluateWith(workflow: Workflow) {
  const context = emptyContext();
  context.inputs = { name: "picked" };
  const { workflow: evaluated } = await new WorkflowExpressionEvaluator(
    new CelEvaluator(),
  ).evaluate(workflow, context, collectWorkflowAuthoredExpressions(workflow));
  return evaluated;
}

Deno.test("target deferral: a nested workflow target that reads step output defers", async () => {
  const target =
    "${{ data.latest('driver', 'next').?attributes.?workflow.orValue('fallback') }}";
  const evaluated = await evaluateWith(Workflow.create({
    name: "workflow-target",
    jobs: [Job.create({
      name: "job1",
      steps: [
        Step.create({ name: "dispatch", task: StepTask.workflow(target) }),
      ],
    })],
  }));

  assertEquals(workflowTargetOf(evaluated.jobs[0].steps[0]), target);
});

Deno.test("target deferral: a guard defers a nested workflow target but not an unguarded one", async () => {
  const evaluated = await evaluateWith(Workflow.create({
    name: "workflow-target-guards",
    inputs: {
      type: "object",
      properties: { name: { type: "string", default: "picked" } },
    },
    jobs: [Job.create({
      name: "job1",
      steps: [
        Step.create({
          name: "guarded",
          guard: "${{ true }}",
          task: StepTask.workflow("${{ inputs.name }}"),
        }),
        Step.create({
          name: "plain",
          task: StepTask.workflow("${{ inputs.name }}"),
        }),
      ],
    })],
  }));

  const steps = evaluated.jobs[0].steps;
  assertEquals(workflowTargetOf(steps[0]), "${{ inputs.name }}");
  assertEquals(workflowTargetOf(steps[1]), "picked");
});

Deno.test("target deferral: an input identical to a deferred workflow target stays deferred", async () => {
  // the input shares the target's text; substitution keyed on raw text must not
  // write a stale run-start value into the input
  const expression = "${{ data.latest('driver', 'next').attributes.workflow }}";
  const evaluated = await evaluateWith(Workflow.create({
    name: "workflow-target-collision",
    jobs: [Job.create({
      name: "job1",
      steps: [Step.create({
        name: "dispatch",
        task: StepTask.workflow(expression, { chosen: expression }),
      })],
    })],
  }));

  const task = evaluated.jobs[0].steps[0].task.data as {
    workflowIdOrName: string;
    inputs: Record<string, unknown>;
  };
  assertEquals(task.workflowIdOrName, expression);
  assertEquals(task.inputs.chosen, expression);
});

Deno.test("steps namespace: steps.* references stay raw at run start instead of failing the run", async () => {
  // the steps namespace only exists once the run does, so steps.* references
  // stay raw at run start
  const input = "${{ steps.write.status }}";
  const target = "${{ steps.write.status == 'succeeded' ? 'next' : 'retry' }}";
  const evaluated = await evaluateWith(Workflow.create({
    name: "steps-namespace",
    jobs: [Job.create({
      name: "job1",
      steps: [
        Step.create({ name: "write", task: StepTask.model("writer", "run") }),
        Step.create({
          name: "consume",
          task: StepTask.model("consumer", "run", { status: input }),
        }),
        Step.create({ name: "dispatch", task: StepTask.workflow(target) }),
      ],
    })],
  }));

  const steps = evaluated.jobs[0].steps;
  assertEquals(
    (steps[1].task.data as { inputs: Record<string, unknown> }).inputs.status,
    input,
  );
  assertEquals(workflowTargetOf(steps[2]), target);
});

Deno.test("createTaskTargetDeferral: defers only task targets, by step-output dependency or guard", () => {
  const workflow = Workflow.create({
    name: "deferral-rule",
    jobs: [Job.create({
      name: "job1",
      steps: [
        Step.create({
          name: "guarded",
          guard: "${{ true }}",
          task: StepTask.workflow("${{ inputs.name }}"),
        }),
        Step.create({
          name: "plain",
          task: StepTask.model("${{ inputs.name }}", "run"),
        }),
      ],
    })],
  });
  const isDeferred = createTaskTargetDeferral(workflow);
  const location = (path: string, celExpression: string) => ({
    path,
    raw: `\${{ ${celExpression} }}`,
    celExpression,
  });

  assertEquals(
    isDeferred(
      location("jobs[0].steps[0].task.workflowIdOrName", "inputs.name"),
    ),
    true,
  );
  assertEquals(
    isDeferred(location("jobs[0].steps[0].task.inputs.x", "inputs.name")),
    false,
  );
  assertEquals(
    isDeferred(location("jobs[0].steps[1].task.modelIdOrName", "inputs.name")),
    false,
  );
  assertEquals(
    isDeferred(
      location(
        "jobs[0].steps[1].task.modelIdOrName",
        "data.latest('m', 'r').attributes.name",
      ),
    ),
    true,
  );
});

const SECRET = "Pl41n-s3cret";

function sensitiveContext(): ExpressionContext {
  const values = new RunSensitiveValues();
  values.addSecret(SECRET, { vaultName: "prod", key: "api-token" });
  return attachSensitiveValues(
    { model: {}, env: {}, inputs: { tok: SECRET, region: "eu" } },
    values,
  );
}

Deno.test("WorkflowExpressionEvaluator: plain data equal to a recorded secret creates no sentinel overlay", async () => {
  const workflow = Workflow.create({
    name: "overlay",
    jobs: [Job.create({
      name: "j",
      steps: [Step.create({
        name: "s",
        task: StepTask.directExecution(
          "command/shell",
          "x",
          "execute",
          { run: "echo ${{ inputs.tok }}" },
          { region: "${{ inputs.region }}", tok: "${{ inputs.tok }}" },
        ),
      })],
    })],
  });
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(workflow, sensitiveContext(), "unrestricted");
  const step = result.workflow.jobs[0].steps[0];
  const task = step.task.data as {
    inputs: Record<string, unknown>;
    globalArgs: Record<string, unknown>;
  };
  assertEquals(task.inputs.run, `echo ${SECRET}`);
  assertEquals(task.globalArgs.tok, SECRET);

  assertEquals(result.sanitizedTasks, undefined);
});

Deno.test("WorkflowExpressionEvaluator: no overlay when nothing sensitive was spliced", async () => {
  const workflow = Workflow.create({
    name: "plain",
    jobs: [Job.create({
      name: "j",
      steps: [Step.create({
        name: "s",
        task: StepTask.model("m", "run", { region: "${{ inputs.region }}" }),
      })],
    })],
  });
  const result = await new WorkflowExpressionEvaluator(new CelEvaluator())
    .evaluate(workflow, sensitiveContext(), "unrestricted");
  assertEquals(result.sanitizedTasks, undefined);
});

Deno.test("DefinitionExpressionEvaluator: plain data equal to a recorded secret stays plain", async () => {
  const definition = Definition.create({
    name: "d",
    globalArguments: { tok: "${{ inputs.tok }}" },
    methods: {
      run: {
        arguments: {
          run: "echo ${{ self.globalArguments.tok }}",
          len: "${{ size(self.globalArguments.tok) }}",
        },
      },
    },
  });
  const context = sensitiveContext();
  context.self = {
    id: definition.id,
    name: definition.name,
    version: definition.version,
    tags: {},
    globalArguments: definition.globalArguments,
  };
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const result = await new DefinitionExpressionEvaluator(new CelEvaluator())
    .evaluate(definition, context, "unrestricted", bag);
  assertEquals(result.definition.globalArguments.tok, SECRET);
  assertEquals(result.definition.getMethodArguments("run"), {
    run: `echo ${SECRET}`,
    len: SECRET.length,
  });
  const executed = result.sanitizedDefinition;
  const run = executed.getMethodArguments("run").run as string;
  assertEquals(run.includes(SECRET), true);
  assertEquals(bag.resolveRaw(run), `echo ${SECRET}`);
  assertEquals(executed.getMethodArguments("run").len, SECRET.length);
  assertEquals(
    bag.resolveRaw(executed.globalArguments.tok as string),
    SECRET,
  );
});

Deno.test("DefinitionExpressionEvaluator: splices the sanitized copy into a distinct sanitized base", async () => {
  const definition = Definition.create({
    name: "d",
    globalArguments: { tok: SECRET },
    methods: { run: { arguments: { region: "${{ inputs.region }}" } } },
  });
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const base = Definition.fromData({
    ...definition.toData(),
    globalArguments: { tok: bag.addDataSecret(SECRET, REF) },
  });
  const result = await new DefinitionExpressionEvaluator(new CelEvaluator())
    .evaluate(definition, sensitiveContext(), "unrestricted", bag, base);
  assertEquals(result.definition.globalArguments.tok, SECRET);
  assertEquals(
    result.sanitizedDefinition.globalArguments.tok,
    base.globalArguments.tok,
  );
  assertEquals(
    result.sanitizedDefinition.getMethodArguments("run").region,
    "eu",
  );
});

function guidedWorkflow(body: string): Workflow {
  return Workflow.create({
    name: "guided",
    guidance: { description: "Use when rolling back.", body },
    jobs: [
      Job.create({
        name: "j",
        steps: [
          Step.create({ name: "s", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
}

const GUIDANCE_WITH_EXPRESSIONS =
  "Show ${{ inputs.service }} and ${{ github.sha }} to the member; an unclosed ${{ stays text.";

Deno.test("WorkflowExpressionEvaluator: never evaluates guidance and leaves it out of the evaluated workflow", async () => {
  const evaluator = new WorkflowExpressionEvaluator(new ThrowingEvaluator());
  const result = await evaluator.evaluate(
    guidedWorkflow(GUIDANCE_WITH_EXPRESSIONS),
    emptyContext(),
    "unrestricted",
  );
  assertEquals(result.expressionsEvaluated, 0);
  assertEquals(result.diagnostics.expressionOccurrences, 0);
  assertEquals(result.workflow.guidance, undefined);
});

Deno.test("collectWorkflowAuthoredExpressions: ignores expressions in guidance", () => {
  assertEquals(
    collectWorkflowAuthoredExpressions(
      guidedWorkflow(GUIDANCE_WITH_EXPRESSIONS),
    ),
    new Set(),
  );
});

Deno.test("findForeignTaskText: ignores another templating system's text in guidance", () => {
  const found = findForeignTaskText(guidedWorkflow(GUIDANCE_WITH_EXPRESSIONS));
  assertEquals(found.arguments, []);
  assertEquals(found.unlisted, []);
  assertEquals(found.unresolvable, []);
});
