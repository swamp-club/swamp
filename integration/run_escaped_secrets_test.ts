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
import { walk } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { MethodReportContext } from "../src/domain/reports/report_context.ts";
import { reportRegistry } from "../src/domain/reports/report_registry.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import { workflowRun } from "../src/libswamp/workflows/run.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import { serializeEvent } from "../src/serve/serializer.ts";
import {
  BASELINE_VAULT,
  type BaselineOrchestrator,
  captureRunnerStderr,
  dispatched,
  startBaselineOrchestrator,
  withTempDir,
} from "./remote_secrets_baseline_harness.ts";
import {
  createServeCtx,
  errorFrame,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";
import { createVault } from "./serve_run_vault_scope_harness.ts";

await initializeLogging({});

/** beside every awkward character, so any part of a secret left readable shows */
const MARK = "Zq81";
const SECRETS: Record<string, string> = {
  "a quote mark": `${MARK}"${MARK}`,
  "a line break": `${MARK}\n${MARK}`,
  "a backslash": `${MARK}\\${MARK}`,
  "all three": `${MARK}"${MARK}\\${MARK}\n${MARK}\\"${MARK}`,
  "the shape of a key": `-----BEGIN "KEY"-----\n${MARK}+/\\n${MARK}==\n${MARK}`,
};
const LABELS = { tier: "escaped" };
const OPTIONS = { sanitizeOps: false, sanitizeResources: false };
const REF = `\${{ vault.get('${BASELINE_VAULT}', 'token') }}`;

const once = (text: string) => JSON.stringify({ s: text });
const forms = (secret: string) => ({
  once: once(secret),
  twice: once(once(secret)),
  thrice: once(once(once(secret))),
  named: { [once(once(secret))]: "kept" },
});

const Stored = z.object({
  once: z.string(),
  twice: z.string(),
  thrice: z.string(),
  named: z.record(z.string(), z.string()),
});
const Marked = z.object({ secret: z.string().meta({ sensitive: true }) });
const Plain = z.object({ secret: z.string() });

interface Fixture {
  o: BaselineOrchestrator;
  dir: string;
  type: ModelType;
  report: string;
}

/** a behavior that puts its argument into JSON text, in data, logs and errors */
function registerBehavior(type: ModelType, report?: string): void {
  const save = async (
    { secret }: { secret: string },
    context: MethodContext,
  ) => {
    context.logger.info(`logs ${once(once(secret))}`);
    context.logger.info("logs {value}", { value: { deep: once(secret) } });
    return {
      dataHandles: [await context.writeResource!("out", "out", forms(secret))],
    };
  };
  modelRegistry.register({
    type,
    version: "2026.12.30.1",
    resources: {
      out: {
        description: "JSON text that holds the argument",
        schema: Stored,
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    ...(report ? { reports: [report] } : {}),
    methods: {
      save: { description: "stores it", arguments: Marked, execute: save },
      plain: {
        description: "stores it from an unmarked argument",
        arguments: Plain,
        execute: save,
      },
      tag: {
        description: "names it in a tag of a behavior it creates",
        arguments: Marked,
        execute: async ({ secret }: z.infer<typeof Marked>, context) => {
          const result = await context.runModel!({
            modelType: type.normalized,
            name: "tagged",
            method: "plain",
            arguments: { secret: "x" },
            definitionTags: { note: once(once(secret)) },
          });
          throw new Error(result.ok ? "was tagged" : result.error.message);
        },
      },
      fail: {
        description: "stores it, then fails naming it",
        arguments: Marked,
        execute: async (args: z.infer<typeof Marked>, context) => {
          await save(args, context);
          throw new Error(`stopped by ${once(once(args.secret))}`);
        },
      },
    },
  });
}

async function withFixture(
  secret: string,
  fn: (fx: Fixture) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const o = await startBaselineOrchestrator(dir);
    const id = crypto.randomUUID();
    const type = ModelType.create(`test/escaped-${id}`);
    const report = `escaped-${id}`;
    registerBehavior(type, report);
    reportRegistry.register(report, {
      description: "echoes what was stored",
      scope: "method",
      execute: async (raw) => {
        const context = raw as MethodReportContext;
        const handle = context.dataHandles.find(({ name }) => name === "out");
        const content = handle && await context.dataRepository.getContent(
          context.modelType,
          context.modelId,
          handle.name,
          handle.version,
        );
        const text = once(new TextDecoder().decode(content!));
        return { markdown: `says ${text}`, json: { [text]: text } };
      },
    });
    try {
      await o.putSecret("token", secret);
      await o.repoContext.definitionRepo.save(
        type,
        Definition.create({ name: "subject" }),
      );
      await fn({ o, dir, type, report });
    } finally {
      await o.shutdown();
      o.repoContext.catalogStore.close();
      modelRegistry.invalidateType(type);
      reportRegistry.invalidateType(report);
    }
  });
}

const eventText = (events: object[]) =>
  events.map((event) =>
    JSON.stringify(serializeEvent({ ...event } as { kind: string }))
  ).join("\n");

async function runBehavior(fx: Fixture, method: string): Promise<string> {
  return eventText(
    await collect(modelMethodRun(
      createLibSwampContext(),
      await createModelMethodRunDeps(fx.dir, fx.o.repoContext),
      {
        modelIdOrName: "subject",
        methodName: method,
        inputs: { secret: REF },
        lastEvaluated: false,
      },
    )),
  );
}

async function runStep(
  fx: Fixture,
  task: StepTask,
  labels?: Record<string, string>,
): Promise<string> {
  const workflow = Workflow.create({
    name: `escaped-${crypto.randomUUID()}`,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "s", task, ...(labels ? { labels } : {}) })],
    })],
  });
  await fx.o.repoContext.workflowRepo.save(workflow);
  const deps = await createWorkflowRunDeps(fx.dir, fx.o.repoContext, {
    type: "filesystem",
    path: join(fx.dir, ".swamp"),
  });
  return eventText(
    await collect(workflowRun(
      createLibSwampContext(),
      { ...deps, resolveCompletedOutputs: true },
      {
        workflowIdOrName: workflow.name,
        lastEvaluated: false,
        verbose: true,
      },
    )),
  );
}

