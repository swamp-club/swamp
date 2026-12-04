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

import { VaultUnavailableError } from "../domain/vaults/vault_unavailable_error.ts";
import {
  DashboardSessionCookie,
  PLAIN_DASHBOARD_SESSION_COOKIE as DASHBOARD_SESSION_COOKIE,
} from "./dashboard_session_cookie.ts";
import { assertEquals, assertRejects } from "@std/assert";
import {
  authenticateDashboardSession,
  authenticateServerToken,
  classifyRedeemError,
  extractDashboardSessionId,
  extractWebSocketToken,
  readServerTokenRecord,
  type ServerTokenAuthDeps,
  ServerTokenNotFoundError,
  setServerTokenRecordRefresh,
  setTokenRefusalNodeState,
  shouldInvalidateDashboardSession,
  splitServerToken,
} from "./token_auth.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  type ServerToken,
  serverTokenSecretFingerprint,
} from "../domain/models/access/server_token_model.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";
import { createTokenAdmissionChecker } from "./token_admission.ts";
import type { AdmissionLists } from "../domain/access/admission.ts";
import { MemberMembershipIndex } from "./member_membership_index.ts";
import type { DelegationRecord } from "../domain/models/access/delegation_model.ts";

Deno.test("splitServerToken: splits valid name.secret", () => {
  const result = splitServerToken("adam-token.abc123def456");
  assertEquals(result, { name: "adam-token", secret: "abc123def456" });
});

Deno.test("splitServerToken: returns null for no dot", () => {
  assertEquals(splitServerToken("no-dot-here"), null);
});

Deno.test("splitServerToken: returns null for leading dot", () => {
  assertEquals(splitServerToken(".leading-dot"), null);
});

Deno.test("splitServerToken: returns null for trailing dot", () => {
  assertEquals(splitServerToken("trailing-dot."), null);
});

Deno.test("splitServerToken: handles dots in secret", () => {
  const result = splitServerToken("my-token.secret.with.dots");
  assertEquals(result, { name: "my-token", secret: "secret.with.dots" });
});

Deno.test("splitServerToken: single-char name and secret", () => {
  const result = splitServerToken("a.b");
  assertEquals(result, { name: "a", secret: "b" });
});

function makeReq(
  url: string,
  headers?: Record<string, string>,
): Request {
  return new Request(url, { headers });
}

Deno.test("extractWebSocketToken: extracts from Authorization Bearer header", () => {
  const req = makeReq("http://localhost:4000/", {
    "authorization": "Bearer mytoken.secret123",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "mytoken.secret123", transport: "bearer" });
});

Deno.test("extractWebSocketToken: extracts from Sec-WebSocket-Protocol bearer.*", () => {
  const req = makeReq("http://localhost:4000/", {
    "sec-websocket-protocol": "bearer.mytoken.secret123",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, {
    token: "mytoken.secret123",
    transport: "subprotocol",
  });
});

Deno.test("extractWebSocketToken: Bearer scheme is case-insensitive", () => {
  const lower = makeReq("http://localhost:4000/", {
    "authorization": "bearer mytoken.secret123",
  });
  assertEquals(extractWebSocketToken(lower), {
    token: "mytoken.secret123",
    transport: "bearer",
  });

  const upper = makeReq("http://localhost:4000/", {
    "authorization": "BEARER mytoken.secret123",
  });
  assertEquals(extractWebSocketToken(upper), {
    token: "mytoken.secret123",
    transport: "bearer",
  });
});

Deno.test("extractWebSocketToken: extracts from query parameter", () => {
  const req = makeReq("http://localhost:4000/?token=mytoken.secret123");
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "mytoken.secret123", transport: "query" });
});

Deno.test("extractDashboardSessionId: extracts the dashboard session cookie", () => {
  const req = makeReq("http://localhost:4000/", {
    cookie: `${DASHBOARD_SESSION_COOKIE}=mytoken.secret123`,
  });
  assertEquals(
    extractDashboardSessionId(req, DASHBOARD_SESSION_COOKIE),
    "mytoken.secret123",
  );
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractDashboardSessionId: ignores an invalid dashboard session cookie", () => {
  const req = makeReq("http://localhost:4000/", {
    cookie: `${DASHBOARD_SESSION_COOKIE}=%E0%A4%A`,
  });
  assertEquals(extractDashboardSessionId(req, DASHBOARD_SESSION_COOKIE), null);
});

Deno.test("extractDashboardSessionId: rejects duplicate dashboard session cookies", () => {
  const req = makeReq("http://localhost:4000/", {
    cookie:
      `${DASHBOARD_SESSION_COOKIE}=first.secret; ${DASHBOARD_SESSION_COOKIE}=second.secret`,
  });
  assertEquals(extractDashboardSessionId(req, DASHBOARD_SESSION_COOKIE), null);
});

Deno.test("extractDashboardSessionId: reads only the cookie it is named, ignoring the plain one", () => {
  const cookie = DashboardSessionCookie.forAddress(
    "https://serve.example.test/w/data",
  );
  const req = makeReq("http://localhost:4000/", {
    cookie:
      `${DASHBOARD_SESSION_COOKIE}=root.secret; ${cookie.name}=data.secret`,
  });
  assertEquals(extractDashboardSessionId(req, cookie.name), "data.secret");
  const plainOnly = makeReq("http://localhost:4000/", {
    cookie: `${DASHBOARD_SESSION_COOKIE}=root.secret`,
  });
  assertEquals(extractDashboardSessionId(plainOnly, cookie.name), null);
});

