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
  handleSignalHttpRequest,
  hasJsonContentType,
  matchSignalRoute,
  MAX_SIGNAL_BODY_BYTES,
  type SignalHttpDeps,
} from "./signal_http.ts";
import type { ConnectionContext } from "./handlers/shared.ts";
import { checkIpBurst, resetRateLimitState } from "./rate_limiter.ts";
import type { Grant } from "../domain/models/access/grant_model.ts";
import { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../domain/access/policy_snapshot.ts";
import { TelemetryService } from "../domain/telemetry/telemetry_service.ts";
import type { TelemetryEntry } from "../domain/telemetry/telemetry_entry.ts";
import type { TelemetryRepository } from "../domain/telemetry/repositories.ts";
import {
  clearActiveTelemetryService,
  setActiveTelemetryService,
} from "../cli/telemetry_integration.ts";

const WAIT_ID = "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90";

Deno.test("hasJsonContentType: accepts only JSON media types", () => {
  const request = (contentType?: string) =>
    new Request("http://serve.test", {
      headers: contentType === undefined ? {} : { "content-type": contentType },
    });
  assertEquals(hasJsonContentType(request("application/json")), true);
  assertEquals(
    hasJsonContentType(request("application/json; charset=utf-8")),
    true,
  );
  assertEquals(hasJsonContentType(request("APPLICATION/JSON")), true);
  assertEquals(hasJsonContentType(request("application/jsonp")), false);
  assertEquals(hasJsonContentType(request()), false);
});

/**
 * Deps whose context has no repository: reaching delivery throws, so a test
 * that gets a response proves the request was answered before it.
 */
function deps(
  mode: "token" | "none" = "token",
  calls: string[] = [],
): SignalHttpDeps {
  return {
    ctx: {
      authConfig: { mode, restrictedCommands: [] },
    } as unknown as ConnectionContext,
    authenticate: (token) => {
      calls.push(token);
      return Promise.resolve(
        token === "good.secret"
          ? {
            ok: true as const,
            principalId: "user:caller",
            collectives: [],
            groups: [],
            tokenName: "good",
            tokenCreatedAt: "2026-01-01T00:00:00.000Z",
          }
          : {
            ok: false as const,
            error: "no",
            reason: "secret-mismatch" as const,
          },
      );
    },
  };
}

function request(
  options: { token?: string; body?: string; contentType?: string } = {},
): Request {
  return new Request(`http://serve.test/api/v1/signal/${WAIT_ID}`, {
    method: "POST",
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      "content-type": options.contentType ?? "application/json",
    },
    body: options.body ?? JSON.stringify({ payload: { verdict: "ship" } }),
  });
}

Deno.test("matchSignalRoute: matches only the signal path with a UUID, lower-cased", () => {
  assertEquals(
    matchSignalRoute(`/api/v1/signal/${WAIT_ID.toUpperCase()}`),
    { waitId: WAIT_ID },
  );
  assertEquals(
    matchSignalRoute("/api/v1/signal/00000000-0000-0000-0000-000000000001"),
    { waitId: "00000000-0000-0000-0000-000000000001" },
  );
  assertEquals(matchSignalRoute("/api/v1/signal"), { byKey: true });
  for (
    const path of [
      "/api/v1/signal/",
      "/api/v1/signal?workflow=release",
      "/api/v1/signal/not-a-uuid",
      "/api/v1/signal/------------------------------------",
      "/api/v1/signal/6f1c0a523f0e4c4b9d532f6a7c1e8b90aaaa",
      `/api/v1/signal/${WAIT_ID}/extra`,
      `/api/v1/signal/${WAIT_ID}%2F..`,
      `/api/v1/signals/${WAIT_ID}`,
      `/api/v1/cancel/workflow-run/${WAIT_ID}`,
    ]
  ) {
    assertEquals(matchSignalRoute(path), undefined, path);
  }
});

Deno.test("handleSignalHttpRequest: without a token nothing is authenticated or read", async () => {
  resetRateLimitState();
  const calls: string[] = [];
  const response = await handleSignalHttpRequest(
    request(),
    { waitId: WAIT_ID },
    "203.0.113.1",
    deps("token", calls),
  );
  assertEquals(response.status, 401);
  assertEquals(await response.text(), "Unauthorized: token required");
  assertEquals(calls, []);
});

