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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import {
  LIFECYCLE_TRIGGER_PRINCIPAL,
  SIGNAL_TRIGGER_PRINCIPAL,
} from "../src/domain/access/service_principal.ts";
import {
  createDefinitionId,
  Definition,
} from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import {
  LifecycleDefinitionSchema,
  validateLifecycle,
} from "../src/domain/models/lifecycle.ts";
import { onTransitionRecorded } from "../src/domain/models/lifecycle_runs.ts";
import { readLifecycleRecordVersioned } from "../src/domain/models/lifecycle_store.ts";
import { triggerId } from "../src/domain/models/lifecycle_trigger_firing.ts";
import {
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
} from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { AuditEmitter } from "../src/domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { SignalWait } from "../src/domain/workflows/signal_wait.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { TriggerCondition } from "../src/domain/workflows/trigger_condition.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import type { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import {
  executeMethodRunWithLock,
  executeWorkflowWithLocks,
} from "../src/serve/deps.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { claimTimerFire } from "../src/serve/lifecycle_timer_claims.ts";
import {
  authorizeTriggerFiring,
  fireTrigger,
} from "../src/serve/lifecycle_trigger_actions.ts";
import {
  countChainDepth,
  triggerChainKey,
} from "../src/serve/lifecycle_trigger_chains.ts";
import { LifecycleTriggerService } from "../src/serve/lifecycle_trigger_service.ts";
import {
  lifecycleTriggerDeclarations,
  lifecycleTriggerRecordReader,
  lifecycleTriggerVersionReader,
  lifecycleTriggerWatch,
  lifecycleTriggerWatches,
} from "../src/serve/lifecycle_trigger_wiring.ts";
import { checkPeerCapability } from "../src/serve/peer_capability_check.ts";
import type { MergedServeOptions } from "../src/serve/serve_config.ts";
import {
  createSignalFleetGuard,
  LIFECYCLE_SIGNALS_CAPABILITY,
  type SignalHold,
} from "../src/serve/signal_fleet_guard.ts";
import { createSignalSender } from "../src/serve/signal_sender.ts";
import {
  auditLifecycleTriggerEvent,
  type LifecycleTriggerAuditEvent,
} from "../src/serve/trigger_audit.ts";
import { createServeCtx, grant } from "./serve_request_harness.ts";
import { settled, trackedRepoContext } from "./serve_signal_harness.ts";
import { initializeTestRepo } from "./test_helpers.ts";

await initializeLogging({});

type Opened = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

const KEY = "activated";
const opts = { sanitizeOps: false, sanitizeResources: false };
const SIGNAL_GRANT = grant({
  subject: { kind: "service", name: LIFECYCLE_TRIGGER_PRINCIPAL.id },
  actions: ["signal"],
  resource: { kind: "workflow", pattern: "*" },
});
const START_GRANT = grant({
  subject: { kind: "service", name: SIGNAL_TRIGGER_PRINCIPAL.id },
  actions: ["run", "read", "write"],
  resource: { kind: "workflow", pattern: "*" },
});

interface Fixture {
  repo: Opened;
  type: ModelType;
  workflowName: string;
  registry: ActiveRunRegistry;
  /** calls into the serve's repositories still under way */
  calls: { pending: number };
}

/** names the same item as the first trigger does, by an expression of its own */
const secondTrigger = (workflow: string) => ({
  on: { transition: { to: "active" } },
  signal: {
    workflow,
    key: KEY,
    scope: "${{ self.name + '' }}",
    payload: { from: "second" },
  },
});