/** every file the run left: data, run records, reports, logs and the catalog */
async function filesHolding(dir: string, text: string): Promise<string[]> {
  const holding: string[] = [];
  for await (const { path } of walk(dir, { includeDirs: false })) {
    const content = new TextDecoder("latin1").decode(await Deno.readFile(path));
    if (content.includes(text)) holding.push(path);
  }
  return holding;
}

async function assertNowhere(
  fx: Fixture,
  run: () => Promise<string>,
): Promise<string> {
  let shown = "";
  const logs = await captureRunnerStderr(async () => {
    shown = await run();
  });
  assert(!shown.includes(MARK), `the run shows it: ${shown}`);
  assertEquals(logs.filter((line) => line.includes(MARK)), []);
  assertEquals(await filesHolding(fx.dir, MARK), []);
  return shown;
}

async function stored(fx: Fixture): Promise<unknown> {
  const { definitionRepo, unifiedDataRepo } = fx.o.repoContext;
  const definition = await definitionRepo.findByName(fx.type, "subject");
  const content = await unifiedDataRepo.getContent(
    fx.type,
    definition!.id,
    "out",
  );
  return JSON.parse(new TextDecoder().decode(content!));
}

const task = (method: string) =>
  StepTask.model("subject", method, { secret: REF });

const RUNS: Record<string, (fx: Fixture, method: string) => Promise<string>> = {
  "a behavior run": runBehavior,
  "a workflow step": (fx, method) => runStep(fx, task(method)),
  "a step on a worker": async (fx, method) => {
    let shown = "";
    await dispatched(fx.o, fx.dir, LABELS, async () => {
      shown = await runStep(fx, task(method), LABELS);
      return "";
    });
    return shown;
  },
};

