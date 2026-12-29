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
 * client checkouts open the production way through `requireInitializedRepo*`,
 * with a `.swamp.yaml` naming a v3 datastore at a path that does not exist, so
 * any touch of the storage shows
 */

import { join } from "@std/path";
import { waitFor, withMockedFetch } from "@swamp-club/swamp-testing";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  resetServeUpstreamCommandPath,
  setServeUpstreamCommandPath,
} from "../src/cli/serve_upstream.ts";
import { Data } from "../src/domain/data/data.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { resetServeUpstreamBindingsForTesting } from "../src/infrastructure/datastore_v3/serve_upstream_registry.ts";
import {
  initializeV3Datastore,
  resetStaleReadWarningForTesting,
  setV3DatastoreFaultsForTesting,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  requireInitializedRepo,
  requireInitializedRepoReadOnly,
} from "../src/cli/repo_context.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  type GrantSpec,
  type ServeLogEntry,
  type ServeWorkerMessage,
  type ServeWorkerRequest,
  startUpstreamServeHost,
} from "./serve_upstream_server.ts";
import { startProcessHost } from "./process_host.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import type { WorkflowReportBarrier } from "./workflow_report_barrier.ts";

/**
 * A team member's grants: read, write and run every behavior, read and
 * write (so delete) its data.
 */
export const MEMBER: readonly GrantSpec[] = [
  { actions: ["read", "write", "run"], kind: "model", pattern: "*" },
  { actions: ["read", "write"], kind: "data", pattern: "*" },
];

export interface Serve {
  readonly origin: string;
  readonly modelType: ModelType;
  readonly models: Readonly<Record<string, string>>;
  readonly serveRepo: string;
  log(): Promise<readonly ServeLogEntry[]>;
  compact(options?: { claim?: boolean }): Promise<number>;
  setGrants(grants: readonly GrantSpec[]): Promise<void>;
  restrict(types: readonly string[]): Promise<void>;
  /** renewals serve answered for a lease it no longer holds */
  refusedRenewals(): Promise<number>;
  /** lock requests answered held, and the keys serve's own runs locked */
  lockStats(): Promise<{ busy: number; ownLockKeys: readonly string[] }>;
  /** a method run serve makes itself, as a client's --server run is */
  runMethod(
    modelIdOrName: string,
    methodName: string,
  ): Promise<{ errors: readonly string[] }>;
  /** ends the lease held on a behavior's lock, as an admin's forced release does */
  forceRelease(
    modelType: string,
    modelId: string,
  ): Promise<{ principal?: string }>;
  write(
    dataName: string,
    dataId: string,
    count: number,
  ): Promise<{ versions: readonly number[]; errors: readonly string[] }>;
  /**
   * serve's versionLimits retention pass; `backlog` is the commits serve's
   * read model replayed after it, which the next commit's reply would pay
   */
  retain(): Promise<{ removed: number; backlog: number }>;
  runWorkflow(
    workflowName: string,
    initiatedBy: string,
    barrier?: WorkflowReportBarrier,
  ): Promise<{ statuses: readonly string[]; errors: readonly string[] }>;
  stop(): Promise<void>;
}

export interface Client {
  readonly repoDir: string;
  /**
   * Where a filesystem client's `.swamp.yaml` says the datastore's storage
   * is: never created.
   */
  readonly storagePath: string;
}

/**
 * resolving `.swamp.yaml` constructs the provider to name its paths, as every
 * bucket's does; any use past that (lock, storage, control plane, sync service,
 * verifier) is recorded and throws
 */
export interface UnreachableBucket {
  readonly typeName: string;
  readonly touched: () => readonly string[];
  dispose(): void;
}

