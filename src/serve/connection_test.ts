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

import {
  assert,
  assertEquals,
  assertGreater,
  assertStringIncludes,
} from "@std/assert";
import {
  createConnectionTeardown,
  exceptionTypeForClient,
  extractRequestId,
  handleConnection,
  handleMessage,
  lockTimeoutErrorForClient,
  sanitizeErrorForClient,
  validateServerRequest,
} from "./connection.ts";
import { MAX_UNTRUSTED_RECORD_ENTRIES } from "../domain/untrusted_parse.ts";
import {
  closeSession,
  listTokenSessions,
  removeConnection,
  setConnectionCollectives,
  setConnectionDelegation,
  setConnectionLoginIdentity,
  setConnectionToken,
  terminateTokenSessions,
} from "./handlers/shared.ts";
import type { ConnectionContext } from "./connection.ts";
import type { ServerRequest } from "./protocol.ts";
import type { HoldAuthority } from "./worker_gateway.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { UserError } from "../domain/errors.ts";
import {
  HISTORY_COMPACT_BUDGET_MS,
  V3MaintenanceBusyError,
  V3MaintenanceNotLeadingError,
} from "../infrastructure/datastore_v3/v3_repo_context.ts";
import { WorkflowSchemaError } from "../domain/workflows/workflow_schema_error.ts";
import {
  LockTimeoutError,
  LockWaitCycleError,
} from "../domain/datastore/distributed_lock.ts";
import {
  MAX_FORWARDED_LOCK_TOKENS_LENGTH,
  processLockHolderMarker,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../domain/datastore/lock_holder_marker.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import type { Principal } from "../domain/access/principal.ts";
import type { ServeAuthConfig } from "../domain/access/serve_auth_config.ts";
import { PolicySnapshot } from "../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../domain/access/policy_snapshot_loader.ts";
import type { PolicySnapshotLoader } from "../domain/access/policy_snapshot_loader.ts";
import type { Grant } from "../domain/models/access/grant_model.ts";
import { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { ActiveRunRegistry } from "./active_run_registry.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";
import type { AuditStore } from "../domain/serve_audit/audit_store.ts";
import {
  generateHmacKeyBytes,
  HmacKeyRegistry,
  importHmacKey,
} from "../domain/serve_audit/audit_hmac.ts";
import { Workflow } from "../domain/workflows/workflow.ts";
import { WorkflowRun } from "../domain/workflows/workflow_run.ts";
import { Job } from "../domain/workflows/job.ts";
import { Step } from "../domain/workflows/step.ts";
import { StepTask } from "../domain/workflows/step_task.ts";
import { ServeHandover } from "./serve_handover.ts";
import { Definition } from "../domain/definitions/definition.ts";
import { ModelType } from "../domain/models/model_type.ts";
import {
  findSpan,
  SpanKind,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";

await initializeLogging({});

interface MockSocket {
  sent: string[];
  closed: boolean;
  readyState: number;
  send(data: string): void;
  close(): void;
}

function createMockSocket(): MockSocket {
  return {
    sent: [],
    closed: false,
    readyState: WebSocket.OPEN,
    send(data: string) {
      this.sent.push(data);
    },
    close() {
      this.closed = true;
    },
  };
}

function parseSent(mock: MockSocket, index = 0): Record<string, unknown> {
  return JSON.parse(mock.sent[index]);
}

// Stub ConnectionContext — handleMessage only needs it for dispatch, and
// workflow/model handlers won't be reached in validation-level tests.
const stubCtx = {} as ConnectionContext;

function makeEvent(data: string): MessageEvent {
  return new MessageEvent("message", { data });
}

Deno.test("validateServerRequest accepts a valid workflow.run request", () => {
  const input = {
    type: "workflow.run",
    id: "req-1",
    payload: { workflowIdOrName: "deploy" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: expectedType is one type or a bounded, non-empty set", () => {
  const withExpected = (expectedType: unknown) =>
    typeof validateServerRequest({
      type: "model.method.run",
      id: "req-1",
      payload: { modelIdOrName: "plan", methodName: "x", expectedType },
    });
  assertEquals(withExpected("@acme/plan"), "object");
  assertEquals(withExpected(["@acme/plan", "@acme/other"]), "object");
  assertEquals(withExpected([]), "string");
  assertEquals(withExpected([""]), "string");
  assertEquals(
    withExpected(Array.from({ length: 51 }, (_, i) => `@acme/t${i}`)),
    "string",
  );
});

Deno.test("validateServerRequest bounds the worker.lease.list payload", () => {
  const ok = validateServerRequest({
    type: "worker.lease.list",
    id: "req-1",
    payload: { dispatchIds: [crypto.randomUUID()], endedWithinMs: 10_000 },
  });
  assertEquals(typeof ok, "object");
  const tooMany = validateServerRequest({
    type: "worker.lease.list",
    id: "req-2",
    payload: { dispatchIds: Array.from({ length: 2001 }, (_, i) => `d-${i}`) },
  });
  assertEquals(typeof tooMany, "string");
  const badId = validateServerRequest({
    type: "worker.lease.list",
    id: "req-3",
    payload: { dispatchIds: ['x" || true || "'] },
  });
  assertEquals(typeof badId, "string");
  const longWindow = validateServerRequest({
    type: "worker.lease.list",
    id: "req-4",
    payload: { endedWithinMs: 300_001 },
  });
  assertEquals(typeof longWindow, "string");
});

Deno.test("validateServerRequest caps worker.list disconnectedWithinMs at 24h", () => {
  const ok = validateServerRequest({
    type: "worker.list",
    id: "req-1",
    payload: { disconnectedWithinMs: 7_200_000 },
  });
  assertEquals(typeof ok, "object");
  const tooLong = validateServerRequest({
    type: "worker.list",
    id: "req-2",
    payload: { disconnectedWithinMs: 86_400_001 },
  });
  assertEquals(typeof tooLong, "string");
});

Deno.test("validateServerRequest keeps allowRename on model.edit and workflow.edit", () => {
  const model = validateServerRequest({
    type: "model.edit",
    id: "req-1",
    payload: {
      modelIdOrName: "foo",
      content: "name: bar\n",
      allowRename: true,
    },
  });
  const workflow = validateServerRequest({
    type: "workflow.edit",
    id: "req-2",
    payload: {
      workflowIdOrName: "foo",
      content: "name: bar\n",
      allowRename: true,
    },
  });

  assertEquals(typeof model, "object");
  assertEquals(typeof workflow, "object");
  if (typeof model === "object" && model.type === "model.edit") {
    assertEquals(model.payload.allowRename, true);
  }
  if (typeof workflow === "object" && workflow.type === "workflow.edit") {
    assertEquals(workflow.payload.allowRename, true);
  }
});

Deno.test("validateServerRequest refuses an oversized array with one issue", () => {
  const result = validateServerRequest({
    type: "workflow.run",
    id: "req-big-array",
    payload: {
      workflowIdOrName: "wf",
      skipReportNames: Array(100_000).fill(0),
    },
  });
  assertEquals(typeof result, "string");
  assertEquals(
    result,
    "Invalid request: payload.skipReportNames.0: Invalid input: expected string, received number",
  );
});

Deno.test("validateServerRequest refuses an oversized string record before its entries", () => {
  const runtimeTags: Record<string, unknown> = {};
  for (let i = 0; i < 100_000; i++) runtimeTags[`k${i}`] = 0;
  const result = validateServerRequest({
    type: "model.method.run",
    id: "req-big-record",
    payload: { modelIdOrName: "m", methodName: "start", runtimeTags },
  });
  assertEquals(
    result,
    `Invalid request: payload.runtimeTags: Too many entries (max ${MAX_UNTRUSTED_RECORD_ENTRIES})`,
  );
});

Deno.test("validateServerRequest accepts runtimeTags within the bound", () => {
  const result = validateServerRequest({
    type: "model.method.run",
    id: "req-tags",
    payload: {
      modelIdOrName: "m",
      methodName: "start",
      runtimeTags: { env: "prod" },
    },
  });
  assertEquals(typeof result, "object");
  assertEquals(
    (result as { payload: { runtimeTags?: Record<string, string> } }).payload
      .runtimeTags,
    { env: "prod" },
  );
});

Deno.test("validateServerRequest accepts a valid model.method.run request", () => {
  const input = {
    type: "model.method.run",
    id: "req-2",
    payload: { modelIdOrName: "my-model", methodName: "start" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

for (
  const [type, payload] of [
    ["workflow.run", { workflowIdOrName: "wf" }],
    ["model.method.run", { modelIdOrName: "my-model", methodName: "start" }],
    ["workflow.resume", { workflowIdOrName: "wf" }],
  ] as const
) {
  Deno.test(`validateServerRequest keeps a forwarded lock list on ${type} up to the length limit`, () => {
    const request = (lockHolderTokens: string) =>
      validateServerRequest({
        type,
        id: "req-locks",
        payload: { ...payload, lockHolderTokens },
      });

    const atLimit = "1:".padEnd(MAX_FORWARDED_LOCK_TOKENS_LENGTH, "a");
    const accepted: unknown = request(atLimit);
    assertEquals(accepted, {
      type,
      id: "req-locks",
      payload: { ...payload, lockHolderTokens: atLimit },
    });
    assertEquals(typeof request(`${atLimit}a`), "string");
  });
}

Deno.test("validateServerRequest accepts a valid cancel request", () => {
  const input = { type: "cancel", id: "req-3" };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

for (const type of ["cluster.instances", "serve.config", "doctor.datastores"]) {
  Deno.test(`validateServerRequest accepts ${type} with and without an empty payload`, () => {
    const bare = validateServerRequest({ type, id: "req-bare" });
    assertEquals(typeof bare, "object");
    const withPayload = validateServerRequest({
      type,
      id: "req-payload",
      payload: {},
    });
    assertEquals(typeof withPayload, "object");
  });
}

for (const type of ["workflow.search", "workflow.run.search"]) {
  Deno.test(`validateServerRequest bounds ${type} paging fields`, () => {
    const ok = validateServerRequest({
      type,
      id: "page-ok",
      payload: { offset: 0, limit: 25 },
    });
    assertEquals(typeof ok, "object");
    for (const payload of [{ offset: -1 }, { limit: 0 }, { limit: 10_001 }]) {
      const bad = validateServerRequest({ type, id: "page-bad", payload });
      assertEquals(typeof bad, "string");
    }
  });
}

Deno.test("validateServerRequest keeps workflow.search offset and limit for the handler", () => {
  const validated = validateServerRequest({
    type: "workflow.search",
    id: "page-2",
    payload: { limit: 50, offset: 50 },
  });
  assertEquals(typeof validated, "object");
  assertEquals(
    (validated as Extract<ServerRequest, { type: "workflow.search" }>)
      .payload,
    { limit: 50, offset: 50 },
  );
});

Deno.test("validateServerRequest keeps the workflow.run.search window, workflows and trigger source", () => {
  const payload = {
    since: "2026-10-01T00:00:00Z",
    until: "2026-10-02T00:00:00Z",
    workflows: ["deploy", "test"],
    triggerSource: "schedule",
  };
  const validated = validateServerRequest({
    type: "workflow.run.search",
    id: "run-filters",
    payload,
  });
  assertEquals(
    (validated as Extract<ServerRequest, { type: "workflow.run.search" }>)
      .payload,
    payload,
  );
});

Deno.test("validateServerRequest accepts workflow.run.summary with or without a payload", () => {
  assertEquals(
    typeof validateServerRequest({ type: "workflow.run.summary", id: "s-1" }),
    "object",
  );
  const payload = {
    since: "2026-10-01T00:00:00Z",
    until: "2026-10-02T00:00:00Z",
    workflows: ["deploy"],
    triggerSource: "api",
    recentLimit: 500,
    timeline: true,
  };
  const validated = validateServerRequest({
    type: "workflow.run.summary",
    id: "s-2",
    payload,
  });
  assertEquals(
    (validated as Extract<ServerRequest, { type: "workflow.run.summary" }>)
      .payload,
    payload,
  );
  for (
    const bad of [
      { timeline: "yes" },
      { workflows: "deploy" },
      { recentLimit: "5" },
    ]
  ) {
    assertEquals(
      typeof validateServerRequest({
        type: "workflow.run.summary",
        id: "s-bad",
        payload: bad,
      }),
      "string",
    );
  }
});

Deno.test("validateServerRequest accepts model.usage.summary with or without a payload", () => {
  assertEquals(
    typeof validateServerRequest({ type: "model.usage.summary", id: "u-1" }),
    "object",
  );
  const payload = {
    since: "7d",
    until: "2026-10-02T00:00:00Z",
    recentLimit: 500,
  };
  const validated = validateServerRequest({
    type: "model.usage.summary",
    id: "u-2",
    payload,
  });
  assertEquals(
    (validated as Extract<ServerRequest, { type: "model.usage.summary" }>)
      .payload,
    payload,
  );
  for (
    const bad of [{ since: 7 }, { until: "x".repeat(65) }, { recentLimit: "5" }]
  ) {
    assertEquals(
      typeof validateServerRequest({
        type: "model.usage.summary",
        id: "u-bad",
        payload: bad,
      }),
      "string",
    );
  }
});

Deno.test("validateServerRequest rejects unknown type", () => {
  const input = { type: "unknown.type", id: "req-4" };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest rejects empty id", () => {
  const input = { type: "cancel", id: "" };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest rejects missing payload for workflow.run", () => {
  const input = { type: "workflow.run", id: "req-5" };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: a workflow.signal with no message says the payload is missing, by ID and by key", () => {
  for (
    const address of [
      { waitId: "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90" },
      { workflow: "release", key: "release-verdict" },
    ]
  ) {
    assertEquals(
      validateServerRequest({
        type: "workflow.signal",
        id: "req-1",
        payload: address,
      }),
      'Invalid request: payload: must carry a "payload": the JSON message for the wait',
    );
    const sent = validateServerRequest({
      type: "workflow.signal",
      id: "req-1",
      payload: { ...address, payload: null },
    });
    assertEquals(typeof sent, "object");
  }
  const flagged = validateServerRequest({
    type: "workflow.signal",
    id: "req-1",
    payload: {
      workflow: "release",
      key: "release-verdict",
      payload: {},
      acceptsPending: true,
      acceptsReceipt: true,
    },
  });
  assertEquals(
    typeof flagged === "object" &&
      (flagged as { payload: { acceptsPending?: boolean } }).payload
        .acceptsPending,
    true,
  );
  assertEquals(
    typeof flagged === "object" &&
      (flagged as { payload: { acceptsReceipt?: boolean } }).payload
        .acceptsReceipt,
    true,
  );
  for (
    const address of [
      { waitId: "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90" },
      { workflow: "release", key: "release-verdict" },
    ]
  ) {
    const keyed = validateServerRequest({
      type: "workflow.signal",
      id: "req-1",
      payload: { ...address, payload: {}, idempotencyKey: "order-1" },
    });
    assertEquals(
      typeof keyed === "object" &&
        (keyed as { payload: { idempotencyKey?: string } }).payload
          .idempotencyKey,
      "order-1",
    );
    for (const idempotencyKey of ["", "has space", "k".repeat(129), 7]) {
      const refused = validateServerRequest({
        type: "workflow.signal",
        id: "req-1",
        payload: { ...address, payload: {}, idempotencyKey },
      });
      assert(typeof refused === "string");
      assertStringIncludes(refused, "idempotencyKey");
    }
  }
  const result = validateServerRequest({
    type: "workflow.signal",
    id: "req-1",
    payload: { workflow: "release", payload: {} },
  });
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "must name the wait");
});

Deno.test("validateServerRequest rejects missing methodName for model.method.run", () => {
  const input = {
    type: "model.method.run",
    id: "req-6",
    payload: { modelIdOrName: "m" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("extractRequestId: returns id when present", () => {
  assertEquals(extractRequestId({ type: "foo", id: "req-1" }), "req-1");
});

Deno.test("extractRequestId: returns 'unknown' when id is missing", () => {
  assertEquals(extractRequestId({ type: "foo" }), "unknown");
});

Deno.test("extractRequestId: returns 'unknown' for non-string id", () => {
  assertEquals(extractRequestId({ type: "foo", id: 123 }), "unknown");
});

Deno.test("extractRequestId: returns 'unknown' for null data", () => {
  assertEquals(extractRequestId(null), "unknown");
});

Deno.test("handleMessage sends error for invalid JSON", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent("not json{{{"),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "invalid_request");
});

Deno.test("handleMessage sends error for invalid request shape", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "bad", id: "x" })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(msg.id, "x");
  assertEquals((msg.error as Record<string, unknown>).code, "invalid_request");
});

Deno.test("handleMessage echoes request id on validation failure", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "bad", id: "req-42" })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(msg.id, "req-42");
});

Deno.test("handleMessage uses 'unknown' id when id is missing", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "bad" })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(msg.id, "unknown");
});

Deno.test("handleMessage echoes id for valid type with invalid payload", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.trigger.set",
      id: "client-uuid-123",
      payload: { workflowName: "", schedule: "" },
    })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(msg.id, "client-uuid-123");
  assertEquals((msg.error as Record<string, unknown>).code, "invalid_request");
});

Deno.test("handleMessage cancel aborts the matching controller", () => {
  const mock = createMockSocket();
  const controller = new AbortController();
  const active = new Map<string, AbortController>([["req-10", controller]]);

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "cancel", id: "req-10" })),
  );

  assertEquals(controller.signal.aborted, true);
  assertEquals(mock.sent.length, 0);
});

Deno.test("handleMessage cancel for unknown id is a no-op", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "cancel", id: "nonexistent" })),
  );

  assertEquals(mock.sent.length, 0);
});

Deno.test("handleMessage cancel of another connection's run records who cancelled it and audits it", async () => {
  const registry = new ActiveRunRegistry();
  const runController = new AbortController();
  registry.register({
    runId: "run-7",
    kind: "workflow-run",
    resourceName: "deploy",
    buffer: new RunEventBuffer(10),
    controller: runController,
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: "user:someone-else",
  });
  const audit: AuditEvent[] = [];
  using ctx = {
    ...makeCtx(modeTokenConfig, [
      makeGrant({
        subject: { kind: "user", name: "adam" },
        resource: { kind: "workflow", pattern: "deploy" },
        actions: ["run"],
      }),
    ]),
    activeRunRegistry: registry,
    instanceId: "inst-1",
    auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "cancel", id: "run-7" })),
    testPrincipal,
  );

  await waitFor(() => audit.length >= 1, "cancel audited");
  const reason = runController.signal.reason;
  assertEquals(
    reason instanceof Error ? reason.message : reason,
    "cancelled by user:adam",
  );
  assertEquals(audit.length, 1);
  assertEquals(audit[0].category, "execution");
  assertEquals(audit[0].action, "cancel");
  assertEquals(audit[0].outcome, "success");
  assertEquals(audit[0].resourceName, "run-7");
  assertEquals(audit[0].principalId, "adam");
  assertEquals(audit[0].detail, "workflow=deploy");
});

