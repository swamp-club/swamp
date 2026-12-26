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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  overlayEnvironment,
  stripWorkerCredentials,
} from "../domain/remote/environment_snapshot.ts";
import {
  buildRunnerEnvironment,
  runnerSpawnOptions,
} from "./dispatch_handler.ts";
import { RpcChannel, type RpcError } from "../domain/remote/rpc_channel.ts";
import {
  DataPlaneCapability,
  DispatchParamsSchema,
  REMOTE_PROTOCOL_VERSION,
  WorkerMethod,
} from "../domain/remote/protocol.ts";
import {
  buildRunnerBootstrapParams,
  registerDispatchHandler,
  type WorkerDispatchEvent,
} from "./dispatch_handler.ts";
import { RunnerBootstrapParamsSchema } from "./runner_protocol.ts";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { context, trace } from "@opentelemetry/api";
import { withCapturedSpans } from "../infrastructure/tracing/span_test_helpers.ts";
import {
  installExecutionObserver,
  uninstallExecutionObserver,
} from "../infrastructure/tracing/execution_observer.ts";

Deno.test("registerDispatchHandler: headerless dispatches detach from the connection trace", async () => {
  await withCapturedSpans(async (spans) => {
    installExecutionObserver();
    const { worker, orchestrator } = channelPair();
    const connection = trace.getTracer("test").startSpan("connection");
    registerDispatchHandler({
      channel: worker,
      sessionCredential: () => "test",
      dataPlaneUrl: () => "http://localhost:0",
      cacheDirPath: "/unused",
      capacity: 1,
      onDispatch: () => {
        throw new Error("stop before spawning a runner");
      },
    });
    try {
      await context.with(
        trace.setSpan(context.active(), connection),
        async () => {
          for (let i = 0; i < 2; i++) {
            await orchestrator.call(WorkerMethod.dispatch, dispatchParams())
              .catch(() => {});
          }
        },
      );
      const dispatches = spans.filter((s) =>
        s.name === "swamp.worker.dispatch"
      );
      assertEquals(dispatches.length, 2);
      assertEquals(
        new Set(dispatches.map((s) => s.spanContext().traceId)).size,
        2,
      );
      for (const span of dispatches) {
        const replies = spans.filter((reply) =>
          reply.name === "swamp.rpc.submit" &&
          reply.attributes["swamp.rpc.frame"] === "rpc.error" &&
          reply.parentSpanId === span.spanContext().spanId &&
          reply.spanContext().traceId === span.spanContext().traceId
        );
        assertEquals(replies.length, 1);
        assertEquals(span.parentSpanId, undefined);
        assertEquals(
          span.spanContext().traceId === connection.spanContext().traceId,
          false,
        );
      }
    } finally {
      connection.end();
      worker.close();
      orchestrator.close();
      uninstallExecutionObserver();
    }
  });
});

function channelPair(): { worker: RpcChannel; orchestrator: RpcChannel } {
  const worker: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => orchestrator.handleRaw(data)),
  });
  const orchestrator: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
  });
  return { worker, orchestrator };
}

function dispatchParams() {
  return {
    dispatchId: crypto.randomUUID(),
    leaseId: "l-1",
    execution: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      modelType: "test/mock",
      modelId: "m-1",
      methodName: "run",
      globalArgs: {},
      methodArgs: {},
      definitionMeta: {
        id: "def-1",
        name: "test",
        version: 1,
        tags: {},
      },
    },
    bundleFingerprint: "builtin:test/mock",
    reportBundleFingerprints: [],
    environmentSnapshot: {},
  };
}

Deno.test("overlayEnvironment: returns a merged record without mutating the base", () => {
  const base = { PATH: "/usr/bin", EXISTING: "original", HOME: "/root" };
  const snapshot = {
    EXISTING: "shipped",
    ADDED: "new",
    HOME: "/should-not-apply",
  };
  const merged = overlayEnvironment(base, snapshot);

  assertEquals(merged["EXISTING"], "shipped");
  assertEquals(merged["ADDED"], "new");
  assertEquals(merged["HOME"], "/root");
  assertEquals(merged["PATH"], "/usr/bin");
  assertEquals(base["EXISTING"], "original");
  assertEquals("ADDED" in base, false);
});

