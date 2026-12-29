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

// the raw text of each ${{ ... }} keys values in every pass, so all must agree
// where an expression holding }} inside a string ends

import { assertEquals, assertThrows } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";

import { DefinitionExpressionEvaluator } from "../src/domain/workflows/expression_evaluators.ts";
import { DefaultMethodExecutionService } from "../src/domain/models/method_execution_service.ts";
import { buildMethodContext } from "../src/domain/models/method_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { MethodDefinition } from "../src/domain/models/model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { TriggerInputResolver } from "../src/domain/workflows/trigger_input_resolver.ts";
import { DeferredExpressionSchema } from "../src/domain/expressions/deferred_expression.ts";
import { scanTemplateSyntax } from "../src/domain/models/template_syntax_scan.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { createWorkflowRunDeps } from "../src/serve/deps.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import {
  CelEvaluator,
  createExtensionCelEnvironment,
} from "../src/infrastructure/cel/cel_evaluator.ts";

await initializeLogging({});

const MIXED =
  "${{ inputs.env }} alert, crashed on ${{ literal('{{host.name}}') }}";
const EXPECTED = "prod alert, crashed on {{host.name}}";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-literal-expression-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("literal(): a global argument mixing swamp and foreign text reaches the method (swamp-club#2492)", async () => {
  const type = ModelType.create("test/literal-expression");
  const source = Definition.create({
    name: "alert-notifier",
    type: type.normalized,
    inputs: { properties: { env: { type: "string" } } },
    globalArguments: {
      message: MIXED,
      // Documented limitation: literal() cannot emit `${{ ... }}` text that
      // names a swamp namespace. The guard reads the evaluated text as an
      // unresolved swamp expression.
      version: "${{ literal('${{ inputs.version }}') }}",
    },
    methods: {
      run: {
        arguments: {
          // A method argument is not re-guarded after evaluation, so
          // literal() can pass swamp-looking text through there.
          workflowYaml:
            "sha: ${{ literal('${{ github.sha }} ${{ inputs.version }}') }}",
        },
      },
    },
  });

  assertEquals(
    scanTemplateSyntax(
      { globalArguments: { message: MIXED } },
      { declaredInputs: new Set(["env"]) },
    ),
    { malformed: [], foreign: [] },
  );

  const { definition, failedExpressions } =
    await new DefinitionExpressionEvaluator(new CelEvaluator()).evaluate(
      source,
      { model: {}, env: {}, inputs: { env: "prod" } },
      "unrestricted",
    );
  assertEquals(failedExpressions.size, 0);
  assertEquals(definition.globalArguments.message, EXPECTED);

  const read: Record<string, unknown> = {};
  const method: MethodDefinition = {
    description: "run",
    arguments: z.object({ workflowYaml: z.string() }),
    execute: (args, context) => {
      read.workflowYaml = (args as { workflowYaml: string }).workflowYaml;
      read.message = context.globalArgs.message;
      assertThrows(
        () => context.globalArgs.version,
        Error,
        "Unresolved expression in globalArguments.version",
      );
      return Promise.resolve({});
    },
  };

  await withTempDir(async (repoDir) => {
    await ensureDir(join(repoDir, ".swamp", "data"));
    await ensureDir(join(repoDir, "models"));
    const catalogStore = new CatalogStore(
      join(repoDir, ".swamp", "data", "_catalog.db"),
    );
    try {
      const context = buildMethodContext(
        {
          dataRepository: new FileSystemUnifiedDataRepository(
            repoDir,
            undefined,
            catalogStore,
          ),
          definitionRepository: new YamlDefinitionRepository(repoDir),
          createCelEnvironment: createExtensionCelEnvironment,
        },
        {
          signal: new AbortController().signal,
          repoDir,
          modelType: type,
          modelId: definition.id,
          globalArgs: {},
          definition: {
            id: definition.id,
            name: definition.name,
            version: definition.version,
            tags: definition.tags,
          },
          methodName: "run",
          logger: getLogger(["test", "literal-expression"]),
        },
      );
      await new DefaultMethodExecutionService().execute(
        definition,
        method,
        context,
      );
    } finally {
      catalogStore.close();
    }
  });
  assertEquals(read, {
    workflowYaml: "sha: ${{ github.sha }} ${{ inputs.version }}",
    message: EXPECTED,
  });
});

