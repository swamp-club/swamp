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
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import {
  LifecycleDefinitionSchema,
  type LifecycleTrigger,
} from "../src/domain/models/lifecycle.ts";
import type {
  SignalSender,
  SignalSendRequest,
} from "../src/domain/models/signal_sender.ts";
import { fireTrigger } from "../src/serve/lifecycle_trigger_actions.ts";
import { onTransitionRecorded } from "../src/domain/models/lifecycle_runs.ts";
import { readLifecycleRecordVersioned } from "../src/domain/models/lifecycle_store.ts";
import {
  triggerId,
  triggerRunTags,
} from "../src/domain/models/lifecycle_trigger_firing.ts";
import { runTriggerDisplay } from "../src/domain/models/run_trigger_display.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import type { ModelMethodRunEvent } from "../src/libswamp/models/run.ts";
import { executeMethodRunWithLock } from "../src/serve/deps.ts";
import { claimTimerFire } from "../src/serve/lifecycle_timer_claims.ts";
import {
  countChainDepth,
  triggerChainKey,
} from "../src/serve/lifecycle_trigger_chains.ts";
import type { TimerFireOutcome } from "../src/serve/lifecycle_timer_service.ts";
import { timerFireOutcome } from "../src/serve/lifecycle_timer_wiring.ts";
import {
  LifecycleTriggerService,
  type TriggerFiring,
} from "../src/serve/lifecycle_trigger_service.ts";
import {
  lifecycleTriggerDeclarations,
  lifecycleTriggerRecordReader,
  lifecycleTriggerVersionReader,
  lifecycleTriggerWatch,
  lifecycleTriggerWatches,
} from "../src/serve/lifecycle_trigger_wiring.ts";
import { lifecycleTriggerTargetResolver } from "../src/serve/lifecycle_trigger_target_resolver.ts";
import type { LifecycleTriggerAuditEvent } from "../src/serve/trigger_audit.ts";
import { startProcessHost } from "./process_host.ts";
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
    runtimeTags?: Record<string, string>;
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
      ...(options.runtimeTags ? { runtimeTags: options.runtimeTags } : {}),
    },
    new AbortController().signal,
    (event) => events.push(event),
    { syncGate: undefined },
  );
  return timerFireOutcome(events);
}

