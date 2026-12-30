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

import { join } from "@std/path";
import {
  createFakeEventUpstream,
  type FakeEventUpstream,
  waitFor,
} from "@swamp-club/swamp-testing";
import {
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type RunSourceParams,
  WorkerCapability,
  WorkerMethod,
} from "../src/domain/remote/protocol.ts";
import { RpcChannel } from "../src/domain/remote/rpc_channel.ts";
import type { SourceEvent } from "../src/domain/event_sources/event_source.ts";
import {
  type EventSourceTypeInfo,
  eventSourceTypeRegistry,
} from "../src/domain/event_sources/event_source_type_registry.ts";
import {
  buildEventSource,
  type BuiltEventSource,
  type EventSourceBuild,
} from "../src/serve/event_sources/event_source_builder.ts";
import { SourcePlacements } from "../src/serve/event_sources/source_placements.ts";
import { DEFAULT_GRACE_WINDOW_MS } from "../src/serve/worker_gateway.ts";
import type { VaultSecretResolver } from "../src/serve/webhook.ts";
import { runWorker, type RunWorkerOptions } from "../src/worker/connect.ts";
import {
  type Orchestrator,
  startOrchestrator,
} from "./remote_execution_harness.ts";

/** written by hand, so no test but the bundling one has to bundle */
export const sourceBundle = (type: string) => `
const forever = () => new Promise(() => setInterval(() => {}, 1000));
const hello = (url) => fetch(url + "/hello?pid=" + Deno.pid, { method: "POST" })
  .then((r) => r.body?.cancel());
const modes = {
  async queue({ url }, { emit, signal }) {
    while (!signal.aborted) {
      const response = await fetch(url + "/receive", { signal });
      const message = await response.json();
      await emit({
        id: String(message.key),
        body: message.body,
        ...(message.attributes ? { attributes: message.attributes } : {}),
      });
      await (await fetch(url + "/ack?key=" + message.key, { method: "POST" }))
        .body?.cancel();
    }
  },
  async known(config, context) {
    await hello(config.url);
    await modes.queue(config, context);
  },
  async crash({ url }) {
    await hello(url);
    Deno.exit(7);
  },
  async deaf({ url }) {
    await hello(url);
    await forever();
  },
  async block({ url }) {
    await hello(url);
    while (true);
  },
  async throws({ password }) {
    throw new Error("cannot log in with " + password + "\\nmore");
  },
  async givesUp({ url }) {
    await hello(url);
    throw Object.assign(new Error("a stream"), { stopSource: true });
  },
  async rejects({ password }) {
    Promise.reject(new Error("late failure with " + password));
    await forever();
  },
  async prints({ url, password }, context) {
    console.log("printed " + password);
    console.error("printed " + password);
    await modes.queue({ url }, context);
  },
  async stray({ url }) {
    await hello(url);
    await Deno.stdout.write(new Uint8Array(64).fill(255));
    await forever();
  },
  async huge(_config, { emit }) {
    await emit({ id: "huge", body: "x".repeat(64 * 1024 * 1024) });
  },
  async waits({ url }, { signal }) {
    await hello(url);
    if (signal.aborted) return;
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  },
  async sized(_config, { emit }) {
    await emit({ id: "small", body: 1 });
    await emit({ id: "large", body: "x".repeat(3000) });
  },
  async nan(_config, { emit }) {
    await emit({ id: "nan", body: { total: NaN } });
  },
  async date(_config, { emit }) {
    await emit({ id: "date", body: { at: new Date(0) } });
  },
  async env(_config, { emit }) {
    await emit({ id: "env", body: Deno.env.toObject() });
  },
};
export const eventSource = {
  type: ${JSON.stringify(type)},
  name: "Orders",
  description: "Emits orders",
  create: (config) => ({
    run: (context) => modes[config.mode ?? "queue"](config, context),
  }),
};
`;

export interface SourceUpstream {
  readonly url: string;
  readonly queue: FakeEventUpstream;
  /** the processes that said hello, in order */
  readonly pids: number[];
  [Symbol.asyncDispose](): Promise<void>;
}