for (const [holding, secret] of Object.entries(SECRETS)) {
  for (const [how, run] of Object.entries(RUNS)) {
    Deno.test({
      ...OPTIONS,
      name:
        `escaped secrets: ${how} leaves a marked secret with ${holding} readable nowhere (swamp-club#6672)`,
      fn: () =>
        withFixture(secret, async (fx) => {
          const shown = await assertNowhere(fx, () => run(fx, "save"));
          assertStringIncludes(shown, "***");
          assertEquals(await stored(fx), forms("***"));
          const failed = await assertNowhere(fx, () => run(fx, "fail"));
          assertStringIncludes(failed, "stopped by ");
        }),
    });
  }

  Deno.test({
    ...OPTIONS,
    name:
      `escaped secrets: a command that prints JSON holding a secret with ${holding} leaves it readable nowhere (swamp-club#6672)`,
    ignore: Deno.build.os === "windows",
    fn: () =>
      withFixture(secret, (fx) =>
        withTempDir(async (outside) => {
          const file = join(outside, "printed.json");
          await Deno.writeTextFile(file, once(once(secret)) + "\n");
          const shown = await assertNowhere(
            fx,
            () =>
              runStep(
                fx,
                StepTask.directExecution("command/shell", "prints", "execute", {
                  run: `cat '${file}'`,
                  env: { TOKEN: REF },
                }),
              ),
          );
          assertStringIncludes(shown, JSON.stringify(once(once("***"))));
        })),
  });

  Deno.test({
    ...OPTIONS,
    name:
      `escaped secrets: an unmarked secret with ${holding} is stored as written, shown masked, and warned about (swamp-club#6672)`,
    fn: () =>
      withFixture(secret, async (fx) => {
        for (const how of ["a behavior run", "a workflow step"]) {
          const shown = await RUNS[how](fx, "plain");
          assert(!shown.includes(MARK), shown);
          assertStringIncludes(shown, "vault_value_stored");
          assertEquals(await stored(fx), forms(secret));
        }
      }),
  });

  Deno.test({
    ...OPTIONS,
    name:
      `escaped secrets: a tag whose JSON text holds a secret with ${holding} is refused (swamp-club#6672)`,
    fn: () =>
      withFixture(secret, async (fx) => {
        const shown = await assertNowhere(fx, () => runBehavior(fx, "tag"));
        assertStringIncludes(shown, "which a tag cannot store");
        assertEquals(
          await fx.o.repoContext.definitionRepo.findByName(fx.type, "tagged"),
          null,
        );
      }),
  });
}

for (const detached of [true, false]) {
  Deno.test({
    ...OPTIONS,
    name:
      `escaped secrets: serve sends a client no part of one (detached: ${detached}) (swamp-club#6672)`,
    fn: () =>
      withServeRepo(async (repo) => {
        const type = ModelType.create(`test/escaped-${crypto.randomUUID()}`);
        registerBehavior(type);
        try {
          await repo.repoContext.definitionRepo.save(
            type,
            Definition.create({ name: "asked" }),
          );
          let i = 0;
          for (const secret of Object.values(SECRETS)) {
            const vault = `v${i++}`;
            await createVault(repo.repoDir, vault, secret);
            for (const method of ["save", "plain", "fail"]) {
              const frames = await sendRequest(
                createServeCtx(repo, undefined, { detached }),
                {
                  type: "model.method.run",
                  id: `${vault}-${method}`,
                  payload: {
                    modelIdOrName: "asked",
                    methodName: method,
                    inputs: {
                      secret: `\${{ vault.get('${vault}', 'password') }}`,
                    },
                  },
                },
              );
              const text = JSON.stringify(frames);
              if (method !== "fail") {
                assertEquals(errorFrame(frames), undefined, text);
              }
              assertStringIncludes(text, "***");
              assert(!text.includes(MARK), text);
            }
          }
        } finally {
          modelRegistry.invalidateType(type);
        }
      }),
  });
}
