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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { getLogger } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import {
  acquireModelLocks,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ProvenanceMap } from "../src/domain/expressions/provenance_map.ts";
import {
  AnchorRefusal,
  type FiringAnchor,
} from "../src/domain/models/firing_anchor.ts";
import {
  readLifecycleRecordVersioned,
  writeLifecycleIntent,
} from "../src/domain/models/lifecycle_store.ts";
import { DefaultMethodExecutionService } from "../src/domain/models/method_execution_service.ts";
import type {
  MethodContext,
  MethodResult,
  ModelDefinition,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { createExtensionCelEnvironment } from "../src/infrastructure/cel/cel_evaluator.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const noop = () => Promise.resolve({} as MethodResult);

function model(
  type: ModelType,
  bodies: { deactivate?: () => Promise<MethodResult> } = {},
  withLifecycle = true,
): ModelDefinition {
  const method = (execute: () => Promise<MethodResult> = noop) => ({
    description: "m",
    arguments: z.object({}),
    execute,
  });
  return {
    type,
    version: "2026.12.14.1",
    methods: {
      activate: method(),
      deactivate: method(bodies.deactivate),
      refresh: method(),
    },
    ...(withLifecycle
      ? {
        lifecycle: {
          states: ["draft", "active", "done"],
          initial: "draft",
          final: ["done"],
          transitions: {
            activate: { from: ["draft"], to: "active" },
            deactivate: { from: ["active"], to: "draft" },
            refresh: { from: "*" },
          },
        },
      }
      : {}),
  } as ModelDefinition;
}

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

interface World {
  repoDir: string;
  ctx: Opened;
  type: ModelType;
  definition: Definition;
}

async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_firing_anchor_" }),
  );
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const type = ModelType.create(
    `@test/firing-${crypto.randomUUID().slice(0, 8)}`,
  );
  try {
    await fn({
      repoDir,
      ctx,
      type,
      definition: Definition.create({ name: "fired", globalArguments: {} }),
    });
  } finally {
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function context(w: World, methodName: string): MethodContext {
  return {
    signal: new AbortController().signal,
    repoDir: w.repoDir,
    modelType: w.type,
    modelId: w.definition.id,
    globalArgs: {},
    definition: {
      id: w.definition.id,
      name: w.definition.name,
      version: 1,
      tags: {},
    },
    methodName,
    logger: getLogger(["test"]),
    dataRepository: w.ctx.repoContext.unifiedDataRepo,
    definitionRepository: w.ctx.repoContext.definitionRepo,
    writeResource: () => {
      throw new Error("no resources in this test");
    },
    createFileWriter: () => {
      throw new Error("no files in this test");
    },
    extensionFile: () => {
      throw new Error("no extension files in this test");
    },
    createCelEnvironment: createExtensionCelEnvironment,
  } as MethodContext;
}

/** takes the real behavior lock the gate relies on */
async function fire(
  w: World,
  methodName: string,
  anchor?: FiringAnchor,
  def: ModelDefinition = model(w.type),
): Promise<MethodResult> {
  const lock = await acquireModelLocks(
    w.ctx.datastoreConfig,
    [{ modelType: w.type.normalized, modelId: w.definition.id }],
    w.repoDir,
    w.ctx.syncService,
    w.ctx.repoContext.catalogStore,
    undefined,
    { repoContext: w.ctx.repoContext },
  );
  try {
    return await new DefaultMethodExecutionService().executeWorkflow(
      w.definition,
      def,
      methodName,
      context(w, methodName),
      {
        argumentProvenance: ProvenanceMap.authored(),
        ...(anchor ? { anchor } : {}),
      },
    );
  } finally {
    await lock.release();
  }
}

async function armed(w: World): Promise<FiringAnchor> {
  const read = await readLifecycleRecordVersioned({
    repo: w.ctx.repoContext.unifiedDataRepo,
    type: w.type,
    modelId: w.definition.id,
  });
  assert(read.kind === "read", `a record exists to arm from: ${read.kind}`);
  return { state: read.value.state, version: read.version };
}

async function refusal(
  run: () => Promise<unknown>,
): Promise<AnchorRefusal> {
  return await assertRejects(run, AnchorRefusal) as AnchorRefusal;
}

Deno.test("firing anchor: a matching anchor runs through the normal gate", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    await fire(w, "refresh", await armed(w));
    await fire(w, "deactivate", await armed(w));
    assertEquals((await armed(w)).state, "draft");
  });
});

