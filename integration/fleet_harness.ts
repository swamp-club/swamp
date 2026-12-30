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

/**
 * Multi-worker serve harness for the fleet fan-out work (swamp-club#4271).
 *
 * One in-process serve assembly over a temp repo: a real WorkerGateway and
 * DispatchService (the gateway's notify hooks bound to it, as `swamp serve`
 * binds them) and the data plane on a port-0 localhost listener. Workers
 * connect in-process over paired RPC channels and enroll with real
 * enrollment tokens. Each worker answers its dispatches itself (succeed,
 * fail, or hold until the test releases it) and counts them, so a test pins
 * placement by how many dispatches each worker received.
 *
 * Workflow runs go through serve's own entry, `executeWorkflowWithLocks`,
 * and retries through the assembly `resume_launcher.ts` uses, so runs, the
 * per-model step lock and resume take the paths serve takes.
 *
 * Every worker enrolls through the gateway's verify-on-enroll path. A
 * worker added with `unverified: true` fails its probe and stays
 * `unverified`, exactly as a worker that failed the fleet probe does.
 */

import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { setRemoteStepDispatcher } from "../src/domain/remote/remote_dispatch.ts";
import { setWorkerPoolReader } from "../src/domain/remote/worker_pool.ts";
import { createServeWorkerPoolReader } from "../src/serve/worker_pool_reader.ts";
import type { StepPlacement } from "../src/domain/remote/scheduler.ts";
import { RpcChannel } from "../src/domain/remote/rpc_channel.ts";
import {
  type DispatchResult,
  type EnrollResult,
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  WorkerMethod,
} from "../src/domain/remote/protocol.ts";
import {
  WORKER_MODEL_TYPE,
  workerDefinitionName,
  type WorkerStatus,
} from "../src/domain/models/worker/worker_model.ts";
import {
  type WorkflowRun,
  WorkflowRun as WorkflowRunClass,
  type WorkflowRunData,
} from "../src/domain/workflows/workflow_run.ts";
import { createWorkflowRunId } from "../src/domain/workflows/workflow_id.ts";
import type { WorkflowExecutionEvent } from "../src/domain/workflows/execution_events.ts";
import { resolveResumableRun } from "../src/domain/workflows/suspended_run_resolver.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import type { WorkflowRunEvent } from "../src/libswamp/workflows/run.ts";
import type { WorkflowRunView } from "../src/libswamp/workflows/workflow_run_view.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  workflowApprove,
  type WorkflowApproveEvent,
} from "../src/libswamp/workflows/approve.ts";
import {
  workflowReject,
  type WorkflowRejectEvent,
} from "../src/libswamp/workflows/reject.ts";
import { unclaimedRuns } from "../src/domain/workflows/run_claim.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { MergedServeOptions } from "../src/serve/serve_config.ts";
import { createWorkerModelRunDeps } from "../src/libswamp/worker/run_deps.ts";
import {
  ENROLLMENT_TOKEN_MODEL_TYPE,
  tokenSecretKey,
} from "../src/domain/models/worker/enrollment_token_model.ts";
import { WorkflowRunCheckpointer } from "../src/infrastructure/persistence/workflow_run_checkpointer.ts";
import { CapabilityService } from "../src/serve/capability_service.ts";
import { WorkerGateway } from "../src/serve/worker_gateway.ts";
import { DispatchService } from "../src/serve/dispatch_service.ts";
import { DispatchRegistry } from "../src/serve/dispatch_registry.ts";
import { BundleRegistry } from "../src/serve/bundle_registry.ts";
import { DataPlane } from "../src/serve/data_plane.ts";
import { sweepStaleRecords } from "../src/serve/boot_reconciliation.ts";
import {
  createStepLockHook,
  createWorkflowRunDeps,
  executeWorkflowWithLocks,
} from "../src/serve/deps.ts";
import { BASELINE_VAULT, initRepo } from "./remote_secrets_baseline_harness.ts";

/** How a worker answers the dispatches it receives. */
export type DispatchBehavior =
  | { kind: "succeed" }
  /** with `steps`, fails only dispatches of those step names */
  | { kind: "fail"; error: string; steps?: readonly string[] }
  /** Waits until the test calls `release()` on the worker, then succeeds. */
  | { kind: "hold" };

