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
import fc from "fast-check";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import type { WorkflowRepository } from "../domain/workflows/repositories.ts";
import {
  type AcceptedRunOutcome,
  AssignedRunIdError,
} from "../domain/workflows/accepted_run.ts";
import { MAX_CONSECUTIVE_AUTO_CONTINUATIONS } from "../domain/workflows/auto_continuation.ts";
import { Job } from "../domain/workflows/job.ts";
import type { SignalWaitStore } from "../domain/workflows/signal_wait_store.ts";
import { InMemorySignalWaitStore } from "../domain/workflows/signal_wait_store_test_helpers.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type {
  PendingRunEntry,
  PendingRunOwner,
  RunTrackerStore,
} from "../infrastructure/persistence/run_tracker_store.ts";
import { ProcessRuntime } from "../infrastructure/runtime/process_runtime.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { collect } from "../libswamp/testing.ts";
import { ScheduledExecutionService } from "../libswamp/workflows/scheduled_execution.ts";
import {
  workflowSignal,
  type WorkflowSignalDeps,
  type WorkflowSignalEvent,
} from "../libswamp/workflows/signal.ts";
import { replayPendingRuns } from "./boot_reconciliation.ts";
import { ContinuationSweepService } from "./continuation_sweep_service.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import { entryRunRecorded, PendingRunEntries } from "./pending_run_entries.ts";
import { createSignalRunStarter, sweepSignalStarts } from "./signal_start.ts";
import { RUN_ID_HEADER, WebhookService } from "./webhook.ts";

const ROUTE = "/hooks/x";
const SECRET = "s3cret";
const KEY = "go";
/** boot_reconciliation.ts's own: a run claimed through more gone serves is left alone */
const MAX_CLAIM_HOPS = 4;

const workflowNamed = (
  name: string,
  trigger: Parameters<typeof Workflow.create>[0]["trigger"],
) =>
  Workflow.create({
    name,
    trigger,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({ name: "build", task: StepTask.model("m", "run") })],
    })],
  });
const SCHEDULED = ["one", "two", "three"].map((name) =>
  workflowNamed(name, { schedule: "0 0 1 1 *" })
);
const SIGNALLED = workflowNamed("signalled", {
  signal: { key: KEY, scope: "item" },
});

/** what outlives every serve: the bucket, and what the steps did outside */
class World {
  readonly bucket = new Map<string, Uint8Array>();
  readonly signals = new InMemorySignalWaitStore();
  readonly published = new Set<string>();
  /** how often each run was begun, so its first step did its work */
  readonly begun = new Map<string, number>();
  /** runs whose entry or payload is in the bucket and whose sender was told */
  readonly accepted = new Set<string>();
  /** runs whose entry or payload was deleted with no saved record of the run */
  readonly deletedUnsaved = new Set<string>();
  /** how often a serve claimed each signal's run, to start it */
  readonly claims = new Map<string, number>();
  readonly givenUp = new Set<string>();
  /** serves whose heartbeat is fresh */
  readonly alive = new Set<string>();
  writesFail = false;
  readsFail = false;
  readonly #delays: readonly number[];
  #requests = 0;

  constructor(delays: readonly number[]) {
    this.#delays = delays;
  }

  /** each request takes its own time, so those of two serves interleave */
  async delay(): Promise<void> {
    const ticks = this.#delays[this.#requests++ % this.#delays.length];
    for (let i = 0; i < ticks; i++) await Promise.resolve();
  }

  deleted(id: string): void {
    if (!this.published.has(id)) this.deletedUnsaved.add(id);
  }

  begin(id: string): void {
    this.begun.set(id, (this.begun.get(id) ?? 0) + 1);
  }

  kept(): string[] {
    return [...this.bucket.keys()].filter((key) =>
      key.startsWith("pending-runs/")
    ).concat([...this.signals.signalStartPayloads.keys()]);
  }

  /** a stated limit, and logged: kept, but no serve claims it any more */
  isStranded(id: string): boolean {
    if (this.published.has(id) || this.begun.has(id)) return false;
    const ownerIn = (key: string): string | undefined => {
      const data = this.bucket.get(key);
      return data &&
        JSON.parse(new TextDecoder().decode(data)).owner?.instanceId;
    };
    const chain = new Set<string>();
    let owner = ownerIn(`pending-runs/${id}`);
    // a claimant met twice is a loop, which the limit does not excuse
    while (
      owner !== undefined && !this.alive.has(owner) && !chain.has(owner)
    ) {
      chain.add(owner);
      if (chain.size > MAX_CLAIM_HOPS) return true;
      owner = ownerIn(`claims/pending-runs/${id}/${owner}`);
    }
    return false;
  }

