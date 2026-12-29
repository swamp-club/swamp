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
import { z } from "zod";
import "../src/domain/models/models.ts";
import { createDirectTypeResolver } from "../src/cli/direct_type_resolver.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { WorkflowExecutionService } from "../src/domain/workflows/execution_service.ts";
import {
  RunVaultAccess,
  runWithVaultAccess,
} from "../src/domain/vaults/run_vault_access.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createWorkflowEvaluateDeps,
  workflowEvaluate,
} from "../src/libswamp/workflows/evaluate.ts";
import { collect } from "../src/libswamp/testing.ts";

await initializeLogging({});

type RepositoryContext = ReturnType<typeof createRepositoryContext>;

interface Fixture {
  dir: string;
  repo: RepositoryContext;
  itemType: ModelType;
  /** saves and runs one job; answers the final status and any failure text */
  run: (
    steps: Record<string, unknown>[],
    inputs?: Record<string, unknown>,
  ) => Promise<{ status: string; text: string }>;
  tags: (name: string) => Promise<Record<string, string> | undefined>;
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-definition-tags-" });
  const repo = createRepositoryContext({ repoDir: dir });
  const itemType = ModelType.create(`test/tagged-${crypto.randomUUID()}`);
  modelRegistry.register({
    type: itemType,
    version: "2026.12.22.1",
    globalArguments: z.object({}),
    resources: {
      team: {
        description: "The owning team",
        schema: z.object({ name: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      write: {
        description: "Writes the team it is given",
        arguments: z.object({ name: z.string() }),
        execute: async (args, context) => ({
          dataHandles: [
            await context.writeResource!("team", "main", {
              name: (args as { name: string }).name,
            }),
          ],
        }),
      },
      touch: {
        description: "Does nothing",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  });
  try {
    await fn({
      dir,
      repo,
      itemType,
      run: async (steps, inputs = {}) => {
        const name = `w-${crypto.randomUUID().slice(0, 8)}`;
        await repo.workflowRepo.save(Workflow.fromData(
          {
            id: crypto.randomUUID(),
            name,
            version: 1,
            inputs: {
              properties: Object.fromEntries(
                Object.keys(inputs).map((key) => [key, {}]),
              ),
            },
            jobs: [{ name: "main", steps }],
          } as unknown as Parameters<typeof Workflow.fromData>[0],
        ));
        const service = new WorkflowExecutionService(
          repo.workflowRepo,
          repo.workflowRunRepo,
          dir,
          undefined,
          undefined,
          repo.catalogStore,
          createDirectTypeResolver(dir, repo),
        );
        try {
          const events = await collect(service.run(name, { inputs }));
          const last = events.at(-1) as unknown as {
            kind: string;
            run?: { status: string };
          };
          return {
            status: last.run?.status ?? last.kind,
            text: JSON.stringify(events),
          };
        } catch (error) {
          return { status: "threw", text: String(error) };
        }
      },
      tags: async (name) =>
        (await repo.definitionRepo.findByNameGlobal(name))?.definition.tags,
    });
  } finally {
    modelRegistry.invalidateType(itemType);
    repo.catalogStore.close();
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const create = (
  itemType: ModelType,
  behaviorName: string,
  definitionTags?: Record<string, unknown>,
  step: Record<string, unknown> = {},
) => ({
  name: "create",
  ...step,
  task: {
    type: "behavior",
    behaviorType: itemType.normalized,
    behaviorName,
    methodName: "touch",
    ...(definitionTags ? { definitionTags } : {}),
  },
});

Deno.test("definitionTags: a step tags the behavior it creates, from literals, inputs and each forEach item", async () => {
  await withFixture(async ({ itemType, run, tags }) => {
    const plain = await run([
      create(itemType, "item-a", {
        factory: "my-team",
        env: "${{ inputs.env }}",
        label: "x-${{ inputs.tier }}",
        tier: "${{ inputs.tier }}",
      }),
    ], { env: "prod", tier: 2 });
    assertEquals(plain.status, "succeeded", plain.text);
    assertEquals(await tags("item-a"), {
      factory: "my-team",
      env: "prod",
      label: "x-2",
      tier: "2",
    });

    const each = await run([
      create(itemType, "each-${{ self.t }}", { team: "${{ self.t }}" }, {
        name: "create-${{ self.t }}",
        forEach: { item: "t", in: "${{ inputs.teams }}" },
      }),
    ], { teams: ["a", "b"] });
    assertEquals(each.status, "succeeded", each.text);
    assertEquals(await tags("each-a"), { team: "a" });
    assertEquals(await tags("each-b"), { team: "b" });
  });
});

Deno.test("definitionTags: a tag read from an earlier step's output waits for that step, with and without a guard", async () => {
  await withFixture(async ({ itemType, run, tags }) => {
    const read = '${{ data.latest("source", "main").attributes.name }}';
    for (const guard of [undefined, "${{ false }}"]) {
      const name = guard ? "late-guarded" : "late";
      const result = await run([
        {
          name: "write",
          task: {
            type: "behavior",
            behaviorType: itemType.normalized,
            behaviorName: "source",
            methodName: "write",
            inputs: { name },
          },
        },
        create(itemType, name, { team: read }, {
          dependsOn: [{ step: "write", condition: { type: "succeeded" } }],
          ...(guard ? { guard } : {}),
        }),
      ]);
      assertEquals(result.status, "succeeded", result.text);
      assertEquals(await tags(name), { team: name });
    }
  });
});

Deno.test("definitionTags: a value that is empty, holds expression text or is reserved creates nothing", async () => {
  await withFixture(async ({ itemType, run, tags }) => {
    const cases: Array<
      [Record<string, unknown>, Record<string, unknown>, string]
    > = [
      [{ team: "${{ inputs.v }}" }, { v: "" }, "empty value"],
      [{ team: "${{ inputs.v }}" }, { v: null }, "definitionTags"],
      [{ team: "${{ inputs.v }}" }, { v: { a: 1 } }, "definitionTags"],
      [
        { team: "${{ inputs.v }}" },
        { v: "${{ env.HOME }}" },
        "must be an authored expression",
      ],
      [
        { team: "${{ literal('${{ env.HOME }}') }}" },
        {},
        "definitionTags",
      ],
      [{ specName: "x" }, {}, "reserved"],
    ];
    for (const [definitionTags, inputs, message] of cases) {
      const label = JSON.stringify([definitionTags, inputs]);
      const result = await run(
        [create(itemType, "refused", definitionTags)],
        inputs,
      );
      assertStringIncludes(result.text, message, label);
      assertEquals(await tags("refused"), undefined, label);
    }
  });
});

Deno.test("definitionTags: an existing behavior keeps its tags, the step still runs, and the run warns only when a tag is missing", async () => {
  await withFixture(async ({ repo, itemType, run, tags }) => {
    await repo.definitionRepo.save(
      itemType,
      Definition.create({
        name: "old",
        type: itemType.normalized,
        tags: { env: "dev" },
      }),
    );
    const result = await run([create(itemType, "old", { team: "a" })]);
    assertEquals(result.status, "succeeded", result.text);
    assertEquals(await tags("old"), { env: "dev" });
    assertStringIncludes(result.text, "definition_tags_not_applied");
    const again = await run([create(itemType, "old", { env: "dev" })]);
    assertEquals(again.text.includes("definition_tags_not_applied"), false);
  });
});

Deno.test("definitionTags: workflow evaluate defers a tag that reads step output, as a run does", async () => {
  await withFixture(async ({ dir, repo, itemType }) => {
    const read = '${{ data.latest("source", "main").attributes.name }}';
    const workflow = Workflow.fromData(
      {
        id: crypto.randomUUID(),
        name: "evaluated",
        version: 1,
        inputs: { properties: { env: { type: "string" } } },
        jobs: [{
          name: "main",
          steps: [
            create(itemType, "x", { env: "${{ inputs.env }}", team: read }),
          ],
        }],
      } as unknown as Parameters<typeof Workflow.fromData>[0],
    );
    await repo.workflowRepo.save(workflow);
    const events = await collect(workflowEvaluate(
      createLibSwampContext(),
      createWorkflowEvaluateDeps(dir, repo.workflowRepo),
      { workflowIdOrName: "evaluated", inputs: { env: "prod" } } as never,
    ));
    const text = JSON.stringify(events.at(-1));
    assertStringIncludes(text, '"env":"prod"');
    assertStringIncludes(text, "data.latest");
  });
});

Deno.test("definitionTags: a behavior another caller creates after the access check is judged on its own tags and not run", async () => {
  await withFixture(async ({ repo, itemType, run, tags }) => {
    const judged: unknown[] = [];
    const access = RunVaultAccess.create({
      stepPolicy: {
        principal: "user:u",
        decide: async (target) => {
          judged.push(target.tags);
          if (judged.length === 1) {
            await repo.definitionRepo.save(
              itemType,
              Definition.create({
                name: "raced",
                type: itemType.normalized,
                tags: { team: "b" },
              }),
            );
          }
          return { allowed: target.tags.team === "a", reason: "not team a" };
        },
      },
    });
    const result = await runWithVaultAccess(
      access,
      () => run([create(itemType, "raced", { team: "a" })]),
    );
    assertEquals(judged, [{ team: "a" }, { team: "b" }]);
    assertEquals(result.status, "failed", result.text);
    assertStringIncludes(result.text, "step_access_denied");
    assertEquals(await tags("raced"), { team: "b" });
  });
});

Deno.test("definitionTags: a number or boolean becomes text whenever the expression is evaluated", async () => {
  await withFixture(async ({ itemType, run, tags }) => {
    const definitionTags = {
      tier: "${{ inputs.tier }}",
      live: "${{ inputs.live }}",
      size: "${{ size(inputs.list) }}",
    };
    const inputs = { tier: 3, live: true, list: ["a", "b"] };
    for (const guard of [undefined, "${{ false }}"]) {
      const name = guard ? "typed-guarded" : "typed";
      const result = await run([
        create(itemType, name, definitionTags, guard ? { guard } : {}),
      ], inputs);
      assertEquals(result.status, "succeeded", result.text);
      assertEquals(await tags(name), { tier: "3", live: "true", size: "2" });
    }
  });
});

Deno.test("definitionTags: a behavior deleted after the access check is judged as a creation and not recreated with unchecked tags", async () => {
  await withFixture(async ({ repo, itemType, run, tags }) => {
    const old = Definition.create({
      name: "gone",
      type: itemType.normalized,
      tags: { team: "b" },
    });
    await repo.definitionRepo.save(itemType, old);
    const judged: unknown[] = [];
    const access = RunVaultAccess.create({
      stepPolicy: {
        principal: "user:u",
        decide: async (target) => {
          const createdTags = target.kind === "behavior"
            ? target.createdTags
            : undefined;
          judged.push([target.tags, createdTags]);
          if (judged.length === 1) {
            await repo.definitionRepo.delete(itemType, old.id, old.name);
          }
          return { allowed: createdTags === undefined, reason: "no tag" };
        },
      },
    });
    const result = await runWithVaultAccess(
      access,
      () => run([create(itemType, "gone", { team: "a" })]),
    );
    assertEquals(judged, [
      [{ team: "b" }, undefined],
      [{ team: "a" }, { team: "a" }],
    ]);
    assertStringIncludes(result.text, "step_access_denied");
    assertEquals(await tags("gone"), undefined);
  });
});