Deno.test("extractWebSocketToken: returns null when no token present", () => {
  const req = makeReq("http://localhost:4000/");
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractWebSocketToken: Bearer takes priority over query param", () => {
  const req = makeReq("http://localhost:4000/?token=query.token", {
    "authorization": "Bearer header.token",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "header.token", transport: "bearer" });
});

Deno.test("extractWebSocketToken: Bearer takes priority over subprotocol", () => {
  const req = makeReq("http://localhost:4000/", {
    "authorization": "Bearer header.token",
    "sec-websocket-protocol": "bearer.sub.token",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "header.token", transport: "bearer" });
});

Deno.test("extractWebSocketToken: subprotocol takes priority over query param", () => {
  const req = makeReq("http://localhost:4000/?token=query.token", {
    "sec-websocket-protocol": "bearer.sub.token",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "sub.token", transport: "subprotocol" });
});

Deno.test("extractWebSocketToken: ignores malformed Bearer (no token after prefix)", () => {
  const req = makeReq("http://localhost:4000/", {
    "authorization": "Bearer ",
  });
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractWebSocketToken: ignores non-Bearer authorization header", () => {
  const req = makeReq("http://localhost:4000/", {
    "authorization": "Basic dXNlcjpwYXNz",
  });
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractWebSocketToken: ignores subprotocol without bearer. prefix", () => {
  const req = makeReq("http://localhost:4000/", {
    "sec-websocket-protocol": "graphql-ws, other-protocol",
  });
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractWebSocketToken: finds bearer.* among multiple subprotocols", () => {
  const req = makeReq("http://localhost:4000/", {
    "sec-websocket-protocol": "graphql-ws, bearer.mytoken.secret, other",
  });
  const result = extractWebSocketToken(req);
  assertEquals(result, { token: "mytoken.secret", transport: "subprotocol" });
});

Deno.test("extractWebSocketToken: ignores empty bearer. subprotocol", () => {
  const req = makeReq("http://localhost:4000/", {
    "sec-websocket-protocol": "bearer.",
  });
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("extractWebSocketToken: ignores empty query param", () => {
  const req = makeReq("http://localhost:4000/?token=");
  assertEquals(extractWebSocketToken(req), null);
});

Deno.test("classifyRedeemError: classifies expired token", () => {
  assertEquals(
    classifyRedeemError("Server token 'bot' has expired"),
    "expired",
  );
});

Deno.test("classifyRedeemError: classifies revoked token", () => {
  assertEquals(
    classifyRedeemError("Server token 'bot' has been revoked"),
    "revoked",
  );
});

Deno.test("classifyRedeemError: classifies secret mismatch", () => {
  assertEquals(
    classifyRedeemError("Server token 'bot' does not match"),
    "secret-mismatch",
  );
});

Deno.test("classifyRedeemError: classifies no definition", () => {
  assertEquals(
    classifyRedeemError("Server token 'bot' does not exist — mint it first"),
    "no-definition",
  );
});

Deno.test("classifyRedeemError: classifies invalid format", () => {
  assertEquals(
    classifyRedeemError("Invalid token format: expected <name>.<secret>"),
    "invalid-format",
  );
});

Deno.test("classifyRedeemError: an unavailable vault is a vault error whatever its provider said", () => {
  const error = VaultUnavailableError.loadFailed(
    "v",
    "@acme/kv",
    new Error("credential has expired and does not exist"),
  );
  assertEquals(classifyRedeemError(error.message), "vault-error");
});

Deno.test("classifyRedeemError: an unreadable vault file is a vault error whatever it is called", () => {
  const error = VaultUnavailableError.configUnreadable(
    "v",
    new Error("/repo/vaults/does not exist.yaml has expired"),
  );
  assertEquals(classifyRedeemError(error.message), "vault-error");
});

Deno.test("classifyRedeemError: classifies vault error", () => {
  assertEquals(
    classifyRedeemError(
      "Secret 'server-token-bot' not found in _token-secrets",
    ),
    "vault-error",
  );
  assertEquals(
    classifyRedeemError("Vault 'my-vault' not found"),
    "vault-error",
  );
});

Deno.test("classifyRedeemError: returns unknown for unrecognized errors", () => {
  assertEquals(
    classifyRedeemError("Something completely unexpected"),
    "unknown",
  );
});

function activeToken(overrides: Partial<ServerToken> = {}): ServerToken {
  return {
    name: "test-token",
    state: "active",
    principalId: "user:test-user",
    principalEmail: "test@example.com",
    collectives: ["engineering"],
    groups: ["developers"],
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "token-vault",
    secretKey: "server-token-test-token",
    ...overrides,
  };
}

function makeAuthDeps(
  overrides: Partial<ServerTokenAuthDeps> = {},
): ServerTokenAuthDeps {
  return {
    readToken: () => Promise.resolve(activeToken()),
    readSecret: () => Promise.resolve("secret-value"),
    ...overrides,
  };
}

const unusedRepoContext = {} as RepositoryContext;

function authenticateWithDeps(
  token: string,
  deps: ServerTokenAuthDeps,
  events?: AuditEvent[],
) {
  return authenticateServerToken(
    token,
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    events
      ? {
        emitter: { emit: (event) => events.push(event) },
        instanceId: "instance-1",
        sourceIp: "192.0.2.1",
        requestId: "request-1",
        ingress: "websocket:bearer",
      }
      : undefined,
    deps,
  );
}

Deno.test("authenticateServerToken: reads and validates a token without a model run", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps(),
  );

  assertEquals(result, {
    ok: true,
    principalId: "user:test-user",
    collectives: ["engineering"],
    groups: ["developers"],
    tokenName: "test-token",
    tokenCreatedAt: "2026-01-01T00:00:00.000Z",
    tokenExpiresAt: "2099-01-01T00:00:00.000Z",
  });
});

