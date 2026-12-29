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

import { assertEquals } from "@std/assert";
import { z } from "zod";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../src/domain/models/lifecycle.ts";
import { readLifecycleRecordVersioned } from "../src/domain/models/lifecycle_store.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import type { ModelMethodRunEvent } from "../src/libswamp/models/run.ts";
import { executeMethodRunWithLock } from "../src/serve/deps.ts";
import { LifecycleTimerIndex } from "../src/serve/lifecycle_timer_index.ts";
import {
  LifecycleTimerService,
  type TimerFireOutcome,
} from "../src/serve/lifecycle_timer_service.ts";
import {
  lifecycleTimerIndexDeps,
  timerFireOutcome,
} from "../src/serve/lifecycle_timer_wiring.ts";
import type { LifecycleTimerAuditEvent } from "../src/serve/trigger_audit.ts";
import type { DueTimer } from "../src/serve/lifecycle_timer_index.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

function timedModel(type: ModelType): ModelDefinition {
  const method = () => ({
    description: "m",
    arguments: z.object({}),
    execute: () => Promise.resolve({} as MethodResult),
  });
  return {
    type,
    version: "2026.12.14.1",
    methods: { activate: method(), deactivate: method() },
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["draft", "active"],
      transitions: {
        activate: { from: ["draft"], to: "active" },
        deactivate: { from: ["active"], to: "draft" },
      },
      timers: [{ in: "active", after: "1m", run: "deactivate" }],
    }),
  } as ModelDefinition;
}

async function run(
  ctx: Opened,
  type: ModelType,
  id: string,
  methodName: string,
  anchor?: { state: string; version: number },
): Promise<TimerFireOutcome> {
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
      initiatedBy: "service:lifecycle-timer",
      ...(anchor ? { anchor } : {}),
    },
    new AbortController().signal,
    (event) => events.push(event),
    { syncGate: undefined },
  );
  return timerFireOutcome(events);
}