/** the queue a source's process reads, reachable from another process */
export function startUpstream(): SourceUpstream {
  const queue = createFakeEventUpstream();
  const pids: number[] = [];
  const held = new Map<
    number,
    Awaited<ReturnType<FakeEventUpstream["receive"]>>
  >();
  const stop = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (req) => {
      const url = new URL(req.url);
      switch (url.pathname) {
        case "/hello":
          pids.push(Number(url.searchParams.get("pid")));
          return new Response(null);
        case "/receive":
          try {
            const message = await queue.receive(
              AbortSignal.any([req.signal, stop.signal]),
            );
            held.set(message.key, message);
            return Response.json(message);
          } catch {
            return new Response(null, { status: 503 });
          }
        case "/ack":
          queue.acknowledge(held.get(Number(url.searchParams.get("key")))!);
          return new Response(null);
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    queue,
    pids,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await server.shutdown();
    },
  };
}

export interface WorkerHandle {
  readonly name: string;
  readonly done: Promise<unknown>;
  readonly cacheDir: string;
  stop(): Promise<void>;
  drain(): void;
}

export interface SourceRig {
  readonly dir: string;
  readonly orchestrator: Orchestrator;
  readonly upstream: SourceUpstream;
  readonly type: string;
  readonly frames: string[];
  readonly placements: SourcePlacements;
  readonly worker: WorkerHandle;
  startWorker(
    name: string,
    options?: Partial<RunWorkerOptions>,
  ): Promise<WorkerHandle>;
  /** builds a source for the worker as serve would for one placed there */
  build(
    config?: Record<string, unknown>,
    options?: { worker?: string; vault?: VaultSecretResolver; name?: string },
  ): Promise<EventSourceBuild>;
  built(
    config?: Record<string, unknown>,
    options?: { worker?: string; vault?: VaultSecretResolver; name?: string },
  ): Promise<BuiltEventSource>;
}

export function sourcePlacements(
  { gateway, sourceRuns, bundles }: Orchestrator,
  holdMs = DEFAULT_GRACE_WINDOW_MS,
): SourcePlacements {
  return new SourcePlacements({
    gateway,
    runs: sourceRuns,
    bundles,
    holdMs,
    now: Date.now,
  });
}

