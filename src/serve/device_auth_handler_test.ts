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
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  createExchangeTokenMinter,
  type DeviceAuthDeps,
  handleDeviceAuth,
  MAX_AUTH_BODY_BYTES,
  oauthPrincipalId,
} from "./device_auth_handler.ts";
import { DeviceGrantPollError } from "./oauth_client.ts";
import {
  createDeviceTokenRedemptions,
  type DeviceTokenRedemptions,
} from "./device_token_redemptions.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";
import type { AuditSink } from "../domain/serve_audit/audit_sink.ts";
import { SpanStatusCode, withSpan } from "../infrastructure/tracing/mod.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";

function createCollectingSink(): AuditSink & { events: AuditEvent[] } {
  const sink = {
    name: "test-collector",
    durable: false,
    events: [] as AuditEvent[],
    write(events: readonly AuditEvent[]): Promise<void> {
      sink.events.push(...events);
      return Promise.resolve();
    },
    flush(): Promise<void> {
      return Promise.resolve();
    },
    close(): Promise<void> {
      return Promise.resolve();
    },
  };
  return sink;
}

function makeMockDeps(
  overrides: Partial<DeviceAuthDeps> = {},
): DeviceAuthDeps {
  return {
    authConfig: {
      mode: "oauth",
      admins: ["user:admin"],
      allowedCollectives: ["team-a"],
      allowedUsers: ["user-1"],
      oauthProvider: "https://auth.example.com",
      oauthClientId: "test-client-id",
      groupsField: "collectives",
      restrictedModelTypes: [],
      restrictedCommands: [],
      approveRequiresExplicitGrant: false,
      signalRequiresExplicitGrant: false,
      tagRequiresExplicitGrant: false,
      stepsRequireExplicitGrant: false,
    },
    repoDir: "/tmp/test-repo",
    repoContext: {} as RepositoryContext,
    clientSecret: "test-client-secret",
    startDeviceGrant: (_providerUrl, _clientId, _signal) =>
      Promise.resolve({
        deviceCode: "dev-code-123",
        userCode: "ABCD-EFGH",
        verificationUri: "https://auth.example.com/device",
        verificationUriComplete:
          "https://auth.example.com/device?code=ABCD-EFGH",
        expiresIn: 900,
        interval: 5,
      }),
    pollForToken: (
      _providerUrl,
      _clientId,
      _clientSecret,
      _deviceCode,
      _signal,
    ) =>
      Promise.resolve({
        accessToken: "access-token-xyz",
        tokenType: "Bearer",
      }),
    getUserInfo: (_providerUrl, _accessToken, _groupsField, _signal) =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        name: "Test User",
        collectives: ["team-a"],
        groups: [],
      }),
    checkAdmission: (
      _userSub,
      _collectives,
      _allowedCollectives,
      _allowedUsers,
    ) => ({
      admitted: true,
      reason: "user is in the allowed-users list",
    }),
    mintServerToken: (
      _principalId,
      _principalEmail,
      _collectives,
      _groups,
      _repoDir,
      _repoContext,
    ) => Promise.resolve("oauth-user-1-1234567890.secret-token"),
    storeAccessToken: (_tokenName, _refreshToken) => Promise.resolve(),
    ...overrides,
  };
}

function postRequest(path: string, body?: Record<string, unknown>): Request {
  return new Request(`http://localhost:8080${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function getRequest(path: string): Request {
  return new Request(`http://localhost:8080${path}`, { method: "GET" });
}

Deno.test("handleDeviceAuth: returns null for non-matching path", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(
    postRequest("/some/other/path"),
    deps,
  );
  assertEquals(result, null);
});

Deno.test("handleDeviceAuth: returns null for /auth but not /auth/device", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(postRequest("/auth"), deps);
  assertEquals(result, null);
});

Deno.test("handleDeviceAuth: returns 405 for GET /auth/device", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(getRequest("/auth/device"), deps);
  assertEquals(result?.status, 405);
  const body = await result!.json();
  assertEquals(body.error, "Method not allowed");
});

Deno.test("handleDeviceAuth: returns 405 for GET /auth/device/token", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(
    getRequest("/auth/device/token"),
    deps,
  );
  assertEquals(result?.status, 405);
  const body = await result!.json();
  assertEquals(body.error, "Method not allowed");
});

Deno.test("handleDeviceAuth: POST /auth/device returns device grant response", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(postRequest("/auth/device"), deps);
  assertEquals(result?.status, 200);
  const body = await result!.json();
  assertEquals(body.deviceCode, "dev-code-123");
  assertEquals(body.userCode, "ABCD-EFGH");
  assertEquals(body.verificationUri, "https://auth.example.com/device");
  assertEquals(body.expiresIn, 900);
  assertEquals(body.interval, 5);
});