async function withTriggeredRepo(
  fn: (ctx: Opened, type: ModelType, definition: Definition) => Promise<void>,
  options: { auto?: boolean } = {},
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
    modelRegistry.register(triggeredModel(type));
    const definition = Definition.create({
      name: "triggered",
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

function triggers(
  ctx: Opened,
  type: ModelType,
  audits: LifecycleTriggerAuditEvent[],
  fired: TriggerFiring[],
  beforeFire: () => Promise<void> = () => Promise.resolve(),
  options: {
    store?: FileSystemControlPlaneStore;
    serveId?: string;
    runs?: boolean;
    countsChains?: boolean;
    sender?: SignalSender;
    /** put on every watch in place of the type's own triggers */
    signalTrigger?: LifecycleTrigger;
    now?: () => Date;
  } = {},
) {
  const claims = new Set<string>();
  const store = options.store;
  return new LifecycleTriggerService({
    leads: () => true,
    now: options.now ?? (() => new Date()),
    watched: async (includeSources) => {
      const watches = await lifecycleTriggerWatches(
        modelRegistry,
        ctx.repoContext,
      )(includeSources);
      const trigger = options.signalTrigger;
      return trigger === undefined ? watches : watches.map((watch) => ({
        ...watch,
        lifecycle: { ...watch.lifecycle, triggers: [trigger] },
      }));
    },
    watchOf: lifecycleTriggerWatch(modelRegistry, ctx.repoContext),
    declarations: () => lifecycleTriggerDeclarations(modelRegistry),
    readRecord: lifecycleTriggerRecordReader(ctx.repoContext),
    ...lifecycleTriggerVersionReader(ctx.repoContext),
    resolveTargets: lifecycleTriggerTargetResolver(
      modelRegistry,
      ctx.repoContext,
      ctx.repoDir,
    ),
    claim: (key) => {
      if (store) return claimTimerFire(store, key, options.serveId ?? "s");
      if (claims.has(key)) return Promise.resolve("lost");
      claims.add(key);
      return Promise.resolve("claimed");
    },
    release: (key) => {
      if (store) return store.delete(key);
      claims.delete(key);
      return Promise.resolve();
    },
    isClaimed: async (key) =>
      store ? await store.get(key) !== null : claims.has(key),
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
      if (options.sender) {
        return fireTrigger(firing, new AbortController().signal, {
          run: () => Promise.reject(new Error("a signal runs no method")),
          currentDefinition: () =>
            ctx.repoContext.definitionRepo.findById(
              type,
              createDefinitionId(firing.behavior.id),
            ),
          behaviorType: () => modelRegistry.getOrLoad(type.normalized),
          sender: options.sender,
        });
      }
      if (options.runs === false) {
        return { kind: "ran", runId: crypto.randomUUID() };
      }
      return run(
        ctx,
        firing.behavior.type === type.normalized
          ? type
          : ModelType.create(firing.behavior.type),
        firing.behavior.id,
        firing.trigger.run!,
        {
          ...(firing.anchor ? { anchor: firing.anchor } : {}),
          initiatedBy: TRIGGER_PRINCIPAL,
          runtimeTags: triggerRunTags(firing.trigger, firing.event, {
            id: firing.chainId,
            depth: firing.depth,
          }),
        },
      );
    },
    audit: (event) => audits.push(event),
    reap: () => Promise.resolve(0),
    ...(store && options.countsChains
      ? {
        countRepeat: (firing: TriggerFiring) =>
          countChainDepth(
            store,
            triggerChainKey(
              firing.chainId,
              firing.behavior.id,
              triggerId(firing.trigger),
            ),
            firing.depth,
          ),
      }
      : {}),
  });
}

/** a release type whose shipped transition fires a change type's note trigger on the change it names */
function registerReleaseAndChange(): {
  releaseType: ModelType;
  changeType: ModelType;
} {
  const releaseType = ModelType.create(
    `@test/release-${crypto.randomUUID().slice(0, 8)}`,
  );
  const changeType = ModelType.create(
    `@test/change-${crypto.randomUUID().slice(0, 8)}`,
  );
  const method = () => ({
    description: "m",
    arguments: z.object({}),
    execute: () => Promise.resolve({} as MethodResult),
  });
  modelRegistry.register({
    type: releaseType,
    version: "2026.12.17.1",
    globalArguments: z.object({ change: z.string() }),
    methods: { ship: method(), reopen: method() },
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["open", "shipped"],
      transitions: {
        ship: { from: ["open"], to: "shipped" },
        reopen: { from: ["shipped"], to: "open" },
      },
    }),
  } as ModelDefinition);
  modelRegistry.register({
    type: changeType,
    version: "2026.12.17.1",
    methods: { note: method(), approve: method() },
    lifecycle: LifecycleDefinitionSchema.parse({
      states: ["review", "approved"],
      transitions: {
        note: { from: ["review"] },
        approve: { from: ["review"], to: "approved" },
      },
      triggers: [{
        on: {
          transition: {
            type: releaseType.normalized,
            to: "shipped",
            target: "${{ self.globalArguments.change }}",
          },
        },
        in: ["review"],
        run: "note",
      }],
    }),
  } as ModelDefinition);
  return { releaseType, changeType };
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

Deno.test("lifecycle trigger service: a transition made just before the lead fires once, and a second serve taking the lead finds its claim", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const store = new FileSystemControlPlaneStore(swampPath(ctx.repoDir));
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    const audits: LifecycleTriggerAuditEvent[] = [];
    const fired: TriggerFiring[] = [];
    const first = triggers(ctx, type, audits, fired, undefined, {
      store,
      serveId: "serve-1",
      runs: false,
    });
    await first.atLead();
    assertEquals(fired.map((f) => [f.event, f.anchor]), [
      ["v1", { state: "active", version: 1 }],
    ]);

    const second: { fired: number; skips: string[] }[] = [];
    const host = startProcessHost<"lead", { fired: number; skips: string[] }>(
      "second-serve",
      (post) => () => {
        const secondAudits: LifecycleTriggerAuditEvent[] = [];
        const secondFired: TriggerFiring[] = [];
        const service = triggers(
          ctx,
          type,
          secondAudits,
          secondFired,
          undefined,
          { store, serveId: "serve-2", runs: false },
        );
        service.atLead().then(() =>
          post({
            fired: secondFired.length,
            skips: secondAudits.flatMap((a) =>
              a.kind === "trigger_skipped" ? [a.reason] : []
            ),
          })
        );
      },
      (message) => void second.push(message),
    );
    try {
      host.postMessage("lead");
      await waitFor(() => second.length > 0, "the second serve to lead");
    } finally {
      host.terminate();
    }
    assertEquals(second, [{ fired: 0, skips: ["claimed"] }]);
  });
});