export function registerUnreachableBucket(): UnreachableBucket {
  const typeName = `@test/unreachable-${crypto.randomUUID()}`;
  const touched: string[] = [];
  const refuse = (member: string) => () => {
    touched.push(member);
    throw new Error(`the storage of ${typeName} was used: ${member}`);
  };
  datastoreTypeRegistry.register({
    type: typeName,
    name: "Unreachable bucket",
    description: "a bucket a serve-mode client must never open",
    isBuiltIn: false,
    createProvider: () =>
      ({
        resolveDatastorePath: (repoDir: string) =>
          join(repoDir, ".unreachable-store"),
        resolveCachePath: (repoDir: string) =>
          join(repoDir, ".unreachable-cache"),
        createLock: refuse("createLock"),
        createVerifier: refuse("createVerifier"),
        createSyncService: refuse("createSyncService"),
        storage: refuse("storage"),
        datastoreControlPlaneStore: refuse("datastoreControlPlaneStore"),
        replicaTarget: refuse("replicaTarget"),
        replicaPaths: refuse("replicaPaths"),
        registerNamespace: refuse("registerNamespace"),
        listNamespaces: refuse("listNamespaces"),
      }) as unknown as DatastoreProvider,
  });
  return {
    typeName,
    touched: () => [...touched],
    dispose: () => datastoreTypeRegistry.invalidateType(typeName),
  };
}

export interface ServeOptions {
  readonly grants?: readonly GrantSpec[];
  readonly models?: readonly string[];
  readonly managedConfig?: boolean;
  /** answers commits.head and commits.subscribe, so a member's feed watch runs */
  readonly commitFeed?: boolean;
  /** the pace of serve's own runs' checkpoints, which commit what a step staged */
  readonly checkpointIntervalMs?: number;
  /** serve's behavior type gains `refresh`, a read method writing `out` */
  readonly refreshMethod?: boolean;
  /** serve opens its datastore as serve at this address, as `swamp serve` does */
  readonly servedAs?: string;
  /** the namespace of serve's checkout; none when absent */
  readonly namespace?: string;
  /** and claims it under that address, as a team's serve may */
  readonly claimed?: boolean;
}

export interface ClientOptions {
  readonly serverAddress?: string;
  readonly bucket?: UnreachableBucket;
  readonly managedConfig?: boolean;
  readonly solo?: boolean;
}

export interface Scratch {
  readonly dir: string;
  readonly configDir: string;
  serve(options?: ServeOptions): Promise<Serve>;
  bucket(): UnreachableBucket;
  client(name: string, options?: ClientOptions): Promise<Client>;
}