Deno.test("handleDeviceAuth: POST /auth/device returns 502 on provider error", async () => {
  const deps = makeMockDeps({
    startDeviceGrant: () => Promise.reject(new Error("connection refused")),
  });
  const result = await handleDeviceAuth(postRequest("/auth/device"), deps);
  assertEquals(result?.status, 502);
  const body = await result!.json();
  assertEquals(body.error, "Failed to start device authorization");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 400 for missing deviceCode", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", {}),
    deps,
  );
  assertEquals(result?.status, 400);
  const body = await result!.json();
  assertEquals(body.error, "Missing or invalid deviceCode");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 400 for non-string deviceCode", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: 123 }),
    deps,
  );
  assertEquals(result?.status, 400);
  const body = await result!.json();
  assertEquals(body.error, "Missing or invalid deviceCode");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 400 for invalid JSON", async () => {
  const deps = makeMockDeps();
  const req = new Request("http://localhost:8080/auth/device/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "not-json",
  });
  const result = await handleDeviceAuth(req, deps);
  assertEquals(result?.status, 400);
  const body = await result!.json();
  assertEquals(body.error, "Invalid JSON body");
});

Deno.test("handleDeviceAuth: POST /auth/device/token refuses a body over the cap with 413", async () => {
  const deps = makeMockDeps();
  const req = new Request("http://localhost:8080/auth/device/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceCode: "x".repeat(MAX_AUTH_BODY_BYTES) }),
  });
  const result = await handleDeviceAuth(req, deps);
  assertEquals(result?.status, 413);
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 202 for authorization_pending", async () => {
  const deps = makeMockDeps({
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("authorization_pending")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 202);
  const body = await result!.json();
  assertEquals(body.status, "pending");
  assertEquals(body.slowDown, undefined);
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 202 with slowDown for slow_down", async () => {
  const deps = makeMockDeps({
    pollForToken: () => Promise.reject(new DeviceGrantPollError("slow_down")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 202);
  const body = await result!.json();
  assertEquals(body.status, "pending");
  assertEquals(body.slowDown, true);
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 410 for expired_token", async () => {
  const deps = makeMockDeps({
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("expired_token")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 410);
  const body = await result!.json();
  assertEquals(body.error, "Device code expired");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 403 for access_denied", async () => {
  const deps = makeMockDeps({
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("access_denied")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 403);
  const body = await result!.json();
  assertEquals(body.error, "Authorization denied by user");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 502 for unknown poll error", async () => {
  const deps = makeMockDeps({
    pollForToken: () =>
      Promise.reject(
        new DeviceGrantPollError(
          "unknown",
          "Token request failed: 400 invalid_grant",
        ),
      ),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 502);
  const body = await result!.json();
  assertEquals(body.error, "Upstream provider returned an unexpected error");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 403 when admission denied", async () => {
  const deps = makeMockDeps({
    checkAdmission: () => ({
      admitted: false,
      reason: "user is not a member of any allowed collective (team-a)",
    }),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 403);
  const body = await result!.json();
  assertEquals(body.error, "Not admitted");
  assertEquals(
    body.reason,
    "user is not a member of any allowed collective (team-a)",
  );
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns token and principal on success", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 200);
  const body = await result!.json();
  assertEquals(body.token, "oauth-user-1-1234567890.secret-token");
  assertEquals(body.principal.id, "user:user-1");
  assertEquals(body.principal.email, "user@example.com");
  assertEquals(body.principal.name, "Test User");
  assertEquals(body.principal.collectives, ["team-a"]);
});

Deno.test("handleDeviceAuth: POST /auth/device/token passes correct args to deps", async () => {
  let capturedProviderUrl = "";
  let capturedClientId = "";
  let capturedClientSecret = "";
  let capturedDeviceCode = "";
  let capturedGroupsField = "";
  let capturedPrincipalId = "";
  let capturedPrincipalEmail = "";
  let capturedCollectives: string[] = [];

  const deps = makeMockDeps({
    pollForToken: (
      providerUrl,
      clientId,
      clientSecret,
      deviceCode,
      _signal,
    ) => {
      capturedProviderUrl = providerUrl;
      capturedClientId = clientId;
      capturedClientSecret = clientSecret;
      capturedDeviceCode = deviceCode;
      return Promise.resolve({
        accessToken: "tok-123",
        tokenType: "Bearer",
      });
    },
    getUserInfo: (_providerUrl, _accessToken, groupsField, _signal) => {
      capturedGroupsField = groupsField;
      return Promise.resolve({
        sub: "sub-42",
        email: "sub42@example.com",
        collectives: ["team-x"],
        groups: [],
      });
    },
    mintServerToken: (
      principalId,
      principalEmail,
      collectives,
      _groups,
      _repoDir,
      _repoContext,
    ) => {
      capturedPrincipalId = principalId;
      capturedPrincipalEmail = principalEmail;
      capturedCollectives = collectives;
      return Promise.resolve("minted-token.secret");
    },
  });

  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "my-device-code" }),
    deps,
  );

  assertEquals(capturedProviderUrl, "https://auth.example.com");
  assertEquals(capturedClientId, "test-client-id");
  assertEquals(capturedClientSecret, "test-client-secret");
  assertEquals(capturedDeviceCode, "my-device-code");
  assertEquals(capturedGroupsField, "collectives");
  assertEquals(capturedPrincipalId, "user:sub-42");
  assertEquals(capturedPrincipalEmail, "sub42@example.com");
  assertEquals(capturedCollectives, ["team-x"]);
});

Deno.test("handleDeviceAuth: POST /auth/device/token stores access token in vault", async () => {
  let storedTokenName = "";
  let storedAccessToken = "";

  const deps = makeMockDeps({
    pollForToken: () =>
      Promise.resolve({
        accessToken: "access-tok-xyz",
        tokenType: "Bearer",
      }),
    mintServerToken: () => Promise.resolve("oauth-mint-1.secret-value"),
    storeAccessToken: (tokenName, accessToken) => {
      storedTokenName = tokenName;
      storedAccessToken = accessToken;
      return Promise.resolve();
    },
  });

  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 200);
  assertEquals(storedTokenName, "oauth-mint-1");
  assertEquals(storedAccessToken, "access-tok-xyz");
});

Deno.test("handleDeviceAuth: POST /auth/device/token passes collectives and groups separately to mint", async () => {
  let capturedCollectives: string[] = [];
  let capturedGroups: string[] = [];

  const deps = makeMockDeps({
    getUserInfo: (_providerUrl, _accessToken, _groupsField, _signal) =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        name: "Test User",
        collectives: ["acme-corp"],
        groups: ["platform-eng", "developers"],
      }),
    checkAdmission: () => ({ admitted: true, reason: "admitted" }),
    mintServerToken: (
      _principalId,
      _principalEmail,
      collectives,
      groups,
      _repoDir,
      _repoContext,
    ) => {
      capturedCollectives = collectives;
      capturedGroups = groups;
      return Promise.resolve("token.secret");
    },
  });

  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 200);
  assertEquals(capturedCollectives, ["acme-corp"]);
  assertEquals(capturedGroups, ["platform-eng", "developers"]);
  const body = await result!.json();
  assertEquals(body.principal.collectives, ["acme-corp"]);
  assertEquals(body.principal.groups, ["platform-eng", "developers"]);
});