/** One dispatch a worker received, in arrival order. */
export interface ReceivedDispatch {
  dispatchId: string;
  workflowName?: string;
  jobName?: string;
  stepName?: string;
  globalArgs?: Record<string, unknown>;
}

export interface FleetWorkerOptions {
  labels?: Record<string, string>;
  platform?: string;
  arch?: string;
  /** Concurrent dispatch slots advertised at enrollment. Default 1. */
  capacity?: number;
  /** Fail the enrollment probe, so the worker stays `unverified`. */
  unverified?: boolean;
  /** Labels bound to the worker's enrollment token at mint. */
  tokenLabels?: Record<string, string>;
}

/** A worker connected to the fleet's serve, in this process. */
export class FleetWorker {
  readonly name: string;
  #instanceUuid = crypto.randomUUID();
  readonly received: ReceivedDispatch[] = [];
  behavior: DispatchBehavior = { kind: "succeed" };
  #fleet: Fleet;
  #token: string;
  #options: FleetWorkerOptions;
  #channel: RpcChannel | null = null;
  #closeSocket: (() => void) | null = null;
  #held: Array<() => void> = [];
  #enrollResult: EnrollResult | null = null;

  constructor(
    fleet: Fleet,
    name: string,
    token: string,
    options: FleetWorkerOptions,
  ) {
    this.#fleet = fleet;
    this.name = name;
    this.#token = token;
    this.#options = options;
  }

  /** Dispatches this worker has received. */
  get dispatchCount(): number {
    return this.received.length;
  }

  /** Dispatches waiting on `release()`. */
  get heldCount(): number {
    return this.#held.length;
  }

  get enrollResult(): EnrollResult {
    if (!this.#enrollResult) throw new Error(`${this.name} never enrolled`);
    return this.#enrollResult;
  }

  /** The gateway's live status for this worker, or null when not in the pool. */
  status(): WorkerStatus | "busy" | null {
    return this.#fleet.gateway.worker(this.name)?.status ?? null;
  }

  /** Lets the oldest held dispatch finish (all of them with `all`). */
  release(all = false): void {
    const count = all ? this.#held.length : Math.min(1, this.#held.length);
    for (const resume of this.#held.splice(0, count)) resume();
  }

  get instanceUuid(): string {
    return this.#instanceUuid;
  }

  /** A restarted worker process: same machine and token, new instance UUID. */
  async restart(): Promise<void> {
    this.#instanceUuid = crypto.randomUUID();
    await this.connect();
  }

  /**
   * Opens a control socket and enrolls (a reconnect after the first time).
   * With `settle: false`, returns once enrolled, before the probe's verdict.
   */
  async connect(options: { settle?: boolean } = {}): Promise<void> {
    const channel: RpcChannel = new RpcChannel({
      send: (data) => void Promise.resolve().then(() => attached.feed(data)),
    });
    const attached = this.#fleet.gateway.attachTransport({
      send: (data) =>
        void Promise.resolve().then(() => channel.handleRaw(data)),
    }, () => attached.closed());
    channel.register(
      WorkerMethod.dispatch,
      (raw) => this.#answer(raw as Record<string, unknown>),
    );
    this.#channel = channel;
    this.#closeSocket = () => attached.closed();
    this.#enrollResult = await channel.call<EnrollResult>(
      RemoteMethod.enroll,
      {
        token: this.#token,
        instanceUuid: this.#instanceUuid,
        machineId: `machine-${this.name}`,
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        swampVersion: "test",
        platform: this.#options.platform ?? "linux",
        arch: this.#options.arch ?? "x86_64",
        labels: this.#options.labels ?? {},
        resourceLimits: { capacity: this.#options.capacity ?? 1 },
      },
    );
    if (options.settle === false) return;
    // Enrollment ends with the verify probe; wait for its verdict.
    const settledStatus = this.#options.unverified ? "unverified" : "idle";
    await waitFor(
      () => this.status() === settledStatus,
      `${this.name} to settle as ${settledStatus}`,
    );
    await this.#fleet.waitForRecordStatus(this.name, settledStatus);
  }