  /** kept entries and payloads a serve still has to settle */
  unsettled(): string[] {
    return this.kept().filter((key) =>
      !this.isStranded(key.replace(/^pending-runs\//, ""))
    );
  }

  /** recovery carries on a run a takeover finds recorded and not begun */
  recover(): void {
    for (const id of this.published) if (!this.begun.has(id)) this.begin(id);
  }
}

const never = () => new Promise<never>(() => {});
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * drop: stopped before it was recorded, as by an outage; uncommitted and
 * failed: the record's file is written, saying running or failed, and its
 * commit fails
 */
type GateWay = "go" | "drop" | "uncommitted" | "failed";
interface RunGate {
  readonly runId: string;
  readonly go: (how: GateWay) => void;
}

interface Execution {
  readonly runId: string;
  readonly onStarted?: () => void;
  readonly onAccepted?: (outcome: AcceptedRunOutcome) => void;
}

/** one serve process; a killed one never does anything again */
abstract class Serve {
  readonly world: World;
  readonly owner: PendingRunOwner;
  readonly gates: RunGate[] = [];
  readonly #committed: Set<string>;
  /** records in this checkout alone, which a restart's recovery removes */
  readonly #files = new Map<string, "running" | "failed">();
  readonly #runtime: ProcessRuntime;
  #stalled: PromiseWithResolvers<void> | undefined;
  /** another serve leads, so nothing more is published here */
  deposed = false;
  dead = false;

  constructor(world: World, n: number) {
    this.world = world;
    this.owner = { instanceId: `serve-${n}`, pid: n, host: "h" };
    this.#runtime = new ProcessRuntime(this.owner.instanceId);
    // a takeover restores the published head, and nothing else
    this.#committed = new Set(world.published);
    world.alive.add(this.owner.instanceId);
  }

  protected abstract accept(n: number): Promise<void>;
  protected abstract pass(boot: boolean): Promise<unknown>;

  deliver(n: number): Promise<void> {
    return this.#runtime.run(() => this.accept(n));
  }

  replay(boot: boolean): Promise<unknown> {
    return this.#runtime.run(() => this.pass(boot));
  }

  async stop(): Promise<void> {
    this.dead = true;
    this.world.alive.delete(this.owner.instanceId);
    for (const { go } of this.gates.splice(0)) go("drop");
    await settle();
  }

  protected readonly ownerAlive = (owner: { instanceId: string }) =>
    Promise.resolve(this.world.alive.has(owner.instanceId));

  /** loses the lead without noticing, and stops at its next request */
  stall(): void {
    this.deposed = true;
    this.#stalled = Promise.withResolvers();
    this.world.alive.delete(this.owner.instanceId);
  }

  wake(): void {
    if (this.#stalled !== undefined) {
      this.world.alive.add(this.owner.instanceId);
    }
    this.#stalled?.resolve();
    this.#stalled = undefined;
  }

  /** a request to the bucket: none is made once dead, or gets through while down */
  protected async call<T>(
    write: boolean,
    work: () => T | Promise<T>,
  ): Promise<T> {
    if (this.#stalled !== undefined) await this.#stalled.promise;
    await this.world.delay();
    if (this.dead) return await never();
    return write && this.world.writesFail
      ? Promise.reject(new Error("bucket down"))
      : Promise.resolve(work());
  }

  /** the run repository as serve uses it: a record can be a file only */
  protected readonly runs = {
    findById: async (_workflowId: string, id: string) => {
      if (this.dead) return await never();
      if (this.world.readsFail) throw new Error("record unreadable");
      if (this.#committed.has(id)) {
        return { status: this.world.begun.has(id) ? "succeeded" : "running" };
      }
      const status = this.#files.get(id);
      return status === undefined ? null : { status };
    },
    isRunCommitted: (_workflowId: string, id: string) =>
      this.dead ? never() : Promise.resolve(this.#committed.has(id)),
  };

  /** covers what is committed when it is asked, and nothing later */
  protected confirmSaved(): Promise<void> {
    if (this.deposed) return Promise.reject(new Error("no longer leading"));
    const covers = [...this.#committed];
    return this.call(true, async () => {
      // long enough for another run to be committed meanwhile
      for (let i = 0; i < 20; i++) await Promise.resolve();
      if (this.dead) return await never();
      if (this.deposed) throw new Error("no longer leading");
      for (const id of covers) this.world.published.add(id);
    });
  }

  /** as the engine: recorded, then published, and only then does a step work */
  protected async execute(run: Execution): Promise<void> {
    const { runId } = run;
    if (this.dead) return await never();
    if (await this.runs.findById("", runId) !== null) {
      throw new AssignedRunIdError(runId, "it is already recorded");
    }
    const gate = () =>
      new Promise<GateWay>((go) => this.gates.push({ runId, go }));
    const how = await gate();
    if (how === "drop") return;
    if (how !== "go") {
      this.#files.set(runId, how === "failed" ? "failed" : "running");
      if (how === "uncommitted") run.onStarted?.();
      return;
    }
    this.#committed.add(runId);
    run.onStarted?.();
    if (await gate() === "drop") return;
    if (this.dead) return await never();
    if (this.world.writesFail || this.deposed) return;
    this.world.published.add(runId);
    this.world.begin(runId);
    run.onAccepted?.("saved");
  }
}

/** webhooks and schedules, whose runs wait in the queued entries */
abstract class QueueServe extends Serve {
  readonly tracker: Map<string, PendingRunEntry>;
  protected readonly entries: PendingRunEntries;
  protected readonly runTracker: RunTrackerStore;
  protected readonly store: ControlPlaneStore;
  readonly #replayed = new Set<string>();

  constructor(world: World, n: number, before?: QueueServe) {
    super(world, n);
    // a restart on the same machine finds its own queue too
    this.tracker = new Map(before?.tracker);
    const { bucket } = world;
    this.store = {
      put: (key, data) => this.call(true, () => void bucket.set(key, data)),
      get: (key) => this.call(false, () => bucket.get(key) ?? null),
      delete: (key) =>
        this.call(true, () => {
          const id = key.match(/^pending-runs\/(.+)$/)?.[1];
          if (bucket.delete(key) && id !== undefined) world.deleted(id);
        }),
      list: (prefix) =>
        this.call(
          false,
          () => [...bucket.keys()].filter((key) => key.startsWith(prefix)),
        ),
      putIfAbsent: (key, data) =>
        this.call(true, () => !bucket.has(key) && !!bucket.set(key, data)),
    };
    this.runTracker = {
      enqueuePendingRun: (entry: PendingRunEntry) => {
        this.tracker.set(entry.id, entry);
      },
      deletePendingRun: (id: string) => {
        if (!this.dead) this.tracker.delete(id);
      },
      findAllPendingRuns: () => [...this.tracker.values()],
      claimPendingRun: () => true,
    } as unknown as RunTrackerStore;
    this.entries = new PendingRunEntries({
      runTracker: this.runTracker,
      controlPlaneStore: this.store,
    });
  }

  protected abstract sources(): Pick<
    Parameters<typeof replayPendingRuns>[0],
    "webhookService" | "scheduledExecution"
  >;

  protected pass(boot: boolean): Promise<unknown> {
    return replayPendingRuns({
      ...this.sources(),
      runTracker: this.runTracker,
      controlPlaneStore: this.store,
      configuredWebhookWorkflows: new Set(["flow"]),
      configuredWebhookRoutes: new Set([ROUTE]),
      configuredCronWorkflows: new Set(SCHEDULED.map(({ name }) => name)),
      claimAs: this.owner,
      ownerAlive: this.ownerAlive,
      replayedRuns: this.#replayed,
      pendingRuns: this.entries,
      isRecorded: entryRunRecorded(
        async ({ id }) =>
          await this.runs.findById("", id) && { workflowId: SIGNALLED.id },
        this.runs,
      ),
      confirmSaved: () => this.confirmSaved(),
      sweep: !boot,
    });
  }
}

class WebhookServe extends QueueServe {
  readonly #service: WebhookService;

  constructor(world: World, n: number, before?: QueueServe) {
    super(world, n, before);
    this.#service = new WebhookService({
      repoDir: "/nonexistent",
      repoContext: {} as RepositoryContext,
      datastoreConfig: {} as DatastoreConfig,
      syncGate: undefined,
      endpoints: [{
        route: ROUTE,
        workflowIdOrName: "flow",
        secret: SECRET,
        verifier: { scheme: "github" },
      }],
      runTracker: this.runTracker,
      controlPlaneStore: this.store,
      pendingRuns: this.entries,
      pendingRunOwner: this.owner,
      keepsUntilSaved: true,
      maxConcurrentRuns: 2,
      executeWorkflow: (_dir, _ctx, _config, input, _signal, _on, _s, _t, o) =>
        this.execute({ runId: input.runId!, onAccepted: o.onAccepted }),
    });
  }

  protected sources() {
    return { webhookService: this.#service };
  }

  protected async accept(n: number): Promise<void> {
    const body = JSON.stringify({ n });
    const response = await this.#service.handleRequest(
      new Request(`http://localhost${ROUTE}`, {
        method: "POST",
        body,
        headers: { "x-hub-signature-256": await sign(body) },
      }),
    );
    if (this.dead || response!.status !== 200) return;
    this.world.accepted.add(response!.headers.get(RUN_ID_HEADER)!);
  }
}

class ScheduleServe extends QueueServe {
  readonly #service: ScheduledExecutionService;

  constructor(world: World, n: number, before?: QueueServe) {
    super(world, n, before);
    this.#service = new ScheduledExecutionService({
      workflowRepo: {
        findAll: () => Promise.resolve(SCHEDULED),
      } as unknown as WorkflowRepository,
      repoDir: "/nonexistent",
      keepsUntilSaved: true,
      heldPendingIds: this.entries.held,
      maxConcurrentRuns: 2,
      executeWorkflow: (input, _signal, _onEvent, onAccepted) =>
        this.execute({
          runId: input.runId ?? crypto.randomUUID(),
          onAccepted,
        }),
      pendingRunHook: {
        // as serve's: a fire goes ahead when its entry cannot be written
        enqueue: async (queued) => {
          const entry = { ...queued, owner: this.owner };
          this.runTracker.enqueuePendingRun(entry);
          const landed = await this.store.put(
            `pending-runs/${entry.id}`,
            new TextEncoder().encode(JSON.stringify(entry)),
          ).then(() => true, () => false);
          if (landed) world.accepted.add(entry.id);
        },
        delete: (id) => this.entries.forget(id),
      },
    });
    // the timers are the only part of start() a fire needs, and it is made here
    for (const { id, name } of SCHEDULED) {
      this.#service["workflowNames"].set(id, name);
    }
  }

  protected sources() {
    return { scheduledExecution: this.#service };
  }

  protected async accept(n: number): Promise<void> {
    await this.#service["trackedFire"](
      SCHEDULED[n % SCHEDULED.length].id,
      new Date(),
    );
  }
}

class SignalServe extends Serve {
  readonly #ctx: ConnectionContext;
  readonly #waits: SignalWaitStore;
  /** serve's own, as only it keeps two passes of one serve apart */
  readonly #sweeps = new ContinuationSweepService({
    intervalMs: 0,
    sweep: async () => {
      await sweepSignalStarts(this.#ctx, new Date(), {
        startRun: this.#starter(),
        ownerAlive: this.ownerAlive,
      });
      return { examined: 0, launched: 0 };
    },
  });

  constructor(world: World, n: number) {
    super(world, n);
    this.#waits = new Proxy(world.signals, {
      get: (target, name) => {
        const member = Reflect.get(target, name);
        if (typeof member !== "function") return member;
        const write = !/^(find|list|highest|count)/.test(String(name));
        return (...args: unknown[]) =>
          this.call(write, async () => {
            if (name === "findSignalStartRecord" && world.readsFail) {
              return { kind: "unreadable" };
            }
            if (name === "removeSignalStartPayload") {
              const { runId } = args[0] as { runId: string };
              const kept = [...target.signalStartPayloads.keys()];
              if (kept.some((key) => key.includes(runId))) world.deleted(runId);
            }
            if (name === "createSignalStartRecord") {
              const { kind, runId } = args[0] as {
                kind: string;
                runId: string;
              };
              if (kind === "start") {
                world.claims.set(runId, (world.claims.get(runId) ?? 0) + 1);
              }
            }
            return await member.apply(target, args);
          });
      },
    });
    this.#ctx = {
      repoDir: "/nonexistent",
      datastoreConfig: {},
      authConfig: { mode: "none" },
      auditEmitter: {
        emit: ({ action, detail }: { action: string; detail?: string }) => {
          if (
            action === "workflow.signal.start_dropped" &&
            detail?.includes("reason=restart_limit")
          ) world.givenUp.add(detail.match(/ run=(\S+)/)![1]);
        },
      },
      signalStartOwner: this.owner,
      instanceId: this.owner.instanceId,
      confirmReplicated: () => this.confirmSaved(),
      repoContext: {
        signalWaits: {
          supported: true,
          store: this.#waits,
          localRunAbsenceIsAuthoritative: true,
        },
        workflowRepo: { findById: () => Promise.resolve(SIGNALLED) },
        workflowRunRepo: this.runs,
      },
    } as unknown as ConnectionContext;
  }

  #starter() {
    return createSignalRunStarter(
      this.#ctx,
      { principal: undefined, sourceIp: "test" },
      async (_dir, _ctx, _config, input, _signal, onEvent, _s, _t, options) => {
        const runId = input.runId!;
        await this.execute({
          runId,
          onStarted: () =>
            onEvent(
              { kind: "started", runId, workflowName: "signalled", jobs: [] },
            ),
          onAccepted: options?.onAccepted,
        });
      },
    );
  }

  protected pass(): Promise<unknown> {
    return this.#sweeps.runOnce();
  }

  protected async accept(n: number): Promise<void> {
    const deps: WorkflowSignalDeps = {
      now: () => new Date(),
      findWorkflow: () => Promise.resolve(SIGNALLED),
      signalWaits: { supported: true, store: this.#waits },
      runRepo: {
        findById: () => Promise.resolve(null),
        findGlobalByStatus: () => Promise.resolve([]),
        findAllGlobal: () => Promise.resolve([]),
      } as unknown as WorkflowSignalDeps["runRepo"],
      startRun: this.#starter(),
      startOwner: this.owner,
    };
    const landed = new Set(this.world.signals.signalStartPayloads.keys());
    const events = await collect<WorkflowSignalEvent>(
      workflowSignal(createLibSwampContext(), deps, {
        workflow: SIGNALLED.name,
        key: KEY,
        scope: `item-${n}`,
        payload: {},
        submittedBy: "user:alice",
      }),
    );
    const answer = events.at(-1)!;
    if (this.dead || answer.kind !== "started") return;
    // as serve's: a signal's run goes ahead when its payload cannot be kept
    const kept = [...this.world.signals.signalStartPayloads.keys()].some((
      key,
    ) => !landed.has(key) && key.includes(answer.data.runId));
    if (kept) this.world.accepted.add(answer.data.runId);
  }
}

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  return "sha256=" + new Uint8Array(mac).toHex();
}

