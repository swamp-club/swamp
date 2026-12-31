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

import { z } from "zod";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  installExecutionObserver,
  uninstallExecutionObserver,
} from "../infrastructure/tracing/execution_observer.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
  withObservedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import { currentDiagnosticArea } from "../domain/diagnostics/diagnostic_phase.ts";
import {
  type ExecutionObservation,
  setExecutionObserver,
} from "../domain/remote/observability.ts";
import { UserError } from "../domain/errors.ts";
import { UNREADABLE_CONTENT_CODE } from "../domain/datastore/unreadable_content.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  fleetMemberSuffix,
  MAX_CONCURRENT_ADMISSIONS,
  MAX_ENROLLMENT_PRECHECKS,
  splitEnrollmentToken,
  WorkerGateway,
  type WorkerGatewayOptions,
  WorkerNotDispatchableError,
  type WorkerSnapshot,
} from "./worker_gateway.ts";
import {
  ChannelClosedError,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import type { EnrollmentToken } from "../domain/models/worker/enrollment_token_model.ts";
import {
  WORKER_MODEL_TYPE,
  workerDefinitionName,
  workerModel,
} from "../domain/models/worker/worker_model.ts";
import { createInMemoryWorkerContext } from "../domain/models/worker/worker_test_helpers.ts";
import {
  DataPlaneCapability,
  DISPATCH_UNKNOWN,
  type DispatchParams,
  ENROLL_BUSY,
  type EnrollResult,
  GATE_PASS_UNAVAILABLE,
  PERMANENT_ENROLLMENT_ERROR_CODES,
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type RpcStreamEvent,
  WorkerCapability,
  WorkerMethod,
} from "../domain/remote/protocol.ts";
import { SERVE_NOT_LEADER_CODE } from "../domain/datastore_v3/serve_leader.ts";

interface RecordedTransition {
  typeArg: string;
  definitionName: string;
  methodName: string;
  inputs: Record<string, unknown>;
  expectedDefinitionId?: string;
}

interface Harness {
  gateway: WorkerGateway;
  transitions: RecordedTransition[];
  idle: WorkerSnapshot[];
  disconnected: WorkerSnapshot[];
  graceExpired: WorkerSnapshot[];
  removed: WorkerSnapshot[];
  failOn: Set<string>;
}

function createHarness(
  overrides?: Partial<WorkerGatewayOptions>,
): Harness {
  const transitions: RecordedTransition[] = [];
  const idle: WorkerSnapshot[] = [];
  const disconnected: WorkerSnapshot[] = [];
  const graceExpired: WorkerSnapshot[] = [];
  const removed: WorkerSnapshot[] = [];
  const failOn = new Set<string>();
  // descriptors, not a spread, so an override can be a getter a reload flips
  const gateway = new WorkerGateway(Object.defineProperties(
    {
      repoDir: "/tmp/unused",
      repoContext: {} as RepositoryContext,
      capabilityService: {
        registerHandlers: (channel: RpcChannel) => {
          channel.register(
            RemoteMethod.getData,
            () => Promise.resolve({ found: false }),
          );
        },
      },
      graceWindowMs: 30,
      onWorkerIdle: (w) => idle.push(w),
      onWorkerDisconnected: (w) => disconnected.push(w),
      onGraceExpired: (w) => graceExpired.push(w),
      onWorkerRemoved: (w) => removed.push(w),
      runModelMethod: (input) => {
        if (failOn.has(input.methodName)) {
          return Promise.reject(
            new Error(`stubbed failure: ${input.methodName}`),
          );
        }
        transitions.push(input);
        return Promise.resolve();
      },
      readTokenExpiresAt: () => Promise.resolve(null),
      readTokenRecord: (name) => Promise.resolve(mintRecord(name, BASE_MINT)),
      findTokenDefinitionId: (name: string) => Promise.resolve(`def-${name}`),
    } as WorkerGatewayOptions,
    Object.getOwnPropertyDescriptors(overrides ?? {}),
  ));
  return {
    gateway,
    transitions,
    idle,
    disconnected,
    graceExpired,
    removed,
    failOn,
  };
}

const BASE_MINT = "2026-01-01T00:00:00.000Z";

function mintRecord(name: string, createdAt: string): EnrollmentToken {
  return {
    name,
    state: "enrolled",
    createdAt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "local",
    secretKey: `worker-token-${name}`,
    maxEnrollments: 1,
    bindings: [],
  };
}

function connectWorkerSocket(
  gateway: WorkerGateway,
  forwardedPrefix?: string,
): {
  workerChannel: RpcChannel;
  dropSocket: () => void;
} {
  const workerChannel: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => attached.feed(data)),
  });
  const attached = gateway.attachTransport(
    {
      send: (data) =>
        void Promise.resolve().then(() => workerChannel.handleRaw(data)),
    },
    () => attached.closed(),
    forwardedPrefix,
  );
  return { workerChannel, dropSocket: () => attached.closed() };
}

const enrollParams = {
  token: "ci-runner-3.s3cret",
  instanceUuid: "uuid-1",
  machineId: "machine-1",
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  swampVersion: "1.0.0",
  platform: "linux",
  arch: "x86_64",
  labels: { region: "us-east" },
};

function enroll(
  channel: RpcChannel,
  params: Record<string, unknown> = enrollParams,
): Promise<EnrollResult> {
  return channel.call<EnrollResult>(RemoteMethod.enroll, params);
}

Deno.test("splitEnrollmentToken: splits on the first dot only", () => {
  assertEquals(splitEnrollmentToken("ci.abc.def"), {
    name: "ci",
    secret: "abc.def",
  });
  assertEquals(splitEnrollmentToken("noseparator"), null);
  assertEquals(splitEnrollmentToken(".secret"), null);
  assertEquals(splitEnrollmentToken("name."), null);
});

Deno.test("WorkerGateway: enrollment redeems the token, records the worker, issues a credential", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);

  assertEquals(result.workerId, "ci-runner-3");
  assertEquals(result.protocolVersion, REMOTE_PROTOCOL_VERSION);
  assertEquals(typeof result.sessionCredential, "string");
  assertEquals(
    h.gateway.sessions.verify(result.sessionCredential)?.workerId,
    "ci-runner-3",
  );

  assertEquals(h.transitions.map((t) => t.methodName), ["redeem", "enroll"]);
  assertEquals(h.transitions[0].typeArg, "swamp/enrollment-token");
  assertEquals(h.transitions[0].inputs.presentedToken, "s3cret");
  assertEquals(h.transitions[0].inputs.machineId, "machine-1");
  assertEquals(h.transitions[1].typeArg, "swamp/worker");

  const workers = h.gateway.workers();
  assertEquals(workers.length, 1);
  assertEquals(workers[0].status, "idle");
  assertEquals(workers[0].connected, true);
  assertEquals(h.idle.length, 1);
});

Deno.test("WorkerGateway: enrollment runs in a gateway-tail span (swamp-club#3755)", async () => {
  await withCapturedSpans(async (spans) => {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    await enroll(workerChannel);

    const byOperation = new Map(
      spans.filter((s) => s.name === "swamp.serve.transition").map((s) => [
        s.attributes["swamp.transition.operation"],
        s,
      ]),
    );
    const turn = byOperation.get("enroll");
    const write = byOperation.get("worker_enroll");
    assertEquals(turn?.attributes["swamp.transition.tail"], "gateway");
    assertEquals(write?.attributes["swamp.transition.tail"], "gateway");
    assertEquals(isChildOf(write!, turn!), false);
  });
});

Deno.test("WorkerGateway: protocol mismatch is rejected before any transition", async () => {
  for (const protocolVersion of [4, 8, 99]) {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const error = await assertRejects(
      () => enroll(workerChannel, { ...enrollParams, protocolVersion }),
      RpcError,
    );
    assertEquals(error.code, "protocol_mismatch");
    assertEquals(h.transitions.length, 0);
    assertEquals(h.gateway.workers().length, 0);
  }
});

Deno.test("WorkerGateway: refuses protocol 5 with an upgrade instruction before enrollment", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await assertRejects(
    () => enroll(workerChannel, { ...enrollParams, protocolVersion: 5 }),
    Error,
    "Upgrade the worker",
  );
  assertEquals(h.transitions, []);
});

Deno.test("WorkerGateway: enrolls protocols 6 and 7 and keeps each worker's version", async () => {
  for (const protocolVersion of [6, 7]) {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const logs = await capturingGatewayLogs(async () => {
      const result = await enroll(workerChannel, {
        ...enrollParams,
        protocolVersion,
      });
      assertEquals(result.protocolVersion, protocolVersion);
    });
    assertEquals(
      h.gateway.worker("ci-runner-3")?.protocolVersion,
      protocolVersion,
    );
    const enrolled = h.transitions.find((t) => t.methodName === "enroll");
    assertEquals(enrolled?.inputs.protocolVersion, protocolVersion);
    const warnings = logs.filter((l) =>
      l.level === "warning" && l.message.includes("deprecated protocol")
    );
    assertEquals(warnings, []);
  }
});

Deno.test("WorkerGateway: a dispatch built for another protocol version than the worker's is refused before anything is sent", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, { ...enrollParams, protocolVersion: 6 });
  let received = 0;
  workerChannel.register(WorkerMethod.dispatch, () => {
    received++;
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const error = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams()),
    WorkerNotDispatchableError,
  );
  assertEquals(error.reason, "version_changed");
  assertEquals(received, 0);
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, []);
  assertEquals(
    h.transitions.filter((t) => t.methodName === "set_status").length,
    0,
  );
});

async function capturingGatewayLogs(
  fn: () => Promise<void>,
): Promise<Array<{ level: string; message: string }>> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "worker-gateway"],
        lowestLevel: "debug",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
    await initializeLogging({});
  }
  return records.map((record) => ({
    level: record.level,
    message: record.message.map(String).join(""),
  }));
}

Deno.test("WorkerGateway: oversized enrollment labels are refused before the token is redeemed", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const labels: Record<string, unknown> = {};
  for (let i = 0; i < 100_000; i++) labels[`k${i}`] = 0;
  const error = await assertRejects(
    () => enroll(workerChannel, { ...enrollParams, labels }),
    RpcError,
  );
  assertStringIncludes(error.message, "Too many entries");
  assertEquals(h.transitions.length, 0);
  assertEquals(h.gateway.workers().length, 0);
});

Deno.test("WorkerGateway: malformed token is rejected", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () => enroll(workerChannel, { ...enrollParams, token: "nodot" }),
    RpcError,
  );
  assertEquals(error.code, "invalid_token");
});

Deno.test("WorkerGateway: invalid enrollment cannot suppress server tracing with an unsampled carrier", async () => {
  await withCapturedSpans(async (spans) => {
    installExecutionObserver();
    const h = createHarness();
    const reply = Promise.withResolvers<string>();
    const attached = h.gateway.attachTransport({
      send: (raw) => reply.resolve(raw),
    });
    const traceId = "11111111111111111111111111111111";
    try {
      attached.feed(JSON.stringify({
        type: "rpc.request",
        id: "untrusted",
        method: RemoteMethod.enroll,
        params: { ...enrollParams, token: "nodot" },
        trace: { traceparent: `00-${traceId}-2222222222222222-00` },
      }));
      assertEquals(JSON.parse(await reply.promise).error.code, "invalid_token");
      const span = findSpan(spans, "swamp.enrollment.request");
      assertEquals(span.parentSpanId, undefined);
      assertEquals(span.spanContext().traceId === traceId, false);
      assertEquals(span.spanContext().traceFlags, 1);
      assertEquals(
        spans.some((s) => s.name === "swamp.enrollment.accepted"),
        false,
      );
    } finally {
      attached.closed();
      h.gateway.dispose();
      uninstallExecutionObserver();
    }
  });
});

Deno.test("WorkerGateway: failed redemption leaves no pool state behind", async () => {
  const h = createHarness();
  h.failOn.add("redeem");
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(() => enroll(workerChannel), RpcError);
  assertEquals(error.code, "redeem_failed");
  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.idle.length, 0);
});

Deno.test("WorkerGateway: redeem runs pinned to the token's definition", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(h.transitions[0].methodName, "redeem");
  assertEquals(h.transitions[0].expectedDefinitionId, "def-ci-runner-3");
});

Deno.test("WorkerGateway: a token whose record arrived before its definition is refused as retryable, without redeeming", async () => {
  const h = createHarness({
    findTokenDefinitionId: () => Promise.resolve(null),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(() => enroll(workerChannel), RpcError);
  assertEquals(error.code, "token_not_synced");
  assertEquals(PERMANENT_ENROLLMENT_ERROR_CODES.has(error.code), false);
  assertEquals(h.transitions.length, 0);
  assertEquals(h.gateway.workers().length, 0);
});

Deno.test("WorkerGateway: a token with neither a definition nor a record is not found, without redeeming", async () => {
  const h = createHarness({
    findTokenDefinitionId: () => Promise.resolve(null),
    readTokenRecord: () => Promise.resolve(null),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(() => enroll(workerChannel), RpcError);
  assertEquals(error.code, "token_not_found");
  assertEquals(h.transitions.length, 0);
});

Deno.test("WorkerGateway: enrollment hands the worker this serve's gate pass", async () => {
  const h = createHarness({ gatePass: () => "cHJvb2Y.c2ln" });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel, {
    ...enrollParams,
    needsGatePass: true,
  });
  assertEquals(result.gatePass, "cHJvb2Y.c2ln");
});

Deno.test("WorkerGateway: enrollment passes on the prefix a trusted proxy declared", async () => {
  for (const forwardedPrefix of ["/w/x", "/"]) {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway, forwardedPrefix);
    const result = await enroll(workerChannel);
    assertEquals(result.forwardedPrefix, forwardedPrefix);
  }
});

Deno.test("WorkerGateway: a socket attached without a declared prefix sends no forwardedPrefix", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals("forwardedPrefix" in result, false);
});

Deno.test("WorkerGateway: a worker that does not ask for the pass is not sent it", async () => {
  const h = createHarness({ gatePass: () => "cHJvb2Y.c2ln" });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals("gatePass" in result, false);
});

Deno.test("WorkerGateway: a serve without a pass omits it, and enrolls workers that do not need one", async () => {
  for (const gatePass of [undefined, () => undefined]) {
    const h = createHarness({ gatePass });
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const result = await enroll(workerChannel);
    assertEquals("gatePass" in result, false);
    assertEquals(h.gateway.workers().length, 1);
  }
});

Deno.test("WorkerGateway: a worker that needs a pass is refused before the token is redeemed", async () => {
  const h = createHarness({ gatePass: () => undefined });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () => enroll(workerChannel, { ...enrollParams, needsGatePass: true }),
    RpcError,
  );
  assertEquals(error.code, GATE_PASS_UNAVAILABLE);
  assertEquals(h.transitions, []);
  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.idle.length, 0);
});

Deno.test("WorkerGateway: a follower in team mode refuses a worker before the token is redeemed, with a retried code (swamp-club#4096)", async () => {
  const h = createHarness({ acceptsWorkers: () => false });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(() => enroll(workerChannel), RpcError);
  assertEquals(error.code, SERVE_NOT_LEADER_CODE);
  assertEquals(PERMANENT_ENROLLMENT_ERROR_CODES.has(error.code), false);
  assertEquals(h.transitions, []);
  assertEquals(h.gateway.workers().length, 0);
});

Deno.test("WorkerGateway: capability verbs are unavailable before enrollment", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () => workerChannel.call(RemoteMethod.getData, {}),
    RpcError,
  );
  assertEquals(error.code, "unknown_method");
  await enroll(workerChannel);
  assertEquals(
    await workerChannel.call(RemoteMethod.getData, {}),
    { found: false },
  );
});

Deno.test("WorkerGateway: session refresh issues a fresh sliding credential", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const first = await enroll(workerChannel);
  const refreshed = await workerChannel.call<
    { sessionCredential: string; sessionExpiresAtMs: number }
  >(RemoteMethod.sessionRefresh, {});
  assertEquals(
    h.gateway.sessions.verify(refreshed.sessionCredential)?.workerId,
    "ci-runner-3",
  );
  assertEquals(h.gateway.sessions.verify(first.sessionCredential), null);
});

function dispatchParams(dispatchId = "d-1"): DispatchParams {
  return {
    dispatchId,
    leaseId: `lease-${dispatchId}`,
    execution: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      modelType: "@acme/widget",
      modelId: "m-1",
      methodName: "create",
      globalArgs: {},
      methodArgs: {},
      definitionMeta: { id: "m-1", name: "widget", version: 1, tags: {} },
    },
    bundleFingerprint: "fp-1",
    reportBundleFingerprints: [],
    extensionBundles: [],
    environmentSnapshot: {},
    dataPlaneUrl: "http://127.0.0.1:0",
  };
}

Deno.test("WorkerGateway: dispatch streams events and records busy → idle", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  workerChannel.register(WorkerMethod.dispatch, (_params, ctx) => {
    ctx.stream({ kind: "log", line: "working" });
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: ["working"],
      durationMs: 5,
    });
  });

  const events: string[] = [];
  const result = await h.gateway.dispatch("ci-runner-3", dispatchParams(), {
    onEvent: (event) => events.push(String(event.line)),
  });
  assertEquals(result.status, "success");
  assertEquals(events, ["working"]);

  const statusTransitions = h.transitions
    .filter((t) => t.methodName === "set_status")
    .map((t) => t.inputs.status);
  assertEquals(statusTransitions, ["busy", "idle"]);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");
  assertEquals(h.idle.length, 2);
});

Deno.test("WorkerGateway: a dispatch result with oversized malformed logs is refused with one issue", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  workerChannel.register(WorkerMethod.dispatch, () =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: Array(100_000).fill(0),
      durationMs: 5,
    }));

  const error = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams()),
    z.ZodError,
  );
  assertEquals(error.issues.length, 1);
  assertEquals(error.issues[0].path, ["logs", 0]);
});

Deno.test("WorkerGateway: dispatch to a busy worker rejects", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const gate = Promise.withResolvers<void>();
  workerChannel.register(WorkerMethod.dispatch, async () => {
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });

  const first = h.gateway.dispatch("ci-runner-3", dispatchParams("d-1"));
  await new Promise((r) => setTimeout(r, 10));
  await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-2")),
    Error,
    "at capacity",
  );
  gate.resolve();
  await first;
});

Deno.test("WorkerGateway: onRegistered fires once, when the dispatch is already listed (swamp-club#3293)", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const gate = Promise.withResolvers<void>();
  workerChannel.register(WorkerMethod.dispatch, async () => {
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });

  const listedAtRegistration: string[][] = [];
  const onRegistered = () =>
    listedAtRegistration.push(
      h.gateway.worker("ci-runner-3")?.activeDispatchIds ?? [],
    );
  const first = h.gateway.dispatch("ci-runner-3", dispatchParams("d-1"), {
    onRegistered,
  });
  assertEquals(listedAtRegistration, [["d-1"]]);

  await assertRejects(
    () =>
      h.gateway.dispatch("ci-runner-3", dispatchParams("d-2"), {
        onRegistered,
      }),
    Error,
    "at capacity",
  );
  await assertRejects(
    () => h.gateway.dispatch("ghost", dispatchParams("d-3"), { onRegistered }),
    Error,
    "not in the pool",
  );
  gate.resolve();
  await first;
  assertEquals(listedAtRegistration, [["d-1"]]);
});

Deno.test("WorkerGateway: dispatch releases its slot when recording the busy status fails (swamp-club#3294)", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const received: string[] = [];
  workerChannel.register(WorkerMethod.dispatch, (params) => {
    received.push((params as DispatchParams).dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  h.failOn.add("set_status");
  const refusal = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-1")),
    WorkerNotDispatchableError,
  );
  assertEquals(refusal.reason, "state_unrecorded");
  assertEquals(received, []);
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, []);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");

  h.failOn.clear();
  const result = await h.gateway.dispatch("ci-runner-3", dispatchParams("d-2"));
  assertEquals(result.status, "success");
  assertEquals(received, ["d-2"]);
});

Deno.test("WorkerGateway: a failed busy status releases only its own slot (swamp-club#3294)", async () => {
  let busyWrites = 0;
  const h = createHarness({
    runModelMethod: (input) => {
      if (
        input.methodName === "set_status" && input.inputs.status === "busy" &&
        ++busyWrites === 2
      ) {
        return Promise.reject(new Error("datastore offline"));
      }
      return Promise.resolve();
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, {
    ...enrollParams,
    resourceLimits: { capacity: 2 },
  });

  const gate = Promise.withResolvers<void>();
  workerChannel.register(WorkerMethod.dispatch, async () => {
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });

  const first = h.gateway.dispatch("ci-runner-3", dispatchParams("d-1"));
  const refusal = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-2")),
    WorkerNotDispatchableError,
  );
  assertEquals(refusal.reason, "state_unrecorded");
  assertEquals((refusal.cause as Error).message, "datastore offline");
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, ["d-1"]);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "busy");

  gate.resolve();
  await first;
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, []);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");
});

Deno.test("WorkerGateway: dispatch to an unknown worker rejects", async () => {
  const h = createHarness();
  await assertRejects(
    () => h.gateway.dispatch("ghost", dispatchParams()),
    Error,
    "not in the pool",
  );
});

Deno.test("WorkerGateway: disconnect starts the grace window; reconnect cancels it", async () => {
  const h = createHarness({ graceWindowMs: 200 });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);

  first.dropSocket();
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(h.disconnected.length, 1);
  assertEquals(h.gateway.pendingGraceWindows, 1);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, false);
  assertEquals(
    h.transitions.at(-1)?.inputs.status,
    "disconnected",
  );

  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  assertEquals(h.graceExpired.length, 0);
  const enrolls = h.transitions.filter((t) => t.methodName === "enroll");
  assertEquals(enrolls.length, 1);
  second.dropSocket();
  await new Promise((r) => setTimeout(r, 250));
});