Deno.test("lifecycle trigger service: a person's run on this serve is observed on the next tick through the transition listener", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const audits: LifecycleTriggerAuditEvent[] = [];
    const fired: TriggerFiring[] = [];
    const service = triggers(ctx, type, audits, fired);
    await service.atLead();
    const stop = onTransitionRecorded((transition) =>
      service.noteTransition(transition)
    );
    try {
      assertEquals(
        (await run(ctx, type, definition.id, "activate")).kind,
        "ran",
      );
      await service.tick();
    } finally {
      stop();
    }
    assertEquals(fired.map((f) => [f.trigger.run, f.event]), [
      ["deactivate", "v1"],
    ]);
  });
});

Deno.test("lifecycle trigger service: a behavior created since the last rebuild, as a file or by running a method by type, fires its trigger on the next tick", async () => {
  for (const auto of [false, true]) {
    await withTriggeredRepo(async (ctx, type) => {
      const fired: TriggerFiring[] = [];
      const service = triggers(ctx, type, [], fired);
      await service.atLead();
      const stop = onTransitionRecorded((transition) =>
        service.noteTransition(transition)
      );
      try {
        const created = Definition.create({
          name: "created-later",
          globalArguments: {},
        });
        if (auto) await saveAutoDefinition(ctx, type, created);
        else await ctx.repoContext.definitionRepo.save(type, created);
        await run(ctx, type, created.id, "activate");
        await service.tick();
        assertEquals(fired.map((f) => [f.behavior.id, f.event]), [
          [created.id, "v1"],
        ]);
      } finally {
        stop();
      }
    });
  }
});

Deno.test("lifecycle trigger service: another type's transition fires a target created since the last rebuild on the next tick, whether or not its source or another target was there", async () => {
  for (const sourceFirst of [true, false]) {
    for (const otherTarget of [true, false]) {
      await withTriggeredRepo(async (ctx, type) => {
        const { releaseType, changeType } = registerReleaseAndChange();
        const { definitionRepo } = ctx.repoContext;
        const change = Definition.create({
          name: "change-1",
          globalArguments: {},
        });
        const release = Definition.create({
          name: "rel-1",
          globalArguments: { change: "change-1" },
        });
        const fired: TriggerFiring[] = [];
        const audits: LifecycleTriggerAuditEvent[] = [];
        const service = triggers(ctx, type, audits, fired);
        const stop = onTransitionRecorded((transition) =>
          service.noteTransition(transition)
        );
        try {
          if (otherTarget) {
            await definitionRepo.save(
              changeType,
              Definition.create({ name: "change-0", globalArguments: {} }),
            );
          }
          if (sourceFirst) await definitionRepo.save(releaseType, release);
          await service.atLead();
          await definitionRepo.save(changeType, change);
          if (!sourceFirst) await definitionRepo.save(releaseType, release);
          await run(ctx, releaseType, release.id, "ship");
          await service.tick();
          assertEquals(
            fired.map((f) => [f.behavior.id, f.event]),
            [[change.id, `${release.id}.v1`]],
            `source first: ${sourceFirst}, other target: ${otherTarget}`,
          );
          for (let i = 0; i < 20; i++) await service.tick();
          assertEquals(fired.length, 1);
          assertEquals(audits.map((a) => a.kind), ["trigger_fired"]);
        } finally {
          stop();
          modelRegistry.invalidateType(releaseType);
          modelRegistry.invalidateType(changeType);
        }
      });
    }
  }
});

