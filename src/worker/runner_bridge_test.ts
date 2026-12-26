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

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  type RpcCallOptions,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import { RemoteMethod } from "../domain/remote/protocol.ts";
import {
  bridgeCapabilityVerbs,
  BRIDGED_VERBS,
  RESUMABLE_CALL_TIMEOUT_MS,
  RUNNER_CALL_TIMEOUT_MS,
} from "./runner_bridge.ts";
import { PING_INTERVAL_MS, PING_TIMEOUT_MS } from "./connect.ts";
import { DISPATCH_HOLD_MS } from "./running_dispatches.ts";

function channelPair(): { a: RpcChannel; b: RpcChannel } {
  const a: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => b.handleRaw(data)),
  });
  const b: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => a.handleRaw(data)),
  });
  return { a, b };
}

Deno.test("bridgeCapabilityVerbs: forwards getData from runner to orchestrator", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.getData,
    (params) => Promise.resolve({ found: true, data: params }),
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  const result = await runnerPair.a.call<{ found: boolean; data: unknown }>(
    RemoteMethod.getData,
    { modelType: "test", modelId: "m1", dataName: "out" },
  );

  assertEquals(result.found, true);
  assertEquals(result.data, {
    modelType: "test",
    modelId: "m1",
    dataName: "out",
    dispatchId: "test-dispatch",
  });
});

Deno.test("bridgeCapabilityVerbs: forwards every capability verb", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();
  const called: string[] = [];

  for (const verb of BRIDGED_VERBS) {
    orchPair.b.register(verb, (params) => {
      called.push(verb);
      return Promise.resolve({ verb, params });
    });
  }

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  for (const verb of BRIDGED_VERBS) {
    await runnerPair.a.call(verb, {});
  }

  assertEquals(called.sort(), [...BRIDGED_VERBS].sort());
});

Deno.test("bridgeCapabilityVerbs: propagates orchestrator errors to runner", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.resolveSecret,
    () => Promise.reject(new Error("secret not found")),
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  await assertRejects(
    () =>
      runnerPair.a.call(RemoteMethod.resolveSecret, {
        vaultName: "default",
        secretKey: "missing",
      }),
    RpcError,
    "secret not found",
  );
});

Deno.test("bridgeCapabilityVerbs: cancel signal aborts bridged call", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.queryData,
    (_params, ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  );

  const controller = new AbortController();
  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: controller.signal,
  });

  const callPromise = runnerPair.a.call(RemoteMethod.queryData, {
    predicate: "true",
  });

  await new Promise((r) => setTimeout(r, 10));
  controller.abort();

  await assertRejects(
    () => callPromise,
    RpcError,
  );
});

Deno.test("bridgeCapabilityVerbs: child-injected dispatchId is overwritten by supervisor value", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.getData,
    (params) => Promise.resolve({ data: params }),
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "supervisor-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  const result = await runnerPair.a.call<{ data: Record<string, unknown> }>(
    RemoteMethod.getData,
    {
      modelType: "test",
      modelId: "m1",
      dataName: "out",
      dispatchId: "malicious-dispatch",
    },
  );

  assertEquals(result.data.dispatchId, "supervisor-dispatch");
});

Deno.test("bridgeCapabilityVerbs: params without dispatchId get supervisor value injected", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.deleteData,
    (params) => Promise.resolve({ data: params }),
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "supervisor-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  const result = await runnerPair.a.call<{ data: Record<string, unknown> }>(
    RemoteMethod.deleteData,
    { modelType: "test", modelId: "m1", dataName: "out" },
  );

  assertEquals(result.data.dispatchId, "supervisor-dispatch");
  assertEquals(result.data.modelType, "test");
});

Deno.test("bridgeCapabilityVerbs: exactly 10 verbs are bridged", () => {
  assertEquals(BRIDGED_VERBS.length, 10);
});

Deno.test("bridgeCapabilityVerbs: bridge timeout rejects when orchestrator never responds", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  orchPair.b.register(
    RemoteMethod.queryData,
    () => new Promise(() => {}),
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: AbortSignal.timeout(300_000),
  });

  // Caller-side timeout (200ms) verifies calls don't hang; bridge's own timeout is too slow for tests.
  const error = await assertRejects(
    () =>
      runnerPair.a.call(RemoteMethod.queryData, { predicate: "true" }, {
        timeoutMs: 200,
      }),
    DOMException,
  );
  assertEquals(error.name, "TimeoutError");
});