Deno.test("handleSignalHttpRequest: a token that does not authenticate is refused before the body is read", async () => {
  resetRateLimitState();
  const response = await handleSignalHttpRequest(
    request({ token: "bad.secret", body: "{not json" }),
    { waitId: WAIT_ID },
    "203.0.113.2",
    deps(),
  );
  assertEquals(response.status, 401);
  await response.body?.cancel();
});

Deno.test("handleSignalHttpRequest: repeated bad tokens are rate limited without authenticating again", async () => {
  resetRateLimitState();
  const calls: string[] = [];
  const d = deps("token", calls);
  let status = 0;
  let attempts = 0;
  while (status !== 429 && attempts < 1000) {
    const response = await handleSignalHttpRequest(
      request({ token: "bad.secret" }),
      { waitId: WAIT_ID },
      "203.0.113.3",
      d,
    );
    status = response.status;
    await response.body?.cancel();
    attempts++;
  }
  assertEquals(status, 429);
  assertEquals(calls.length, attempts - 1);
  resetRateLimitState();
});

Deno.test("handleSignalHttpRequest: failures on a delegated token from other addresses never lock out its holder", async () => {
  const delegation = crypto.randomUUID();
  const valid = `swda1.${delegation}.${"a".repeat(64)}`;
  const base = deps();
  const accepting: SignalHttpDeps = {
    ...base,
    authenticate: (token, sourceIp) =>
      base.authenticate(token === valid ? "good.secret" : token, sourceIp),
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await handleSignalHttpRequest(
      request({ token: `swda1.${delegation}.${"b".repeat(64)}` }),
      { waitId: WAIT_ID },
      `ip-${crypto.randomUUID()}`,
      accepting,
    );
    await response.body?.cancel();
  }
  const response = await handleSignalHttpRequest(
    request({ token: valid, body: "{not json" }),
    { waitId: WAIT_ID },
    `ip-${crypto.randomUUID()}`,
    accepting,
  );
  assertEquals(response.status, 400);
  await response.body?.cancel();
});

Deno.test("handleSignalHttpRequest: concurrent signals on one valid token all authenticate", async () => {
  resetRateLimitState();
  const base = deps();
  let release!: () => void;
  const released = new Promise<void>((resolve) => release = resolve);
  const gated: SignalHttpDeps = {
    ...base,
    authenticate: async (token, sourceIp) => {
      await released;
      return await base.authenticate(token, sourceIp);
    },
  };
  const signals = Array.from(
    { length: 20 },
    () =>
      handleSignalHttpRequest(
        request({ token: "good.secret", body: "{not json" }),
        { waitId: WAIT_ID },
        "203.0.113.5",
        gated,
      ),
  );
  release();
  for (const response of await Promise.all(signals)) {
    assertEquals(response.status, 400);
    await response.body?.cancel();
  }
  resetRateLimitState();
});

Deno.test("handleSignalHttpRequest: a malformed or oversized body is refused before delivery", async () => {
  resetRateLimitState();
  const cases: Array<[string, number]> = [
    ["{not json", 400],
    ["[]", 400],
    ['"text"', 400],
    [JSON.stringify({ verdict: "ship" }), 400],
    [
      JSON.stringify({ payload: { note: "x".repeat(MAX_SIGNAL_BODY_BYTES) } }),
      413,
    ],
  ];
  for (const [body, expected] of cases) {
    const response = await handleSignalHttpRequest(
      request({ token: "good.secret", body }),
      { waitId: WAIT_ID },
      "203.0.113.4",
      deps(),
    );
    assertEquals(response.status, expected, body.slice(0, 40));
    await response.body?.cancel();
  }
});

Deno.test("handleSignalHttpRequest: no-auth mode rejects a CORS-simple content type before delivery", async () => {
  resetRateLimitState();
  const response = await handleSignalHttpRequest(
    request({ contentType: "text/plain;charset=UTF-8" }),
    { waitId: WAIT_ID },
    "203.0.113.14",
    deps("none"),
  );
  assertEquals(response.status, 415);
  assertEquals(
    await response.json(),
    { status: "error", message: "Content-Type must be application/json" },
  );
});