Deno.test("WorkerGateway: settled waits for the disconnect a closed socket is recording (swamp-club#3854)", async () => {
  const held = Promise.withResolvers<void>();
  const order: string[] = [];
  const h = createHarness({
    graceWindowMs: 20,
    runModelMethod: async (input) => {
      if (input.inputs.status !== "disconnected") return;
      await held.promise;
      order.push("disconnect written");
    },
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  dropSocket();

  const settling = h.gateway.settled().then(() => order.push("settled"));
  // A full turn, so every microtask settled() could resolve on has run;
  // waitFor cannot assert that something has not happened yet.
  await new Promise((r) => setTimeout(r, 0));
  held.resolve();
  await settling;
  assertEquals(order, ["disconnect written", "settled"]);
  await waitFor(() => h.graceExpired.length === 1, "grace window expiry");
});

Deno.test("WorkerGateway: a restarted process on the same machine re-enrolls after a disconnect", async () => {
  const h = createHarness({ graceWindowMs: 200 });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  await new Promise((r) => setTimeout(r, 5));

  // A restart means a fresh instanceUuid but the same persisted machineId —
  // the token's machine binding lets it back in as a fresh enrollment.
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel, {
    ...enrollParams,
    instanceUuid: "uuid-2",
  });
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  const enrolls = h.transitions.filter((t) => t.methodName === "enroll");
  assertEquals(enrolls.length, 2);
  second.dropSocket();
  await new Promise((r) => setTimeout(r, 250));
});

Deno.test("WorkerGateway: grace expiry removes the worker and revokes its credential", async () => {
  const h = createHarness({ graceWindowMs: 20 });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);

  dropSocket();
  await new Promise((r) => setTimeout(r, 60));
  assertEquals(h.graceExpired.length, 1);
  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.gateway.sessions.verify(result.sessionCredential), null);
});

Deno.test("WorkerGateway: token expiry removes the worker and revokes its credential without a grace window", async () => {
  const h = createHarness({
    graceWindowMs: 60_000,
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 30).toISOString()),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);

  await waitFor(() => h.removed.length === 1, "worker removed on expiry");
  const expires = h.transitions.filter((t) => t.methodName === "expire");
  assertEquals(expires.length, 1);
  assertEquals(expires[0].typeArg, "swamp/enrollment-token");
  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.sessions.verify(result.sessionCredential), null);
  assertEquals(h.disconnected.length, 0);
  assertEquals(h.graceExpired.length, 0);
});

Deno.test("WorkerGateway: token expiry skips the expire record when the token's definition is gone", async () => {
  let definitionGone = false;
  const h = createHarness({
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 30).toISOString()),
    findTokenDefinitionId: (name) =>
      Promise.resolve(definitionGone ? null : `def-${name}`),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  definitionGone = true;

  await waitFor(() => h.removed.length === 1, "worker removed on expiry");
  await waitFor(
    () => h.transitions.some((t) => t.inputs.status === "disconnected"),
    "disconnect recorded",
  );
  assertEquals(h.transitions.filter((t) => t.methodName === "expire"), []);
});

Deno.test("WorkerGateway: token expiry records expire pinned to the token's definition", async () => {
  const h = createHarness({
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 30).toISOString()),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "expire"),
    "expire recorded",
  );
  const expire = h.transitions.find((t) => t.methodName === "expire");
  assertEquals(expire?.expectedDefinitionId, "def-ci-runner-3");
});

Deno.test("WorkerGateway: a different instance cannot enroll while a worker is connected", async () => {
  const h = createHarness();
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);

  const second = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () =>
      enroll(second.workerChannel, {
        ...enrollParams,
        instanceUuid: "uuid-2",
      }),
    RpcError,
  );
  assertEquals(error.code, "already_connected");
});

Deno.test("WorkerGateway: dispatch ending after a socket drop does not mark idle", async () => {
  const h = createHarness({ graceWindowMs: 30 });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  workerChannel.register(
    WorkerMethod.dispatch,
    (_params, ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );

  const dispatch = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await new Promise((r) => setTimeout(r, 10));
  dropSocket();
  await assertRejects(() => dispatch, Error);
  assertEquals(h.transitions.at(-1)?.inputs.status, "disconnected");
  assertEquals(h.idle.length, 1);
  await new Promise((r) => setTimeout(r, 50));
});

Deno.test("WorkerGateway: a cancelled dispatch frees the worker only after it unwinds", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  let unwound = false;
  workerChannel.register(
    WorkerMethod.dispatch,
    (_params, ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => {
          setTimeout(() => {
            unwound = true;
            reject(new DOMException("aborted", "AbortError"));
          }, 20);
        });
      }),
  );

  const cancel = new AbortController();
  const dispatch = h.gateway.dispatch("ci-runner-3", dispatchParams("d-c"), {
    signal: cancel.signal,
  });
  await new Promise((r) => setTimeout(r, 10));
  cancel.abort();
  await assertRejects(() => dispatch, RpcError, "aborted");
  // By the time the dispatch settled, the worker's serial slot was free —
  // an immediate follow-up dispatch must not hit worker_busy.
  assertEquals(unwound, true);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");

  workerChannel.register(WorkerMethod.dispatch, () =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    }));
  const followUp = await h.gateway.dispatch(
    "ci-runner-3",
    dispatchParams("d-n"),
  );
  assertEquals(followUp.status, "success");
});

Deno.test("fleetMemberSuffix: returns a stable 8-char hex suffix", async () => {
  const a = await fleetMemberSuffix("machine-1");
  assertEquals(a.length, 8);
  assertEquals(/^[0-9a-f]{8}$/.test(a), true);
  assertEquals(await fleetMemberSuffix("machine-1"), a);
  const b = await fleetMemberSuffix("machine-2");
  assertEquals(b.length, 8);
  assertEquals(a === b, false);
});

Deno.test("WorkerGateway: fleet token (maxEnrollments > 1) names workers with suffix", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(3),
  });
  const { workerChannel: w1 } = connectWorkerSocket(h.gateway);
  const result1 = await enroll(w1, {
    ...enrollParams,
    machineId: "machine-1",
    instanceUuid: "uuid-1",
  });
  const suffix1 = await fleetMemberSuffix("machine-1");
  assertEquals(result1.workerId, `ci-runner-3-${suffix1}`);

  const { workerChannel: w2 } = connectWorkerSocket(h.gateway);
  const result2 = await enroll(w2, {
    ...enrollParams,
    machineId: "machine-2",
    instanceUuid: "uuid-2",
  });
  const suffix2 = await fleetMemberSuffix("machine-2");
  assertEquals(result2.workerId, `ci-runner-3-${suffix2}`);

  const workers = h.gateway.workers();
  assertEquals(workers.length, 2);
  const names = workers.map((w) => w.name).sort();
  assertEquals(
    names,
    [`ci-runner-3-${suffix1}`, `ci-runner-3-${suffix2}`].sort(),
  );
});

Deno.test("WorkerGateway: single-enrollment token (maxEnrollments === 1) uses plain token name", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(1),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals(result.workerId, "ci-runner-3");
});

Deno.test("WorkerGateway: fleet token auto-injects fleet label", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(5),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  const enrollTransition = h.transitions.find((t) => t.methodName === "enroll");
  const labels = enrollTransition?.inputs.labels as Record<string, string>;
  assertEquals(labels.fleet, "ci-runner-3");
  assertEquals(labels.region, "us-east");
});

Deno.test("WorkerGateway: worker-supplied fleet label wins over auto-injection", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(5),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, {
    ...enrollParams,
    labels: { region: "us-east", fleet: "custom-fleet" },
  });
  const enrollTransition = h.transitions.find((t) => t.methodName === "enroll");
  const labels = enrollTransition?.inputs.labels as Record<string, string>;
  assertEquals(labels.fleet, "custom-fleet");
});

Deno.test("WorkerGateway: redeem judges the worker's own labels against the reserved keys in force", async () => {
  let reserved: readonly string[] = ["fleet"];
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(3),
    get reservedLabelKeys() {
      return reserved;
    },
  });
  const { workerChannel: w1 } = connectWorkerSocket(h.gateway);
  await enroll(w1, {
    ...enrollParams,
    labels: { region: "us-east", fleet: "a" },
  });
  const first = h.transitions.find((t) => t.methodName === "redeem");
  assertEquals(first?.inputs.offeredLabels, { region: "us-east", fleet: "a" });
  assertEquals(first?.inputs.reservedLabelKeys, ["fleet"]);

  reserved = [];
  const { workerChannel: w2 } = connectWorkerSocket(h.gateway);
  await enroll(w2, { ...enrollParams, machineId: "m-2", instanceUuid: "u-2" });
  const redeems = h.transitions.filter((t) => t.methodName === "redeem");
  assertEquals(redeems[1].inputs.reservedLabelKeys, []);
});

Deno.test("WorkerGateway: a worker carries its token's bound labels over its own and the automatic fleet label", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(5),
    readTokenRecord: (name) =>
      Promise.resolve({
        ...mintRecord(name, BASE_MINT),
        maxEnrollments: 5,
        labels: { fleet: "b", tier: "prod" },
      }),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, {
    ...enrollParams,
    labels: { region: "us-east" },
  });
  const enrollTransition = h.transitions.find((t) => t.methodName === "enroll");
  assertEquals(enrollTransition?.inputs.labels, {
    region: "us-east",
    fleet: "b",
    tier: "prod",
  });
  assertEquals(h.gateway.workers()[0].labels, {
    region: "us-east",
    fleet: "b",
    tier: "prod",
  });
});

Deno.test("WorkerGateway: a refused label is permanent, so the worker stops", () => {
  assertEquals(PERMANENT_ENROLLMENT_ERROR_CODES.has("label_conflict"), true);
});

Deno.test("WorkerGateway: fleet worker naming is stable across reconnects", async () => {
  const h = createHarness({
    graceWindowMs: 200,
    readTokenMaxEnrollments: () => Promise.resolve(3),
  });
  const first = connectWorkerSocket(h.gateway);
  const result1 = await enroll(first.workerChannel);
  const suffix = await fleetMemberSuffix("machine-1");
  assertEquals(result1.workerId, `ci-runner-3-${suffix}`);

  first.dropSocket();
  await new Promise((r) => setTimeout(r, 5));

  const second = connectWorkerSocket(h.gateway);
  const result2 = await enroll(second.workerChannel);
  assertEquals(result2.workerId, `ci-runner-3-${suffix}`);
  assertEquals(h.gateway.workers().length, 1);
  second.dropSocket();
  await new Promise((r) => setTimeout(r, 250));
});

Deno.test("WorkerGateway: null readTokenMaxEnrollments defaults to single-machine naming", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: () => Promise.resolve(null),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals(result.workerId, "ci-runner-3");
});

Deno.test("WorkerGateway: fleet token expiry records expire on the token name, not the worker name", async () => {
  const h = createHarness({
    graceWindowMs: 20,
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 30).toISOString()),
    readTokenMaxEnrollments: () => Promise.resolve(3),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  const suffix = await fleetMemberSuffix("machine-1");
  assertEquals(result.workerId, `ci-runner-3-${suffix}`);

  await waitFor(() => h.removed.length === 1, "fleet worker removed");
  const expires = h.transitions.filter((t) => t.methodName === "expire");
  assertEquals(expires.length, 1);
  assertEquals(expires[0].typeArg, "swamp/enrollment-token");
  assertEquals(expires[0].definitionName, "ci-runner-3");
  assertEquals(h.gateway.workers().length, 0);
});

Deno.test("WorkerGateway: verifyOnEnroll — worker starts as unverified and transitions to idle on probe pass", async () => {
  const enrolled: WorkerSnapshot[] = [];
  let resolveProbe!: () => void;
  const probePromise = new Promise<void>((r) => {
    resolveProbe = r;
  });
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probePromise;
      return { ok: true };
    },
    onWorkerEnrolled: (w) => enrolled.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const before = h.gateway.workers();
  assertEquals(before.length, 1);
  assertEquals(before[0].status, "unverified");
  assertEquals(h.idle.length, 0);
  assertEquals(enrolled.length, 0);

  resolveProbe();
  await new Promise((r) => setTimeout(r, 50));

  const after = h.gateway.workers();
  assertEquals(after[0].status, "idle");
  assertEquals(h.idle.length, 1);
  assertEquals(enrolled.length, 1);
  const setIdle = h.transitions.filter((t) =>
    t.methodName === "set_status" && t.inputs.status === "idle"
  );
  assertEquals(setIdle.length, 1);
});

Deno.test("WorkerGateway: verifyOnEnroll — probe failure leaves worker unverified with reason", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () =>
      Promise.resolve({ ok: false, failureReason: "data plane broken" }),
    onWorkerEnrolled: (w) => enrolled.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await new Promise((r) => setTimeout(r, 50));

  const workers = h.gateway.workers();
  assertEquals(workers.length, 1);
  assertEquals(workers[0].status, "unverified");
  assertEquals(workers[0].verifyFailureReason, "data plane broken");
  assertEquals(h.idle.length, 0);
  assertEquals(enrolled.length, 0);
  const setUnverified = h.transitions.filter((t) =>
    t.methodName === "set_status" && t.inputs.status === "unverified"
  );
  assertEquals(setUnverified.length, 1);
  assertEquals(
    setUnverified[0].inputs.verifyFailureReason,
    "data plane broken",
  );
});

Deno.test("WorkerGateway: verifyOnEnroll — probe error leaves worker unverified with error message", async () => {
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => Promise.reject(new Error("dispatch timeout")),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await new Promise((r) => setTimeout(r, 50));

  const workers = h.gateway.workers();
  assertEquals(workers[0].status, "unverified");
  assertEquals(workers[0].verifyFailureReason, "dispatch timeout");
  assertEquals(h.idle.length, 0);
});

function createProbingHarness(): Harness & { enrolled: WorkerSnapshot[] } {
  const enrolled: WorkerSnapshot[] = [];
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async (name) => {
      const result = await h.gateway.dispatch(name, {
        ...dispatchParams("enroll-probe"),
        probeMarker: "verify-on-enroll",
      });
      return result.status === "success"
        ? { ok: true }
        : { ok: false, failureReason: "probe failed on worker" };
    },
    onWorkerEnrolled: (w) => enrolled.push(w),
  });
  return { ...h, enrolled };
}

function setStatusWrites(h: Harness): unknown[] {
  return h.transitions
    .filter((t) => t.methodName === "set_status")
    .map((t) => t.inputs.status);
}

Deno.test("WorkerGateway: verifyOnEnroll — a dispatched probe that fails leaves the worker unverified and unschedulable (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const received: string[] = [];
  workerChannel.register(WorkerMethod.dispatch, (params) => {
    received.push((params as DispatchParams).dispatchId);
    return Promise.resolve({
      status: "error",
      error: "data plane broken",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await enroll(workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the verification failure to be recorded",
  );

  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(worker?.status, "unverified");
  assertEquals(worker?.verifyFailureReason, "probe failed on worker");
  assertEquals(worker?.activeDispatchIds, []);
  assertEquals(h.idle.length, 0);
  assertEquals(h.enrolled.length, 0);
  assertEquals(setStatusWrites(h), ["unverified"]);

  const error = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("step-1")),
    WorkerNotDispatchableError,
  );
  assertEquals(error.reason, "unverified");
  assertEquals(received, ["enroll-probe"]);
});

Deno.test("WorkerGateway: verifyOnEnroll — a probe dispatch that rejects leaves the worker unverified (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.dispatch,
    () => Promise.reject(new Error("worker exploded")),
  );
  await enroll(workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the verification error to be recorded",
  );

  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(worker?.status, "unverified");
  assertEquals(worker?.activeDispatchIds, []);
  assertEquals(h.idle.length, 0);
  assertEquals(h.enrolled.length, 0);
  assertEquals(setStatusWrites(h), ["unverified"]);
});

Deno.test("WorkerGateway: verifyOnEnroll — a dispatched probe that passes promotes the worker once (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const gate = Promise.withResolvers<void>();
  let probing = false;
  workerChannel.register(WorkerMethod.dispatch, async () => {
    probing = true;
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });
  await enroll(workerChannel);
  await waitFor(() => probing, "the probe to reach the worker");

  const during = h.gateway.worker("ci-runner-3");
  assertEquals(during?.status, "unverified");
  assertEquals(during?.activeDispatchIds, ["enroll-probe"]);
  assertEquals(h.idle.length, 0);

  gate.resolve();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be promoted",
  );
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, []);
  assertEquals(h.idle.length, 1);
  assertEquals(h.enrolled.length, 1);
  assertEquals(setStatusWrites(h), ["idle"]);
});

Deno.test("WorkerGateway: a later probe leaves an unverified worker unverified, pass or fail (swamp-club#3388)", async () => {
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () =>
      Promise.resolve({ ok: false, failureReason: "data plane broken" }),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the verification failure to be recorded",
  );
  const writesBefore = setStatusWrites(h);

  for (const status of ["success", "error"] as const) {
    workerChannel.register(
      WorkerMethod.dispatch,
      () =>
        Promise.resolve({
          status,
          ...(status === "error" ? { error: "still broken" } : {}),
          outputs: [],
          logs: [],
          durationMs: 1,
        }),
    );
    const result = await h.gateway.dispatch("ci-runner-3", {
      ...dispatchParams(`manual-${status}`),
      probeMarker: "fleet-verify",
    });
    assertEquals(result.status, status);

    const worker = h.gateway.worker("ci-runner-3");
    assertEquals(worker?.status, "unverified");
    assertEquals(worker?.verifyFailureReason, "data plane broken");
    assertEquals(worker?.activeDispatchIds, []);
  }
  assertEquals(h.idle.length, 0);
  assertEquals(setStatusWrites(h), writesBefore);
});

Deno.test("WorkerGateway: verifyOnEnroll — a worker that drops mid-probe is not left idle (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  let probing = false;
  workerChannel.register(WorkerMethod.dispatch, () => {
    probing = true;
    return new Promise(() => {});
  });
  await enroll(workerChannel);
  await waitFor(() => probing, "the probe to reach the worker");

  dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.activeDispatchIds.length === 0,
    "the probe dispatch to end",
  );
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.idle.length, 0);
  assertEquals(h.enrolled.length, 0);
  await waitFor(
    () => h.gateway.pendingGraceWindows === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verifyOnEnroll — a worker that reconnects while a step still holds its slot is probed again when the step ends (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const first = connectWorkerSocket(h.gateway);
  first.workerChannel.register(
    WorkerMethod.dispatch,
    (params) =>
      (params as DispatchParams).probeMarker
        ? Promise.resolve({
          status: "success",
          outputs: [],
          logs: [],
          durationMs: 1,
        })
        : new Promise(() => {}),
  );
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  const step = h.gateway.dispatch("ci-runner-3", dispatchParams("step-1"));
  const stepEnded = step.then(() => "resolved", () => "rejected");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "busy",
    "the step to be placed",
  );

  // The worker's side of the socket died first: it is back on a new one
  // before the orchestrator has seen the old one close.
  const second = connectWorkerSocket(h.gateway);
  const probes: string[] = [];
  second.workerChannel.register(WorkerMethod.dispatch, (params) => {
    probes.push((params as DispatchParams).dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await enroll(second.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the enrollment probe to be refused",
  );
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(probes, []);

  first.dropSocket();
  assertEquals(await stepEnded, "rejected");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be probed again and promoted",
  );
  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(probes, ["enroll-probe"]);
  assertEquals(worker?.verifyFailureReason, undefined);
  assertEquals(worker?.activeDispatchIds, []);
  assertEquals(setStatusWrites(h).at(-1), "idle");
});

Deno.test("WorkerGateway: verifyOnEnroll — a worker that reconnects while its enrollment probe is still out on the old socket is probed again (swamp-club#3388)", async () => {
  const h = createProbingHarness();
  const first = connectWorkerSocket(h.gateway);
  let probing = false;
  first.workerChannel.register(WorkerMethod.dispatch, () => {
    probing = true;
    return new Promise(() => {});
  });
  await enroll(first.workerChannel);
  await waitFor(() => probing, "the first probe to reach the worker");

  const second = connectWorkerSocket(h.gateway);
  const probes: string[] = [];
  second.workerChannel.register(WorkerMethod.dispatch, (params) => {
    probes.push((params as DispatchParams).dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await enroll(second.workerChannel);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(probes, []);

  first.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be probed on its new socket and promoted",
  );
  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(probes, ["enroll-probe"]);
  assertEquals(worker?.verifyFailureReason, undefined);
  assertEquals(worker?.activeDispatchIds, []);
  assertEquals(h.enrolled.length, 1);
  assertEquals(h.idle.length, 1);
});

Deno.test("WorkerGateway: verifyOnEnroll — a held step ending while the reconnect's probe is still being prepared does not start a second probe (swamp-club#3388)", async () => {
  // as in serve, the probe does asynchronous setup before it takes a slot
  let setup = Promise.resolve();
  let verifications = 0;
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async (name) => {
      verifications++;
      await setup;
      const result = await h.gateway.dispatch(name, {
        ...dispatchParams(`enroll-probe-${verifications}`),
        probeMarker: "verify-on-enroll",
      });
      return result.status === "success"
        ? { ok: true }
        : { ok: false, failureReason: "probe failed on worker" };
    },
  });
  const answer = (received: string[]) => (params: unknown) => {
    const p = params as DispatchParams;
    if (!p.probeMarker) return new Promise(() => {});
    received.push(p.dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  };
  const first = connectWorkerSocket(h.gateway);
  first.workerChannel.register(WorkerMethod.dispatch, answer([]));
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  const step = h.gateway.dispatch("ci-runner-3", dispatchParams("step-1"));
  const stepEnded = step.then(() => "resolved", () => "rejected");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "busy",
    "the step to be placed",
  );

  const gate = Promise.withResolvers<void>();
  setup = gate.promise;
  const second = connectWorkerSocket(h.gateway);
  const probes: string[] = [];
  second.workerChannel.register(WorkerMethod.dispatch, answer(probes));
  await enroll(second.workerChannel);
  assertEquals(verifications, 2);

  first.dropSocket();
  assertEquals(await stepEnded, "rejected");
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(verifications, 2);

  gate.resolve();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the pending probe to pass",
  );
  assertEquals(probes, ["enroll-probe-2"]);
  assertEquals(h.gateway.worker("ci-runner-3")?.verifyFailureReason, undefined);
  assertEquals(verifications, 2);
});

