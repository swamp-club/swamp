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

/**
 * what a vault.get argument's value does to the data a behavior stores, over
 * every way a method can run
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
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
import { SHELL_MODEL_TYPE } from "../src/domain/models/command/shell/shell_model.ts";
import {
  type DispatchParams,
  type DispatchResult,
  WorkerMethod,
} from "../src/domain/remote/protocol.ts";
import { setRemoteStepDispatcher } from "../src/domain/remote/remote_dispatch.ts";
import {
  createStdioReader,
  StdioTransport,
} from "../src/domain/remote/stdio_transport.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import { runDispatchRunner } from "../src/worker/exec_dispatch.ts";
import {
  BASELINE_VAULT,
  type BaselineOrchestrator,
  canary,
  connectInMemoryWorker,
  startBaselineOrchestrator,
  withTempDir,
} from "./remote_secrets_baseline_harness.ts";

await initializeLogging({});

const LABELS = { tier: "baseline" };

/** plain settings an operator might keep in a vault beside the secrets */
const SETTINGS = {
  region: "us-east-1",
  port: "5432",
  tls: "true",
  table: "orders",
  alice: "alice",
  bobby: "bobby",
};
const ARN = "arn:aws:dynamodb:us-east-1:123456789012:table/orders";

const vaultRef = (key: string) =>
  `\${{ vault.get('${BASELINE_VAULT}', '${key}') }}`;

interface Fixture {
  o: BaselineOrchestrator;
  dir: string;
  settingsType: ModelType;
  password: string;
}

const Settings = z.object({
  region: z.string(),
  port: z.number(),
  tls: z.boolean(),
  table: z.string(),
  owners: z.array(z.string()),
  password: z.string().meta({ sensitive: true }),
});

