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

import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  assertEventSourceExportConformance,
  waitFor,
} from "@swamp-club/swamp-testing";
import { RefusedEvent } from "../src/domain/event_sources/source_event.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { channelPair } from "../src/domain/remote/channel_pair_test_helpers.ts";
import {
  RemoteMethod,
  type RunSourceParams,
  WorkerMethod,
} from "../src/domain/remote/protocol.ts";
import { StdioTransport } from "../src/domain/remote/stdio_transport.ts";
import { deriveRunnerCommand } from "../src/worker/dispatch_handler.ts";
import { RunningSources } from "../src/worker/running_sources.ts";
import { EVENT_SOURCE_FLAG } from "../src/worker/runner_protocol.ts";
import {
  sourceBundle,
  startRun,
  withSourceRig,
} from "./worker_event_source_harness.ts";

await initializeLogging({});

const SLOW = { timeoutMs: 20_000 };

Deno.test("event source on a worker: the stand-in passes the event source conformance suite", async () => {
  await withSourceRig(async (rig) => {
    await assertEventSourceExportConformance({
      type: rig.type,
      name: "Orders",
      description: "Emits orders",
      create: async () => (await rig.built()).source,
    }, { upstream: rig.upstream.queue, timeoutMs: 20_000 });
    await waitFor(() => rig.orchestrator.sourceRuns.size === 0, "runs closed");
  });
});

Deno.test("event source on a worker: delivers events and acknowledges each one only once serve took it", async () => {
  await withSourceRig(async (rig) => {
    const { queue } = rig.upstream;
    const taken = Promise.withResolvers<void>();
    queue.publish({ total: 3 });
    const run = startRun(await rig.built(), () => taken.promise);
    await waitFor(() => run.emitted.length === 1, "an event", SLOW);
    assertEquals(run.emitted[0].body, { total: 3 });
    assertEquals(queue.acknowledged(), 0);
    taken.resolve();
    await waitFor(() => queue.acknowledged() === 1, "acknowledged", SLOW);
    run.abort();
    await run.ended;
  });
});

Deno.test("event source on a worker: an event JSON would change, or too large to send, reaches serve as refused", async () => {
  await withSourceRig(async (rig) => {
    const problems = await Promise.all(
      ["nan", "date", "huge"].map(async (mode) => {
        const run = startRun(
          await rig.built({ mode }, { name: mode }),
          () => Promise.reject(new Error("refused")),
        );
        await run.ended.catch(() => {});
        assertEquals(run.emitted.length, 1);
        const [event] = run.emitted;
        assertInstanceOf(event, RefusedEvent);
        assertEquals(event.id, mode);
        return event.problem;
      }),
    );
    assertEquals(problems, [
      "the event's body is not plain JSON data",
      "the event's body is not plain JSON data",
      "the event is larger than 64 MiB, the most a worker can send",
    ]);
  });
});

const IDLE_MS = 2_000;

Deno.test("event source on a worker: a running source holds off the idle timeout, which counts again once it ended", async () => {
  await withSourceRig(async (rig) => {
    const taken = Promise.withResolvers<void>();
    rig.upstream.queue.publish();
    const run = startRun(await rig.built(), () => taken.promise);
    await waitFor(() => run.emitted.length === 1, "an event", SLOW);
    // set after the worker's own idle timer would have been, and for longer
    await new Promise((resolve) => setTimeout(resolve, IDLE_MS + 200));
    assertEquals(rig.orchestrator.gateway.worker("it-worker")?.status, "idle");
    taken.resolve();
    run.abort();
    await run.ended;
    assertEquals(await rig.worker.done, { reason: "idle-timeout" });
  }, { worker: { idleTimeoutMs: IDLE_MS } });
});

Deno.test("RunningSources: an emit outlasts the control channel's call timeout, and one that fits no frame with its run id is refused", async () => {
  const cacheDirPath = await Deno.makeTempDir({ prefix: "swamp-sources-" });
  const { serve, worker } = channelPair({
    callTimeoutMs: 20,
    maxFrameBytes: 2_000,
  });
  const taken = Promise.withResolvers<unknown>();
  const emitted: unknown[] = [];
  serve.register(RemoteMethod.emitEvent, (params) => {
    emitted.push(params);
    return taken.promise;
  });
  serve.register("held", () => new Promise(() => {}));
  const type = "@acme/orders";
  const upstream = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      const { pathname } = new URL(req.url);
      if (pathname.endsWith("/files")) {
        return Response.json({ files: [], executables: [], withheld: [] });
      }
      if (pathname.startsWith("/bundle/")) {
        return new Response(sourceBundle(type));
      }
      return Response.json({ config: { mode: "sized" }, secrets: [] });
    },
  );
  const sources = new RunningSources({ cacheDirPath });
  sources.register({
    channel: worker,
    dataPlaneUrl: () => `http://127.0.0.1:${upstream.addr.port}`,
    admitted: Promise.resolve(),
  });
  try {
    const params: RunSourceParams = {
      runId: "run-1",
      source: "orders",
      type,
      bundleFingerprint: "a".repeat(64),
      credential: "cred",
    };
    const ended = serve.call(WorkerMethod.runSource, params, {
      timeoutMs: null,
    });
    await waitFor(() => emitted.length === 1, "an emit", SLOW);
    await assertRejects(() => worker.call("held", {}), DOMException);
    taken.resolve({});
    assertEquals(await ended, { status: "returned" });
    assertEquals(emitted, [
      { runId: "run-1", emitted: { event: { id: "small", body: 1 } } },
      {
        runId: "run-1",
        emitted: {
          refused: {
            id: "large",
            problem:
              "the event is larger than 64 MiB, the most a worker can send",
          },
        },
      },
    ]);
  } finally {
    await sources.drain();
    await upstream.shutdown();
    await Deno.remove(cacheDirPath, { recursive: true });
  }
});

Deno.test("event source on a worker: its process ends when the worker is killed, which closes its stdin", async () => {
  await withSourceRig(async (rig) => {
    const run = startRun(await rig.built({ mode: "waits" }));
    await waitFor(
      () => rig.frames.some((frame) => frame.includes(WorkerMethod.runSource)),
      "started",
      SLOW,
    );
    const params: RunSourceParams = rig.frames
      .map((frame) => JSON.parse(frame))
      .find((frame) => frame.method === WorkerMethod.runSource).params;
    const { cmd, args } = deriveRunnerCommand();
    const child = new Deno.Command(cmd, {
      args: [...args, EVENT_SOURCE_FLAG],
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const { runId: _, ...named } = params;
    const transport = new StdioTransport(child.stdin);
    transport.send(JSON.stringify({
      ...named,
      dataPlaneUrl: rig.orchestrator.serverUrl.replace("ws:", "http:"),
      cacheDirPath: join(rig.dir, "cache-orphan"),
    }));
    await waitFor(() => rig.upstream.pids.includes(child.pid), "runs", SLOW);
    transport.close();
    await child.stdin.close();
    assertEquals((await child.status).success, true);
    run.abort();
    await run.ended;
  });
});