/** a type whose trigger signals the fixture's workflow, declared as an extension declares it */
async function withFixture(
  options: { on?: unknown; limit?: unknown; second?: boolean },
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_signal_trigger_" }),
  );
  const suffix = crypto.randomUUID().slice(0, 8);
  const type = ModelType.create(`@test/signalling-${suffix}`);
  const workflowName = `on-active-${suffix}`;
  const method = () => ({
    description: "m",
    arguments: z.object({}),
    execute: () => Promise.resolve({} as MethodResult),
  });
  const registry = new ActiveRunRegistry();
  const calls = { pending: 0 };
  let repo: Fixture["repo"] | undefined;
  try {
    await initializeTestRepo(repoDir);
    repo = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    modelRegistry.register({
      type,
      version: "2026.12.21.1",
      methods: { activate: method(), deactivate: method() },
      lifecycle: LifecycleDefinitionSchema.parse({
        states: ["draft", "active", "stuck"],
        final: ["stuck"],
        transitions: {
          activate: {
            from: ["draft"],
            to: "active",
            ...(options.limit ? { limit: options.limit } : {}),
          },
          deactivate: { from: ["active"], to: "draft" },
        },
        triggers: [{
          on: options.on ?? { transition: { to: "active" } },
          signal: {
            workflow: workflowName,
            key: KEY,
            scope: "${{ self.name }}",
            payload: { from: "${{ lifecycle.state }}" },
          },
        }, ...(options.second ? [secondTrigger(workflowName)] : [])],
      }),
    } as ModelDefinition);
    await fn({ repo, type, workflowName, registry, calls });
  } finally {
    try {
      // a run still writing would recreate the directory after its removal
      await settled({ activeRunRegistry: registry, calls });
    } finally {
      modelRegistry.invalidateType(type);
      repo?.repoContext.catalogStore.close();
      await Deno.remove(repoDir, { recursive: true }).catch((error) => {
        if (Deno.build.os !== "windows") throw error;
      });
    }
  }
}

async function saveItem(
  { repo, type }: Fixture,
  name: string,
): Promise<Definition> {
  const definition = Definition.create({ name, globalArguments: {} });
  await repo.repoContext.definitionRepo.save(type, definition);
  return definition;
}

async function runMethod(
  { repo, type }: Fixture,
  item: Definition,
  methodName: string,
): Promise<void> {
  await executeMethodRunWithLock(
    repo.repoDir,
    repo.repoContext,
    repo.datastoreConfig,
    repo.syncService,
    { modelType: type.normalized, modelId: item.id },
    {
      modelIdOrName: item.id,
      byId: true,
      methodName,
      inputs: {},
      lastEvaluated: false,
      initiatedBy: "user:alice",
    },
    new AbortController().signal,
    () => {},
    { syncGate: undefined },
  );
}