function createSlotRaceHarness(options?: {
  holdUnverifiedWrite?: Promise<void>;
  readTokenExpiresAt?: WorkerGatewayOptions["readTokenExpiresAt"];
}) {
  const transitions: RecordedTransition[] = [];
  const state = {
    setup: Promise.resolve(),
    verifications: 0,
    probes: [] as string[],
    answer: "success" as "success" | "error",
    holdProbes: false,
  };
  const held = new Map<string, () => void>();
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async (name) => {
      state.verifications++;
      const dispatchId = `enroll-probe-${state.verifications}`;
      await state.setup;
      const result = await h.gateway.dispatch(name, {
        ...dispatchParams(dispatchId),
        probeMarker: "verify-on-enroll",
      });
      return result.status === "success"
        ? { ok: true }
        : { ok: false, failureReason: "probe failed on worker" };
    },
    runModelMethod: async (input) => {
      transitions.push(input);
      if (
        options?.holdUnverifiedWrite && input.methodName === "set_status" &&
        input.inputs.status === "unverified"
      ) {
        await options.holdUnverifiedWrite;
      }
    },
    ...(options?.readTokenExpiresAt
      ? { readTokenExpiresAt: options.readTokenExpiresAt }
      : {}),
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  workerChannel.register(WorkerMethod.dispatch, (params) => {
    const p = params as DispatchParams;
    const done = (status: "success" | "error") => ({
      status,
      ...(status === "error" ? { error: "data plane broken" } : {}),
      outputs: [],
      logs: [],
      durationMs: 1,
    });
    if (p.probeMarker === "verify-on-enroll") {
      state.probes.push(p.dispatchId);
      if (state.holdProbes) {
        return new Promise((resolve) =>
          held.set(p.dispatchId, () => resolve(done(state.answer)))
        );
      }
      return Promise.resolve(done(state.answer));
    }
    return new Promise((resolve) =>
      held.set(p.dispatchId, () => resolve(done("success")))
    );
  });
  const release = (dispatchId: string) => {
    const resolve = held.get(dispatchId);
    if (!resolve) throw new Error(`${dispatchId} is not held`);
    held.delete(dispatchId);
    resolve();
  };
  return {
    ...h,
    transitions,
    state,
    held,
    release,
    workerChannel,
    dropSocket,
  };
}

async function refuseEnrollmentProbeForCapacity(
  h: ReturnType<typeof createSlotRaceHarness>,
): Promise<{ manual: Promise<unknown> }> {
  const gate = Promise.withResolvers<void>();
  h.state.setup = gate.promise;
  await enroll(h.workerChannel);
  assertEquals(h.state.verifications, 1);
  const manual = h.gateway.dispatch("ci-runner-3", {
    ...dispatchParams("manual-probe"),
    probeMarker: "fleet-verify",
  });
  await waitFor(
    () => h.held.has("manual-probe"),
    "the manual probe to take the slot",
  );
  gate.resolve();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the enrollment probe to be refused",
  );
  assertEquals(h.state.probes, []);
  return { manual };
}

Deno.test("WorkerGateway: verifyOnEnroll — an enrollment probe refused while a manual probe holds the slot is sent again when the slot frees (swamp-club#3404)", async () => {
  const h = createSlotRaceHarness();
  const { manual } = await refuseEnrollmentProbeForCapacity(h);
  await waitFor(
    () => setStatusWrites(h).includes("unverified"),
    "the refusal to be recorded",
  );
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");

  h.release("manual-probe");
  await manual;
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be probed again and promoted",
  );
  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(h.state.probes, ["enroll-probe-2"]);
  assertEquals(h.state.verifications, 2);
  assertEquals(worker?.verifyFailureReason, undefined);
  assertEquals(worker?.activeDispatchIds, []);
  assertEquals(setStatusWrites(h).at(-1), "idle");
});

Deno.test("WorkerGateway: verifyOnEnroll — a slot freed while the refused probe's result is still being recorded still gets the probe sent again (swamp-club#3404)", async () => {
  const hold = Promise.withResolvers<void>();
  const h = createSlotRaceHarness({ holdUnverifiedWrite: hold.promise });
  const { manual } = await refuseEnrollmentProbeForCapacity(h);

  h.release("manual-probe");
  await manual;
  assertEquals(h.state.verifications, 1);

  hold.resolve();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the deferred probe to pass",
  );
  assertEquals(h.state.probes, ["enroll-probe-2"]);
  assertEquals(h.state.verifications, 2);
  assertEquals(h.gateway.worker("ci-runner-3")?.verifyFailureReason, undefined);
});

Deno.test("WorkerGateway: verifyOnEnroll — a probe sent again after a capacity refusal that then fails is not sent a third time (swamp-club#3404)", async () => {
  const h = createSlotRaceHarness();
  h.state.answer = "error";
  const { manual } = await refuseEnrollmentProbeForCapacity(h);
  await waitFor(
    () => setStatusWrites(h).includes("unverified"),
    "the refusal to be recorded",
  );

  h.release("manual-probe");
  await manual;
  await waitFor(
    () =>
      h.gateway.worker("ci-runner-3")?.verifyFailureReason ===
        "probe failed on worker",
    "the second probe to fail on the worker",
  );
  assertEquals(h.state.probes, ["enroll-probe-2"]);

  const later = h.gateway.dispatch("ci-runner-3", {
    ...dispatchParams("manual-probe-2"),
    probeMarker: "fleet-verify",
  });
  await waitFor(
    () => h.held.has("manual-probe-2"),
    "the later manual probe to reach the worker",
  );
  h.release("manual-probe-2");
  await later;
  assertEquals(h.state.verifications, 2);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
});

Deno.test("WorkerGateway: verifyOnEnroll — a manual probe ending on a worker whose probe failed on the worker sends no new probe (swamp-club#3404)", async () => {
  const h = createSlotRaceHarness();
  h.state.answer = "error";
  await enroll(h.workerChannel);
  await waitFor(
    () =>
      h.gateway.worker("ci-runner-3")?.verifyFailureReason ===
        "probe failed on worker",
    "the enrollment probe to fail on the worker",
  );

  const manual = h.gateway.dispatch("ci-runner-3", {
    ...dispatchParams("manual-probe"),
    probeMarker: "fleet-verify",
  });
  await waitFor(
    () => h.held.has("manual-probe"),
    "the manual probe to reach the worker",
  );
  h.release("manual-probe");
  await manual;
  assertEquals(h.state.verifications, 1);
  assertEquals(h.state.probes, ["enroll-probe-1"]);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
});

Deno.test("WorkerGateway: verifyOnEnroll — a manual probe refused while no enrollment probe is running sends no probe when the slot frees (swamp-club#3404)", async () => {
  const h = createSlotRaceHarness();
  h.state.answer = "error";
  await enroll(h.workerChannel);
  await waitFor(
    () =>
      h.gateway.worker("ci-runner-3")?.verifyFailureReason ===
        "probe failed on worker",
    "the enrollment probe to fail on the worker",
  );

  const first = h.gateway.dispatch("ci-runner-3", {
    ...dispatchParams("manual-probe"),
    probeMarker: "fleet-verify",
  });
  await waitFor(
    () => h.held.has("manual-probe"),
    "the first manual probe to take the slot",
  );
  await assertRejects(
    () =>
      h.gateway.dispatch("ci-runner-3", {
        ...dispatchParams("manual-probe-2"),
        probeMarker: "fleet-verify",
      }),
    WorkerNotDispatchableError,
    "at capacity",
  );
  h.release("manual-probe");
  await first;
  assertEquals(h.state.verifications, 1);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
});

Deno.test("WorkerGateway: verifyOnEnroll — a refusal seen before the worker was verified does not probe it early after a reconnect (swamp-club#3404)", async () => {
  let expiry: Promise<string | null> = Promise.resolve(null);
  const h = createSlotRaceHarness({ readTokenExpiresAt: () => expiry });
  h.state.holdProbes = true;
  await enroll(h.workerChannel);
  await waitFor(
    () => h.held.has("enroll-probe-1"),
    "the enrollment probe to take the slot",
  );
  await assertRejects(
    () =>
      h.gateway.dispatch("ci-runner-3", {
        ...dispatchParams("manual-probe"),
        probeMarker: "fleet-verify",
      }),
    WorkerNotDispatchableError,
    "at capacity",
  );
  h.release("enroll-probe-1");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  h.state.holdProbes = false;

  const step = h.gateway.dispatch("ci-runner-3", dispatchParams("step-1"));
  const stepEnded = step.then(() => "resolved", () => "rejected");
  await waitFor(() => h.held.has("step-1"), "the step to reach the worker");

  const gate = Promise.withResolvers<string | null>();
  expiry = gate.promise;
  const second = connectWorkerSocket(h.gateway);
  second.workerChannel.register(WorkerMethod.dispatch, (params) => {
    h.state.probes.push((params as DispatchParams).dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const enrolled = enroll(second.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "unverified",
    "the reconnect to turn the worker unverified",
  );

  h.dropSocket();
  assertEquals(await stepEnded, "rejected");
  assertEquals(h.state.verifications, 1);

  gate.resolve(null);
  await enrolled;
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the reconnect's probe to pass",
  );
  assertEquals(h.state.verifications, 2);
  assertEquals(h.state.probes, ["enroll-probe-1", "enroll-probe-2"]);
});

Deno.test("WorkerGateway: without verifyOnEnroll — worker becomes idle immediately", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const h = createHarness({
    onWorkerEnrolled: (w) => enrolled.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const workers = h.gateway.workers();
  assertEquals(workers[0].status, "idle");
  assertEquals(h.idle.length, 1);
  assertEquals(enrolled.length, 1);
});

async function savedEnrollStatus(h: Harness): Promise<unknown> {
  const transition = h.transitions.find((t) => t.methodName === "enroll");
  const { context, store } = createInMemoryWorkerContext(
    WORKER_MODEL_TYPE,
    transition!.definitionName,
  );
  await workerModel.methods.enroll.execute(
    workerModel.methods.enroll.arguments.parse(transition!.inputs),
    context,
  );
  return store.get("state-main")!.status;
}

Deno.test("WorkerGateway: without verifyOnEnroll — the worker record says idle from enrollment", async () => {
  const h = createHarness({});
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(await savedEnrollStatus(h), "idle");
  assertEquals(setStatusWrites(h), []);
});

Deno.test("WorkerGateway: verifyOnEnroll — the worker record says unverified until the enrollment probe passes (swamp-club#3501)", async () => {
  let resolveProbe!: () => void;
  const probe = new Promise<void>((r) => {
    resolveProbe = r;
  });
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe;
      return { ok: true };
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(await savedEnrollStatus(h), "unverified");
  assertEquals(setStatusWrites(h), []);

  resolveProbe();
  await waitFor(
    () => setStatusWrites(h).length > 0,
    "the probe result to be recorded",
  );
  assertEquals(setStatusWrites(h), ["idle"]);
});

Deno.test("WorkerGateway: verifyOnEnroll — a reconnect records the worker unverified until its probe passes (swamp-club#3501)", async () => {
  let probe = Promise.resolve();
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe;
      return { ok: true };
    },
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  first.dropSocket();
  await waitFor(
    () => setStatusWrites(h).at(-1) === "disconnected",
    "the disconnect to be recorded",
  );

  let resolveProbe!: () => void;
  probe = new Promise<void>((r) => {
    resolveProbe = r;
  });
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  assertEquals(setStatusWrites(h), ["idle", "disconnected", "unverified"]);

  resolveProbe();
  await waitFor(
    () => setStatusWrites(h).length === 4,
    "the probe result to be recorded",
  );
  assertEquals(setStatusWrites(h).at(-1), "idle");
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — an unverified worker is pending while its probe runs, and no longer pending when the failure is announced", async () => {
  const failed: WorkerSnapshot[] = [];
  const pendingWhenAnnounced: boolean[] = [];
  const probe = Promise.withResolvers<void>();
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe.promise;
      return { ok: false, failureReason: "data plane broken" };
    },
    onWorkerVerifyFailed: (w) => {
      failed.push(w);
      pendingWhenAnnounced.push(h.gateway.verificationPending(w.name));
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);
  assertEquals(failed.length, 0);

  probe.resolve();
  await waitFor(() => failed.length === 1, "the failure to be announced");
  assertEquals(failed[0].name, "ci-runner-3");
  assertEquals(failed[0].verifyFailureReason, "data plane broken");
  assertEquals(pendingWhenAnnounced, [false]);
  assertEquals(h.gateway.verificationPending("no-such-worker"), false);
});

Deno.test("WorkerGateway: verificationPending — a passed probe leaves the worker not pending and announces no failure", async () => {
  const failed: WorkerSnapshot[] = [];
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => Promise.resolve({ ok: true }),
    onWorkerVerifyFailed: (w) => failed.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
  assertEquals(failed.length, 0);
});

Deno.test("WorkerGateway: verificationPending — a probe that errors announces the failure, no longer pending", async () => {
  const failed: WorkerSnapshot[] = [];
  const pendingWhenAnnounced: boolean[] = [];
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => Promise.reject(new Error("probe exploded")),
    onWorkerVerifyFailed: (w) => {
      failed.push(w);
      pendingWhenAnnounced.push(h.gateway.verificationPending(w.name));
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await waitFor(() => failed.length === 1, "the failure to be announced");
  assertEquals(failed[0].verifyFailureReason, "probe exploded");
  assertEquals(pendingWhenAnnounced, [false]);
});

Deno.test("WorkerGateway: verificationPending — an unverified worker that reconnects after verify-on-enroll was turned off is not pending, as no probe will run", async () => {
  let verifyOnEnroll = true;
  const probe = Promise.withResolvers<void>();
  const h = createHarness({
    graceWindowMs: 200,
    get verifyOnEnroll() {
      return verifyOnEnroll;
    },
    verifyWorker: async () => {
      await probe.promise;
      return { ok: true };
    },
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);
  first.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker to drop mid-probe",
  );
  probe.resolve();
  await waitFor(
    () => !h.gateway.verificationPending("ci-runner-3"),
    "the dropped worker's probe to end",
  );

  verifyOnEnroll = false;
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.gateway.worker("ci-runner-3")?.verifyFailureReason, undefined);
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — a reconnecting worker is pending from the moment it reads unverified, before its probe starts", async () => {
  let holdExpiry = Promise.resolve();
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: () => Promise.resolve({ ok: true }),
    readTokenExpiresAt: async () => {
      await holdExpiry;
      return null;
    },
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  first.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker to drop",
  );

  const expiry = Promise.withResolvers<void>();
  holdExpiry = expiry.promise;
  const second = connectWorkerSocket(h.gateway);
  const enrolled = enroll(second.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "unverified",
    "the reconnect to mark the worker unverified",
  );
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);

  expiry.resolve();
  await enrolled;
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the reconnect's probe to pass",
  );
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — a reconnect that fails before its probe starts leaves the worker not pending", async () => {
  let expiryFails = false;
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: () => Promise.resolve({ ok: true }),
    readTokenExpiresAt: () =>
      expiryFails
        ? Promise.reject(new Error("token store unreachable"))
        : Promise.resolve(null),
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  first.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker to drop",
  );

  expiryFails = true;
  const second = connectWorkerSocket(h.gateway);
  await assertRejects(() => enroll(second.workerChannel));
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — a reconnect during an older probe whose socket then closes is not pending once that probe ends", async () => {
  const probe = Promise.withResolvers<void>();
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe.promise;
      return { ok: true };
    },
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker to drop mid-probe",
  );
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);
  second.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the reconnected worker to drop",
  );

  probe.resolve();
  await waitFor(
    () => !h.gateway.verificationPending("ci-runner-3"),
    "the older probe to end without owing another",
  );
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — a reconnect after a failed probe clears the old reason and is pending until its own probe ends", async () => {
  let answer: { ok: boolean; failureReason?: string } = {
    ok: false,
    failureReason: "data plane broken",
  };
  let probe = Promise.resolve();
  const failed: WorkerSnapshot[] = [];
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe;
      return answer;
    },
    onWorkerVerifyFailed: (w) => failed.push(w),
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  await waitFor(() => failed.length === 1, "the first probe to fail");
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
  first.dropSocket();
  await waitFor(
    () => setStatusWrites(h).at(-1) === "disconnected",
    "the disconnect to be recorded",
  );

  const held = Promise.withResolvers<void>();
  probe = held.promise;
  answer = { ok: true };
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(worker?.status, "unverified");
  assertEquals(worker?.verifyFailureReason, undefined);
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);
  const record = h.transitions.filter((t) => t.methodName === "set_status")
    .at(-1);
  assertEquals(record?.inputs.status, "unverified");
  assertEquals(record?.inputs.verifyFailureReason, undefined);

  held.resolve();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the reconnect's probe to pass",
  );
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
  assertEquals(failed.length, 1);
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verificationPending — a probe failing after the worker dropped announces nothing", async () => {
  const failed: WorkerSnapshot[] = [];
  const probe = Promise.withResolvers<void>();
  const h = createHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: async () => {
      await probe.promise;
      return { ok: false, failureReason: "data plane broken" };
    },
    onWorkerVerifyFailed: (w) => failed.push(w),
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker to drop",
  );
  probe.resolve();
  // the probe settles before the grace window ends
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
  assertEquals(failed, []);
});

Deno.test("WorkerGateway: verificationPending — an enrollment probe refused for capacity stays pending, as it is sent again", async () => {
  const h = createSlotRaceHarness();
  const { manual } = await refuseEnrollmentProbeForCapacity(h);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.gateway.verificationPending("ci-runner-3"), true);
  h.release("manual-probe");
  await manual;
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be probed again and promoted",
  );
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
});

Deno.test("WorkerGateway: verificationPending — no worker is pending without a verifier to run its probe", async () => {
  const h = createHarness({ verifyOnEnroll: true });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(h.gateway.verificationPending("ci-runner-3"), false);
});

Deno.test("WorkerGateway: without verifyOnEnroll — a reconnect records the worker idle", async () => {
  const h = createHarness({ graceWindowMs: 200 });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  await waitFor(
    () => setStatusWrites(h).at(-1) === "disconnected",
    "the disconnect to be recorded",
  );
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  assertEquals(setStatusWrites(h), ["disconnected", "idle"]);
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: enrolment records the mint it redeemed on the worker's record", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  const enrolled = h.transitions.find((t) => t.methodName === "enroll");
  assertEquals(enrolled?.inputs.tokenCreatedAt, BASE_MINT);
});

Deno.test("WorkerGateway: a reconnect records the mint it redeemed, so a newer mint replaces the one the worker enrolled on", async () => {
  let mint = BASE_MINT;
  const h = createHarness({
    graceWindowMs: 200,
    readTokenRecord: (name) => Promise.resolve(mintRecord(name, mint)),
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  await waitFor(
    () => setStatusWrites(h).at(-1) === "disconnected",
    "the disconnect to be recorded",
  );
  mint = "2026-01-01T00:05:00.000Z";
  const writesBefore = h.transitions.length;
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel);
  const reconnectWrite = h.transitions
    .slice(writesBefore)
    .find((t) => t.methodName === "set_status");
  assertEquals(reconnectWrite?.inputs, {
    status: "idle",
    tokenCreatedAt: mint,
  });
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: verifyOnEnroll — a reconnect while a step holds a slot records unverified and keeps the step (swamp-club#3501)", async () => {
  const h = createProbingHarness();
  const first = connectWorkerSocket(h.gateway);
  first.workerChannel.register(
    WorkerMethod.dispatch,
    (params) =>
      (params as DispatchParams).probeMarker
        ? Promise.resolve({
          status: "success",
          outputs: [],
          logs: [],
          durationMs: 1,
        })
        : new Promise(() => {}),
  );
  await enroll(first.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be verified",
  );
  const step = h.gateway.dispatch("ci-runner-3", dispatchParams("step-1"));
  const stepEnded = step.then(() => "resolved", () => "rejected");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "busy",
    "the step to be placed",
  );
  await waitFor(
    () =>
      h.transitions.some((t) =>
        t.methodName === "set_status" && t.inputs.status === "busy"
      ),
    "the busy status to be recorded",
  );

  const second = connectWorkerSocket(h.gateway);
  second.workerChannel.register(WorkerMethod.dispatch, () =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    }));
  const writesBefore = h.transitions.length;
  await enroll(second.workerChannel);
  const reconnectWrite = h.transitions
    .slice(writesBefore)
    .find((t) => t.methodName === "set_status");
  assertEquals(reconnectWrite?.inputs, {
    status: "unverified",
    activeDispatchIds: ["step-1"],
    tokenCreatedAt: BASE_MINT,
  });

  first.dropSocket();
  assertEquals(await stepEnded, "rejected");
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "idle",
    "the worker to be probed again and promoted",
  );
  second.dropSocket();
  await waitFor(
    () => h.gateway.workers().length === 0,
    "the grace window to expire",
  );
});

Deno.test("WorkerGateway: worker.drain sets status to draining", async () => {
  const draining: WorkerSnapshot[] = [];
  const h = createHarness({
    onWorkerDraining: (w) => draining.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  await workerChannel.call(RemoteMethod.drain, {});
  const workers = h.gateway.workers();
  assertEquals(workers[0].status, "draining");
  assertEquals(draining.length, 1);
  assertEquals(draining[0].status, "draining");
  const setStatusCalls = h.transitions.filter(
    (t) => t.methodName === "set_status",
  );
  assertEquals(
    setStatusCalls.some((t) => t.inputs.status === "draining"),
    true,
  );
});

Deno.test("WorkerGateway: a repeated worker.drain changes nothing", async () => {
  const draining: WorkerSnapshot[] = [];
  const h = createHarness({
    onWorkerDraining: (w) => draining.push(w),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  await workerChannel.call(RemoteMethod.drain, {});
  await workerChannel.call(RemoteMethod.drain, {});

  assertEquals(draining.length, 1);
  assertEquals(
    h.transitions.filter((t) =>
      t.methodName === "set_status" && t.inputs.status === "draining"
    ).length,
    1,
  );
});

Deno.test("WorkerGateway: a refused dispatch names why the worker could not take it (swamp-club#3156)", async () => {
  const h = createHarness({
    graceWindowMs: 60_000,
    onWorkerDraining: () => {},
  });

  const unknown = await assertRejects(
    () => h.gateway.dispatch("ghost", dispatchParams()),
    WorkerNotDispatchableError,
    "Worker 'ghost' is not in the pool",
  );
  assertEquals(unknown.reason, "not_in_pool");
  assertEquals(unknown.workerName, "ghost");

  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  const gate = Promise.withResolvers<void>();
  first.workerChannel.register(WorkerMethod.dispatch, async () => {
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });
  const inFlight = h.gateway.dispatch("ci-runner-3", dispatchParams("d-1"));
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "busy",
    "the first dispatch to occupy the worker",
  );
  const full = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-2")),
    WorkerNotDispatchableError,
    "is at capacity",
  );
  assertEquals(full.reason, "at_capacity");

  await first.workerChannel.call(RemoteMethod.drain, {});
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "draining");
  gate.resolve();
  await inFlight;
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "draining");
  const draining = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-3")),
    WorkerNotDispatchableError,
    "is draining",
  );
  assertEquals(draining.reason, "draining");
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a dispatch to a disconnected worker is refused as disconnected", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the gateway to see the drop",
  );
  const error = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams()),
    WorkerNotDispatchableError,
    "is disconnected",
  );
  assertEquals(error.reason, "disconnected");
  h.gateway.dispose();
});