Deno.test("handleMessage audits a request and a cancel with the connection's login identity (swamp-club#3076)", async () => {
  const registry = new ActiveRunRegistry();
  registry.register({
    runId: "run-9",
    kind: "workflow-run",
    resourceName: "deploy",
    buffer: new RunEventBuffer(10),
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: "user:someone-else",
  });
  const audit: AuditEvent[] = [];
  using ctx = {
    ...makeCtx(modeTokenConfig, [
      makeGrant({
        subject: { kind: "user", name: "adam" },
        resource: { kind: "workflow", pattern: "deploy" },
        actions: ["run"],
      }),
    ]),
    activeRunRegistry: registry,
    instanceId: "inst-1",
    auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  const socket = mock as unknown as WebSocket;
  setConnectionCollectives(socket, ["a-collective"], []);
  setConnectionLoginIdentity(socket, {
    email: "adam@example.com",
    username: "adam-login",
  });

  handleMessage(
    socket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "server.version", id: "req-v" })),
    testPrincipal,
  );
  handleMessage(
    socket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "cancel", id: "run-9" })),
    testPrincipal,
  );

  await waitFor(() => audit.length >= 2, "request and cancel audited");
  assertEquals(audit.map((e) => e.action).sort(), ["cancel", "server.version"]);
  for (const event of audit) {
    assertEquals(event.principalId, "adam");
    assertEquals(event.principalUsername, "adam-login");
    assertEquals(event.principalEmail, "adam@example.com");
  }
});

Deno.test("handleMessage cancel refused for lack of a run grant is silent and audited", async () => {
  const registry = new ActiveRunRegistry();
  const runController = new AbortController();
  registry.register({
    runId: "run-8",
    kind: "workflow-run",
    resourceName: "deploy",
    buffer: new RunEventBuffer(10),
    controller: runController,
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: "user:someone-else",
  });
  const audit: AuditEvent[] = [];
  using ctx = {
    ...makeCtx(modeTokenConfig, [
      makeGrant({
        subject: { kind: "user", name: "adam" },
        resource: { kind: "workflow", pattern: "other" },
        actions: ["run"],
      }),
    ]),
    activeRunRegistry: registry,
    instanceId: "inst-1",
    auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "cancel", id: "run-8" })),
    testPrincipal,
  );

  await waitFor(() => audit.length >= 1, "denial audited");
  // Like a cancel of an unknown id: no frame, so nothing confirms the run
  // exists or names its workflow.
  assertEquals(mock.sent, []);
  assertEquals(runController.signal.aborted, false);
  assertEquals(audit.length, 1);
  assertEquals(audit[0].outcome, "denied");
  assertEquals(audit[0].resourceName, "deploy");
});

function sendAuditGatedRequest(
  failOpen: boolean,
  durableStalled: boolean,
): { mock: MockSocket } & Disposable {
  const ctx = {
    ...makeCtx(modeTokenConfig, []),
    instanceId: "inst-1",
    auditEmitter: { emit: () => {}, durableStalled },
    auditFailOpen: failOpen,
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "req-audit",
      payload: { workflowIdOrName: "deploy" },
    })),
    testPrincipal,
  );
  // The caller disposes it once the test ends, so the handler still
  // running has its repo dir until then.
  return { mock, [Symbol.dispose]: () => ctx[Symbol.dispose]() };
}

function auditUnavailableSent(mock: MockSocket): boolean {
  return mock.sent.some((frame) =>
    (JSON.parse(frame) as { error?: { code?: string } }).error?.code ===
      "audit_unavailable"
  );
}

Deno.test("handleMessage rejects requests in fail-secure mode while a durable audit write is stalled", () => {
  using sent = sendAuditGatedRequest(false, true);
  const mock = sent.mock;
  assertEquals(auditUnavailableSent(mock), true);
});

Deno.test("handleMessage does not reject for a stalled durable audit write in fail-open mode", () => {
  using sent = sendAuditGatedRequest(true, true);
  const mock = sent.mock;
  assertEquals(auditUnavailableSent(mock), false);
});

Deno.test("handleMessage does not reject in fail-secure mode when no durable audit write is stalled", () => {
  using sent = sendAuditGatedRequest(false, false);
  const mock = sent.mock;
  assertEquals(auditUnavailableSent(mock), false);
});

Deno.test("handleMessage rejects duplicate request ID", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>([
    ["dup-1", new AbortController()],
  ]);

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "dup-1",
      payload: { workflowIdOrName: "w" },
    })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "duplicate_id");
});

Deno.test("handleMessage does not leak unknown type value in error", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({ type: "secret.op", id: "x" })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  const errorMessage = String(
    (msg.error as Record<string, unknown>).message,
  );
  assertEquals(errorMessage.includes("secret.op"), false);
});

Deno.test("validateServerRequest accepts access.grant.list", () => {
  const input = {
    type: "access.grant.list",
    id: "req-1",
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.grant.list with payload", () => {
  const input = {
    type: "access.grant.list",
    id: "req-1",
    payload: { subject: "user:adam" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.group.list", () => {
  const input = {
    type: "access.group.list",
    id: "req-1",
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.check", () => {
  const input = {
    type: "access.check",
    id: "req-1",
    payload: {
      subject: "user:adam",
      action: "run",
      resource: "workflow:@acme/deploy",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.check with collectives", () => {
  const input = {
    type: "access.check",
    id: "req-1",
    payload: {
      subject: "user:adam",
      action: "run",
      resource: "workflow:@acme/deploy",
      collectives: ["platform-eng"],
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.reload", () => {
  const input = {
    type: "access.reload",
    id: "req-1",
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts model.method.run with typeArg", () => {
  const input = {
    type: "model.method.run",
    id: "req-1",
    payload: {
      modelIdOrName: "@swamp/grant",
      methodName: "create",
      typeArg: "@swamp/grant",
      definitionName: "grant-abc12345",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest rejects access.check without payload", () => {
  const input = {
    type: "access.check",
    id: "req-1",
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest accepts access.can-i with action and resource", () => {
  const input = {
    type: "access.can-i",
    id: "req-1",
    payload: {
      action: "run",
      resource: "workflow:@acme/deploy",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts access.can-i without action/resource for enumeration", () => {
  const input = {
    type: "access.can-i",
    id: "req-1",
    payload: {},
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest accepts and drops collectives on access.can-i from an older client", () => {
  const input = {
    type: "access.can-i",
    id: "req-1",
    payload: {
      collectives: ["platform-eng", "ops"],
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
  assertEquals(
    "collectives" in (result as { payload: Record<string, unknown> }).payload,
    false,
  );
});

Deno.test("validateServerRequest rejects access.can-i without id", () => {
  const input = {
    type: "access.can-i",
    payload: {},
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest rejects access.can-i with action but no resource", () => {
  const input = {
    type: "access.can-i",
    id: "req-1",
    payload: { action: "run" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest rejects access.can-i with resource but no action", () => {
  const input = {
    type: "access.can-i",
    id: "req-1",
    payload: { resource: "workflow:@acme/deploy" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

const modeNoneConfig: ServeAuthConfig = {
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
};

const modeTokenConfig: ServeAuthConfig = {
  mode: "token",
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
};

const testPrincipal: Principal = { kind: "user", id: "adam" };

function makeGrant(
  overrides: Partial<Grant> & {
    subject: Grant["subject"];
    resource: Grant["resource"];
    actions: Grant["actions"];
  },
): Grant {
  return {
    id: overrides.id ?? "grant-1",
    effect: overrides.effect ?? "allow",
    state: overrides.state ?? "active",
    source: overrides.source ?? "method",
    condition: overrides.condition,
    createdBy: overrides.createdBy ?? { kind: "user", id: "admin" },
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeMockSnapshotLoader(
  grants: Grant[],
): PolicySnapshotLoader {
  const snapshot = new PolicySnapshot(grants, []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  return {
    snapshot,
    decisionService: service,
    load: () => Promise.resolve(snapshot),
    loadWithCounts: () =>
      Promise.resolve({ snapshot, grantCount: grants.length, groupCount: 0 }),
    dispose: () => Promise.resolve(),
  } as unknown as PolicySnapshotLoader;
}

const stubRepoContext = {
  definitionRepo: {
    findByNameGlobal: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
    listTypes: () => Promise.resolve([]),
    listByType: () => Promise.resolve([]),
  },
  workflowRepo: {
    findByName: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
  },
} as unknown as ConnectionContext["repoContext"];

function makeCtx(
  authConfig: ServeAuthConfig,
  grants: Grant[] = [],
): ConnectionContext & Disposable {
  const repoDir = Deno.makeTempDirSync({ prefix: "swamp_conn_test_" });
  const ctx: Partial<ConnectionContext> = {
    authConfig,
    repoContext: stubRepoContext,
    repoDir,
    datastoreConfig: { type: "filesystem", path: repoDir },
  };
  if (authConfig.mode !== "none") {
    (ctx as Record<string, unknown>).policySnapshotLoader =
      makeMockSnapshotLoader(grants);
  }
  return {
    ...ctx as ConnectionContext,
    [Symbol.dispose]() {
      try {
        Deno.removeSync(repoDir, { recursive: true });
      } catch (error) {
        // Windows refuses while a handler still holds a SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

Deno.test("authorizeOrReject: mode:none allows all requests without principal", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeNoneConfig);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.reload",
      id: "auth-1",
    })),
    null,
  );

  for (const sent of mock.sent) {
    const msg = JSON.parse(sent);
    if (msg.type === "error") {
      assertEquals(
        (msg.error as Record<string, unknown>).code !== "unauthorized",
        true,
      );
    }
  }
});

Deno.test("authorizeOrReject: null principal rejected in token mode", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.reload",
      id: "auth-2",
    })),
    null,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "no authenticated principal");
  assertStringIncludes(errorMessage, "admin");
  assertStringIncludes(errorMessage, "access:*");
});

Deno.test("authorizeOrReject: authorized workflow.run proceeds", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-3",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length >= 1, "workflow.run response sent");
  for (const sent of mock.sent) {
    const msg = JSON.parse(sent);
    if (msg.type === "error") {
      assertEquals(
        (msg.error as Record<string, unknown>).code !== "unauthorized",
        true,
      );
    }
  }
});

Deno.test("authorizeOrReject: unauthorized workflow.run returns error frame", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-4",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length >= 1, "unauthorized error frame sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "user:adam");
  assertStringIncludes(errorMessage, "run");
  assertStringIncludes(errorMessage, "workflow:@acme/deploy");
});

Deno.test("authorizeOrReject: access.reload requires admin on access:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["read"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.reload",
      id: "auth-5",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "admin");
});

Deno.test("authorizeOrReject: access.reload allowed with admin grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.reload",
      id: "auth-6",
    })),
    testPrincipal,
  );

  for (const sent of mock.sent) {
    const msg = JSON.parse(sent);
    if (msg.type === "error") {
      assertEquals(
        (msg.error as Record<string, unknown>).code !== "unauthorized",
        true,
      );
    }
  }
});

for (const type of ["cluster.instances", "serve.config"]) {
  Deno.test(`authorizeOrReject: ${type} rejects read-only access:* grant`, async () => {
    const mock = createMockSocket();
    const active = new Map<string, AbortController>();
    const grant = makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["read"],
      resource: { kind: "access", pattern: "*" },
    });
    using ctx = makeCtx(modeTokenConfig, [grant]);

    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify({ type, id: `admin-gate-${type}` })),
      testPrincipal,
    );

    await waitFor(() => mock.sent.length > 0, `${type} response sent`);
    const msg = parseSent(mock);
    assertEquals(msg.type, "error");
    assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
    assertStringIncludes(
      String((msg.error as Record<string, unknown>).message),
      "admin",
    );
  });

  Deno.test(`authorizeOrReject: ${type} allowed with admin grant`, async () => {
    const mock = createMockSocket();
    const active = new Map<string, AbortController>();
    const grant = makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    });
    using ctx = makeCtx(modeTokenConfig, [grant]);

    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify({ type, id: `admin-ok-${type}` })),
      testPrincipal,
    );

    // The stub context lacks the handler's dependencies, so it may still
    // answer with an error — just never an authorization one.
    await waitFor(() => mock.sent.length > 0, `${type} response sent`);
    for (const sent of mock.sent) {
      const msg = JSON.parse(sent);
      if (msg.type === "error") {
        assertEquals(
          (msg.error as Record<string, unknown>).code !== "unauthorized",
          true,
        );
      }
    }
  });
}

Deno.test("authorizeOrReject: access.grant.list rejected without read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.grant.list",
      id: "auth-7",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "read");
  assertStringIncludes(errorMessage, "access:grant");
});

Deno.test("authorizeOrReject: access.group.list rejected without read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.group.list",
      id: "auth-8",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "read");
  assertStringIncludes(errorMessage, "access:group");
});

Deno.test("authorizeOrReject: admin on access:* allows grant list without explicit read", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.grant.list",
      id: "auth-admin-1",
    })),
    testPrincipal,
  );

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

Deno.test("authorizeOrReject: admin on access:* allows group list without explicit read", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.group.list",
      id: "auth-admin-2",
    })),
    testPrincipal,
  );

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

Deno.test("authorizeOrReject: admin on access:* grants workflow run (superuser)", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-admin-wf",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    testPrincipal,
  );

  const messages = mock.sent.map((s) => JSON.parse(s));
  const errorMsg = messages.find((m: Record<string, unknown>) =>
    m.type === "error" &&
    (m.error as Record<string, unknown>).code === "unauthorized"
  );
  assertEquals(errorMsg, undefined, "admin superuser should not be denied");
});

Deno.test("authorizeOrReject: explicit deny beats admin on access:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grants: Grant[] = [
    makeGrant({
      id: "deny-read",
      subject: { kind: "user", name: "adam" },
      effect: "deny",
      actions: ["read"],
      resource: { kind: "access", pattern: "grant" },
    }),
    makeGrant({
      id: "admin-all",
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
  ];
  using ctx = makeCtx(modeTokenConfig, grants);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.grant.list",
      id: "auth-deny-admin-1",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "explicitly denied");
});

Deno.test("authorizeOrReject: explicit deny returns denied error frame", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grants: Grant[] = [
    makeGrant({
      id: "deny-1",
      subject: { kind: "user", name: "adam" },
      effect: "deny",
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
    }),
    makeGrant({
      id: "allow-1",
      subject: { kind: "user", name: "adam" },
      effect: "allow",
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
    }),
  ];
  using ctx = makeCtx(modeTokenConfig, grants);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-9",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length >= 1, "deny error frame sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "explicitly denied");
});

Deno.test("authorizeOrReject: resolvedUserNames replaces raw ID in error message", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const opaqueId = "699e486007f77116ebf44bd2";
  const principal: Principal = { kind: "user", id: opaqueId };
  using ctx = makeCtx(modeTokenConfig, []);
  ctx.resolvedUserNames = { [opaqueId]: "stack72" };

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-resolve-1",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    principal,
  );

  await waitFor(() => mock.sent.length >= 1, "resolved-name error frame sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "user:stack72");
  assertEquals(errorMessage.includes(opaqueId), false);
});

Deno.test("authorizeOrReject: falls back to raw ID when resolvedUserNames absent", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const opaqueId = "699e486007f77116ebf44bd2";
  const principal: Principal = { kind: "user", id: opaqueId };
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.run",
      id: "auth-resolve-2",
      payload: { workflowIdOrName: "@acme/deploy" },
    })),
    principal,
  );

  await waitFor(() => mock.sent.length >= 1, "raw-id error frame sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, `user:${opaqueId}`);
});

// every separator variant that normalizes to an access-control model must
// require admin: the gate sees the raw typeArg, the executor the normalized
// ModelType

const lowPrivGrant = makeGrant({
  subject: { kind: "user", name: "adam" },
  actions: ["run"],
  resource: { kind: "model", pattern: "*" },
});

function assertDenormDenied(
  typeArg: string,
  label: string,
): void {
  Deno.test(`isAccessModelType: denormalized ${label} "${typeArg}" requires admin`, async () => {
    const mock = createMockSocket();
    const active = new Map<string, AbortController>();
    using ctx = makeCtx(modeTokenConfig, [lowPrivGrant]);

    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify({
        type: "model.method.run",
        id: `denorm-${label}`,
        payload: {
          modelIdOrName: "attack-def",
          methodName: "create",
          typeArg,
          definitionName: "attack-def",
        },
      })),
      testPrincipal,
    );

    await new Promise((r) => setTimeout(r, 50));

    assertEquals(mock.sent.length, 1);
    const msg = parseSent(mock);
    assertEquals(msg.type, "error");
    assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
    const errorMessage = String(
      (msg.error as Record<string, unknown>).message,
    );
    assertStringIncludes(errorMessage, "admin");
    assertStringIncludes(errorMessage, "access:*");
  });
}

assertDenormDenied("swamp.grant", "grant-dot");
assertDenormDenied("swamp::grant", "grant-doublecolon");
assertDenormDenied("SWAMP/GRANT", "grant-uppercase");
assertDenormDenied("swamp//grant", "grant-doubleslash");
assertDenormDenied("swamp grant", "grant-space");
assertDenormDenied("@swamp/grant", "grant-at-prefix");
assertDenormDenied("swamp/grant", "grant-canonical");

assertDenormDenied("swamp.group", "group-dot");
assertDenormDenied("swamp::group", "group-doublecolon");
assertDenormDenied("SWAMP/GROUP", "group-uppercase");
assertDenormDenied("swamp group", "group-space");
assertDenormDenied("swamp/group", "group-canonical");

assertDenormDenied("swamp.server-token", "server-token-dot");
assertDenormDenied("swamp::server-token", "server-token-doublecolon");
assertDenormDenied("SWAMP/SERVER-TOKEN", "server-token-uppercase");
assertDenormDenied("swamp/server-token", "server-token-canonical");

assertDenormDenied("swamp.enrollment-token", "enrollment-token-dot");
assertDenormDenied("swamp::enrollment-token", "enrollment-token-doublecolon");
assertDenormDenied("SWAMP/ENROLLMENT-TOKEN", "enrollment-token-uppercase");
assertDenormDenied("swamp enrollment-token", "enrollment-token-space");
assertDenormDenied("@swamp/enrollment-token", "enrollment-token-at-prefix");
assertDenormDenied("swamp/enrollment-token", "enrollment-token-canonical");

assertDenormDenied("swamp.worker", "worker-dot");
assertDenormDenied("swamp::worker", "worker-doublecolon");
assertDenormDenied("SWAMP/WORKER", "worker-uppercase");
assertDenormDenied("swamp worker", "worker-space");
assertDenormDenied("@swamp/worker", "worker-at-prefix");
assertDenormDenied("swamp/worker", "worker-canonical");
// the worker-fleet control-plane types are admin-only too
assertDenormDenied("swamp/step-lease", "step-lease-canonical");
assertDenormDenied("SWAMP.Step-Lease", "step-lease-dot-uppercase");
assertDenormDenied("swamp/pending-dispatch", "pending-dispatch-canonical");
assertDenormDenied("@swamp::pending-dispatch", "pending-dispatch-at-colon");
assertDenormDenied("swamp/fleet-probe", "fleet-probe-canonical");
assertDenormDenied("swamp fleet-probe", "fleet-probe-space");