Deno.test("handleDeviceAuth: POST /auth/device/token admission only checks collectives not groups", async () => {
  let admissionCollectives: readonly string[] = [];

  const deps = makeMockDeps({
    getUserInfo: (_providerUrl, _accessToken, _groupsField, _signal) =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        collectives: ["team-a"],
        groups: ["platform-eng"],
      }),
    checkAdmission: (
      _userSub,
      collectives,
      _allowedCollectives,
      _allowedUsers,
    ) => {
      admissionCollectives = collectives;
      return { admitted: true, reason: "admitted" };
    },
  });

  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(admissionCollectives, ["team-a"]);
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 500 on unexpected error", async () => {
  const deps = makeMockDeps({
    pollForToken: () => Promise.reject(new Error("unexpected failure")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 500);
  const body = await result!.json();
  assertEquals(body.error, "Internal error during token exchange");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 500 on getUserInfo error", async () => {
  const deps = makeMockDeps({
    getUserInfo: () => Promise.reject(new Error("userinfo endpoint down")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 500);
  const body = await result!.json();
  assertEquals(body.error, "Internal error during token exchange");
});

Deno.test("handleDeviceAuth: POST /auth/device/token returns 500 on mintServerToken error", async () => {
  const deps = makeMockDeps({
    mintServerToken: () => Promise.reject(new Error("vault unavailable")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 500);
  const body = await result!.json();
  assertEquals(body.error, "Internal error during token exchange");
});

Deno.test("handleDeviceAuth: POST /auth/device emits auth.login.started event", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "192.168.1.1",
  });
  const result = await handleDeviceAuth(postRequest("/auth/device"), deps);
  assertEquals(result?.status, 200);
  await emitter.flush();
  assertEquals(sink.events.length, 1);
  assertEquals(sink.events[0].category, "auth");
  assertEquals(sink.events[0].action, "auth.login.started");
  assertEquals(sink.events[0].outcome, "success");
  assertEquals(sink.events[0].instanceId, "test-instance");
  assertEquals(sink.events[0].sourceIp, "192.168.1.1");
  assertEquals(sink.events[0].principalKind, "anonymous");
});

Deno.test("handleDeviceAuth: POST /auth/device/token emits auth.login.completed on success", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "10.0.0.1",
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 200);
  await emitter.flush();
  assertEquals(sink.events.length, 1);
  assertEquals(sink.events[0].category, "auth");
  assertEquals(sink.events[0].action, "auth.login.completed");
  assertEquals(sink.events[0].outcome, "success");
  assertEquals(sink.events[0].principalKind, "user");
  assertEquals(sink.events[0].principalId, "user-1");
  assertEquals(sink.events[0].sourceIp, "10.0.0.1");
  assertEquals(sink.events[0].resourceKind, "server-token");
  assertEquals(sink.events[0].resourceName, "oauth-user-1-1234567890");
});