Deno.test("WorkerGateway: draining worker disconnect skips grace window", async () => {
  const h = createHarness({
    graceWindowMs: 60_000,
    onWorkerDraining: () => {},
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  await workerChannel.call(RemoteMethod.drain, {});
  assertEquals(h.gateway.workers()[0].status, "draining");

  dropSocket();
  await new Promise((r) => setTimeout(r, 10));

  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.graceExpired.length, 0);
  assertEquals(h.disconnected.length, 1);
});

Deno.test("WorkerGateway: revokeToken removes the worker, revokes its credential, and closes its socket", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);

  const removed = await h.gateway.revokeToken("ci-runner-3", "revoked");

  assertEquals(removed, ["ci-runner-3"]);
  assertEquals(h.gateway.workers().length, 0);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.sessions.verify(result.sessionCredential), null);
  assertEquals(h.removed.map((w) => w.name), ["ci-runner-3"]);
  assertEquals(h.removed[0].connected, false);
  assertEquals(h.disconnected.length, 0);
  await waitFor(
    () =>
      h.transitions.some((t) =>
        t.methodName === "set_status" && t.inputs.status === "disconnected"
      ),
    "disconnect recorded",
  );
});

Deno.test("WorkerGateway: revokeToken fails an in-flight dispatch and revokes its dispatch credential", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  let dispatchCredential: string | undefined;
  workerChannel.register(
    WorkerMethod.dispatch,
    (params) => {
      dispatchCredential = (params as { dispatchCredential: string })
        .dispatchCredential;
      return new Promise(() => {});
    },
  );

  const dispatch = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(() => dispatchCredential !== undefined, "dispatch sent");
  assertEquals(
    h.gateway.sessions.verify(dispatchCredential!)?.workerId,
    "ci-runner-3",
  );

  await h.gateway.revokeToken("ci-runner-3", "revoked");

  await assertRejects(() => dispatch, ChannelClosedError, "revoked");
  assertEquals(h.gateway.sessions.verify(dispatchCredential!), null);
  assertEquals(h.gateway.worker("ci-runner-3"), null);
});

Deno.test("WorkerGateway: revokeToken cuts off every fleet member of that token only", async () => {
  const h = createHarness({
    readTokenMaxEnrollments: (name) =>
      Promise.resolve(name === "ci-runner-3" ? 3 : 1),
  });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  const second = connectWorkerSocket(h.gateway);
  await enroll(second.workerChannel, {
    ...enrollParams,
    instanceUuid: "uuid-2",
    machineId: "machine-2",
  });
  const other = connectWorkerSocket(h.gateway);
  await enroll(other.workerChannel, {
    ...enrollParams,
    token: "other-token.s3cret",
    instanceUuid: "uuid-3",
    machineId: "machine-3",
  });

  const removed = await h.gateway.revokeToken("ci-runner-3", "revoked");

  assertEquals(removed.length, 2);
  assertEquals(h.gateway.workers().map((w) => w.name), ["other-token"]);
});

Deno.test("WorkerGateway: revokeToken removes a worker inside its grace window", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  dropSocket();
  assertEquals(h.gateway.pendingGraceWindows, 1);

  const removed = await h.gateway.revokeToken("ci-runner-3", "revoked");

  assertEquals(removed, ["ci-runner-3"]);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.sessions.verify(result.sessionCredential), null);
});

Deno.test("WorkerGateway: revokeToken is a no-op for a token with no workers", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await h.gateway.revokeToken("ci-runner-3", "revoked");

  assertEquals(await h.gateway.revokeToken("ci-runner-3", "revoked"), []);
  assertEquals(h.removed.length, 1);
});

Deno.test("WorkerGateway: revokeToken with a mint leaves workers on a newer mint connected", async () => {
  const h = createHarness({
    readTokenRecord: (name) =>
      Promise.resolve(mintRecord(name, "2026-01-01T00:05:00.000Z")),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(h.gateway.boundTokens(), [{
    tokenName: "ci-runner-3",
    tokenCreatedAt: "2026-01-01T00:05:00.000Z",
  }]);

  const stale = await h.gateway.revokeToken("ci-runner-3", "reminted", {
    mint: "2026-01-01T00:00:00.000Z",
  });
  assertEquals(stale, []);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);

  const current = await h.gateway.revokeToken("ci-runner-3", "revoked", {
    mint: "2026-01-01T00:05:00.000Z",
  });
  assertEquals(current, ["ci-runner-3"]);
});

Deno.test("WorkerGateway: revokeToken waits for an enrollment in progress and cuts it off", async () => {
  let releaseRedeem!: () => void;
  const redeemGate = new Promise<void>((r) => {
    releaseRedeem = r;
  });
  let redeemStarted = false;
  const h = createHarness({
    runModelMethod: async (input) => {
      if (input.methodName === "redeem") {
        redeemStarted = true;
        await redeemGate;
      }
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const enrolling = enroll(workerChannel).catch((error: unknown) => error);
  await waitFor(() => redeemStarted, "redeem started");

  const revoking = h.gateway.revokeToken("ci-runner-3", "revoked");
  releaseRedeem();

  assertEquals(await revoking, ["ci-runner-3"]);
  assertEquals(h.gateway.workers().length, 0);
  // The gateway closed the socket before the enroll reply; the simulated
  // worker only learns that when its end closes.
  workerChannel.close("control socket closed");
  assertEquals((await enrolling) instanceof ChannelClosedError, true);
});

Deno.test("WorkerGateway: boundTokens records the mint each worker enrolled on", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  assertEquals(h.gateway.boundTokens(), [{
    tokenName: "ci-runner-3",
    tokenCreatedAt: BASE_MINT,
  }]);
});

Deno.test("WorkerGateway: enrollment fails when the redeemed record cannot be read", async () => {
  for (
    const readTokenRecord of [
      () => Promise.reject(new Error("datastore offline")),
      () => Promise.resolve(null),
    ]
  ) {
    const h = createHarness({ readTokenRecord });
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const error = await assertRejects(() => enroll(workerChannel), RpcError);
    assertEquals(error.code, "token_unreadable");
    // Not a permanent rejection: the worker retries instead of exiting.
    assertEquals(error.message.includes("revoked"), false);
    assertEquals(error.message.includes("expired"), false);
    assertEquals(h.gateway.workers().length, 0);
  }
});

Deno.test("WorkerGateway: readTokenRecords resolves a duplicated name to the newest mint", async () => {
  const stale = { ...mintRecord("dup", BASE_MINT), state: "revoked" };
  const fresh = mintRecord("dup", "2026-01-01T00:05:00.000Z");
  const contents = new Map<string, unknown>([
    ["m-fresh", fresh],
    ["m-stale", stale],
    ["m-broken", "{not json"],
  ]);
  const repoContext = {
    unifiedDataRepo: {
      findAllForType: () =>
        Promise.resolve([...contents.keys()].map((modelId) => ({
          data: { name: "token-main", isRenamed: false, isDeleted: false },
          modelType: "swamp/enrollment-token",
          modelId,
        }))),
      getContent: (_type: unknown, modelId: string) => {
        const value = contents.get(modelId);
        return Promise.resolve(
          new TextEncoder().encode(
            typeof value === "string" ? value : JSON.stringify(value),
          ),
        );
      },
    },
  } as unknown as RepositoryContext;
  const h = createHarness({ repoContext });

  const records = await h.gateway.readTokenRecords();

  assertEquals(records.size, 1);
  assertEquals(records.get("dup")?.createdAt, fresh.createdAt);
  assertEquals(records.get("dup")?.state, "enrolled");
});

Deno.test("WorkerGateway: readTokenRecords leaves out a record the datastore cannot materialise (swamp-club#3617)", async () => {
  const fresh = mintRecord("ci", BASE_MINT);
  const repoContext = {
    unifiedDataRepo: {
      findAllForType: () =>
        Promise.resolve(["m-torn", "m-fresh"].map((modelId) => ({
          data: { name: "token-main", isRenamed: false, isDeleted: false },
          modelType: "swamp/enrollment-token",
          modelId,
        }))),
      getContent: (_type: unknown, modelId: string) =>
        modelId === "m-torn"
          ? Promise.reject(
            new UserError("unreadable", UNREADABLE_CONTENT_CODE),
          )
          : Promise.resolve(new TextEncoder().encode(JSON.stringify(fresh))),
    },
  } as unknown as RepositoryContext;
  const h = createHarness({ repoContext });

  const records = await h.gateway.readTokenRecords();

  assertEquals([...records.keys()], ["ci"]);
});

Deno.test("WorkerGateway: redeem rejections reach the worker coded, whatever the token is named", async () => {
  const cases: [string, string][] = [
    ["Enrollment token 'expired-runners' has been revoked", "token_revoked"],
    ["Enrollment token 'revoked-fleet' has expired", "token_expired"],
    ["Enrollment token 'ci' does not match", "token_mismatch"],
    [
      "Enrollment token 'ci' does not exist — mint it first",
      "token_not_found",
    ],
    [
      "Enrollment token 'ci': enrollment allowance exhausted",
      "enrollment_allowance_exhausted",
    ],
    [
      "Enrollment token 'ci': label conflicts with the token: it binds 'fleet' to 'b'; drop that label or offer that value",
      "label_conflict",
    ],
    [
      "Enrollment token 'ci': label is reserved by the orchestrator: only a token can supply 'fleet'; drop that label, or enroll with a token minted with --label",
      "label_conflict",
    ],
    [
      "Enrollment token 'ci': label conflicts with the token: it binds 'has expired' to 'does not match'; drop that label or offer that value",
      "label_conflict",
    ],
    [
      "Enrollment token 'ci': label conflicts with the token: it binds 'it's' to 'v'; drop that label or offer that value",
      "label_conflict",
    ],
  ];
  for (const [message, code] of cases) {
    const h = createHarness({
      runModelMethod: (input) =>
        input.methodName === "redeem"
          ? Promise.reject(new Error(message))
          : Promise.resolve(),
    });
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const error = await assertRejects(() => enroll(workerChannel), RpcError);
    assertEquals(error.code, code, message);
    assertEquals(error.message, message);
  }
});

Deno.test("WorkerGateway: an unrecognised redeem failure reaches the worker retryable, without serve's own detail", async () => {
  const h = createHarness({
    runModelMethod: (input) =>
      input.methodName === "redeem"
        ? Promise.reject(
          new Error(
            "Permission denied (os error 13): readfile '/srv/repo/.swamp/_control/token-secrets/values/worker-token-ci'",
          ),
        )
        : Promise.resolve(),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const error = await assertRejects(() => enroll(workerChannel), RpcError);
  assertEquals(error.code, "redeem_failed");
  assertEquals(error.message.includes("/srv/repo"), false);
  assertEquals(PERMANENT_ENROLLMENT_ERROR_CODES.has(error.code), false);
});

Deno.test("WorkerGateway: a dispatch whose worker drops while its busy status is recorded fails as a lost worker", async () => {
  let releaseBusy!: () => void;
  const busyGate = new Promise<void>((r) => {
    releaseBusy = r;
  });
  let busyStarted = false;
  const h = createHarness({
    graceWindowMs: 60_000,
    runModelMethod: async (input) => {
      if (input.methodName === "set_status" && input.inputs.status === "busy") {
        busyStarted = true;
        await busyGate;
      }
    },
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const dispatch = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(() => busyStarted, "busy status recording");
  dropSocket();
  releaseBusy();

  await assertRejects(() => dispatch, ChannelClosedError, "before dispatch");
});

const RECORDING_METHODS = ["enroll", "set_status"];

function createHeldHarness(
  overrides?: Partial<WorkerGatewayOptions>,
): Harness & {
  hold: (methods?: readonly string[]) => void;
  release: () => void;
  redeems: () => number;
  reached: () => number;
  enrolled: WorkerSnapshot[];
} {
  let gate: Promise<void> | null = null;
  let held: readonly string[] = [];
  let open = () => {};
  let redeems = 0;
  let reached = 0;
  const enrolled: WorkerSnapshot[] = [];
  const h: Harness = createHarness({
    onWorkerEnrolled: (w) => enrolled.push(w),
    ...overrides,
    runModelMethod: async (input) => {
      if (input.methodName === "redeem") redeems++;
      if (gate !== null && held.includes(input.methodName)) {
        reached++;
        await gate;
      }
      h.transitions.push(input);
    },
  });
  return {
    ...h,
    enrolled,
    hold: (methods = ["redeem"]) => {
      held = methods;
      gate = new Promise<void>((resolve) => {
        open = () => {
          gate = null;
          resolve();
        };
      });
    },
    release: () => open(),
    redeems: () => redeems,
    reached: () => reached,
  };
}

async function enrollThenCloseMidway(
  h: ReturnType<typeof createHeldHarness>,
  params: Record<string, unknown> = enrollParams,
): Promise<void> {
  const disconnects = h.disconnected.length;
  const reached = h.reached();
  h.hold(RECORDING_METHODS);
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  const reply = workerChannel.call(RemoteMethod.enroll, params, {
    timeoutMs: null,
  }).catch(() => {});
  await waitFor(() => h.reached() > reached, "enrollment being recorded");
  dropSocket();
  h.release();
  await waitFor(
    () => h.disconnected.length > disconnects,
    "late enrollment disconnected",
  );
  workerChannel.close("test done");
  await reply;
}

Deno.test("WorkerGateway: an enrollment finishing after its socket closed leaves the worker disconnected (swamp-club#3405)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  await enrollThenCloseMidway(h);

  assertEquals(h.gateway.worker("ci-runner-3")?.connected, false);
  assertEquals(h.gateway.pendingGraceWindows, 1);
  assertEquals(h.idle.length, 0);
  assertEquals(h.enrolled.length, 0);
  await waitFor(
    () => h.transitions.at(-1)?.inputs.status === "disconnected",
    "disconnect recorded",
  );
  await waitFor(
    () => h.gateway.worker("ci-runner-3") === null,
    "grace expiry removes the worker",
  );
  assertEquals(h.graceExpired.length, 1);
});

Deno.test("WorkerGateway: a restarted worker enrolls after an enrollment that finished on a closed socket (swamp-club#3405)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  await enrollThenCloseMidway(h);

  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, { ...enrollParams, instanceUuid: "uuid-2" });
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  assertEquals(h.gateway.worker("ci-runner-3")?.instanceUuid, "uuid-2");
  assertEquals(h.gateway.pendingGraceWindows, 0);
  dropSocket();
  await waitFor(() => h.gateway.worker("ci-runner-3") === null, "cleanup");
});

Deno.test("WorkerGateway: a reconnect finishing after its socket closed re-arms the grace window (swamp-club#3405)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  assertEquals(h.gateway.pendingGraceWindows, 1);
  await waitFor(
    () => h.transitions.at(-1)?.inputs.status === "disconnected",
    "disconnect recorded",
  );

  await enrollThenCloseMidway(h);

  assertEquals(h.gateway.worker("ci-runner-3")?.connected, false);
  assertEquals(h.gateway.pendingGraceWindows, 1);
  await waitFor(
    () => h.gateway.worker("ci-runner-3") === null,
    "grace expiry removes the worker",
  );
});

Deno.test("WorkerGateway: verifyOnEnroll — no probe for an enrollment that finished after its socket closed (swamp-club#3405)", async () => {
  let probes = 0;
  const h = createHeldHarness({
    graceWindowMs: 200,
    verifyOnEnroll: true,
    verifyWorker: () => {
      probes++;
      return Promise.resolve({ ok: true });
    },
  });
  await enrollThenCloseMidway(h);

  assertEquals(probes, 0);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, false);
  await waitFor(() => h.gateway.worker("ci-runner-3") === null, "cleanup");
});

Deno.test("WorkerGateway: an enrollment whose socket closed while it was queued records nothing (swamp-club#3405)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  h.hold();
  const live = connectWorkerSocket(h.gateway);
  const liveEnroll = enroll(live.workerChannel);
  await waitFor(() => h.redeems() === 1, "first enrollment reached redeem");

  const dead = connectWorkerSocket(h.gateway);
  const deadEnroll = dead.workerChannel.call(
    RemoteMethod.enroll,
    { ...enrollParams, instanceUuid: "uuid-2" },
    { timeoutMs: null },
  ).catch(() => {});
  dead.dropSocket();
  h.release();
  await liveEnroll;
  await h.gateway.revokeToken("no-such-token", "revoked");

  assertEquals(h.redeems(), 1);
  assertEquals(h.gateway.worker("ci-runner-3")?.instanceUuid, "uuid-1");
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  dead.workerChannel.close("test done");
  await deadEnroll;
  live.dropSocket();
  await waitFor(() => h.gateway.worker("ci-runner-3") === null, "cleanup");
});

async function enrollThenAbandonAtRedeem(
  h: ReturnType<typeof createHeldHarness>,
  how: "close" | "cancel",
): Promise<{ workerChannel: RpcChannel; dropSocket: () => void }> {
  const redeems = h.redeems();
  h.hold();
  const socket = connectWorkerSocket(h.gateway);
  const controller = new AbortController();
  const reply = socket.workerChannel.call(RemoteMethod.enroll, enrollParams, {
    timeoutMs: null,
    signal: controller.signal,
  }).catch(() => {});
  await waitFor(() => h.redeems() > redeems, "enrollment reached redeem");
  if (how === "close") socket.dropSocket();
  else controller.abort();
  h.release();
  await h.gateway.revokeToken("no-such-token", "revoked");
  if (how === "close") socket.workerChannel.close("test done");
  await reply;
  return socket;
}

function recorded(h: Harness): string[] {
  return h.transitions
    .filter((t) => t.typeArg === WORKER_MODEL_TYPE.normalized)
    .map((t) => t.methodName);
}

Deno.test("WorkerGateway: an enrollment whose socket closed while its token was redeemed records no worker (swamp-club#3984)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  await enrollThenAbandonAtRedeem(h, "close");

  assertEquals(h.redeems(), 1);
  assertEquals(recorded(h), []);
  assertEquals(h.gateway.worker("ci-runner-3"), null);
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.disconnected.length, 0);
  assertEquals(h.enrolled.length, 0);
});

Deno.test("WorkerGateway: an enroll call cancelled while its token was redeemed records no worker, and its retry enrolls (swamp-club#3984)", async () => {
  const h = createHeldHarness({ graceWindowMs: 200 });
  const { workerChannel, dropSocket } = await enrollThenAbandonAtRedeem(
    h,
    "cancel",
  );

  assertEquals(recorded(h), []);
  assertEquals(h.gateway.worker("ci-runner-3"), null);

  await enroll(workerChannel);
  assertEquals(h.redeems(), 2);
  assertEquals(recorded(h), ["enroll"]);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  dropSocket();
  await waitFor(() => h.gateway.worker("ci-runner-3") === null, "cleanup");
});

Deno.test("WorkerGateway: a reconnect abandoned while its token was redeemed leaves the prior grace window running (swamp-club#3984)", async () => {
  // long enough that the grace window is still open when the abandoned attempt
  // has been checked, even on a loaded runner
  const h = createHeldHarness({ graceWindowMs: 2_000 });
  const first = connectWorkerSocket(h.gateway);
  await enroll(first.workerChannel);
  first.dropSocket();
  await waitFor(
    () => h.transitions.at(-1)?.inputs.status === "disconnected",
    "disconnect recorded",
  );
  assertEquals(h.gateway.pendingGraceWindows, 1);
  const before = recorded(h);

  await enrollThenAbandonAtRedeem(h, "close");

  assertEquals(recorded(h), before);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, false);
  assertEquals(h.gateway.pendingGraceWindows, 1);
  await waitFor(
    () => h.gateway.worker("ci-runner-3") === null,
    "grace expiry removes the worker",
  );
  assertEquals(h.graceExpired.length, 1);
});

function tokenRecordContext(records: EnrollmentToken[]): RepositoryContext {
  return {
    unifiedDataRepo: {
      findAllForType: () =>
        Promise.resolve(records.map((_, i) => ({
          data: { name: "token-main", isRenamed: false, isDeleted: false },
          modelType: "swamp/enrollment-token",
          modelId: `m-${i}`,
        }))),
      getContent: (_type: unknown, modelId: string) =>
        Promise.resolve(
          new TextEncoder().encode(
            JSON.stringify(records[Number(modelId.slice(2))]),
          ),
        ),
    },
  } as unknown as RepositoryContext;
}

Deno.test("WorkerGateway: enrollment reads token records as a token_record_scan phase", async () => {
  await withObservedSpans(async (spans) => {
    const h = createHarness({
      repoContext: tokenRecordContext([
        mintRecord("ci-runner-3", BASE_MINT),
        mintRecord("other", BASE_MINT),
      ]),
      readTokenRecord: undefined,
    });
    const { workerChannel } = connectWorkerSocket(h.gateway);
    await enroll(workerChannel);
    const scan = findSpan(spans, "swamp.diagnostic.token_record_scan");
    assertEquals(scan.attributes["swamp.diagnostic.area"], "enrollment");
    assertEquals(scan.attributes["swamp.diagnostic.records_listed"], 2);
    assertEquals(scan.attributes["swamp.diagnostic.content_reads"], 2);
    assertEquals(scan.attributes["swamp.diagnostic.tokens"], 2);
    assertEquals(scan.attributes["swamp.diagnostic.cancel_observed"], false);
  });
});