async function startServe(options: ServeOptions): Promise<Serve> {
  let ready: Extract<ServeWorkerMessage, { kind: "ready" }> | undefined;
  let failed: string | undefined;
  let stopped = false;
  let logReply: readonly ServeLogEntry[] | undefined;
  let compactedPoint: number | undefined;
  let granted = false;
  let restricted = false;
  let forceReleased: { principal?: string } | undefined;
  let renewals: number | undefined;
  let stats: { busy: number; ownLockKeys: readonly string[] } | undefined;
  let ranMethod: { errors: readonly string[] } | undefined;
  let wroteReply:
    | { versions: readonly number[]; errors: readonly string[] }
    | undefined;
  let ranReply:
    | { statuses: readonly string[]; errors: readonly string[] }
    | undefined;
  let retained: { removed: number; backlog: number } | undefined;
  const onMessage = (message: ServeWorkerMessage) => {
    if (message.kind === "ready") ready = message;
    else if (message.kind === "failed") failed = message.error;
    else if (message.kind === "stopped") stopped = true;
    else if (message.kind === "wrote") wroteReply = message;
    else if (message.kind === "retained") retained = message;
    else if (message.kind === "ran-workflow") ranReply = message;
    else if (message.kind === "compacted") compactedPoint = message.point;
    else if (message.kind === "granted") granted = true;
    else if (message.kind === "restricted") restricted = true;
    else if (message.kind === "force-released") forceReleased = message;
    else if (message.kind === "renewals") renewals = message.refused;
    else if (message.kind === "lock-stats") stats = message;
    else if (message.kind === "ran-method") ranMethod = message;
    else logReply = message.entries;
  };
  // serve's holds, handles, lock gate and env stay out of the clients' commands
  const worker = startProcessHost<ServeWorkerRequest, ServeWorkerMessage>(
    "serve",
    startUpstreamServeHost,
    onMessage,
  );
  try {
    worker.postMessage(
      {
        kind: "start",
        grants: options.grants ?? MEMBER,
        models: options.models ?? [],
        managedConfig: options.managedConfig === true,
        commitFeed: options.commitFeed === true,
        ...(options.checkpointIntervalMs === undefined
          ? {}
          : { checkpointIntervalMs: options.checkpointIntervalMs }),
        ...(options.refreshMethod === true ? { refreshMethod: true } : {}),
        ...(options.namespace === undefined
          ? {}
          : { namespace: options.namespace }),
        ...(options.servedAs === undefined
          ? {}
          : { servedAs: options.servedAs }),
        ...(options.claimed === true ? { claimed: true } : {}),
      } satisfies ServeWorkerRequest,
    );
    await waitFor(
      () => ready !== undefined || failed !== undefined,
      "serve to start",
      { timeoutMs: 60_000 },
    );
  } catch (error) {
    worker.terminate();
    throw error;
  }
  if (ready === undefined) {
    worker.terminate();
    throw new Error(`serve failed to start: ${failed}`);
  }
  // serve registered its behavior type in this isolate; the clients use it too
  const modelType = ModelType.create(ready.modelType);
  const started = ready;
  let terminated = false;
  return {
    origin: started.origin,
    modelType,
    models: started.models,
    serveRepo: started.serveRepo,
    async log() {
      logReply = undefined;
      worker.postMessage({ kind: "log" } satisfies ServeWorkerRequest);
      await waitFor(
        () => logReply !== undefined || failed !== undefined,
        "serve's log",
      );
      if (logReply === undefined) throw new Error(`serve failed: ${failed}`);
      return logReply;
    },
    async compact(options = {}) {
      compactedPoint = undefined;
      worker.postMessage(
        { kind: "compact", claim: options.claim } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => compactedPoint !== undefined || failed !== undefined,
        "serve's compaction",
      );
      if (compactedPoint === undefined) {
        throw new Error(`serve failed: ${failed}`);
      }
      return compactedPoint;
    },
    async setGrants(grants) {
      granted = false;
      worker.postMessage(
        { kind: "grants", grants } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => granted || failed !== undefined,
        "serve's grants",
      );
      if (!granted) throw new Error(`serve failed: ${failed}`);
    },
    async restrict(types) {
      restricted = false;
      worker.postMessage(
        { kind: "restrict", types } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => restricted || failed !== undefined,
        "serve's restricted types",
      );
      if (!restricted) throw new Error(`serve failed: ${failed}`);
    },
    async lockStats() {
      stats = undefined;
      worker.postMessage({ kind: "lock-stats" } satisfies ServeWorkerRequest);
      await waitFor(
        () => stats !== undefined || failed !== undefined,
        "serve's lock stats",
      );
      if (stats === undefined) throw new Error(`serve failed: ${failed}`);
      return stats;
    },
    async runMethod(modelIdOrName, methodName) {
      ranMethod = undefined;
      worker.postMessage(
        {
          kind: "method-run",
          modelIdOrName,
          methodName,
        } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => ranMethod !== undefined || failed !== undefined,
        "serve's method run",
        { timeoutMs: 240_000, intervalMs: 50 },
      );
      if (ranMethod === undefined) throw new Error(`serve failed: ${failed}`);
      return ranMethod;
    },
    async refusedRenewals() {
      renewals = undefined;
      worker.postMessage({ kind: "renewals" } satisfies ServeWorkerRequest);
      await waitFor(
        () => renewals !== undefined || failed !== undefined,
        "serve's renewal count",
      );
      if (renewals === undefined) throw new Error(`serve failed: ${failed}`);
      return renewals;
    },
    async forceRelease(modelType, modelId) {
      forceReleased = undefined;
      worker.postMessage(
        {
          kind: "force-release",
          modelType,
          modelId,
        } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => forceReleased !== undefined || failed !== undefined,
        "serve's forced release",
      );
      if (forceReleased === undefined) {
        throw new Error(`serve failed: ${failed}`);
      }
      return forceReleased;
    },
    async write(dataName, dataId, count) {
      wroteReply = undefined;
      worker.postMessage(
        { kind: "write", dataName, dataId, count } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => wroteReply !== undefined || failed !== undefined,
        "serve's writes",
        { timeoutMs: 120_000 },
      );
      if (wroteReply === undefined) throw new Error(`serve failed: ${failed}`);
      return wroteReply;
    },
    async retain() {
      retained = undefined;
      worker.postMessage({ kind: "retain" } satisfies ServeWorkerRequest);
      await waitFor(
        () => retained !== undefined || failed !== undefined,
        "serve's retention pass",
        { timeoutMs: 120_000 },
      );
      if (retained === undefined) throw new Error(`serve failed: ${failed}`);
      return retained;
    },
    async runWorkflow(workflowName, initiatedBy, barrier) {
      ranReply = undefined;
      worker.postMessage(
        {
          kind: "run-workflow",
          workflowName,
          initiatedBy,
          ...(barrier === undefined ? {} : { barrier }),
        } satisfies ServeWorkerRequest,
      );
      await waitFor(
        () => ranReply !== undefined || failed !== undefined,
        "serve's workflow run",
        { timeoutMs: 120_000 },
      );
      if (ranReply === undefined) throw new Error(`serve failed: ${failed}`);
      return ranReply;
    },
    async stop() {
      if (terminated) return;
      terminated = true;
      try {
        worker.postMessage({ kind: "stop" } satisfies ServeWorkerRequest);
        await waitFor(
          () => stopped || failed !== undefined,
          "serve to stop",
          { timeoutMs: 30_000 },
        );
      } finally {
        worker.terminate();
      }
      if (failed !== undefined) throw new Error(`serve failed: ${failed}`);
    },
  };
}