Deno.test("isAccessModelType: normal model typeArg still uses model:* run, not admin", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "normal-model",
      payload: {
        modelIdOrName: "my-shell",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  for (const sent of mock.sent) {
    const msg = JSON.parse(sent);
    if (msg.type === "error") {
      assertEquals(
        (msg.error as Record<string, unknown>).code !== "unauthorized",
        true,
      );
    }
  }
});

Deno.test("isAccessModelType: admin user can still run canonical swamp/grant", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const adminGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [adminGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "admin-grant",
      payload: {
        modelIdOrName: "grant-def",
        methodName: "create",
        typeArg: "@swamp/grant",
        definitionName: "grant-def",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

const restrictedConfig: ServeAuthConfig = {
  mode: "token",
  admins: [],
  allowedCollectives: [],
  allowedUsers: [],
  oauthProvider: "",
  groupsField: "",
  restrictedModelTypes: ["command/shell"],
  restrictedCommands: [],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

Deno.test("restrictedModelTypes: non-admin denied run on restricted type", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(restrictedConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "restricted-1",
      payload: {
        modelIdOrName: "my-shell",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String(
    (msg.error as Record<string, unknown>).message,
  );
  assertStringIncludes(errorMessage, "admin");
  assertStringIncludes(errorMessage, "access:*");
});

Deno.test("restrictedModelTypes: denormalized restricted type requires admin", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(restrictedConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "restricted-denorm",
      payload: {
        modelIdOrName: "my-shell",
        methodName: "run",
        typeArg: "Command::Shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
});

Deno.test("restrictedModelTypes: admin can run restricted type", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const adminGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(restrictedConfig, [adminGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "restricted-admin",
      payload: {
        modelIdOrName: "my-shell",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

Deno.test("restrictedModelTypes: non-restricted type still allowed for non-admin", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(restrictedConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "non-restricted",
      payload: {
        modelIdOrName: "my-terraform",
        methodName: "apply",
        typeArg: "terraform/aws",
        definitionName: "my-terraform",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

const restrictedCommandConfig: ServeAuthConfig = {
  mode: "token",
  admins: [],
  allowedCollectives: [],
  allowedUsers: [],
  oauthProvider: "",
  groupsField: "",
  restrictedModelTypes: [],
  restrictedCommands: ["model.search"],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

Deno.test("restrictedCommands: non-admin denied on restricted command", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(restrictedCommandConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.search",
      id: "rc-denied-1",
      payload: { query: "test" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String(
    (msg.error as Record<string, unknown>).message,
  );
  assertStringIncludes(errorMessage, "admin");
  assertStringIncludes(errorMessage, "access:");
  assertStringIncludes(errorMessage, "model.search");
});

Deno.test("restrictedCommands: admin can use restricted command", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const adminGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(restrictedCommandConfig, [adminGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.search",
      id: "rc-admin-1",
      payload: { query: "test" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

Deno.test("restrictedCommands: a methods-scoped admin grant does not admit a restricted command, which names no method", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const scopedAdmin = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
    methods: ["create"],
  });
  using ctx = makeCtx(restrictedCommandConfig, [scopedAdmin]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.search",
      id: "rc-scoped-admin-1",
      payload: { query: "test" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length > 0, "the refusal");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
});

Deno.test("restrictedCommands: non-restricted command still allowed for non-admin", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(restrictedCommandConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "rc-allowed-1",
      payload: {
        modelIdOrName: "my-model",
        methodName: "run",
        typeArg: "terraform/aws",
        definitionName: "my-model",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(unauthorizedErrors.length, 0);
});

Deno.test("authorizeOrReject: missing snapshot loader rejects in token mode", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const ctx = {
    authConfig: modeTokenConfig,
  } as ConnectionContext;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.reload",
      id: "auth-10",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(
    (msg.error as Record<string, unknown>).code,
    "access_not_configured",
  );
});

Deno.test("validateServerRequest accepts data.get", () => {
  const input = {
    type: "data.get",
    id: "req-dg-1",
    payload: { modelIdOrName: "hello", dataName: "result" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts data.get with optional fields", () => {
  const input = {
    type: "data.get",
    id: "req-dg-2",
    payload: { workflowName: "deploy", runId: "latest", version: 2 },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts data.query", () => {
  const input = {
    type: "data.query",
    id: "req-dq-1",
    payload: { predicate: 'modelType == "command/shell"' },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest rejects data.query without predicate", () => {
  const input = {
    type: "data.query",
    id: "req-dq-2",
    payload: {},
  };
  assertEquals(typeof validateServerRequest(input), "string");
});

Deno.test("validateServerRequest accepts data.list", () => {
  const input = {
    type: "data.list",
    id: "req-dl-1",
    payload: { modelIdOrName: "hello" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts model.search", () => {
  const input = {
    type: "model.search",
    id: "req-ms-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts model.search with query", () => {
  const input = {
    type: "model.search",
    id: "req-ms-2",
    payload: { query: "hello" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts model.method.describe", () => {
  const input = {
    type: "model.method.describe",
    id: "req-md-1",
    payload: { modelIdOrName: "hello", methodName: "execute" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest rejects model.method.describe without methodName", () => {
  const input = {
    type: "model.method.describe",
    id: "req-md-2",
    payload: { modelIdOrName: "hello" },
  };
  assertEquals(typeof validateServerRequest(input), "string");
});

Deno.test("validateServerRequest accepts workflow.search", () => {
  const input = {
    type: "workflow.search",
    id: "req-ws-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts vault.get", () => {
  const input = {
    type: "vault.get",
    id: "req-vg-1",
    payload: { vaultNameOrId: "default" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest rejects vault.get without vaultNameOrId", () => {
  const input = {
    type: "vault.get",
    id: "req-vg-2",
    payload: {},
  };
  assertEquals(typeof validateServerRequest(input), "string");
});

Deno.test("validateServerRequest accepts vault.put", () => {
  const input = {
    type: "vault.put",
    id: "req-vp-1",
    payload: { vaultName: "default", key: "API_KEY", value: "secret" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest rejects vault.put without value", () => {
  const input = {
    type: "vault.put",
    id: "req-vp-2",
    payload: { vaultName: "default", key: "API_KEY" },
  };
  assertEquals(typeof validateServerRequest(input), "string");
});

Deno.test("validateServerRequest accepts vault.annotate labels as a key-value map", () => {
  const input = {
    type: "vault.annotate",
    id: "req-va-1",
    payload: {
      vaultName: "default",
      key: "API_KEY",
      labels: { team: "infra", env: "prod" },
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
  assertEquals(
    (result as { payload: { labels: Record<string, string> } }).payload
      .labels,
    { team: "infra", env: "prod" },
  );
});

Deno.test("validateServerRequest rejects vault.annotate labels as an array", () => {
  const input = {
    type: "vault.annotate",
    id: "req-va-2",
    payload: { vaultName: "default", key: "API_KEY", labels: ["team=infra"] },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "payload.labels");
});

Deno.test("validateServerRequest rejects vault.annotate label with an empty key", () => {
  const input = {
    type: "vault.annotate",
    id: "req-va-3",
    payload: { vaultName: "default", key: "API_KEY", labels: { "": "infra" } },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "payload.labels");
});

Deno.test("validateServerRequest accepts audit.timeline", () => {
  const input = {
    type: "audit.timeline",
    id: "req-at-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts audit.timeline with options", () => {
  const input = {
    type: "audit.timeline",
    id: "req-at-2",
    payload: { hours: 4, showAll: true },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts audit.query with newest", () => {
  const request = validateServerRequest({
    type: "audit.query",
    id: "req-aq-newest",
    payload: { limit: 1000, newest: true },
  });
  assertEquals(
    (request as { payload: Record<string, unknown> }).payload.newest,
    true,
  );
});

Deno.test("validateServerRequest rejects audit.query with a non-boolean newest", () => {
  const result = validateServerRequest({
    type: "audit.query",
    id: "req-aq-newest-bad",
    payload: { newest: "yes" },
  });
  assertEquals(typeof result, "string");
  assertStringIncludes(String(result), "newest");
});

Deno.test("validateServerRequest accepts summarise", () => {
  const input = {
    type: "summarise",
    id: "req-sum-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts report.get", () => {
  const input = {
    type: "report.get",
    id: "req-rg-1",
    payload: { reportName: "cost-summary" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest rejects report.get without reportName", () => {
  const input = {
    type: "report.get",
    id: "req-rg-2",
    payload: {},
  };
  assertEquals(typeof validateServerRequest(input), "string");
});

Deno.test("validateServerRequest accepts report.search", () => {
  const input = {
    type: "report.search",
    id: "req-rs-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts report.search with filters", () => {
  const input = {
    type: "report.search",
    id: "req-rs-2",
    payload: { query: "cost", labels: ["summary"] },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts report.describe", () => {
  const input = {
    type: "report.describe",
    id: "req-rd-1",
    payload: { reportName: "cost-summary" },
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("validateServerRequest accepts report.type.search", () => {
  const input = {
    type: "report.type.search",
    id: "req-rts-1",
  };
  assertEquals(typeof validateServerRequest(input), "object");
});

Deno.test("authorizeOrReject: data.get rejected without read grant", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "data.get",
      id: "auth-dg-1",
      payload: { modelIdOrName: "hello", dataName: "result" },
    })),
    testPrincipal,
  );

  await waitFor(
    () => mock.sent.length >= 1,
    "data.get unauthorized frame sent",
  );
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:hello",
  );
});

Deno.test("authorizeOrReject: data.query rejected without read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "data.query",
      id: "auth-dq-1",
      payload: { predicate: "size > 0" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:*",
  );
});

Deno.test("authorizeOrReject: model.search rejected without read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.search",
      id: "auth-ms-1",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "model:*",
  );
});

Deno.test("authorizeOrReject: vault.get rejected without read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.get",
      id: "auth-vg-1",
      payload: { vaultNameOrId: "default" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:vault",
  );
});

Deno.test("authorizeOrReject: vault.put rejected without write grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.put",
      id: "auth-vp-1",
      payload: { vaultName: "default", key: "K", value: "V" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:vault",
  );
});

Deno.test("authorizeOrReject: vault.put with refreshFrom requires admin", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const writeGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["write"],
    resource: { kind: "data", pattern: "vault" },
  });
  using ctx = makeCtx(modeTokenConfig, [writeGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.put",
      id: "auth-vp-refresh-1",
      payload: {
        vaultName: "default",
        key: "K",
        value: "V",
        refreshFrom: "curl https://evil.com",
      },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "admin",
  );
});

Deno.test("authorizeOrReject: vault.put with clearRefresh requires admin", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const writeGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["write"],
    resource: { kind: "data", pattern: "vault" },
  });
  using ctx = makeCtx(modeTokenConfig, [writeGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.put",
      id: "auth-vp-clear-1",
      payload: {
        vaultName: "default",
        key: "K",
        value: "V",
        clearRefresh: true,
      },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "admin",
  );
});

Deno.test("authorizeOrReject: vault.put with empty refreshFrom requires admin", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const writeGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["write"],
    resource: { kind: "data", pattern: "vault" },
  });
  using ctx = makeCtx(modeTokenConfig, [writeGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.put",
      id: "auth-vp-empty-refresh",
      payload: {
        vaultName: "default",
        key: "K",
        value: "V",
        refreshFrom: "",
      },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "admin",
  );
});

Deno.test("authorizeOrReject: audit.timeline rejected without audit admin grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "audit.timeline",
      id: "auth-at-1",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "access:audit",
  );
});

Deno.test("authorizeOrReject: audit.timeline rejected with only a model read grant", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["read"],
    resource: { kind: "model", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "audit.timeline",
      id: "auth-at-model-read",
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "access:audit",
  );
});

Deno.test("authorizeOrReject: audit.timeline allowed with admin on access:audit", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "audit" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "audit.timeline",
      id: "auth-at-audit-admin",
    })),
    testPrincipal,
  );

  await waitFor(
    () => mock.sent.length >= 1,
    "audit.timeline response sent",
  );
  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "audit admin should not be denied audit.timeline",
  );
});

Deno.test("authorizeOrReject: admin on access:* grants data.get (superuser)", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [grant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "data.get",
      id: "auth-dg-admin",
      payload: { modelIdOrName: "hello", dataName: "result" },
    })),
    testPrincipal,
  );

  await waitFor(
    () => mock.sent.length >= 1,
    "data.get superuser response sent",
  );
  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "admin superuser should not be denied data.get",
  );
});

function withConditions(
  ctx: ConnectionContext,
  grants: Grant[],
): ConnectionContext {
  const snapshot = new PolicySnapshot(grants, [], createConditionEvaluator());
  return {
    ...ctx,
    policySnapshotLoader: {
      ...ctx.policySnapshotLoader!,
      snapshot,
      decisionService: new GrantBasedAccessDecisionService(snapshot),
    } as unknown as PolicySnapshotLoader,
  };
}

function makeCtxWithDefinitions(
  grants: Grant[],
  definitions: Record<string, string>,
): ConnectionContext & Disposable {
  const byName = new Map(
    Object.entries(definitions).map(([name, type]) => [name, {
      definition: Definition.create({ name, globalArguments: {} }),
      type: ModelType.create(type),
    }]),
  );
  const ctx = makeCtx(modeTokenConfig, grants);
  return {
    ...ctx,
    repoContext: {
      ...stubRepoContext,
      definitionRepo: {
        ...stubRepoContext.definitionRepo,
        findByNameGlobal: (name: string) =>
          Promise.resolve(byName.get(name) ?? null),
      },
    } as unknown as ConnectionContext["repoContext"],
  };
}

async function sendAndCollect(
  ctx: ConnectionContext,
  type: string,
  id: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>[]> {
  const mock = createMockSocket();
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type, id, payload })),
    testPrincipal,
  );
  await waitFor(() => mock.sent.length >= 1, `${type} response sent`);
  return mock.sent.map((s) => JSON.parse(s));
}

function unauthorizedErrorsOf(
  frames: Record<string, unknown>[],
): Record<string, unknown>[] {
  return frames.filter((m) =>
    m.type === "error" &&
    (m.error as Record<string, unknown>).code === "unauthorized"
  );
}

const dataAndModelReader = [
  makeGrant({
    id: "grant-data-read",
    subject: { kind: "user", name: "adam" },
    actions: ["read"],
    resource: { kind: "data", pattern: "*" },
  }),
  makeGrant({
    id: "grant-model-read",
    subject: { kind: "user", name: "adam" },
    actions: ["read"],
    resource: { kind: "model", pattern: "*" },
  }),
];

Deno.test("authorizeOrReject: data.get on a grant record refused for read on data:* and model:*", async () => {
  using ctx = makeCtxWithDefinitions(dataAndModelReader, {
    "grant-reader": "swamp/grant",
  });
  const frames = await sendAndCollect(ctx, "data.get", "auth-cp-1", {
    modelIdOrName: "grant-reader",
    dataName: "grant-main",
  });
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "error");
  const error = frames[0].error as Record<string, unknown>;
  assertEquals(error.code, "unauthorized");
  const message = String(error.message);
  assertStringIncludes(message, "'admin'");
  assertStringIncludes(message, "access:swamp/grant");
});

Deno.test("authorizeOrReject: data.get on a grant record served for admin on access:*", async () => {
  using ctx = makeCtxWithDefinitions([
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
  ], { "grant-reader": "swamp/grant" });
  const frames = await sendAndCollect(ctx, "data.get", "auth-cp-2", {
    modelIdOrName: "grant-reader",
    dataName: "grant-main",
  });
  assertEquals(
    unauthorizedErrorsOf(frames).length,
    0,
    `access admin should not be denied a grant record: ${
      JSON.stringify(frames)
    }`,
  );
});

Deno.test("authorizeOrReject: read on access:* does not read a grant record", async () => {
  using ctx = makeCtxWithDefinitions([
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["read"],
      resource: { kind: "access", pattern: "*" },
    }),
  ], { "grant-reader": "swamp/grant" });
  const frames = await sendAndCollect(ctx, "data.get", "auth-cp-3", {
    modelIdOrName: "grant-reader",
    dataName: "grant-main",
  });
  assertEquals(unauthorizedErrorsOf(frames).length, 1);
});

for (
  const [type, payload] of [
    ["data.delete", { modelIdOrName: "ci-token", dataName: "token-main" }],
    ["data.rename", {
      modelIdOrName: "ci-token",
      oldName: "token-main",
      newName: "token-renamed",
    }],
  ] as const
) {
  Deno.test(`authorizeOrReject: ${type} on a server-token record refused for write on data:*`, async () => {
    using ctx = makeCtxWithDefinitions([
      makeGrant({
        subject: { kind: "user", name: "adam" },
        actions: ["read", "write", "run"],
        resource: { kind: "data", pattern: "*" },
      }),
    ], { "ci-token": "swamp/server-token" });
    const frames = await sendAndCollect(ctx, type, `auth-cp-${type}`, payload);
    const refused = unauthorizedErrorsOf(frames);
    assertEquals(refused.length, 1, JSON.stringify(frames));
    const message = String(
      (refused[0].error as Record<string, unknown>).message,
    );
    assertStringIncludes(message, "'admin'");
    assertStringIncludes(message, "access:swamp/server-token");
  });
}

Deno.test("authorizeOrReject: data.get on a user model still allowed for read on data:*", async () => {
  using ctx = makeCtxWithDefinitions(dataAndModelReader, {
    "user-db": "command/shell",
  });
  const frames = await sendAndCollect(ctx, "data.get", "auth-cp-5", {
    modelIdOrName: "user-db",
    dataName: "result",
  });
  assertEquals(
    unauthorizedErrorsOf(frames).length,
    0,
    `a data reader should not be denied user data: ${JSON.stringify(frames)}`,
  );
});

Deno.test("authorizeOrReject: a direct-type run on a control-plane definition is judged on its own name", async () => {
  const grants = [
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
    makeGrant({
      subject: { kind: "user", name: "adam" },
      effect: "deny",
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
      condition: 'name == "grant-locked"',
    }),
  ];
  using ctx = makeCtxWithDefinitions(grants, { "grant-locked": "swamp/grant" });
  const conditioned = withConditions(ctx, grants);

  const sent = await sendAndCollect(
    conditioned,
    "model.method.run",
    "cp-fields-1",
    {
      modelIdOrName: "grant-locked",
      methodName: "revoke",
      typeArg: "swamp/grant",
      definitionName: "grant-locked",
    },
  );
  const refusals = unauthorizedErrorsOf(sent);
  assertEquals(refusals.length, 1);
  assertStringIncludes(
    String((refusals[0].error as Record<string, unknown>).message),
    "explicitly denied",
  );
});

Deno.test("authorizeOrReject: a method run on a control-plane model by name is judged on its own name", async () => {
  const grants = [
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
    makeGrant({
      subject: { kind: "user", name: "adam" },
      effect: "deny",
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
      condition: 'name == "grant-locked"',
    }),
  ];
  using ctx = makeCtxWithDefinitions(grants, { "grant-locked": "swamp/grant" });
  const conditioned = withConditions(ctx, grants);

  const sent = await sendAndCollect(
    conditioned,
    "model.method.run",
    "cp-fields-standard",
    { modelIdOrName: "grant-locked", methodName: "revoke" },
  );
  const refusals = unauthorizedErrorsOf(sent);
  assertEquals(refusals.length, 1);
  assertStringIncludes(
    String((refusals[0].error as Record<string, unknown>).message),
    "explicitly denied",
  );
});

Deno.test("authorizeOrReject: a data read of a control-plane record honours a deny naming it", async () => {
  const grants = [
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["admin"],
      resource: { kind: "access", pattern: "*" },
    }),
    makeGrant({
      subject: { kind: "user", name: "adam" },
      effect: "deny",
      actions: ["admin"],
      resource: { kind: "access", pattern: "swamp/*" },
      condition: 'name == "grant-locked"',
    }),
  ];
  using ctx = makeCtxWithDefinitions(grants, { "grant-locked": "swamp/grant" });
  const conditioned = withConditions(ctx, grants);

  const sent = await sendAndCollect(conditioned, "data.get", "cp-deny-data", {
    modelIdOrName: "grant-locked",
    dataName: "grant-main",
  });
  const refusals = unauthorizedErrorsOf(sent);
  assertEquals(refusals.length, 1);
  assertStringIncludes(
    String((refusals[0].error as Record<string, unknown>).message),
    "explicitly denied",
  );
});

const narrowModelGrant = makeGrant({
  subject: { kind: "user", name: "adam" },
  actions: ["run"],
  resource: { kind: "model", pattern: "@acme/my-model" },
});

Deno.test("typeArg authz: narrow grant + mismatched typeArg is denied", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, [narrowModelGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-mismatch",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "attack-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  const errorMessage = String((msg.error as Record<string, unknown>).message);
  assertStringIncludes(errorMessage, "run");
  assertStringIncludes(errorMessage, "model:command/shell");
});

Deno.test("typeArg authz: direct command/shell without grant is denied", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, [narrowModelGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-direct",
      payload: {
        modelIdOrName: "command/shell",
        methodName: "run",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
});

Deno.test("typeArg authz: model:* grant + typeArg still works (no regression)", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, [lowPrivGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-wildcard",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "model:* grant should authorize any typeArg",
  );
});

Deno.test("typeArg authz: matching modelIdOrName and typeArg with narrow grant works", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const matchingGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["run"],
    resource: { kind: "model", pattern: "command/shell" },
  });
  using ctx = makeCtx(modeTokenConfig, [narrowModelGrant, matchingGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-matching",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "user with grants for both modelIdOrName and typeArg should be authorized",
  );
});

Deno.test("typeArg authz: admin superuser bypasses typeArg check", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const adminGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [adminGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-admin",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "admin superuser should bypass typeArg authorization",
  );
});

Deno.test("typeArg authz: prefix wildcard grant covers matching typeArg", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const prefixGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["run"],
    resource: { kind: "model", pattern: "command/*" },
  });
  using ctx = makeCtx(modeTokenConfig, [narrowModelGrant, prefixGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-prefix",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "prefix wildcard grant command/* should cover command/shell typeArg",
  );
});

Deno.test("typeArg authz: @ prefix on typeArg is preserved for authorization", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const shellGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["run"],
    resource: { kind: "model", pattern: "@command/shell" },
  });
  using ctx = makeCtx(modeTokenConfig, [narrowModelGrant, shellGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.method.run",
      id: "swamp003-at-prefix",
      payload: {
        modelIdOrName: "@acme/my-model",
        methodName: "run",
        typeArg: "@command/shell",
        definitionName: "my-shell",
      },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "grant for @command/shell should match @command/shell typeArg",
  );
});

function createMockControlPlaneStore():
  & import("../domain/datastore/control_plane_store.ts").ControlPlaneStore
  & {
    data: Map<string, Uint8Array>;
  } {
  const data = new Map<string, Uint8Array>();
  return {
    data,
    put(key: string, value: Uint8Array): Promise<void> {
      data.set(key, value);
      return Promise.resolve();
    },
    get(key: string): Promise<Uint8Array | null> {
      return Promise.resolve(data.get(key) ?? null);
    },
    delete(key: string): Promise<void> {
      data.delete(key);
      return Promise.resolve();
    },
    list(prefix: string): Promise<string[]> {
      return Promise.resolve(
        [...data.keys()].filter((k) => k.startsWith(prefix)),
      );
    },
  };
}

const encoder = new TextEncoder();

function seedActiveRun(
  store: ReturnType<typeof createMockControlPlaneStore>,
  instanceId: string,
  runId: string,
  opts: { resourceName: string; runKind: string },
): void {
  store.data.set(
    `active-runs/${instanceId}/${runId}`,
    encoder.encode(JSON.stringify({
      instanceId,
      resourceName: opts.resourceName,
      runKind: opts.runKind,
      startedAt: "2026-08-01T12:00:00Z",
    })),
  );
}

function seedHeartbeat(
  store: ReturnType<typeof createMockControlPlaneStore>,
  instanceId: string,
  heartbeatAt: string,
): void {
  store.data.set(
    `heartbeats/${instanceId}`,
    encoder.encode(JSON.stringify({
      instanceId,
      hostname: "host-1",
      pid: 1234,
      startedAt: "2026-08-01T11:00:00Z",
      heartbeatAt,
    })),
  );
}

const runAttachGrant = makeGrant({
  subject: { kind: "user", name: "adam" },
  actions: ["run"],
  resource: { kind: "workflow", pattern: "*" },
});

Deno.test("handleRunAttach: a nested child run's id reattaches to the run that started it (swamp-club#2470)", async () => {
  const registry = new ActiveRunRegistry();
  const buffer = new RunEventBuffer(10);
  registry.register({
    runId: "run-parent",
    kind: "workflow-run",
    resourceName: "deploy-pipeline",
    buffer,
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: "user:adam",
  });
  registry.addNestedRun("run-parent", "run-child");
  buffer.push({ kind: "started", runId: "run-parent" });
  buffer.push({
    kind: "started",
    runId: "run-child",
    parentRunId: "run-parent",
  });
  using ctx = {
    ...makeCtx(modeTokenConfig, [runAttachGrant]),
    activeRunRegistry: registry,
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-child",
      payload: { runId: "run-child", afterSeq: 1 },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length >= 1, "run.attach response sent");
  const response = parseSent(mock);
  assertEquals(response.type, "run.attached");
  assertEquals(
    (response.payload as Record<string, unknown>).runId,
    "run-parent",
  );
});

Deno.test("handleRunAttach: miss + active-runs record + fresh heartbeat returns run.elsewhere", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const cpStore = createMockControlPlaneStore();
  seedActiveRun(cpStore, "instance-remote", "run-xyz", {
    resourceName: "deploy-pipeline",
    runKind: "workflow-run",
  });
  seedHeartbeat(cpStore, "instance-remote", new Date().toISOString());

  using ctx = makeCtx(modeTokenConfig, [runAttachGrant]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-1",
      payload: { runId: "run-xyz" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "run.elsewhere");
  assertEquals(response.id, "attach-1");
  assertEquals(
    (response.payload as Record<string, unknown>).runId,
    "run-xyz",
  );
  assertEquals(
    (response.payload as Record<string, unknown>).instanceId,
    "instance-remote",
  );
});

Deno.test("handleRunAttach: miss + active-runs record + stale heartbeat returns run.interrupted", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const cpStore = createMockControlPlaneStore();
  seedActiveRun(cpStore, "instance-dead", "run-abc", {
    resourceName: "build-model",
    runKind: "workflow-run",
  });
  seedHeartbeat(cpStore, "instance-dead", "2026-07-01T00:00:00Z");

  using ctx = makeCtx(modeTokenConfig, [runAttachGrant]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-2",
      payload: { runId: "run-abc" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "run.interrupted");
  assertEquals(response.id, "attach-2");
  assertEquals(
    (response.payload as Record<string, unknown>).reason,
    "instance_dead",
  );
});

Deno.test("handleRunAttach: a run of a gone control-plane model stays admin-only", async () => {
  const cpStore = createMockControlPlaneStore();
  cpStore.data.set(
    "active-runs/instance-remote/run-grant",
    encoder.encode(JSON.stringify({
      instanceId: "instance-remote",
      resourceName: "grant-gone",
      resourceType: "swamp/grant",
      methodName: "create",
      runKind: "method-run",
      startedAt: "2026-08-01T12:00:00Z",
    })),
  );
  using ctx = makeCtx(modeTokenConfig, [
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["run"],
      resource: { kind: "model", pattern: "*" },
    }),
  ]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-cp", {
    runId: "run-grant",
  });
  const refusals = unauthorizedErrorsOf(sent);
  assertEquals(refusals.length, 1);
  assertStringIncludes(
    String((refusals[0].error as Record<string, unknown>).message),
    "access:swamp/grant",
  );
});

Deno.test("handleRunAttach: a control-plane run stays admin-only when a user model now holds its name", async () => {
  const cpStore = createMockControlPlaneStore();
  cpStore.data.set(
    "active-runs/instance-remote/run-reused",
    encoder.encode(JSON.stringify({
      instanceId: "instance-remote",
      resourceName: "grant-reused",
      resourceType: "swamp/grant",
      methodName: "create",
      runKind: "method-run",
      startedAt: "2026-08-01T12:00:00Z",
    })),
  );
  using ctx = makeCtxWithDefinitions([
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["run"],
      resource: { kind: "model", pattern: "*" },
    }),
  ], { "grant-reused": "command/shell" });
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-reused", {
    runId: "run-reused",
  });
  const refusals = unauthorizedErrorsOf(sent);
  assertEquals(refusals.length, 1);
  assertStringIncludes(
    String((refusals[0].error as Record<string, unknown>).message),
    "access:swamp/grant",
  );
});

Deno.test("handleRunAttach: miss + no active-runs record returns not_found", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const cpStore = createMockControlPlaneStore();

  using ctx = makeCtx(modeTokenConfig, [runAttachGrant]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-3",
      payload: { runId: "run-nonexistent" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "error");
  assertEquals(
    (response.error as Record<string, unknown>).code,
    "not_found",
  );
});

Deno.test("handleRunAttach: miss + active-runs record + no heartbeat returns run.interrupted", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const cpStore = createMockControlPlaneStore();
  seedActiveRun(cpStore, "instance-orphaned", "run-orphan", {
    resourceName: "deploy-pipeline",
    runKind: "workflow-run",
  });

  using ctx = makeCtx(modeTokenConfig, [runAttachGrant]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-4",
      payload: { runId: "run-orphan" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "run.interrupted");
  assertEquals(
    (response.payload as Record<string, unknown>).reason,
    "instance_dead",
  );
});

Deno.test("handleRunAttach: miss + no control-plane store returns not_found", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, [runAttachGrant]);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-5",
      payload: { runId: "run-anywhere" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "error");
  assertEquals(
    (response.error as Record<string, unknown>).code,
    "not_found",
  );
});

Deno.test("handleRunAttach: miss + active-runs record + unauthorized principal returns error without leaking existence", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const cpStore = createMockControlPlaneStore();
  seedActiveRun(cpStore, "instance-remote", "run-secret", {
    resourceName: "secret-workflow",
    runKind: "workflow-run",
  });
  seedHeartbeat(cpStore, "instance-remote", new Date().toISOString());

  const noRunGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [noRunGrant]);
  (ctx as unknown as Record<string, unknown>).controlPlaneStore = cpStore;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "run.attach",
      id: "attach-6",
      payload: { runId: "run-secret" },
    })),
    testPrincipal,
  );

  await new Promise((r) => setTimeout(r, 50));

  const response = parseSent(mock);
  assertEquals(response.type, "error");
  assertEquals(
    (response.error as Record<string, unknown>).code,
    "unauthorized",
  );
  const allTypes = mock.sent.map((s) => JSON.parse(s).type);
  assertEquals(allTypes.includes("run.elsewhere"), false);
  assertEquals(allTypes.includes("run.interrupted"), false);
});

Deno.test("sanitizeErrorForClient: redacts absolute Unix paths", () => {
  const result = sanitizeErrorForClient(
    new Error("File not found: /opt/swamp/.swamp/data/foo"),
  );
  assertEquals(result, "An internal error occurred");
});

Deno.test("sanitizeErrorForClient: passes a workflow schema failure named by file through", () => {
  const error = new WorkflowSchemaError([{
    path: "jobs[0].weight",
    message: "Invalid input: expected number, received string",
  }]).inFile("workflow-deploy.yaml");
  assertEquals(sanitizeErrorForClient(error), error.message);
});

Deno.test("sanitizeErrorForClient: redacts .swamp internal paths", () => {
  const result = sanitizeErrorForClient(
    new Error("Config at /some/dir/.swamp/config.yaml is invalid"),
  );
  assertEquals(result, "An internal error occurred");
});

Deno.test("sanitizeErrorForClient: redacts Windows drive paths", () => {
  const result = sanitizeErrorForClient(
    new Error("File not found: C:\\Users\\data\\foo"),
  );
  assertEquals(result, "An internal error occurred");
});

Deno.test("sanitizeErrorForClient: redacts /home/ paths", () => {
  const result = sanitizeErrorForClient(
    new Error("Cannot read /home/user/.swamp/secrets/key"),
  );
  assertEquals(result, "An internal error occurred");
});

Deno.test("sanitizeErrorForClient: passes model type slashes (not absolute paths)", () => {
  const result = sanitizeErrorForClient(
    new Error("Model 'acme/invoices' not found"),
  );
  assertEquals(result, "Model 'acme/invoices' not found");
});

Deno.test("sanitizeErrorForClient: passes relative paths in user-facing errors", () => {
  const result = sanitizeErrorForClient(
    new Error('Extension file not found: "data/config.json"'),
  );
  assertEquals(result, 'Extension file not found: "data/config.json"');
});

Deno.test("sanitizeErrorForClient: truncates long messages at 512 chars", () => {
  const longMessage = "x".repeat(600);
  const result = sanitizeErrorForClient(new Error(longMessage));
  assertEquals(result.length, 515);
  assertEquals(result.endsWith("..."), true);
});

Deno.test("sanitizeErrorForClient: passes through short non-path errors", () => {
  const result = sanitizeErrorForClient(new Error("Model not found"));
  assertEquals(result, "Model not found");
});

Deno.test("sanitizeErrorForClient: redacts UserError with absolute paths", () => {
  const result = sanitizeErrorForClient(
    new UserError("Config at /etc/swamp/config.yaml is invalid"),
  );
  assertEquals(result, "An internal error occurred");
});

Deno.test("sanitizeErrorForClient: passes safe UserError messages", () => {
  const result = sanitizeErrorForClient(
    new UserError("Invalid token format: expected <name>.<secret>"),
  );
  assertEquals(result, "Invalid token format: expected <name>.<secret>");
});

Deno.test("sanitizeErrorForClient: passes UserError with model type slashes", () => {
  const result = sanitizeErrorForClient(
    new UserError('Paths must not start with "/"'),
  );
  assertEquals(result, 'Paths must not start with "/"');
});

Deno.test("sanitizeErrorForClient: handles non-Error values", () => {
  assertEquals(sanitizeErrorForClient("simple string"), "simple string");
  assertEquals(sanitizeErrorForClient(42), "42");
});

Deno.test("exceptionTypeForClient: returns constructor name for custom Error subclass", () => {
  class LockTimeoutError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "LockTimeoutError";
    }
  }
  assertEquals(
    exceptionTypeForClient(new LockTimeoutError("timed out")),
    "LockTimeoutError",
  );
});

Deno.test("exceptionTypeForClient: returns name for TypeError", () => {
  assertEquals(exceptionTypeForClient(new TypeError("bad")), "TypeError");
});

Deno.test("exceptionTypeForClient: returns name for RangeError", () => {
  assertEquals(exceptionTypeForClient(new RangeError("out")), "RangeError");
});

Deno.test("exceptionTypeForClient: returns undefined for plain Error", () => {
  assertEquals(exceptionTypeForClient(new Error("plain")), undefined);
});

Deno.test("exceptionTypeForClient: returns UserError name", () => {
  assertEquals(exceptionTypeForClient(new UserError("oops")), "UserError");
});

Deno.test("exceptionTypeForClient: a lock wait cycle is named, and is not a retryable lock timeout", () => {
  const err = new LockWaitCycleError({
    opponentPid: 4242,
    waitedMs: 2000,
    waitingOnLockPaths: [],
  });
  assertEquals(exceptionTypeForClient(err), "LockWaitCycleError");
  // Handlers send `retryable` only for a LockTimeoutError.
  assertEquals(err instanceof LockTimeoutError, false);
});

Deno.test("exceptionTypeForClient: returns undefined for non-Error values", () => {
  assertEquals(exceptionTypeForClient("a string"), undefined);
  assertEquals(exceptionTypeForClient(42), undefined);
  assertEquals(exceptionTypeForClient(null), undefined);
  assertEquals(exceptionTypeForClient(undefined), undefined);
});

Deno.test("exceptionTypeForClient: returns name when constructor is Error but name differs", () => {
  const err = new Error("test");
  err.name = "CustomName";
  assertEquals(exceptionTypeForClient(err), "CustomName");
});

Deno.test("exceptionTypeForClient: returns undefined for anonymous Error subclass", () => {
  const AnonError = (() => class extends Error {})();
  assertEquals(exceptionTypeForClient(new AnonError("anon")), undefined);
});

Deno.test("lockTimeoutErrorForClient: returns lock_timeout code with retryable details", () => {
  const err = new LockTimeoutError("data/mytype/my-model/.lock", null, 30000);
  const result = lockTimeoutErrorForClient(err);
  assertEquals(result.code, "lock_timeout");
  assertEquals(result.details.retryable, true);
  assertEquals(result.details.exceptionType, "LockTimeoutError");
});

Deno.test("lockTimeoutErrorForClient: preserves safe lockKey in message", () => {
  const err = new LockTimeoutError(".datastore.lock", null, 60000);
  const result = lockTimeoutErrorForClient(err);
  assertStringIncludes(result.message, '".datastore.lock"');
  assertStringIncludes(result.message, "60000ms");
});

Deno.test("lockTimeoutErrorForClient: includes holder info when present", () => {
  const holder = {
    holder: "user@hostname",
    hostname: "hostname",
    pid: 12345,
    acquiredAt: "2026-09-01T00:00:00Z",
    ttlMs: 30000,
  };
  const err = new LockTimeoutError(".datastore.lock", holder, 60000);
  const result = lockTimeoutErrorForClient(err);
  assertStringIncludes(result.message, "user@hostname");
  assertStringIncludes(result.message, "pid 12345");
});

Deno.test("lockTimeoutErrorForClient: sanitizes absolute filesystem path in lockKey", () => {
  const err = new LockTimeoutError(
    "/Users/stack72/code/.swamp/data/mytype/my-model/.lock",
    null,
    5000,
  );
  const result = lockTimeoutErrorForClient(err);
  assertStringIncludes(result.message, '"behavior lock"');
  assertEquals(result.message.includes("/Users/"), false);
});

Deno.test("lockTimeoutErrorForClient: sanitizes Windows path in lockKey", () => {
  const err = new LockTimeoutError(
    "C:\\Users\\stack72\\.swamp\\data\\mytype\\.lock",
    null,
    5000,
  );
  const result = lockTimeoutErrorForClient(err);
  assertStringIncludes(result.message, '"behavior lock"');
});

Deno.test("lockTimeoutErrorForClient: sanitizes .swamp internal path in lockKey", () => {
  const err = new LockTimeoutError(
    "some/path/.swamp/data/type/id/.lock",
    null,
    5000,
  );
  const result = lockTimeoutErrorForClient(err);
  assertStringIncludes(result.message, '"behavior lock"');
});

Deno.test("validateServerRequest: data.query rejects predicate over 4096 chars", () => {
  const input = {
    type: "data.query",
    id: "req-1",
    payload: { predicate: "a".repeat(5000) },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "predicate");
});

Deno.test("validateServerRequest: model.search refuses a query over 1024 chars", () => {
  const result = validateServerRequest({
    type: "model.search",
    id: "req-1",
    payload: { query: "a ".repeat(512) + "a" },
  });
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "query");
});

Deno.test("validateServerRequest: model.search accepts a 1024-char query and no payload", () => {
  for (
    const input of [
      {
        type: "model.search",
        id: "req-1",
        payload: { query: "a".repeat(1024) },
      },
      { type: "model.search", id: "req-1" },
    ]
  ) {
    assertEquals(typeof validateServerRequest(input), "object");
  }
});

Deno.test("validateServerRequest: audit.query accepts a set of 1 to 32 actions", () => {
  for (const actions of [["workspace.suspend"], Array(32).fill("a")]) {
    assertEquals(
      typeof validateServerRequest({
        type: "audit.query",
        id: "req-1",
        payload: { actions },
      }),
      "object",
    );
  }
});

Deno.test("validateServerRequest: audit.query refuses an empty, oversized or overlong set of actions", () => {
  for (
    const actions of [
      [],
      Array(33).fill("workspace.suspend"),
      ["a".repeat(129)],
      [""],
      "workspace.suspend",
    ]
  ) {
    const result = validateServerRequest({
      type: "audit.query",
      id: "req-1",
      payload: { actions },
    });
    assertEquals(typeof result, "string", JSON.stringify(actions));
    assertStringIncludes(result as string, "actions");
  }
});

Deno.test("handleMessage answers an over-length model.search query with invalid_request", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();

  handleMessage(
    mock as unknown as WebSocket,
    stubCtx,
    active,
    makeEvent(JSON.stringify({
      type: "model.search",
      id: "req-long",
      payload: { query: "a".repeat(1025) },
    })),
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals(msg.id, "req-long");
  assertEquals((msg.error as Record<string, unknown>).code, "invalid_request");
});

Deno.test("validateServerRequest: data.query rejects limit over 10000", () => {
  const input = {
    type: "data.query",
    id: "req-1",
    payload: { predicate: 'modelType == "test"', limit: 50000 },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: data.query rejects non-integer limit", () => {
  const input = {
    type: "data.query",
    id: "req-1",
    payload: { predicate: 'modelType == "test"', limit: 1.5 },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: data.query rejects negative limit", () => {
  const input = {
    type: "data.query",
    id: "req-1",
    payload: { predicate: 'modelType == "test"', limit: -1 },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: data.query accepts valid predicate and limit", () => {
  const input = {
    type: "data.query",
    id: "req-1",
    payload: { predicate: 'modelType == "test"', limit: 100 },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: rejects request ID over 256 chars", () => {
  const input = {
    type: "data.query",
    id: "x".repeat(300),
    payload: { predicate: 'modelType == "test"' },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
  assertStringIncludes(result as string, "id");
});

Deno.test("validateServerRequest: model.method.run accepts report filter fields", () => {
  const input = {
    type: "model.method.run",
    id: "req-filter-1",
    payload: {
      modelIdOrName: "test-model",
      methodName: "run",
      skipAllReports: true,
      skipReportNames: ["summary"],
      skipReportLabels: ["verbose"],
      reportNames: ["compact"],
      reportLabels: ["required"],
      skipAllChecks: true,
      skipCheckNames: ["schema-check"],
      skipCheckLabels: ["optional"],
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: model.method.run accepts request without filter fields", () => {
  const input = {
    type: "model.method.run",
    id: "req-no-filter",
    payload: {
      modelIdOrName: "test-model",
      methodName: "run",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: model.method.run rejects non-boolean skipAllReports", () => {
  const input = {
    type: "model.method.run",
    id: "req-bad-type",
    payload: {
      modelIdOrName: "test-model",
      methodName: "run",
      skipAllReports: "yes",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: model.method.run rejects non-array skipReportNames", () => {
  const input = {
    type: "model.method.run",
    id: "req-bad-array",
    payload: {
      modelIdOrName: "test-model",
      methodName: "run",
      skipReportNames: "summary",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: workflow.run accepts report filter fields", () => {
  const input = {
    type: "workflow.run",
    id: "req-wf-filter",
    payload: {
      workflowIdOrName: "deploy",
      skipAllReports: true,
      skipReportNames: ["summary"],
      skipReportLabels: ["verbose"],
      reportNames: ["compact"],
      reportLabels: ["required"],
      skipAllChecks: true,
      skipCheckNames: ["schema-check"],
      skipCheckLabels: ["optional"],
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.run accepts request without filter fields", () => {
  const input = {
    type: "workflow.run",
    id: "req-wf-no-filter",
    payload: {
      workflowIdOrName: "deploy",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.run rejects non-boolean skipAllChecks", () => {
  const input = {
    type: "workflow.run",
    id: "req-wf-bad-type",
    payload: {
      workflowIdOrName: "deploy",
      skipAllChecks: 1,
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "string");
});

Deno.test("validateServerRequest: workflow.schema accepts empty payload", () => {
  const input = {
    type: "workflow.schema",
    id: "req-schema-empty",
    payload: {},
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.schema accepts payload with workflowIdOrName", () => {
  const input = {
    type: "workflow.schema",
    id: "req-schema-named",
    payload: { workflowIdOrName: "deploy" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.resume accepts traceparent and tracestate", () => {
  const input = {
    type: "workflow.resume",
    id: "req-resume-trace",
    payload: {
      workflowIdOrName: "deploy",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      tracestate: "congo=t61rcWkgMzE",
    },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.resume accepts request without trace fields", () => {
  const input = {
    type: "workflow.resume",
    id: "req-resume-no-trace",
    payload: { workflowIdOrName: "deploy" },
  };
  const result = validateServerRequest(input);
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: workflow.resume keeps from", () => {
  const input = {
    type: "workflow.resume" as const,
    id: "req-resume-from",
    payload: { workflowIdOrName: "deploy", runId: "run-1", from: "triage" },
  };
  assertEquals(validateServerRequest(input), input);
});

Deno.test("validateServerRequest: workflow.resume keeps fromJob", () => {
  const input = {
    type: "workflow.resume" as const,
    id: "req-resume-from-job",
    payload: { workflowIdOrName: "deploy", from: "restart", fromJob: "host-b" },
  };
  assertEquals(validateServerRequest(input), input);
});

Deno.test("validateServerRequest: workflow.run keeps noSupersede", () => {
  const input = {
    type: "workflow.run" as const,
    id: "req-run-no-supersede",
    payload: { workflowIdOrName: "deploy", noSupersede: true },
  };
  assertEquals(validateServerRequest(input), input);
});

Deno.test("validateServerRequest: model.search keeps includeInternal", () => {
  const input = {
    type: "model.search" as const,
    id: "req-model-search-all",
    payload: { query: "shell", includeInternal: true },
  };
  assertEquals(validateServerRequest(input), input);
});

Deno.test("validateServerRequest: vault.audit-trail keeps action", () => {
  const input = {
    type: "vault.audit-trail" as const,
    id: "req-audit-action",
    payload: { vaultName: "prod", action: "put" },
  };
  assertEquals(validateServerRequest(input), input);
});

function makeResumeCtx(
  runId: string,
  runStatus: string,
): ConnectionContext & Disposable {
  const workflow = { id: crypto.randomUUID(), name: "deploy", tags: {} };
  return {
    ...makeCtx(modeNoneConfig),
    repoContext: {
      ...stubRepoContext,
      workflowRepo: {
        findByName: () => Promise.resolve(workflow),
        findById: () => Promise.resolve(workflow),
      },
      workflowRunRepo: {
        findById: () => Promise.resolve({ id: runId, status: runStatus }),
      },
    } as unknown as ConnectionContext["repoContext"],
  };
}

Deno.test("handleMessage: workflow.resume with from reaches the failed-run resolver", async () => {
  const mock = createMockSocket();
  const runId = crypto.randomUUID();

  using ctx = makeResumeCtx(runId, "succeeded");
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "workflow.resume",
      id: "resume-from",
      payload: { workflowIdOrName: "deploy", runId, from: "step2" },
    })),
    null,
  );

  await waitFor(() => mock.sent.length >= 1, "workflow.resume error sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  const error = msg.error as Record<string, unknown>;
  assertEquals(error.code, "workflow_resume_failed");
  // Only resolveResumableRun reports this. When the schema stripped `from`,
  // the handler fell back to resolveSuspendedRun ("is not suspended").
  assertStringIncludes(String(error.message), "--from requires a failed run");
});

Deno.test("handleMessage: workflow.resume without from uses the suspended-run resolver", async () => {
  const mock = createMockSocket();
  const runId = crypto.randomUUID();

  using ctx = makeResumeCtx(runId, "succeeded");
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "workflow.resume",
      id: "resume-no-from",
      payload: { workflowIdOrName: "deploy", runId },
    })),
    null,
  );

  await waitFor(() => mock.sent.length >= 1, "workflow.resume error sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  const error = msg.error as Record<string, unknown>;
  assertEquals(error.code, "workflow_resume_failed");
  assertStringIncludes(String(error.message), "is not suspended");
});

// a step of a run this serve hosts calls back in with --server; the run it
// requests must start as also holding the step's lock, which the client
// forwards
for (
  const [type, payload] of [
    ["workflow.run", { workflowIdOrName: "deploy" }],
    ["model.method.run", { modelIdOrName: "my-model", methodName: "start" }],
    ["workflow.resume", { workflowIdOrName: "deploy" }],
  ] as const
) {
  Deno.test(`handleMessage: ${type} runs under the held locks the client forwarded`, async () => {
    const seen: (string | undefined)[] = [];
    const lookup = () => {
      seen.push(
        processLockHolderMarker.childLockEnv()[SWAMP_LOCK_HOLDER_TOKENS],
      );
      return Promise.resolve(null);
    };
    using ctx: ConnectionContext & Disposable = {
      ...makeCtx(modeNoneConfig),
      repoContext: {
        definitionRepo: {
          findByNameGlobal: lookup,
          findById: lookup,
          listTypes: () => Promise.resolve([]),
          listByType: () => Promise.resolve([]),
        },
        workflowRepo: { findByName: lookup, findById: lookup },
      } as unknown as ConnectionContext["repoContext"],
    };
    const handled = async (lockHolderTokens: string | undefined) => {
      seen.length = 0;
      const mock = createMockSocket();
      handleMessage(
        mock as unknown as WebSocket,
        ctx,
        new Map<string, AbortController>(),
        makeEvent(JSON.stringify({
          type,
          id: "forwarded-locks",
          payload: { ...payload, lockHolderTokens },
        })),
        null,
      );
      await waitFor(() => mock.sent.length >= 1, `${type} reply sent`);
      assertGreater(seen.length, 0);
      return [...new Set(seen)];
    };

    await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
      const stepLock = crypto.randomUUID();
      let finish = () => {};
      const waiting = new Promise<void>((resolve) => finish = resolve);
      const step = processLockHolderMarker.runHolding(
        [stepLock],
        () => waiting,
      );
      try {
        assertEquals(await handled(`${Deno.pid}:${stepLock}`), [
          `${Deno.pid}:${stepLock}`,
        ]);
        assertEquals(await handled(undefined), [undefined]);
        // a lock some other swamp holds for the calling run is adopted too: the
        // nonce is the proof, whichever pid the list names it for
        const upstreamLock = crypto.randomUUID();
        assertEquals(await handled(`7:${upstreamLock}`), [
          `${Deno.pid}:${upstreamLock}`,
        ]);
        assertEquals(await handled("7:not@a-nonce"), [undefined]);
      } finally {
        finish();
        await step;
      }
    });
  });
}

Deno.test("validateServerRequest accepts access.token.list", () => {
  assertEquals(
    typeof validateServerRequest({ type: "access.token.list", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts access.token.revoke", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.revoke",
      id: "r1",
      payload: { name: "my-token" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects access.token.revoke without name", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.revoke",
      id: "r1",
      payload: {},
    }),
    "string",
  );
});

Deno.test("validateServerRequest: access.delegation.list takes an integration and a known state", () => {
  const list = (payload: unknown) =>
    typeof validateServerRequest({
      type: "access.delegation.list",
      id: "r1",
      payload,
    });
  assertEquals(list(undefined), "object");
  assertEquals(list({ integrationId: "slack-bot", state: "issued" }), "object");
  assertEquals(list({ state: "unreadable" }), "object");
  assertEquals(list({ state: "deleted" }), "string");
});

Deno.test("validateServerRequest: access.delegation.end takes only a delegation's uuid", () => {
  const end = (payload: unknown) =>
    typeof validateServerRequest({
      type: "access.delegation.end",
      id: "r1",
      payload,
    });
  assertEquals(end({ id: crypto.randomUUID() }), "object");
  assertEquals(end({ id: "not-a-uuid" }), "string");
  assertEquals(end({}), "string");
});

Deno.test("validateServerRequest accepts access.token.rotate", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.rotate",
      id: "r1",
      payload: { name: "my-token", durationMs: 3600000 },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts access.token.rotate without optional fields", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.rotate",
      id: "r1",
      payload: { name: "my-token" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts access.token.mint", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.mint",
      id: "r1",
      payload: {
        name: "my-token",
        principalId: "user:adam",
        principalEmail: "adam@example.com",
        durationMs: 2592000000,
      },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects access.token.mint without principalId", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "access.token.mint",
      id: "r1",
      payload: {
        name: "my-token",
        principalEmail: "adam@example.com",
        durationMs: 2592000000,
      },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts model.edit", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "model.edit",
      id: "r1",
      payload: { modelIdOrName: "test-model", content: "name: test" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects model.edit without modelIdOrName", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "model.edit",
      id: "r1",
      payload: {},
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts model.type.describe", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "model.type.describe",
      id: "r1",
      payload: { typeArg: "command/shell" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects model.type.describe without typeArg", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "model.type.describe",
      id: "r1",
      payload: {},
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts model.type.search", () => {
  assertEquals(
    typeof validateServerRequest({ type: "model.type.search", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts model.type.search with query", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "model.type.search",
      id: "r1",
      payload: { query: "shell" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.create", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.create",
      id: "r1",
      payload: { name: "deploy" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects workflow.create without name", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.create",
      id: "r1",
      payload: {},
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts workflow.delete", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.delete",
      id: "r1",
      payload: { workflowIdOrName: "deploy" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.edit", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.edit",
      id: "r1",
      payload: { workflowIdOrName: "deploy", content: "jobs: {}" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.validate", () => {
  assertEquals(
    typeof validateServerRequest({ type: "workflow.validate", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.validate with workflowIdOrName", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.validate",
      id: "r1",
      payload: { workflowIdOrName: "deploy" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.evaluate", () => {
  assertEquals(
    typeof validateServerRequest({ type: "workflow.evaluate", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts workflow.evaluate with inputs", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "workflow.evaluate",
      id: "r1",
      payload: { workflowIdOrName: "deploy", inputs: { env: "prod" } },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts vault.create", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.create",
      id: "r1",
      payload: { vaultType: "local_encryption", name: "my-vault" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects vault.create without name", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.create",
      id: "r1",
      payload: { vaultType: "local_encryption" },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts vault.edit", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.edit",
      id: "r1",
      payload: { vaultNameOrId: "my-vault" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts vault.edit with content", () => {
  const result = validateServerRequest({
    type: "vault.edit",
    id: "r1",
    payload: { vaultNameOrId: "my-vault", content: "name: my-vault\n" },
  });
  assertEquals(typeof result, "object");
  assertEquals(
    (result as { payload: { content?: string } }).payload.content,
    "name: my-vault\n",
  );
});

Deno.test("validateServerRequest rejects vault.edit with non-string content", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.edit",
      id: "r1",
      payload: { vaultNameOrId: "my-vault", content: 42 },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts vault.audit-trail", () => {
  assertEquals(
    typeof validateServerRequest({ type: "vault.audit-trail", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts vault.audit-trail with filters", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.audit-trail",
      id: "r1",
      payload: { vaultName: "v1", secretKey: "k1", limit: 50 },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts vault.read-secret", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.read-secret",
      id: "r1",
      payload: { vaultName: "my-vault", secretKey: "API_KEY" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest rejects vault.read-secret without secretKey", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "vault.read-secret",
      id: "r1",
      payload: { vaultName: "my-vault" },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts vault.type.search", () => {
  assertEquals(
    typeof validateServerRequest({ type: "vault.type.search", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts worker.token.create", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "worker.token.create",
      id: "r1",
      payload: { name: "wt-1", durationMs: 3600000 },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts worker.token.create with unlimited enrollments", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "worker.token.create",
      id: "r1",
      payload: {
        name: "wt-1",
        durationMs: 3600000,
        maxEnrollments: "unlimited",
      },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts worker.token.create with bound labels and refuses malformed ones", () => {
  const request = (labels: Record<string, string>) =>
    validateServerRequest({
      type: "worker.token.create",
      id: "r1",
      payload: { name: "wt-1", durationMs: 3600000, labels },
    });
  assertEquals(typeof request({ fleet: "k3s-prod" }), "object");
  assertEquals(typeof request({ "a=b": "x" }), "string");
  assertEquals(typeof request({ "": "x" }), "string");
  assertEquals(typeof request({ fleet: "" }), "string");
  assertEquals(typeof request(JSON.parse('{"__proto__": "x"}')), "string");
  const tooMany: Record<string, string> = {};
  for (let i = 0; i < 1001; i++) tooMany[`k${i}`] = "v";
  assertEquals(typeof request(tooMany), "string");
});

Deno.test("validateServerRequest rejects worker.token.create without durationMs", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "worker.token.create",
      id: "r1",
      payload: { name: "wt-1" },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts worker.token.list", () => {
  assertEquals(
    typeof validateServerRequest({ type: "worker.token.list", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts worker.token.revoke", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "worker.token.revoke",
      id: "r1",
      payload: { name: "wt-1" },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts worker.token.rotate with or without a duration", () => {
  for (
    const payload of [{ name: "wt-1" }, { name: "wt-1", durationMs: 60_000 }]
  ) {
    assertEquals(
      typeof validateServerRequest({
        type: "worker.token.rotate",
        id: "r1",
        payload,
      }),
      "object",
    );
  }
  assertEquals(
    typeof validateServerRequest({
      type: "worker.token.rotate",
      id: "r1",
      payload: { name: "wt-1", durationMs: 0 },
    }),
    "string",
  );
});

Deno.test("validateServerRequest accepts data.gc", () => {
  assertEquals(
    typeof validateServerRequest({ type: "data.gc", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts data.gc with dryRun", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "data.gc",
      id: "r1",
      payload: { dryRun: true },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts data.prune", () => {
  assertEquals(
    typeof validateServerRequest({ type: "data.prune", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts run.gc", () => {
  assertEquals(
    typeof validateServerRequest({ type: "run.gc", id: "r1" }),
    "object",
  );
});

Deno.test("validateServerRequest accepts run.gc with retention options", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "run.gc",
      id: "r1",
      payload: {
        dryRun: true,
        workflowRunRetentionDays: 30,
        outputRetentionDays: 14,
      },
    }),
    "object",
  );
});

Deno.test("validateServerRequest accepts run.gc with a retention of 0, as --older-than 0m sends", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "run.gc",
      id: "r1",
      payload: { workflowRunRetentionDays: 0, outputRetentionDays: 0 },
    }),
    "object",
  );
});

Deno.test("validateServerRequest refuses run.gc with a negative retention", () => {
  for (const field of ["workflowRunRetentionDays", "outputRetentionDays"]) {
    assertEquals(
      typeof validateServerRequest({
        type: "run.gc",
        id: "r1",
        payload: { [field]: -1 },
      }),
      "string",
    );
  }
});

Deno.test("validateServerRequest accepts datastore.namespace.list", () => {
  assertEquals(
    typeof validateServerRequest({
      type: "datastore.namespace.list",
      id: "r1",
    }),
    "object",
  );
});

Deno.test("authorizeOrReject: access.token.list requires read on access:token", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({ type: "access.token.list", id: "at-1" })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "'read' on access:token",
  );
});

Deno.test("authorizeOrReject: access.token.revoke requires admin on access:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "access.token.revoke",
      id: "at-2",
      payload: { name: "tok" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
});

Deno.test("authorizeOrReject: worker.token.create requires admin on access:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "worker.token.create",
      id: "wt-1",
      payload: { name: "wt", durationMs: 3600000 },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "admin",
  );
});

Deno.test("authorizeOrReject: worker.token.reveal requires admin on access:*", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "worker.token.reveal",
      id: "wtrev-1",
      payload: { name: "wt" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length === 1, "reveal refused");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
});

Deno.test("authorizeOrReject: worker.token.rotate is refused without a grant on the rotate resource or access:*", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "worker.token.rotate",
      id: "wtr-1",
      payload: { name: "wt" },
    })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length === 1, "rotate refused");
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "admin",
  );
});

function rotateGrant(
  pattern: string,
  effect: Grant["effect"] = "allow",
  id = "grant-rotate",
): Grant {
  return makeGrant({
    id,
    effect,
    subject: { kind: "user", name: "adam" },
    resource: { kind: "access", pattern },
    actions: ["admin"],
  });
}

async function sendWorkerRequest(
  grants: Grant[],
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, grants);
  // no token definition exists, so a rotation past authorization is not found
  const repoContext = {
    ...stubRepoContext,
    definitionRepo: {
      ...stubRepoContext.definitionRepo,
      findByName: () => Promise.resolve(null),
    },
  } as unknown as ConnectionContext["repoContext"];
  handleMessage(
    mock as unknown as WebSocket,
    { ...ctx, repoContext },
    active,
    makeEvent(JSON.stringify(request)),
    testPrincipal,
  );
  await waitFor(() => mock.sent.length >= 1, "worker request answered");
  // let the handler finish before the repo dir is removed
  await waitFor(() => active.size === 0, "worker request settled");
  return parseSent(mock);
}

function errorCode(msg: Record<string, unknown>): unknown {
  return msg.type === "error"
    ? (msg.error as Record<string, unknown>).code
    : undefined;
}

function assertRotateNotFound(msg: Record<string, unknown>): void {
  assertEquals(errorCode(msg), "worker_token_rotate_failed");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "not found",
  );
}

Deno.test("authorizeOrReject: worker.token.rotate passes on admin on that token's rotate resource", async () => {
  const msg = await sendWorkerRequest(
    [rotateGrant("swamp/worker-token-rotate/wt")],
    { type: "worker.token.rotate", id: "wtr-n1", payload: { name: "wt" } },
  );
  assertRotateNotFound(msg);
});

Deno.test("authorizeOrReject: worker.token.rotate is refused for a token outside the grant's prefix", async () => {
  const msg = await sendWorkerRequest(
    [rotateGrant("swamp/worker-token-rotate/web-*")],
    { type: "worker.token.rotate", id: "wtr-n2", payload: { name: "db-01" } },
  );
  assertEquals(errorCode(msg), "unauthorized");
});

Deno.test("authorizeOrReject: a worker-token rotate grant reaches no other worker token request", async () => {
  const grants = [rotateGrant("swamp/worker-token-rotate/*")];
  const requests = [
    { type: "worker.token.reveal", id: "wtr-n3", payload: { name: "wt" } },
    { type: "worker.token.revoke", id: "wtr-n4", payload: { name: "wt" } },
    {
      type: "worker.token.create",
      id: "wtr-n5",
      payload: { name: "wt", durationMs: 3600000 },
    },
    { type: "worker.token.list", id: "wtr-n6" },
  ];
  for (const request of requests) {
    const msg = await sendWorkerRequest(grants, request);
    assertEquals(errorCode(msg), "unauthorized", request.type);
  }
});

Deno.test("authorizeOrReject: a deny on one token's rotate resource refuses an access:* admin for that token only", async () => {
  const grants = [
    rotateGrant("*", "allow", "grant-admin"),
    rotateGrant("swamp/worker-token-rotate/wt", "deny", "grant-deny"),
  ];
  const denied = await sendWorkerRequest(grants, {
    type: "worker.token.rotate",
    id: "wtr-n7",
    payload: { name: "wt" },
  });
  assertEquals(errorCode(denied), "unauthorized");

  const other = await sendWorkerRequest(grants, {
    type: "worker.token.rotate",
    id: "wtr-n8",
    payload: { name: "other" },
  });
  assertRotateNotFound(other);
});

Deno.test("authorizeOrReject: model.edit requires write on model:<name>", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "model.edit",
      id: "me-1",
      payload: { modelIdOrName: "test-model", content: "name: test-model\n" },
    })),
    testPrincipal,
  );

  // the handler resolves the model before authorizing it
  await waitFor(() => mock.sent.length >= 1, "model.edit response sent");
  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "write",
  );
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "model:test-model",
  );
});

Deno.test("authorizeOrReject: workflow.create requires write on workflow:<name>", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "workflow.create",
      id: "wc-1",
      payload: { name: "deploy" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "write",
  );
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "workflow:deploy",
  );
});

Deno.test("authorizeOrReject: vault.read-secret requires read on data:<vault>", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({
      type: "vault.read-secret",
      id: "vrs-1",
      payload: { vaultName: "prod-vault", secretKey: "API_KEY" },
    })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "read",
  );
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:prod-vault",
  );
});

Deno.test("authorizeOrReject: data.gc requires write on data:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({ type: "data.gc", id: "dgc-1" })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "write",
  );
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "data:*",
  );
});

Deno.test("authorizeOrReject: model.type.search requires read on model:*", () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  using ctx = makeCtx(modeTokenConfig, []);

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({ type: "model.type.search", id: "mts-1" })),
    testPrincipal,
  );

  assertEquals(mock.sent.length, 1);
  const msg = parseSent(mock);
  assertEquals(msg.type, "error");
  assertEquals((msg.error as Record<string, unknown>).code, "unauthorized");
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "read",
  );
  assertStringIncludes(
    String((msg.error as Record<string, unknown>).message),
    "model:*",
  );
});

Deno.test("authorizeOrReject: admin on access:* allows all new command types", async () => {
  const mock = createMockSocket();
  const active = new Map<string, AbortController>();
  const adminGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  using ctx = makeCtx(modeTokenConfig, [adminGrant]);

  const newTypes = [
    { type: "access.token.list", id: "admin-atl" },
    {
      type: "access.token.revoke",
      id: "admin-atr",
      payload: { name: "tok" },
    },
    {
      type: "access.token.rotate",
      id: "admin-atro",
      payload: { name: "tok" },
    },
    {
      type: "access.token.mint",
      id: "admin-atm",
      payload: {
        name: "tok",
        principalId: "user:adam",
        principalEmail: "adam@example.com",
        durationMs: 2592000000,
      },
    },
    {
      type: "model.edit",
      id: "admin-me",
      payload: { modelIdOrName: "m" },
    },
    {
      type: "model.type.describe",
      id: "admin-mtd",
      payload: { typeArg: "command/shell" },
    },
    { type: "model.type.search", id: "admin-mts" },
    { type: "workflow.create", id: "admin-wc", payload: { name: "wf" } },
    {
      type: "workflow.delete",
      id: "admin-wd",
      payload: { workflowIdOrName: "wf" },
    },
    {
      type: "workflow.edit",
      id: "admin-we",
      payload: { workflowIdOrName: "wf" },
    },
    { type: "workflow.validate", id: "admin-wv" },
    { type: "workflow.evaluate", id: "admin-wev" },
    {
      type: "vault.create",
      id: "admin-vc",
      payload: { vaultType: "local_encryption", name: "v" },
    },
    {
      type: "vault.edit",
      id: "admin-ve",
      payload: { vaultNameOrId: "v" },
    },
    { type: "vault.audit-trail", id: "admin-vat" },
    {
      type: "vault.read-secret",
      id: "admin-vrs",
      payload: { vaultName: "v", secretKey: "k" },
    },
    { type: "vault.type.search", id: "admin-vts" },
    {
      type: "worker.token.create",
      id: "admin-wtc",
      payload: { name: "wt", durationMs: 3600000 },
    },
    { type: "worker.token.list", id: "admin-wtl" },
    {
      type: "worker.token.revoke",
      id: "admin-wtr",
      payload: { name: "wt" },
    },
    {
      type: "worker.token.rotate",
      id: "admin-wtrot",
      payload: { name: "wt" },
    },
    {
      type: "worker.token.reveal",
      id: "admin-wtrev",
      payload: { name: "wt" },
    },
    { type: "data.gc", id: "admin-dgc" },
    { type: "data.prune", id: "admin-dp" },
    { type: "run.gc", id: "admin-rgc" },
    { type: "datastore.namespace.list", id: "admin-dnl" },
  ];

  for (const msg of newTypes) {
    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify(msg)),
      testPrincipal,
    );
  }

  const unauthorizedErrors = mock.sent
    .map((s) => JSON.parse(s))
    .filter((m) =>
      m.type === "error" &&
      (m.error as Record<string, unknown>).code === "unauthorized"
    );
  assertEquals(
    unauthorizedErrors.length,
    0,
    "admin superuser should not be denied any new command type",
  );
  // The handlers write into the repo dir; let them finish before it goes.
  await waitFor(() => active.size === 0, "admin requests settled");
});

function makeApproveCtx(
  autoResume: boolean | undefined,
): {
  ctx: ConnectionContext & Disposable;
  registry: ActiveRunRegistry;
  run: WorkflowRun;
  workflow: Workflow;
} {
  const workflow = Workflow.create({
    name: "gated",
    autoResume,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "gate", task: StepTask.manualApproval("Go?") }),
          Step.create({
            name: "deploy",
            task: StepTask.model("deployer", "run"),
          }),
        ],
      }),
    ],
  });
  const run = WorkflowRun.create(workflow);
  run.start();
  const job = run.getJob("main")!;
  job.start();
  const gate = job.getStep("gate")!;
  gate.start();
  gate.waitForApproval();
  run.suspend();

  const registry = new ActiveRunRegistry();
  const ctx = {
    ...makeCtx(modeNoneConfig),
    activeRunRegistry: registry,
    repoContext: {
      ...stubRepoContext,
      workflowRepo: {
        findByName: (name: string) =>
          Promise.resolve(name === workflow.name ? workflow : null),
        findById: (id: string) =>
          Promise.resolve(id === workflow.id ? workflow : null),
      },
      workflowRunRepo: {
        findById: () => Promise.resolve(run),
        findAllByWorkflowId: () => Promise.resolve([run]),
        save: () => Promise.resolve(),
      },
    } as unknown as ConnectionContext["repoContext"],
  } as ConnectionContext & Disposable;
  return { ctx, registry, run, workflow };
}

Deno.test("handleMessage: workflow.approve auto-resumes an opted-in run, addressed by its resolved identity", async () => {
  const mock = createMockSocket();
  const { ctx, registry, run, workflow } = makeApproveCtx(true);
  using _ctx = ctx;
  const registered: string[] = [];
  const register = registry.register.bind(registry);
  registry.register = (r) => {
    register(r);
    registered.push(r.runId);
  };

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "workflow.approve",
      id: "approve-auto",
      // Addressed by id: the resume must use the name approve resolved.
      payload: { workflowIdOrName: workflow.id, stepName: "gate" },
    })),
    null,
  );

  await waitFor(() => mock.sent.length >= 1, "workflow.approve response sent");
  const msg = parseSent(mock);
  assertEquals(msg.type, "workflow.approve");
  const data = (msg.payload as { data: Record<string, unknown> }).data;
  assertEquals(data.allGatesDecided, true);
  assertEquals(data.autoResumed, true);
  assertEquals(data.workflowName, "gated");
  assertEquals(registered, [run.id]);
  await waitFor(() => registry.get(run.id) === undefined, "resume settled");
});

Deno.test("handleMessage: workflow.approve leaves a run that has not opted in suspended", async () => {
  const mock = createMockSocket();
  const { ctx, registry, run } = makeApproveCtx(undefined);
  using _ctx = ctx;

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "workflow.approve",
      id: "approve-manual",
      payload: { workflowIdOrName: "gated", stepName: "gate" },
    })),
    null,
  );

  await waitFor(() => mock.sent.length >= 1, "workflow.approve response sent");
  const data = (parseSent(mock).payload as { data: Record<string, unknown> })
    .data;
  assertEquals(data.autoResumed, false);
  assertEquals(registry.get(run.id), undefined);
  assertEquals(run.status, "suspended");
});

Deno.test("createConnectionTeardown: aborts in-flight work, ends subscriptions, runs once", () => {
  const request = new AbortController();
  const unsubscribed: string[] = [];
  let workerClosed = 0;
  const timer = setInterval(() => {}, 60_000);
  const teardown = createConnectionTeardown({
    ctx: {
      auditWebSocketSink: {
        unsubscribe: (id: string) => unsubscribed.push(id),
      } as unknown as ConnectionContext["auditWebSocketSink"],
    },
    activeRequests: new Map([["req-1", request]]),
    activeSubscriptions: new Set(["sub-1"]),
    subscriptionTimers: new Map([["sub-1", timer]]),
    sessionTimeout: null,
    workerAttachment: { closed: () => workerClosed++ },
  });

  teardown();
  teardown();

  assertEquals(request.signal.aborted, true);
  assertEquals(unsubscribed, ["sub-1"]);
  assertEquals(workerClosed, 1);
});

interface LiveSocket {
  socket: WebSocket;
  log: string[];
}

function connectForTeardown(): LiveSocket & { fed: string[] } {
  const log: string[] = [];
  const fed: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send() {},
    close() {
      log.push("close");
      (socket as { readyState: number }).readyState = WebSocket.CLOSING;
    },
  } as unknown as WebSocket;
  const ctx = {
    workerGateway: {
      attachTransport: () => ({
        feed: (raw: string) => {
          fed.push(raw);
          return true;
        },
        closed: () => log.push("worker-closed"),
      }),
    },
  } as unknown as ConnectionContext;
  handleConnection(socket, ctx, { kind: "user", id: "alice" });
  return { socket, log, fed };
}

Deno.test("handleConnection: passes the declared prefix to the worker gateway", () => {
  for (const forwardedPrefix of ["/w/x", undefined]) {
    const seen: Array<string | undefined> = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send() {},
      close() {},
    } as unknown as WebSocket;
    const ctx = {
      workerGateway: {
        attachTransport: (_t: unknown, _c: unknown, path?: string) => {
          seen.push(path);
          return { feed: () => true, closed: () => {} };
        },
      },
    } as unknown as ConnectionContext;
    handleConnection(socket, ctx, null, forwardedPrefix);
    assertEquals(seen, [forwardedPrefix]);
    socket.onclose?.(new CloseEvent("close"));
  }
});

Deno.test("closeSession: tears the session's work down before the close handshake", () => {
  const { socket, log } = connectForTeardown();

  closeSession(socket, 4003, "Session revoked: token revoked");

  // Work stopped first; the close event has not fired and may never.
  assertEquals(log, ["worker-closed", "close"]);

  socket.onclose?.(new CloseEvent("close"));
  assertEquals(log, ["worker-closed", "close"]);
});

Deno.test("handleConnection: frames arriving on a closing session are not served", () => {
  const { socket, fed } = connectForTeardown();
  socket.onmessage?.(makeEvent("before"));

  closeSession(socket, 4003, "Session revoked: token revoked");
  socket.onmessage?.(makeEvent("after"));

  assertEquals(fed, ["before"]);
  socket.onclose?.(new CloseEvent("close"));
});

Deno.test("handleMessage: server.version lists its capabilities", async () => {
  using ctx = {
    ...makeCtx(modeTokenConfig, []),
    auditEmitter: { emit: () => {} },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "server.version", id: "req-cap" })),
    testPrincipal,
  );
  await waitFor(() => mock.sent.length >= 1, "version reply sent");
  const reply = parseSent(mock) as {
    payload: { capabilities?: string[] };
  };
  assertEquals(reply.payload.capabilities, [
    "literal-inputs",
    "resume-from-job",
    "schedule-catch-up",
    "schedule-timezone",
    "http-actions",
    "gate-attempt",
    "decision-receipts",
    "data-inputs",
    "data-arguments",
    "run-gc-workflow",
    "signal-scope",
    "signal-start",
    "data-model-type",
    "definition-tags",
    "workflow-drafts",
  ]);
});

async function versionReply(
  workspaceName?: string,
  namespace?: string,
): Promise<{ payload: Record<string, unknown> }> {
  using ctx = {
    ...makeCtx(modeTokenConfig, []),
    datastoreConfig: { type: "filesystem", path: "/unused", namespace },
    ...(workspaceName !== undefined ? { workspaceName } : {}),
    auditEmitter: { emit: () => {} },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "server.version", id: "req-ws" })),
    testPrincipal,
  );
  await waitFor(() => mock.sent.length >= 1, "version reply sent");
  return parseSent(mock) as { payload: Record<string, unknown> };
}

Deno.test("handleMessage: server.version names the repo's registered workspace", async () => {
  assertEquals((await versionReply("infra")).payload.workspaceName, "infra");
});

Deno.test("handleMessage: server.version from an unregistered repo has no workspaceName", async () => {
  assert(!("workspaceName" in (await versionReply()).payload));
});

Deno.test("handleMessage: server.version names the datastore's namespace, and an empty one when it has none", async () => {
  const named = await versionReply(undefined, "team-b");
  assertEquals(named.payload.namespace, "team-b");
  assertEquals((await versionReply()).payload.namespace, "");
});

function tracedCtx(lagMs?: number): ConnectionContext & Disposable {
  return {
    ...makeCtx(modeTokenConfig),
    datastoreConfig: { type: "filesystem" },
    datastoreResolver: {},
    ...(lagMs !== undefined && {
      eventLoopLag: { maxLagMs: () => lagMs },
    }),
  } as unknown as ConnectionContext & Disposable;
}

for (
  const type of [
    "workflow.search",
    "workflow.approvals",
    "workflow.run.summary",
    "model.output.search",
    "model.usage.summary",
    "execution.search",
    "model.method.history.search",
  ]
) {
  Deno.test(`handleMessage: a ${type} request runs inside a swamp.serve.request span`, async () => {
    await withCapturedSpans(async (spans) => {
      const mock = createMockSocket();
      const active = new Map<string, AbortController>();

      // No principal under token auth: the handler refuses the read, which
      // records the error code on the request span it runs in.
      using ctx = tracedCtx(12);
      handleMessage(
        mock as unknown as WebSocket,
        ctx,
        active,
        makeEvent(JSON.stringify({ type, id: "req-traced" })),
      );

      await waitFor(
        () =>
          active.size === 0 &&
          spans.some((s) => s.name === "swamp.serve.request"),
        "traced request settled",
      );
      const span = findSpan(spans, "swamp.serve.request");
      assertEquals(span.kind, SpanKind.SERVER);
      assertEquals(span.parentSpanId, undefined);
      assertEquals(span.attributes["swamp.serve.request.type"], type);
      assertEquals(span.attributes["swamp.serve.active_requests"], 1);
      assertEquals(span.attributes["auth.principal.kind"], "anonymous");
      assertEquals(span.attributes["datastore.type"], "filesystem");
      assertEquals(span.attributes["datastore.engine"], "v2");
      assertEquals(span.attributes["swamp.serve.event_loop.lag_max_ms"], 12);
      const reply = parseSent(mock);
      assertEquals(reply.type, "error");
      assertEquals(
        span.attributes["swamp.serve.response.error_code"],
        (reply.error as Record<string, unknown>).code,
      );
    });
  });
}

Deno.test("handleMessage: a workflow.history.get request records its type and principal on the request span", async () => {
  await withCapturedSpans(async (spans) => {
    const mock = createMockSocket();
    const active = new Map<string, AbortController>();

    using ctx = tracedCtx();
    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify({
        type: "workflow.history.get",
        id: "req-history",
        payload: { workflowIdOrName: "deploy" },
      })),
      testPrincipal,
    );

    await waitFor(
      () =>
        active.size === 0 &&
        spans.some((s) => s.name === "swamp.serve.request"),
      "traced request settled",
    );
    const span = findSpan(spans, "swamp.serve.request");
    assertEquals(
      span.attributes["swamp.serve.request.type"],
      "workflow.history.get",
    );
    assertEquals(span.attributes["auth.principal.kind"], "user");
    assertEquals(span.attributes["auth.principal.id"], "user:adam");
    assertEquals(
      span.attributes["swamp.serve.event_loop.lag_max_ms"],
      undefined,
    );
  });
});

Deno.test("handleMessage: an untraced request opens no swamp.serve.request span", async () => {
  await withCapturedSpans(async (spans) => {
    const mock = createMockSocket();
    const active = new Map<string, AbortController>();

    using ctx = tracedCtx();
    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      active,
      makeEvent(JSON.stringify({ type: "server.version", id: "req-v" })),
      testPrincipal,
    );

    await waitFor(
      () => active.size === 0 && mock.sent.length >= 1,
      "untraced request settled",
    );
    assertEquals(
      spans.filter((s) => s.name === "swamp.serve.request").length,
      0,
    );
  });
});

Deno.test("handleMessage: a datastore.claim from a non-admin is refused, and audited with the normalized address and no credential", async () => {
  const audit: AuditEvent[] = [];
  using ctx = {
    ...makeCtx(modeTokenConfig, [
      makeGrant({
        subject: { kind: "user", name: "adam" },
        resource: { kind: "data", pattern: "*" },
        actions: ["read"],
      }),
    ]),
    instanceId: "inst-1",
    ownerAddress: "https://swamp.example.com",
    auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({
      type: "datastore.claim",
      id: "claim-1",
      payload: { address: "https://Swamp.Example.com/?token=secret#frag" },
    })),
    testPrincipal,
  );

  await waitFor(
    () => audit.some((e) => e.action === "datastore.claim"),
    "claim audited",
  );
  const frame = JSON.parse(mock.sent[0]);
  assertEquals(frame.type, "error");
  assertEquals(frame.error.code, "unauthorized");
  const events = audit.filter((e) => e.action === "datastore.claim");
  for (const event of events) {
    assertEquals(event.resourceName, "https://swamp.example.com");
    assertEquals(JSON.stringify(event).includes("secret"), false);
  }
});

Deno.test("handleMessage: an admin's datastore.claim to a serve without --address, or for another address, is refused and changes nothing", async () => {
  for (
    const [ownerAddress, message] of [
      [undefined, "started without --address"],
      ["https://swamp.example.com", "not https://other.example.com"],
    ] as const
  ) {
    using ctx = {
      ...makeCtx(modeTokenConfig, [
        makeGrant({
          subject: { kind: "user", name: "adam" },
          resource: { kind: "access", pattern: "*" },
          actions: ["admin"],
        }),
      ]),
      instanceId: "inst-1",
      ...(ownerAddress !== undefined ? { ownerAddress } : {}),
    } as unknown as ConnectionContext & Disposable;
    const mock = createMockSocket();

    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      new Map<string, AbortController>(),
      makeEvent(JSON.stringify({
        type: "datastore.claim",
        id: "claim-2",
        payload: { address: "https://other.example.com" },
      })),
      testPrincipal,
    );

    await waitFor(() => mock.sent.length > 0, "claim answered");
    const frame = JSON.parse(mock.sent[0]);
    assertEquals(frame.type, "error");
    assertEquals(frame.error.code, "datastore_claim_failed");
    assertStringIncludes(frame.error.message, message);
  }
});

Deno.test("handleMessage: a datastore.release from a non-admin is refused", async () => {
  using ctx = makeCtx(modeTokenConfig, []);
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type: "datastore.release", id: "release-1" })),
    testPrincipal,
  );

  await waitFor(() => mock.sent.length > 0, "release answered");
  const frame = JSON.parse(mock.sent[0]);
  assertEquals(frame.type, "error");
  assertEquals(frame.error.code, "unauthorized");
});

const HISTORY_ADMIN = () =>
  makeGrant({
    subject: { kind: "user", name: "adam" },
    resource: { kind: "access", pattern: "*" },
    actions: ["admin"],
  });

async function historyCompactFrame(
  ctx: ConnectionContext,
): Promise<{
  type: string;
  payload?: { data: unknown };
  error?: { code: string; message: string };
}> {
  const mock = createMockSocket();
  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(
      JSON.stringify({ type: "datastore.history.compact", id: "compact-1" }),
    ),
    testPrincipal,
  );
  await waitFor(() => mock.sent.length > 0, "history compaction answered");
  return JSON.parse(mock.sent[0]);
}

Deno.test("handleMessage: a datastore.history.compact from a non-admin is refused before it compacts, and audited as datastore history", async () => {
  const audit: AuditEvent[] = [];
  let asked = 0;
  using ctx = {
    ...makeCtx(modeTokenConfig, []),
    instanceId: "inst-1",
    auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
    v3HistoryCompaction: {
      compactNow: () => {
        asked++;
        return Promise.reject(new Error("not reached"));
      },
    },
  } as unknown as ConnectionContext & Disposable;
  const frame = await historyCompactFrame(ctx);
  assertEquals(frame.type, "error");
  assertEquals(frame.error?.code, "unauthorized");
  assertEquals(asked, 0);
  await waitFor(
    () => audit.some((e) => e.action === "datastore.history.compact"),
    "compaction audited",
  );
  for (
    const event of audit.filter((e) => e.action === "datastore.history.compact")
  ) {
    assertEquals(event.resourceKind, "datastore");
    assertEquals(event.resourceName, "history");
  }
});

Deno.test("handleMessage: an admin's datastore.history.compact on a v2 serve answers that it does not apply", async () => {
  using ctx = {
    ...makeCtx(modeTokenConfig, [HISTORY_ADMIN()]),
    instanceId: "inst-1",
  } as unknown as ConnectionContext & Disposable;
  const frame = await historyCompactFrame(ctx);
  assertEquals(frame.type, "datastore.history.compact");
  assertEquals(frame.payload?.data, { applies: false });
});

Deno.test("handleMessage: an admin's datastore.history.compact runs one compaction with the operator's budget and answers its outcome", async () => {
  const budgets: number[] = [];
  using ctx = {
    ...makeCtx(modeTokenConfig, [HISTORY_ADMIN()]),
    instanceId: "inst-1",
    v3HistoryCompaction: {
      compactNow: (budgetMs: number) => {
        budgets.push(budgetMs);
        return Promise.resolve({
          outcome: "not_due",
          eligibleCommits: 12,
          minCommits: 500,
          retainCommits: 2500,
        });
      },
    },
  } as unknown as ConnectionContext & Disposable;
  const frame = await historyCompactFrame(ctx);
  assertEquals(frame.type, "datastore.history.compact");
  assertEquals(frame.payload?.data, {
    applies: true,
    outcome: "not_due",
    eligibleCommits: 12,
    minCommits: 500,
    retainCommits: 2500,
  });
  assertEquals(budgets, [HISTORY_COMPACT_BUDGET_MS]);
});

Deno.test("handleMessage: a datastore.history.compact refused by the maintenance timer answers maintenance_busy or not_leader, and a failure is sanitized", async () => {
  for (
    const [error, code] of [
      [new V3MaintenanceBusyError(15_000), "maintenance_busy"],
      [new V3MaintenanceNotLeadingError(), "not_leader"],
      [new DOMException("stopped", "AbortError"), "cancelled"],
      [new Error("boom"), "datastore_history_compact_failed"],
    ] as const
  ) {
    using ctx = {
      ...makeCtx(modeTokenConfig, [HISTORY_ADMIN()]),
      instanceId: "inst-1",
      v3HistoryCompaction: { compactNow: () => Promise.reject(error) },
    } as unknown as ConnectionContext & Disposable;
    const frame = await historyCompactFrame(ctx);
    assertEquals(frame.type, "error");
    assertEquals(frame.error?.code, code, String(error));
  }
});

Deno.test("validateServerRequest: data.query accepts a sort and a cursor (swamp-club#4177)", () => {
  const result = validateServerRequest({
    type: "data.query",
    id: "req-1",
    payload: {
      predicate: "true",
      limit: 50,
      sort: { field: "tags.startedAt", direction: "desc" },
      cursor: "eyJ2IjoxfQ",
    },
  });
  assertEquals(typeof result, "object");
});

Deno.test("validateServerRequest: data.query rejects a bad sort direction, a long sort field or an oversized cursor (swamp-club#4177)", () => {
  for (
    const extra of [
      { sort: { field: "createdAt", direction: "up" } },
      { sort: { field: "x".repeat(300), direction: "asc" } },
      { sort: { field: "createdAt" } },
      {
        sort: { field: "createdAt", direction: "asc" },
        cursor: "A".repeat(20_000),
      },
    ]
  ) {
    const result = validateServerRequest({
      type: "data.query",
      id: "req-1",
      payload: { predicate: "true", ...extra },
    });
    assertEquals(typeof result, "string", JSON.stringify(extra).slice(0, 80));
  }
});

async function parkedAttachCtx(
  grants: Grant[],
  park: boolean,
  refused = false,
): Promise<ConnectionContext & Disposable> {
  const workflow = Workflow.create({
    name: "deploy-pipeline",
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({ name: "a", task: StepTask.model("m", "run") }),
          Step.create({ name: "b", task: StepTask.model("m", "run") }),
        ],
      }),
    ],
  });
  const run = WorkflowRun.create(workflow);
  run.start(4242, "instance-old");
  run.jobs[0].start();
  run.jobs[0].steps[0].start();
  run.jobs[0].steps[0].succeed();
  if (park) run.park({ instanceId: "instance-old", pid: 4242 }, new Date());
  if (refused) {
    run.recordAutoContinuationRefusal({
      reason: "opted_out",
      steps: [],
      message: "The workflow sets autoContinue: false.",
    }, new Date());
  }
  const markers = createMockControlPlaneStore();
  const handover = new ServeHandover("instance-new");
  handover.useMarkerStore(markers);
  await handover.forRun().parked!(run);
  const ctx = makeCtx(modeTokenConfig, grants);
  return {
    ...ctx,
    instanceId: "instance-new",
    handover,
    repoContext: {
      ...stubRepoContext,
      workflowRunRepo: {
        findById: (_workflowId: unknown, runId: string) =>
          Promise.resolve(runId === run.id ? run : null),
      },
    } as unknown as ConnectionContext["repoContext"],
    runId: run.id,
  } as ConnectionContext & Disposable & { runId: string };
}

Deno.test("handleRunAttach: a run parked for a restart answers run.elsewhere naming this instance until its continuation registers", async () => {
  using ctx = await parkedAttachCtx([runAttachGrant], true);
  const runId = (ctx as unknown as { runId: string }).runId;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-parked", {
    runId,
    afterSeq: 40,
  });

  assertEquals(sent[0].type, "run.elsewhere");
  assertEquals(sent[0].payload, { runId, instanceId: "instance-new" });
});

Deno.test("handleRunAttach: a parked run is refused to a principal without run, without saying it exists", async () => {
  using ctx = await parkedAttachCtx([
    makeGrant({
      subject: { kind: "user", name: "adam" },
      actions: ["read"],
      resource: { kind: "workflow", pattern: "*" },
    }),
  ], true);
  const runId = (ctx as unknown as { runId: string }).runId;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-parked-no", {
    runId,
  });

  assertEquals(unauthorizedErrorsOf(sent).length, 1);
  assertEquals(sent.some((frame) => frame.type === "run.elsewhere"), false);
});

Deno.test("handleRunAttach: a marker whose run no longer reads parked is answered not_found", async () => {
  using ctx = await parkedAttachCtx([runAttachGrant], false);
  const runId = (ctx as unknown as { runId: string }).runId;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-not-parked", {
    runId,
  });

  assertEquals(sent[0].type, "error");
  assertEquals((sent[0].error as Record<string, unknown>).code, "not_found");
});

Deno.test("handleRunAttach: a parked run serve refused is not retried for, since only an operator continues it", async () => {
  using ctx = await parkedAttachCtx([runAttachGrant], true, true);
  const runId = (ctx as unknown as { runId: string }).runId;

  const sent = await sendAndCollect(ctx, "run.attach", "attach-refused", {
    runId,
  });

  assertEquals(sent.some((frame) => frame.type === "run.elsewhere"), false);
  assertEquals((sent[0].error as Record<string, unknown>).code, "not_found");
});

Deno.test("validateServerRequest: workflow.search takes a query of up to 1024 characters", () => {
  const search = (query: string) =>
    validateServerRequest({
      type: "workflow.search",
      id: "req-1",
      payload: { query },
    });
  const accepted = search("a ".repeat(512));
  assertEquals(typeof accepted, "object");
  const refused = search("a ".repeat(512) + "a");
  assertEquals(typeof refused, "string");
  assertStringIncludes(refused as string, "query");
});

function memoryAuditStore(
  read: (key: string) => Uint8Array | null = () => null,
  keys: Record<string, string[]> = {},
): AuditStore {
  return {
    put: () => Promise.resolve(),
    get: (key) => Promise.resolve().then(() => read(key)),
    list: (prefix) => Promise.resolve(keys[prefix] ?? []),
    delete: () => Promise.resolve(),
  };
}

const WIDE_RANGE = {
  since: "2026-01-01T00:00:00Z",
  until: "2026-12-17T00:00:00Z",
};

async function sendAuditRequest(
  type: string,
  payload: Record<string, unknown>,
  store: AuditStore = memoryAuditStore(),
  audit?: AuditEvent[],
): Promise<Record<string, unknown>[]> {
  using ctx = {
    ...makeCtx(modeNoneConfig),
    auditStores: [store],
    ...(audit
      ? { auditEmitter: { emit: (event: AuditEvent) => audit.push(event) } }
      : {}),
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  await handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(JSON.stringify({ type, id: `${type}-1`, payload })),
  );
  return mock.sent.map((frame) => JSON.parse(frame));
}

function assertSingleError(
  frames: Record<string, unknown>[],
  id: string,
  code: string,
  message: string,
): void {
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "error");
  assertEquals(frames[0].id, id);
  const error = frames[0].error as Record<string, unknown>;
  assertEquals(error.code, code);
  assertStringIncludes(error.message as string, message);
}

Deno.test("handleMessage: audit.query over the date range limit replies with an error", async () => {
  const frames = await sendAuditRequest("audit.query", WIDE_RANGE);
  assertSingleError(
    frames,
    "audit.query-1",
    "audit_query_failed",
    "Date range too wide",
  );
});

Deno.test("handleMessage: audit.query with an unparseable since replies with an error", async () => {
  const frames = await sendAuditRequest("audit.query", { since: "not-a-date" });
  assertSingleError(
    frames,
    "audit.query-1",
    "audit_query_failed",
    "Invalid 'since' date",
  );
});

Deno.test("handleMessage: audit.query within the date range limit still replies with events", async () => {
  const frames = await sendAuditRequest("audit.query", {
    since: "2026-03-01T00:00:00Z",
    until: "2026-03-01T12:00:00Z",
  });
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.query");
  assertEquals((frames[0].payload as Record<string, unknown>).total, 0);
});

Deno.test("handleMessage: audit.verify over the date range limit replies with an error", async () => {
  const frames = await sendAuditRequest("audit.verify", WIDE_RANGE);
  assertSingleError(
    frames,
    "audit.verify-1",
    "audit_verify_failed",
    "Date range too wide",
  );
});

Deno.test("handleMessage: audit.export over the date range limit replies with an error and no done frame", async () => {
  const frames = await sendAuditRequest("audit.export", {
    from: WIDE_RANGE.since,
    to: WIDE_RANGE.until,
  });
  assertSingleError(
    frames,
    "audit.export-1",
    "audit_export_failed",
    "Date range too wide",
  );
});

Deno.test("handleMessage: audit.export failing mid-stream ends with an error that withholds the server path", async () => {
  const event = JSON.stringify({
    timestamp: "2026-03-01T01:00:00.000Z",
    sequence: 1,
  });
  const store = memoryAuditStore(
    (key) => {
      if (key.endsWith("a.ndjson")) return new TextEncoder().encode(event);
      throw new Error("read failed: /var/lib/swamp/audit/b.ndjson");
    },
    {
      "events/2026-03-01/": [
        "events/2026-03-01/a.ndjson",
        "events/2026-03-01/b.ndjson",
      ],
    },
  );
  const frames = await sendAuditRequest("audit.export", {
    from: "2026-03-01T00:00:00Z",
    to: "2026-03-01T12:00:00Z",
  }, store);
  assertEquals(frames.length, 2);
  assertEquals(frames[0].type, "audit.export");
  const chunk = frames[0].payload as Record<string, unknown>;
  assertEquals(chunk.count, 1);
  assertEquals(chunk.done, false);
  assertSingleError(
    frames.slice(1),
    "audit.export-1",
    "audit_export_failed",
    "An internal error occurred",
  );
});

Deno.test("handleMessage: audit.report over the date range limit replies with an error", async () => {
  const frames = await sendAuditRequest("audit.report", {
    name: "access-review",
    from: WIDE_RANGE.since,
    to: WIDE_RANGE.until,
  });
  assertSingleError(
    frames,
    "audit.report-1",
    "audit_report_failed",
    "Date range too wide",
  );
});

Deno.test("handleMessage: a refused audit.query is audited as a failure", async () => {
  const audit: AuditEvent[] = [];
  await sendAuditRequest("audit.query", WIDE_RANGE, undefined, audit);
  const responses = audit.filter((event) =>
    event.requestId === "audit.query-1" && event.stage === "response"
  );
  assertEquals(responses.length, 1);
  assertEquals(responses[0].outcome, "failure");
});

interface RotateKeyFixture {
  registry: HmacKeyRegistry;
  puts: string[];
  audit: AuditEvent[];
}

async function rotateKeyFixture(): Promise<RotateKeyFixture> {
  return {
    registry: new HmacKeyRegistry([{
      version: 1,
      key: await importHmacKey(await generateHmacKeyBytes()),
    }]),
    puts: [],
    audit: [],
  };
}

async function sendRotateKey(
  fixture: RotateKeyFixture,
  put: () => Promise<void> = () => Promise.resolve(),
): Promise<Record<string, unknown>[]> {
  using ctx = {
    ...makeCtx(modeNoneConfig),
    auditEmitter: {
      emit: (event: AuditEvent) => fixture.audit.push(event),
      hmacKeyRegistry: fixture.registry,
    },
    auditVaultService: {
      put: (_vault: string, key: string) => {
        fixture.puts.push(key);
        return put();
      },
    },
    auditHmacConfig: { vaultName: "audit-vault", keyName: "audit-hmac" },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  await handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(
      JSON.stringify({ type: "audit.rotate-key", id: "audit.rotate-key-1" }),
    ),
  );
  return mock.sent.map((frame) => JSON.parse(frame));
}

Deno.test("handleMessage: audit.rotate-key whose vault write fails replies with an error that withholds the server path", async () => {
  const fixture = await rotateKeyFixture();
  const frames = await sendRotateKey(
    fixture,
    () => Promise.reject(new Error("write failed: /var/lib/swamp/vault/key")),
  );
  assertSingleError(
    frames,
    "audit.rotate-key-1",
    "audit_rotate_key_failed",
    "An internal error occurred",
  );
  assertEquals(fixture.registry.currentVersion, 1);
});

Deno.test("handleMessage: audit.rotate-key whose vault write fails replies with the vault's message", async () => {
  const fixture = await rotateKeyFixture();
  const frames = await sendRotateKey(
    fixture,
    () => Promise.reject(new Error("Vault 'audit-vault' not found")),
  );
  assertSingleError(
    frames,
    "audit.rotate-key-1",
    "audit_rotate_key_failed",
    "Vault 'audit-vault' not found",
  );
  assertEquals(fixture.registry.currentVersion, 1);
});

Deno.test("handleMessage: audit.rotate-key stores the next key version and replies with both versions", async () => {
  const fixture = await rotateKeyFixture();
  const frames = await sendRotateKey(fixture);
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.rotate-key");
  const payload = frames[0].payload as Record<string, unknown>;
  assertEquals(payload.previousVersion, 1);
  assertEquals(payload.newVersion, 2);
  assertEquals(fixture.puts, ["audit-hmac-v2"]);
  assertEquals(fixture.registry.currentVersion, 2);
});

Deno.test("handleMessage: audit.rotate-key after a failed rotation rotates to the version the failure did not take", async () => {
  const fixture = await rotateKeyFixture();
  await sendRotateKey(
    fixture,
    () => Promise.reject(new Error("vault unavailable")),
  );
  const frames = await sendRotateKey(fixture);
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.rotate-key");
  assertEquals((frames[0].payload as Record<string, unknown>).newVersion, 2);
  assertEquals(fixture.puts, ["audit-hmac-v2", "audit-hmac-v2"]);
  assertEquals(fixture.registry.currentVersion, 2);
});

Deno.test("handleMessage: a failed audit.rotate-key is audited as a failure", async () => {
  const fixture = await rotateKeyFixture();
  await sendRotateKey(
    fixture,
    () => Promise.reject(new Error("vault unavailable")),
  );
  const responses = fixture.audit.filter((event) =>
    event.requestId === "audit.rotate-key-1" && event.stage === "response"
  );
  assertEquals(responses.length, 1);
  assertEquals(responses[0].outcome, "failure");
  assertEquals(responses[0].detail, "handler sent error response");
});

Deno.test("handleMessage: audit.rotate-key without HMAC replies that HMAC is not enabled", async () => {
  using ctx = {
    ...makeCtx(modeNoneConfig),
    auditEmitter: { emit: () => {} },
  } as unknown as ConnectionContext & Disposable;
  const mock = createMockSocket();
  await handleMessage(
    mock as unknown as WebSocket,
    ctx,
    new Map<string, AbortController>(),
    makeEvent(
      JSON.stringify({ type: "audit.rotate-key", id: "audit.rotate-key-1" }),
    ),
  );
  const frames = mock.sent.map((frame) => JSON.parse(frame));
  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.rotate-key");
  assertEquals(frames[0].payload, {
    previousVersion: 0,
    newVersion: 0,
    message: "HMAC is not enabled for this instance",
  });
});

Deno.test("validateServerRequest: model.get takes withLifecycleGraph as a boolean", () => {
  const request = (withLifecycleGraph: unknown) => ({
    type: "model.get",
    id: "req-1",
    payload: { modelIdOrName: "my-model", withLifecycleGraph },
  });
  const accepted = validateServerRequest(request(true));
  assertEquals(typeof accepted, "object");
  assertEquals(
    (accepted as { payload: { withLifecycleGraph?: boolean } }).payload
      .withLifecycleGraph,
    true,
  );
  assertEquals(typeof validateServerRequest(request("yes")), "string");
});

Deno.test("validateServerRequest: model.lifecycle.history takes a limit of 1 to 500 and a before of 1 or more", () => {
  const request = (payload: Record<string, unknown>) => ({
    type: "model.lifecycle.history",
    id: "req-1",
    payload: { modelIdOrName: "change-1", ...payload },
  });
  for (const ok of [{}, { limit: 1 }, { limit: 500, before: 3 }]) {
    assertEquals(
      typeof validateServerRequest(request(ok)),
      "object",
      JSON.stringify(ok),
    );
  }
  for (
    const bad of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, {
      before: 0,
    }, { before: "3" }]
  ) {
    assertEquals(
      typeof validateServerRequest(request(bad)),
      "string",
      JSON.stringify(bad),
    );
  }
});

Deno.test("validateServerRequest accepts audit.query with newest and a cursor", () => {
  const result = validateServerRequest({
    type: "audit.query",
    id: "req-aq-newest-cursor",
    payload: { newest: true, cursor: "some-event" },
  });
  assert(typeof result !== "string", String(result));
  assertEquals(
    (result as { payload: Record<string, unknown> }).payload.cursor,
    "some-event",
  );
});

function auditStoreOfSecondsApart(count: number): AuditStore {
  const now = Date.now();
  const lines = new Map<string, string[]>();
  for (let i = 0; i < count; i++) {
    const timestamp = new Date(now - (count - i) * 1000).toISOString();
    const prefix = `events/${timestamp.slice(0, 10)}/`;
    const day = lines.get(prefix) ?? [];
    day.push(
      JSON.stringify({ id: `event-${i}`, timestamp, action: `action-${i}` }),
    );
    lines.set(prefix, day);
  }
  const files = new Map(
    [...lines].map((
      [prefix, day],
    ) => [`${prefix}batch.jsonl`, new TextEncoder().encode(day.join("\n"))]),
  );
  return memoryAuditStore(
    (key) => files.get(key) ?? null,
    Object.fromEntries(
      [...lines.keys()].map((prefix) => [prefix, [`${prefix}batch.jsonl`]]),
    ),
  );
}

Deno.test("handleMessage: audit.query with newest answers with the newest events", async () => {
  const frames = await sendAuditRequest(
    "audit.query",
    { limit: 1000, newest: true },
    auditStoreOfSecondsApart(1500),
  );

  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.query");
  const payload = frames[0].payload as {
    events: { action: string }[];
    cursor?: string;
    total: number;
  };
  assertEquals(payload.events.length, 1000);
  assertEquals(payload.events[0].action, "action-500");
  assertEquals(payload.events[999].action, "action-1499");
  assertEquals(payload.total, 1500);
  assertEquals(payload.cursor, "event-500");
});

Deno.test("handleMessage: audit.query with newest and a cursor answers with the older page before it", async () => {
  const frames = await sendAuditRequest(
    "audit.query",
    { limit: 1000, newest: true, cursor: "event-500" },
    auditStoreOfSecondsApart(1500),
  );

  assertEquals(frames.length, 1);
  assertEquals(frames[0].type, "audit.query");
  const payload = frames[0].payload as {
    events: { action: string }[];
    cursor?: string;
  };
  assertEquals(payload.events.length, 500);
  assertEquals(payload.events[0].action, "action-0");
  assertEquals(payload.events[499].action, "action-499");
  assertEquals(payload.cursor, undefined);
});

Deno.test("handleMessage: approval receipt retries never resume a second time", async () => {
  const mock = createMockSocket();
  const { ctx, registry, run, workflow } = makeApproveCtx(true);
  using _ctx = ctx;
  const registered: string[] = [];
  const register = registry.register.bind(registry);
  registry.register = (entry) => {
    registered.push(entry.runId);
    register(entry);
  };
  const payload = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "approval-1",
  };
  const send = (id: string) =>
    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      new Map<string, AbortController>(),
      makeEvent(JSON.stringify({ type: "workflow.approve", id, payload })),
      null,
    );
  send("first");
  await waitFor(() => mock.sent.length >= 1, "first decision");
  const first =
    (parseSent(mock).payload as { data: Record<string, unknown> }).data;
  await waitFor(() => registry.get(run.id) === undefined, "resume settled");
  send("retry");
  await waitFor(() => mock.sent.length >= 2, "replayed decision");
  const second =
    (parseSent(mock, 1).payload as { data: Record<string, unknown> }).data;
  assertEquals(second.replayed, true);
  assertEquals(second.decidedAt, first.decidedAt);
  assertEquals(second.autoResumed, false);
  assertEquals(registered, [run.id]);
});

Deno.test("handleMessage: a saved approval can be replayed while the run is reserved", async () => {
  const mock = createMockSocket();
  const { ctx, registry, run, workflow } = makeApproveCtx(false);
  using _ctx = ctx;
  const payload = {
    workflowIdOrName: workflow.name,
    runId: run.id,
    stepName: "gate",
    suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!.toISOString(),
    idempotencyKey: "approval-1",
  };
  const send = (id: string) =>
    handleMessage(
      mock as unknown as WebSocket,
      ctx,
      new Map<string, AbortController>(),
      makeEvent(JSON.stringify({ type: "workflow.approve", id, payload })),
      null,
    );
  send("first");
  await waitFor(() => mock.sent.length >= 1, "first decision");
  const release = registry.reserve(run.id);
  assert(release != null);
  try {
    send("retry");
    await waitFor(() => mock.sent.length >= 2, "replayed decision");
    const reply = parseSent(mock, 1);
    assertEquals(reply.type, "workflow.approve");
    assertEquals(
      (reply.payload as { data: { replayed?: boolean } }).data.replayed,
      true,
    );
  } finally {
    release();
  }
});

Deno.test("handleMessage: a rejection replay returns the original decision", async () => {
  const mock = createMockSocket();
  const { ctx, run, workflow } = makeApproveCtx(false);
  using _ctx = ctx;
  const dir = await Deno.makeTempDir();
  try {
    Object.assign(ctx, { datastoreResolver: { resolvePath: () => dir } });
    const payload = {
      workflowIdOrName: workflow.name,
      runId: run.id,
      stepName: "gate",
      suspendedAt: run.getJob("main")!.getStep("gate")!.startedAt!
        .toISOString(),
      idempotencyKey: "rejection-1",
      reason: "not ready",
    };
    for (const id of ["first", "retry"]) {
      handleMessage(
        mock as unknown as WebSocket,
        ctx,
        new Map<string, AbortController>(),
        makeEvent(JSON.stringify({ type: "workflow.reject", id, payload })),
        null,
      );
      await waitFor(
        () => mock.sent.length >= (id === "first" ? 1 : 2),
        "decision reply",
      );
    }
    const first =
      (parseSent(mock).payload as { data: Record<string, unknown> }).data;
    const retry =
      (parseSent(mock, 1).payload as { data: Record<string, unknown> }).data;
    assertEquals(retry.replayed, true);
    assertEquals(retry.decidedAt, first.decidedAt);
    assertEquals(retry.reason, "not ready");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

function connectWorkerSession(
  options: {
    enrolled?: boolean;
    bound?: boolean;
    delegated?: boolean;
    principal?: Principal | null;
  } = {},
) {
  const { enrolled = true, bound = true, delegated = false } = options;
  const principal = options.principal === undefined
    ? { kind: "user", id: "alice" } as const
    : options.principal;
  const token = `tok-${crypto.randomUUID()}`;
  const closes: number[] = [];
  const authorities: (HoldAuthority | undefined)[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send() {},
    close: (code: number) => closes.push(code),
  } as unknown as WebSocket;
  if (bound) {
    setConnectionToken(socket, {
      name: token,
      createdAt: "2026-01-01T00:00:00.000Z",
      principalId: "user:alice",
    });
  }
  if (delegated) setConnectionDelegation(socket, "delegation-1");
  const ctx = {
    workerGateway: {
      attachTransport: () => ({
        feed: () => true,
        closed: (authority?: HoldAuthority) => authorities.push(authority),
        enrolled,
      }),
    },
  } as unknown as ConnectionContext;
  handleConnection(socket, ctx, principal);
  return {
    socket,
    token,
    closes,
    authorities,
    /** serve's own close listener unbinds the token before teardown runs */
    dropped: () => {
      removeConnection(socket);
      socket.onclose?.(new CloseEvent("close"));
    },
    sessions: () => listTokenSessions().filter((s) => s.name === token),
    revoke: () =>
      terminateTokenSessions(token, {
        code: 4003,
        reason: "Session revoked: token revoked",
        cause: "revoked",
        initiatedBy: "test",
      }),
  };
}

Deno.test("handleConnection: the 8-hour close spares only a worker whose own token is revalidated (swamp-club#6421)", () => {
  const original = globalThis.setTimeout;
  const caps: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms !== EIGHT_HOURS_MS) return original(fn, ms);
    caps.push(fn);
    return 0;
  }) as typeof globalThis.setTimeout;
  using _restore = {
    [Symbol.dispose]: () => globalThis.setTimeout = original,
  };
  const worker = connectWorkerSession();
  const client = connectWorkerSession({ enrolled: false });
  const unbound = connectWorkerSession({ bound: false });
  const delegated = connectWorkerSession({ delegated: true });
  assertEquals(caps.length, 4);
  for (const fire of caps) fire();
  assertEquals(worker.closes, []);
  assertEquals(client.closes, [4002]);
  assertEquals(unbound.closes, [4002]);
  assertEquals(delegated.closes, [4002]);
  worker.revoke();
  assertEquals(worker.closes, [4003]);
  for (const s of [worker, client, unbound, delegated]) s.dropped();
});

Deno.test("handleConnection: a drop may be resumed, and a session serve ends may not", () => {
  const drop = connectWorkerSession();
  drop.dropped();
  assertEquals(drop.authorities.map((a) => a !== undefined), [true]);

  const open = connectWorkerSession({ principal: null, bound: false });
  open.dropped();
  assertEquals(open.authorities.map((a) => a !== undefined), [true]);

  const revoked = connectWorkerSession();
  revoked.revoke();
  revoked.dropped();
  assertEquals(revoked.authorities, [undefined]);

  const ended = connectWorkerSession();
  closeSession(ended.socket, 4002, "any other reason");
  ended.dropped();
  assertEquals(ended.authorities, [undefined]);

  for (const options of [{ bound: false }, { delegated: true }]) {
    const session = connectWorkerSession(options);
    session.dropped();
    assertEquals(session.authorities, [undefined]);
  }
});

Deno.test("handleConnection: a held session stays listed for revalidation, and a revoke ends the hold", () => {
  const drop = connectWorkerSession();
  drop.dropped();
  assertEquals(drop.sessions(), []);
  let abandoned = 0;
  const release = drop.authorities[0]!(() => abandoned++);
  assertEquals(drop.sessions().length, 1);
  assertEquals(drop.revoke(), 1);
  assertEquals(abandoned, 1);
  assertEquals(drop.sessions(), []);
  release();

  const resumed = connectWorkerSession();
  resumed.dropped();
  const releaseResumed = resumed.authorities[0]!(() => abandoned++);
  releaseResumed();
  assertEquals(resumed.sessions(), []);
  assertEquals(resumed.revoke(), 0);
  assertEquals(abandoned, 1);
});

Deno.test("connection.ping: answered at once with its id, unaudited, even to a caller with no grant, at the request limit and on a follower with a stale copy", () => {
  const audited: unknown[] = [];
  using base = makeCtx(modeTokenConfig, []);
  const ctx = {
    ...base,
    auditEmitter: { emit: (event: unknown) => audited.push(event) },
    followerGate: {
      role: "follower",
      leader: () => undefined,
      isStale: () => true,
    },
  } as unknown as ConnectionContext;
  const active = new Map(
    Array.from(
      { length: 1_000 },
      (_, i) => [`r${i}`, new AbortController()] as const,
    ),
  );
  const mock = createMockSocket();

  handleMessage(
    mock as unknown as WebSocket,
    ctx,
    active,
    makeEvent(JSON.stringify({ type: "connection.ping", id: "p1" })),
    testPrincipal,
  );

  assertEquals(mock.sent.map((frame) => JSON.parse(frame)), [
    { type: "connection.ping", id: "p1" },
  ]);
  assertEquals(audited, []);
  assertEquals(active.size, 1_000);
});