Deno.test("WorkerGateway: only enrollment preparation runs in the enrollment area, not the work it starts (swamp-club#3986)", async () => {
  const areas: [string, string | undefined][] = [];
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => Promise.resolve({ ok: true }),
    runModelMethod: (input) => {
      areas.push([input.methodName, currentDiagnosticArea()]);
      return Promise.resolve();
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await waitFor(
    () => areas.some(([method]) => method === "set_status"),
    "verification to record its status",
  );
  assertEquals(areas, [
    ["redeem", "enrollment"],
    ["enroll", "enrollment"],
    ["set_status", undefined],
  ]);
});

Deno.test("WorkerGateway: a cancel the worker sends mid-enrollment is recorded as received, and the phases still export", async () => {
  await withObservedSpans(async (spans) => {
    const release = Promise.withResolvers<void>();
    let redeeming = false;
    const h = createHarness({
      repoContext: tokenRecordContext([mintRecord("ci-runner-3", BASE_MINT)]),
      readTokenRecord: undefined,
      runModelMethod: async (input) => {
        if (input.methodName === "redeem") {
          redeeming = true;
          await release.promise;
        }
        h.transitions.push(input);
      },
    });
    let cancelFed = false;
    const workerChannel: RpcChannel = new RpcChannel({
      send: (data) =>
        void Promise.resolve().then(() => {
          attached.feed(data);
          if (data.includes('"rpc.cancel"')) cancelFed = true;
        }),
    });
    const attached = h.gateway.attachTransport({
      send: (data) =>
        void Promise.resolve().then(() => workerChannel.handleRaw(data)),
    }, () => attached.closed());
    const controller = new AbortController();
    const call = workerChannel.call(RemoteMethod.enroll, enrollParams, {
      signal: controller.signal,
    });
    await waitFor(() => redeeming, "redemption to start");
    controller.abort();
    await assertRejects(() => call);
    await waitFor(() => cancelFed, "the cancel to reach the gateway");
    release.resolve();
    await waitFor(
      () => spans.some((s) => s.name === "swamp.enrollment.request"),
      "the enrollment request to finish",
    );

    const request = findSpan(spans, "swamp.enrollment.request");
    assertEquals(request.attributes["swamp.rpc.cancel_observed"], true);
    assertEquals(request.attributes["swamp.rpc.cancel_cause"], "cancel_frame");
    assertEquals(
      typeof request.attributes["swamp.rpc.cancel_observed_ms"],
      "number",
    );
    assertEquals(request.attributes["swamp.outcome"], "closed");
    assertEquals(h.transitions.map((t) => t.methodName), ["redeem"]);
    const scan = findSpan(spans, "swamp.diagnostic.token_record_scan");
    assertEquals(scan.attributes["swamp.diagnostic.cancel_observed"], true);
    assertEquals(scan.attributes["swamp.outcome"], "ok");
  });
});

Deno.test("WorkerGateway: a socket that closes mid-enrollment is recorded as closed, not as a cancel received", async () => {
  await withObservedSpans(async (spans) => {
    const release = Promise.withResolvers<void>();
    let redeeming = false;
    const h = createHarness({
      runModelMethod: async (input) => {
        if (input.methodName === "redeem") {
          redeeming = true;
          await release.promise;
        }
        h.transitions.push(input);
      },
    });
    const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
    const call = workerChannel.call(RemoteMethod.enroll, enrollParams);
    await waitFor(() => redeeming, "redemption to start");
    dropSocket();
    release.resolve();
    await waitFor(
      () => spans.some((s) => s.name === "swamp.enrollment.request"),
      "the enrollment request to finish",
    );
    const request = findSpan(spans, "swamp.enrollment.request");
    assertEquals(request.attributes["swamp.rpc.cancel_observed"], true);
    assertEquals(
      request.attributes["swamp.rpc.cancel_cause"],
      "channel_closed",
    );
    workerChannel.close("test done");
    await call.catch(() => {});
  });
});

Deno.test("WorkerGateway: an enrollment nobody cancels records that no cancel was seen", async () => {
  await withObservedSpans(async (spans) => {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    await enroll(workerChannel);
    const request = findSpan(spans, "swamp.enrollment.request");
    assertEquals(request.attributes["swamp.rpc.cancel_observed"], false);
    assertEquals(request.attributes["swamp.rpc.cancel_cause"], undefined);
  });
});

Deno.test("WorkerGateway: an observer that throws on the cancel fields neither fails enrollment nor throws from the abort listener", async () => {
  const silent: ExecutionObservation = {
    carrier: undefined,
    run: (fn) => fn(),
    attributes: (values) => {
      if (
        Object.keys(values).some((key) => key.startsWith("swamp.rpc.cancel"))
      ) {
        throw new Error("exporter broke");
      }
    },
    end: () => {},
  };
  setExecutionObserver({ start: () => silent });
  try {
    const h = createHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    const result = await enroll(workerChannel);
    assertEquals(result.workerId, "ci-runner-3");

    const release = Promise.withResolvers<void>();
    let redeeming = false;
    const cancelled = createHarness({
      runModelMethod: async (input) => {
        if (input.methodName === "redeem") {
          redeeming = true;
          await release.promise;
        }
      },
    });
    const second = connectWorkerSocket(cancelled.gateway);
    const call = second.workerChannel.call(RemoteMethod.enroll, enrollParams);
    await waitFor(() => redeeming, "redemption to start");
    second.dropSocket();
    second.workerChannel.close("test done");
    release.resolve();
    await assertRejects(() => call);
    await cancelled.gateway.settled();
  } finally {
    setExecutionObserver(undefined);
  }
});

Deno.test("WorkerGateway: stamps its owner on the enrollment and every status write", async () => {
  const owner = { instanceId: "serve-a", pid: 4101, host: "host-1" };
  const h = createHarness({ owner });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  workerChannel.register(WorkerMethod.dispatch, () =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    }));
  await h.gateway.dispatch("ci-runner-3", dispatchParams());

  const writes = h.transitions.filter((t) =>
    t.methodName === "enroll" || t.methodName === "set_status"
  );
  assertEquals(writes.map((t) => t.methodName), [
    "enroll",
    "set_status",
    "set_status",
  ]);
  for (const write of writes) assertEquals(write.inputs.owner, owner);
});

Deno.test("WorkerGateway: serializeWorkerWrites runs after an enrollment in flight, which by then holds the worker", async () => {
  const held = Promise.withResolvers<void>();
  let enrollStarted = false;
  const h = createHarness({
    runModelMethod: (input) => {
      if (input.methodName !== "enroll") return Promise.resolve();
      enrollStarted = true;
      return held.promise;
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const enrolled = enroll(workerChannel);
  await waitFor(() => enrollStarted, "the enrollment to start writing");

  let heldWhenRun: boolean | undefined;
  const settled = h.gateway.serializeWorkerWrites(() => {
    heldWhenRun = h.gateway.worker("ci-runner-3") !== null;
    return Promise.resolve();
  });
  held.resolve();
  await enrolled;
  await settled;

  assertEquals(heldWhenRun, true);
});

const ROTATED_MINT = "2026-02-01T00:00:00.000Z";

const rotatableParams = {
  ...enrollParams,
  capabilities: [WorkerCapability.tokenRotate],
};

function rotationHarness(options?: {
  rotatedExpiresAt?: string;
  readTokenExpiresAt?: WorkerGatewayOptions["readTokenExpiresAt"];
  rotationDeliveryTimeoutMs?: number;
  initial?: EnrollmentToken;
}) {
  let record: EnrollmentToken = options?.initial ??
    mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    readTokenRecord: (name) =>
      Promise.resolve(
        name === "ci-runner-3" ? record : mintRecord(name, BASE_MINT),
      ),
    readTokenSecret: (_vault, secretKey) =>
      Promise.resolve(`secret-for-${secretKey}`),
    ...(options?.readTokenExpiresAt
      ? { readTokenExpiresAt: options.readTokenExpiresAt }
      : {}),
    ...(options?.rotationDeliveryTimeoutMs !== undefined
      ? { rotationDeliveryTimeoutMs: options.rotationDeliveryTimeoutMs }
      : {}),
  });
  const wrapped = h.gateway;
  const rotate = (durationMs?: number) => {
    const previous = record;
    record = {
      ...previous,
      createdAt: ROTATED_MINT,
      expiresAt: options?.rotatedExpiresAt ?? "2099-06-01T00:00:00.000Z",
      secretKey: `worker-rotated-token-ci-runner-3-${Date.parse(ROTATED_MINT)}`,
      predecessor: {
        createdAt: previous.createdAt,
        expiresAt: previous.expiresAt,
        secretKey: previous.secretKey,
      },
    };
    return wrapped.rotateToken(
      "ci-runner-3",
      durationMs === undefined ? undefined : { durationMs },
    );
  };
  return { ...h, rotate };
}

Deno.test("WorkerGateway: rotateToken delivers the successor and re-stamps the worker's mint", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const delivered: unknown[] = [];
  workerChannel.register(WorkerMethod.rotateToken, (params) => {
    delivered.push(params);
    return Promise.resolve({ persisted: true });
  });
  await enroll(workerChannel, rotatableParams);

  const report = await h.rotate();

  const secretKey = `worker-rotated-token-ci-runner-3-${
    Date.parse(ROTATED_MINT)
  }`;
  assertEquals(report.token, `ci-runner-3.secret-for-${secretKey}`);
  assertEquals(report.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(report.notRotated, []);
  assertEquals(report.predecessorExpiresAt, "2099-01-01T00:00:00.000Z");
  assertEquals(delivered, [{
    token: report.token,
    expiresAtMs: Date.parse("2099-06-01T00:00:00.000Z"),
    mintMs: Date.parse(ROTATED_MINT),
  }]);
  assertEquals(h.gateway.boundTokens(), [{
    tokenName: "ci-runner-3",
    tokenCreatedAt: ROTATED_MINT,
  }]);
  const rotateRun = h.transitions.find((t) => t.methodName === "rotate");
  assertEquals(rotateRun?.expectedDefinitionId, "def-ci-runner-3");
  assertEquals(
    h.transitions.some((t) =>
      t.methodName === "set_status" && t.inputs.tokenCreatedAt === ROTATED_MINT
    ),
    true,
  );
});

Deno.test("WorkerGateway: rotateToken moves the binding of a worker that saved the successor", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(workerChannel, rotatableParams);

  await h.rotate();

  const rebinds = h.transitions.filter((t) => t.methodName === "rebind");
  assertEquals(rebinds.length, 1);
  assertEquals(rebinds[0].inputs, {
    machineIds: ["machine-1"],
    mint: ROTATED_MINT,
  });
  assertEquals(rebinds[0].expectedDefinitionId, "def-ci-runner-3");
});

Deno.test("WorkerGateway: rotateToken leaves the binding of a worker that took the successor in memory only", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: false }),
  );
  await enroll(workerChannel, rotatableParams);

  const report = await h.rotate();

  assertEquals(report.rotated, [{ worker: "ci-runner-3", persisted: false }]);
  assertEquals(h.transitions.some((t) => t.methodName === "rebind"), false);
});

Deno.test("WorkerGateway: rotateToken moves the binding of a worker that saved the successor and left before the re-stamp", async () => {
  const h = rotationHarness();
  let fed = 0;
  const workerChannel: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => {
        attached.feed(data);
        fed++;
      }),
  });
  const attached = h.gateway.attachTransport({
    send: (data) =>
      void Promise.resolve().then(() => workerChannel.handleRaw(data)),
  }, () => attached.closed());
  const tail = Promise.withResolvers<void>();
  let held: Promise<void> | undefined;
  let fedAtAck: number | undefined;
  workerChannel.register(WorkerMethod.rotateToken, () => {
    // holds the tail so the re-stamp runs only after the worker has left
    held = h.gateway.serializeWorkerWrites(() => tail.promise);
    fedAtAck = fed;
    return Promise.resolve({ persisted: true });
  });
  await enroll(workerChannel, rotatableParams);

  const rotating = h.rotate();
  await waitFor(
    () => fedAtAck !== undefined && fed > fedAtAck,
    "the acknowledgement reached serve",
  );
  attached.closed();
  await waitFor(() => h.graceExpired.length === 1, "the worker left the pool");
  tail.resolve();
  await held;
  const report = await rotating;

  assertEquals(report.notRotated, [{
    worker: "ci-runner-3",
    reason: "reconnected during rotation",
  }]);
  const rebind = h.transitions.find((t) => t.methodName === "rebind");
  assertEquals(rebind?.inputs, {
    machineIds: ["machine-1"],
    mint: ROTATED_MINT,
  });
});

Deno.test("WorkerGateway: rotateToken still reports when the binding cannot be moved", async () => {
  const h = rotationHarness();
  h.failOn.add("rebind");
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(workerChannel, rotatableParams);

  const report = await h.rotate();

  assertEquals(report.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, ROTATED_MINT);
});

Deno.test("WorkerGateway: rotateToken passes a requested duration to the rotate method", async () => {
  const h = rotationHarness();
  await h.rotate(3_600_000);
  const rotateRun = h.transitions.find((t) => t.methodName === "rotate");
  assertEquals(rotateRun?.inputs, { durationMs: 3_600_000 });
});

Deno.test("WorkerGateway: a rotated worker's expiry timer moves to the successor's deadline", async () => {
  const h = rotationHarness({
    rotatedExpiresAt: new Date(Date.now() + 40).toISOString(),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(workerChannel, rotatableParams);
  await h.rotate();

  await waitFor(() => h.removed.length === 1, "worker removed on expiry");
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "expire"),
    "expire recorded",
  );
  const expire = h.transitions.find((t) => t.methodName === "expire");
  assertEquals(expire?.inputs, { mint: ROTATED_MINT });
});

Deno.test("WorkerGateway: a worker that declared no rotation capability is reported and keeps the predecessor", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  const report = await h.rotate();

  assertEquals(report.rotated, []);
  assertEquals(report.notRotated, [{
    worker: "ci-runner-3",
    reason: "its swamp version cannot take a rotated token",
  }]);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT);
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
});

Deno.test("WorkerGateway: a worker that refuses the successor keeps the predecessor", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(WorkerMethod.rotateToken, () =>
    Promise.reject(
      new RpcError({ code: "token_file_write_failed", message: "read-only" }),
    ));
  await enroll(workerChannel, rotatableParams);

  const report = await h.rotate();

  assertEquals(report.notRotated, [{
    worker: "ci-runner-3",
    reason: "refused (token_file_write_failed)",
  }]);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT);
});

Deno.test("WorkerGateway: an unacknowledged delivery is never re-stamped, and enrollments proceed meanwhile", async () => {
  const h = rotationHarness({ rotationDeliveryTimeoutMs: 200 });
  const first = connectWorkerSocket(h.gateway);
  const delivery = Promise.withResolvers<void>();
  first.workerChannel.register(WorkerMethod.rotateToken, async () => {
    delivery.resolve();
    await new Promise(() => {});
  });
  await enroll(first.workerChannel, rotatableParams);

  const rotating = h.rotate();
  await delivery.promise;
  const other = connectWorkerSocket(h.gateway);
  await enroll(other.workerChannel, {
    ...rotatableParams,
    token: "other.s3cret",
    instanceUuid: "uuid-2",
  });
  const report = await rotating;

  assertEquals(report.rotated, []);
  assertEquals(report.notRotated, [{
    worker: "ci-runner-3",
    reason: "no acknowledgement",
  }]);
  assertEquals(
    h.gateway.boundTokens().find((t) => t.tokenName === "ci-runner-3")
      ?.tokenCreatedAt,
    BASE_MINT,
  );
});

Deno.test("WorkerGateway: a straggler's expiry clears the predecessor instead of expiring the token", async () => {
  const h = rotationHarness({
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 60).toISOString()),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await h.rotate();

  await waitFor(() => h.removed.length === 1, "straggler removed on expiry");
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "expire"),
    "expire recorded",
  );
  const expire = h.transitions.find((t) => t.methodName === "expire");
  assertEquals(expire?.inputs, { mint: BASE_MINT });
});

Deno.test("WorkerGateway: a shortened rotation cuts an unrotated worker off at the clamped deadline", async () => {
  const clamped = new Date(Date.now() + 40).toISOString();
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 60_000).toISOString()),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  record = {
    ...record,
    createdAt: ROTATED_MINT,
    expiresAt: clamped,
    secretKey: "worker-rotated-token-ci-runner-3-1",
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: clamped,
      secretKey: "worker-token-ci-runner-3",
    },
  };
  await h.gateway.rotateToken("ci-runner-3", { durationMs: 40 });

  await waitFor(() => h.removed.length === 1, "removed at the clamp");
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "expire"),
    "expire recorded",
  );
  const expire = h.transitions.find((t) => t.methodName === "expire");
  assertEquals(expire?.inputs, { mint: BASE_MINT });
});

Deno.test("WorkerGateway: an acknowledgement never moves a worker back to an older rotation", async () => {
  const mintA = "2026-02-01T00:00:00.000Z";
  const mintB = "2026-03-01T00:00:00.000Z";
  const rotatedTo = (createdAt: string): EnrollmentToken => ({
    ...mintRecord("ci-runner-3", createdAt),
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-token-ci-runner-3",
    },
  });
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  workerChannel.register(WorkerMethod.rotateToken, async () => {
    calls++;
    if (calls === 1) await release.promise;
    return { persisted: true };
  });
  await enroll(workerChannel, rotatableParams);

  record = rotatedTo(mintA);
  const slow = h.gateway.rotateToken("ci-runner-3");
  await waitFor(() => calls === 1, "first delivery started");
  record = rotatedTo(mintB);
  await h.gateway.rotateToken("ci-runner-3");
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, mintB);

  release.resolve();
  const report = await slow;
  assertEquals(report.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, mintB);
});

Deno.test("WorkerGateway: a machine that redeemed the predecessor enrolls on it and keeps its deadline", async () => {
  const predecessorExpiresAt = new Date(Date.now() + 40).toISOString();
  const h = rotationHarness({
    initial: {
      ...mintRecord("ci-runner-3", ROTATED_MINT),
      bindings: [{
        machineId: "machine-1",
        enrolledAt: BASE_MINT,
        mint: BASE_MINT,
      }],
      predecessor: {
        createdAt: BASE_MINT,
        expiresAt: predecessorExpiresAt,
        secretKey: "worker-token-ci-runner-3",
      },
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, rotatableParams);

  assertEquals(h.gateway.boundTokens(), [{
    tokenName: "ci-runner-3",
    tokenCreatedAt: BASE_MINT,
  }]);
  await waitFor(() => h.removed.length === 1, "removed at predecessor expiry");
});

Deno.test("WorkerGateway: rotateToken without a secret reader refuses before rotating", async () => {
  const h = createHarness();
  await assertRejects(
    () => h.gateway.rotateToken("ci-runner-3"),
    Error,
    "cannot read enrollment token secrets",
  );
  assertEquals(h.transitions.filter((t) => t.methodName === "rotate"), []);
});

Deno.test("WorkerGateway: a second rotation reports a worker still on the retired token as about to be cut off", async () => {
  const mintA = "2026-02-01T00:00:00.000Z";
  const mintB = "2026-03-01T00:00:00.000Z";
  const binding = { machineId: "machine-1", enrolledAt: BASE_MINT };
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);

  record = {
    ...mintRecord("ci-runner-3", mintA),
    bindings: [{ ...binding, mint: BASE_MINT }],
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-token-ci-runner-3",
    },
  };
  const first = await h.gateway.rotateToken("ci-runner-3");
  assertEquals(first.notRotated, [{
    worker: "ci-runner-3",
    reason: "its swamp version cannot take a rotated token",
  }]);

  record = {
    ...mintRecord("ci-runner-3", mintB),
    bindings: [{ ...binding, mint: BASE_MINT }],
    predecessor: {
      createdAt: mintA,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-rotated-token-ci-runner-3-1",
    },
  };
  const second = await h.gateway.rotateToken("ci-runner-3");
  assertEquals(second.notRotated, [{
    worker: "ci-runner-3",
    reason:
      "its swamp version cannot take a rotated token; its token was retired by this rotation, so it will be disconnected",
  }]);
  assertEquals(second.unconnectedBindings, 0);
  assertEquals(second.retiredBindings, 0);
});

Deno.test("WorkerGateway: a worker in its grace window is reported once, not again as an unconnected binding", async () => {
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    graceWindowMs: 60_000,
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, rotatableParams);
  dropSocket();
  await waitFor(() => h.disconnected.length === 1, "worker disconnected");

  record = {
    ...mintRecord("ci-runner-3", ROTATED_MINT),
    bindings: [{
      machineId: "machine-1",
      enrolledAt: BASE_MINT,
      mint: BASE_MINT,
    }],
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-token-ci-runner-3",
    },
  };
  const report = await h.gateway.rotateToken("ci-runner-3");

  assertEquals(report.notRotated, [{
    worker: "ci-runner-3",
    reason: "disconnected",
  }]);
  assertEquals(report.unconnectedBindings, 0);
  assertEquals(report.retiredBindings, 0);
});

Deno.test("WorkerGateway: a secret that cannot be read after the rotation lands points at reveal, without the vault's detail", async () => {
  const h = createHarness({
    readTokenSecret: () =>
      Promise.reject(new Error("readfile '/srv/repo/.swamp/_control/x'")),
  });
  const error = await assertRejects(
    () => h.gateway.rotateToken("ci-runner-3"),
    Error,
    "swamp worker token reveal ci-runner-3",
  );
  assertEquals(error.message.includes("/srv/repo"), false);
  assertEquals(
    h.transitions.filter((t) => t.methodName === "rotate").length,
    1,
  );
});

Deno.test("WorkerGateway: a worker that took both rotations is not counted as holding a retired token", async () => {
  const mintA = "2026-02-01T00:00:00.000Z";
  const mintB = "2026-03-01T00:00:00.000Z";
  // neither machine saved a rotation, so both bindings stay on the first mint
  const bindings = [
    { machineId: "machine-1", enrolledAt: BASE_MINT, mint: BASE_MINT },
    { machineId: "machine-2", enrolledAt: BASE_MINT, mint: BASE_MINT },
  ];
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(workerChannel, rotatableParams);

  record = {
    ...mintRecord("ci-runner-3", mintA),
    bindings,
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-token-ci-runner-3",
    },
  };
  const first = await h.gateway.rotateToken("ci-runner-3");
  assertEquals(first.unconnectedBindings, 1);
  assertEquals(first.retiredBindings, 0);

  record = {
    ...mintRecord("ci-runner-3", mintB),
    bindings,
    predecessor: {
      createdAt: mintA,
      expiresAt: "2099-01-01T00:00:00.000Z",
      secretKey: "worker-rotated-token-ci-runner-3-1",
    },
  };
  const second = await h.gateway.rotateToken("ci-runner-3");

  assertEquals(second.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(second.notRotated, []);
  assertEquals(second.unconnectedBindings, 0);
  assertEquals(second.retiredBindings, 1);
});