Deno.test("buildRunnerEnvironment: trace headers overlay on top of snapshot", () => {
  const env = buildRunnerEnvironment(
    { HOME: "/root", PATH: "/usr/bin" },
    { API_KEY: "secret" },
    {
      traceparent: "00-abc123-def456-01",
      "ld-preload": "/tmp/evil.so",
    },
  );
  assertEquals(env["TRACEPARENT"], "00-abc123-def456-01");
  assertEquals(env["API_KEY"], "secret");
  assertEquals("LD_PRELOAD" in env, false);
});

Deno.test("registerDispatchHandler: a dispatch whose runner cannot be spawned still reports it finished (swamp-club#3854)", async () => {
  const { worker, orchestrator } = channelPair();
  const events: WorkerDispatchEvent[] = [];
  registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
    runnerCommand: { cmd: "swamp-runner", args: [] },
    onDispatch: (event) => events.push(event),
  });

  const { result: failed } = await withMockedCommand(
    () => ({ stdout: "", code: 0 }),
    async () => {
      try {
        await orchestrator.call(WorkerMethod.dispatch, dispatchParams(), {
          timeoutMs: 5_000,
        });
        return false;
      } catch {
        return true;
      }
    },
  );
  assertEquals(failed, true);
  assertEquals(events.map((e) => e.kind), [
    "dispatch_started",
    "dispatch_finished",
  ]);
  const finished = events[1];
  assertEquals(
    finished.kind === "dispatch_finished" ? finished.status : undefined,
    "error",
  );
});

Deno.test("registerDispatchHandler: draining rejects with worker_draining", async () => {
  const { worker, orchestrator } = channelPair();
  const handle = registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
  });

  await handle.drain();

  let drainError: RpcError | null = null;
  try {
    await orchestrator.call(
      WorkerMethod.dispatch,
      dispatchParams(),
      { timeoutMs: 1_000 },
    );
  } catch (error) {
    drainError = error as RpcError;
  }
  assertEquals(drainError?.code, "worker_draining");
});

Deno.test("registerDispatchHandler: a dispatch waiting on a failed admission is refused as draining, so it is re-queued", async () => {
  const { worker, orchestrator } = channelPair();
  let reject: (error: Error) => void = () => {};
  const admitted = new Promise<void>((_, r) => reject = r);
  // The worker handles the rejection itself; the handler only awaits it.
  admitted.catch(() => {});
  registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
    admitted,
  });
  const call = orchestrator.call(
    WorkerMethod.dispatch,
    dispatchParams(),
    { timeoutMs: 1_000 },
  );
  reject(new Error("not vouched for"));
  const error = await call.then(() => null, (e: unknown) => e as RpcError);
  // The orchestrator re-queues worker_draining; any other code fails the step.
  assertEquals(error?.code, "worker_draining");
  assertEquals(error?.message.includes("not vouched for"), false);
});

Deno.test("registerDispatchHandler: a dispatch that waited for admission does not run once the connection closed", async () => {
  const { worker, orchestrator } = channelPair();
  let admit: () => void = () => {};
  const admitted = new Promise<void>((resolve) => admit = resolve);
  const started: string[] = [];
  registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
    admitted,
    onDispatch: (event) => started.push(event.kind),
  });
  const call = orchestrator.call(
    WorkerMethod.dispatch,
    dispatchParams(),
    { timeoutMs: 1_000 },
  ).catch(() => {});
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  worker.close("socket dropped");
  admit();
  await call;
  // One macrotask turn drains the handler's continuation.
  // waitFor cannot express this: the assertion is that nothing happens.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assertEquals(started, []);
});