  /** Announces draining, as a worker does on SIGTERM. */
  async drain(): Promise<void> {
    if (!this.#channel) throw new Error(`${this.name} is not connected`);
    await this.#channel.call(RemoteMethod.drain, {});
    await waitFor(
      () => this.status() === "draining",
      `${this.name} to drain`,
    );
    await this.#fleet.waitForRecordStatus(this.name, "draining");
  }

  /**
   * Drops the control socket. Resolves once the worker's record reads
   * `disconnected`; the worker stays in the pool, not connected, for the
   * gateway's grace window. With `untilRemoved`, also waits out that window.
   */
  async disconnect(options: { untilRemoved?: boolean } = {}): Promise<void> {
    this.#closeSocket?.();
    this.#channel = null;
    this.#closeSocket = null;
    await this.#fleet.waitForRecordStatus(this.name, "disconnected");
    if (options.untilRemoved) {
      await waitFor(
        () => this.#fleet.gateway.worker(this.name) === null,
        `${this.name} to leave the pool`,
      );
    }
  }

  async #answer(frame: Record<string, unknown>): Promise<DispatchResult> {
    const step = frame.step as ReceivedDispatch | undefined;
    this.received.push({
      dispatchId: String(frame.dispatchId),
      workflowName: step?.workflowName,
      jobName: step?.jobName,
      stepName: step?.stepName,
      globalArgs: (frame.execution as ReceivedDispatch | undefined)?.globalArgs,
    });
    const behavior = this.behavior;
    this.#fleet.enterDispatch();
    try {
      if (behavior.kind === "hold") {
        await new Promise<void>((resume) => this.#held.push(resume));
      }
      if (
        behavior.kind === "fail" &&
        (behavior.steps === undefined ||
          behavior.steps.includes(step?.stepName ?? ""))
      ) {
        return {
          status: "error",
          error: behavior.error,
          outputs: [],
          logs: [],
          durationMs: 0,
        };
      }
      return { status: "success", outputs: [], logs: [], durationMs: 0 };
    } finally {
      this.#fleet.leaveDispatch();
    }
  }
}

interface ProbeOutcome {
  ok: boolean;
  failureReason?: string;
}

const PROBE_FAILED: ProbeOutcome = {
  ok: false,
  failureReason: "fleet harness: probe failed",
};

export interface FleetOptions {
  /** Serve-level queue timeout. Default 15s; steps can set their own. */
  queueTimeoutMs?: number;
  /** How long a dropped worker stays in the pool. Default 1s. */
  graceWindowMs?: number;
  /** Serve's reserved-worker-labels. Default none. */
  reservedLabelKeys?: readonly string[];
}

/** Options for {@link Fleet.retryRun}, as `swamp workflow run --resume` takes them. */
export interface RetryOptions {
  fromStep?: string;
  fromJob?: string;
  /** collects the run's events, for checks on what a client is sent */
  events?: WorkflowExecutionEvent[];
}

/**
 * The fleet: serve's dispatch path, its workers, and a run entry. Dispose it
 * with `await using`; disposal disconnects nothing explicitly but waits for
 * the gateway's and dispatch service's background writes, then removes the
 * temp repo.
 */
export class Fleet implements AsyncDisposable {
  readonly repoDir: string;
  readonly repoContext: Awaited<
    ReturnType<typeof requireInitializedRepoUnlocked>
  >["repoContext"];
  readonly gateway: WorkerGateway;
  readonly dispatchService: DispatchService;
  /** The model type every fleet step runs; registered per fleet. */
  readonly modelType: ModelType;
  readonly workers = new Map<string, FleetWorker>();
  /** The most dispatches that were in flight at once, across all workers. */
  maxInFlight = 0;
  #inFlight = 0;
  #repo: Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;
  #server: Deno.HttpServer;
  #unverified = new Set<string>();
  #heldProbes: Map<string, Promise<ProbeOutcome>>;
  #tempDir: string;

  private constructor(
    tempDir: string,
    repo: Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>,
    gateway: WorkerGateway,
    dispatchService: DispatchService,
    server: Deno.HttpServer,
    modelType: ModelType,
    unverified: Set<string>,
    heldProbes: Map<string, Promise<ProbeOutcome>>,
  ) {
    this.#tempDir = tempDir;
    this.#repo = repo;
    this.repoDir = repo.repoDir;
    this.repoContext = repo.repoContext;
    this.gateway = gateway;
    this.dispatchService = dispatchService;
    this.#server = server;
    this.modelType = modelType;
    this.#unverified = unverified;
    this.#heldProbes = heldProbes;
  }

