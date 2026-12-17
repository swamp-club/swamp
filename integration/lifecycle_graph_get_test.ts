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
  createModelGetDeps,
  modelGet,
  type ModelGetEvent,
} from "../src/libswamp/models/get.ts";
import {
  createTypeDescribeDeps,
  typeDescribe,
  type TypeDescribeEvent,
} from "../src/libswamp/types/describe.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

async function last<E extends { kind: string }>(
  events: AsyncIterable<E>,
): Promise<E> {
  let final: E | undefined;
  for await (const event of events) final = event;
  assert(final !== undefined);
  return final;
}

Deno.test("behavior get with the lifecycle graph returns type describe's graph for the same type, on a real repo", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_lifecycle_graph_get_" }),
  );
  const type = ModelType.create(
    `@test/graphed-${crypto.randomUUID().slice(0, 8)}`,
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
      methods: { submit: method(), approve: method(), remind: method() },
      lifecycle: LifecycleDefinitionSchema.parse({
        states: ["draft", "review", "approved"],
        final: ["approved"],
        transitions: {
          submit: {
            from: ["draft"],
            to: "review",
            limit: { times: 3, then: "approved" },
          },
          approve: { from: ["review"], to: "approved" },
        },
        timers: [{ in: "review", after: "72h", run: "approve" }],
        triggers: [{ on: { schedule: "0 9 * * *" }, run: "approve" }],
      }),
    } as ModelDefinition);
    await ctx.repoContext.definitionRepo.save(
      type,
      Definition.create({ name: "change-1", globalArguments: {} }),
    );
    const deps = await createModelGetDeps(ctx.repoContext.definitionRepo, {
      dataRepo: ctx.repoContext.unifiedDataRepo,
    });
    const libCtx = createLibSwampContext();
    const got = await last<ModelGetEvent>(
      modelGet(libCtx, deps, "change-1", { withLifecycleGraph: true }),
    );
    const plain = await last<ModelGetEvent>(modelGet(libCtx, deps, "change-1"));
    const described = await last<TypeDescribeEvent>(
      typeDescribe(libCtx, createTypeDescribeDeps(), type),
    );
    assert(got.kind === "completed" && plain.kind === "completed");
    assert(described.kind === "completed");
    assert(described.data.lifecycle !== undefined);
    assertEquals(got.data.lifecycle?.graph, described.data.lifecycle);
    assertEquals(got.data.lifecycle?.graph?.timers?.length, 1);
    assertEquals(
      got.data.lifecycle?.graph?.transitions.find((t) => t.method === "submit")
        ?.limit,
      { times: 3, then: "approved" },
    );
    assertEquals("graph" in (plain.data.lifecycle ?? {}), false);
    assertEquals(got.data.lifecycle?.state, plain.data.lifecycle?.state);
  } finally {
    modelRegistry.invalidateType(type);
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