Deno.test("handleSignalHttpRequest: authenticated mode accepts an existing non-JSON content type", async () => {
  resetRateLimitState();
  const response = await handleSignalHttpRequest(
    request({
      token: "good.secret",
      contentType: "text/plain;charset=UTF-8",
      body: "{not json",
    }),
    { waitId: WAIT_ID },
    "203.0.113.15",
    deps(),
  );
  assertEquals(response.status, 400);
  assertEquals(
    await response.json(),
    { status: "error", message: "Request body must be JSON" },
  );
});

Deno.test("handleSignalHttpRequest: by key, a body that does not name a workflow and a key is refused before delivery", async () => {
  resetRateLimitState();
  const payload = { verdict: "ship" };
  const bodies: unknown[] = [
    { payload },
    { workflow: "release", payload },
    { key: "verdict", payload },
    { workflow: "", key: "verdict", payload },
    { workflow: "release", key: "", payload },
    { workflow: ["release"], key: "verdict", payload },
    { workflow: "release", key: 7, payload },
    { workflow: "w".repeat(257), key: "verdict", payload },
    { workflow: "release", key: "k".repeat(65), payload },
    { workflow: "release", key: "verdict", waitId: WAIT_ID, payload },
    { workflow: "release", key: "verdict" },
  ];
  for (const body of bodies) {
    const response = await handleSignalHttpRequest(
      new Request("http://serve.test/api/v1/signal", {
        method: "POST",
        headers: {
          authorization: "Bearer good.secret",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { byKey: true },
      "203.0.113.12",
      deps(),
    );
    assertEquals(response.status, 400, JSON.stringify(body).slice(0, 60));
    await response.body?.cancel();
  }
});

Deno.test("handleSignalHttpRequest: the by-key route passes the token, restricted-command and audit gates of the by-ID route", async () => {
  resetRateLimitState();
  const byKey = (token?: string) =>
    new Request("http://serve.test/api/v1/signal", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: "{not json",
    });
  const calls: string[] = [];
  assertEquals(
    (await handleSignalHttpRequest(
      byKey(),
      { byKey: true },
      "203.0.113.13",
      deps("token", calls),
    )).status,
    401,
  );
  assertEquals(calls, []);
  assertEquals(
    (await handleSignalHttpRequest(
      byKey("bad.secret"),
      { byKey: true },
      "203.0.113.13",
      deps(),
    )).status,
    401,
  );
  const restricted = await handleSignalHttpRequest(
    byKey("good.secret"),
    { byKey: true },
    "203.0.113.13",
    restrictedDeps([
      callerGrant(["signal"], { kind: "workflow", pattern: "*" }),
    ]),
  );
  assertEquals(restricted.status, 403);
  await restricted.body?.cancel();
  resetRateLimitState();
});

function restrictedDeps(grants: Grant[]): SignalHttpDeps {
  const base = deps();
  return {
    ...base,
    ctx: {
      authConfig: { mode: "token", restrictedCommands: ["workflow.signal"] },
      policySnapshotLoader: {
        decisionService: new GrantBasedAccessDecisionService(
          new PolicySnapshot(grants, []),
        ),
      },
    } as unknown as ConnectionContext,
  };
}

function callerGrant(
  actions: Grant["actions"],
  resource: Grant["resource"],
): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "caller" },
    effect: "allow",
    actions,
    resource,
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

Deno.test("handleSignalHttpRequest: a restricted workflow.signal refuses a non-admin before the body is read", async () => {
  resetRateLimitState();
  const response = await handleSignalHttpRequest(
    request({ token: "good.secret", body: "{not json" }),
    { waitId: WAIT_ID },
    "203.0.113.5",
    restrictedDeps([
      callerGrant(["signal", "run", "read"], {
        kind: "workflow",
        pattern: "*",
      }),
    ]),
  );
  assertEquals(response.status, 403);
  const body = await response.json();
  assertEquals(body.status, "error");
  assertEquals(body.message.includes(WAIT_ID), false);
});

Deno.test("handleSignalHttpRequest: a restricted workflow.signal lets an admin through to the body", async () => {
  resetRateLimitState();
  const response = await handleSignalHttpRequest(
    request({ token: "good.secret", body: "{not json" }),
    { waitId: WAIT_ID },
    "203.0.113.6",
    restrictedDeps([
      callerGrant(["admin"], { kind: "access", pattern: "*" }),
    ]),
  );
  assertEquals(response.status, 400);
  await response.body?.cancel();
});

Deno.test("handleSignalHttpRequest: in audit fail-secure mode a signal is refused while audit cannot record", async () => {
  resetRateLimitState();
  const base = deps();
  const response = await handleSignalHttpRequest(
    request({ token: "good.secret" }),
    { waitId: WAIT_ID },
    "203.0.113.8",
    {
      ...base,
      ctx: {
        authConfig: { mode: "token", restrictedCommands: [] },
        auditFailOpen: false,
        auditEmitter: { durableStalled: true },
      } as unknown as ConnectionContext,
    },
  );
  assertEquals(response.status, 503);
  await response.body?.cancel();
});

Deno.test("handleSignalHttpRequest: the Bearer scheme is matched in any case and the token is passed as sent", async () => {
  for (const scheme of ["Bearer", "bearer", "BEARER", "bEaReR"]) {
    resetRateLimitState();
    const calls: string[] = [];
    const response = await handleSignalHttpRequest(
      new Request(`http://serve.test/api/v1/signal/${WAIT_ID}`, {
        method: "POST",
        headers: {
          authorization: `${scheme} good.secret`,
          "content-type": "application/json",
        },
        body: "{not json",
      }),
      { waitId: WAIT_ID },
      "203.0.113.9",
      deps("token", calls),
    );
    assertEquals(response.status, 400, scheme);
    assertEquals(calls, ["good.secret"], scheme);
    await response.body?.cancel();
  }
});

Deno.test("handleSignalHttpRequest: the token's own case is kept", async () => {
  resetRateLimitState();
  const calls: string[] = [];
  const response = await handleSignalHttpRequest(
    new Request(`http://serve.test/api/v1/signal/${WAIT_ID}`, {
      method: "POST",
      headers: { authorization: "bearer Good.Secret" },
    }),
    { waitId: WAIT_ID },
    "203.0.113.10",
    deps("token", calls),
  );
  assertEquals(response.status, 401);
  assertEquals(calls, ["Good.Secret"]);
  await response.body?.cancel();
});

Deno.test("handleSignalHttpRequest: another scheme, or a Bearer header with no token, is not authenticated", async () => {
  for (
    const authorization of [
      "Basic good.secret",
      "Bearer ",
      "Bearer",
      "good.secret",
    ]
  ) {
    resetRateLimitState();
    const calls: string[] = [];
    const response = await handleSignalHttpRequest(
      new Request(`http://serve.test/api/v1/signal/${WAIT_ID}`, {
        method: "POST",
        headers: { authorization },
      }),
      { waitId: WAIT_ID },
      "203.0.113.11",
      deps("token", calls),
    );
    assertEquals(response.status, 401, authorization);
    assertEquals(calls, [], authorization);
    await response.body?.cancel();
  }
});

Deno.test("handleSignalHttpRequest: an Idempotency-Key header in another form is refused before delivery", async () => {
  resetRateLimitState();
  for (const key of ["has space", "a/b", "k".repeat(129)]) {
    const response = await handleSignalHttpRequest(
      new Request(`http://serve.test/api/v1/signal/${WAIT_ID}`, {
        method: "POST",
        headers: {
          authorization: "Bearer good.secret",
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ payload: { verdict: "ship" } }),
      }),
      { waitId: WAIT_ID },
      "203.0.113.4",
      deps(),
    );
    assertEquals(response.status, 400, key.slice(0, 20));
    assertStringIncludes(await response.text(), "Idempotency-Key");
  }
});