Deno.test("authenticateServerToken: reports the createdAt of the mint that authenticated", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(
          activeToken({ createdAt: "2026-05-05T05:05:05.000Z" }),
        ),
    }),
  );

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.tokenName, "test-token");
  assertEquals(result.tokenCreatedAt, "2026-05-05T05:05:05.000Z");
});

function fakeTokenRepoContext(
  definition: { id: string } | null,
  content: Uint8Array | null,
): RepositoryContext {
  return {
    definitionRepo: { findByName: () => Promise.resolve(definition) },
    unifiedDataRepo: { getContent: () => Promise.resolve(content) },
  } as unknown as RepositoryContext;
}

Deno.test("readServerTokenRecord: parses the stored token record", async () => {
  const token = activeToken();
  const record = await readServerTokenRecord(
    fakeTokenRepoContext(
      { id: "def-1" },
      new TextEncoder().encode(JSON.stringify(token)),
    ),
    "test-token",
  );
  assertEquals(record, token);
});

Deno.test("readServerTokenRecord: a missing definition does not exist", async () => {
  await assertRejects(
    () => readServerTokenRecord(fakeTokenRepoContext(null, null), "gone"),
    ServerTokenNotFoundError,
    "does not exist",
  );
});

Deno.test("readServerTokenRecord: a missing record does not exist", async () => {
  await assertRejects(
    () =>
      readServerTokenRecord(
        fakeTokenRepoContext({ id: "def-1" }, null),
        "gone",
      ),
    ServerTokenNotFoundError,
    "does not exist",
  );
});

Deno.test("authenticateDashboardSession: accepts the server-token mint that created the session", async () => {
  const token = activeToken();
  const repoContext = fakeTokenRepoContext(
    { id: "token-id" },
    new TextEncoder().encode(JSON.stringify(token)),
  );

  const result = await authenticateDashboardSession(
    {
      tokenName: token.name,
      tokenCreatedAt: token.createdAt,
    },
    repoContext,
    null,
  );

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.principalId, "user:test-user");
});

Deno.test("authenticateDashboardSession: rejects a session for a rotated token mint", async () => {
  const token = activeToken({ createdAt: "2026-02-01T00:00:00.000Z" });
  const repoContext = fakeTokenRepoContext(
    { id: "token-id" },
    new TextEncoder().encode(JSON.stringify(token)),
  );

  const result = await authenticateDashboardSession(
    {
      tokenName: token.name,
      tokenCreatedAt: "2026-01-01T00:00:00.000Z",
    },
    repoContext,
    null,
  );

  assertEquals(result, {
    ok: false,
    error: "Dashboard session references a rotated token",
    reason: "revoked",
  });
});

Deno.test("authenticateServerToken: applies the shared lifecycle validation", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(activeToken({ state: "revoked" })),
    }),
  );

  assertEquals(result, {
    ok: false,
    error: "Authentication failed",
    reason: "revoked",
  });
});

Deno.test("authenticateServerToken: rejects a mismatched secret", async () => {
  const result = await authenticateWithDeps(
    "test-token.wrong-secret",
    makeAuthDeps(),
  );

  assertEquals(result, {
    ok: false,
    error: "Authentication failed",
    reason: "secret-mismatch",
  });
});

for (
  const principalId of [
    "agent:swamp-resumer",
    "adam",
    "user:",
    "service:scheduler",
    "service:webhook",
  ]
) {
  Deno.test(`authenticateServerToken: rejects stored principal ${principalId} as invalid-principal without an audit event`, async () => {
    const events: AuditEvent[] = [];
    const result = await authenticateWithDeps(
      "test-token.secret-value",
      makeAuthDeps({
        readToken: () => Promise.resolve(activeToken({ principalId })),
      }),
      events,
    );

    assertEquals(result, {
      ok: false,
      error: "Authentication failed",
      reason: "invalid-principal",
    });
    assertEquals(events.length, 0);
  });
}

Deno.test("authenticateServerToken: checks the secret before the stored principal", async () => {
  const result = await authenticateWithDeps(
    "test-token.wrong-secret",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(activeToken({ principalId: "agent:swamp-resumer" })),
    }),
  );

  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.reason, "secret-mismatch");
});

Deno.test("authenticateServerToken: accepts a worker principal", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(activeToken({ principalId: "worker:runner-1" })),
    }),
  );

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.principalId, "worker:runner-1");
});

