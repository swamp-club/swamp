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

import { assertEquals, assertRejects } from "@std/assert";
import {
  RemoteMethod,
  type RunSourceParams,
  WORKER_DRAINING,
  WorkerMethod,
} from "../../domain/remote/protocol.ts";
import { RpcError, type RpcHandler } from "../../domain/remote/rpc_channel.ts";
import { channelPair } from "../../domain/remote/channel_pair_test_helpers.ts";
import { BundleRegistry } from "../bundle_registry.ts";
import { SourceRuns } from "../source_runs.ts";
import { isStopSourceError } from "../../domain/event_sources/event_source.ts";
import {
  SourceWorkerGoneError,
  WorkerEventSource,
} from "./worker_event_source.ts";

const CONFIG = { config: { password: "zq-secret" }, secrets: ["zq-secret"] };

function fixture(onRun: RpcHandler, callTimeoutMs?: number) {
  const { serve, worker } = channelPair({ callTimeoutMs });
  const runs = new SourceRuns();
  const unconfirmed = { count: 0 };
  const shown = { now: 0, starts: 0 };
  runs.registerHandlers(serve, "w-1");
  worker.register(WorkerMethod.runSource, onRun);
  const source = new WorkerEventSource({
    name: "orders",
    type: "@acme/fake",
    bundleFingerprint: "a".repeat(64),
    config: CONFIG,
    placement: {
      worker: "w-1",
      channel: () => serve,
      runs,
      bundles: new BundleRegistry(),
      unconfirmed: () => unconfirmed.count++,
      started: () => {
        shown.now++;
        shown.starts++;
        return () => shown.now--;
      },
    },
  });
  const stop = new AbortController();
  const run = (emit = () => Promise.resolve()) =>
    source.run({ emit, signal: stop.signal });
  return { serve, worker, runs, stop, run, unconfirmed, shown };
}

Deno.test("WorkerEventSource: names the source and its bundle to the worker, and leaves the config out", async () => {
  let given: unknown;
  const f = fixture((params) => {
    given = params;
    return Promise.resolve({ status: "returned" });
  });
  await f.run();
  const { runId, credential, ...rest } = given as RunSourceParams;
  assertEquals([typeof runId, typeof credential], ["string", "string"]);
  assertEquals(rest, {
    source: "orders",
    type: "@acme/fake",
    bundleFingerprint: "a".repeat(64),
  });
  assertEquals(f.runs.size, 0);
});

Deno.test("WorkerEventSource: an emit that outlasts the channel's call timeout still resolves", async () => {
  const taken = Promise.withResolvers<void>();
  const f = fixture(async (params) => {
    const { runId } = params as RunSourceParams;
    const emit = f.worker.call(RemoteMethod.emitEvent, {
      runId,
      emitted: { event: { id: "e", body: 1 } },
    }, { timeoutMs: null });
    // a call made after it, with the channel's own limit, gives up first
    await assertRejects(() => f.worker.call("held", {}), DOMException);
    taken.resolve();
    await emit;
    return { status: "returned" };
  }, 20);
  f.serve.register("held", () => new Promise(() => {}));
  await f.run(() => taken.promise);
});

Deno.test("WorkerEventSource: what the worker reports, or a lost connection, fails the run", async () => {
  const failing: [RpcHandler, string][] = [
    [
      () => Promise.resolve({ status: "failed", error: "broker gone" }),
      "on worker 'w-1': broker gone",
    ],
    [
      () => Promise.reject(new RpcError({ code: "x", message: "stopping" })),
      "on worker 'w-1': stopping",
    ],
    [() => Promise.resolve({ status: "odd" }), "out of form"],
  ];
  for (const [handler, message] of failing) {
    const f = fixture(handler);
    await assertRejects(() => f.run(), Error, message);
    assertEquals(f.runs.size, 0);
  }
  const f = fixture(() => {
    f.serve.close("control socket closed");
    return new Promise(() => {});
  });
  await assertRejects(() => f.run(), Error, "control socket closed");
  assertEquals(f.runs.size, 0);
});

Deno.test("WorkerEventSource: passes on whether the source asked not to be started again", async () => {
  for (
    const [stop, expected] of [[true, true], [false, false], [undefined, false]]
  ) {
    const f = fixture(() =>
      Promise.resolve({ status: "failed", error: "a stream", stop })
    );
    const error = await assertRejects(
      () => f.run(),
      Error,
      "on worker 'w-1': a stream",
    );
    assertEquals(isStopSourceError(error), expected);
  }
});

Deno.test("WorkerEventSource: tells a worker that is gone from a source that failed, and which runs may still go on", async () => {
  const cases: [RpcHandler, boolean, number][] = [
    [() => Promise.resolve({ status: "failed", error: "x" }), false, 0],
    [() => Promise.reject(new RpcError({ code: "x", message: "m" })), false, 0],
    [
      () =>
        Promise.reject(new RpcError({ code: WORKER_DRAINING, message: "m" })),
      true,
      0,
    ],
  ];
  for (const [handler, gone, unconfirmed] of cases) {
    const f = fixture(handler);
    const error = await assertRejects(() => f.run(), Error);
    assertEquals(
      [error instanceof SourceWorkerGoneError, f.unconfirmed.count],
      [gone, unconfirmed],
    );
  }
  for (const told of [false, true]) {
    const f = fixture(() => {
      if (told) f.stop.abort();
      f.serve.close("control socket closed");
      return new Promise(() => {});
    });
    if (told) await f.run();
    else await assertRejects(() => f.run(), SourceWorkerGoneError);
    assertEquals(f.unconfirmed.count, 1);
    assertEquals(f.shown, { now: 0, starts: 1 });
  }
});

Deno.test("WorkerEventSource: closes the run as signal aborts, and returns only once the worker has answered", async () => {
  const cancelled = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const f = fixture(async (_params, { signal }) => {
    signal.addEventListener("abort", () => cancelled.resolve());
    running.resolve();
    await answer.promise;
    throw new Error("ended late");
  });
  let returned = false;
  const run = f.run().then(() => returned = true);
  await running.promise;
  f.stop.abort();
  assertEquals(f.runs.size, 0);
  await cancelled.promise;
  assertEquals(returned, false);
  assertEquals(f.shown.now, 1, "its process may still run");
  answer.resolve();
  await run;
  assertEquals(f.shown, { now: 0, starts: 1 });
});