function registerTypes(): { settings: ModelType; caller: ModelType } {
  const id = crypto.randomUUID();
  const settings = ModelType.create(`test/settings-${id}`);
  const caller = ModelType.create(`test/caller-${id}`);
  modelRegistry.register({
    type: settings,
    version: "2026.12.29.1",
    resources: {
      out: {
        description: "The settings a method was given",
        schema: z.object({
          region: z.string(),
          port: z.number(),
          tls: z.boolean(),
          arn: z.string(),
          owners: z.record(z.string(), z.string()),
          tableInfo: z.object({ orders: z.string() }),
          echo: z.string(),
        }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
      plain: {
        description: "Text no vault value reached",
        schema: z.object({ region: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      write: {
        description: "Stores its arguments",
        arguments: Settings,
        execute: async (args: z.infer<typeof Settings>, context) => {
          context.logger.info("in {region} as {password}", {
            region: args.region,
            password: args.password,
          });
          const handle = await context.writeResource!("out", "out", {
            region: args.region,
            port: args.port,
            tls: args.tls,
            arn:
              `arn:aws:dynamodb:${args.region}:123456789012:table/${args.table}`,
            owners: Object.fromEntries(
              args.owners.map((owner, index) => [owner, `team-${index}`]),
            ),
            tableInfo: { orders: "found" },
            echo: `signed in with ${args.password}`,
          });
          return { dataHandles: [handle] };
        },
      },
      plain: {
        description: "Stores a region of its own",
        arguments: z.object({}),
        execute: async (_args, context) => ({
          dataHandles: [
            await context.writeResource!("plain", "plain", {
              region: "us-east-1",
            }),
          ],
        }),
      },
    },
  });
  const run = async (
    context: MethodContext,
    definition: string,
    method: string,
    args: Record<string, unknown>,
  ) => {
    const result = await context.runModel!({
      definition,
      method,
      arguments: args,
    });
    if (!result.ok) throw new Error(result.error.message);
    return { dataHandles: [] };
  };
  modelRegistry.register({
    type: caller,
    version: "2026.12.29.1",
    methods: {
      write: {
        description: "Passes its arguments to the settings behavior",
        arguments: Settings,
        execute: (args: z.infer<typeof Settings>, context) =>
          run(context, "target", "write", args),
      },
      shell: {
        description: "Passes a region to a shell command",
        arguments: z.object({ region: z.string() }),
        execute: ({ region }: { region: string }, context) =>
          run(context, "command", "execute", {
            run: 'echo "nested $REGION"',
            env: { REGION: region },
          }),
      },
    },
  });
  return { settings, caller };
}

const ARGUMENTS = {
  region: vaultRef("region"),
  port: vaultRef("port"),
  tls: vaultRef("tls"),
  table: vaultRef("table"),
  owners: [vaultRef("alice"), vaultRef("bobby")],
  password: vaultRef("password"),
};

async function withFixture(fn: (fx: Fixture) => Promise<void>): Promise<void> {
  await withTempDir(async (dir) => {
    const o = await startBaselineOrchestrator(dir);
    const types = registerTypes();
    try {
      const password = canary("password");
      for (const [key, value] of Object.entries({ ...SETTINGS, password })) {
        await o.putSecret(key, value);
      }
      const { definitionRepo } = o.repoContext;
      await definitionRepo.save(
        types.settings,
        Definition.create({
          name: "settings",
          methods: { write: { arguments: ARGUMENTS } },
        }),
      );
      await definitionRepo.save(
        types.settings,
        Definition.create({ name: "target" }),
      );
      await definitionRepo.save(
        types.caller,
        Definition.create({
          name: "caller",
          methods: {
            write: { arguments: ARGUMENTS },
            shell: { arguments: { region: vaultRef("region") } },
          },
        }),
      );
      await definitionRepo.save(
        SHELL_MODEL_TYPE,
        Definition.create({
          name: "command",
          methods: { execute: { arguments: { run: "true" } } },
        }),
      );
      await definitionRepo.save(
        SHELL_MODEL_TYPE,
        Definition.create({
          name: "region-command",
          methods: {
            execute: {
              arguments: {
                run: 'echo "direct $REGION"; echo "err $REGION" >&2',
                env: { REGION: vaultRef("region") },
              },
            },
          },
        }),
      );
      await fn({ o, dir, settingsType: types.settings, password });
    } finally {
      await o.shutdown();
      o.repoContext.catalogStore.close();
      modelRegistry.invalidateType(types.settings);
      modelRegistry.invalidateType(types.caller);
    }
  });
}

const inspect = (events: unknown) =>
  Deno.inspect(events, { depth: Infinity, strAbbreviateSize: Infinity });

async function runDirect(
  fx: Fixture,
  behavior: string,
  method: string,
): Promise<string> {
  const deps = await createModelMethodRunDeps(fx.dir, fx.o.repoContext);
  return inspect(
    await collect(modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: behavior,
      methodName: method,
      inputs: {},
      lastEvaluated: false,
    })),
  );
}

async function runSteps(
  fx: Fixture,
  steps: readonly (readonly [behavior: string, method: string])[],
  labels?: Record<string, string>,
): Promise<string> {
  const { repoContext } = fx.o;
  const workflow = Workflow.create({
    name: `stores-${crypto.randomUUID()}`,
    jobs: [Job.create({
      name: "main",
      steps: steps.map(([behavior, method], index) =>
        Step.create({
          name: `s${index}`,
          task: StepTask.model(behavior, method),
          ...(labels ? { labels } : {}),
          ...(index > 0
            ? {
              dependsOn: [{
                step: `s${index - 1}`,
                condition: TriggerCondition.succeeded(),
              }],
            }
            : {}),
        })
      ),
    })],
  });
  await repoContext.workflowRepo.save(workflow);
  const deps = await createWorkflowRunDeps(fx.dir, repoContext, {
    type: "filesystem",
    path: join(fx.dir, ".swamp"),
  });
  const service = deps.createExecutionService(
    repoContext.workflowRepo,
    repoContext.workflowRunRepo,
    fx.dir,
    repoContext.catalogStore,
  );
  const events: unknown[] = [];
  let status: string | undefined;
  for await (const event of service.run(workflow.name)) {
    if (event.kind === "completed") status = event.run.status;
    events.push(event.kind === "completed" ? event.run.toData() : event);
  }
  const reported = inspect(events);
  assertEquals(status, "succeeded", reported);
  return reported;
}

/** a worker whose runner executes the method in this process */
async function dispatched(
  fx: Fixture,
  fn: () => Promise<string>,
): Promise<string> {
  const workerEvents: string[] = [];
  const worker = await connectInMemoryWorker(
    fx.o,
    `w-${crypto.randomUUID().slice(0, 8)}`,
    LABELS,
  );
  worker.channel.register(WorkerMethod.dispatch, async (raw) => {
    const params = raw as DispatchParams & { dispatchCredential?: string };
    const stdin = new TransformStream<Uint8Array, Uint8Array>();
    const input = new StdioTransport(stdin.writable);
    input.send(JSON.stringify({
      sessionCredential: params.dispatchCredential ?? "",
      dataPlaneUrl: fx.o.dataPlaneUrl,
      cacheDirPath: join(fx.dir, "worker-cache"),
      dispatch: params,
    }));
    const written: Uint8Array[] = [];
    await runDispatchRunner(
      stdin.readable,
      new WritableStream<Uint8Array>({ write: (c) => void written.push(c) }),
    );
    input.close();
    await stdin.writable.close();
    let result: DispatchResult | undefined;
    await createStdioReader(
      ReadableStream.from(written),
      (text) => {
        const frame = JSON.parse(text);
        if (frame.type === "runner.result") result = frame.result;
        if (text.includes("runner.event")) workerEvents.push(text);
      },
      () => {},
    );
    assert(result, "the runner sent a result");
    return result;
  });
  setRemoteStepDispatcher(fx.o.dispatchService);
  try {
    return [await fn(), ...workerEvents].join("\n");
  } finally {
    setRemoteStepDispatcher(null);
  }
}

async function storedBy(
  fx: Fixture,
  type: ModelType,
  behavior: string,
  name: string,
): Promise<Record<string, unknown>> {
  const { definitionRepo, unifiedDataRepo } = fx.o.repoContext;
  const definition = await definitionRepo.findByName(type, behavior);
  const content = await unifiedDataRepo.getContent(type, definition!.id, name);
  assert(content, `${behavior} stored ${name}`);
  return JSON.parse(new TextDecoder().decode(content));
}

async function filesHolding(fx: Fixture, text: string): Promise<string[]> {
  const holding: string[] = [];
  for await (const entry of walk(fx.dir, { includeDirs: false })) {
    if ((await Deno.readTextFile(entry.path)).includes(text)) {
      holding.push(entry.path);
    }
  }
  return holding;
}

const RUNS: {
  how: string;
  target: string;
  run: (fx: Fixture) => Promise<string>;
}[] = [
  {
    how: "a direct run",
    target: "settings",
    run: (fx) => runDirect(fx, "settings", "write"),
  },
  {
    how: "a nested run",
    target: "target",
    run: (fx) => runDirect(fx, "caller", "write"),
  },
  {
    how: "a workflow step",
    target: "settings",
    run: (fx) => runSteps(fx, [["settings", "write"]]),
  },
  {
    how: "a step's nested run",
    target: "target",
    run: (fx) => runSteps(fx, [["caller", "write"]]),
  },
  {
    how: "a dispatched step",
    target: "settings",
    run: (fx) =>
      dispatched(fx, () => runSteps(fx, [["settings", "write"]], LABELS)),
  },
];

const OPTIONS = { sanitizeOps: false, sanitizeResources: false };

for (const { how, target, run } of RUNS) {
  Deno.test({
    ...OPTIONS,
    name:
      `vault.get argument: ${how} stores unmarked values as the method wrote them, and masks a marked one`,
    fn: () =>
      withFixture(async (fx) => {
        const reported = await run(fx);
        assertEquals(await storedBy(fx, fx.settingsType, target, "out"), {
          region: "us-east-1",
          port: 5432,
          tls: true,
          arn: ARN,
          owners: { alice: "team-0", bobby: "team-1" },
          tableInfo: { orders: "found" },
          echo: "signed in with ***",
        });
        assertEquals(await filesHolding(fx, fx.password), []);
        // a nested run logs to the console, not into the events
        if (target === "settings") {
          assertMatch(reported, /in "?\*\*\*"? as "?\*\*\*/);
        }
        assert(!reported.includes("in us-east-1"), "the log shows a value");
        assert(
          !reported.includes(`as ${fx.password}`),
          "the log shows a value",
        );
      }),
  });
}

Deno.test({
  ...OPTIONS,
  name:
    "vault.get argument: a dispatched step warns once, naming the fields and not their values",
  fn: () =>
    withFixture(async (fx) => {
      const reported = await dispatched(
        fx,
        () => runSteps(fx, [["settings", "write"]], LABELS),
      );
      const raised = reported.split("vault_value_stored_warning").length - 1;
      assertEquals(raised, 1, reported);
      assertStringIncludes(reported, "came from a vault, unmasked, in ");
      assert(!reported.includes("owners.alice"), "the warning shows a name");
    }),
});

for (const placed of [false, true]) {
  Deno.test({
    ...OPTIONS,
    ignore: Deno.build.os === "windows",
    name: `vault.get argument: a ${
      placed ? "dispatched" : "local"
    } shell command masks the value in its own stored output, and a later step's plain text is untouched`,
    fn: () =>
      withFixture(async (fx) => {
        const steps = [["region-command", "execute"], ["target", "plain"]] as [
          string,
          string,
        ][];
        await (placed
          ? dispatched(fx, () => runSteps(fx, steps, LABELS))
          : runSteps(fx, steps));
        const shell = await storedBy(
          fx,
          SHELL_MODEL_TYPE,
          "region-command",
          "result",
        );
        assertEquals([shell.stdout, shell.stderr], ["direct ***", "err ***"]);
        assertEquals(await storedBy(fx, fx.settingsType, "target", "plain"), {
          region: "us-east-1",
        });
      }),
  });
}

Deno.test({
  ...OPTIONS,
  ignore: Deno.build.os === "windows",
  name:
    "vault.get argument: a shell command another behavior runs masks the value it was passed",
  fn: () =>
    withFixture(async (fx) => {
      await runDirect(fx, "caller", "shell");
      const shell = await storedBy(fx, SHELL_MODEL_TYPE, "command", "result");
      assertEquals(shell.stdout, "nested ***");
    }),
});