  static async start(options: FleetOptions = {}): Promise<Fleet> {
    const dir = await Deno.makeTempDir({ prefix: "swamp-fleet-" });
    // Whatever was set up before a failure is torn down with the temp dir,
    // so a failed start leaves no listener or open catalog behind.
    let repo:
      | Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>
      | undefined;
    let gateway: WorkerGateway | undefined;
    let server: Deno.HttpServer | undefined;
    try {
      await initRepo(dir);
      repo = await requireInitializedRepoUnlocked({
        repoDir: dir,
        outputMode: "log",
      });
      const { repoContext } = repo;
      const dispatches = new DispatchRegistry();
      const bundles = new BundleRegistry();
      const capabilityService = new CapabilityService({
        repoDir: repo.repoDir,
        repoContext,
        dispatches,
      });
      const dispatchService = new DispatchService({
        repoDir: repo.repoDir,
        repoContext,
        dispatches,
        bundles,
        queueTimeoutMs: options.queueTimeoutMs ?? 15_000,
        captureEnvironment: () => ({}),
      });
      const unverified = new Set<string>();
      const heldProbes = new Map<string, Promise<ProbeOutcome>>();
      gateway = new WorkerGateway({
        repoDir: repo.repoDir,
        repoContext,
        capabilityService,
        graceWindowMs: options.graceWindowMs ?? 1_000,
        verifyOnEnroll: true,
        reservedLabelKeys: options.reservedLabelKeys ?? [],
        verifyWorker: (name) => {
          const held = heldProbes.get(name);
          if (held) {
            heldProbes.delete(name);
            return held;
          }
          return Promise.resolve(
            unverified.has(name) ? PROBE_FAILED : { ok: true },
          );
        },
        onWorkerIdle: (worker) => dispatchService.notifyWorkerIdle(worker),
        onGraceExpired: (worker) => dispatchService.notifyGraceExpired(worker),
        onWorkerEnrolled: (worker) =>
          dispatchService.notifyWorkerEnrolled(worker),
        onWorkerDraining: (worker) =>
          dispatchService.notifyWorkerDraining(worker),
        onWorkerVerifyFailed: (worker) =>
          dispatchService.notifyWorkerVerifyFailed(worker),
        onWorkerRemoved: (worker) =>
          dispatchService.notifyWorkerRemoved(worker),
      });
      dispatchService.bindGateway(gateway);
      const dataPlane = new DataPlane({
        repoDir: repo.repoDir,
        repoContext,
        sessions: gateway.sessions,
        dispatches,
        bundles,
        workerReads: capabilityService,
        onFirstWrite: (dispatch) => dispatchService.recordFirstWrite(dispatch),
      });
      dispatchService.setOnDispatchEnd((id) => dataPlane.releaseDispatch(id));
      await sweepStaleRecords({ repoContext });
      server = Deno.serve(
        { port: 0, hostname: "127.0.0.1", onListen: () => {} },
        async (req) =>
          (await dataPlane.handle(req)) ??
            new Response("Not found", { status: 404 }),
      );

      // A per-fleet type, so repeats never meet a registration an earlier
      // run left behind. Its method never runs here: every step that uses
      // it carries a placement and is dispatched to a fleet worker.
      const modelType = ModelType.create(`test/fleet-${crypto.randomUUID()}`);
      modelRegistry.register({
        type: modelType,
        version: "2026.11.02.1",
        methods: {
          run: {
            description: "Dispatched to a fleet worker",
            arguments: z.object({}),
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        },
      });
      setRemoteStepDispatcher(dispatchService);
      setWorkerPoolReader(createServeWorkerPoolReader({
        gateway,
        query: (predicate, options) =>
          repoContext.dataQueryService.query(predicate, options),
        namespace: repoContext.unifiedDataRepo.namespace,
      }));
      return new Fleet(
        dir,
        repo,
        gateway,
        dispatchService,
        server,
        modelType,
        unverified,
        heldProbes,
      );
    } catch (error) {
      setWorkerPoolReader(null);
      setRemoteStepDispatcher(null);
      gateway?.dispose();
      await server?.shutdown();
      await gateway?.settled();
      repo?.repoContext.catalogStore.close();
      await removeDir(dir);
      throw error;
    }
  }

  /** Holds `name`'s next enrollment probe until the returned function settles it. */
  holdProbe(name: string): (outcome: "pass" | "fail") => void {
    const held = Promise.withResolvers<ProbeOutcome>();
    this.#heldProbes.set(name, held.promise);
    return (outcome) =>
      held.resolve(outcome === "pass" ? { ok: true } : PROBE_FAILED);
  }

  /** Mints a token for `name`, connects the worker, and waits for it to settle. */
  async addWorker(
    name: string,
    options: FleetWorkerOptions = {},
  ): Promise<FleetWorker> {
    if (options.unverified) this.#unverified.add(name);
    const worker = new FleetWorker(
      this,
      name,
      await this.#mintToken(name, options.tokenLabels),
      options,
    );
    this.workers.set(name, worker);
    await worker.connect();
    return worker;
  }

  /** The named worker. */
  worker(name: string): FleetWorker {
    const worker = this.workers.get(name);
    if (!worker) throw new Error(`no fleet worker named ${name}`);
    return worker;
  }

  /** Dispatch counts per worker name, every fleet worker included. */
  dispatchCounts(): Record<string, number> {
    return Object.fromEntries(
      [...this.workers.values()].map((w) => [w.name, w.dispatchCount]),
    );
  }

  /** Saves a definition of the fleet's model type. */
  async saveDefinition(name: string): Promise<Definition> {
    const definition = Definition.create({ name });
    await this.repoContext.definitionRepo.save(this.modelType, definition);
    return definition;
  }

  /**
   * Sends one step straight to serve's dispatch service, as a workflow step
   * with this placement reaches it, and returns the worker that ran it.
   */
  async dispatchStep(
    definition: Definition,
    placement: StepPlacement,
    stepName = "step",
  ): Promise<string> {
    const result = await this.dispatchService.executeRemote({
      placeArguments: (args) => args,
      placement,
      modelDef: modelRegistry.get(this.modelType)!,
      modelType: this.modelType,
      modelId: definition.id,
      methodName: "run",
      definitionName: definition.name,
      definitionTags: {},
      definitionMeta: {
        id: definition.id,
        name: definition.name,
        version: definition.version,
        tags: {},
      },
      globalArgs: {},
      methodArgs: {},
      workflowName: "fleet",
      stepName,
    });
    if (!result.workerName) throw new Error(`${stepName} named no worker`);
    return result.workerName;
  }

  /** Saves a workflow given as its YAML data shape. */
  async saveWorkflow(
    data: Omit<Parameters<typeof Workflow.fromData>[0], "id">,
  ): Promise<Workflow> {
    const workflow = Workflow.fromData({ id: crypto.randomUUID(), ...data });
    await this.repoContext.workflowRepo.save(workflow);
    return workflow;
  }

  /** Runs a saved workflow through serve's run entry; returns it finished or suspended. */
  async runWorkflow(
    name: string,
    options: {
      signal?: AbortSignal;
      lastEvaluated?: boolean;
      /** collects the run's events, for checks on what a client is sent */
      events?: WorkflowRunEvent[];
    } = {},
  ): Promise<WorkflowRunView> {
    let run: WorkflowRunView | undefined;
    let error: unknown;
    await executeWorkflowWithLocks(
      this.repoDir,
      this.repoContext,
      this.#repo.datastoreConfig,
      { workflowIdOrName: name, lastEvaluated: options.lastEvaluated },
      options.signal ?? new AbortController().signal,
      (event: WorkflowRunEvent) => {
        options.events?.push(event);
        if (event.kind === "completed" || event.kind === "suspended") {
          run = event.run;
        }
        if (event.kind === "error") error = event.error;
      },
      this.#repo.syncService,
      undefined,
      { syncGate: undefined },
    );
    if (!run) {
      throw new Error(
        `workflow ${name} did not complete: ${
          error instanceof Error ? error.message : JSON.stringify(error)
        }`,
      );
    }
    return run;
  }

  /**
   * Retries a run as serve's resume launcher does: the pre-flight resolver
   * first, then the execution service. A failed run with no `fromStep` is a
   * plain retry; `fromStep` re-enters at that step.
   */
  async retryRun(
    workflowName: string,
    runId: string,
    options: RetryOptions = {},
  ): Promise<WorkflowRun> {
    await resolveResumableRun(
      this.repoContext.workflowRepo,
      this.repoContext.workflowRunRepo,
      workflowName,
      runId,
      { fromStep: options.fromStep, fromJob: options.fromJob },
    );
    const service = await this.#executionService();
    return await this.#finish(
      runId,
      service.resume(workflowName, runId, {
        inputs: {},
        fromStep: options.fromStep,
        fromJob: options.fromJob,
      }),
      options.events,
    );
  }