async function initClient(
  repoDir: string,
  storagePath: string,
  options: ClientOptions,
): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  const lines = [
    ...(options.serverAddress !== undefined
      ? [`serverAddress: ${JSON.stringify(options.serverAddress)}`]
      : []),
    "datastore:",
    ...(options.bucket !== undefined
      ? [`  type: ${JSON.stringify(options.bucket.typeName)}`, "  config: {}"]
      : ["  type: filesystem", `  path: ${JSON.stringify(storagePath)}`]),
    "  format: 3",
    ...(options.managedConfig ? ["  managedConfig: true"] : []),
  ];
  await Deno.writeTextFile(
    markerPath,
    marker.trimEnd() + "\n" + lines.join("\n") + "\n",
  );
}

export async function endCommand(): Promise<void> {
  try {
    await flushDatastoreSync();
  } finally {
    try {
      await closeV3Datastores();
    } finally {
      resetServeUpstreamBindingsForTesting();
      // One process stands for many commands here: each warns afresh.
      resetStaleReadWarningForTesting();
    }
  }
}

export async function withScratch(
  fn: (scratch: Scratch) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-serve-upstream-" }),
  );
  const configDir = join(dir, "config");
  await Deno.mkdir(configDir);
  const serves: Serve[] = [];
  const buckets: UnreachableBucket[] = [];
  let stops: PromiseSettledResult<void>[] = [];
  try {
    await fn({
      dir,
      configDir,
      async serve(options = {}) {
        const serve = await startServe(options);
        serves.push(serve);
        return serve;
      },
      bucket() {
        const bucket = registerUnreachableBucket();
        buckets.push(bucket);
        return bucket;
      },
      async client(name, options = {}) {
        const repoDir = join(dir, name);
        const storagePath = join(dir, `storage-${name}`);
        if (options.solo) await initializeV3Datastore(storagePath, "test");
        await initClient(repoDir, storagePath, options);
        return { repoDir, storagePath };
      },
    });
  } finally {
    await endCommand().catch(() => {});
    resetServeUpstreamCommandPath();
    setV3DatastoreFaultsForTesting(undefined);
    stops = await Promise.allSettled(serves.map((s) => s.stop()));
    for (const bucket of buckets) bucket.dispose();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
  // A serve that failed fails the test once everything is cleaned up.
  for (const stop of stops) {
    if (stop.status === "rejected") throw stop.reason;
  }
}