Deno.test("authenticateServerToken: emits a secret-free audit event after successful ingress", async () => {
  const events: AuditEvent[] = [];
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps(),
    events,
  );

  assertEquals(result.ok, true);
  assertEquals(events.length, 1);
  assertEquals(events[0].action, "auth.token.used");
  assertEquals(events[0].resourceName, "test-token");
  assertEquals(events[0].principalKind, "user");
  assertEquals(events[0].principalId, "test-user");
  assertEquals(events[0].initiatedBy, "user:test-user");
  assertEquals(events[0].sourceIp, "192.0.2.1");
  assertEquals(events[0].detail, "websocket:bearer");
  assertEquals(JSON.stringify(events[0]).includes("secret-value"), false);
});

Deno.test("authenticateServerToken: audits a worker token with its own principal kind", async () => {
  const events: AuditEvent[] = [];
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(activeToken({ principalId: "worker:runner-1" })),
    }),
    events,
  );

  assertEquals(result.ok, true);
  assertEquals(events.length, 1);
  assertEquals(events[0].action, "auth.token.used");
  assertEquals(events[0].principalKind, "worker");
  assertEquals(events[0].principalId, "runner-1");
  assertEquals(events[0].initiatedBy, "worker:runner-1");
});

Deno.test("authenticateServerToken: ignores audit-emitter errors", async () => {
  const result = await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    {
      emitter: {
        emit: () => {
          throw new Error("audit unavailable");
        },
      },
    },
    makeAuthDeps(),
  );

  assertEquals(result.ok, true);
});

Deno.test("authenticateServerToken: rejects token exceeding MAX_TOKEN_LENGTH", async () => {
  const longToken = "name." + "a".repeat(513);
  const result = await authenticateServerToken(
    longToken,
    "/tmp/nonexistent",
    {} as RepositoryContext,
    null,
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error, "Token exceeds maximum length");
    assertEquals(result.reason, "invalid-format");
  }
});

Deno.test("classifyRedeemError: classifies a record paired with another mint's secret", () => {
  assertEquals(
    classifyRedeemError(
      "Server token 'x' is inconsistent: its record and its secret come from different mints — rotate it",
    ),
    "mispaired-secret",
  );
});

Deno.test("authenticateServerToken: accepts a record whose fingerprint matches its secret", async () => {
  const secretFingerprint = await serverTokenSecretFingerprint("secret-value");
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(activeToken({ secretFingerprint })),
    }),
  );
  assertEquals(result.ok, true);
});

Deno.test("authenticateServerToken: rejects a credential that matches the vault but not the record's mint", async () => {
  // The vault holds mint B's secret; the record, and its principal, are A's.
  const events: AuditEvent[] = [];
  const result = await authenticateWithDeps(
    "test-token.secret-of-mint-b",
    makeAuthDeps({
      readToken: async () =>
        activeToken({
          principalId: "user:minter-a",
          secretFingerprint: await serverTokenSecretFingerprint(
            "secret-of-mint-a",
          ),
        }),
      readSecret: () => Promise.resolve("secret-of-mint-b"),
    }),
    events,
  );

  assertEquals(result, {
    ok: false,
    error: "Authentication failed",
    reason: "mispaired-secret",
  });
  assertEquals(events.length, 0);
});

Deno.test("authenticateServerToken: a wrong secret is a secret mismatch even when the record has a fingerprint", async () => {
  const result = await authenticateWithDeps(
    "test-token.wrong-secret",
    makeAuthDeps({
      readToken: async () =>
        activeToken({
          secretFingerprint: await serverTokenSecretFingerprint("secret-value"),
        }),
    }),
  );
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.reason, "secret-mismatch");
});

const oauthIdentity = { email: "alice@example.com", username: "alice" };

Deno.test("authenticateServerToken: carries the OAuth login identity into the result and its audit event (swamp-club#3076)", async () => {
  const events: AuditEvent[] = [];
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(
          activeToken({ principalId: "user:sub-collective", oauthIdentity }),
        ),
    }),
    events,
  );

  assertEquals(result.ok && result.oauthIdentity, oauthIdentity);
  assertEquals(events[0].principalId, "sub-collective");
  assertEquals(events[0].principalUsername, "alice");
  assertEquals(events[0].principalEmail, "alice@example.com");
});

Deno.test("authenticateServerToken: a manually minted token's principalEmail never becomes the audit email (swamp-club#3076)", async () => {
  for (const principalId of ["user:test-user", "worker:runner-1"]) {
    const events: AuditEvent[] = [];
    const result = await authenticateWithDeps(
      "test-token.secret-value",
      makeAuthDeps({
        readToken: () =>
          Promise.resolve(
            activeToken({ principalId, principalEmail: "typed@example.com" }),
          ),
      }),
      events,
    );

    assertEquals(result.ok && "oauthIdentity" in result, false);
    assertEquals("principalEmail" in events[0], false, principalId);
    assertEquals("principalUsername" in events[0], false, principalId);
  }
});

Deno.test("authenticateServerToken: the token-use event falls back to the configured user name (swamp-club#3076)", async () => {
  const events: AuditEvent[] = [];
  await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    {
      emitter: { emit: (event) => events.push(event) },
      resolvedUserNames: { "test-user": "configured-admin" },
    },
    makeAuthDeps(),
  );

  assertEquals(events[0].principalUsername, "configured-admin");
  assertEquals("principalEmail" in events[0], false);
});