Deno.test("handleDeviceAuth: POST /auth/device/token emits auth.login.denied on admission failure", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "10.0.0.1",
    checkAdmission: () => ({
      admitted: false,
      reason: "user is not a member of any allowed collective",
    }),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 403);
  await emitter.flush();
  assertEquals(sink.events.length, 1);
  assertEquals(sink.events[0].category, "auth");
  assertEquals(sink.events[0].action, "auth.login.denied");
  assertEquals(sink.events[0].outcome, "denied");
  assertEquals(sink.events[0].principalId, "user-1");
  assertEquals(
    sink.events[0].detail,
    "user is not a member of any allowed collective; collectives read from userinfo: team-a",
  );
});

Deno.test("handleDeviceAuth: login events and the minted token carry the provider's identity (swamp-club#3076)", async () => {
  for (const admitted of [true, false]) {
    const sink = createCollectingSink();
    const emitter = new AuditEmitter([sink]);
    const minted: (string | undefined)[] = [];
    const deps = makeMockDeps({
      auditEmitter: emitter,
      getUserInfo: () =>
        Promise.resolve({
          sub: "user-1",
          email: "user@example.com",
          username: "user-one",
          collectives: ["team-a"],
          groups: [],
        }),
      checkAdmission: () => ({ admitted, reason: "test" }),
      mintServerToken: (
        _principalId,
        _principalEmail,
        _collectives,
        _groups,
        _repoDir,
        _repoContext,
        username,
      ) => {
        minted.push(username);
        return Promise.resolve("oauth-user-1-1234567890.secret-token");
      },
    });
    await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    await emitter.flush();

    assertEquals(
      sink.events[0].action,
      admitted ? "auth.login.completed" : "auth.login.denied",
    );
    assertEquals(sink.events[0].principalUsername, "user-one");
    assertEquals(sink.events[0].principalEmail, "user@example.com");
    assertEquals(minted, admitted ? ["user-one"] : []);
  }
});

Deno.test("handleDeviceAuth: a login without a provider username falls back to the configured name (swamp-club#3076)", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    resolvedUserNames: { "user-1": "configured-admin" },
  });
  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  await emitter.flush();

  assertEquals(sink.events[0].principalUsername, "configured-admin");
  assertEquals(sink.events[0].principalEmail, "user@example.com");
});

Deno.test("handleDeviceAuth: POST /auth/device/token emits auth.login.expired on expired_token", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "10.0.0.1",
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("expired_token")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 410);
  await emitter.flush();
  assertEquals(sink.events.length, 1);
  assertEquals(sink.events[0].category, "auth");
  assertEquals(sink.events[0].action, "auth.login.expired");
  assertEquals(sink.events[0].outcome, "failure");
  assertEquals(sink.events[0].principalKind, "anonymous");
});

Deno.test("handleDeviceAuth: POST /auth/device/token emits auth.login.denied on access_denied", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "10.0.0.1",
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("access_denied")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 403);
  await emitter.flush();
  assertEquals(sink.events.length, 1);
  assertEquals(sink.events[0].category, "auth");
  assertEquals(sink.events[0].action, "auth.login.denied");
  assertEquals(sink.events[0].outcome, "denied");
});

