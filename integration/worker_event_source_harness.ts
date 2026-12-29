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
      await emit({ id: String(message.key), body: message.body });
      await (await fetch(url + "/ack?key=" + message.key, { method: "POST" }))
        .body?.cancel();
    }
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

export async function withSourceRig(
  fn: (rig: SourceRig) => Promise<void>,
  options: {
    worker?: Partial<RunWorkerOptions>;
    info?: (type: string) => Partial<EventSourceTypeInfo>;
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
  });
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

  const build: SourceRig["build"] = (config, given = {}) =>
    buildEventSource({
      name: given.name ?? "orders",
      type,
      config: { url: upstream.url, ...config },
      signal: { workflow: "fulfil-order", key: "order-event", payload: {} },
    }, {
      resolveType: () => Promise.resolve(true),
      trustedCollectives: () => ["acme"],
      openVault: () => Promise.resolve(given.vault),
      placement: () => {
        const worker = given.worker ?? "it-worker";
        return {
          worker,
          channel: () => orchestrator.gateway.sourceChannel(worker),
          runs: orchestrator.sourceRuns,
          bundles: orchestrator.bundles,
        };
      },
    });

  try {
    await fn({
      dir,
      orchestrator,
      upstream,
      type,
      frames,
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