Deno.test("authenticateDashboardSession: carries the OAuth login identity like a bearer token (swamp-club#3076)", async () => {
  const token = activeToken({ oauthIdentity });
  const repoContext = fakeTokenRepoContext(
    { id: "token-id" },
    new TextEncoder().encode(JSON.stringify(token)),
  );
  const events: AuditEvent[] = [];

  const result = await authenticateDashboardSession(
    { tokenName: token.name, tokenCreatedAt: token.createdAt },
    repoContext,
    null,
    { emitter: { emit: (event) => events.push(event) } },
  );

  assertEquals(result.ok && result.oauthIdentity, oauthIdentity);
  assertEquals(events[0].principalEmail, "alice@example.com");
  assertEquals(events[0].principalUsername, "alice");
});

Deno.test("authenticateServerToken: passes on the user name an OAuth login recorded on the token", async () => {
  const names: Record<string, string> = {};
  const events: AuditEvent[] = [];
  await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    {
      emitter: { emit: (event) => events.push(event) },
      resolvedUserNames: names,
      onUsernamesResolved: (learned) => Object.assign(names, learned),
    },
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(
          activeToken({ principalId: "user:sub-collective", oauthIdentity }),
        ),
    }),
  );

  assertEquals(names, { "sub-collective": "alice" });
  assertEquals(events[0].initiatedBy, "user:alice");
});

Deno.test("authenticateServerToken: a manually minted token passes on no user name", async () => {
  const learned: Record<string, string>[] = [];
  const result = await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    { onUsernamesResolved: (names) => learned.push({ ...names }) },
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(activeToken({ principalEmail: "typed@example.com" })),
    }),
  );

  assertEquals(result.ok, true);
  assertEquals(learned, []);
});

Deno.test("authenticateServerToken: the token-use event names a user whose name is known", async () => {
  const events: AuditEvent[] = [];
  await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    null,
    {
      emitter: { emit: (event) => events.push(event) },
      resolvedUserNames: { "test-user": "bob" },
    },
    makeAuthDeps(),
  );

  assertEquals(events[0].initiatedBy, "user:bob");
  assertEquals(events[0].principalId, "test-user");
});

Deno.test("authenticateDashboardSession: passes on the user name an OAuth login recorded on the token", async () => {
  const token = activeToken({
    principalId: "user:sub-collective",
    oauthIdentity,
  });
  const repoContext = fakeTokenRepoContext(
    { id: "token-id" },
    new TextEncoder().encode(JSON.stringify(token)),
  );
  const names: Record<string, string> = {};

  const result = await authenticateDashboardSession(
    { tokenName: token.name, tokenCreatedAt: token.createdAt },
    repoContext,
    null,
    { onUsernamesResolved: (learned) => Object.assign(names, learned) },
  );

  assertEquals(result.ok, true);
  assertEquals(names, { "sub-collective": "alice" });
});

async function fingerprintedToken(
  overrides: Partial<ServerToken> = {},
): Promise<ServerToken> {
  return activeToken({
    secretFingerprint: await serverTokenSecretFingerprint("secret-value"),
    ...overrides,
  });
}

/** a fresh repoDir per test, so no entry another test cached is found */
function cachingAuth(deps: ServerTokenAuthDeps) {
  const repoDir = `/tmp/token-cache-${crypto.randomUUID()}`;
  return (presented: string) =>
    authenticateServerToken(
      presented,
      repoDir,
      unusedRepoContext,
      null,
      undefined,
      deps,
    );
}

Deno.test("authenticateServerToken: a verified vault secret is read once for repeated requests", async () => {
  let reads = 0;
  const token = await fingerprintedToken();
  const auth = cachingAuth(makeAuthDeps({
    readToken: () => Promise.resolve(token),
    readSecret: () => {
      reads++;
      return Promise.resolve("secret-value");
    },
  }));
  for (let i = 0; i < 3; i++) {
    assertEquals((await auth("test-token.secret-value")).ok, true);
  }
  assertEquals(reads, 1);
});

Deno.test("authenticateServerToken: a cached secret never outlives revocation, which the record decides", async () => {
  let token = await fingerprintedToken();
  const auth = cachingAuth(makeAuthDeps({
    readToken: () => Promise.resolve(token),
  }));
  assertEquals((await auth("test-token.secret-value")).ok, true);
  token = { ...token, state: "revoked" };
  const refused = await auth("test-token.secret-value");
  assertEquals(refused.ok, false);
  if (!refused.ok) assertEquals(refused.reason, "revoked");
});

Deno.test("authenticateServerToken: a re-mint's new fingerprint reads the vault again and refuses the old secret", async () => {
  let reads = 0;
  let secret = "secret-value";
  let token = await fingerprintedToken();
  const auth = cachingAuth(makeAuthDeps({
    readToken: () => Promise.resolve(token),
    readSecret: () => {
      reads++;
      return Promise.resolve(secret);
    },
  }));
  assertEquals((await auth("test-token.secret-value")).ok, true);
  secret = "rotated-value";
  token = await fingerprintedToken({
    secretFingerprint: await serverTokenSecretFingerprint(secret),
  });
  assertEquals((await auth("test-token.secret-value")).ok, false);
  assertEquals((await auth("test-token.rotated-value")).ok, true);
  assertEquals(reads, 3);
});