Deno.test("handleDeviceAuth: no audit events emitted when auditEmitter is undefined", async () => {
  const deps = makeMockDeps();
  const result = await handleDeviceAuth(postRequest("/auth/device"), deps);
  assertEquals(result?.status, 200);
});

Deno.test("handleDeviceAuth: no audit events on pending poll (not a security event)", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const deps = makeMockDeps({
    auditEmitter: emitter,
    instanceId: "test-instance",
    sourceIp: "10.0.0.1",
    pollForToken: () =>
      Promise.reject(new DeviceGrantPollError("authorization_pending")),
  });
  const result = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  assertEquals(result?.status, 202);
  await emitter.flush();
  assertEquals(sink.events.length, 0);
});

Deno.test("handleDeviceAuth: POST /auth/device/token traces each login phase under one parent", async () => {
  await withCapturedSpans(async (spans) => {
    const deps = makeMockDeps();
    const result = await withSpan("test.request", {}, () =>
      handleDeviceAuth(
        postRequest("/auth/device/token", { deviceCode: "dev-123" }),
        deps,
      ));
    assertEquals(result?.status, 200);

    const request = findSpan(spans, "test.request");
    const poll = findSpan(spans, "swamp.serve.auth.poll_token");
    const userinfo = findSpan(spans, "swamp.serve.auth.userinfo");
    const mint = findSpan(spans, "swamp.serve.auth.mint");
    const store = findSpan(spans, "swamp.serve.auth.store_access_token");
    for (const span of [poll, userinfo, mint, store]) {
      assert(isChildOf(span, request), `${span.name} is not under the request`);
      assertEquals(span.status.code, SpanStatusCode.OK, span.name);
    }
    assertEquals(poll.attributes["oauth.poll.outcome"], "granted");
    assertEquals(mint.attributes["auth.principal.id"], "user:user-1");
    assertEquals(mint.attributes["token.name"], "oauth-user-1-1234567890");
    assertEquals(store.attributes["token.name"], "oauth-user-1-1234567890");
  });
});

Deno.test("handleDeviceAuth: login spans carry no email, device code or tokens", async () => {
  await withCapturedSpans(async (spans) => {
    await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      makeMockDeps(),
    );
    assert(spans.length > 0);
    const secrets = [
      "user@example.com",
      "dev-123",
      "access-token-xyz",
      "secret-token",
    ];
    for (const span of spans) {
      for (const value of Object.values(span.attributes)) {
        for (const secret of secrets) {
          assert(
            !String(value).includes(secret),
            `${span.name} attribute leaks ${secret}`,
          );
        }
      }
    }
  });
});

Deno.test("handleDeviceAuth: a pending poll is not an ERROR span and still returns 202", async () => {
  await withCapturedSpans(async (spans) => {
    const deps = makeMockDeps({
      pollForToken: () =>
        Promise.reject(new DeviceGrantPollError("authorization_pending")),
    });
    const result = await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    assertEquals(result?.status, 202);
    const poll = findSpan(spans, "swamp.serve.auth.poll_token");
    assertEquals(poll.status.code, SpanStatusCode.OK);
    assertEquals(
      poll.attributes["oauth.poll.outcome"],
      "authorization_pending",
    );
    assertEquals(
      spans.filter((s) => s.name === "swamp.serve.auth.userinfo").length,
      0,
    );
  });
});

Deno.test("handleDeviceAuth: an unknown poll error is an ERROR span and still returns 502", async () => {
  await withCapturedSpans(async (spans) => {
    const deps = makeMockDeps({
      pollForToken: () =>
        Promise.reject(new DeviceGrantPollError("unknown", "invalid_grant")),
    });
    const result = await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    assertEquals(result?.status, 502);
    const poll = findSpan(spans, "swamp.serve.auth.poll_token");
    assertEquals(poll.status.code, SpanStatusCode.ERROR);
    assertEquals(poll.attributes["oauth.poll.outcome"], "unknown");
  });
});

Deno.test("handleDeviceAuth: a failed mint marks the mint span ERROR", async () => {
  await withCapturedSpans(async (spans) => {
    const deps = makeMockDeps({
      mintServerToken: () => Promise.reject(new Error("vault unavailable")),
    });
    const result = await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    assertEquals(result?.status, 500);
    const mint = findSpan(spans, "swamp.serve.auth.mint");
    assertEquals(mint.status.code, SpanStatusCode.ERROR);
  });
});

Deno.test("handleDeviceAuth: POST /auth/device traces the upstream device grant", async () => {
  await withCapturedSpans(async (spans) => {
    const result = await handleDeviceAuth(
      postRequest("/auth/device"),
      makeMockDeps(),
    );
    assertEquals(result?.status, 200);
    assertEquals(
      findSpan(spans, "swamp.serve.auth.device_start").status.code,
      SpanStatusCode.OK,
    );
  });
});