/** the trigger service with the deps serve gives it, the sender included */
function serveOf(fixture: Fixture, grants: Grant[]) {
  const { repo, type, registry, calls } = fixture;
  const store = new FileSystemControlPlaneStore(swampPath(repo.repoDir));
  const audit: AuditEvent[] = [];
  const events: LifecycleTriggerAuditEvent[] = [];
  const reports: Array<SignalHold | undefined> = [];
  const clock = { ahead: 0 };
  // frozen when the serve is built: only clock.ahead moves it
  const startedAt = Date.now();
  const now = () => new Date(startedAt + clock.ahead);
  const ctx = {
    ...createServeCtx(
      {
        repoDir: repo.repoDir,
        repoContext: trackedRepoContext(repo.repoContext, calls),
        datastoreConfig: repo.datastoreConfig,
        datastoreResolver: repo
          .datastoreResolver as ConnectionContext["datastoreResolver"],
        modelType: type,
      },
      grants,
      { activeRunRegistry: registry },
    ),
    serveOptions: { autoResume: true } as MergedServeOptions,
    auditEmitter: {
      emit: (event: AuditEvent) => audit.push(event),
    } as unknown as AuditEmitter,
    instanceId: "test-instance",
  } as ConnectionContext;
  const fleetGuard = createSignalFleetGuard({
    check: () =>
      checkPeerCapability(store, { capability: LIFECYCLE_SIGNALS_CAPABILITY }),
    now: () => now().getTime(),
    report: (hold) => reports.push(hold),
  });
  const service = new LifecycleTriggerService({
    leads: () => true,
    now,
    watched: lifecycleTriggerWatches(modelRegistry, repo.repoContext),
    watchOf: lifecycleTriggerWatch(modelRegistry, repo.repoContext),
    declarations: () => lifecycleTriggerDeclarations(modelRegistry),
    readRecord: lifecycleTriggerRecordReader(repo.repoContext),
    ...lifecycleTriggerVersionReader(repo.repoContext),
    claim: (key) => claimTimerFire(store, key, "test-instance"),
    release: (key) => store.delete(key),
    isClaimed: async (key) => await store.get(key) !== null,
    authorize: (firing) =>
      authorizeTriggerFiring(
        firing,
        () => Promise.reject(new Error("a signal is decided by its delivery")),
      ),
    onDenied: () => {},
    fire: (firing, signal) =>
      fireTrigger(firing, signal, {
        run: () => Promise.reject(new Error("a signal runs no method")),
        currentDefinition: (behavior) =>
          repo.repoContext.definitionRepo.findById(
            type,
            createDefinitionId(behavior.id),
          ),
        behaviorType: (name) => modelRegistry.getOrLoad(name),
        sender: createSignalSender(ctx),
        fleetGuard,
      }),
    audit: (event) => {
      events.push(event);
      auditLifecycleTriggerEvent(ctx, event);
    },
    countRepeat: (firing) =>
      countChainDepth(
        store,
        triggerChainKey(
          firing.chainId,
          firing.behavior.id,
          triggerId(firing.trigger),
        ),
        firing.depth,
      ),
    reap: () => Promise.resolve(0),
  });
  const outcomes = () =>
    events.flatMap((e) =>
      e.kind === "trigger_signalled"
        ? [e.result.outcome === "refused" ? e.result.code : e.result.outcome]
        : []
    );
  const skips = () =>
    events.flatMap((e) => e.kind === "trigger_skipped" ? [e.reason] : []);
  return {
    service,
    store,
    registry,
    audit,
    events,
    reports,
    clock,
    outcomes,
    skips,
    settled: () => settled({ activeRunRegistry: registry, calls }),
  };
}

const PAYLOAD_SCHEMA = {
  type: "object" as const,
  required: ["from"],
  properties: { from: { type: "string" as const } },
};

/** started for an item by the trigger's signal, then runs methods on it */
async function saveStarted(
  { repo, workflowName }: Fixture,
  item: string,
  methods: string[],
): Promise<Workflow> {
  const workflow = Workflow.create({
    name: workflowName,
    inputs: {
      required: ["item", "from"],
      properties: { item: { type: "string" }, from: { type: "string" } },
    },
    trigger: {
      signal: {
        key: KEY,
        scope: "item",
        inputs: { from: "${{ signal.payload.from }}" },
      },
    },
    jobs: [Job.create({
      name: "main",
      steps: methods.map((method, i) =>
        Step.create({
          name: `run-${method}`,
          task: StepTask.model(item, method),
          ...(i > 0
            ? {
              dependsOn: [{
                step: `run-${methods[i - 1]}`,
                condition: TriggerCondition.succeeded(),
              }],
            }
            : {}),
        })
      ),
    })],
  });
  await repo.repoContext.workflowRepo.save(workflow);
  return workflow;
}

async function saveWaiting({ repo, workflowName }: Fixture): Promise<Workflow> {
  const workflow = Workflow.create({
    name: workflowName,
    inputs: {
      required: ["item"],
      properties: { item: { type: "string" } },
    },
    autoResume: true,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "wait",
        task: StepTask.waitForSignal(
          3600,
          PAYLOAD_SCHEMA,
          KEY,
          undefined,
          "item",
        ),
      })],
    })],
  });
  await repo.repoContext.workflowRepo.save(workflow);
  return workflow;
}

async function startWaiting(
  { repo }: Fixture,
  workflow: Workflow,
  item: string,
): Promise<void> {
  await executeWorkflowWithLocks(
    repo.repoDir,
    repo.repoContext,
    repo.datastoreConfig,
    {
      workflowIdOrName: workflow.name,
      inputs: { item },
      initiatedBy: "user:alice",
    },
    new AbortController().signal,
    () => {},
    repo.syncService,
    undefined,
    { syncGate: undefined, initiatedBy: "user:alice" },
  );
}