Deno.test("authenticateServerToken: a wrong secret is refused against a cached one and caches nothing", async () => {
  let reads = 0;
  const token = await fingerprintedToken();
  const auth = cachingAuth(makeAuthDeps({
    readToken: () => Promise.resolve(token),
    readSecret: () => {
      reads++;
      return Promise.resolve("secret-value");
    },
  }));
  assertEquals((await auth("test-token.wrong-value")).ok, false);
  assertEquals((await auth("test-token.wrong-value")).ok, false);
  assertEquals(reads, 2);
  assertEquals((await auth("test-token.secret-value")).ok, true);
  const refused = await auth("test-token.wrong-value");
  assertEquals(refused.ok, false);
  // refused as the vault comparison refuses it, not as a mispaired mint
  if (!refused.ok) assertEquals(refused.reason, "secret-mismatch");
  assertEquals(reads, 3);
});

Deno.test("authenticateServerToken: a record without a fingerprint reads the vault on every request", async () => {
  let reads = 0;
  const auth = cachingAuth(makeAuthDeps({
    readSecret: () => {
      reads++;
      return Promise.resolve("secret-value");
    },
  }));
  assertEquals((await auth("test-token.secret-value")).ok, true);
  assertEquals((await auth("test-token.secret-value")).ok, true);
  assertEquals(reads, 2);
});

Deno.test("authenticateServerToken: a cached secret is read again after a minute", async () => {
  let reads = 0;
  let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
  const token = await fingerprintedToken();
  const auth = cachingAuth(makeAuthDeps({
    readToken: () => Promise.resolve(token),
    readSecret: () => {
      reads++;
      return Promise.resolve("secret-value");
    },
    now: () => nowMs,
  }));
  assertEquals((await auth("test-token.secret-value")).ok, true);
  nowMs += 59_999;
  assertEquals((await auth("test-token.secret-value")).ok, true);
  assertEquals(reads, 1);
  nowMs += 1;
  assertEquals((await auth("test-token.secret-value")).ok, true);
  assertEquals(reads, 2);
});

async function capturingTokenAuthLogs(
  fn: () => Promise<void>,
): Promise<LogRecord[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      {
        category: ["serve", "token-auth"],
        lowestLevel: "info",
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
  return records;
}

Deno.test("authenticateServerToken: a refusal log names the reason and the node's uptime, readiness, role and catch-up", async () => {
  const catchUp = { live: true, applied: 41, lastAskedLeaderHead: 44 };
  setTokenRefusalNodeState(() => ({
    uptimeSeconds: 21,
    ready: true,
    role: "follower",
    catchUp,
  }));
  try {
    const records = await capturingTokenAuthLogs(async () => {
      await authenticateWithDeps(
        "missing-token.secret",
        makeAuthDeps({
          readToken: () =>
            Promise.reject(new ServerTokenNotFoundError("missing-token")),
        }),
      );
    });
    const refusal = records.find((record) =>
      record.rawMessage.toString().startsWith("Token authentication failed")
    );
    assertEquals(refusal?.properties.reason, "no-definition");
    assertEquals(refusal?.properties.node, {
      uptimeSeconds: 21,
      ready: true,
      role: "follower",
      catchUp,
    });
    assertEquals(
      JSON.stringify(refusal?.properties).includes('secret"'),
      false,
    );
  } finally {
    setTokenRefusalNodeState(undefined);
  }
});

Deno.test("authenticateServerToken: a refusal log without serve's node state still logs the reason", async () => {
  const records = await capturingTokenAuthLogs(async () => {
    await authenticateWithDeps("test-token.wrong-secret", makeAuthDeps());
  });
  const refusal = records.find((record) =>
    record.rawMessage.toString().startsWith("Token authentication failed")
  );
  assertEquals(refusal?.properties.reason, "secret-mismatch");
  assertEquals(refusal?.properties.node, null);
});

Deno.test("authenticateServerToken: returns the client the token records", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve({
          ...activeToken(),
          client: "integration:ops-slack",
        }),
    }),
  );
  assertEquals(result.ok && result.client, "integration:ops-slack");
});

Deno.test("authenticateServerToken: a token from before clients authenticates with none", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps(),
  );
  assertEquals(result.ok, true);
  assertEquals("client" in result, false);
});

Deno.test("authenticateServerToken: a malformed client is refused, not passed on", async () => {
  for (
    const client of ["cli", "direct:ops-slack", "agent:cli", "integration:"]
  ) {
    const events: AuditEvent[] = [];
    const result = await authenticateWithDeps(
      "test-token.secret-value",
      makeAuthDeps({
        readToken: () => Promise.resolve({ ...activeToken(), client }),
      }),
      events,
    );
    assertEquals(
      result,
      { ok: false, error: "Authentication failed", reason: "invalid-client" },
      client,
    );
    assertEquals(events, []);
  }
});

Deno.test("authenticateServerToken: the token-use audit event names the client", async () => {
  const events: AuditEvent[] = [];
  await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve({ ...activeToken(), client: "direct:cli" }),
    }),
    events,
  );
  assertEquals(events[0].client, "direct:cli");
});