Deno.test("oauthPrincipalId: prefixes the OAuth subject with user:", () => {
  assertEquals(oauthPrincipalId("abc-123"), "user:abc-123");
});

Deno.test("handleDeviceAuth: an admitted login passes on the provider's user name and names the user", async () => {
  for (const admitted of [true, false]) {
    const sink = createCollectingSink();
    const emitter = new AuditEmitter([sink]);
    const learned: Record<string, string>[] = [];
    const deps = makeMockDeps({
      auditEmitter: emitter,
      getUserInfo: () =>
        Promise.resolve({
          sub: "user-1",
          email: "user@example.com",
          username: "user-one",
          collectives: ["team-a"],
          groups: [],
        }),
      checkAdmission: () => ({ admitted, reason: "test" }),
      onUsernamesResolved: (names) => learned.push({ ...names }),
    });
    await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    await emitter.flush();

    assertEquals(learned, admitted ? [{ "user-1": "user-one" }] : []);
    assertEquals(sink.events[0].principalId, "user-1");
    assertEquals(sink.events[0].initiatedBy, "user:user-one");
  }
});

Deno.test("handleDeviceAuth: a login without a provider username is named by its known name", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const learned: Record<string, string>[] = [];
  const deps = makeMockDeps({
    auditEmitter: emitter,
    resolvedUserNames: { "user-1": "configured-admin" },
    onUsernamesResolved: (names) => learned.push({ ...names }),
  });
  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "dev-123" }),
    deps,
  );
  await emitter.flush();

  assertEquals(learned, []);
  assertEquals(sink.events[0].initiatedBy, "user:configured-admin");
});

async function clientMintedBy(
  request: Request,
  routes?: Parameters<typeof handleDeviceAuth>[2],
): Promise<string | undefined> {
  let minted: string | undefined;
  await handleDeviceAuth(
    request,
    makeMockDeps({
      mintServerToken: (
        _principalId,
        _principalEmail,
        _collectives,
        _groups,
        _repoDir,
        _repoContext,
        _username,
        client,
      ) => {
        minted = client;
        return Promise.resolve("minted-token.secret");
      },
    }),
    routes,
  );
  return minted;
}

Deno.test("handleDeviceAuth: a CLI login mints direct:cli", async () => {
  assertEquals(
    await clientMintedBy(
      postRequest("/auth/device/token", { deviceCode: "code" }),
    ),
    "direct:cli",
  );
});

Deno.test("handleDeviceAuth: a route mints the client it was configured with", async () => {
  assertEquals(
    await clientMintedBy(
      postRequest("/auth/dashboard/device/token", { deviceCode: "code" }),
      {
        startPath: "/auth/dashboard/device",
        tokenPath: "/auth/dashboard/device/token",
        client: "direct:dashboard",
      },
    ),
    "direct:dashboard",
  );
});

Deno.test("handleDeviceAuth: a client in the sign-in request has no effect", async () => {
  assertEquals(
    await clientMintedBy(
      postRequest("/auth/device/token", {
        deviceCode: "code",
        client: "integration:ops-slack",
      }),
    ),
    "direct:cli",
  );
});

async function deniedLogin(
  overrides: Partial<DeviceAuthDeps>,
): Promise<{ detail?: string; logs: string[]; body: Record<string, unknown> }> {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "device-auth"],
        lowestLevel: "info",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const deps = makeMockDeps({
      auditEmitter: emitter,
      checkAdmission: () => ({
        admitted: false,
        reason: "user is not a member of any allowed collective (team-a)",
      }),
      ...overrides,
    });
    const result = await handleDeviceAuth(
      postRequest("/auth/device/token", { deviceCode: "dev-123" }),
      deps,
    );
    assertEquals(result?.status, 403);
    const body = await result!.json();
    await emitter.flush();
    return {
      detail: sink.events[0]?.detail,
      logs: records.map((r) => r.message.map(String).join("")),
      body,
    };
  } finally {
    await reset();
    await initializeLogging({});
  }
}

