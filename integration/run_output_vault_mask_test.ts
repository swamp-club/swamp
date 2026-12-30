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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { z } from "zod";
import { Command } from "@cliffy/command";
import { waitFor } from "@swamp-club/swamp-testing";
import { accessGrantCommand } from "../src/cli/commands/access_grant.ts";
import { accessIntegrationCommand } from "../src/cli/commands/access_integration.ts";
import { resumeRunLocally } from "../src/cli/commands/workflow_resume.ts";
import { createContext } from "../src/cli/context.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { createWorkerModelRunDeps } from "../src/libswamp/worker/run_deps.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import {
  handleWorkflowApprove,
  handleWorkflowResume,
} from "../src/serve/handlers/workflow_handlers.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import "../src/domain/models/models.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { MethodReportContext } from "../src/domain/reports/report_context.ts";
import { serverTokenSecretKey } from "../src/domain/models/access/server_token_model.ts";
import { reportRegistry } from "../src/domain/reports/report_registry.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import type { RunWarningView } from "../src/libswamp/models/model_method_run_view.ts";
import {
  createModelOutputGetDeps,
  modelOutputGet,
} from "../src/libswamp/models/output_get.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { consumeStream, type EventHandlers } from "../src/libswamp/stream.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createServerTokenCreateDeps,
  serverTokenCreate,
} from "../src/libswamp/access/token_create.ts";
import {
  createServerTokenRotateDeps,
  serverTokenRotate,
} from "../src/libswamp/access/token_rotate.ts";
import {
  createServerTokenRevokeDeps,
  serverTokenRevoke,
} from "../src/libswamp/access/token_revoke.ts";
import {
  createWorkerTokenCreateDeps,
  workerTokenCreate,
} from "../src/libswamp/worker/token_create.ts";
import {
  createWorkerTokenRotateDeps,
  workerTokenRotate,
} from "../src/libswamp/worker/token_rotate.ts";
import {
  createWorkerTokenRevokeDeps,
  workerTokenRevoke,
} from "../src/libswamp/worker/token_revoke.ts";
import { workflowRun } from "../src/libswamp/workflows/run.ts";
import { createModelMethodRunRenderer } from "../src/presentation/renderers/model_method_run.ts";
import { createWorkflowRunRenderer } from "../src/presentation/renderers/workflow_run.ts";
import { serializeEvent } from "../src/serve/serializer.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import {
  BASELINE_VAULT,
  type BaselineOrchestrator,
  connectInMemoryWorker,
  dispatched,
  startBaselineOrchestrator,
  withTempDir,
} from "./remote_secrets_baseline_harness.ts";

await initializeLogging({});

const SECRET = "madeup-Zq81-value";
const NUMBER = "48151";
const LABELS = { tier: "output" };
const OPTIONS = { sanitizeOps: false, sanitizeResources: false };
const REF = `\${{ vault.get('${BASELINE_VAULT}', 'token') }}`;
const NUMBER_REF = `\${{ vault.get('${BASELINE_VAULT}', 'number') }}`;

const Stored = z.object({
  setting: z.string(),
  port: z.number(),
  on: z.boolean(),
  by: z.record(z.string(), z.string()),
});

interface Fixture {
  o: BaselineOrchestrator;
  dir: string;
  type: ModelType;
  workflowReports: string[];
}

async function store(context: MethodContext, setting: string, port = 1) {
  return {
    dataHandles: [
      await context.writeResource!("out", "out", {
        setting,
        port,
        on: true,
        by: { [setting]: "a", plain: "b" },
      }),
    ],
  };
}

async function reportText(context: MethodReportContext): Promise<string> {
  const handle = context.dataHandles.find(({ name }) => name === "out");
  if (!handle) return `no data: ${SECRET}`;
  const content = await context.dataRepository.getContent(
    context.modelType,
    context.modelId,
    handle.name,
    handle.version,
  );
  return new TextDecoder().decode(content!);
}