Deno.test("authenticateDashboardSession: returns the client its token records, and refuses a malformed one", async () => {
  const session = (client: string) => {
    const token = activeToken({ client });
    return authenticateDashboardSession(
      { tokenName: token.name, tokenCreatedAt: token.createdAt },
      fakeTokenRepoContext(
        { id: "token-id" },
        new TextEncoder().encode(JSON.stringify(token)),
      ),
      null,
    );
  };
  const accepted = await session("direct:dashboard");
  assertEquals(accepted.ok && accepted.client, "direct:dashboard");
  const refused = await session("direct:nonsense");
  assertEquals(
    !refused.ok && refused.reason,
    "invalid-client",
  );
});

function admissionOf(
  lists: () => AdmissionLists,
  hasStoredLogin: () => Promise<boolean> = () => Promise.resolve(false),
) {
  return createTokenAdmissionChecker({ lists, hasStoredLogin });
}

const lookupDown = () => Promise.reject(new Error("store unreachable"));

const ADMITS_ALICE = { allowedCollectives: [], allowedUsers: ["sub-alice"] };
const ADMITS_NOBODY_LISTED = {
  allowedCollectives: ["other"],
  allowedUsers: ["sub-bob"],
};
const loginToken = activeToken({
  principalId: "user:sub-alice",
  collectives: [],
  oauthIdentity,
});

Deno.test("authenticateServerToken: a removed person's login token is refused, audited, and works again once re-admitted", async () => {
  let lists: AdmissionLists = ADMITS_NOBODY_LISTED;
  const events: AuditEvent[] = [];
  const authenticate = () =>
    authenticateServerToken(
      "test-token.secret-value",
      "/tmp/nonexistent",
      unusedRepoContext,
      admissionOf(() => lists),
      { emitter: { emit: (event) => events.push(event) } },
      makeAuthDeps({ readToken: () => Promise.resolve(loginToken) }),
    );

  const refused = await authenticate();
  assertEquals(refused, {
    ok: false,
    error: "Authentication failed",
    reason: "not-admitted",
  });
  assertEquals(events.map((e) => [e.action, e.outcome]), [
    ["auth.token.not_admitted", "denied"],
  ]);

  lists = ADMITS_ALICE;
  assertEquals((await authenticate()).ok, true);
});

Deno.test("authenticateServerToken: a manually minted token is outside admission", async () => {
  const result = await authenticateServerToken(
    "test-token.secret-value",
    "/tmp/nonexistent",
    unusedRepoContext,
    admissionOf(() => ADMITS_NOBODY_LISTED),
    undefined,
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(activeToken({ principalId: "user:sub-alice" })),
    }),
  );
  assertEquals(result.ok, true);
});

Deno.test("authenticateDashboardSession: a removed person's session is refused without being invalidated", async () => {
  const repoContext = fakeTokenRepoContext(
    { id: "token-id" },
    new TextEncoder().encode(JSON.stringify(loginToken)),
  );
  const result = await authenticateDashboardSession(
    { tokenName: loginToken.name, tokenCreatedAt: loginToken.createdAt },
    repoContext,
    admissionOf(() => ADMITS_NOBODY_LISTED),
  );
  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.reason, "not-admitted");
  assertEquals(shouldInvalidateDashboardSession(result.reason), false);
});

Deno.test("authenticateServerToken: a token serve cannot classify is refused as vault-error, unaudited, until the lookup answers", async () => {
  let lookup: () => Promise<boolean> = lookupDown;
  const events: AuditEvent[] = [];
  const admission = admissionOf(() => ADMITS_ALICE, () => lookup());
  const authenticate = () =>
    authenticateServerToken(
      "test-token.secret-value",
      "/tmp/nonexistent",
      unusedRepoContext,
      admission,
      { emitter: { emit: (event) => events.push(event) } },
      makeAuthDeps({
        readToken: () =>
          Promise.resolve(activeToken({ principalId: "user:sub-alice" })),
      }),
    );

  assertEquals(await authenticate(), {
    ok: false,
    error: "Authentication failed",
    reason: "vault-error",
  });
  assertEquals(
    events.some((e) => e.action === "auth.token.not_admitted"),
    false,
  );

  lookup = () => Promise.resolve(false);
  assertEquals((await authenticate()).ok, true);
});

Deno.test("authenticateDashboardSession: a session serve cannot classify is refused without being invalidated", async () => {
  const minted = activeToken({ principalId: "user:sub-alice" });
  const result = await authenticateDashboardSession(
    { tokenName: minted.name, tokenCreatedAt: minted.createdAt },
    fakeTokenRepoContext(
      { id: "token-id" },
      new TextEncoder().encode(JSON.stringify(minted)),
    ),
    admissionOf(() => ADMITS_ALICE, lookupDown),
  );
  assertEquals(result.ok, false);
  if (result.ok) return;
  assertEquals(result.reason, "vault-error");
  assertEquals(shouldInvalidateDashboardSession(result.reason), false);
});

Deno.test("authenticateServerToken: a cache holding another mint's record takes the datastore's paired one and authenticates", async () => {
  let current = activeToken({
    principalId: "user:minter-a",
    secretFingerprint: await serverTokenSecretFingerprint("secret-of-mint-a"),
  });
  const refreshed: string[] = [];
  setServerTokenRecordRefresh(async (name, secret) => {
    refreshed.push(name);
    current = activeToken({
      principalId: "user:minter-b",
      secretFingerprint: await serverTokenSecretFingerprint(secret),
    });
    return true;
  });
  try {
    const result = await authenticateWithDeps(
      "test-token.secret-of-mint-b",
      makeAuthDeps({
        readToken: () => Promise.resolve(current),
        readSecret: () => Promise.resolve("secret-of-mint-b"),
      }),
    );
    assertEquals(result.ok, true);
    assertEquals(refreshed, ["test-token"]);
  } finally {
    setServerTokenRecordRefresh(undefined);
  }
});