  /** what serve's handlers act through, with auth off and the given auto-resume */
  serveContext(autoResume: boolean): ConnectionContext {
    return {
      repoDir: this.repoDir,
      repoContext: this.repoContext,
      datastoreConfig: this.#repo.datastoreConfig,
      datastoreResolver: this.#repo.datastoreResolver,
      authConfig: {
        mode: "none",
        admins: [],
        allowedCollectives: [],
        allowedUsers: [],
        oauthProvider: "",
        groupsField: "",
        restrictedModelTypes: [],
        restrictedCommands: [],
        approveRequiresExplicitGrant: false,
        signalRequiresExplicitGrant: false,
        tagRequiresExplicitGrant: false,
        stepsRequireExplicitGrant: false,
      },
      activeRunRegistry: new ActiveRunRegistry(),
      serveOptions: { autoResume } as MergedServeOptions,
    } as ConnectionContext;
  }

  /** Resumes a suspended run after a decision, as serve's auto-resume does. */
  async resumeRun(
    workflowName: string,
    runId: string,
    options: { events?: WorkflowExecutionEvent[] } = {},
  ): Promise<WorkflowRun> {
    const service = await this.#executionService();
    return await this.#finish(
      runId,
      service.resume(workflowName, runId, { inputs: {}, suspendedOnly: true }),
      options.events,
    );
  }