export async function withSourceRig(
  fn: (rig: SourceRig) => Promise<void>,
  options: {
    worker?: Partial<RunWorkerOptions>;
    info?: (type: string) => Partial<EventSourceTypeInfo>;
    /** how long a source waits for a worker that left */
    holdMs?: number;
  } = {},
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-worker-source-" }),
  );
  const type = `@acme/orders-${crypto.randomUUID().slice(0, 8)}`;
  const frames: string[] = [];
  const workers: WorkerHandle[] = [];
  await using upstream = startUpstream();
  const orchestrator = await startOrchestrator(join(dir, "repo"), {
    onFrame: (data) => frames.push(data),
    onWorkerRemoved: (worker) => placements.workerRemoved(worker),
  });
  const placements = sourcePlacements(orchestrator, options.holdMs);
  eventSourceTypeRegistry.register({
    type,
    name: "Orders",
    description: "Emits orders",
    create: () => {
      throw new Error("created in serve");
    },
    origin: { kind: "pulled", extensionName: type },
    bundleSourceFactory: () => Promise.resolve(sourceBundle(type)),
    ...options.info?.(type),
  });

  const startWorker: SourceRig["startWorker"] = async (name, overrides) => {
    const stop = new AbortController();
    const cacheDir = join(dir, `cache-${name}`);
    let drain = () => {};
    const done = runWorker({
      url: orchestrator.serverUrl,
      token: await orchestrator.mintToken(name),
      labels: { tier: "it" },
      swampVersion: "test",
      cacheDir,
      signal: stop.signal,
      eventSources: true,
      onDrainAvailable: (request) => {
        drain = () => request("signal");
      },
      ...overrides,
    });
    done.catch(() => {});
    const handle: WorkerHandle = {
      name,
      done,
      cacheDir,
      drain: () => drain(),
      async stop() {
        stop.abort();
        await done.catch(() => {});
      },
    };
    workers.push(handle);
    await waitFor(
      () => orchestrator.gateway.worker(name)?.connected === true,
      `worker ${name} enrolled`,
      { timeoutMs: 15_000 },
    );
    return handle;
  };

  const build: SourceRig["build"] = (config, given = {}) => {
    const worker = given.worker ?? "it-worker";
    return buildEventSource({
      name: given.name ?? "orders",
      type,
      config: { url: upstream.url, ...config },
      signal: { workflow: "fulfil-order", key: "order-event", payload: {} },
    }, {
      resolveType: () => Promise.resolve(true),
      trustedCollectives: () => ["acme"],
      openVault: () => Promise.resolve(given.vault),
      placement: {
        worker,
        channel: () => orchestrator.gateway.sourceChannel(worker),
        runs: orchestrator.sourceRuns,
        bundles: orchestrator.bundles,
        unconfirmed: () => {},
        started: () => () => {},
      },
    });
  };

  try {
    await fn({
      dir,
      orchestrator,
      upstream,
      type,
      frames,
      placements,
      worker: await startWorker("it-worker", options.worker),
      startWorker,
      build,
      async built(config, given) {
        const result = await build(config, given);
        if (result.kind !== "built") throw new Error(result.message);
        return result.built;
      },
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()));
    await orchestrator.shutdown();
    eventSourceTypeRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

export interface StartedRun {
  readonly emitted: SourceEvent[];
  readonly ended: Promise<void>;
  abort(): void;
}

/** runs a source, answering its emits with `emit`, which takes each at once by default */
export function startRun(
  { source }: Pick<BuiltEventSource, "source">,
  emit: (event: SourceEvent) => Promise<void> = () => Promise.resolve(),
): StartedRun {
  const stop = new AbortController();
  const emitted: SourceEvent[] = [];
  const ended = source.run({
    signal: stop.signal,
    emit: (event) => {
      emitted.push(event);
      return emit(event);
    },
  });
  ended.catch(() => {});
  return { emitted, ended, abort: () => stop.abort() };
}

export function processRuns(pid: number): boolean {
  try {
    Deno.kill(pid, "SIGCONT");
    return true;
  } catch {
    return false;
  }
}

/** a worker that speaks the protocol by hand, so it can break its rules */
export async function handWorker(
  rig: Pick<SourceRig, "orchestrator">,
  name: string,
  instanceUuid: string = crypto.randomUUID(),
) {
  const socket = new WebSocket(rig.orchestrator.serverUrl);
  const channel = new RpcChannel({ send: (data) => socket.send(data) });
  socket.onmessage = ({ data }) => channel.handleRaw(data);
  const closed = Promise.withResolvers<void>();
  socket.onclose = () => closed.resolve();
  await new Promise((resolve) => socket.onopen = resolve);
  const runs: { params: RunSourceParams; end: () => void }[] = [];
  channel.register(WorkerMethod.runSource, (params) => {
    const ended = Promise.withResolvers<unknown>();
    runs.push({
      params: params as RunSourceParams,
      end: () => ended.resolve({ status: "returned" }),
    });
    return ended.promise;
  });
  await channel.call(RemoteMethod.enroll, {
    token: await rig.orchestrator.mintToken(name),
    instanceUuid,
    machineId: crypto.randomUUID(),
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    swampVersion: "test",
    platform: "linux",
    arch: "x86_64",
    capabilities: [WorkerCapability.eventSource],
  });
  return {
    runs,
    emit: (runId: string) =>
      channel.call(RemoteMethod.emitEvent, {
        runId,
        emitted: { event: { id: "forged", body: {} } },
      }),
    async [Symbol.asyncDispose]() {
      channel.close();
      socket.close();
      await closed.promise;
    },
  };
}