function runsOf({ repo }: Fixture, workflow: Workflow): Promise<WorkflowRun[]> {
  return repo.repoContext.workflowRunRepo.findAllByWorkflowId(
    createWorkflowId(workflow.id),
  );
}

async function record({ repo, type }: Fixture, item: Definition) {
  const read = await readLifecycleRecordVersioned({
    repo: repo.repoContext.unifiedDataRepo,
    type,
    modelId: item.id,
  });
  assert(read.kind === "read");
  return read.value;
}

Deno.test({
  name:
    "lifecycle signal trigger: reaching the state wakes the item's waiting run of the named workflow, and no other item's",
  ...opts,
  fn: () =>
    withFixture({}, async (fixture) => {
      const item = await saveItem(fixture, "item-1");
      const workflow = await saveWaiting(fixture);
      await startWaiting(fixture, workflow, "item-1");
      await startWaiting(fixture, workflow, "item-2");
      const serve = serveOf(fixture, [SIGNAL_GRANT]);
      await serve.service.atLead();
      await runMethod(fixture, item, "activate");
      await serve.service.atLead();
      assertEquals(serve.outcomes(), ["accepted"]);
      await waitFor(
        async () =>
          (await runsOf(fixture, workflow)).some((r) =>
            r.status === "succeeded"
          ),
        "the woken run finishes",
      );
      await serve.settled();
      assertEquals(
        (await runsOf(fixture, workflow)).map((r) => [r.inputs?.item, r.status])
          .sort(),
        [["item-1", "succeeded"], ["item-2", "suspended"]],
      );
      assert(
        serve.audit.some((e) =>
          e.action === "behavior.lifecycle.trigger.signalled" &&
          e.outcome === "success"
        ),
      );
    }),
});

Deno.test({
  name:
    "lifecycle signal trigger: with a signal trigger on the workflow it starts a run, whose transitions carry the firing's chain",
  ...opts,
  fn: () =>
    withFixture({}, async (fixture) => {
      const item = await saveItem(fixture, "item-1");
      const workflow = await saveStarted(fixture, "item-1", ["deactivate"]);
      await runMethod(fixture, item, "activate");
      const serve = serveOf(fixture, [SIGNAL_GRANT, START_GRANT]);
      await serve.service.atLead();
      assertEquals(serve.outcomes(), ["started"]);
      await waitFor(
        async () => (await record(fixture, item)).state === "draft",
        "the started run moves the item",
      );
      await serve.settled();
      const [run] = await runsOf(fixture, workflow);
      assertEquals(run.inputs, { item: "item-1", from: "active" });
      assertEquals(run.initiatedBy, "service:lifecycle-trigger");
      assertEquals((await record(fixture, item)).chain, {
        id: `${item.id}:v1`,
        depth: 1,
      });
    }),
});

Deno.test({
  name:
    "lifecycle signal trigger: a schedule sends one signal per behavior not in a final state per slot, told apart by scope",
  ...opts,
  fn: () =>
    withFixture({ on: { schedule: "* * * * *" } }, async (fixture) => {
      await saveItem(fixture, "item-1");
      await saveItem(fixture, "item-2");
      const workflow = await saveWaiting(fixture);
      await startWaiting(fixture, workflow, "item-1");
      await startWaiting(fixture, workflow, "item-2");
      const serve = serveOf(fixture, [SIGNAL_GRANT]);
      await serve.service.atLead();
      assertEquals(serve.outcomes(), []);
      serve.clock.ahead = 60_000;
      await serve.service.tick();
      assertEquals(serve.outcomes(), ["accepted", "accepted"]);
      assertEquals(
        serve.events.flatMap((e) =>
          e.kind === "trigger_signalled" ? [e.scope] : []
        ).sort(),
        ["item-1", "item-2"],
      );
      await serve.service.tick();
      assertEquals(serve.outcomes().length, 2);
      await serve.settled();
    }),
});