Deno.test("buildRunnerEnvironment: the worker's own nested pass reaches runners; a shipped one does not", () => {
  const fromWorker = buildRunnerEnvironment(
    { SWAMP_NESTED_GATE_PASS: "77.cHJvb2Y.c2ln" },
    {},
    undefined,
  );
  assertEquals(fromWorker["SWAMP_NESTED_GATE_PASS"], "77.cHJvb2Y.c2ln");
  const shipped = buildRunnerEnvironment(
    {},
    { SWAMP_NESTED_GATE_PASS: "1.cHJvb2Y.c2ln" },
    undefined,
  );
  assertEquals("SWAMP_NESTED_GATE_PASS" in shipped, false);
});

Deno.test("dispatch spawn env: worker credentials are stripped after overlay", () => {
  const base: Record<string, string> = {
    SWAMP_WORKER_TOKEN: "tok.secret",
    SWAMP_SERVER_TOKEN: "srv.secret",
    SWAMP_ORCHESTRATOR_URL: "wss://orch:4000",
    SWAMP_SERVE_EXTRA_HEADERS: "Tunnel-Token: abc123",
    SWAMP_WORKER_LABELS: "gpu=true",
    DEPLOY_ENV: "dev",
  };
  const snapshot = { DEPLOY_ENV: "prod", API_KEY: "key123" };
  const spawnEnv = stripWorkerCredentials(overlayEnvironment(base, snapshot));

  assertEquals(spawnEnv["SWAMP_WORKER_TOKEN"], undefined);
  assertEquals(spawnEnv["SWAMP_SERVER_TOKEN"], undefined);
  assertEquals(spawnEnv["SWAMP_ORCHESTRATOR_URL"], undefined);
  assertEquals(spawnEnv["SWAMP_SERVE_EXTRA_HEADERS"], "Tunnel-Token: abc123");
  assertEquals(spawnEnv["SWAMP_WORKER_LABELS"], "gpu=true");
  assertEquals(spawnEnv["DEPLOY_ENV"], "prod");
  assertEquals(spawnEnv["API_KEY"], "key123");
});

Deno.test("buildRunnerBootstrapParams: carries the worker's CA certificates", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  const bootstrap = buildRunnerBootstrapParams(dispatch, undefined, {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => "https://orch.internal:4443/",
    cacheDirPath: "/tmp/test-cache",
    caCerts: [pem],
  });

  assertEquals(bootstrap.caCerts, [pem]);
  assertEquals(RunnerBootstrapParamsSchema.parse(bootstrap).caCerts, [pem]);
});

Deno.test("buildRunnerBootstrapParams: omits caCerts when the worker has none", () => {
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  for (const caCerts of [undefined, []]) {
    const bootstrap = buildRunnerBootstrapParams(dispatch, undefined, {
      sessionCredential: () => "session-cred",
      dataPlaneUrl: () => "http://localhost:0",
      cacheDirPath: "/tmp/test-cache",
      caCerts,
    });
    assertEquals("caCerts" in bootstrap, false);
  }
});

Deno.test("buildRunnerBootstrapParams: carries the supervisor's scratch dir, and omits it when there is none (swamp-club#3854)", () => {
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  const options = {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
  };
  const bootstrap = buildRunnerBootstrapParams(
    dispatch,
    undefined,
    options,
    "/tmp/swamp-dispatch-scratch",
  );
  assertEquals(
    RunnerBootstrapParamsSchema.parse(bootstrap).scratchDirPath,
    "/tmp/swamp-dispatch-scratch",
  );
  assertEquals(
    "scratchDirPath" in
      buildRunnerBootstrapParams(dispatch, undefined, options),
    false,
  );
});

Deno.test("buildRunnerBootstrapParams: prefers the per-dispatch credential", () => {
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  const options = {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
  };

  assertEquals(
    buildRunnerBootstrapParams(dispatch, "dispatch-cred", options)
      .sessionCredential,
    "dispatch-cred",
  );
  assertEquals(
    buildRunnerBootstrapParams(dispatch, undefined, options).sessionCredential,
    "session-cred",
  );
});

Deno.test("registerDispatchHandler: drain() resolves immediately when idle", async () => {
  const { worker } = channelPair();
  const handle = registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
  });

  await handle.drain();
});