Deno.test("lifecycle trigger service: two transitions of another type between looks fire its trigger for each version, oldest first", async () => {
  await withTriggeredRepo(async (ctx, type) => {
    const { releaseType, changeType } = registerReleaseAndChange();
    try {
      const change = Definition.create({
        name: "change-1",
        globalArguments: {},
      });
      await ctx.repoContext.definitionRepo.save(changeType, change);
      const release = Definition.create({
        name: "rel-1",
        globalArguments: { change: "change-1" },
      });
      await ctx.repoContext.definitionRepo.save(releaseType, release);
      const audits: LifecycleTriggerAuditEvent[] = [];
      const fired: TriggerFiring[] = [];
      const service = triggers(ctx, type, audits, fired);
      await service.atLead();
      for (const method of ["ship", "reopen", "ship"]) {
        assertEquals(
          (await run(ctx, releaseType, release.id, method)).kind,
          "ran",
        );
      }
      for (let i = 0; i < 10; i++) await service.tick();
      assertEquals(
        fired.map((f) => [f.behavior.name, f.trigger.run, f.event]),
        [
          ["change-1", "note", `${release.id}.v1`],
          ["change-1", "note", `${release.id}.v3`],
        ],
      );
      assertEquals(
        audits.map((a) => [a.kind, "errorCode" in a ? a.errorCode : undefined]),
        [["trigger_fired", undefined], ["trigger_fired", undefined]],
      );
    } finally {
      modelRegistry.invalidateType(releaseType);
      modelRegistry.invalidateType(changeType);
    }
  });
});

Deno.test("lifecycle trigger service: an other-type trigger fires when its source or its target was created by running a method by type", async () => {
  for (const auto of ["source", "target"] as const) {
    await withTriggeredRepo(async (ctx, type) => {
      const { releaseType, changeType } = registerReleaseAndChange();
      try {
        const change = Definition.create({
          name: "change-1",
          globalArguments: {},
        });
        const release = Definition.create({
          name: "rel-1",
          globalArguments: { change: "change-1" },
        });
        if (auto === "target") {
          await saveAutoDefinition(ctx, changeType, change);
          await ctx.repoContext.definitionRepo.save(releaseType, release);
        } else {
          await ctx.repoContext.definitionRepo.save(changeType, change);
          await saveAutoDefinition(ctx, releaseType, release);
        }
        const audits: LifecycleTriggerAuditEvent[] = [];
        const fired: TriggerFiring[] = [];
        const service = triggers(ctx, type, audits, fired);
        await service.atLead();
        assertEquals(
          (await run(ctx, releaseType, release.id, "ship")).kind,
          "ran",
        );
        for (let i = 0; i < 10; i++) await service.tick();
        assertEquals(
          fired.map((f) => [f.behavior.id, f.trigger.run, f.event]),
          [[change.id, "note", `${release.id}.v1`]],
          auto,
        );
        assertEquals(audits.map((a) => a.kind), ["trigger_fired"], auto);
      } finally {
        modelRegistry.invalidateType(releaseType);
        modelRegistry.invalidateType(changeType);
      }
    });
  }
});