Deno.test("literal(): workflow inputs, a direct step's global arguments and forEach.in agree on the expressions (swamp-club#2492)", async () => {
  await withTempDir(async (dir) => {
    const repo = createRepositoryContext({ repoDir: dir });
    const type = ModelType.create(`test/literal-direct-${crypto.randomUUID()}`);
    const received: unknown[] = [];
    modelRegistry.register({
      type,
      version: "2026.09.29.1",
      globalArguments: z.object({ message: z.string() }),
      methods: {
        run: {
          description: "Record the message global argument",
          arguments: z.object({}),
          execute: (_args, context) => {
            received.push(context.globalArgs.message);
            return Promise.resolve({ dataHandles: [] });
          },
        },
      },
    });
    try {
      const step = (message: string, forEach?: { item: string; in: string }) =>
        Step.create({
          name: "capture",
          ...(forEach ? { forEach } : {}),
          task: StepTask.directExecution(
            type.normalized,
            `${forEach ? "each" : "mixed"}-model`,
            "run",
            undefined,
            { message },
          ),
        });
      await repo.workflowRepo.save(Workflow.create({
        name: "mixed",
        inputs: { type: "object", properties: { env: { type: "string" } } },
        jobs: [Job.create({ name: "main", steps: [step(MIXED)] })],
      }));
      await repo.workflowRepo.save(Workflow.create({
        name: "each",
        jobs: [Job.create({
          name: "main",
          steps: [step("${{ self.item }} on ${{ literal('{{host.name}}') }}", {
            item: "item",
            // one item: iterations sharing a modelName race on the definition's
            // global arguments when it is first created
            in: "${{ [literal('}}a {{b}}')] }}",
          })],
        })],
      }));

      const deps = await createWorkflowRunDeps(dir, repo, {
        type: "filesystem",
        path: join(dir, ".swamp"),
      });
      const service = deps.createExecutionService(
        repo.workflowRepo,
        repo.workflowRunRepo,
        dir,
        repo.catalogStore,
      );

      const mixed = await service.execute("mixed", { inputs: { env: "prod" } });
      assertEquals(mixed.status, "succeeded", JSON.stringify(mixed.toData()));
      const each = await service.execute("each");
      assertEquals(each.status, "succeeded", JSON.stringify(each.toData()));
      assertEquals(received, [EXPECTED, "}}a {{b}} on {{host.name}}"]);
    } finally {
      repo.catalogStore.close();
    }
  });
});

Deno.test("literal(): trigger inputs resolve a value mixing webhook data and foreign text (swamp-club#2492)", async () => {
  const resolved = await new TriggerInputResolver(new CelEvaluator()).resolve(
    {
      message:
        "${{ webhook.body.env }} alert, crashed on ${{ literal('{{host.name}}') }}",
    },
    {
      model: {},
      env: {},
      webhook: { body: { env: "prod" }, headers: {}, route: "/alert" },
    },
  );
  assertEquals(resolved, { message: EXPECTED });
});

Deno.test("literal(): a deferred expression holding a }} in a string round-trips its record (swamp-club#2492)", () => {
  const record = {
    id: crypto.randomUUID(),
    expression: "${{ vault.get('v', 'k') + literal('}}') }}",
    bindings: {},
  };
  assertEquals(DeferredExpressionSchema.parse(record), record);
  assertThrows(() =>
    DeferredExpressionSchema.parse({
      ...record,
      expression: "${{ vault.get('v', 'k') }} ",
    })
  );
});