Deno.test("buildRunnerEnvironment: drops a TRACEPARENT inherited from the worker when the dispatch has no trace headers", () => {
  const env = buildRunnerEnvironment(
    {
      TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
      tracestate: "vendor=worker",
      DEPLOY_ENV: "dev",
    },
    {},
    undefined,
  );
  assertEquals(env["TRACEPARENT"], undefined);
  assertEquals(env["tracestate"], undefined);
  assertEquals(env["DEPLOY_ENV"], "dev");
});

Deno.test("buildRunnerEnvironment: declares a same-host orchestrator's step locks to the runner", () => {
  const env = buildRunnerEnvironment(
    { SWAMP_LOCK_ANCESTOR_PIDS: "700" },
    {},
    undefined,
    { pid: 500, hostname: "host-a", lockIds: ["nonce-a"] },
    "host-a",
  );
  assertEquals(env["SWAMP_LOCK_ANCESTOR_PIDS"], "500,700");
  assertEquals(env["SWAMP_LOCK_HOLDER_TOKENS"], "500:nonce-a");
});

Deno.test("buildRunnerEnvironment: hands down the locks of a holder on another host without declaring it an ancestor (swamp-club#3096)", () => {
  const env = buildRunnerEnvironment(
    { SWAMP_LOCK_ANCESTOR_PIDS: "700" },
    {},
    undefined,
    { pid: 500, hostname: "host-b", lockIds: ["nonce-a"] },
    "host-a",
  );
  assertEquals(env["SWAMP_LOCK_ANCESTOR_PIDS"], "700");
  assertEquals(env["SWAMP_LOCK_HOLDER_TOKENS"], "500:nonce-a");
});

Deno.test("buildRunnerEnvironment: lock variables shipped in the snapshot never reach the runner", () => {
  // Only the validated lockHolder field may name the orchestrator's locks.
  const env = buildRunnerEnvironment(
    { SWAMP_LOCK_ANCESTOR_PIDS: "700" },
    {
      SWAMP_LOCK_ANCESTOR_PIDS: "500",
      SWAMP_LOCK_HOLDER_PID: "500",
      SWAMP_LOCK_HOLDER_TOKENS: "500:nonce-a",
    },
    undefined,
  );
  assertEquals(env["SWAMP_LOCK_ANCESTOR_PIDS"], "700");
  assertEquals(env["SWAMP_LOCK_HOLDER_PID"], undefined);
  assertEquals(env["SWAMP_LOCK_HOLDER_TOKENS"], undefined);
});

Deno.test("buildRunnerEnvironment: drops trace context shipped in the snapshot", () => {
  const env = buildRunnerEnvironment(
    {},
    {
      TRACEPARENT: "00-33333333333333333333333333333333-4444444444444444-01",
      API_KEY: "key123",
    },
    undefined,
  );
  assertEquals(env["TRACEPARENT"], undefined);
  assertEquals(env["API_KEY"], "key123");
});

Deno.test("buildRunnerEnvironment: the dispatch's trace headers replace inherited trace context", () => {
  const dispatchParent =
    "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const env = buildRunnerEnvironment(
    {
      TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
      TRACESTATE: "vendor=worker",
      SWAMP_WORKER_TOKEN: "tok.secret",
    },
    {},
    { traceparent: dispatchParent },
  );
  assertEquals(env["TRACEPARENT"], dispatchParent);
  assertEquals(env["TRACESTATE"], undefined);
  assertEquals(env["SWAMP_WORKER_TOKEN"], undefined);
});

Deno.test("runnerSpawnOptions: the built environment replaces the worker's instead of merging over it", () => {
  const env = buildRunnerEnvironment(
    {
      SWAMP_WORKER_TOKEN: "tok.secret",
      TRACEPARENT: "00-1-2-01",
      PATH: "/bin",
    },
    {},
    undefined,
  );
  const options = runnerSpawnOptions(["worker", "exec-dispatch"], env);
  // Without clearEnv, Deno merges env over the worker's own environment and
  // the runner inherits the credentials and trace context removed above.
  assertEquals(options.clearEnv, true);
  assertEquals(options.env, { PATH: "/bin" });
  assertEquals(options.args, ["worker", "exec-dispatch"]);
});