Deno.test("lifecycle trigger service: a same-type trigger fires for a behavior created by running a method by type", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const audits: LifecycleTriggerAuditEvent[] = [];
    const fired: TriggerFiring[] = [];
    const service = triggers(ctx, type, audits, fired);
    await service.atLead();
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    for (let i = 0; i < 20; i++) await service.tick();
    assertEquals(
      fired.map((f) => [f.behavior.id, f.trigger.run, f.anchor?.state]),
      [[definition.id, "deactivate", "active"]],
    );
    assertEquals(audits.map((a) => a.kind), ["trigger_fired"]);
  }, { auto: true });
});

Deno.test("lifecycle trigger service: a trigger run records its chain, a person's run records none, and a new leader continues the chain from the record and the store", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const store = new FileSystemControlPlaneStore(swampPath(ctx.repoDir));
    const key = {
      repo: ctx.repoContext.unifiedDataRepo,
      type,
      modelId: definition.id,
    };
    const recordAt = async () => {
      const read = await readLifecycleRecordVersioned(key);
      return read.kind === "read"
        ? { version: read.version, chain: read.value.chain }
        : undefined;
    };
    const firstFired: TriggerFiring[] = [];
    const first = triggers(ctx, type, [], firstFired, undefined, {
      store,
      serveId: "serve-1",
      countsChains: true,
    });
    await first.atLead();
    assertEquals((await run(ctx, type, definition.id, "activate")).kind, "ran");
    assertEquals(await recordAt(), { version: 1, chain: undefined });
    for (let i = 0; i < 10; i++) await first.tick();
    const chainId = `${definition.id}:v1`;
    assertEquals(firstFired.map((f) => [f.chainId, f.depth]), [[chainId, 1]]);
    assertEquals(await recordAt(), {
      version: 2,
      chain: { id: chainId, depth: 1 },
    });

    // a run another trigger started in the same chain moves it on
    const deactivate = firstFired[0].trigger;
    assertEquals(
      (await run(ctx, type, definition.id, "activate", {
        initiatedBy: TRIGGER_PRINCIPAL,
        runtimeTags: triggerRunTags(deactivate, "other", {
          id: chainId,
          depth: 2,
        }),
      })).kind,
      "ran",
    );
    const secondFired: TriggerFiring[] = [];
    const second = triggers(ctx, type, [], secondFired, undefined, {
      store,
      serveId: "serve-2",
      countsChains: true,
    });
    await second.atLead();
    assertEquals(secondFired.map((f) => [f.event, f.chainId, f.depth]), [
      ["v3", chainId, 3],
    ]);
    const depths = await store.get(
      triggerChainKey(chainId, definition.id, triggerId(deactivate)),
    );
    assertEquals(JSON.parse(new TextDecoder().decode(depths!)).depths, [1, 3]);
  });
});

Deno.test("lifecycle trigger service: a chain of 15 different triggers runs to the end on a real repo, each run recording the chain one deeper", async () => {
  await withTriggeredRepo(async (ctx) => {
    const type = ModelType.create(
      `@test/steps-${crypto.randomUUID().slice(0, 8)}`,
    );
    const states = Array.from({ length: 17 }, (_, i) => `s${i}`);
    const moves = states.slice(1).map((to, i) => ({
      method: `to${i + 1}`,
      from: states[i],
      to,
    }));
    modelRegistry.register({
      type,
      version: "2026.12.21.1",
      methods: Object.fromEntries(moves.map(({ method }) => [method, {
        description: "m",
        arguments: z.object({}),
        execute: () => Promise.resolve({} as MethodResult),
      }])),
      lifecycle: LifecycleDefinitionSchema.parse({
        states,
        transitions: Object.fromEntries(
          moves.map(({ method, from, to }) => [method, { from: [from], to }]),
        ),
        triggers: moves.slice(1).map(({ method, from }) => ({
          on: { transition: { to: from } },
          run: method,
        })),
      }),
    } as ModelDefinition);
    try {
      const definition = Definition.create({
        name: "steps",
        globalArguments: {},
      });
      await ctx.repoContext.definitionRepo.save(type, definition);
      const fired: TriggerFiring[] = [];
      const audits: LifecycleTriggerAuditEvent[] = [];
      const service = triggers(ctx, type, audits, fired, undefined, {
        store: new FileSystemControlPlaneStore(swampPath(ctx.repoDir)),
        countsChains: true,
      });
      await service.atLead();
      assertEquals((await run(ctx, type, definition.id, "to1")).kind, "ran");
      for (let i = 0; i < 10; i++) await service.tick();
      const chainId = `${definition.id}:v1`;
      assertEquals(
        fired.map((f) => [f.trigger.run, f.chainId, f.depth]),
        moves.slice(1).map(({ method }, i) => [method, chainId, i + 1]),
      );
      assertEquals(
        audits.map((a) => a.kind),
        moves.slice(1).map(() => "trigger_fired"),
      );
      const read = await readLifecycleRecordVersioned({
        repo: ctx.repoContext.unifiedDataRepo,
        type,
        modelId: definition.id,
      });
      assertEquals(
        read.kind === "read" ? [read.value.state, read.value.chain] : read.kind,
        ["s16", { id: chainId, depth: 15 }],
      );
    } finally {
      modelRegistry.invalidateType(type);
    }
  });
});