Deno.test("handleDeviceAuth: an admission denial logs and audits the collectives read, and hints at personal collectives", async () => {
  const { detail, logs, body } = await deniedLogin({
    getUserInfo: () =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        collectives: ["acme", "ops"],
        groups: [],
      }),
  });
  assertEquals(
    detail,
    "user is not a member of any allowed collective (team-a); collectives read from userinfo: acme, ops",
  );
  const denied = logs.find((l) => l.startsWith("Admission denied"));
  assert(denied !== undefined);
  assertStringIncludes(denied, "collectives read from userinfo: acme, ops");
  assertStringIncludes(denied, "personal collectives");
  assertStringIncludes(denied, "--allowed-users");
  assertEquals(body, {
    error: "Not admitted",
    reason: "user is not a member of any allowed collective (team-a)",
  });
});

Deno.test("handleDeviceAuth: an admission denial says when userinfo read no collectives or had no field", async () => {
  const empty = await deniedLogin({
    getUserInfo: () =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        collectives: [],
        groups: [],
      }),
  });
  assertStringIncludes(
    empty.detail ?? "",
    "; collectives read from userinfo: none",
  );
  const absent = await deniedLogin({
    getUserInfo: () =>
      Promise.resolve({
        sub: "user-1",
        email: "user@example.com",
        collectives: [],
        groups: [],
        collectivesFieldAbsent: true,
      }),
  });
  assertStringIncludes(
    absent.detail ?? "",
    "; userinfo has no collectives field",
  );
  assert(
    absent.logs.some((l) => l.includes("userinfo has no collectives field")),
  );
});

Deno.test("handleDeviceAuth: an allowed-users-only denial has no personal collective hint", async () => {
  const base = makeMockDeps();
  const { logs } = await deniedLogin({
    authConfig: { ...base.authConfig, allowedCollectives: [] },
    checkAdmission: () => ({
      admitted: false,
      reason: "user is not in the allowed-users list",
    }),
  });
  const denied = logs.find((l) => l.startsWith("Admission denied"));
  assert(denied !== undefined);
  assert(!denied.includes("personal collectives"));
});

Deno.test("createExchangeTokenMinter: refuses an OAuth identity with no email before it writes anything", async () => {
  const mint = createExchangeTokenMinter(
    "/nonexistent",
    {} as RepositoryContext,
  );
  await assertRejects(
    () =>
      mint({
        principalId: "user:sub-alice",
        email: null,
        username: "alice",
        collectives: [],
        groups: [],
        notAfter: "2099-01-01T00:00:00.000Z",
        oauthIdentity: true,
      }),
    Error,
    "needs an email",
  );
});

const DASHBOARD_ROUTES = {
  startPath: "/auth/dashboard/device",
  tokenPath: "/auth/dashboard/device/token",
  client: "direct:dashboard",
  onAuthenticated: () => Promise.resolve(new Response(null, { status: 204 })),
};

/** a provider that grants a device code once and refuses it after, as OAuth providers do */
function grantOnce(): Pick<DeviceAuthDeps, "pollForToken"> & { polls: number } {
  const state = {
    polls: 0,
    pollForToken: () => {
      state.polls++;
      return state.polls === 1
        ? Promise.resolve({ accessToken: "access", tokenType: "Bearer" })
        : Promise.reject(
          new DeviceGrantPollError(
            "unknown",
            "Token request failed: 400 invalid_grant",
          ),
        );
    },
  };
  return state;
}

Deno.test("handleDeviceAuth: a poll overlapping a slow sign-in for the same device code joins it instead of a 502", async () => {
  const provider = grantOnce();
  let mints = 0;
  let releaseMint!: () => void;
  const mintHeld = new Promise<void>((resolve) => releaseMint = resolve);
  const redemptions = countingRedemptions();
  const deps = makeMockDeps({
    pollForToken: provider.pollForToken,
    mintServerToken: async () => {
      mints++;
      await mintHeld;
      return "oauth-abc.secret";
    },
    redemptions,
  });
  const first = handleDeviceAuth(
    postRequest("/auth/dashboard/device/token", { deviceCode: "code" }),
    deps,
    DASHBOARD_ROUTES,
  );
  const second = handleDeviceAuth(
    postRequest("/auth/dashboard/device/token", { deviceCode: "code" }),
    deps,
    DASHBOARD_ROUTES,
  );
  await waitFor(() => mints === 1, "the first poll is minting");
  await waitFor(() => redemptions.entered === 2, "the second poll joined");
  releaseMint();
  const [a, b] = await Promise.all([first, second]);
  assertEquals([a?.status, b?.status], [204, 204]);
  assertEquals(provider.polls, 1);
  assertEquals(mints, 1);
});