Deno.test("registerDispatchHandler: a references-only dispatch that carries a plaintext field is refused before a runner is spawned (typed-secrets 5.2)", async () => {
  const { worker, orchestrator } = channelPair();
  const events: WorkerDispatchEvent[] = [];
  registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/tmp/test-cache",
    capacity: 1,
    runnerCommand: { cmd: "swamp-runner", args: [] },
    onDispatch: (event) => events.push(event),
  });
  let spawned = 0;
  const { result: error } = await withMockedCommand(
    () => {
      spawned++;
      return { stdout: "", code: 0 };
    },
    async () => {
      try {
        await orchestrator.call(WorkerMethod.dispatch, {
          ...dispatchParams(),
          secretValues: ["s3cret"],
        }, { timeoutMs: 5_000 });
        return undefined;
      } catch (error) {
        return error as Error;
      }
    },
  );
  assertStringIncludes(
    error?.message ?? "",
    "forbidden plaintext fields",
  );
  assertEquals(error?.message.includes("s3cret"), false);
  assertEquals(spawned, 0);
  assertEquals(events, []);
});

Deno.test("buildRunnerBootstrapParams: reads the data plane URL when the dispatch starts", () => {
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  let url = "https://h/";
  const options = {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => url,
    cacheDirPath: "/tmp/test-cache",
  };
  assertEquals(
    buildRunnerBootstrapParams(dispatch, undefined, options).dataPlaneUrl,
    "https://h/",
  );
  url = "https://h/w/x/";
  assertEquals(
    buildRunnerBootstrapParams(dispatch, undefined, options).dataPlaneUrl,
    "https://h/w/x/",
  );
});

Deno.test("buildRunnerBootstrapParams: carries the data plane capabilities serve offered, none when it offered none", () => {
  const dispatch = DispatchParamsSchema.parse(dispatchParams());
  const offered = buildRunnerBootstrapParams(dispatch, undefined, {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => "https://orch.internal:4443/",
    dataPlaneCapabilities: () => [DataPlaneCapability.contentRef],
    cacheDirPath: "/tmp/test-cache",
  });
  assertEquals(
    RunnerBootstrapParamsSchema.parse(offered).dataPlaneCapabilities,
    [DataPlaneCapability.contentRef],
  );
  const none = buildRunnerBootstrapParams(dispatch, undefined, {
    sessionCredential: () => "session-cred",
    dataPlaneUrl: () => "https://orch.internal:4443/",
    cacheDirPath: "/tmp/test-cache",
  });
  assertEquals("dataPlaneCapabilities" in none, false);
});

Deno.test("registerDispatchHandler: a drain keeps the connection until serve has settled each result", async () => {
  const { worker, orchestrator } = channelPair();
  const handle = registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/unused",
    capacity: 1,
    connection: { channel: worker, resumable: true },
    onDispatch: () => {
      throw new Error("stop before spawning a runner");
    },
  });
  const params = dispatchParams();
  await orchestrator.call(WorkerMethod.dispatch, params).catch(() => {});
  let drained = false;
  const drain = handle.drain().then(() => drained = true);
  // each round trip outlasts whatever a premature drain would need
  for (let i = 0; i < 5; i++) {
    await orchestrator.call(WorkerMethod.settleDispatch, {
      dispatchId: "another",
    });
  }
  assertEquals(drained, false);
  await orchestrator.call(WorkerMethod.settleDispatch, {
    dispatchId: params.dispatchId,
  });
  await drain;
});

Deno.test("registerDispatchHandler: a probe, which serve never settles, does not hold up a drain", async () => {
  const { worker, orchestrator } = channelPair();
  const handle = registerDispatchHandler({
    channel: worker,
    sessionCredential: () => "test-cred",
    dataPlaneUrl: () => "http://localhost:0",
    cacheDirPath: "/unused",
    capacity: 1,
    connection: { channel: worker, resumable: true },
    onDispatch: () => {
      throw new Error("stop before spawning a runner");
    },
  });
  await orchestrator.call(WorkerMethod.dispatch, {
    ...dispatchParams(),
    probeMarker: "probe",
  }).catch(() => {});
  await handle.drain();
});