Deno.test("lifecycle trigger service: a person's run carrying forged chain tags records no chain, so its triggers start a chain of their own", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const forged = triggerRunTags(
      {
        on: { transition: { to: "active" } },
        run: "deactivate",
      },
      "forged",
      { id: "someone-elses-chain", depth: 10 },
    );
    assertEquals(
      (await run(ctx, type, definition.id, "activate", {
        initiatedBy: "user:mallory",
        runtimeTags: forged,
      })).kind,
      "ran",
    );
    const read = await readLifecycleRecordVersioned({
      repo: ctx.repoContext.unifiedDataRepo,
      type,
      modelId: definition.id,
    });
    assertEquals(read.kind === "read" ? read.value.chain : "unread", undefined);
    const fired: TriggerFiring[] = [];
    const service = triggers(ctx, type, [], fired);
    await service.atLead();
    assertEquals(fired.map((f) => [f.chainId, f.depth]), [
      [`${definition.id}:v1`, 1],
    ]);
  });
});

Deno.test("lifecycle trigger service: a signal trigger sends one signal per transition on a real repo, and a retried firing keeps its idempotency key", async () => {
  await withTriggeredRepo(async (ctx, type, definition) => {
    const sent: SignalSendRequest[] = [];
    const sender: SignalSender = {
      send(request) {
        sent.push(request);
        return sent.length === 1
          ? Promise.reject(new Error("connection lost"))
          : Promise.resolve({ outcome: "accepted" });
      },
    };
    const audits: LifecycleTriggerAuditEvent[] = [];
    let ahead = 0;
    const service = triggers(ctx, type, audits, [], undefined, {
      store: new FileSystemControlPlaneStore(swampPath(ctx.repoDir)),
      sender,
      now: () => new Date(Date.now() + ahead),
      signalTrigger: {
        on: { transition: { to: "active" } },
        signal: {
          workflow: "deploy",
          key: "activated",
          payload: {
            item: "${{ self.name }}",
            from: "${{ lifecycle.previousState }}",
          },
        },
      },
    });
    await service.atLead();
    await run(ctx, type, definition.id, "activate");
    await run(ctx, type, definition.id, "deactivate");
    await run(ctx, type, definition.id, "activate");
    for (let i = 0; i < 20; i++) await service.tick();
    assertEquals(sent.length, 2);
    ahead = 60_000;
    await service.tick();

    const payload = { item: "triggered", from: "draft" };
    assertEquals(sent.map((s) => s.payload), [payload, payload, payload]);
    const keys = sent.map((s) => s.idempotencyKey);
    assertEquals(keys.map((k) => k.split(":").at(-1)), ["v1", "v3", "v1"]);
    assertEquals(keys[0], keys[2]);
    assertEquals(
      audits.map((a) => a.kind === "trigger_signalled" ? a.event : a.kind),
      ["v3", "v1"],
    );
  });
});