const arbOp = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ kind: fc.constant("deliver" as const) }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      pick: fc.nat(7),
      how: fc.oneof(
        { weight: 5, arbitrary: fc.constant<GateWay>("go") },
        {
          weight: 3,
          arbitrary: fc.constantFrom<GateWay>("drop", "uncommitted", "failed"),
        },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("takeover" as const),
      sameMachine: fc.boolean(),
      stalls: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wake" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("sweep" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("writes" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reads" as const) }) },
);
/** ticks: how far this one gets before the next begins; undefined, to its end */
const arbOps = fc.array(
  fc.tuple(arbOp, fc.option(fc.nat(25), { nil: undefined, freq: 2 })),
  { minLength: 3, maxLength: 24 },
);

const arbDelays = fc.array(
  fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, fc.nat(60)),
  { minLength: 1, maxLength: 23 },
);

type Ops = typeof arbOps extends fc.Arbitrary<infer T> ? T : never;

/** a stalled serve's late owner write puts the entry back behind more gone claims than the limit */
const CLAIMED_THROUGH_TOO_MANY: [Ops, number[]] = [
  [
    [{ kind: "deliver" }, undefined],
    [{ kind: "deliver" }, undefined],
    [{ kind: "deliver" }, undefined],
    [{ kind: "takeover", sameMachine: false, stalls: false }, 20],
    [{ kind: "takeover", sameMachine: false, stalls: true }, undefined],
    [{ kind: "takeover", sameMachine: false, stalls: false }, undefined],
    [{ kind: "advance", pick: 0, how: "drop" }, undefined],
    [{ kind: "takeover", sameMachine: false, stalls: false }, undefined],
    [{ kind: "takeover", sameMachine: false, stalls: false }, undefined],
  ],
  [0],
];