Deno.test({
  name:
    "lifecycle signal trigger: without a signal grant, or with no such workflow, the signal is refused and audited, and not sent again",
  ...opts,
  fn: async () => {
    for (const saved of [true, false]) {
      await withFixture({}, async (fixture) => {
        const item = await saveItem(fixture, "item-1");
        if (saved) await saveWaiting(fixture);
        await runMethod(fixture, item, "activate");
        const serve = serveOf(fixture, saved ? [] : [SIGNAL_GRANT]);
        await serve.service.atLead();
        assertEquals(serve.outcomes().length, 1);
        const [refused] = serve.audit.filter((e) =>
          e.action === "behavior.lifecycle.trigger.signalled"
        );
        assertEquals(refused.outcome, "failure");
        const [event] = serve.events;
        assert(event.kind === "trigger_signalled");
        assert(event.result.outcome === "refused");
        assertEquals(event.result.code, saved ? "forbidden" : "not_found");
        assertStringIncludes(event.result.message, fixture.workflowName);
        serve.clock.ahead = 60 * 60_000;
        await serve.service.tick();
        assertEquals(serve.outcomes().length, 1);
      });
    }
  },
});

Deno.test({
  name:
    "lifecycle signal trigger: two triggers on one event each deliver their payload, and neither is answered as the other's duplicate",
  ...opts,
  fn: () =>
    withFixture({ second: true }, async (fixture) => {
      const item = await saveItem(fixture, "item-1");
      const workflow = await saveStarted(fixture, "item-1", ["deactivate"]);
      await runMethod(fixture, item, "activate");
      const serve = serveOf(fixture, [SIGNAL_GRANT, START_GRANT]);
      await serve.service.atLead();
      assertEquals(serve.outcomes(), ["started", "held"]);
      await waitFor(
        async () => (await runsOf(fixture, workflow)).length === 2,
        "the held signal starts its own run",
      );
      await serve.settled();
      assertEquals(
        (await runsOf(fixture, workflow)).map((r) => r.inputs?.from).sort(),
        ["active", "second"],
      );
    }),
});

Deno.test({
  name:
    "lifecycle signal trigger: a second trigger's signal to a run that waits once is refused, not taken as delivered",
  ...opts,
  fn: () =>
    withFixture({ second: true }, async (fixture) => {
      const item = await saveItem(fixture, "item-1");
      const workflow = await saveWaiting(fixture);
      await startWaiting(fixture, workflow, "item-1");
      await runMethod(fixture, item, "activate");
      const serve = serveOf(fixture, [SIGNAL_GRANT]);
      await serve.service.atLead();
      assertEquals(serve.outcomes(), ["accepted", "no_open_wait"]);
      await serve.settled();
    }),
});

Deno.test({
  name:
    "lifecycle signal trigger: a behavior created since the last rebuild sends its signal on the next tick",
  ...opts,
  fn: () =>
    withFixture({}, async (fixture) => {
      const workflow = await saveWaiting(fixture);
      const serve = serveOf(fixture, [SIGNAL_GRANT]);
      await serve.service.atLead();
      const stop = onTransitionRecorded((transition) =>
        serve.service.noteTransition(transition)
      );
      try {
        const item = await saveItem(fixture, "item-1");
        await startWaiting(fixture, workflow, "item-1");
        await runMethod(fixture, item, "activate");
        await serve.service.tick();
      } finally {
        stop();
      }
      assertEquals(serve.outcomes(), ["accepted"]);
      await serve.settled();
    }),
});