Deno.test("authenticateServerToken: a refresh that finds nothing better, or fails, still refuses the mismatch", async () => {
  for (
    const refresh of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error("bucket unreachable")),
    ]
  ) {
    setServerTokenRecordRefresh(refresh);
    try {
      const result = await authenticateWithDeps(
        "test-token.secret-of-mint-b",
        makeAuthDeps({
          readToken: async () =>
            activeToken({
              secretFingerprint: await serverTokenSecretFingerprint(
                "secret-of-mint-a",
              ),
            }),
          readSecret: () => Promise.resolve("secret-of-mint-b"),
        }),
      );
      assertEquals(result.ok, false);
      assertEquals(
        (result as { reason?: string }).reason,
        "mispaired-secret",
      );
    } finally {
      setServerTokenRecordRefresh(undefined);
    }
  }
});

Deno.test("authenticateServerToken: an unknown name is refused without any vault call", async () => {
  let vaultCalls = 0;
  const unknown = await authenticateWithDeps(
    "probed-name.some-secret",
    makeAuthDeps({
      readToken: (name) => Promise.reject(new ServerTokenNotFoundError(name)),
      readSecret: () => {
        vaultCalls++;
        return Promise.resolve("secret-value");
      },
    }),
  );
  assertEquals(unknown.ok, false);
  if (!unknown.ok) assertEquals(unknown.reason, "no-definition");
  assertEquals(vaultCalls, 0);
});

const loginIdentity = { email: "member@example.com", username: "member" };

function borrowingIndex(
  tokens: ServerToken[],
  links: DelegationRecord[] = [],
): MemberMembershipIndex {
  return new MemberMembershipIndex({
    readTokens: (principalId) =>
      Promise.resolve(tokens.filter((t) => t.principalId === principalId)),
    links: () => links,
    isStanding: () => true,
  });
}

function mintedToken(overrides: Partial<ServerToken> = {}): ServerToken {
  return activeToken({
    client: "direct:token",
    collectives: [],
    groups: [],
    ...overrides,
  });
}

Deno.test("authenticateServerToken: a token minted for a member borrows the collectives and groups of the member's live login", async () => {
  const login = activeToken({
    name: "login",
    client: "direct:cli",
    oauthIdentity: loginIdentity,
    collectives: ["acme"],
    groups: ["approvers"],
  });
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(mintedToken()),
      memberships: borrowingIndex([login]),
    }),
  );
  assertEquals(result.ok && result.collectives, ["acme"]);
  assertEquals(result.ok && result.groups, ["approvers"]);
});

Deno.test("authenticateServerToken: a minted token carries nothing when its member has no live sign-in, even what the record holds", async () => {
  const ended = activeToken({
    name: "login",
    client: "direct:cli",
    oauthIdentity: loginIdentity,
    state: "revoked",
    revokedAt: "2026-02-01T00:00:00.000Z",
    collectives: ["acme"],
  });
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(mintedToken({ collectives: ["stale"] })),
      memberships: borrowingIndex([ended]),
    }),
  );
  assertEquals(result.ok && result.collectives, []);
  assertEquals(result.ok && result.groups, []);
});

Deno.test("authenticateServerToken: a minted token carries nothing when serve cannot read its member's sign-ins", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(mintedToken()),
      memberships: new MemberMembershipIndex({
        readTokens: () => Promise.reject(new Error("datastore unavailable")),
        links: () => [],
        isStanding: () => true,
      }),
    }),
  );
  assertEquals(result.ok, true);
  assertEquals(result.ok && result.collectives, []);
});

Deno.test("authenticateServerToken: a login token keeps its own memberships beside an index", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({
      readToken: () =>
        Promise.resolve(
          activeToken({ client: "direct:cli", oauthIdentity: loginIdentity }),
        ),
      memberships: borrowingIndex([]),
    }),
  );
  assertEquals(result.ok && result.collectives, ["engineering"]);
  assertEquals(result.ok && result.groups, ["developers"]);
});

Deno.test("authenticateServerToken: a minted token keeps its record's memberships where no index is registered, as in token mode", async () => {
  const result = await authenticateWithDeps(
    "test-token.secret-value",
    makeAuthDeps({ readToken: () => Promise.resolve(mintedToken()) }),
  );
  assertEquals(result.ok && result.collectives, []);
});

Deno.test("authenticateServerToken: a login token from before oauthIdentity keeps its own memberships", async () => {
  const result = await authenticateWithDeps(
    "oauth-1a2b3c4d.secret-value",
    makeAuthDeps({
      readToken: () => Promise.resolve(activeToken({ name: "oauth-1a2b3c4d" })),
      memberships: borrowingIndex([]),
    }),
  );
  assertEquals(result.ok && result.collectives, ["engineering"]);
  assertEquals(result.ok && result.groups, ["developers"]);
});