export async function withClientEnv<T>(
  scratch: Pick<Scratch, "configDir">,
  env: Record<string, string | undefined>,
  commandPath: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  setServeUpstreamCommandPath(commandPath);
  try {
    return await withMockedEnv(
      { ...UNSET_ENV, SWAMP_CONFIG_DIR: scratch.configDir, ...env },
      fn,
    );
  } finally {
    resetServeUpstreamCommandPath();
  }
}

export function serveEnv(
  serve: Pick<Serve, "origin">,
  token: string | undefined,
): Record<string, string | undefined> {
  return {
    SWAMP_SERVE_URL: serve.origin,
    SWAMP_SERVER_URL: serve.origin,
    SWAMP_SERVER_TOKEN: token,
  };
}

// one process stands for many CLI commands, and each command's teardown closes
// every v3 datastore the process holds, so overlapping commands take turns
let commandTurn: Promise<unknown> = Promise.resolve();

function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn = commandTurn.then(run, run);
  commandTurn = turn.catch(() => {});
  return turn;
}

export async function writeCommand<T>(
  scratch: Pick<Scratch, "configDir">,
  client: Pick<Client, "repoDir">,
  env: Record<string, string | undefined>,
  fn: (repos: RepositoryContext) => Promise<T>,
): Promise<T> {
  return await inTurn(() =>
    withClientEnv(scratch, env, ["model", "method"], async () => {
      try {
        const ctx = await requireInitializedRepo({
          repoDir: client.repoDir,
          outputMode: "json",
        });
        return await runInRootUnitOfWork(
          ctx.repoContext,
          { flush: undefined },
          () => fn(ctx.repoContext),
        );
      } finally {
        await endCommand();
      }
    })
  );
}

/**
 * for another client's command landing while one is still open in this thread;
 * the open command's teardown closes both
 */
export async function writeInOpenCommand<T>(
  scratch: Pick<Scratch, "configDir">,
  client: Pick<Client, "repoDir">,
  env: Record<string, string | undefined>,
  fn: (repos: RepositoryContext) => Promise<T>,
): Promise<T> {
  return await withClientEnv(scratch, env, ["model", "method"], async () => {
    const ctx = await requireInitializedRepo({
      repoDir: client.repoDir,
      outputMode: "json",
    });
    return await runInRootUnitOfWork(
      ctx.repoContext,
      { flush: undefined },
      () => fn(ctx.repoContext),
    );
  });
}

export async function readCommand<T>(
  scratch: Pick<Scratch, "configDir">,
  client: Pick<Client, "repoDir">,
  env: Record<string, string | undefined>,
  fn: (repos: RepositoryContext) => Promise<T>,
): Promise<T> {
  return await inTurn(() =>
    withClientEnv(scratch, env, ["data", "get"], async () => {
      try {
        const ctx = await requireInitializedRepoReadOnly({
          repoDir: client.repoDir,
          outputMode: "json",
        });
        return await fn(ctx.repoContext);
      } finally {
        await endCommand();
      }
    })
  );
}

/** A fixed instant, so two runs of one script write the same metadata. */
const CREATED_AT = new Date("2026-10-27T00:00:00.000Z");

export function dataOf(name: string, id?: string): Data {
  return Data.create({
    name,
    ...(id !== undefined ? { id } : {}),
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
    createdAt: CREATED_AT,
  });
}

export function json(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export async function latestOf(
  repos: RepositoryContext,
  type: ModelType,
  modelId: string,
  name: string,
): Promise<{ version: number; content: string } | null> {
  const data = await repos.unifiedDataRepo.findByName(type, modelId, name);
  if (data === null) return null;
  const content = await repos.unifiedDataRepo.getContent(
    type,
    modelId,
    name,
    data.version,
  );
  return {
    version: data.version,
    content: content === null ? "<none>" : new TextDecoder().decode(content),
  };
}

export interface ProxiedRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly authorization: string | null;
}