Deno.test("handleSignalHttpRequest: a follower in team mode refuses an authenticated signal with a retryable 503, and nothing unauthenticated (swamp-club#4096)", async () => {
  resetRateLimitState();
  const leader = {
    instanceId: "lead",
    fence: 2,
    since: "2026-10-28T12:00:00.000Z",
  };
  const follower = deps();
  follower.ctx.followerGate = {
    role: "follower",
    leader: () => leader,
    isStale: () => false,
  };
  const refused = await handleSignalHttpRequest(
    request({ token: "good.secret" }),
    { waitId: WAIT_ID },
    "203.0.113.4",
    follower,
  );
  assertEquals(refused.status, 503);
  assertEquals(refused.headers.get("retry-after"), "5");
  const body = await refused.json();
  assertEquals(body.code, "serve_not_leader");
  assertEquals(body.leader, leader);
  const anonymous = await handleSignalHttpRequest(
    request(),
    { waitId: WAIT_ID },
    "203.0.113.5",
    follower,
  );
  assertEquals(anonymous.status, 401);
  await anonymous.body?.cancel();
});

Deno.test("handleSignalHttpRequest: a request without a token does not count toward the IP burst", async () => {
  resetRateLimitState();
  const sourceIp = "203.0.113.9";
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await handleSignalHttpRequest(
      request(),
      { waitId: WAIT_ID },
      sourceIp,
      deps("token", []),
    );
    assertEquals(response.status, 401);
    await response.body?.cancel();
  }
  assertEquals(checkIpBurst(sourceIp).allowed, true);
  resetRateLimitState();
});