/** ticks until nothing more is signalled: the run moves the item back into the signalling state */
async function loop(
  options: { limit?: unknown },
  stopped: (
    serve: ReturnType<typeof serveOf>,
    fixture: Fixture,
    item: Definition,
  ) => Promise<boolean>,
): Promise<{ signals: number; skips: string[]; state: string }> {
  let result = { signals: 0, skips: [] as string[], state: "" };
  await withFixture(options, async (fixture) => {
    const item = await saveItem(fixture, "item-1");
    await saveStarted(fixture, "item-1", ["deactivate", "activate"]);
    const serve = serveOf(fixture, [SIGNAL_GRANT, START_GRANT]);
    const stop = onTransitionRecorded((transition) =>
      serve.service.noteTransition(transition)
    );
    try {
      await serve.service.atLead();
      await runMethod(fixture, item, "activate");
      await waitFor(
        async () => {
          await serve.service.tick();
          return serve.registry.list().length === 0 &&
            await stopped(serve, fixture, item);
        },
        "the loop stops",
        { timeoutMs: 60_000 },
      );
      result = {
        signals: serve.outcomes().length,
        skips: serve.skips(),
        state: (await record(fixture, item)).state,
      };
    } finally {
      stop();
    }
  });
  return result;
}

Deno.test({
  name:
    "lifecycle signal trigger: a loop through a workflow back to the signalling state stops at the repeat limit",
  ...opts,
  fn: async () => {
    const { signals, skips } = await loop(
      {},
      (serve) => Promise.resolve(serve.skips().length > 0),
    );
    assertEquals(signals, 10);
    assertEquals(skips, ["trigger_chain_repeated"]);
  },
});

Deno.test({
  name:
    "lifecycle signal trigger: a transition's own limit ends such a loop sooner",
  ...opts,
  fn: async () => {
    const { signals, state } = await loop(
      { limit: { times: 3, then: "stuck" } },
      async (_serve, fixture, item) =>
        (await record(fixture, item)).state === "stuck",
    );
    assertEquals([signals, state], [3, "stuck"]);
  },
});

Deno.test({
  name:
    "lifecycle signal trigger: a live instance too old to carry the chain holds the signal, and it leaves once that instance is gone",
  ...opts,
  fn: () =>
    withFixture({}, async (fixture) => {
      const item = await saveItem(fixture, "item-1");
      const workflow = await saveWaiting(fixture);
      await startWaiting(fixture, workflow, "item-1");
      await runMethod(fixture, item, "activate");
      const serve = serveOf(fixture, [SIGNAL_GRANT]);
      await serve.store.put(
        "heartbeats/old",
        new TextEncoder().encode(JSON.stringify({
          instanceId: "old",
          hostname: "host-old",
          pid: 1,
          startedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
        })),
      );
      await serve.service.atLead();
      serve.clock.ahead = 30_000;
      await serve.service.tick();
      assertEquals(serve.outcomes(), []);
      assertEquals(serve.reports.map((r) => r?.message.includes("host-old")), [
        true,
      ]);
      await serve.store.delete("heartbeats/old");
      serve.clock.ahead += 60_000;
      await serve.service.tick();
      assertEquals(serve.outcomes(), ["accepted"]);
      assertEquals(serve.reports.at(-1), undefined);
      await serve.settled();
    }),
});

Deno.test("lifecycle signal trigger: load refuses a payload's depth and keys exactly where delivery does", () => {
  const nested = (objects: number): Record<string, unknown> =>
    objects === 1 ? {} : { a: nested(objects - 1) };
  const wait = SignalWait.open({ type: "object" }, 60, new Date());
  for (
    const [payload, accepted] of [
      [{}, true],
      [nested(16), true],
      [nested(17), false],
      [{ list: [[nested(13)]] }, true],
      [{ list: [[nested(14)]] }, false],
      [{ deep: [{ constructor: 1 }] }, false],
    ] as const
  ) {
    const loaded = validateLifecycle(LifecycleDefinitionSchema.parse({
      states: ["draft", "active"],
      transitions: { activate: { from: ["draft"], to: "active" } },
      triggers: [{
        on: { transition: { to: "active" } },
        signal: { workflow: "deploy", key: "ready", payload },
      }],
    }));
    const label = JSON.stringify(payload);
    assertEquals(wait.validatePayload(payload).valid, accepted, label);
    assertEquals(
      loaded.map((issue) => issue.code),
      accepted ? [] : ["trigger_signal_payload_invalid"],
      label,
    );
  }
});
