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
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../src/domain/models/lifecycle.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createModelLifecycleHistoryDeps,
  modelLifecycleHistory,
  type ModelLifecycleHistoryData,
  type ModelLifecycleHistoryEvent,
} from "../src/libswamp/models/lifecycle_history.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import type { ModelMethodRunEvent } from "../src/libswamp/models/run.ts";
import { executeMethodRunWithLock } from "../src/serve/deps.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

async function withRepo(
  fn: (ctx: Opened, type: ModelType, definition: Definition) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_history_" }),
  );
  const type = ModelType.create(
    `@test/history-${crypto.randomUUID().slice(0, 8)}`,
  );
  const method = () => ({
    description: "m",
    arguments: z.object({}),
    execute: () => Promise.resolve({} as MethodResult),
  });
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    modelRegistry.register({
      type,
      version: "2026.12.17.1",
      methods: { submit: method(), approve: method(), reopen: method() },
      lifecycle: LifecycleDefinitionSchema.parse({
        states: ["draft", "in_review", "approved"],
        final: [],
        transitions: {
          submit: { from: ["draft"], to: "in_review" },
          approve: { from: ["in_review"], to: "approved" },
          reopen: { from: ["approved"], to: "draft" },
        },
      }),
    } as ModelDefinition);
    const definition = Definition.create({
      name: "change-1",
      globalArguments: {},
    });
    await ctx.repoContext.definitionRepo.save(type, definition);
    await fn(ctx, type, definition);
  } finally {
    modelRegistry.invalidateType(type);
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function run(
  ctx: Opened,
  type: ModelType,
  id: string,
  methodName: string,
): Promise<void> {
  const events: ModelMethodRunEvent[] = [];
  await executeMethodRunWithLock(
    ctx.repoDir,
    ctx.repoContext,
    ctx.datastoreConfig,
    ctx.syncService,
    { modelType: type.normalized, modelId: id },
    {
      modelIdOrName: id,
      byId: true,
      methodName,
      inputs: {},
      lastEvaluated: false,
      initiatedBy: "user:alice",
    },
    new AbortController().signal,
    (event) => events.push(event),
    { syncGate: undefined },
  );
  assert(events.some((e) => e.kind === "completed"), methodName);
}

async function setState(
  ctx: Opened,
  type: ModelType,
  id: string,
  state: string,
): Promise<void> {
  for await (
    const event of modelLifecycleSet(
      createLibSwampContext(),
      createModelLifecycleSetDeps(
        ctx.repoContext.definitionRepo,
        ctx.repoContext.unifiedDataRepo,
      ),
      { modelType: type, modelId: id, state },
    )
  ) {
    if (event.kind === "error") throw new Error(event.error.message);
  }
}

async function history(
  ctx: Opened,
  type: ModelType,
  id: string,
  options: { limit?: number; before?: number },
): Promise<ModelLifecycleHistoryData> {
  let data: ModelLifecycleHistoryData | undefined;
  for await (
    const event of modelLifecycleHistory(
      createLibSwampContext(),
      createModelLifecycleHistoryDeps(
        ctx.repoContext.definitionRepo,
        ctx.repoContext.unifiedDataRepo,
      ),
      { modelType: type, modelId: id, ...options },
    ) as AsyncIterable<ModelLifecycleHistoryEvent>
  ) {
    if (event.kind === "error") throw new Error(event.error.message);
    if (event.kind === "completed") data = event.data;
  }
  assert(data !== undefined);
  return data;
}

Deno.test("lifecycle history: method runs and a hand set page back newest first through every version on a real repo", async () => {
  await withRepo(async (ctx, type, definition) => {
    for (const m of ["submit", "approve", "reopen"]) {
      await run(ctx, type, definition.id, m);
    }
    await setState(ctx, type, definition.id, "approved");
    const pages: ModelLifecycleHistoryData[] = [];
    let before: number | undefined;
    do {
      const page = await history(ctx, type, definition.id, {
        limit: 3,
        ...(before !== undefined ? { before } : {}),
      });
      pages.push(page);
      before = page.nextBefore;
    } while (before !== undefined);
    const records = pages.flatMap((p) => p.records);
    assertEquals(records.map((r) => r.version), [4, 3, 2, 1]);
    assertEquals(
      records.map((r) => "state" in r ? [r.state, r.setByHand] : []),
      [
        ["approved", true],
        ["draft", false],
        ["approved", false],
        ["in_review", false],
      ],
    );
    assertEquals(pages.length, 2);
  });
});

Deno.test("lifecycle records: a data query by the behavior's name finds _lifecycle and _lifecycle_intent written by a run and by lifecycle set", async () => {
  await withRepo(async (ctx, type, definition) => {
    const byName = async (name: string) =>
      (await ctx.repoContext.dataQueryService.query(
        `modelName == "change-1" && name == "${name}" && version >= 0`,
      ) as { version: number }[]).map((r) => r.version).sort((a, b) => a - b);
    await run(ctx, type, definition.id, "submit");
    assertEquals(await byName("_lifecycle"), [1]);
    assertEquals((await byName("_lifecycle_intent")).length > 0, true);
    await setState(ctx, type, definition.id, "draft");
    assertEquals(await byName("_lifecycle"), [1, 2]);
  });
});