Deno.test("firing anchor: a different record version or state is stale", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    const anchor = await armed(w);
    const newer = await refusal(() =>
      fire(w, "refresh", { ...anchor, version: anchor.version + 1 })
    );
    assertEquals([newer.reason, newer.code], ["stale", "firing_stale"]);
    const other = await refusal(() =>
      fire(w, "refresh", { ...anchor, state: "draft" })
    );
    assertEquals(other.reason, "stale");
  });
});

Deno.test("firing anchor: a behavior that left the state and came back is stale", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    const anchor = await armed(w);
    await fire(w, "deactivate");
    await fire(w, "activate");
    assertEquals((await armed(w)).state, anchor.state);
    assertEquals(
      (await refusal(() => fire(w, "refresh", anchor))).reason,
      "stale",
    );
  });
});

Deno.test("firing anchor: an unanswered intent is transition_pending, and an answered one lets a matching anchor run", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    const anchor = await armed(w);
    // the activate run's own intent is answered by its record
    await fire(w, "refresh", anchor);

    await writeLifecycleIntent(
      {
        repo: w.ctx.repoContext.unifiedDataRepo,
        type: w.type,
        modelId: w.definition.id,
        behaviorName: w.definition.name,
      },
      {
        runId: crypto.randomUUID(),
        method: "deactivate",
        from: "active",
        to: "draft",
        startedAt: "2026-12-14T00:00:00.000Z",
        settled: false,
      },
    );
    const pending = await refusal(() => fire(w, "refresh", anchor));
    assertEquals(
      [pending.reason, pending.code],
      ["transition_pending", "firing_transition_pending"],
    );
  });
});

Deno.test("firing anchor: a duplicate firing after the first one's record is stale", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    const anchor = await armed(w);
    await fire(w, "deactivate", anchor);
    assertEquals(
      (await refusal(() => fire(w, "deactivate", anchor))).reason,
      "stale",
    );
  });
});

Deno.test("firing anchor: an anchor on a type with no lifecycle is stale, and without an anchor it runs as before", async () => {
  await withWorld(async (w) => {
    const plain = model(w.type, {}, false);
    await fire(w, "refresh", undefined, plain);
    assertEquals(
      (await refusal(() =>
        fire(w, "refresh", { state: "active", version: 1 }, plain)
      )).reason,
      "stale",
    );
  });
});

Deno.test("firing anchor: without an anchor a lifecycle run is gated as before", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    await fire(w, "deactivate");
    await fire(w, "activate");
    await fire(w, "refresh");
    assertEquals((await armed(w)).state, "active");
  });
});

Deno.test("firing anchor: two firings armed from one record race under the behavior lock, and exactly one runs", async () => {
  await withWorld(async (w) => {
    await fire(w, "activate");
    const anchor = await armed(w);
    let arrived = 0;
    let ran = 0;
    // the running firing holds the lock until the other is waiting on it
    const racing = model(w.type, {
      deactivate: async () => {
        ran++;
        await waitFor(() => arrived === 2, "both firings at the lock");
        return {} as MethodResult;
      },
    });
    const attempt = async () => {
      arrived++;
      try {
        await fire(w, "deactivate", anchor, racing);
        return "ran";
      } catch (error) {
        if (error instanceof AnchorRefusal) return error.reason;
        throw error;
      }
    };
    const outcomes = await Promise.all([attempt(), attempt()]);
    assertEquals(outcomes.sort(), ["ran", "stale"]);
    assertEquals(ran, 1);
    assertEquals((await armed(w)).state, "draft");
  });
});

Deno.test("firing anchor: an anchor on a type whose lifecycle is invalid is stale, even for a read method", async () => {
  await withWorld(async (w) => {
    const plain = model(w.type, {}, false);
    const withRead = {
      ...plain,
      methods: {
        ...plain.methods,
        show: {
          description: "show",
          kind: "read",
          arguments: z.object({}),
          execute: noop,
        },
      },
    } as ModelDefinition;
    // an attacher the catalog expects but that never loaded leaves the type invalid
    modelRegistry.setExpectedLifecycleAttachers([{
      type: w.type.normalized,
      sourcePath: "/nowhere/attach.ts",
      owner: "extensions/models/attach.ts",
    }]);
    try {
      await fire(w, "show", undefined, withRead);
      assertEquals(
        (await refusal(() =>
          fire(w, "show", { state: "draft", version: 1 }, withRead)
        )).reason,
        "stale",
      );
    } finally {
      modelRegistry.setExpectedLifecycleAttachers([]);
    }
  });
});