Deno.test("serializeTokenWrite: a token write from inside a running transition runs without queueing behind it", async () => {
  const { gateway } = createHarness();
  const result = await gateway.serializeTokenWrite(() =>
    gateway.serializeTokenWrite(() => Promise.resolve("inner ran"))
  );
  assertEquals(result, "inner ran");
  await gateway.settled();
});

Deno.test("serializeTokenWrite: a write from outside waits for the transition in flight", async () => {
  const { gateway } = createHarness();
  const hold = Promise.withResolvers<void>();
  let heldRunning = false;
  let ranWhileHeld: boolean | undefined;
  const held = gateway.serializeTokenWrite(async () => {
    heldRunning = true;
    await hold.promise;
    heldRunning = false;
  });
  await waitFor(() => heldRunning, "the held transition to start");
  const outside = gateway.serializeTokenWrite(() => {
    ranWhileHeld = heldRunning;
    return Promise.resolve();
  });
  hold.resolve();
  await Promise.all([held, outside]);
  assertEquals(ranWhileHeld, false);
});

Deno.test("serializeTokenWrite: work a transition started that outlives it queues instead of skipping the tail", async () => {
  const { gateway } = createHarness();
  const outlive = Promise.withResolvers<void>();
  let calledBack = false;
  let escaped: Promise<void> | undefined;
  let ranWhileHeld: boolean | undefined;
  let heldRunning = false;
  await gateway.serializeTokenWrite(() => {
    escaped = outlive.promise.then(() => {
      const write = gateway.serializeTokenWrite(() => {
        ranWhileHeld = heldRunning;
        return Promise.resolve();
      });
      calledBack = true;
      return write;
    });
    return Promise.resolve();
  });
  const hold = Promise.withResolvers<void>();
  const held = gateway.serializeTokenWrite(async () => {
    heldRunning = true;
    await hold.promise;
    heldRunning = false;
  });
  await waitFor(() => heldRunning, "the held transition to start");
  outlive.resolve();
  await waitFor(() => calledBack, "the outliving work to ask for a turn");
  hold.resolve();
  await Promise.all([held, escaped]);
  assertEquals(ranWhileHeld, false);
});

function checkpointingRepoContext(
  checkpointOpenUnit: () => Promise<string>,
): RepositoryContext {
  return { commitLog: { checkpointOpenUnit } } as unknown as RepositoryContext;
}

Deno.test("orderTokenMethodRun: commits the run's open unit before the next turn starts", async () => {
  const order: string[] = [];
  const { gateway } = createHarness({
    repoContext: checkpointingRepoContext(() => {
      order.push("commit");
      return Promise.resolve("committed");
    }),
  });
  const run = gateway.orderTokenMethodRun(() => {
    order.push("write");
    return Promise.resolve("rotated");
  });
  const next = gateway.serializeTokenWrite(() => {
    order.push("next turn");
    return Promise.resolve();
  });
  assertEquals(await run, "rotated");
  await next;
  assertEquals(order, ["write", "commit", "next turn"]);
});

Deno.test("orderTokenMethodRun: a commit that throws after the write still returns the run's result", async () => {
  let writes = 0;
  const { gateway } = createHarness({
    repoContext: checkpointingRepoContext(() =>
      Promise.reject(new Error("commit store unavailable"))
    ),
  });
  const result = await gateway.orderTokenMethodRun(() => {
    writes++;
    return Promise.resolve("revoked");
  });
  assertEquals(result, "revoked");
  assertEquals(writes, 1);
  await gateway.settled();
});

Deno.test("orderTokenMethodRun: a run that throws after writing still commits inside its turn", async () => {
  const order: string[] = [];
  const { gateway } = createHarness({
    repoContext: checkpointingRepoContext(() => {
      order.push("commit");
      return Promise.resolve("committed");
    }),
  });
  const run = gateway.orderTokenMethodRun(() => {
    order.push("write");
    return Promise.reject(new Error("output validation failed"));
  });
  const next = gateway.serializeTokenWrite(() => {
    order.push("next turn");
    return Promise.resolve();
  });
  await assertRejects(() => run, Error, "output validation failed");
  await next;
  assertEquals(order, ["write", "commit", "next turn"]);
});

const SECOND_MINT = "2026-03-01T00:00:00.000Z";

function rotatedFrom(
  previous: EnrollmentToken,
  createdAt: string,
): EnrollmentToken {
  return {
    ...previous,
    createdAt,
    secretKey: `worker-rotated-token-ci-runner-3-${Date.parse(createdAt)}`,
    predecessor: {
      createdAt: previous.createdAt,
      expiresAt: previous.expiresAt,
      secretKey: previous.secretKey,
    },
  };
}

/** a worker enrolled on BASE_MINT whose token is then rotated past the gateway */
function outOfBandHarness(overrides?: Partial<WorkerGatewayOptions>) {
  const state = { record: mintRecord("ci-runner-3", BASE_MINT) };
  let definitionLookups = 0;
  const h = createHarness({
    readTokenRecord: () => Promise.resolve(state.record),
    readTokenSecret: (_vault, secretKey) =>
      Promise.resolve(`secret-for-${secretKey}`),
    findTokenDefinitionId: (name) => {
      definitionLookups++;
      return Promise.resolve(`def-${name}`);
    },
    ...overrides,
  });
  return {
    ...h,
    state,
    definitionLookups: () => definitionLookups,
    deliver: () => h.gateway.deliverCurrentMint("ci-runner-3", state.record),
  };
}

Deno.test("WorkerGateway: deliverCurrentMint hands a predecessor-mint worker the successor and re-stamps it", async () => {
  const h = outOfBandHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const delivered: unknown[] = [];
  workerChannel.register(WorkerMethod.rotateToken, (params) => {
    delivered.push(params);
    return Promise.resolve({ persisted: true });
  });
  await enroll(workerChannel, rotatableParams);
  h.state.record = rotatedFrom(h.state.record, ROTATED_MINT);

  const report = await h.deliver();

  const token = `ci-runner-3.secret-for-${h.state.record.secretKey}`;
  assertEquals(report?.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(delivered, [{
    token,
    expiresAtMs: Date.parse(h.state.record.expiresAt),
    mintMs: Date.parse(ROTATED_MINT),
  }]);
  assertEquals(h.gateway.boundTokens(), [{
    tokenName: "ci-runner-3",
    tokenCreatedAt: ROTATED_MINT,
  }]);
  const rebinds = h.transitions.filter((t) => t.methodName === "rebind");
  assertEquals(rebinds.map((t) => t.inputs), [{
    machineIds: ["machine-1"],
    mint: ROTATED_MINT,
  }]);
  assertEquals(h.transitions.some((t) => t.methodName === "rotate"), false);
});

Deno.test("WorkerGateway: deliverCurrentMint never hands the secret to a worker on a mint other than the predecessor", async () => {
  const cases: [string, (base: EnrollmentToken) => EnrollmentToken][] = [
    [
      "rotated twice",
      (base) => rotatedFrom(rotatedFrom(base, ROTATED_MINT), SECOND_MINT),
    ],
    [
      "revoked, re-minted and rotated",
      (base) => rotatedFrom(mintRecord(base.name, ROTATED_MINT), SECOND_MINT),
    ],
    ["revoked and re-minted", (base) => mintRecord(base.name, ROTATED_MINT)],
    [
      "revoked after the rotation",
      (base) => ({ ...rotatedFrom(base, ROTATED_MINT), state: "revoked" }),
    ],
    [
      "rotated with a lapsed predecessor",
      (base) => {
        const rotated = rotatedFrom(base, ROTATED_MINT);
        return {
          ...rotated,
          predecessor: {
            ...rotated.predecessor!,
            expiresAt: "2026-01-02T00:00:00.000Z",
          },
        };
      },
    ],
    ["not rotated", (base) => base],
  ];
  for (const [label, change] of cases) {
    const h = outOfBandHarness();
    const { workerChannel } = connectWorkerSocket(h.gateway);
    let calls = 0;
    workerChannel.register(WorkerMethod.rotateToken, () => {
      calls++;
      return Promise.resolve({ persisted: true });
    });
    await enroll(workerChannel, rotatableParams);
    const lookupsAfterEnroll = h.definitionLookups();
    h.state.record = change(h.state.record);

    assertEquals(await h.deliver(), null, label);
    assertEquals(calls, 0, label);
    assertEquals(h.definitionLookups(), lookupsAfterEnroll, label);
    assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT, label);
  }
});

Deno.test("WorkerGateway: deliverCurrentMint does nothing without a secret reader", async () => {
  const h = outOfBandHarness({ readTokenSecret: undefined });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel, rotatableParams);
  h.state.record = rotatedFrom(h.state.record, ROTATED_MINT);

  assertEquals(await h.deliver(), null);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT);
});

Deno.test("WorkerGateway: deliverCurrentMint offers a refused mint once, then skips the worker without a transition", async () => {
  const h = outOfBandHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  h.state.record = rotatedFrom(h.state.record, ROTATED_MINT);

  const first = await h.deliver();
  assertEquals(first?.notRotated, [{
    worker: "ci-runner-3",
    reason: "its swamp version cannot take a rotated token",
  }]);
  const lookups = h.definitionLookups();

  assertEquals(await h.deliver(), null);
  assertEquals(h.definitionLookups(), lookups);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT);
});

Deno.test("WorkerGateway: deliverCurrentMint retries a worker that did not acknowledge", async () => {
  const h = outOfBandHarness({ rotationDeliveryTimeoutMs: 50 });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  let calls = 0;
  workerChannel.register(WorkerMethod.rotateToken, async () => {
    calls++;
    if (calls === 1) await new Promise(() => {});
    return { persisted: true };
  });
  await enroll(workerChannel, rotatableParams);
  h.state.record = rotatedFrom(h.state.record, ROTATED_MINT);

  const first = await h.deliver();
  assertEquals(first?.notRotated, [{
    worker: "ci-runner-3",
    reason: "no acknowledgement",
  }]);
  const second = await h.deliver();

  assertEquals(second?.rotated, [{ worker: "ci-runner-3", persisted: true }]);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, ROTATED_MINT);
});

Deno.test("WorkerGateway: deliverCurrentMint skips a worker a --server rotation is still delivering to", async () => {
  const h = rotationHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  workerChannel.register(WorkerMethod.rotateToken, async () => {
    calls++;
    reached.resolve();
    await release.promise;
    return { persisted: true };
  });
  await enroll(workerChannel, rotatableParams);

  const rotating = h.rotate();
  await reached.promise;
  const observed = rotatedFrom(
    mintRecord("ci-runner-3", BASE_MINT),
    ROTATED_MINT,
  );
  const background = await h.gateway.deliverCurrentMint(
    "ci-runner-3",
    observed,
  );
  release.resolve();
  const report = await rotating;

  assertEquals(background, null);
  assertEquals(calls, 1);
  assertEquals(report.rotated, [{ worker: "ci-runner-3", persisted: true }]);
});

// The harness stubs never leave the microtask queue, so a zero-delay timer is
// not a wait: it is a boundary after which everything they queued has run.
function macrotaskBoundary(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function workerStatuses(h: Harness, worker: string): unknown[] {
  return h.transitions.filter((t) =>
    t.methodName === "set_status" &&
    t.definitionName === workerDefinitionName(worker)
  ).map((t) => t.inputs.status);
}

type RecordedInput = Parameters<
  NonNullable<WorkerGatewayOptions["runModelMethod"]>
>[0];

function createGatedHarness(
  overrides?: Partial<WorkerGatewayOptions>,
): Harness & {
  hold: (match: (input: RecordedInput) => boolean) => void;
  release: () => void;
  /** opens every hold made so far, including replaced ones */
  releaseAll: () => void;
  reached: () => number;
} {
  const opens: (() => void)[] = [];
  let gate:
    | { match: (input: RecordedInput) => boolean; promise: Promise<void> }
    | null = null;
  let open = () => {};
  let reached = 0;
  const h: Harness = createHarness({
    ...overrides,
    runModelMethod: async (input) => {
      const held = gate;
      if (held !== null && held.match(input)) {
        reached++;
        await held.promise;
      }
      h.transitions.push(input);
    },
  });
  return {
    ...h,
    hold: (match) => {
      const promise = new Promise<void>((resolve) => {
        open = () => {
          gate = null;
          resolve();
        };
        opens.push(open);
      });
      gate = { match, promise };
    },
    release: () => open(),
    releaseAll: () => opens.forEach((release) => release()),
    reached: () => reached,
  };
}

const heldStatus = (worker: string, status: string) =>
(
  input: RecordedInput,
) =>
  input.methodName === "set_status" &&
  input.definitionName === workerDefinitionName(worker) &&
  input.inputs.status === status;

const otherRunner = {
  ...enrollParams,
  token: "other-runner.s3cret",
  instanceUuid: "uuid-2",
  machineId: "machine-2",
};

function answerDispatches(channel: RpcChannel): string[] {
  const received: string[] = [];
  channel.register(WorkerMethod.dispatch, (params) => {
    received.push((params as { dispatchId: string }).dispatchId);
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  return received;
}

Deno.test("WorkerGateway: a dispatch to an idle worker is sent while another worker's enrollment holds the tail (swamp-club#3988)", async () => {
  const h = createGatedHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  const received = answerDispatches(a.workerChannel);

  h.hold((input) => input.methodName === "enroll");
  const b = connectWorkerSocket(h.gateway);
  const pendingEnroll = enroll(b.workerChannel, otherRunner);
  await waitFor(() => h.reached() === 1, "the other worker's enroll held");

  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(
    () => received.length === 1,
    "the dispatch sent with the tail held",
  );
  assertEquals(workerStatuses(h, "ci-runner-3")[0], "busy");

  h.release();
  assertEquals((await dispatched).status, "success");
  await pendingEnroll;
});

Deno.test("WorkerGateway: a drain during a held busy write lands after it", async () => {
  const h = createGatedHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  answerDispatches(a.workerChannel);

  h.hold(heldStatus("ci-runner-3", "busy"));
  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(() => h.reached() === 1, "the busy write held");
  const drained = a.workerChannel.call(RemoteMethod.drain, {});
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "draining",
    "the worker draining in memory",
  );
  await macrotaskBoundary();

  h.release();
  await drained;
  await dispatched;
  assertEquals(workerStatuses(h, "ci-runner-3"), ["busy", "draining"]);
});

Deno.test("WorkerGateway: verifyOnEnroll — a drain while a passed probe's write is queued keeps the worker draining", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const probe = Promise.withResolvers<{ ok: boolean }>();
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createGatedHarness({
    verifyOnEnroll: true,
    verifyWorker: () => probe.promise,
    onWorkerEnrolled: (w) => enrolled.push(w),
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const a = connectWorkerSocket(h.gateway);
  a.workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(a.workerChannel, rotatableParams);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");

  h.hold((input) =>
    input.methodName === "set_status" &&
    input.definitionName === workerDefinitionName("ci-runner-3") &&
    input.inputs.tokenCreatedAt !== undefined
  );
  record = mintRecord("ci-runner-3", ROTATED_MINT);
  const rotated = h.gateway.rotateToken("ci-runner-3");
  await waitFor(() => h.reached() === 1, "the re-stamp held");
  probe.resolve({ ok: true });
  await macrotaskBoundary();
  const drained = a.workerChannel.call(RemoteMethod.drain, {});
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "draining",
    "the worker draining in memory",
  );
  await macrotaskBoundary();

  h.release();
  await drained;
  await rotated;
  await h.gateway.settled();
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "draining");
  assertEquals(enrolled.length, 0);
  assertEquals(h.idle.length, 0);
  const statuses = workerStatuses(h, "ci-runner-3");
  assertEquals(statuses.includes("idle"), false);
  assertEquals(statuses.at(-1), "draining");
  const refused = await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams()),
    WorkerNotDispatchableError,
  );
  assertEquals(refused.reason, "draining");
});

Deno.test("WorkerGateway: verifyOnEnroll — a disconnect while a passed probe's write is queued is not followed by an idle record", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const probe = Promise.withResolvers<{ ok: boolean }>();
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createGatedHarness({
    verifyOnEnroll: true,
    verifyWorker: () => probe.promise,
    onWorkerEnrolled: (w) => enrolled.push(w),
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("s"),
  });
  const a = connectWorkerSocket(h.gateway);
  a.workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  await enroll(a.workerChannel, rotatableParams);

  h.hold((input) =>
    input.methodName === "set_status" &&
    input.definitionName === workerDefinitionName("ci-runner-3") &&
    input.inputs.tokenCreatedAt !== undefined
  );
  record = mintRecord("ci-runner-3", ROTATED_MINT);
  const rotated = h.gateway.rotateToken("ci-runner-3");
  await waitFor(() => h.reached() === 1, "the re-stamp held");
  probe.resolve({ ok: true });
  await macrotaskBoundary();
  a.dropSocket();
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.connected === false,
    "the worker disconnected in memory",
  );

  h.release();
  await rotated;
  await h.gateway.settled();
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "unverified");
  assertEquals(enrolled.length, 0);
  assertEquals(h.idle.length, 0);
  const statuses = workerStatuses(h, "ci-runner-3");
  assertEquals(statuses.includes("idle"), false);
  assertEquals(statuses.at(-1), "disconnected");
});

Deno.test("WorkerGateway: verifyOnEnroll — a drain during a passed probe's idle write keeps the worker draining", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const probe = Promise.withResolvers<{ ok: boolean }>();
  const h = createGatedHarness({
    verifyOnEnroll: true,
    verifyWorker: () => probe.promise,
    onWorkerEnrolled: (w) => enrolled.push(w),
  });
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);

  h.hold(heldStatus("ci-runner-3", "idle"));
  probe.resolve({ ok: true });
  await waitFor(() => h.reached() === 1, "the idle write held");
  const drained = a.workerChannel.call(RemoteMethod.drain, {});
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.status === "draining",
    "the worker draining in memory",
  );
  await macrotaskBoundary();

  h.release();
  await drained;
  await h.gateway.settled();
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "draining");
  assertEquals(enrolled.length, 0);
  assertEquals(h.idle.length, 0);
  assertEquals(workerStatuses(h, "ci-runner-3").at(-1), "draining");
});

Deno.test("WorkerGateway: verifyOnEnroll — a passed probe whose idle write fails leaves the worker unverified", async () => {
  const enrolled: WorkerSnapshot[] = [];
  const h: Harness = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => Promise.resolve({ ok: true }),
    onWorkerEnrolled: (w) => enrolled.push(w),
    runModelMethod: (input) => {
      if (input.methodName === "set_status" && input.inputs.status === "idle") {
        return Promise.reject(new Error("datastore offline"));
      }
      h.transitions.push(input);
      return Promise.resolve();
    },
  });
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason !== undefined,
    "the failed idle write seen",
  );
  await h.gateway.settled();

  const worker = h.gateway.worker("ci-runner-3");
  assertEquals(worker?.status, "unverified");
  assertStringIncludes(worker?.verifyFailureReason ?? "", "datastore offline");
  assertEquals(enrolled.length, 0);
  assertEquals(h.idle.length, 0);
  assertEquals(workerStatuses(h, "ci-runner-3").at(-1), "unverified");
});

async function assertDrainOutlastsFailedProbe(
  settle: (
    probe: PromiseWithResolvers<{ ok: boolean; failureReason?: string }>,
  ) => void,
  reason: string,
): Promise<void> {
  const probe = Promise.withResolvers<
    { ok: boolean; failureReason?: string }
  >();
  const h = createHarness({
    verifyOnEnroll: true,
    verifyWorker: () => probe.promise,
  });
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  await a.workerChannel.call(RemoteMethod.drain, {});
  assertEquals(workerStatuses(h, "ci-runner-3").at(-1), "draining");

  settle(probe);
  await waitFor(
    () => h.gateway.worker("ci-runner-3")?.verifyFailureReason === reason,
    "the probe failure seen",
  );
  await h.gateway.settled();
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "draining");
  assertEquals(workerStatuses(h, "ci-runner-3").at(-1), "draining");
}

Deno.test("WorkerGateway: verifyOnEnroll — a probe that fails after a drain leaves the record draining", async () => {
  await assertDrainOutlastsFailedProbe(
    (probe) => probe.resolve({ ok: false, failureReason: "data plane broken" }),
    "data plane broken",
  );
});

Deno.test("WorkerGateway: verifyOnEnroll — a probe that errors after a drain leaves the record draining", async () => {
  await assertDrainOutlastsFailedProbe(
    (probe) => probe.reject(new Error("dispatch timeout")),
    "dispatch timeout",
  );
});

Deno.test("WorkerGateway: a revoke during a held busy write records the disconnect after it", async () => {
  const h = createGatedHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  answerDispatches(a.workerChannel);

  h.hold(heldStatus("ci-runner-3", "busy"));
  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(() => h.reached() === 1, "the busy write held");
  const revoked = h.gateway.revokeToken("ci-runner-3", "revoked");
  await waitFor(
    () => h.gateway.worker("ci-runner-3") === null,
    "the worker removed from the pool",
  );
  await macrotaskBoundary();

  h.release();
  assertEquals(await revoked, ["ci-runner-3"]);
  await assertRejects(() => dispatched, ChannelClosedError);
  assertEquals(workerStatuses(h, "ci-runner-3"), ["busy", "disconnected"]);
});

Deno.test("WorkerGateway: a socket close during a held busy write records the disconnect after it", async () => {
  const h = createGatedHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  answerDispatches(a.workerChannel);

  h.hold(heldStatus("ci-runner-3", "busy"));
  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await waitFor(() => h.reached() === 1, "the busy write held");
  a.dropSocket();
  await macrotaskBoundary();

  h.release();
  await assertRejects(() => dispatched, ChannelClosedError);
  await waitFor(
    () => workerStatuses(h, "ci-runner-3").length === 2,
    "the disconnect recorded",
  );
  assertEquals(workerStatuses(h, "ci-runner-3"), ["busy", "disconnected"]);
  await waitFor(() => h.graceExpired.length === 1, "the grace window ended");
});

Deno.test("WorkerGateway: a worker's disconnect is recorded while another worker's enrollment holds the tail", async () => {
  const h = createGatedHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);

  h.hold((input) => input.methodName === "enroll");
  const b = connectWorkerSocket(h.gateway);
  const pendingEnroll = enroll(b.workerChannel, otherRunner);
  await waitFor(() => h.reached() === 1, "the other worker's enroll held");

  a.dropSocket();
  await waitFor(
    () => workerStatuses(h, "ci-runner-3").includes("disconnected"),
    "the disconnect recorded with the tail held",
  );

  h.release();
  await pendingEnroll;
  await waitFor(() => h.graceExpired.length === 1, "the grace window ended");
});