Deno.test("literal(): expression text built from constants reaches the method as text where the same expression is also written (swamp-club#3477)", async () => {
  await withTempDir(async (dir) => {
    const repo = createRepositoryContext({ repoDir: dir });
    const type = ModelType.create(`test/literal-built-${crypto.randomUUID()}`);
    const received = new Map<string, unknown>();
    modelRegistry.register({
      type,
      version: "2026.12.03.1",
      globalArguments: z.object({ message: z.string().optional() }),
      methods: {
        run: {
          description: "Record the text argument and message global argument",
          arguments: z.object({ name: z.string(), text: z.string() }),
          execute: (raw, context) => {
            const args = raw as { name: string; text: string };
            received.set(args.name, args.text);
            if (context.globalArgs.message !== undefined) {
              received.set(`${args.name}.message`, context.globalArgs.message);
            }
            return Promise.resolve({ dataHandles: [] });
          },
        },
      },
    });
    try {
      const forms: [string, string][] = [
        ["bare", "${{ inputs.version }}"],
        ["fragment", "${{ literal('${{') }} inputs.version }}"],
        ["fragment-constant", "${{ literal('${{ ') + 'inputs.version }}' }}"],
        [
          "binding-fragment",
          "${{ inputs.version + ' ' + literal('${{') + ' inputs.version }}' }}",
        ],
        ["constant", "${{ '${{ inputs.version }}' }}"],
        ["dollar", "${{ '$' + '{{ inputs.version }}' }}"],
        ["split-dollar", "${{ literal('$') }}{{ inputs.version }}"],
        ["split-braces", "$${{ literal('{{ inputs.version }}') }}"],
        ["lone-input", "${{ inputs.open }} inputs.version }}"],
      ];
      const step = (name: string, text: string) =>
        Step.create({
          name,
          task: StepTask.directExecution(type.normalized, `m-${name}`, "run", {
            name,
            text,
          }),
        });
      await repo.workflowRepo.save(Workflow.create({
        name: "built",
        inputs: {
          type: "object",
          properties: {
            version: { type: "string", default: "1.2.3" },
            open: { type: "string", default: "${{" },
          },
        },
        jobs: [Job.create({
          name: "main",
          steps: [
            ...forms.map(([name, text]) => step(name, text)),
            Step.create({
              name: "each",
              forEach: {
                item: "it",
                in: "${{ [literal('${{') + ' inputs.version }}'] }}",
              },
              task: StepTask.directExecution(type.normalized, "m-each", "run", {
                name: "each",
                text: "${{ self.it }}",
              }),
            }),
            Step.create({
              name: "global",
              task: StepTask.directExecution(
                type.normalized,
                "m-global",
                "run",
                { name: "global", text: "x" },
                { message: "${{ literal('${{') }} github.sha }}" },
              ),
            }),
          ],
        })],
      }));
      await repo.workflowRepo.save(Workflow.create({
        name: "built-global-swamp",
        inputs: {
          type: "object",
          properties: { version: { type: "string", default: "1.2.3" } },
        },
        jobs: [Job.create({
          name: "main",
          steps: [
            step("bare-again", "${{ inputs.version }}"),
            Step.create({
              name: "global-swamp",
              task: StepTask.directExecution(
                type.normalized,
                "m-global-swamp",
                "run",
                { name: "global-swamp", text: "x" },
                { message: "${{ literal('${{') }} inputs.version }}" },
              ),
            }),
          ],
        })],
      }));

      const deps = await createWorkflowRunDeps(dir, repo, {
        type: "filesystem",
        path: join(dir, ".swamp"),
      });
      const service = deps.createExecutionService(
        repo.workflowRepo,
        repo.workflowRunRepo,
        dir,
        repo.catalogStore,
      );

      // equal to the defaults, so the inputs are authored as defaults are
      const run = await service.execute("built", {
        inputs: { version: "1.2.3", open: "${{" },
      });
      assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
      const text = "${{ inputs.version }}";
      assertEquals(Object.fromEntries(received), {
        "bare": "1.2.3",
        "fragment": text,
        "fragment-constant": text,
        "binding-fragment": `1.2.3 ${text}`,
        "constant": text,
        "dollar": text,
        "split-dollar": text,
        "split-braces": text,
        "lone-input": text,
        "each": text,
        "global": "x",
        "global.message": "${{ github.sha }}",
      });

      const refused = await service.execute("built-global-swamp", {
        inputs: { version: "1.2.3" },
      });
      const failed = refused.toData().jobs.flatMap((job) => job.steps)
        .find((s) => s.stepName === "global-swamp");
      assertEquals(failed?.status, "failed", JSON.stringify(refused.toData()));
      assertEquals(
        String(failed?.error).includes("Refusing to persist definition"),
        true,
        String(failed?.error),
      );
      assertEquals(received.has("global-swamp"), false);
    } finally {
      repo.catalogStore.close();
    }
  });
});

Deno.test("literal(): a nested workflow receives expression text a constant built as text (swamp-club#3477)", async () => {
  await withTempDir(async (dir) => {
    const repo = createRepositoryContext({ repoDir: dir });
    const type = ModelType.create(`test/literal-nested-${crypto.randomUUID()}`);
    const received = new Map<string, unknown>();
    modelRegistry.register({
      type,
      version: "2026.12.03.1",
      globalArguments: z.object({}),
      methods: {
        run: {
          description: "Record the text argument",
          arguments: z.object({ name: z.string(), text: z.string() }),
          execute: (raw) => {
            const args = raw as { name: string; text: string };
            received.set(args.name, args.text);
            return Promise.resolve({ dataHandles: [] });
          },
        },
      },
    });
    try {
      const capture = (name: string, text: string) =>
        Step.create({
          name,
          task: StepTask.directExecution(type.normalized, `n-${name}`, "run", {
            name,
            text,
          }),
        });
      await repo.workflowRepo.save(Workflow.create({
        name: "child",
        inputs: {
          type: "object",
          properties: {
            text: { type: "string" },
            version: { type: "string", default: "1.2.3" },
          },
        },
        jobs: [Job.create({
          name: "main",
          steps: [
            capture("child-bare", "${{ inputs.version }}"),
            capture("child-text", "${{ inputs.text }}"),
          ],
        })],
      }));
      await repo.workflowRepo.save(Workflow.create({
        name: "parent",
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "call",
            task: StepTask.workflow("child", {
              text: "${{ literal('${{') }} inputs.version }}",
              version: "1.2.3",
            }),
          })],
        })],
      }));

      const deps = await createWorkflowRunDeps(dir, repo, {
        type: "filesystem",
        path: join(dir, ".swamp"),
      });
      const service = deps.createExecutionService(
        repo.workflowRepo,
        repo.workflowRunRepo,
        dir,
        repo.catalogStore,
      );
      const run = await service.execute("parent");
      assertEquals(run.status, "succeeded", JSON.stringify(run.toData()));
      assertEquals(Object.fromEntries(received), {
        "child-bare": "1.2.3",
        "child-text": "${{ inputs.version }}",
      });
    } finally {
      repo.catalogStore.close();
    }
  });
});