Deno.test("handleDeviceAuth: a CLI poll repeated after its sign-in completed gets the same token and principal", async () => {
  const provider = grantOnce();
  const deps = makeMockDeps({
    pollForToken: provider.pollForToken,
    redemptions: createDeviceTokenRedemptions(),
  });
  const first = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    deps,
  );
  const repeat = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    deps,
  );
  assertEquals(repeat?.status, 200);
  assertEquals(await repeat?.json(), await first?.json());
  assertEquals(provider.polls, 1);
});

Deno.test("handleDeviceAuth: a dashboard sign-in is never replayed to the CLI route, which returns the token", async () => {
  const provider = grantOnce();
  const deps = makeMockDeps({
    pollForToken: provider.pollForToken,
    redemptions: createDeviceTokenRedemptions(),
  });
  const dashboard = await handleDeviceAuth(
    postRequest("/auth/dashboard/device/token", { deviceCode: "code" }),
    deps,
    DASHBOARD_ROUTES,
  );
  const cli = await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    deps,
  );
  assertEquals(dashboard?.status, 204);
  assertEquals(cli?.status, 502);
  assertEquals(provider.polls, 2);
});

Deno.test("handleDeviceAuth: a request sharing a sign-in is audited with its own address, and the login side effects run once", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  const redemptions = createDeviceTokenRedemptions();
  let stored = 0;
  const base = {
    pollForToken: grantOnce().pollForToken,
    storeAccessToken: () => {
      stored++;
      return Promise.resolve();
    },
    auditEmitter: emitter,
    redemptions,
  };
  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    makeMockDeps({ ...base, sourceIp: "10.0.0.1" }),
  );
  await handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    makeMockDeps({ ...base, sourceIp: "10.0.0.2" }),
  );
  await emitter.flush();
  const completed = sink.events.filter((e) =>
    e.action === "auth.login.completed"
  );
  assertEquals(completed.map((e) => e.sourceIp), ["10.0.0.1", "10.0.0.2"]);
  assertEquals(completed[0].detail, undefined);
  assertStringIncludes(completed[1].detail ?? "", "shared a sign-in");
  assertEquals(stored, 1);
});

/** counts requests that reached the redemption, which a joiner does at once */
function countingRedemptions(): DeviceTokenRedemptions & { entered: number } {
  const inner = createDeviceTokenRedemptions();
  const counting = {
    entered: 0,
    redeem: (...args: Parameters<DeviceTokenRedemptions["redeem"]>) => {
      counting.entered++;
      return inner.redeem(...args);
    },
  };
  return counting;
}

Deno.test("handleDeviceAuth: overlapping polls of an expired device code audit the expiry once", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  let releasePoll!: () => void;
  const pollHeld = new Promise<void>((resolve) => releasePoll = resolve);
  const redemptions = countingRedemptions();
  const deps = makeMockDeps({
    pollForToken: async () => {
      await pollHeld;
      throw new DeviceGrantPollError("expired_token", "expired");
    },
    auditEmitter: emitter,
    redemptions,
  });
  const first = handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    deps,
  );
  const second = handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    deps,
  );
  await waitFor(() => redemptions.entered === 2, "both polls reached redeem");
  releasePoll();
  const [a, b] = await Promise.all([first, second]);
  assertEquals([a?.status, b?.status], [410, 410]);
  await emitter.flush();
  assertEquals(
    sink.events.filter((e) => e.action === "auth.login.expired").length,
    1,
  );
});

Deno.test("handleDeviceAuth: a request sharing a refused sign-in is audited with its own address", async () => {
  const sink = createCollectingSink();
  const emitter = new AuditEmitter([sink]);
  let releasePoll!: () => void;
  const pollHeld = new Promise<void>((resolve) => releasePoll = resolve);
  const redemptions = countingRedemptions();
  const base = {
    pollForToken: async () => {
      await pollHeld;
      return { accessToken: "access", tokenType: "Bearer" };
    },
    checkAdmission: () => ({ admitted: false, reason: "not listed" }),
    auditEmitter: emitter,
    redemptions,
  };
  const first = handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    makeMockDeps({ ...base, sourceIp: "10.0.0.1" }),
  );
  const second = handleDeviceAuth(
    postRequest("/auth/device/token", { deviceCode: "code" }),
    makeMockDeps({ ...base, sourceIp: "10.0.0.2" }),
  );
  await waitFor(() => redemptions.entered === 2, "both polls reached redeem");
  releasePoll();
  const [a, b] = await Promise.all([first, second]);
  assertEquals([a?.status, b?.status], [403, 403]);
  await emitter.flush();
  const denied = sink.events.filter((e) => e.action === "auth.login.denied");
  assertEquals(denied.map((e) => e.sourceIp), ["10.0.0.1", "10.0.0.2"]);
});