Deno.test("WorkerGateway: a reconnect's status write lands after the worker's held disconnect", async () => {
  let maxEnrollmentReads = 0;
  const h = createGatedHarness({
    graceWindowMs: 60_000,
    readTokenMaxEnrollments: (_name, record) => {
      maxEnrollmentReads++;
      return Promise.resolve(record.maxEnrollments);
    },
  });
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);

  h.hold(heldStatus("ci-runner-3", "disconnected"));
  a.dropSocket();
  await waitFor(() => h.reached() === 1, "the disconnect write held");
  const again = connectWorkerSocket(h.gateway);
  const reconnected = enroll(again.workerChannel);
  await waitFor(
    () => maxEnrollmentReads === 2,
    "the reconnect reached its status write",
  );
  await macrotaskBoundary();

  h.release();
  await reconnected;
  assertEquals(workerStatuses(h, "ci-runner-3"), ["disconnected", "idle"]);
});

interface PrecheckHarness extends Harness {
  ensured: { name: string; transitionsBefore: number }[];
  secretReads: () => number;
  secretPurposes: string[];
}

function createPrecheckHarness(options?: {
  holdEnsureFor?: string;
  holdSecrets?: Promise<void>;
  overrides?: Partial<WorkerGatewayOptions>;
}): PrecheckHarness & {
  releaseEnsure: () => void;
  ensureReached: () => number;
} {
  const ensured: { name: string; transitionsBefore: number }[] = [];
  let secretReads = 0;
  const secretPurposes: string[] = [];
  let ensureReached = 0;
  let releaseEnsure = () => {};
  const ensureGate = new Promise<void>((resolve) => {
    releaseEnsure = resolve;
  });
  const h = createHarness({
    readTokenSecret: async (_vaultName, _secretKey, purpose) => {
      secretReads++;
      secretPurposes.push(purpose);
      await options?.holdSecrets;
      return "s3cret";
    },
    ensureWorkerDefinition: async (name) => {
      if (name === options?.holdEnsureFor) {
        ensureReached++;
        await ensureGate;
      }
      ensured.push({ name, transitionsBefore: h.transitions.length });
    },
    ...options?.overrides,
  });
  return {
    ...h,
    ensured,
    secretReads: () => secretReads,
    secretPurposes,
    releaseEnsure,
    ensureReached: () => ensureReached,
  };
}

Deno.test("WorkerGateway: an enrollment presenting its token's secret creates its worker definition before its turn (swamp-club#3987)", async () => {
  const h = createPrecheckHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  assertEquals(h.ensured, [{ name: "ci-runner-3", transitionsBefore: 0 }]);
  assertEquals(h.secretPurposes, ["verify"]);

  a.dropSocket();
  const again = connectWorkerSocket(h.gateway);
  await enroll(again.workerChannel);
  assertEquals(h.ensured.length, 1);
  assertEquals(h.secretPurposes, ["verify"]);
  await waitFor(
    () => workerStatuses(h, "ci-runner-3").includes("idle"),
    "the reconnect recorded",
  );
});

Deno.test("WorkerGateway: a held worker definition does not hold another enrollment's turn (swamp-club#3987)", async () => {
  const h = createPrecheckHarness({ holdEnsureFor: "other-runner" });
  const b = connectWorkerSocket(h.gateway);
  const pendingB = enroll(b.workerChannel, otherRunner);
  await waitFor(() => h.ensureReached() === 1, "the definition held");

  const c = connectWorkerSocket(h.gateway);
  const pendingC = enroll(c.workerChannel);
  await waitFor(
    () => h.gateway.worker("ci-runner-3") !== null,
    "another enrollment admitted with the definition held",
  );
  assertEquals(h.gateway.worker("other-runner"), null);

  h.releaseEnsure();
  assertEquals((await pendingC).workerId, "ci-runner-3");
  assertEquals((await pendingB).workerId, "other-runner");
});

Deno.test("WorkerGateway: a request the token would refuse creates no worker definition before its turn", async () => {
  const cases: {
    label: string;
    params?: Record<string, unknown>;
    overrides: Partial<WorkerGatewayOptions>;
  }[] = [
    {
      label: "wrong secret",
      params: { ...enrollParams, token: "ci-runner-3.guess" },
      overrides: {},
    },
    {
      label: "revoked",
      overrides: {
        readTokenRecord: (name) =>
          Promise.resolve({ ...mintRecord(name, BASE_MINT), state: "revoked" }),
      },
    },
    {
      label: "expired",
      overrides: {
        readTokenRecord: (name) =>
          Promise.resolve({
            ...mintRecord(name, BASE_MINT),
            expiresAt: "2026-01-01T00:00:01.000Z",
          }),
      },
    },
    {
      label: "allowance exhausted",
      overrides: {
        readTokenRecord: (name) =>
          Promise.resolve({
            ...mintRecord(name, BASE_MINT),
            bindings: [{ machineId: "machine-9", enrolledAt: BASE_MINT }],
          }),
      },
    },
    {
      label: "no token definition on this node",
      overrides: { findTokenDefinitionId: () => Promise.resolve(null) },
    },
    { label: "no secret reader", overrides: { readTokenSecret: undefined } },
    {
      label: "a label the token binds to another value",
      params: { ...enrollParams, labels: { fleet: "a" } },
      overrides: {
        readTokenRecord: (name) =>
          Promise.resolve({
            ...mintRecord(name, BASE_MINT),
            labels: { fleet: "b" },
          }),
      },
    },
    {
      label: "a reserved label the token does not supply",
      params: { ...enrollParams, labels: { fleet: "a" } },
      overrides: { reservedLabelKeys: ["fleet"] },
    },
  ];
  for (const { label, params, overrides } of cases) {
    const h = createPrecheckHarness({ overrides });
    const a = connectWorkerSocket(h.gateway);
    await enroll(a.workerChannel, params).catch(() => {});
    assertEquals(h.ensured, [], label);
  }
});

Deno.test("WorkerGateway: a socket closed during the pre-check creates no worker definition", async () => {
  let releaseSecrets = () => {};
  const holdSecrets = new Promise<void>((resolve) => {
    releaseSecrets = resolve;
  });
  const h = createPrecheckHarness({ holdSecrets });
  const a = connectWorkerSocket(h.gateway);
  const pending = enroll(a.workerChannel).catch(() => {});
  await waitFor(() => h.secretReads() === 1, "the secret read held");
  a.dropSocket();
  a.workerChannel.close("worker gave up");
  releaseSecrets();
  await pending;
  await macrotaskBoundary();
  await h.gateway.settled();
  assertEquals(h.ensured, []);
  assertEquals(h.gateway.worker("ci-runner-3"), null);
});

Deno.test("WorkerGateway: enrollment pre-checks are bounded, and one beyond the bound enrolls without one", async () => {
  let releaseSecrets = () => {};
  const holdSecrets = new Promise<void>((resolve) => {
    releaseSecrets = resolve;
  });
  const h = createPrecheckHarness({ holdSecrets });
  const names = ["t1", "t2", "t3", "t4", "t5"];
  const pending = names.map((name, i) =>
    enroll(connectWorkerSocket(h.gateway).workerChannel, {
      ...enrollParams,
      token: `${name}.s3cret`,
      instanceUuid: `uuid-${i}`,
      machineId: `machine-${i}`,
    })
  );
  await waitFor(
    () => names.some((name) => h.gateway.worker(name) !== null),
    "an enrollment past the bound admitted",
  );
  assertEquals(h.secretReads(), MAX_ENROLLMENT_PRECHECKS);
  const admitted = names.filter((name) => h.gateway.worker(name) !== null);
  assertEquals(admitted.length, 1);

  releaseSecrets();
  await Promise.all(pending);
  assertEquals(
    h.ensured.map((e) => e.name).sort(),
    names.filter((name) => name !== admitted[0]),
  );
});

Deno.test("WorkerGateway: a failed pre-check warns and the enrollment's turn still admits the worker", async () => {
  const h = createPrecheckHarness({
    overrides: {
      ensureWorkerDefinition: () =>
        Promise.reject(new Error("unit refused the save")),
    },
  });
  const a = connectWorkerSocket(h.gateway);
  const logs = await capturingGatewayLogs(async () => {
    const result = await enroll(a.workerChannel);
    assertEquals(result.workerId, "ci-runner-3");
  });
  const warnings = logs.filter((l) =>
    l.level === "warning" && l.message.includes("pre-check")
  );
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0].message, "unit refused the save");
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["redeem", "enroll"],
  );
});

function createAdmissionHeldHarness(): Harness & {
  holdAdmission: () => void;
  releaseAdmission: () => void;
  admissionsHeld: () => number;
} {
  let gate: Promise<void> | null = null;
  let open = () => {};
  let held = 0;
  const h = createHarness({
    graceWindowMs: 60_000,
    readTokenExpiresAt: async () => {
      if (gate !== null) {
        held++;
        await gate;
      }
      return null;
    },
  });
  return {
    ...h,
    holdAdmission: () => {
      gate = new Promise<void>((resolve) => {
        open = () => {
          gate = null;
          resolve();
        };
      });
    },
    releaseAdmission: () => open(),
    admissionsHeld: () => held,
  };
}

Deno.test("WorkerGateway: a dispatch to a reconnecting worker is sent only once the reconnect has wired its channel", async () => {
  const h = createAdmissionHeldHarness();
  const a = connectWorkerSocket(h.gateway);
  await enroll(a.workerChannel);
  a.dropSocket();

  h.holdAdmission();
  const again = connectWorkerSocket(h.gateway);
  const received = answerDispatches(again.workerChannel);
  const reconnected = enroll(again.workerChannel);
  await waitFor(() => h.admissionsHeld() === 1, "the reconnect mid-admission");
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);

  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await macrotaskBoundary();
  assertEquals(received, []);

  h.releaseAdmission();
  await reconnected;
  assertEquals((await dispatched).status, "success");
  assertEquals(received, ["d-1"]);
});

Deno.test("WorkerGateway: a dispatch to a worker still being admitted is sent only once it is wired", async () => {
  const h = createAdmissionHeldHarness();
  h.holdAdmission();
  const a = connectWorkerSocket(h.gateway);
  const received = answerDispatches(a.workerChannel);
  const enrolled = enroll(a.workerChannel);
  await waitFor(() => h.admissionsHeld() === 1, "the worker mid-admission");
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");

  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await macrotaskBoundary();
  assertEquals(received, []);

  h.releaseAdmission();
  await enrolled;
  assertEquals((await dispatched).status, "success");
  assertEquals(received, ["d-1"]);
});

Deno.test("WorkerGateway: a dispatch refused for an unrecorded busy write wakes no waiters and writes no idle", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  const idleBefore = h.idle.length;
  const writesBefore = h.transitions.length;

  h.failOn.add("set_status");
  await assertRejects(
    () => h.gateway.dispatch("ci-runner-3", dispatchParams("d-1")),
    WorkerNotDispatchableError,
  );
  assertEquals(h.idle.length, idleBefore);
  assertEquals(h.transitions.length, writesBefore);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, []);
});

Deno.test("WorkerGateway: dispose clears an armed grace window and token expiry", async () => {
  const h = createHarness({
    graceWindowMs: 60_000,
    readTokenExpiresAt: () =>
      Promise.resolve(new Date(Date.now() + 60_000).toISOString()),
  });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  dropSocket();
  await h.gateway.settled();
  assertEquals(h.gateway.pendingGraceWindows, 1);
  assertEquals(h.gateway.pendingExpiryTimers, 1);

  h.gateway.dispose();
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.gateway.pendingExpiryTimers, 0);
});

Deno.test("WorkerGateway: a socket closing after shutdown departures opens no grace window", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const { workerChannel, dropSocket } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await h.gateway.recordShutdownDepartures();
  const written = h.transitions.length;

  dropSocket();
  await h.gateway.settled();
  assertEquals(h.gateway.pendingGraceWindows, 0);
  assertEquals(h.transitions.length, written);
  assertEquals(h.disconnected.length, 1);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a token expiry due while shutdown waits on the tail records nothing", async () => {
  let pushes = 0;
  let deadlineMs = Number.POSITIVE_INFINITY;
  const h = createHarness({
    readTokenExpiresAt: () => {
      deadlineMs = Date.now() + 200;
      return Promise.resolve(new Date(deadlineMs).toISOString());
    },
    pushWorkerRecords: () => {
      pushes++;
      return Promise.resolve();
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  await enroll(workerChannel);
  await h.gateway.settled();
  const pushesBefore = pushes;
  assertEquals(h.gateway.pendingExpiryTimers, 1);
  const gate = Promise.withResolvers<void>();
  const held = h.gateway.serializeWorkerWrites(() => gate.promise);

  const departures = h.gateway.recordShutdownDepartures();
  await waitFor(() => Date.now() > deadlineMs + 50, "the expiry deadline");
  gate.resolve();
  await held;
  await departures;
  await h.gateway.settled();

  assertEquals(h.transitions.filter((t) => t.methodName === "expire"), []);
  assertEquals(
    h.transitions.filter((t) => t.inputs.status === "disconnected").length,
    1,
  );
  assertEquals(pushes, pushesBefore + 1);
  assertEquals(h.removed.length, 0);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: an enrollment in flight when shutdown starts arms no token expiry", async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = createHarness({
    readTokenExpiresAt: async () => {
      reached.resolve();
      await release.promise;
      return new Date(Date.now() + 60_000).toISOString();
    },
  });
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const enrolling = enroll(workerChannel).catch(() => undefined);
  await reached.promise;

  const departures = h.gateway.recordShutdownDepartures();
  release.resolve();
  await enrolling;
  await departures;
  await h.gateway.settled();

  assertEquals(h.gateway.pendingExpiryTimers, 0);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: enrollment tells the worker its data plane stamps log content references", async () => {
  const h = createHarness();
  const { workerChannel } = connectWorkerSocket(h.gateway);
  const result = await enroll(workerChannel);
  assertEquals(result.capabilities, [
    DataPlaneCapability.contentRef,
    DataPlaneCapability.runModel,
    DataPlaneCapability.writeOnce,
    DataPlaneCapability.maskFiles,
  ]);
});

const isEnrollRun = (input: RecordedInput) => input.methodName === "enroll";

async function heldAdmission() {
  const h = createGatedHarness();
  h.hold(isEnrollRun);
  const worker = connectWorkerSocket(h.gateway);
  const enrolling = enroll(worker.workerChannel).catch((error: unknown) =>
    error
  );
  await waitFor(() => h.reached() === 1, "the admission held");
  return { h, worker, enrolling };
}

Deno.test("WorkerGateway: a held admission does not hold another worker's enrollment (swamp-club#5747)", async () => {
  const { h, enrolling } = await heldAdmission();
  h.hold(() => false);
  const other = connectWorkerSocket(h.gateway);
  assertEquals(
    (await enroll(other.workerChannel, otherRunner)).workerId,
    "other-runner",
  );
  assertEquals(h.gateway.worker("ci-runner-3"), null);
  h.releaseAll();
  await enrolling;
  await h.gateway.settled();
  assertEquals(h.gateway.workers().length, 2);
});

Deno.test("WorkerGateway: revokeToken waits for an admission redeemed before it and cuts the worker off", async () => {
  const { h, worker, enrolling } = await heldAdmission();
  const revoking = h.gateway.revokeToken("ci-runner-3", "revoked");
  await macrotaskBoundary();
  h.releaseAll();
  assertEquals(await revoking, ["ci-runner-3"]);
  assertEquals(h.gateway.workers(), []);
  worker.workerChannel.close("control socket closed");
  await enrolling;
  await h.gateway.settled();
  assertEquals(workerStatuses(h, "ci-runner-3"), ["disconnected"]);
});

Deno.test("WorkerGateway: revokeToken does not wait for another token's admission", async () => {
  const { h, enrolling } = await heldAdmission();
  assertEquals(await h.gateway.revokeToken("other-runner", "revoked"), []);
  h.releaseAll();
  await enrolling;
});

Deno.test("WorkerGateway: serializeWorkerWrites waits for a pending admission, which then is in the pool", async () => {
  const { h, enrolling } = await heldAdmission();
  let held: boolean | undefined;
  const settling = h.gateway.serializeWorkerWrites(() => {
    held = h.gateway.worker("ci-runner-3") !== null;
    return Promise.resolve();
  });
  await macrotaskBoundary();
  assertEquals(held, undefined);
  h.releaseAll();
  await settling;
  assertEquals(held, true);
  await enrolling;
});

Deno.test("WorkerGateway: rotateToken targets a worker whose admission was pending when it began", async () => {
  let record: EnrollmentToken = mintRecord("ci-runner-3", BASE_MINT);
  const h = createGatedHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("next"),
  });
  h.hold(isEnrollRun);
  const worker = connectWorkerSocket(h.gateway);
  worker.workerChannel.register(
    WorkerMethod.rotateToken,
    () => Promise.resolve({ persisted: true }),
  );
  const enrolling = enroll(worker.workerChannel, {
    ...enrollParams,
    capabilities: [WorkerCapability.tokenRotate],
  });
  await waitFor(() => h.reached() === 1, "the admission held");
  record = {
    ...record,
    createdAt: "2026-01-01T00:05:00.000Z",
    secretKey: "next-key",
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: record.expiresAt,
      secretKey: record.secretKey,
    },
  };
  const rotating = h.gateway.rotateToken("ci-runner-3");
  await macrotaskBoundary();
  h.releaseAll();
  await enrolling;
  assertEquals((await rotating).rotated, [{
    worker: "ci-runner-3",
    persisted: true,
  }]);
});

const NEXT_MINT = "2026-01-01T00:05:00.000Z";

function rotatedRecord(
  name: string,
  machineIds: string[],
  maxEnrollments: number,
): EnrollmentToken {
  const record = mintRecord(name, NEXT_MINT);
  return {
    ...record,
    secretKey: "next-key",
    maxEnrollments,
    predecessor: {
      createdAt: BASE_MINT,
      expiresAt: record.expiresAt,
      secretKey: record.secretKey,
    },
    bindings: machineIds.map((machineId) => ({
      machineId,
      enrolledAt: BASE_MINT,
      mint: BASE_MINT,
    })),
  };
}

Deno.test("WorkerGateway: deliverCurrentMint reaches a worker whose admission was pending when it began", async () => {
  const record = rotatedRecord("ci-runner-3", ["machine-1", "machine-2"], 5);
  const h = createGatedHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("next"),
  });
  const join = (n: number) => {
    const { workerChannel } = connectWorkerSocket(h.gateway);
    workerChannel.register(
      WorkerMethod.rotateToken,
      () => Promise.resolve({ persisted: true }),
    );
    return enroll(workerChannel, {
      ...enrollParams,
      instanceUuid: `uuid-${n}`,
      machineId: `machine-${n}`,
      capabilities: [WorkerCapability.tokenRotate],
    });
  };
  await join(1);
  h.hold(isEnrollRun);
  const joining = join(2);
  await waitFor(() => h.reached() === 1, "the second admission held");
  const delivering = h.gateway.deliverCurrentMint("ci-runner-3", record);
  await macrotaskBoundary();
  h.releaseAll();
  await joining;
  assertEquals((await delivering)?.rotated.length, 2);
});

Deno.test("WorkerGateway: a worker that reconnects while its rotation is acknowledged keeps the successor's mint", async () => {
  const record = rotatedRecord("ci-runner-3", ["machine-1"], 1);
  const h = createGatedHarness({
    readTokenRecord: () => Promise.resolve(record),
    readTokenSecret: () => Promise.resolve("next"),
  });
  const params = {
    ...enrollParams,
    capabilities: [WorkerCapability.tokenRotate],
  };
  const { workerChannel } = connectWorkerSocket(h.gateway);
  let reconnecting: Promise<EnrollResult> | undefined;
  let acknowledging = false;
  workerChannel.register(WorkerMethod.rotateToken, async () => {
    h.hold(heldStatus("ci-runner-3", "idle"));
    reconnecting = enroll(
      connectWorkerSocket(h.gateway).workerChannel,
      params,
    );
    await waitFor(() => h.reached() === 1, "the reconnect's record held");
    acknowledging = true;
    return { persisted: true };
  });
  await enroll(workerChannel, params);
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, BASE_MINT);

  const delivering = h.gateway.deliverCurrentMint("ci-runner-3", record);
  // the reconnect closes the old socket, which would lose a later answer
  await waitFor(() => acknowledging, "the worker's acknowledgement");
  await macrotaskBoundary();
  h.releaseAll();
  await delivering;
  await reconnecting;
  assertEquals(h.gateway.boundTokens()[0].tokenCreatedAt, NEXT_MINT);
});

Deno.test("WorkerGateway: an admission still pending at shutdown is refused and joins no pool", async () => {
  const h = createGatedHarness();
  h.hold(isEnrollRun);
  const sockets = Array.from(
    { length: MAX_CONCURRENT_ADMISSIONS + 1 },
    () => connectWorkerSocket(h.gateway),
  );
  const enrolling = sockets.map((socket, i) =>
    enroll(socket.workerChannel, {
      ...enrollParams,
      token: `runner-${i}.s3cret`,
      instanceUuid: `uuid-${i}`,
    }).then(() => "enrolled", (error: unknown) => (error as RpcError).code)
  );
  await waitFor(
    () => h.reached() === MAX_CONCURRENT_ADMISSIONS,
    "every slot taken",
  );
  await macrotaskBoundary();
  assertEquals(h.reached(), MAX_CONCURRENT_ADMISSIONS);
  const departing = h.gateway.recordShutdownDepartures();
  h.releaseAll();
  await departing;
  const answers = await Promise.all(enrolling);
  assertEquals(answers.at(-1), "serve_stopping");
  assertEquals(h.gateway.worker(`runner-${MAX_CONCURRENT_ADMISSIONS}`), null);
});