async function withFixture(fn: (fx: Fixture) => Promise<void>): Promise<void> {
  await withTempDir(async (dir) => {
    const o = await startBaselineOrchestrator(dir);
    const id = crypto.randomUUID();
    const type = ModelType.create(`test/output-${id}`);
    const reports = ["method", "broken", "workflow", "broken-workflow"].map((
      n,
    ) => `${n}-${id}`);
    const nested = async (
      context: MethodContext,
      method: string,
      args: Record<string, unknown>,
    ) => {
      const result = await context.runModel!({
        definition: "inner",
        method,
        arguments: args,
      });
      if (!result.ok) throw new Error(result.error.message);
    };
    const Setting = z.object({
      setting: z.string(),
      port: z.number().optional(),
    });
    modelRegistry.register({
      type,
      version: "2026.12.30.1",
      resources: {
        out: {
          description: "what a method was given",
          schema: Stored,
          lifetime: "infinite",
          garbageCollection: 5,
        },
      },
      reports: reports.slice(0, 2),
      methods: {
        save: {
          description: "stores its arguments",
          arguments: Setting,
          execute: (args: z.infer<typeof Setting>, context) =>
            store(context, args.setting, args.port),
        },
        fail: {
          description: "stores its argument, then fails",
          arguments: Setting,
          execute: async (args: z.infer<typeof Setting>, context) => {
            await store(context, args.setting);
            throw new Error("stopped on purpose");
          },
        },
        outer: {
          description: "has another behavior store its argument",
          arguments: Setting,
          execute: async (args: z.infer<typeof Setting>, context) => {
            await nested(context, "save", args);
            return { dataHandles: [] };
          },
        },
        look: {
          description: "reads the vault and stores nothing",
          arguments: z.object({}),
          execute: async (_args, context) => {
            await context.vaultService!.get(BASELINE_VAULT, "token");
            return { dataHandles: [] };
          },
        },
        reads: {
          description: "stores a value only its nested run read",
          arguments: z.object({}),
          execute: async (_args, context) => {
            await nested(context, "look", {});
            return await store(context, SECRET);
          },
        },
        picky: {
          description: "refuses its argument by naming it",
          arguments: z.object({
            setting: z.string().superRefine((value, ctx) =>
              ctx.addIssue({ code: "custom", message: `not like ${value}` })
            ),
          }),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
    reportRegistry.register(reports[0], {
      description: "echoes what was stored",
      scope: "method",
      execute: async (context) => {
        const text = await reportText(context as MethodReportContext);
        return { markdown: `stored ${text}`, json: { text, [SECRET]: 1 } };
      },
    });
    reportRegistry.register(reports[1], {
      description: "fails with what was stored when that holds the number",
      scope: "method",
      execute: async (context) => {
        const text = await reportText(context as MethodReportContext);
        if (text.includes(NUMBER)) throw new Error(`broken by ${text}`);
        return { markdown: "", json: {} };
      },
    });
    reportRegistry.register(reports[2], {
      description: "echoes the value",
      scope: "workflow",
      execute: () =>
        Promise.resolve({
          markdown: `run stored ${SECRET}`,
          json: { value: SECRET },
        }),
    });
    reportRegistry.register(reports[3], {
      description: "fails with the value",
      scope: "workflow",
      execute: () => Promise.reject(new Error(`run broken by ${SECRET}`)),
    });
    try {
      await o.putSecret("token", SECRET);
      await o.putSecret("number", NUMBER);
      const { definitionRepo } = o.repoContext;
      for (const name of ["subject", "inner"]) {
        await definitionRepo.save(type, Definition.create({ name }));
      }
      await fn({ o, dir, type, workflowReports: reports.slice(2) });
    } finally {
      await o.shutdown();
      o.repoContext.catalogStore.close();
      modelRegistry.invalidateType(type);
      for (const name of reports) reportRegistry.invalidateType(name);
    }
  });
}

/** all the console is given while fn runs */
async function printedBy(fn: () => Promise<void>): Promise<string> {
  const printed: string[] = [];
  const methods = ["log", "error", "warn", "info", "debug"] as const;
  const originals = methods.map((name) => console[name]);
  for (const name of methods) {
    console[name] = (...args: unknown[]) => void printed.push(args.join(" "));
  }
  try {
    await fn();
  } finally {
    methods.forEach((name, i) => console[name] = originals[i]);
  }
  return printed.join("\n");
}

interface Shown {
  events: { kind: string; run?: Result }[];
  json: string;
  plain: string;
}

interface Result {
  status: string;
  runWarnings?: RunWarningView[];
  dataArtifacts?: Artifact[];
  jobs?: {
    steps: { dataArtifacts?: Artifact[]; outputs?: Record<string, unknown> }[];
  }[];
}

interface Artifact {
  name: string;
  attributes?: Record<string, unknown>;
}

const attributesOf = (artifacts: Artifact[] | undefined) =>
  artifacts?.find(({ name }) => name === "out")?.attributes;

async function rendered<E extends { kind: string }>(
  events: E[],
  renderer: (mode: "json" | "log") => { handlers(): EventHandlers<E> },
): Promise<Shown> {
  const print = (mode: "json" | "log") =>
    printedBy(async () => {
      try {
        await consumeStream(
          ReadableStream.from(events) as Parameters<typeof consumeStream<E>>[0],
          renderer(mode).handlers(),
        );
      } catch (error) {
        // as the CLI prints a failure
        console.error(error instanceof Error ? error.message : String(error));
      }
    });
  return {
    events: events as Shown["events"],
    json: await print("json"),
    plain: await print("log"),
  };
}

async function runBehavior(
  fx: Fixture,
  method: string,
  inputs: Record<string, unknown>,
): Promise<Shown> {
  const deps = await createModelMethodRunDeps(fx.dir, fx.o.repoContext);
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: "subject",
      methodName: method,
      inputs,
      lastEvaluated: false,
    }),
  );
  return await rendered(
    events,
    (mode) =>
      createModelMethodRunRenderer(mode, {
        modelName: "subject",
        methodName: method,
      }),
  );
}

function workflowOf(
  steps: [method: string, inputs: Record<string, unknown>][],
  labels?: Record<string, string>,
  reports?: string[],
): Workflow {
  return Workflow.create({
    name: `shows-${crypto.randomUUID()}`,
    ...(reports ? { reports: { require: reports } } : {}),
    jobs: [Job.create({
      name: "main",
      steps: steps.map(([method, inputs], i) =>
        Step.create({
          name: `s${i}`,
          task: StepTask.model("subject", method, inputs),
          ...(labels ? { labels } : {}),
          ...(i > 0
            ? {
              dependsOn: [{
                step: `s${i - 1}`,
                condition: TriggerCondition.succeeded(),
              }],
            }
            : {}),
        })
      ),
    })],
  });
}

async function runWorkflow(
  fx: Fixture,
  workflow: Workflow,
): Promise<Shown> {
  const { repoContext } = fx.o;
  await repoContext.workflowRepo.save(workflow);
  const deps = await createWorkflowRunDeps(fx.dir, repoContext, {
    type: "filesystem",
    path: join(fx.dir, ".swamp"),
  });
  const events = await collect(
    workflowRun(createLibSwampContext(), {
      ...deps,
      resolveCompletedOutputs: true,
    }, {
      workflowIdOrName: workflow.name,
      lastEvaluated: false,
      verbose: true,
    }),
  );
  return await rendered(
    events,
    (mode) =>
      createWorkflowRunRenderer(mode, {
        workflowName: workflow.name,
        verbose: true,
      }),
  );
}

function assertHidden(shown: Shown): void {
  for (const event of shown.events) {
    const text = JSON.stringify(serializeEvent({ ...event }));
    assert(!text.includes(SECRET), `${event.kind} shows it: ${text}`);
  }
  assert(!shown.json.includes(SECRET), `json output shows it: ${shown.json}`);
  assert(!shown.plain.includes(SECRET), `the output shows it: ${shown.plain}`);
}

function resultOf(shown: Shown): Result {
  const run = shown.events.findLast((event) => event.run)?.run;
  assert(run, Deno.inspect(shown.events.at(-1), { depth: 5 }));
  return run;
}

async function stored(fx: Fixture, name: string) {
  const { definitionRepo, unifiedDataRepo } = fx.o.repoContext;
  const definition = await definitionRepo.findByName(fx.type, name);
  const content = await unifiedDataRepo.getContent(
    fx.type,
    definition!.id,
    "out",
  );
  return JSON.parse(new TextDecoder().decode(content!));
}

const IN_STEP = { job: "main", step: "s0" };
const inputs = { setting: REF };
const step = (method: string, args: Record<string, unknown> = inputs) =>
  workflowOf([[method, args]]);
const placed = (method: string, args: Record<string, unknown> = inputs) =>
  workflowOf([[method, args]], LABELS);

async function onWorker(fx: Fixture, workflow: Workflow): Promise<Shown> {
  let shown: Shown | undefined;
  await dispatched(fx.o, fx.dir, LABELS, async () => {
    shown = await runWorkflow(fx, workflow);
    return "";
  });
  return shown!;
}

const CASES: {
  how: string;
  run: (fx: Fixture) => Promise<Shown>;
  storedIn?: "subject" | "inner";
  raisedBy?: "subject" | "inner";
  at?: { job: string; step: string };
}[] = [
  {
    how: "a behavior run",
    run: (fx) => runBehavior(fx, "save", inputs),
    raisedBy: "subject",
  },
  {
    how: "a behavior run whose nested run stores it",
    run: (fx) => runBehavior(fx, "outer", inputs),
    storedIn: "inner",
    raisedBy: "inner",
  },
  {
    how: "a behavior run that stores what its nested run read",
    run: (fx) => runBehavior(fx, "reads", {}),
    raisedBy: "subject",
  },
  {
    how: "a workflow step",
    run: (fx) => runWorkflow(fx, step("save")),
    raisedBy: "subject",
    at: IN_STEP,
  },
  {
    how: "a workflow step whose nested run stores it",
    run: (fx) => runWorkflow(fx, step("outer")),
    storedIn: "inner",
    raisedBy: "inner",
    at: IN_STEP,
  },
  {
    how: "a step on a worker",
    run: (fx) => onWorker(fx, placed("save")),
    raisedBy: "subject",
    at: IN_STEP,
  },
  {
    how: "a step on a worker whose nested run stores it",
    run: (fx) => onWorker(fx, placed("outer")),
    storedIn: "inner",
    raisedBy: "inner",
    at: IN_STEP,
  },
  {
    how:
      "a step on a worker that stores what its nested run read, with no warning,",
    run: (fx) => onWorker(fx, placed("reads", {})),
    // a worker is never told what its nested run read, so it cannot warn
  },
];

for (const { how, run, storedIn = "subject", raisedBy, at } of CASES) {
  Deno.test({
    ...OPTIONS,
    name:
      `run output: ${how} never shows a vault value, and stores it as written (swamp-club#6658)`,
    fn: () =>
      withFixture(async (fx) => {
        const shown = await run(fx);
        assertHidden(shown);
        const result = resultOf(shown);
        assertEquals(result.status, "succeeded", shown.json);
        assertEquals(
          result.runWarnings?.map(({ message, ...rest }) => {
            assertStringIncludes(message, "came from a vault");
            return rest;
          }),
          raisedBy &&
            [{ warning: "vault_value_stored", modelName: raisedBy, ...at }],
        );
        assertEquals(shown.json.includes(`"runWarnings"`), !!raisedBy);
        assertEquals(
          shown.plain.split("came from a vault").length - 1,
          raisedBy ? 1 : 0,
        );
        assertEquals((await stored(fx, storedIn)).setting, SECRET);
      }),
  });
}

Deno.test({
  ...OPTIONS,
  name:
    "run output: a result masks text, whole numbers and keys, keeps the other fields, and reports show in both formats (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      const args = { setting: REF, port: NUMBER_REF };
      const masked = {
        setting: "***",
        port: "***",
        on: true,
        by: { "***": "a", plain: "b" },
      };
      const direct = await runBehavior(fx, "save", args);
      assertHidden(direct);
      assertEquals(attributesOf(resultOf(direct).dataArtifacts), masked);
      assertStringIncludes(direct.json, `"setting": "***"`);
      for (const text of [direct.json, direct.plain]) {
        assertStringIncludes(text, "broken by {");
      }
      assertStringIncludes(direct.json, "stored {");
      assertEquals((await stored(fx, "subject")).port, Number(NUMBER));

      const flow = await runWorkflow(
        fx,
        workflowOf([["save", args]], undefined, fx.workflowReports),
      );
      assertHidden(flow);
      const [shownStep] = resultOf(flow).jobs![0].steps;
      assertEquals(attributesOf(shownStep.dataArtifacts), masked);
      assertStringIncludes(flow.json, `"setting": "***"`);
      assertEquals(shownStep.outputs?.setting, "***");
      assertStringIncludes(flow.json, "run stored ***");
      assertStringIncludes(flow.json, "run broken by ***");
      assertStringIncludes(flow.plain, "run stored ***");
      assertStringIncludes(flow.json, "broken by {");
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: a failed run, its reports and a refused argument never show a vault value (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      for (
        const [method, says] of [
          ["fail", "stopped on purpose"],
          ["picky", "not like ***"],
        ]
      ) {
        const direct = await runBehavior(fx, method, inputs);
        assertHidden(direct);
        assertStringIncludes(direct.plain, says);
        const flow = await runWorkflow(fx, step(method));
        assertHidden(flow);
        assertStringIncludes(flow.json, says);
        assertEquals(resultOf(flow).status, "failed");
      }
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: a later step gets the stored value, and the saved run is not masked by its output (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      const shown = await runWorkflow(
        fx,
        workflowOf([
          ["save", inputs],
          ["save", {
            setting:
              '${{ data.latest("subject", "out").attributes.setting }}-again',
          }],
        ]),
      );
      assertHidden(shown);
      assertEquals((await stored(fx, "subject")).setting, `${SECRET}-again`);
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: a run that stores no vault value has no runWarnings, and shows its data as stored (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      for (
        const shown of [
          await runBehavior(fx, "save", { setting: "plain" }),
          await runWorkflow(fx, step("save", { setting: "plain" })),
        ]
      ) {
        assert(!("runWarnings" in resultOf(shown)));
        assertStringIncludes(shown.json, `"setting": "plain"`);
      }
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: a child workflow's warning reaches its parent's result, and the value does not (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      const child = step("save");
      await fx.o.repoContext.workflowRepo.save(child);
      const shown = await runWorkflow(
        fx,
        Workflow.create({
          name: `parent-${crypto.randomUUID()}`,
          jobs: [Job.create({
            name: "outer",
            steps: [
              Step.create({
                name: "child",
                task: StepTask.workflow(child.name),
              }),
            ],
          })],
        }),
      );
      assertHidden(shown);
      assertEquals(
        resultOf(shown).runWarnings?.map(({ modelName }) => modelName),
        ["subject"],
      );
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: the run record MCP's behavior_run_get reads holds no vault value (swamp-club#6658)",
  fn: () =>
    withFixture(async (fx) => {
      await runBehavior(fx, "save", inputs);
      const deps = await createModelOutputGetDeps(
        fx.dir,
        undefined,
        fx.o.repoContext.definitionRepo,
      );
      const events = await collect(
        modelOutputGet(createLibSwampContext(), deps, "subject"),
      );
      assertEquals(events.at(-1)?.kind, "completed");
      assert(!Deno.inspect(events, { depth: Infinity }).includes(SECRET));
    }),
});

Deno.test({
  ...OPTIONS,
  name:
    "run output: access and worker commands read their record unmasked when the run read the same text from a vault (swamp-club#6658)",
  fn: () =>
    withTempDir(async (dir) => {
      const o = await startBaselineOrchestrator(dir);
      try {
        const name = "ci-runner";
        const same = `\${{ vault.get('${BASELINE_VAULT}', 'same') }}`;
        await o.putSecret("same", name);
        const command = async (args: string[], shows: string) => {
          const root = new Command()
            .globalOption("--json", "JSON output")
            .command("grant", accessGrantCommand)
            .command("integration", accessIntegrationCommand);
          const text = await printedBy(async () => {
            await root.noExit().parse([...args, "--repo-dir", dir, "--json"]);
          });
          assert(!text.includes("***"), text);
          assertStringIncludes(text, shows);
        };
        await command([
          "grant",
          "create",
          "--subject",
          "user:ann",
          "--allow",
          "run",
          "--on",
          `workflow:${name}`,
        ], name);
        await command([
          "integration",
          "register",
          name,
          "--name",
          same,
          "--empty",
        ], name);
        const ctx = createLibSwampContext();
        const args = [ctx, dir, o.repoContext] as const;
        const last = async (
          events: AsyncIterable<{ kind: string; data?: unknown }>,
        ) => {
          const event = (await collect(events)).at(-1);
          assertEquals(event?.kind, "completed", Deno.inspect(event));
          const text = JSON.stringify(event);
          assert(!text.includes("***"), text);
          assertStringIncludes(text, name);
        };
        // a mint and a rotation read what their token's key holds
        await o.putSecret(serverTokenSecretKey(name), name);
        await last(serverTokenCreate(
          ctx,
          await createServerTokenCreateDeps(...args),
          {
            name,
            principalId: "user:ann",
            principalEmail: "ann@example.com",
            durationMs: 3_600_000,
            vaultName: BASELINE_VAULT,
          },
        ));
        await o.putSecret(serverTokenSecretKey(name), name);
        await last(serverTokenRotate(
          ctx,
          await createServerTokenRotateDeps(...args),
          { name },
        ));
        await last(serverTokenRevoke(
          ctx,
          await createServerTokenRevokeDeps(...args),
          { name },
        ));
        await last(workerTokenCreate(
          ctx,
          await createWorkerTokenCreateDeps(...args),
          {
            name: `w-${name}`,
            durationMs: 3_600_000,
            vaultName: BASELINE_VAULT,
          },
        ));
        await last(workerTokenRotate(
          ctx,
          await createWorkerTokenRotateDeps(...args),
          { name: `w-${name}` },
        ));
        const enrolled = `on-${name}`;
        await connectInMemoryWorker(o, enrolled);
        const pruned = (await collect(modelMethodRun(
          ctx,
          await createWorkerModelRunDeps(dir, o.repoContext),
          {
            modelIdOrName: enrolled,
            methodName: "prune_bindings",
            inputs: { machineIds: [`machine-${enrolled}`] },
            lastEvaluated: false,
          },
        ))).at(-1);
        assertEquals(pruned?.kind, "completed", Deno.inspect(pruned));
        const record = JSON.stringify(pruned);
        assertStringIncludes(record, `"bindings":[]`);
        assert(!record.includes("***"), record);
        await last(workerTokenRevoke(
          ctx,
          await createWorkerTokenRevokeDeps(...args),
          { name: `w-${name}` },
        ));
      } finally {
        await o.shutdown();
        o.repoContext.catalogStore.close();
      }
    }),
});

const RESUMES: {
  how: string;
  resume: (ctx: ConnectionContext, workflow: string) => Promise<string>;
}[] = [
  {
    how: "workflow resume",
    resume: async (ctx, workflowIdOrName) =>
      await printedBy(async () =>
        await resumeRunLocally(
          createContext({ json: true }, ["workflow", "resume"]),
          await requireInitializedRepoUnlocked({
            repoDir: ctx.repoDir,
            outputMode: "json",
          }),
          { workflowIdOrName, inputs: {} },
        )
      ),
  },
  { how: "a resume over serve", resume: resumeOverServe },
  {
    how: "a resume over serve that keeps no runs",
    resume: (ctx, workflow) =>
      resumeOverServe({ ...ctx, activeRunRegistry: undefined }, workflow),
  },
];

function frameSocket(): { socket: WebSocket; frames: string[] } {
  const frames: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (data: string) => void frames.push(data),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { socket: socket as unknown as WebSocket, frames };
}

async function resumeOverServe(
  ctx: ConnectionContext,
  workflowIdOrName: string,
): Promise<string> {
  const { socket, frames } = frameSocket();
  await handleWorkflowResume(
    socket,
    ctx,
    "resume",
    { workflowIdOrName },
    new AbortController(),
    null,
  );
  await waitFor(
    () => frames.some((frame) => JSON.parse(frame).type === "done"),
    "the resumed run to end",
  );
  return frames.join("\n");
}

for (const { how, resume } of RESUMES) {
  Deno.test({
    ...OPTIONS,
    name:
      `run output: ${how} masks what its own steps stored, and lists their warnings (swamp-club#6658)`,
    fn: () =>
      withFixture(async (fx) => {
        const workflow = Workflow.create({
          name: `gated-${crypto.randomUUID()}`,
          jobs: [Job.create({
            name: "main",
            steps: [
              Step.create({
                name: "gate",
                task: StepTask.manualApproval("Go on"),
              }),
              Step.create({
                name: "s0",
                task: StepTask.model("subject", "save", inputs),
                dependsOn: [{
                  step: "gate",
                  condition: TriggerCondition.succeeded(),
                }],
              }),
            ],
          })],
        });
        const paused = await runWorkflow(fx, workflow);
        assertEquals(paused.events.at(-1)?.kind, "suspended");
        const ctx = {
          repoDir: fx.dir,
          repoContext: fx.o.repoContext,
          datastoreConfig: {
            type: "filesystem",
            path: join(fx.dir, ".swamp"),
          },
          authConfig: { mode: "none" },
          activeRunRegistry: new ActiveRunRegistry(),
          serveOptions: {},
        } as unknown as ConnectionContext;
        const { socket, frames } = frameSocket();
        await handleWorkflowApprove(
          socket,
          ctx,
          "approve",
          { workflowIdOrName: workflow.name, stepName: "gate" },
          new AbortController(),
          null,
        );
        assertEquals(JSON.parse(frames[0]).type, "workflow.approve", frames[0]);

        const text = await resume(ctx, workflow.name);
        assert(!text.includes(SECRET), text);
        const listed = text.slice(text.indexOf(`"runWarnings"`));
        assertStringIncludes(listed, `"runWarnings"`, text);
        assertStringIncludes(listed, "vault_value_stored");
        assertEquals((await stored(fx, "subject")).setting, SECRET);
      }),
  });
}
