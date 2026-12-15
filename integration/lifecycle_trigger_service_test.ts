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
import { LIFECYCLE_TRIGGERS_GATE_VARIABLE } from "../src/domain/models/lifecycle_triggers_gate.ts";
import { runTriggerDisplay } from "../src/domain/models/run_trigger_display.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import type { ModelMethodRunEvent } from "../src/libswamp/models/run.ts";
import { executeMethodRunWithLock } from "../src/serve/deps.ts";
import type { TimerFireOutcome } from "../src/serve/lifecycle_timer_service.ts";
import { timerFireOutcome } from "../src/serve/lifecycle_timer_wiring.ts";
import {
  LifecycleTriggerService,
  type TriggerFiring,
} from "../src/serve/lifecycle_trigger_service.ts";
import {
  lifecycleTriggerRecordReader,
  lifecycleTriggerWatches,
} from "../src/serve/lifecycle_trigger_wiring.ts";
import type { LifecycleTriggerAuditEvent } from "../src/serve/trigger_audit.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

const TRIGGER_PRINCIPAL = "service:lifecycle-trigger";

function triggeredModel(type: ModelType): ModelDefinition {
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
      triggers: [{ on: { transition: { to: "active" } }, run: "deactivate" }],
    }),
  } as ModelDefinition;
}

async function run(
  ctx: Opened,
  type: ModelType,
  id: string,
  methodName: string,
  options: {
    anchor?: { state: string; version: number };
    initiatedBy?: string;
  } = {},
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
      initiatedBy: options.initiatedBy ?? "user:alice",
      ...(options.anchor ? { anchor: options.anchor } : {}),
    },
    new AbortController().signal,
    (event) => events.push(event),
    { syncGate: undefined },
  );
  return timerFireOutcome(events);
}

async function withTriggeredRepo(
  fn: (ctx: Opened, type: ModelType, definition: Definition) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_trigger_service_" }),
  );
  const type = ModelType.create(
    `@test/triggered-${crypto.randomUUID().slice(0, 8)}`,
  );
  await initializeTestRepo(repoDir);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  try {
    await withMockedEnv(
      { [LIFECYCLE_TRIGGERS_GATE_VARIABLE]: "1" },
      async () => {
        modelRegistry.register(triggeredModel(type));
        const definition = Definition.create({
          name: "triggered",
          globalArguments: {},
        });
        await ctx.repoContext.definitionRepo.save(type, definition);
        await fn(ctx, type, definition);
      },
    );
  } finally {
    modelRegistry.invalidateType(type);
    ctx.repoContext.catalogStore.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function triggers(
  ctx: Opened,
  type: ModelType,
  audits: LifecycleTriggerAuditEvent[],
  fired: TriggerFiring[],
  beforeFire: () => Promise<void> = () => Promise.resolve(),
) {
  const claims = new Set<string>();
  return new LifecycleTriggerService({
    leads: () => true,
    now: () => new Date(),
    watched: lifecycleTriggerWatches(modelRegistry, ctx.repoContext),
    readRecord: lifecycleTriggerRecordReader(ctx.repoContext),
    claim: (key) => {
      if (claims.has(key)) return Promise.resolve("lost");
      claims.add(key);
      return Promise.resolve("claimed");
    },
    release: (key) => {
      claims.delete(key);
      return Promise.resolve();
    },
    authorize: (firing) =>
      Promise.resolve({
        allowed: true,
        behaviorIdOrName: firing.behavior.id,
        action: "run",
        resource: { kind: "model", name: firing.behavior.name, fields: {} },
        decision: null,
      }),
    onDenied: () => {},
    fire: async (firing) => {
      fired.push(firing);
      await beforeFire();
      return run(ctx, type, firing.behavior.id, firing.trigger.run, {
        ...(firing.anchor ? { anchor: firing.anchor } : {}),
        initiatedBy: TRIGGER_PRINCIPAL,
      });
    },
    audit: (event) => audits.push(event),
    reap: () => Promise.resolve(0),
  });
}

Deno.test("lifecycle trigger service: reaching a same-type trigger's state runs its method once on a real repo, under the record's anchor", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const audits: LifecycleTriggerAuditEvent[] = [];
    const fired: TriggerFiring[] = [];
    const service = triggers(ctx, type, audits, fired);
    await service.atLead();
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    for (let i = 0; i < 20; i++) await service.tick();
    assertEquals(fired.map((f) => [f.trigger.run, f.anchor?.state]), [
      ["deactivate", "active"],
    ]);
    assertEquals(
      audits.map((a) => [a.kind, "errorCode" in a ? a.errorCode : undefined]),
      [["trigger_fired", undefined]],
    );
    assertEquals(
      runTriggerDisplay({
        triggeredBy: "manual",
        initiatedBy: TRIGGER_PRINCIPAL,
      }),
      "trigger",
    );
  });
});

Deno.test("lifecycle trigger service: a behavior that moved on before the firing ran is refused as stale and nothing runs", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const audits: LifecycleTriggerAuditEvent[] = [];
    const fired: TriggerFiring[] = [];
    const service = triggers(
      ctx,
      type,
      audits,
      fired,
      async () => {
        await run(ctx, type, definition.id, "deactivate");
        await run(ctx, type, definition.id, "activate");
      },
    );
    await service.atLead();
    await run(ctx, type, definition.id, "activate");
    for (let i = 0; i < 10; i++) await service.tick();
    assertEquals(fired.length >= 1, true);
    assertEquals(
      audits.filter((a) => a.kind === "trigger_skipped").map((a) =>
        a.kind === "trigger_skipped" ? a.reason : ""
      )[0],
      "stale",
    );
  });
});