async function withTimedRepo(
  fn: (
    ctx: Opened,
    type: ModelType,
    definition: Definition,
  ) => Promise<void>,
  options: { auto?: boolean } = {},
): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_timer_service_" }),
  );
  const type = ModelType.create(
    `@test/timed-${crypto.randomUUID().slice(0, 8)}`,
  );
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    modelRegistry.register(timedModel(type));
    const definition = Definition.create({
      name: "timed",
      globalArguments: {},
    });
    if (options.auto) {
      await saveAutoDefinition(ctx, type, definition);
    } else {
      await ctx.repoContext.definitionRepo.save(type, definition);
    }
    await fn(ctx, type, definition);
  } finally {
    modelRegistry.invalidateType(type);
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

// as running a method by type saves the definition it creates
async function saveAutoDefinition(
  ctx: Opened,
  type: ModelType,
  definition: Definition,
): Promise<void> {
  const autoRepo = new YamlDefinitionRepository(
    ctx.repoDir,
    undefined,
    ctx.repoContext.autoDefinitionsDir,
    false,
  );
  autoRepo.observeSaves((path) =>
    ctx.repoContext.definitionRepo.noteSaved(path)
  );
  await autoRepo.save(type, definition);
}

function service(
  ctx: Opened,
  type: ModelType,
  audits: LifecycleTimerAuditEvent[],
  fired: DueTimer[],
  clock: { now: Date } = { now: new Date(Date.now() + 3_600_000) },
) {
  const index = new LifecycleTimerIndex(
    lifecycleTimerIndexDeps(modelRegistry, ctx.repoContext),
  );
  const timers = new LifecycleTimerService({
    index,
    leads: () => true,
    now: () => clock.now,
    claim: () => Promise.resolve("unsupported"),
    release: () => Promise.resolve(),
    authorize: (due) =>
      Promise.resolve({
        allowed: true,
        behaviorIdOrName: due.entry.behavior.id,
        action: "run",
        resource: { kind: "model", name: due.entry.behavior.name, fields: {} },
        decision: null,
      }),
    onDenied: () => {},
    fire: (due) => {
      fired.push(due);
      return run(ctx, type, due.entry.behavior.id, due.armed.timer.run, {
        state: due.armed.timer.in,
        version: due.entry.version ?? 0,
      });
    },
    audit: (event) => audits.push(event),
    reap: () => Promise.resolve(0),
  });
  return { timers, index };
}

Deno.test("lifecycle timer service: a due timer runs its method under its anchor on a real repo, moving the behavior, and fires once", async () => {
  await withTimedRepo(async (ctx, type, definition) => {
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    const audits: LifecycleTimerAuditEvent[] = [];
    const fired: DueTimer[] = [];
    const { timers } = service(ctx, type, audits, fired);
    await timers.atLead();
    await timers.tick();
    assertEquals(fired.length, 1);
    assertEquals(audits.map((a) => a.kind), ["timer_fired"]);
    const record = await readLifecycleRecordVersioned({
      repo: ctx.repoContext.unifiedDataRepo,
      type,
      modelId: definition.id,
    });
    assertEquals(record.kind === "read" && record.value.state, "draft");
  });
});

Deno.test("lifecycle timer service: a behavior created by running a method by type is indexed, and its due timer fires once and moves it", async () => {
  await withTimedRepo(async (ctx, type, definition) => {
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    const audits: LifecycleTimerAuditEvent[] = [];
    const fired: DueTimer[] = [];
    const { timers } = service(ctx, type, audits, fired);
    await timers.atLead();
    await timers.tick();
    assertEquals(fired.map((due) => due.entry.behavior.id), [definition.id]);
    assertEquals(audits.map((a) => a.kind), ["timer_fired"]);
    const record = await readLifecycleRecordVersioned({
      repo: ctx.repoContext.unifiedDataRepo,
      type,
      modelId: definition.id,
    });
    assertEquals(record.kind === "read" && record.value.state, "draft");
  }, { auto: true });
});

Deno.test("lifecycle timer index: an auto-definition sharing its name with a definition under models/ is not indexed, and the models/ one is", async () => {
  await withTimedRepo(async (ctx, type, definition) => {
    const shadowed = Definition.create({
      name: definition.name,
      globalArguments: {},
    });
    await saveAutoDefinition(ctx, type, shadowed);
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    const { timers, index } = service(ctx, type, [], [], {
      now: new Date(),
    });
    await timers.atLead();
    assertEquals(index.size, 1);
    const listed = await lifecycleTimerIndexDeps(
      modelRegistry,
      ctx.repoContext,
    ).behaviorsOf(type.normalized);
    assertEquals(listed.map((behavior) => behavior.id), [definition.id]);
  });
});

Deno.test("lifecycle timer service: a behavior that left the timer's state and came back since the index read it is refused as stale", async () => {
  await withTimedRepo(async (ctx, type, definition) => {
    await run(ctx, type, definition.id, "activate");
    const audits: LifecycleTimerAuditEvent[] = [];
    const fired: DueTimer[] = [];
    const clock = { now: new Date() };
    const { timers, index } = service(ctx, type, audits, fired, clock);
    await timers.atLead();
    assertEquals(index.size, 1);
    assertEquals(fired, [], "not due yet");
    assertEquals(
      (await run(ctx, type, definition.id, "deactivate")).kind,
      "ran",
    );
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    clock.now = new Date(Date.now() + 3_600_000);
    await timers.tick();
    assertEquals(fired.length, 1);
    assertEquals(
      audits.map((a) => a.kind === "timer_skipped" ? a.reason : a.kind),
      ["stale"],
    );
    const record = await readLifecycleRecordVersioned({
      repo: ctx.repoContext.unifiedDataRepo,
      type,
      modelId: definition.id,
    });
    assertEquals(record.kind === "read" && record.value.state, "active");
  });
});

Deno.test("lifecycle timer index: with no timer types, a rebuild on a real repo lists no definitions and reads no record", async () => {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_timer_zero_" }),
  );
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    const calls = { findAll: 0, latest: 0 };
    const definitionRepo = new Proxy(ctx.repoContext.definitionRepo, {
      get(target, prop, receiver) {
        if (prop === "findAll" || prop === "findAllIncludingAuto") {
          calls.findAll++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const unifiedDataRepo = new Proxy(ctx.repoContext.unifiedDataRepo, {
      get(target, prop, receiver) {
        if (prop === "getLatestVersionSync" || prop === "getContent") {
          calls.latest++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const index = new LifecycleTimerIndex(
      lifecycleTimerIndexDeps(
        {
          types: () => [],
          get: () => undefined,
          timerBearingTypes: () => ({
            bearing: new Set(),
            unverified: new Set(),
          }),
        } as unknown as Parameters<
          typeof lifecycleTimerIndexDeps
        >[0],
        { definitionRepo, unifiedDataRepo },
      ),
    );
    await index.rebuild();
    assertEquals(calls, { findAll: 0, latest: 0 });
  } finally {
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