async function withRecordedTelemetry(
  fn: (saved: TelemetryEntry[]) => Promise<void>,
): Promise<void> {
  const saved: TelemetryEntry[] = [];
  const repository = {
    save: (entry: TelemetryEntry) => {
      saved.push(entry);
      return Promise.resolve();
    },
  } as unknown as TelemetryRepository;
  setActiveTelemetryService(new TelemetryService(repository, "1.0.0"));
  try {
    await fn(saved);
  } finally {
    clearActiveTelemetryService();
  }
}

function delegatedDeps(): SignalHttpDeps {
  const base = deps();
  return {
    ...base,
    authenticate: () =>
      Promise.resolve({
        ok: true as const,
        principalId: "user:caller",
        collectives: [],
        groups: [],
        tokenName: "slack",
        tokenCreatedAt: "2026-01-01T00:00:00.000Z",
        client: "integration:acme-slack",
        delegation: "d-7c1e",
        agent: undefined,
      }),
  };
}

Deno.test("handleSignalHttpRequest: a refused signal is counted once with its code, the client kind and the integration id", async () => {
  resetRateLimitState();
  await withRecordedTelemetry(async (saved) => {
    const response = await handleSignalHttpRequest(
      request({ token: "any.secret", body: "{not json" }),
      { waitId: WAIT_ID },
      "203.0.113.4",
      delegatedDeps(),
    );
    assertEquals(response.status, 400);
    await response.body?.cancel();

    assertEquals(saved.length, 1);
    const data = saved[0].toData();
    assertEquals(data.invocation.commandPath, ["workflow", "signal"]);
    assertEquals(data.result, {
      status: "user_error",
      errorType: "invalid_request",
      exitCode: 1,
    });
    assertEquals(data.client, "integration");
    assertEquals(data.integrationId, "acme-slack");
    assertEquals(JSON.stringify(data).includes("d-7c1e"), false);
  });
});

Deno.test("handleSignalHttpRequest: an unauthenticated signal and one a follower passes on are not counted there", async () => {
  resetRateLimitState();
  await withRecordedTelemetry(async (saved) => {
    const anonymous = await handleSignalHttpRequest(
      request(),
      { waitId: WAIT_ID },
      "203.0.113.4",
      delegatedDeps(),
    );
    assertEquals(anonymous.status, 401);
    await anonymous.body?.cancel();

    const follower = delegatedDeps();
    follower.ctx.followerGate = {
      role: "follower",
      leader: () => ({
        instanceId: "lead",
        fence: 2,
        since: "2026-10-28T12:00:00.000Z",
      }),
      isStale: () => false,
    };
    const forwarded = await handleSignalHttpRequest(
      request({ token: "any.secret" }),
      { waitId: WAIT_ID },
      "203.0.113.5",
      follower,
    );
    await forwarded.body?.cancel();

    assertEquals(saved.length, 0);
  });
});
