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
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { walk } from "@std/fs";
import { join } from "@std/path";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import {
  type MethodContext,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { VaultConfig } from "../src/domain/vaults/vault_config.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import {
  createModelMethodRunDeps,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { collect } from "../src/libswamp/testing.ts";
import "../src/domain/models/models.ts";
import {
  type ReadableSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const VAULT = "creds";
const KEY = "api_token";

interface Fixture {
  repo: ReturnType<typeof createRepositoryContext>;
  dir: string;
  secret: string;
  /** what a later run of the reader read back */
  stored: unknown[];
}

async function withRepo(fn: (fx: Fixture) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-method-vault-read-" });
  const repo = createRepositoryContext({ repoDir: dir });
  const readerType = ModelType.create(`test/reader-${crypto.randomUUID()}`);
  const callerType = ModelType.create(`test/caller-${crypto.randomUUID()}`);
  const secret = `canary-${crypto.randomUUID()}`;
  const stored: unknown[] = [];
  modelRegistry.register({
    type: readerType,
    version: "2026.12.29.1",
    resources: {
      out: {
        description: "The value in a plain field and in a sensitive one",
        schema: z.object({
          plain: z.string(),
          token: z.string().meta({ sensitive: true }),
        }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      show: {
        description: "Reads the vault, then logs and stores the value",
        arguments: z.object({}),
        execute: async (_args, context) => {
          const read = await context.vaultService!.get(VAULT, KEY);
          context.logger.info("logged {read}", { read });
          const handle = await context.writeResource!("out", "out", {
            plain: `stored ${read}`,
            token: read,
          });
          return { dataHandles: [handle] };
        },
      },
      reread: {
        description: "Reads back what an earlier run stored",
        arguments: z.object({}),
        execute: async (_args, context) => {
          stored.push(await context.readResource!("out"));
          return { dataHandles: [] };
        },
      },
      fail: {
        description: "Reads the vault, then throws with the value",
        arguments: z.object({}),
        execute: async (_args, context) => {
          const read = await context.vaultService!.get(VAULT, KEY);
          throw new Error(`refused for ${read}`);
        },
      },
    },
  });
  const callReader = async (
    method: string,
    context: MethodContext,
  ) => {
    const result = await context.runModel!({ definition: "reader", method });
    if (!result.ok) throw new Error(result.error.message);
    return { dataHandles: [] };
  };
  modelRegistry.register({
    type: callerType,
    version: "2026.12.29.1",
    methods: {
      show: {
        description: "Runs the reader's show",
        arguments: z.object({}),
        execute: (_args, context) => callReader("show", context),
      },
      fail: {
        description: "Runs the reader's fail and rethrows",
        arguments: z.object({}),
        execute: (_args, context) => callReader("fail", context),
      },
    },
  });
  try {
    await repo.vaultConfigRepo.save(
      VaultConfig.create(crypto.randomUUID(), VAULT, "local_encryption", {
        auto_generate: true,
      }),
    );
    await (await VaultService.fromRepository(dir)).put(VAULT, KEY, secret);
    await repo.definitionRepo.save(
      readerType,
      Definition.create({ name: "reader" }),
    );
    await repo.definitionRepo.save(
      callerType,
      Definition.create({ name: "caller" }),
    );
    await fn({ repo, dir, secret, stored });
  } finally {
    repo.catalogStore.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function runMethod(
  fx: Fixture,
  behavior: string,
  method: string,
): Promise<string> {
  const deps = await createModelMethodRunDeps(fx.dir, fx.repo);
  const events = await collect(
    modelMethodRun(createLibSwampContext(), deps, {
      modelIdOrName: behavior,
      methodName: method,
      inputs: {},
      lastEvaluated: false,
    }),
  );
  return Deno.inspect(events, { depth: Infinity, strAbbreviateSize: Infinity });
}

async function runStep(
  fx: Fixture,
  behavior: string,
  method: string,
): Promise<string> {
  const workflow = Workflow.create({
    name: "read-in-a-step",
    jobs: [Job.create({
      name: "main",
      steps: [
        Step.create({ name: "s", task: StepTask.model(behavior, method) }),
      ],
    })],
  });
  await fx.repo.workflowRepo.save(workflow);
  const deps = await createWorkflowRunDeps(fx.dir, fx.repo, {
    type: "filesystem",
    path: join(fx.dir, ".swamp"),
  });
  const service = deps.createExecutionService(
    fx.repo.workflowRepo,
    fx.repo.workflowRunRepo,
    fx.dir,
    fx.repo.catalogStore,
  );
  const events = [];
  for await (const event of service.run(workflow.name)) {
    events.push(
      event.kind === "completed" ? { run: event.run.toData() } : event,
    );
  }
  return Deno.inspect(events, { depth: Infinity, strAbbreviateSize: Infinity });
}

const CONSOLE_METHODS = ["debug", "info", "log", "warn", "error"] as const;

/** a nested run logs to the console, any other run into its event stream */
async function shownBy(fn: () => Promise<string>): Promise<string> {
  const lines: string[] = [];
  const original = CONSOLE_METHODS.map((name) =>
    [name, console[name]] as const
  );
  for (const name of CONSOLE_METHODS) {
    console[name] = (...args: unknown[]) => void lines.push(args.join(" "));
  }
  try {
    lines.push(await fn());
  } finally {
    for (const [name, method] of original) console[name] = method;
  }
  return lines.join("\n");
}

const RESOURCE_FILE = /[\\/]\.swamp[\\/]data[\\/].*[\\/]out[\\/]\d+[\\/]raw$/;

async function onDisk(
  fx: Fixture,
): Promise<{ text: string; holding: string[] }> {
  let text = "";
  const holding: string[] = [];
  for await (const entry of walk(fx.dir, { includeDirs: false })) {
    const content = await Deno.readTextFile(entry.path);
    if (content.includes(fx.secret)) holding.push(entry.path);
    text += content;
  }
  return { text, holding };
}

function assertMaskedSpans(
  fx: Fixture,
  spans: readonly ReadableSpan[],
  shown: string | undefined,
): void {
  const exported = JSON.stringify(
    spans.map(({ name, attributes, status, events }) => ({
      name,
      attributes,
      status,
      events,
    })),
  );
  assert(spans.length > 0, "no spans");
  assert(!exported.includes(fx.secret), "a span holds the secret");
  if (shown !== undefined) assertStringIncludes(exported, shown);
}

for (
  const { path, run, behavior } of [
    { path: "a direct run", run: runMethod, behavior: "reader" },
    { path: "a nested run", run: runMethod, behavior: "caller" },
    { path: "a workflow step", run: runStep, behavior: "reader" },
    { path: "a step's nested run", run: runStep, behavior: "caller" },
  ]
) {
  Deno.test(`context.vaultService.get: ${path} masks the value it logs, and stores its data as the method wrote it`, async () => {
    await withRepo(async (fx) => {
      await withCapturedSpans(async (spans) => {
        const shown = await shownBy(() => run(fx, behavior, "show"));
        assertMatch(shown, /logged "?\*\*\*/);
        assertStringIncludes(shown, "unmasked, in plain.");
        // the data a run reports is the data it stored
        const rest = shown.replaceAll(`stored ${fx.secret}`, "");
        assert(!rest.includes(fx.secret), "the run shows the secret");
        assertMaskedSpans(fx, spans, undefined);
      });
      const { holding } = await onDisk(fx);
      assertEquals(holding.length, 1, holding.join("\n"));
      assertMatch(holding[0], RESOURCE_FILE);

      await runMethod(fx, "reader", "reread");
      assertEquals(fx.stored, [
        { plain: `stored ${fx.secret}`, token: fx.secret },
      ]);
    });
  });

  Deno.test(`context.vaultService.get: ${path} masks the value in a thrown error, on disk and in its spans`, async () => {
    await withRepo(async (fx) => {
      await withCapturedSpans(async (spans) => {
        const reported = await run(fx, behavior, "fail");
        assert(!reported.includes(fx.secret), "the run reports the secret");
        assertStringIncludes(reported, "refused for ***");
        assertMaskedSpans(fx, spans, "refused for ***");
      });
      const { text, holding } = await onDisk(fx);
      assertEquals(holding, []);
      assertStringIncludes(text, "refused for ***");
    });
  });
}

Deno.test("context.vaultService.get: storing the value in a plain field warns with the field's name, and a sensitive one does not", async () => {
  await withRepo(async (fx) => {
    const reported = await runMethod(fx, "reader", "show");
    assertStringIncludes(reported, "vault_value_stored_warning");
    assertStringIncludes(reported, "unmasked, in plain.");
    assertStringIncludes(reported, "logged ***");
  });
});