Deno.test("bridgeCapabilityVerbs: bridge passes requestId through to orchestrator call", async () => {
  const runnerPair = channelPair();
  const orchPair = channelPair();

  let receivedRequestId: string | undefined;
  orchPair.b.register(
    RemoteMethod.getData,
    (_params, ctx) => {
      receivedRequestId = ctx.requestId;
      return Promise.resolve({ found: true });
    },
  );

  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel: orchPair.a,
    dispatchId: "test-dispatch",
    signal: AbortSignal.timeout(5_000),
  });

  await runnerPair.a.call(RemoteMethod.getData, {
    modelType: "test",
    modelId: "m1",
    dataName: "out",
  });

  assertEquals(typeof receivedRequestId, "string");
  assertEquals(receivedRequestId!.length > 0, true);
});

Deno.test("bridgeCapabilityVerbs: only runModel is bridged without a deadline", async () => {
  const runnerPair = channelPair();
  const unbounded: string[] = [];
  const orchestratorChannel = {
    call: (method: string, _params: unknown, options?: RpcCallOptions) => {
      if (options?.timeoutMs === null) unbounded.push(method);
      return Promise.resolve({});
    },
  } as unknown as RpcChannel;
  bridgeCapabilityVerbs({
    childChannel: runnerPair.b,
    orchestratorChannel,
    dispatchId: "test-dispatch",
    signal: new AbortController().signal,
  });
  for (const verb of BRIDGED_VERBS) await runnerPair.a.call(verb, {});
  assertEquals(unbounded, [RemoteMethod.runModel]);
});

Deno.test("bridgeCapabilityVerbs: a drop repeats a read on the next channel, and never a call that changes serve's state", async () => {
  for (const verb of BRIDGED_VERBS) {
    const runner = channelPair();
    const before = channelPair();
    const after = channelPair();
    const got = Promise.withResolvers<void>();
    let repeats = 0;
    before.b.register(verb, () => {
      got.resolve();
      return new Promise(() => {});
    });
    after.b.register(verb, () => {
      repeats++;
      return Promise.resolve({ ok: true });
    });
    bridgeCapabilityVerbs({
      childChannel: runner.b,
      orchestratorChannel: before.a,
      reattached: () => Promise.resolve(before.a.closed ? after.a : before.a),
      dispatchId: "d-1",
      signal: new AbortController().signal,
    });
    const call = runner.a.call(verb, {});
    call.catch(() => {});
    await got.promise;
    before.a.close("dropped");
    const changes = [
      RemoteMethod.deleteData,
      RemoteMethod.putSecret,
      RemoteMethod.runModel,
    ] as string[];
    if (changes.includes(verb)) {
      await assertRejects(() => call, RpcError, "it was not sent again");
      assertEquals(repeats, 0, verb);
    } else {
      assertEquals(await call, { ok: true });
      assertEquals(repeats, 1, verb);
    }
  }
});

Deno.test("bridgeCapabilityVerbs: a call that can wait out a drop outlasts the pings that find it, and an older serve's keeps the default limit", async () => {
  for (const resumable of [true, false]) {
    const runner = channelPair();
    const limits = new Set<number | null | undefined>();
    const orchestratorChannel = {
      call: (method: string, _params: unknown, options?: RpcCallOptions) => {
        if (method !== RemoteMethod.runModel) limits.add(options?.timeoutMs);
        return Promise.resolve({});
      },
    } as unknown as RpcChannel;
    bridgeCapabilityVerbs({
      childChannel: runner.b,
      orchestratorChannel,
      reattached: resumable
        ? () => Promise.resolve(orchestratorChannel)
        : undefined,
      dispatchId: "d-1",
      signal: new AbortController().signal,
    });
    for (const verb of BRIDGED_VERBS) await runner.a.call(verb, {});
    assertEquals([...limits], [
      resumable ? RESUMABLE_CALL_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS,
    ]);
  }
  assert(RESUMABLE_CALL_TIMEOUT_MS > PING_INTERVAL_MS + PING_TIMEOUT_MS);
  assert(RUNNER_CALL_TIMEOUT_MS > RESUMABLE_CALL_TIMEOUT_MS + DISPATCH_HOLD_MS);
});