  /** Approves or rejects a waiting gate through libswamp, as the CLI and serve do. */
  async decideGate(
    workflowName: string,
    runId: string,
    stepName: string,
    approved: boolean,
    reason?: string,
  ): Promise<WorkflowApproveEvent | WorkflowRejectEvent> {
    const ctx = createLibSwampContext();
    const deps = {
      workflowRepo: this.repoContext.workflowRepo,
      runRepo: this.repoContext.workflowRunRepo,
      runClaims: unclaimedRuns,
    };
    const input = {
      workflowIdOrName: workflowName,
      stepName,
      runId,
      decidedBy: "approver",
      reason,
    };
    const events: (WorkflowApproveEvent | WorkflowRejectEvent)[] = [];
    const stream = approved
      ? workflowApprove(ctx, deps, input)
      : workflowReject(ctx, {
        ...deps,
        findEvaluatedWorkflow: () => Promise.resolve(null),
      }, input);
    for await (const event of stream) events.push(event);
    return events.at(-1)!;
  }

  /** As the execution service does: resets the unknown steps, then resumes. */
  async recoverRun(
    workflowName: string,
    runId: string,
    options: { events?: WorkflowExecutionEvent[] } = {},
  ): Promise<WorkflowRun> {
    const service = await this.#executionService();
    return await this.#finish(
      runId,
      service.recover(workflowName, { runId, acknowledgeUnknown: true }),
      options.events,
    );
  }

  async runRecord(
    workflow: Workflow,
    runId: string,
  ): Promise<WorkflowRunData> {
    const run = await this.repoContext.workflowRunRepo.findById(
      workflow.id,
      createWorkflowRunId(runId),
    );
    if (!run) throw new Error(`no run ${runId}`);
    return run.toData();
  }

  /** Saves a run record given as data, as another swamp would have written it. */
  async saveRunRecord(
    workflow: Workflow,
    data: WorkflowRunData,
  ): Promise<void> {
    await this.repoContext.workflowRunRepo.save(
      workflow.id,
      WorkflowRunClass.fromData(data),
    );
  }

  async #executionService() {
    const stepLockHook = createStepLockHook(
      this.repoDir,
      this.repoContext,
      this.#repo.datastoreConfig,
      this.#repo.syncService,
      undefined,
    );
    const deps = await createWorkflowRunDeps(
      this.repoDir,
      this.repoContext,
      this.#repo.datastoreConfig,
      stepLockHook,
      undefined,
      { runCheckpointer: new WorkflowRunCheckpointer(this.repoContext) },
    );
    return deps.createExecutionService(
      this.repoContext.workflowRepo,
      this.repoContext.workflowRunRepo,
      this.repoDir,
      this.repoContext.catalogStore,
    );
  }

  async #finish(
    runId: string,
    stream: AsyncIterable<WorkflowExecutionEvent>,
    events?: WorkflowExecutionEvent[],
  ): Promise<WorkflowRun> {
    let finished: WorkflowRun | undefined;
    for await (const event of stream) {
      events?.push(event);
      if (event.kind === "completed" || event.kind === "suspended") {
        finished = event.run;
      }
    }
    if (!finished) throw new Error(`resume of run ${runId} did not complete`);
    return finished;
  }

  /** Waits until the worker's durable state record reads `status`. */
  async waitForRecordStatus(name: string, status: WorkerStatus): Promise<void> {
    await this.gateway.settled();
    await waitFor(
      async () => (await this.recordStatus(name)) === status,
      `${name}'s record to read ${status}`,
    );
  }

  /** The status in the worker's durable state record, which workers.connected() reads. */
  async recordStatus(name: string): Promise<string | undefined> {
    const records = await this.repoContext.dataQueryService.query(
      `modelType == "${WORKER_MODEL_TYPE.normalized}" && ` +
        `modelName == "${workerDefinitionName(name)}" && name == "state-main"`,
      { loadAttributes: true },
    ) as Array<{ attributes?: { status?: string } }>;
    return records[0]?.attributes?.status;
  }

  /** read from the durable record, not the gateway's pool */
  async tokenBindingCount(name: string): Promise<number> {
    const records = await this.repoContext.dataQueryService.query(
      `modelType == "${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}" && ` +
        `modelName == "${name}" && name == "token-main"`,
      { loadAttributes: true },
    ) as Array<{ attributes?: { bindings?: unknown[] } }>;
    return records[0]?.attributes?.bindings?.length ?? 0;
  }

  /** @internal Called by a worker as a dispatch starts. */
  enterDispatch(): void {
    this.#inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.#inFlight);
  }

  /** @internal Called by a worker as a dispatch ends. */
  leaveDispatch(): void {
    this.#inFlight--;
  }

  async #mintToken(
    name: string,
    labels?: Record<string, string>,
  ): Promise<string> {
    const deps = await createWorkerModelRunDeps(this.repoDir, this.repoContext);
    for await (
      const event of modelMethodRun(createLibSwampContext({}), deps, {
        modelIdOrName: name,
        methodName: "mint",
        inputs: {
          durationMs: 10 * 60 * 1000,
          vaultName: BASELINE_VAULT,
          ...(labels !== undefined ? { labels } : {}),
        },
        lastEvaluated: false,
        typeArg: ENROLLMENT_TOKEN_MODEL_TYPE.normalized,
        definitionName: name,
      })
    ) {
      if (event.kind === "error") {
        const detail = event.error as { message?: unknown };
        throw new Error(String(detail?.message ?? "token mint failed"));
      }
    }
    const vault = await VaultService.fromRepository(this.repoDir);
    const plaintext = await vault.get(BASELINE_VAULT, tokenSecretKey(name));
    return `${name}.${plaintext}`;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    setWorkerPoolReader(null);
    setRemoteStepDispatcher(null);
    try {
      // Stop new dispatches first, then let any held one finish.
      this.gateway.dispose();
      for (const worker of this.workers.values()) worker.release(true);
      await this.#server.shutdown();
      await this.gateway.settled();
      await this.dispatchService.settled();
    } finally {
      this.repoContext.catalogStore.close();
      await removeDir(this.#tempDir);
    }
  }
}

async function removeDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}