Deno.test("WorkerGateway: two instances of one worker are admitted in redeem order, and the second is refused", async () => {
  const { h, enrolling } = await heldAdmission();
  const second = connectWorkerSocket(h.gateway);
  const refused = enroll(second.workerChannel, {
    ...enrollParams,
    instanceUuid: "uuid-2",
  }).then(() => null, (error: unknown) => error as RpcError);
  await macrotaskBoundary();
  h.releaseAll();
  assertEquals((await enrolling as EnrollResult).workerId, "ci-runner-3");
  assertEquals((await refused)?.code, "already_connected");
  assertEquals(h.gateway.worker("ci-runner-3")?.instanceUuid, "uuid-1");
});

const busyAware = {
  ...otherRunner,
  capabilities: [WorkerCapability.enrollBusy],
};

Deno.test("WorkerGateway: an enrollment not started in time is refused as busy, spends nothing, and its retry enrolls (swamp-club#5747)", async () => {
  const h = createGatedHarness({ enrollmentWaitMs: 5 });
  h.hold((input) => input.methodName === "redeem");
  const first = connectWorkerSocket(h.gateway);
  const holding = enroll(first.workerChannel);
  await waitFor(() => h.reached() === 1, "the first redeem held");

  const waiting = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () => enroll(waiting.workerChannel, busyAware),
    RpcError,
  );
  assertEquals(error.code, ENROLL_BUSY);
  assertEquals(PERMANENT_ENROLLMENT_ERROR_CODES.has(error.code), false);
  assertEquals(
    ((error.details as { retryAfterMs: number }).retryAfterMs) > 0,
    true,
  );

  h.releaseAll();
  await holding;
  await h.gateway.settled();
  assertEquals(
    h.transitions.filter((t) => t.definitionName === "other-runner"),
    [],
  );
  const retry = connectWorkerSocket(h.gateway);
  assertEquals(
    (await enroll(retry.workerChannel, busyAware)).workerId,
    "other-runner",
  );
});

Deno.test("WorkerGateway: a worker that does not declare enroll.busy keeps waiting past the limit", async () => {
  const h = createGatedHarness({ enrollmentWaitMs: 1 });
  h.hold((input) => input.methodName === "redeem");
  const first = connectWorkerSocket(h.gateway);
  const holding = enroll(first.workerChannel);
  await waitFor(() => h.reached() === 1, "the first redeem held");
  const aware = connectWorkerSocket(h.gateway);
  const old = connectWorkerSocket(h.gateway);
  const oldEnroll = enroll(old.workerChannel, {
    ...otherRunner,
    token: "old-runner.s3cret",
  });
  // the old worker began waiting first, so its limit has passed once this one is refused
  await assertRejects(() => enroll(aware.workerChannel, busyAware), RpcError);
  h.releaseAll();
  await holding;
  assertEquals((await oldEnroll).workerId, "old-runner");
});

Deno.test("WorkerGateway: an enrollment whose admission has started is never refused as busy", async () => {
  const h = createGatedHarness({ enrollmentWaitMs: 50 });
  h.hold(isEnrollRun);
  const busyAwareRunner = {
    ...enrollParams,
    capabilities: [WorkerCapability.enrollBusy],
  };
  const started = connectWorkerSocket(h.gateway);
  const enrolling = enroll(started.workerChannel, busyAwareRunner);
  await waitFor(() => h.reached() === 1, "the admission held");
  // waits on the same worker's key and began later, so the first's limit has passed too
  const second = connectWorkerSocket(h.gateway);
  const error = await assertRejects(
    () =>
      enroll(second.workerChannel, {
        ...busyAwareRunner,
        instanceUuid: "uuid-2",
      }),
    RpcError,
  );
  assertEquals(error.code, ENROLL_BUSY);
  h.releaseAll();
  assertEquals((await enrolling).workerId, "ci-runner-3");
});

Deno.test("WorkerGateway: a wait limit that passes during the redeem refuses the enrollment once it queues for admission", async () => {
  const h = createGatedHarness({ enrollmentWaitMs: 50 });
  h.hold((input) => input.methodName === "redeem");
  const redeeming = connectWorkerSocket(h.gateway);
  const refused = enroll(redeeming.workerChannel, busyAware).then(
    () => null,
    (error: unknown) => error as RpcError,
  );
  await waitFor(() => h.reached() === 1, "the redeem held");
  const later = connectWorkerSocket(h.gateway);
  await assertRejects(
    () => enroll(later.workerChannel, { ...busyAware, token: "later.s3cret" }),
    RpcError,
  );
  h.releaseAll();
  assertEquals((await refused)?.code, ENROLL_BUSY);
  await h.gateway.settled();
  assertEquals(h.transitions.filter(isEnrollRun), []);
  assertEquals(h.gateway.workers(), []);

  const retry = connectWorkerSocket(h.gateway);
  assertEquals(
    (await enroll(retry.workerChannel, busyAware)).workerId,
    "other-runner",
  );
});

Deno.test("WorkerGateway: a revoke queued behind enrollments that wait together cuts all of them off (swamp-club#5747)", async () => {
  const h = createGatedHarness({
    readTokenRecord: (name) =>
      Promise.resolve({
        ...mintRecord(name, BASE_MINT),
        maxEnrollments: name === "fleet" ? "unlimited" : 1,
      }),
  });
  h.hold((input) => input.methodName === "redeem");
  const fleet = (n: number) => ({
    ...enrollParams,
    token: "fleet.s3cret",
    machineId: `machine-${n}`,
    instanceUuid: `uuid-${n}`,
  });
  const blocker = connectWorkerSocket(h.gateway);
  const holding = enroll(blocker.workerChannel, otherRunner);
  await waitFor(() => h.reached() === 1, "another token's redeem held");
  const joining = [1, 2, 3].map((n) =>
    enroll(connectWorkerSocket(h.gateway).workerChannel, fleet(n)).catch(
      (error: unknown) => error,
    )
  );
  await macrotaskBoundary();
  const revoking = h.gateway.revokeToken("fleet", "revoked");
  h.releaseAll();
  await holding;
  assertEquals((await revoking).length, 3);
  await Promise.all(joining);
  assertEquals(h.gateway.workers().map((w) => w.name), ["other-runner"]);
});

const resumeParams = {
  ...enrollParams,
  capabilities: [WorkerCapability.dispatchResume],
};

const okResult = { status: "success", outputs: [], logs: [], durationMs: 1 };

/** a socket the test can drop with or without a credential watch */
function connectResumable(gateway: WorkerGateway) {
  const channel: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => attached.feed(data)),
  });
  const attached = gateway.attachTransport({
    send: (data) => void Promise.resolve().then(() => channel.handleRaw(data)),
  });
  const settled: string[] = [];
  const resumes: { dispatchId: string; afterSeq: number }[] = [];
  channel.register(WorkerMethod.settleDispatch, (params) => {
    settled.push((params as { dispatchId: string }).dispatchId);
    return Promise.resolve({});
  });
  const watch = { released: 0, abandon: () => {} };
  return {
    channel,
    attached,
    settled,
    resumes,
    watch,
    onDispatch: (handler: () => Promise<unknown>) => {
      const got = Promise.withResolvers<void>();
      channel.register(WorkerMethod.dispatch, () => {
        got.resolve();
        return handler();
      });
      return got.promise;
    },
    onResume: (handler: () => Promise<unknown>) =>
      channel.register(WorkerMethod.resumeDispatch, (params) => {
        resumes.push(params as { dispatchId: string; afterSeq: number });
        return handler();
      }),
    drop: () => {
      attached.closed((abandon) => {
        watch.abandon = abandon;
        return () => watch.released++;
      });
      channel.close("dropped");
    },
    dropRevoked: () => {
      attached.closed();
      channel.close("revoked");
    },
  };
}

const never = () => new Promise<unknown>(() => {});

Deno.test("WorkerGateway: a dispatch survives a drop and resumes on the worker's next socket", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  assertEquals(
    (await enroll(first.channel, resumeParams)).resumableDispatchIds,
    [],
  );
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await sent;
  first.drop();
  assertEquals(h.gateway.worker("ci-runner-3")?.activeDispatchIds, ["d-1"]);

  const second = connectResumable(h.gateway);
  second.onResume(() => Promise.resolve(okResult));
  const enrolled = await enroll(second.channel, resumeParams);
  assertEquals(enrolled.resumableDispatchIds, ["d-1"]);
  assertEquals((await result).status, "success");
  assertEquals(second.resumes, [{ dispatchId: "d-1", afterSeq: 0 }]);
  await waitFor(() => second.settled.length === 1, "dispatch settled");
  assertEquals(first.watch.released, 1);
  assertEquals(h.gateway.worker("ci-runner-3")?.status, "idle");
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a dispatch survives repeated drops, and events serve already has are not repeated", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const events: RpcStreamEvent[] = [];
  const got = Promise.withResolvers<void>();
  first.channel.register(WorkerMethod.dispatch, (_params, ctx) => {
    ctx.stream({ kind: "log", line: "one", seq: 1 });
    ctx.stream({ kind: "log", line: "two", seq: 2 });
    return never();
  });
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams(), {
    onEvent: (event) => {
      events.push(event);
      if (events.length === 2) got.resolve();
    },
  });
  await got.promise;
  first.drop();

  const second = connectResumable(h.gateway);
  second.onResume(never);
  await enroll(second.channel, resumeParams);
  await waitFor(() => second.resumes.length === 1, "dispatch resumed");
  assertEquals(second.resumes[0].afterSeq, 2);
  second.drop();

  const third = connectResumable(h.gateway);
  third.channel.register(WorkerMethod.resumeDispatch, (_params, ctx) => {
    ctx.stream({ kind: "log", line: "two", seq: 2 });
    ctx.stream({ kind: "log", line: "three", seq: 3 });
    return Promise.resolve(okResult);
  });
  await enroll(third.channel, resumeParams);
  await result;
  assertEquals(events, [
    { kind: "log", line: "one" },
    { kind: "log", line: "two" },
    { kind: "log", line: "three" },
  ]);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a reconnect before the old socket is seen to close moves the dispatch at once", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await sent;
  const second = connectResumable(h.gateway);
  second.onResume(() => Promise.resolve(okResult));
  const enrolled = await enroll(second.channel, resumeParams);
  assertEquals(enrolled.resumableDispatchIds, ["d-1"]);
  assertEquals((await result).status, "success");
  first.drop();
  assertEquals(h.gateway.worker("ci-runner-3")?.connected, true);
  h.gateway.dispose();
});

for (
  const [name, params, end] of [
    [
      "the worker cannot hold one",
      enrollParams,
      (c: ReturnType<typeof connectResumable>) => c.drop(),
    ],
    [
      "the session's credential ended",
      resumeParams,
      (c: ReturnType<typeof connectResumable>) => c.dropRevoked(),
    ],
    [
      "the credential ends while the dispatch is held",
      resumeParams,
      (c: ReturnType<typeof connectResumable>) => {
        c.drop();
        c.watch.abandon();
      },
    ],
  ] as const
) {
  Deno.test(`WorkerGateway: a drop loses the dispatch and its credential at once when ${name}`, async () => {
    const h = createHarness({ graceWindowMs: 60_000 });
    const first = connectResumable(h.gateway);
    await enroll(first.channel, params);
    let credential = "";
    const got = Promise.withResolvers<void>();
    first.channel.register(WorkerMethod.dispatch, (sent) => {
      credential = (sent as { dispatchCredential: string }).dispatchCredential;
      got.resolve();
      return never();
    });
    const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
    result.catch(() => {});
    await got.promise;
    assertEquals(h.gateway.sessions.verify(credential)?.dispatchId, "d-1");
    end(first);
    await assertRejects(() => result, ChannelClosedError);
    assertEquals(h.gateway.sessions.verify(credential), null);

    const second = connectResumable(h.gateway);
    const enrolled = await enroll(second.channel, resumeParams);
    assertEquals(enrolled.resumableDispatchIds, []);
    h.gateway.dispose();
  });
}

Deno.test("WorkerGateway: a held dispatch is lost when the grace window ends", async () => {
  const h = createHarness();
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
  result.catch(() => {});
  await sent;
  first.drop();
  await assertRejects(() => result, ChannelClosedError);
  assertEquals(first.watch.released, 1);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a held dispatch is lost when another process takes the worker over, or the worker no longer has it", async () => {
  for (const restarted of [true, false]) {
    const h = createHarness({ graceWindowMs: 60_000 });
    const first = connectResumable(h.gateway);
    await enroll(first.channel, resumeParams);
    const sent = first.onDispatch(never);
    const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
    result.catch(() => {});
    await sent;
    first.drop();
    const second = connectResumable(h.gateway);
    second.onResume(() =>
      Promise.reject(new RpcError({ code: DISPATCH_UNKNOWN, message: "gone" }))
    );
    const enrolled = await enroll(second.channel, {
      ...resumeParams,
      ...(restarted ? { instanceUuid: "uuid-2" } : {}),
    });
    assertEquals(enrolled.resumableDispatchIds, restarted ? [] : ["d-1"]);
    await assertRejects(() => result, ChannelClosedError);
    assertEquals(second.resumes.length, restarted ? 0 : 1);
    h.gateway.dispose();
  }
});

Deno.test("WorkerGateway: a dispatch cancelled while held ends at once and is not offered to the worker again", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const cancel = new AbortController();
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams(), {
    signal: cancel.signal,
  });
  result.catch(() => {});
  await sent;
  first.drop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  cancel.abort();
  const error = await assertRejects(() => result, DOMException);
  assertEquals(error.name, "AbortError");
  const second = connectResumable(h.gateway);
  const enrolled = await enroll(second.channel, resumeParams);
  assertEquals(enrolled.resumableDispatchIds, []);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a probe is never held across a drop", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", {
    ...dispatchParams(),
    probeMarker: "probe",
  });
  result.catch(() => {});
  await sent;
  first.drop();
  await assertRejects(() => result, ChannelClosedError);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a stopping serve does not wait for a dropped worker's dispatch", async () => {
  const h = createHarness({ graceWindowMs: 60_000 });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
  result.catch(() => {});
  await sent;
  first.drop();
  await h.gateway.recordShutdownDepartures();
  await assertRejects(() => result, ChannelClosedError);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: attachTransport reports a worker only once one is enrolled", async () => {
  const h = createHarness();
  const first = connectResumable(h.gateway);
  assertEquals(first.attached.enrolled, false);
  await enroll(first.channel, resumeParams);
  assertEquals(first.attached.enrolled, true);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a second drop while the reconnect is still recording keeps the dispatch", async () => {
  const recording: { gate?: Promise<void> } = {};
  let blocked = 0;
  const h = createHarness({
    graceWindowMs: 60_000,
    runModelMethod: async (input) => {
      if (!recording.gate || input.inputs?.status !== "busy") return;
      blocked++;
      await recording.gate;
    },
  });
  const first = connectResumable(h.gateway);
  await enroll(first.channel, resumeParams);
  const sent = first.onDispatch(never);
  const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
  await sent;
  first.drop();
  await waitFor(() => h.gateway.pendingGraceWindows === 1, "drop seen");

  const release = Promise.withResolvers<void>();
  recording.gate = release.promise;
  const second = connectResumable(h.gateway);
  const refused = enroll(second.channel, resumeParams).catch(() => {});
  await waitFor(() => blocked === 1, "reconnect recording");
  second.drop();
  release.resolve();
  await refused;

  const third = connectResumable(h.gateway);
  third.onResume(() => Promise.resolve(okResult));
  const enrolled = await enroll(third.channel, resumeParams);
  assertEquals(enrolled.resumableDispatchIds, ["d-1"]);
  assertEquals((await result).status, "success");
  assertEquals([first.watch.released, second.watch.released], [1, 1]);
  h.gateway.dispose();
});

Deno.test("WorkerGateway: a reconnect that fails partway does not leave a held dispatch waiting for good", async () => {
  for (const stopping of [false, true]) {
    let failing = false;
    const h = createHarness({
      graceWindowMs: stopping ? 600_000 : 200,
      runModelMethod: (input) =>
        failing && input.inputs?.status === "busy"
          ? Promise.reject(new Error("stubbed failure"))
          : Promise.resolve(),
    });
    const first = connectResumable(h.gateway);
    await enroll(first.channel, resumeParams);
    const sent = first.onDispatch(never);
    const result = h.gateway.dispatch("ci-runner-3", dispatchParams());
    result.catch(() => {});
    await sent;
    first.drop();
    const second = connectResumable(h.gateway);
    failing = true;
    await assertRejects(() => enroll(second.channel, resumeParams));
    second.drop();
    assertEquals(h.gateway.pendingGraceWindows, 0);
    if (stopping) await h.gateway.recordShutdownDepartures();
    await assertRejects(() => result, ChannelClosedError);
    h.gateway.dispose();
  }
});

Deno.test("WorkerGateway: sourceChannel gives the connection of a worker that declared event sources, and refuses any other", async () => {
  const wired: string[] = [];
  const h = createHarness({
    sourceRuns: { registerHandlers: (_channel, name) => wired.push(name) },
  });
  const refusal = (name = "ci-runner-3") => {
    try {
      h.gateway.sourceChannel(name);
      return undefined;
    } catch (error) {
      return (error as WorkerNotDispatchableError).reason;
    }
  };
  const candidate = () => {
    const [found] = h.gateway.sourceCandidates();
    return [found.connected, found.runsEventSources, found.status];
  };
  assertEquals(refusal(), "not_in_pool");
  assertEquals(h.gateway.sourceCandidates(), []);
  const plain = connectWorkerSocket(h.gateway);
  await enroll(plain.workerChannel);
  assertEquals([refusal(), wired], ["no_event_sources", []]);
  assertEquals(candidate(), [true, false, "idle"]);
  plain.dropSocket();
  assertEquals(refusal(), "disconnected");
  assertEquals(candidate(), [false, false, "idle"]);

  const able = connectWorkerSocket(h.gateway);
  await enroll(able.workerChannel, {
    ...enrollParams,
    capabilities: [WorkerCapability.eventSource],
  });
  assertEquals([refusal(), wired], [undefined, ["ci-runner-3"]]);
  assertEquals(candidate(), [true, true, "idle"]);
  assertEquals(
    h.gateway.sourceCandidates()[0].channel,
    h.gateway.sourceChannel("ci-runner-3"),
  );
  await able.workerChannel.call(RemoteMethod.drain, {});
  assertEquals(refusal(), "draining");
  assertEquals(candidate(), [true, true, "draining"]);
  able.dropSocket();
  await h.gateway.settled();
});

async function sourceHarness(overrides?: Partial<WorkerGatewayOptions>) {
  const pushes = { count: 0 };
  const h = createHarness({
    sourceRuns: { registerHandlers: () => {} },
    pushWorkerRecords: () => {
      pushes.count++;
      return Promise.resolve();
    },
    ...overrides,
  });
  const connect = async (instanceUuid = "uuid-1") => {
    const socket = connectWorkerSocket(h.gateway);
    await enroll(socket.workerChannel, {
      ...enrollParams,
      instanceUuid,
      capabilities: [WorkerCapability.eventSource],
    });
    await h.gateway.settled();
    return socket;
  };
  const start = (source: string, instanceUuid = "uuid-1") =>
    h.gateway.sourceStarted({ worker: "ci-runner-3", instanceUuid, source });
  /** the status writes since the last call */
  const written = async () => {
    await h.gateway.settled();
    return h.transitions.splice(0)
      .filter((t) => t.methodName === "set_status")
      .map(({ inputs }) => [inputs.status, inputs.eventSources]);
  };
  const socket = await connect();
  await written();
  pushes.count = 0;
  return { h, pushes, connect, start, written, socket };
}

Deno.test("WorkerGateway: records and publishes a worker's event sources as each starts and ends", async () => {
  const { pushes, start, written } = await sourceHarness();
  const endOrders = start("orders");
  assertEquals(await written(), [["idle", ["orders"]]]);
  assertEquals(pushes.count, 1);
  const endAlerts = start("alerts");
  assertEquals(await written(), [["idle", ["alerts", "orders"]]]);
  endOrders();
  endOrders();
  assertEquals(await written(), [["idle", ["alerts"]]]);
  endAlerts();
  assertEquals(await written(), [["idle", []]]);
  assertEquals(pushes.count, 4);
});

Deno.test("WorkerGateway: a dispatch beside an event source keeps the source in every status it records", async () => {
  const { h, start, written, socket } = await sourceHarness();
  start("orders");
  await written();
  const answer = Promise.withResolvers<void>();
  socket.workerChannel.register(WorkerMethod.dispatch, async () => {
    await answer.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });
  const dispatched = h.gateway.dispatch("ci-runner-3", dispatchParams());
  assertEquals(await written(), [["busy", ["orders"]]]);
  const endAlerts = start("alerts");
  assertEquals(await written(), [["busy", ["alerts", "orders"]]]);
  endAlerts();
  answer.resolve();
  await dispatched;
  const statuses = await written();
  assertEquals(statuses.at(-1), ["idle", ["orders"]]);
});

Deno.test("WorkerGateway: a source that ends as its worker leaves writes nothing over the departure", async () => {
  const { start, written, connect, socket } = await sourceHarness({
    graceWindowMs: 60_000,
  });
  const end = start("orders");
  await written();
  socket.dropSocket();
  end();
  assertEquals(await written(), [["disconnected", undefined]]);
  const back = await connect();
  assertEquals(await written(), [["idle", []]]);

  const endLate = start("orders");
  await written();
  back.dropSocket();
  const next = await connect("uuid-2");
  await written();
  endLate();
  start("orders", "uuid-1")();
  assertEquals(await written(), []);
  next.dropSocket();
  await written();
});

Deno.test("WorkerGateway: a draining worker's sources leave its record as each ends", async () => {
  const { start, written, socket } = await sourceHarness();
  const end = start("orders");
  await written();
  await socket.workerChannel.call(RemoteMethod.drain, {});
  assertEquals(await written(), [["draining", ["orders"]]]);
  end();
  assertEquals(await written(), [["draining", []]]);
  socket.dropSocket();
  await written();
});

Deno.test("WorkerGateway: a failed write of the event sources is logged, and the next status write carries them", async () => {
  const { h, start, written, socket } = await sourceHarness();
  h.failOn.add("set_status");
  const logs = await capturingGatewayLogs(async () => {
    start("orders");
    await h.gateway.settled();
  });
  assertEquals(
    logs.filter((l) => l.level === "warning").map((l) =>
      l.message.includes("Failed to record the event sources")
    ),
    [true],
  );
  h.failOn.clear();
  await socket.workerChannel.call(RemoteMethod.drain, {});
  assertEquals(await written(), [["draining", ["orders"]]]);
  socket.dropSocket();
  await written();
});