export interface Proxy {
  readonly origin: string;
  readonly requests: ProxiedRequest[];
  close(): Promise<void>;
}

/**
 * forwards to `target` unless `answer` answers first; with no target,
 * unanswered requests get a 401 as a serve demanding a token does; a function
 * target is asked every request, so the address can move
 */
export function startProxy(
  target: string | undefined | (() => string | undefined),
  answer: (
    request: Request,
    forward: () => Promise<Response>,
  ) => Promise<Response | undefined> = () => Promise.resolve(undefined),
): Proxy {
  const requests: ProxiedRequest[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const url = new URL(request.url);
      requests.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        authorization: request.headers.get("authorization"),
      });
      const body = request.body === null
        ? undefined
        : new Uint8Array(await request.arrayBuffer());
      const forward = async () => {
        const origin = typeof target === "function" ? target() : target;
        if (origin === undefined) {
          return Response.json({ code: "unauthorized", message: "no token" }, {
            status: 401,
          });
        }
        const headers = new Headers(request.headers);
        headers.delete("host");
        const response = await fetch(`${origin}${url.pathname}${url.search}`, {
          method: request.method,
          headers,
          ...(body !== undefined
            ? { body: body as Uint8Array<ArrayBuffer> }
            : {}),
        });
        const nullBody = [101, 204, 205, 304].includes(response.status);
        return new Response(
          nullBody ? null : await response.arrayBuffer(),
          { status: response.status, headers: response.headers },
        );
      };
      return await answer(request, forward) ?? await forward();
    },
  );
  return {
    origin: `http://127.0.0.1:${server.addr.port}`,
    requests,
    close: () => server.shutdown(),
  };
}

/**
 * a stopped serve's port can be bound again by another test before this one
 * is done, so the address is refused at fetch for as long as `fn` runs, with
 * the error Deno's fetch gives a refused connect; other origins go through
 */
export async function refuseServe<T>(
  origin: string,
  fn: () => Promise<T>,
): Promise<{ result: T; refused: number }> {
  const realFetch = globalThis.fetch;
  let refused = 0;
  const { result } = await withMockedFetch((request) => {
    if (new URL(request.url).origin !== origin) return realFetch(request);
    refused++;
    throw refusedConnect(request.url);
  }, fn);
  return { result, refused };
}

export interface ServeRefusal extends Disposable {
  refuse(): void;
  /** every request let through so far has been answered or has failed */
  answered(): Promise<void>;
  admit(): void;
}

/** refuses only at fetch, so a listener keeps its port; node:http and WebSocket still reach it */
export function refuseServeWhile(origin: string): ServeRefusal {
  const before = globalThis.fetch;
  let refusing = false;
  const sent = new Set<Promise<Response>>();
  const refusingFetch: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (refusing && new URL(url).origin === origin) {
      return Promise.reject(refusedConnect(url));
    }
    const response = before(input, init);
    if (new URL(url).origin === origin) {
      sent.add(response);
      const done = () => sent.delete(response);
      response.then(done, done);
    }
    return response;
  };
  globalThis.fetch = refusingFetch;
  return {
    refuse: () => refusing = true,
    answered: async () => {
      await Promise.allSettled(sent);
    },
    admit: () => refusing = false,
    [Symbol.dispose]: () => {
      if (globalThis.fetch !== refusingFetch) {
        throw new Error("refuseServeWhile disposed out of order");
      }
      globalThis.fetch = before;
    },
  };
}

/** the error Deno's fetch gives a refused connect */
function refusedConnect(url: string): TypeError {
  return new TypeError("fetch failed", {
    cause: new Error(
      `error sending request for url (${url}): client error ` +
        `(Connect): tcp connect error: Connection refused`,
    ),
  });
}