/** a sweep falls due while the boot pass is starting the lost run again */
const SWEEP_DURING_BOOT_PASS: [Ops, number[]] = [
  [
    [{ kind: "deliver" }, undefined],
    [{ kind: "takeover", sameMachine: false, stalls: false }, 0],
    [{ kind: "sweep" }, undefined],
    [{ kind: "advance", pick: 0, how: "go" }, undefined],
    [{ kind: "advance", pick: 0, how: "go" }, undefined],
    [{ kind: "advance", pick: 0, how: "failed" }, undefined],
    [{ kind: "advance", pick: 0, how: "go" }, undefined],
  ],
  [0],
];

function acceptedOnce<S extends Serve>(
  what: string,
  build: (world: World, n: number, sameMachine?: S) => S,
): void {
  Deno.test({
    name:
      `accepted ${what}: in any order of arrivals, publishes, failed commits, outages, sweeps and takeovers, each accepted one's run begins exactly once, and nothing is deleted before its run is saved`,
    // a killed serve's promises and deadline timers are abandoned, as a kill does
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await fc.assert(
        fc.asyncProperty(arbOps, arbDelays, async (ops, delays) => {
          const world = new World(delays);
          let n = 1;
          let sent = 0;
          let serve = build(world, n);
          const deposed: S[] = [];
          const reach = async (ticks?: number) => {
            if (ticks === undefined) return await settle();
            for (let i = 0; i < ticks; i++) await Promise.resolve();
          };
          const takeOver = async (
            { sameMachine, stalls }: { sameMachine: boolean; stalls: boolean },
            ticks?: number,
          ) => {
            if (stalls) {
              serve.stall();
              deposed.push(serve);
              sameMachine = false;
            } else await serve.stop();
            serve = build(world, ++n, sameMachine ? serve : undefined);
            world.recover();
            serve.replay(true).catch(() => {});
            await reach(ticks);
          };
          for (const [op, ticks] of ops) {
            if (op.kind === "takeover") await takeOver(op, ticks);
            if (op.kind === "wake") { for (const old of deposed) old.wake(); }
            if (op.kind === "writes") world.writesFail = !world.writesFail;
            if (op.kind === "reads") world.readsFail = !world.readsFail;
            if (op.kind === "deliver") serve.deliver(sent++).catch(() => {});
            if (op.kind === "sweep") serve.replay(false).catch(() => {});
            if (op.kind === "advance") {
              const open = [serve, ...deposed].filter((s) => s.gates.length);
              if (open.length > 0) {
                const { gates } = open[op.pick % open.length];
                gates.splice(op.pick % gates.length, 1)[0]
                  .go(op.how);
              }
            }
            await reach(ticks);
          }
          await settle();
          world.writesFail = false;
          world.readsFail = false;
          for (const old of deposed) old.wake();
          await settle();
          for (const old of deposed) await old.stop();
          await takeOver({ sameMachine: false, stalls: false });
          for (let i = 0; i < 200; i++) {
            const gate = serve.gates.shift();
            if (gate !== undefined) gate.go("go");
            else if (world.unsettled().length === 0) break;
            else serve.replay(false).catch(() => {});
            await settle();
          }
          for (const id of world.accepted) {
            if (world.givenUp.has(id)) {
              // a stated limit, and audited
              const claims = world.claims.get(id) ?? 0;
              assertEquals(claims > MAX_CONSECUTIVE_AUTO_CONTINUATIONS, true);
              continue;
            }
            const begins = world.isStranded(id) ? undefined : 1;
            assertEquals(world.begun.get(id), begins, `accepted run ${id}`);
            assertEquals(world.deletedUnsaved.has(id), false, `deleted ${id}`);
          }
          for (const [id, times] of world.begun) {
            assertEquals(times, 1, `run ${id}`);
          }
          assertEquals(world.unsettled(), []);
          await serve.stop();
        }),
        {
          numRuns: 300,
          examples: [SWEEP_DURING_BOOT_PASS, CLAIMED_THROUGH_TOO_MANY],
        },
      );
    },
  });
}

acceptedOnce<WebhookServe>("webhooks", (...at) => new WebhookServe(...at));
acceptedOnce<ScheduleServe>(
  "scheduled fires",
  (...at) => new ScheduleServe(...at),
);
acceptedOnce<SignalServe>("signals", (world, n) => new SignalServe(world, n));
