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

import "../src/domain/models/models.ts";
import { walk } from "@std/fs/walk";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import { DelegationDirectory } from "../src/domain/access/delegation_directory.ts";
import { IntegrationDirectory } from "../src/domain/access/integration_directory.ts";
import { pkceS256Challenge } from "../src/domain/access/delegation.ts";
import { McpOAuthClientPolicy } from "../src/domain/access/mcp_oauth_client_policy.ts";
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import { createDelegationAuditor } from "../src/serve/delegation_audit.ts";
import type { DelegationCapability } from "../src/serve/delegation_capability_check.ts";
import { DelegationLinkService } from "../src/serve/delegation_link_service.ts";
import type { DelegationRouteDeps } from "../src/serve/delegation_routes.ts";
import { DelegationStore } from "../src/serve/delegation_store.ts";
import {
  bindAuthenticatedConnection,
  type ConnectionContext,
  linkedInitiator,
} from "../src/serve/handlers/shared.ts";
import { createRecordLock } from "../src/serve/deps.ts";
import { IntegrationStore } from "../src/serve/integration_store.ts";
import type { FollowerGate } from "../src/serve/follower_requests.ts";
import type { ForwardOptions, LeaderLink } from "../src/serve/leader_link.ts";
import { createMcpRoute } from "../src/serve/mcp/mcp_route.ts";
import {
  createMcpOAuthRoute,
  type McpOAuthRoute,
} from "../src/serve/mcp/oauth/oauth_route.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import { ServeLinkClient } from "../src/serve/serve_link_client.ts";
import { authenticateServerToken } from "../src/serve/token_auth.ts";
import { MockClub } from "./delegation_link_harness.ts";
import {
  createServeCtx,
  grant,
  saveModel,
  saveWorkflow,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const ISSUER = "http://serve.test";
const RESOURCE = `${ISSUER}/mcp`;
const LOCAL_REDIRECT = "http://127.0.0.1:6274/oauth/callback";
const VERIFIER = "z".repeat(50);
const CLAUDE_CODE_DOC = "https://claude.ai/oauth/claude-code-client-metadata";
const CLAUDE_AI_DOC = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_AI_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const ANTIGRAVITY_DOC = "https://antigravity.google/oauth/client-metadata.json";
const ANTIGRAVITY_CALLBACK = "https://antigravity.google/oauth-callback";
const OWN_GEMINI = "https://oauth-redirect.googleusercontent.com/r/own-partner";
const OWN_CONNECTOR = "https://chatgpt.com/connector/oauth/own-connector";
const LISTED = [
  { builtin: "claude" },
  { builtin: "claude-code" },
  { builtin: "codex" },
  { builtin: "antigravity" },
  { builtin: "chatgpt", "redirect-uris": [OWN_CONNECTOR] },
  { builtin: "gemini", "redirect-uris": [OWN_GEMINI] },
  { builtin: "local" },
];
const connectorOf = (doc: string) =>
  /^https:\/\/chatgpt\.com\/oauth\/([^/]+)\/client\.json$/.exec(doc)?.[1] ??
    null;
const listedPolicy = (more: Record<string, unknown> = {}) =>
  McpOAuthClientPolicy.parse({ clients: LISTED, ...more });

interface Rig {
  repo: ServeRepo;
  club: MockClub;
  oauth: McpOAuthRoute;
  store: DelegationStore;
  integrationStore: IntegrationStore;
  delegations: DelegationDirectory;
  integrations: IntegrationDirectory;
  service: DelegationLinkService;
  clock: { offsetMs: number };
  policy: { current: McpOAuthClientPolicy };
  team: { capability: DelegationCapability };
  audit: AuditEvent[];
  fetched: string[];
  /** lets the link service see swamp-club's answer now */
  pass: () => Promise<void>;
  send: (
    method: string,
    path: string,
    init?: { body?: string; headers?: Record<string, string>; ip?: string },
  ) => Promise<Response>;
  mcp: (token: string | undefined) => Promise<Response>;
  authenticate: (token: string, audience?: string) => ReturnType<
    typeof authenticateServerToken
  >;
}

async function withRig(
  fn: (rig: Rig) => Promise<void>,
  options: {
    links?: Partial<DelegationRouteDeps>;
    /** what the OAuth server sees of the directory, to play a lagging or unloaded copy */
    directoryView?: (
      directory: DelegationDirectory,
    ) => DelegationRouteDeps["directory"];
    grantPattern?: string;
  } = {},
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "m");
    await saveWorkflow(repo, "deploy", model);
    await saveWorkflow(repo, "secret", model);
    const club = new MockClub();
    const clock = { offsetMs: 0 };
    const now = () => Date.now() + clock.offsetMs;
    const integrations = new IntegrationDirectory(
      repo.repoContext.unifiedDataRepo,
      { eventBus: repo.repoContext.eventBus },
    );
    await integrations.reload();
    const delegations = new DelegationDirectory(
      repo.repoContext.unifiedDataRepo,
    );
    await delegations.reload();
    const lock = createRecordLock(
      repo.repoDir,
      repo.repoContext,
      repo.datastoreConfig,
      undefined,
      undefined,
    );
    const store = new DelegationStore({
      repoDir: repo.repoDir,
      repoContext: repo.repoContext,
      lock,
      directory: delegations,
    });
    const integrationStore = new IntegrationStore({
      repoDir: repo.repoDir,
      repoContext: repo.repoContext,
      lock,
      directory: integrations,
    });
    const client = new ServeLinkClient({
      baseUrl: club.url,
      clientId: "serve-client",
      clientSecret: "serve-secret",
    });
    const audit: AuditEvent[] = [];
    const auditor = createDelegationAuditor({
      auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
      instanceId: "i1",
    });
    const team = { capability: { ok: true } as DelegationCapability };
    const links: DelegationRouteDeps = {
      integrations,
      directory: options.directoryView?.(delegations) ?? delegations,
      store,
      client: () => client,
      capability: () => Promise.resolve(team.capability),
      audit: auditor,
      admission: null,
      now,
      ...options.links,
    };
    const service = new DelegationLinkService({
      now: () => now() + 120_000,
      store,
      directory: delegations,
      integrations,
      client: () => client,
      admission: { allowedCollectives: ["skunk-ape"], allowedUsers: [] },
      isLeader: () => true,
      audit: auditor,
    });
    const policy = { current: listedPolicy() };
    const fetched: string[] = [];
    const oauth = createMcpOAuthRoute({
      enabled: () => true,
      policy: () => policy.current,
      baseUrl: () => ({
        trustProxy: true,
        tlsEnabled: false,
        bindHost: "0.0.0.0",
        trustedHosts: ["serve.test", "mcp.example.com"],
      }),
      links,
      integrationStore,
      advance: (id) => service.advance(id),
      audit: {
        emitter: { emit: (event: AuditEvent) => audit.push(event) },
        instanceId: "i1",
      },
      fetch: (input) => {
        const url = String(input);
        fetched.push(url);
        return Promise.resolve(Response.json({
          client_id: url,
          client_name: "Claude Code",
          redirect_uris: url === CLAUDE_AI_DOC
            ? [CLAUDE_AI_CALLBACK]
            : url === ANTIGRAVITY_DOC
            ? [ANTIGRAVITY_CALLBACK]
            : connectorOf(url) !== null
            ? [`https://chatgpt.com/connector/oauth/${connectorOf(url)}`]
            : ["http://localhost/callback"],
          token_endpoint_auth_method: "none",
        }));
      },
    });
    const authenticate = (token: string, audience?: string) =>
      authenticateServerToken(
        token,
        repo.repoDir,
        repo.repoContext,
        null,
        {
          emitter: { emit: (event: AuditEvent) => audit.push(event) },
          ingress: "mcp",
          ...(audience !== undefined ? { audience } : {}),
          oauthClientAllowed: (id, signedIn) =>
            policy.current.admitsSignIn(id, signedIn),
        },
        {
          readToken: () => Promise.reject(new Error("no server tokens")),
          readSecret: () => Promise.reject(new Error("no secrets")),
          delegations,
          now,
        },
      );
    const ctx = createServeCtx(repo, [
      grant({
        subject: { kind: "user", name: "person-1" },
        actions: ["read"],
        resource: {
          kind: "workflow",
          pattern: options.grantPattern ?? "deploy",
        },
      }),
    ], { integrations, delegations, authMode: "oauth" });
    const mcpRoute = createMcpRoute({
      ctx,
      enabled: () => true,
      oauthBase: (req) => oauth.base(req),
      authenticate: (token, _ip, audience) => authenticate(token, audience),
      origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
      readHealth: () => Promise.resolve({}),
    });
    const send: Rig["send"] = async (method, path, init = {}) => {
      const req = new Request(`${ISSUER}${path}`, {
        method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
      const answer = await oauth.handle(req, init.ip ?? "10.0.0.1");
      if (answer === null) throw new Error(`no OAuth answer for ${path}`);
      return answer;
    };
    const mcp = (token: string | undefined) =>
      mcpRoute.handle(
        new Request(RESOURCE, {
          method: "POST",
          headers: {
            ...(token !== undefined
              ? { authorization: `Bearer ${token}` }
              : {}),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "workflow_search", arguments: {} },
          }),
        }),
        "10.0.0.1",
      );
    try {
      await fn({
        repo,
        club,
        oauth,
        store,
        integrationStore,
        delegations,
        integrations,
        service,
        clock,
        policy,
        team,
        audit,
        fetched,
        pass: () => service.tick(),
        send,
        mcp,
        authenticate,
      });
    } finally {
      await service.stop();
      await delegations.dispose();
      await integrations.dispose();
      await club.close();
    }
  });
}

function authorizePath(
  clientId: string,
  overrides: Record<string, string | null> = {},
  redirect = LOCAL_REDIRECT,
  challenge?: string,
): string {
  const params: Record<string, string | null> = {
    client_id: clientId,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge ?? null,
    code_challenge_method: "S256",
    state: "state-1",
    resource: RESOURCE,
    scope: "mcp offline_access",
    ...overrides,
  };
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) q.set(key, value);
  }
  return `/oauth/authorize?${q}`;
}

async function register(rig: Rig, redirects = [LOCAL_REDIRECT]) {
  return await rig.send("POST", "/oauth/register", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: redirects,
      client_name: "Inspector",
    }),
  });
}

function form(params: Record<string, string>) {
  return {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  };
}

async function signIn(
  rig: Rig,
  clientId?: string,
  redirect = LOCAL_REDIRECT,
): Promise<
  { clientId: string; cookie: string; requestId: string; page: string }
> {
  const id = clientId ??
    (await (await register(rig)).json() as { client_id: string }).client_id;
  const page = await rig.send(
    "GET",
    authorizePath(id, {}, redirect, await pkceS256Challenge(VERIFIER)),
  );
  const html = await page.text();
  assertEquals(page.status, 200, html);
  const setCookie = page.headers.get("set-cookie") ?? "";
  assertStringIncludes(setCookie, "HttpOnly; SameSite=Lax");
  const cookie = setCookie.split(";")[0]!;
  assertMatch(cookie, /^swamp-mcp-sign-in-[0-9a-f-]{36}=[0-9a-f]{64}$/);
  return {
    clientId: id,
    cookie,
    requestId: `request-${rig.club.starts}`,
    page: html,
  };
}

/** swamp-club's redirect back, as the browser that carries `cookie` follows it */
function visitReturn(
  rig: Rig,
  returnUrl: string,
  cookie?: string,
): Promise<Response> {
  const url = new URL(returnUrl);
  return rig.send("GET", `${url.pathname}${url.search}`, {
    headers: cookie !== undefined ? { cookie } : {},
  });
}

async function approve(
  rig: Rig,
  started: { cookie: string; requestId: string },
): Promise<string> {
  const back = await visitReturn(
    rig,
    rig.club.approveReturn(started.requestId),
    started.cookie,
  );
  const location = back.headers.get("location");
  assertEquals(back.status, 302, location ?? await back.text());
  return location!;
}

async function approveAndExchange(
  rig: Rig,
  started: { clientId: string; cookie: string; requestId: string },
  redirect = LOCAL_REDIRECT,
) {
  const back = new URL(await approve(rig, started));
  assertEquals(`${back.origin}${back.pathname}`, redirect);
  assertEquals(back.searchParams.get("state"), "state-1");
  assertEquals(back.searchParams.get("iss"), ISSUER);
  const code = back.searchParams.get("code")!;
  const token = await rig.send(
    "POST",
    "/oauth/token",
    form({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: redirect,
      client_id: started.clientId,
      resource: RESOURCE,
    }),
  );
  const body = await token.json() as Record<string, string | number>;
  assertEquals(token.status, 200, JSON.stringify(body));
  assertEquals(token.headers.get("cache-control"), "no-store");
  return {
    code,
    access: body.access_token as string,
    refresh: body.refresh_token as string,
    body,
  };
}

async function toolNames(response: Response): Promise<string[]> {
  assertEquals(response.status, 200);
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(data === undefined ? text : data.slice(6));
  return (rpc.result.structuredContent.results as { name: string }[]).map((w) =>
    w.name
  );
}

Deno.test("mcp oauth: discovery, registration, consent and token exchange, then a tool call as the member", async () => {
  await withRig(async (rig) => {
    const challenge = await rig.mcp(undefined);
    assertEquals(challenge.status, 401);
    assertEquals(
      challenge.headers.get("www-authenticate"),
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
    );
    const prm = await (await rig.send(
      "GET",
      "/.well-known/oauth-protected-resource/mcp",
    )).json();
    assertEquals(prm.resource, RESOURCE);
    assertEquals(prm.authorization_servers, [ISSUER]);
    const as = await (await rig.send(
      "GET",
      "/.well-known/oauth-authorization-server",
    )).json();
    assertEquals(as.issuer, ISSUER);
    assertEquals(as.code_challenge_methods_supported, ["S256"]);
    assert(as.token_endpoint_auth_methods_supported.includes("none"));
    assertEquals(as.client_id_metadata_document_supported, true);
    assertEquals(as.authorization_response_iss_parameter_supported, true);

    const started = await signIn(rig);
    assertMatch(started.clientId, /^local\./);
    assertStringIncludes(started.page, "A local MCP client");
    assertStringIncludes(started.page, "workflow:*");
    assertStringIncludes(started.page, "runs on your own computer");
    const created = await rig.integrationStore.read("mcp-local");
    assertEquals(created?.mcpOAuthEntry, "local");
    assertStringIncludes(started.page, "Continue to swamp-club");
    assertEquals(
      rig.club.returnTo.get(started.requestId),
      `${ISSUER}/oauth/consent/return`,
    );

    const tokens = await approveAndExchange(rig, started);
    assertEquals(tokens.body.token_type, "Bearer");
    assertEquals(tokens.body.scope, "mcp");
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);

    const issued = rig.audit.find((e) =>
      e.action === "delegation.oauth_tokens_issued"
    );
    assertEquals(issued?.client, "integration:mcp-local");
    assertEquals(issued?.principalId, "person-1");
    assertStringIncludes(issued?.detail ?? "", `client_id=${started.clientId}`);
  });
});

Deno.test("mcp oauth: an AI app that signed in never counts as an app that the person linked, not even beside /mcp", async () => {
  await withRig(async (rig) => {
    const tokens = await approveAndExchange(rig, await signIn(rig));
    const auth = await rig.authenticate(tokens.access, RESOURCE);
    assert(auth.ok && auth.delegation !== undefined);
    const socket = new EventTarget() as WebSocket;
    bindAuthenticatedConnection(socket, auth);
    // stops the timer that would close it when the token runs out
    socket.dispatchEvent(new Event("close"));
    const linkedIn = (directory: Pick<Rig["delegations"], "recordOf">) =>
      linkedInitiator(socket, { kind: "user", id: "person-1" }, {
        authConfig: { mode: "oauth" },
        delegationDirectory: {
          standingOf: (id: string) => rig.delegations.standingOf(id),
          ...directory,
        },
        integrationDirectory: { standingOf: () => ({ kind: "active" }) },
      } as unknown as ConnectionContext, {});
    const recordOf = (id: string) => rig.delegations.recordOf(id);
    assert(recordOf(auth.delegation)?.oauth !== undefined);
    assertEquals(linkedIn({ recordOf }), undefined);
    // the sign-in alone is what keeps it out
    const plain = linkedIn({
      recordOf: (id) => ({ ...recordOf(id)!, oauth: undefined }),
    });
    assert(plain !== undefined);
  });
});

Deno.test("mcp oauth: a client ID metadata document on the allowlist is fetched and its redirects honoured", async () => {
  await withRig(async (rig) => {
    const redirect = "http://localhost:51234/callback";
    const started = await signIn(rig, CLAUDE_CODE_DOC, redirect);
    assertEquals(rig.fetched, [CLAUDE_CODE_DOC]);
    assertStringIncludes(started.page, "Claude Code");
    const tokens = await approveAndExchange(rig, started, redirect);
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
    assertEquals(
      (await rig.integrationStore.read("mcp-claude-code"))?.mcpOAuthEntry,
      "claude-code",
    );
  });
});

Deno.test("mcp oauth: a refresh rotates, and a reused refresh token ends the sign-in and its access token", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const first = await approveAndExchange(rig, started);
    const refresh = (token: string) =>
      rig.send(
        "POST",
        "/oauth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: started.clientId,
        }),
      );
    const rotated = await refresh(first.refresh);
    const next = await rotated.json() as Record<string, string>;
    assertEquals(rotated.status, 200, JSON.stringify(next));
    assert(next.refresh_token !== first.refresh);
    assertEquals(await toolNames(await rig.mcp(next.access_token)), ["deploy"]);

    const reused = await refresh(first.refresh);
    assertEquals(reused.status, 400);
    assertEquals((await reused.json()).reason, "refresh_reused");
    assertEquals((await rig.mcp(next.access_token)).status, 401);
    assertEquals(
      (await (await refresh(next.refresh_token)).json()).reason,
      "ended",
    );
  });
});

Deno.test("mcp oauth: a code used twice ends what it issued", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const tokens = await approveAndExchange(rig, started);
    const again = await rig.send(
      "POST",
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code: tokens.code,
        code_verifier: VERIFIER,
        redirect_uri: LOCAL_REDIRECT,
        client_id: started.clientId,
      }),
    );
    assertEquals(again.status, 400);
    assertEquals((await again.json()).reason, "code_reused");
    assertEquals((await rig.mcp(tokens.access)).status, 401);
  });
});

Deno.test("mcp oauth: a token is refused off /mcp, at another resource, and once its link has ended", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const tokens = await approveAndExchange(rig, started);
    assertEquals((await rig.authenticate(tokens.access, RESOURCE)).ok, true);
    assertEquals((await rig.authenticate(tokens.access)).ok, false);
    assertEquals(
      (await rig.authenticate(tokens.access, "http://other.test/mcp")).ok,
      false,
    );
    const revoked = await rig.send(
      "POST",
      "/oauth/revoke",
      form({ token: tokens.refresh, client_id: started.clientId }),
    );
    assertEquals(revoked.status, 200);
    assertEquals((await rig.mcp(tokens.access)).status, 401);
    assert(
      rig.audit.some((e) => e.action === "delegation.oauth_revoked"),
      "the revoke is audited",
    );
  });
});

Deno.test("mcp oauth: wrong resource, missing or plain PKCE and a bad response type redirect back with an error and iss", async () => {
  await withRig(async (rig) => {
    const { client_id } = await (await register(rig)).json();
    const challenge = await pkceS256Challenge(VERIFIER);
    const cases: [Record<string, string | null>, string][] = [
      [{ resource: "http://other.test/mcp" }, "invalid_target"],
      [{ code_challenge: null }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: null }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ];
    for (const [overrides, error] of cases) {
      const response = await rig.send(
        "GET",
        authorizePath(client_id, overrides, LOCAL_REDIRECT, challenge),
      );
      assertEquals(response.status, 302, error);
      const location = new URL(response.headers.get("location")!);
      assertEquals(location.searchParams.get("error"), error);
      assertEquals(location.searchParams.get("iss"), ISSUER);
      assertEquals(location.searchParams.get("state"), "state-1");
    }
    assertEquals(rig.club.starts, 0, "no link starts for a refused request");
  });
});

Deno.test("mcp oauth: an unlisted client or redirect is refused on a page, never redirected, and an unlisted document is never fetched", async () => {
  await withRig(async (rig) => {
    const refusedRegistration = await register(rig, [
      "https://evil.example/cb",
    ]);
    assertEquals(refusedRegistration.status, 400);
    assertEquals(
      (await refusedRegistration.json()).error,
      "invalid_redirect_uri",
    );

    const { client_id } = await (await register(rig)).json();
    const challenge = await pkceS256Challenge(VERIFIER);
    const cases = [
      authorizePath(
        "https://evil.example/client.json",
        {},
        LOCAL_REDIRECT,
        challenge,
      ),
      authorizePath(
        "nobody.AAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        {},
        LOCAL_REDIRECT,
        challenge,
      ),
      authorizePath(client_id, {}, "https://evil.example/cb", challenge),
    ];
    for (const path of cases) {
      const response = await rig.send("GET", path);
      assertEquals(response.status, 400, path);
      assertEquals(response.headers.get("location"), null);
      assertStringIncludes(
        response.headers.get("content-security-policy") ?? "",
        "frame-ancestors 'none'",
      );
      await response.body?.cancel();
    }
    assertEquals(rig.fetched, []);

    const refusals = rig.audit.filter((e) =>
      e.action === "mcp_oauth.authorize_refused"
    );
    assertEquals(refusals.length, 3);
    assertStringIncludes(
      refusals[0].detail ?? "",
      `client_id=${encodeURIComponent("https://evil.example/client.json")}`,
    );
    assertStringIncludes(
      refusals[0].detail ?? "",
      `redirect_uri=${encodeURIComponent(LOCAL_REDIRECT)}`,
    );
    assertStringIncludes(
      refusals[2].detail ?? "",
      `redirect_uri=${encodeURIComponent("https://evil.example/cb")}`,
    );
    const registered = rig.audit.find((e) =>
      e.action === "mcp_oauth.register_refused"
    );
    assertStringIncludes(
      registered?.detail ?? "",
      `redirect_uri=${encodeURIComponent("https://evil.example/cb")}`,
    );
    const page = await rig.send("GET", cases[0]);
    assertStringIncludes(
      await page.text(),
      "It asked to return to 127.0.0.1:6274.",
    );
  });
});

Deno.test("mcp oauth: an app removed from the allowlist can no longer refresh", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const tokens = await approveAndExchange(rig, started);
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{ builtin: "claude" }],
    });
    const refused = await rig.send(
      "POST",
      "/oauth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh,
        client_id: started.clientId,
      }),
    );
    assertEquals(refused.status, 401);
    assertEquals((await refused.json()).reason, "client_not_allowed");
  });
});

Deno.test("mcp oauth: a denial goes back to the app with access_denied and iss, and an unknown return gets a page", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const denied = await visitReturn(
      rig,
      rig.club.denyReturn(started.requestId),
      started.cookie,
    );
    assertEquals(denied.status, 302);
    const back = new URL(denied.headers.get("location")!);
    assertEquals(back.searchParams.get("error"), "access_denied");
    assertEquals(back.searchParams.get("iss"), ISSUER);
    assertEquals(back.searchParams.get("state"), "state-1");

    const unknown = await rig.send(
      "GET",
      "/oauth/consent/return?link_request=request-999&outcome=approved&return_token=x",
    );
    assertEquals(unknown.status, 404);
    await unknown.body?.cancel();
  });
});

Deno.test("mcp oauth: an approval landing in another browser is refused and ends the sign-in, so the starter can't collect it", async () => {
  await withRig(async (rig) => {
    // the attacker starts the sign-in; the victim approves in their own browser
    const attacker = await signIn(rig);
    const victimReturn = rig.club.approveReturn(attacker.requestId);
    const victim = await visitReturn(rig, victimReturn);
    assertEquals(victim.status, 403);
    assertStringIncludes(await victim.text(), "different device or browser");
    assertEquals(victim.headers.get("location"), null);
    assertEquals(
      rig.club.redeemCalls,
      1,
      "the token is spent confirming the approval landed elsewhere",
    );

    // the attacker's own browser, with the cookie, replays the victim's return
    const replay = await visitReturn(rig, victimReturn, attacker.cookie);
    assertEquals(replay.headers.get("location"), null);
    assertEquals(replay.status, 403);
    await replay.body?.cancel();
    assert(
      rig.audit.some((e) => e.action === "delegation.oauth_approved_elsewhere"),
      "the refusal is audited",
    );
  });
});

Deno.test("mcp oauth: the starting browser with a forged or missing return token gets no code", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    rig.club.approveReturn(started.requestId);
    const forged = await visitReturn(
      rig,
      `${ISSUER}/oauth/consent/return?link_request=${started.requestId}&outcome=approved&return_token=${
        "0".repeat(64)
      }`,
      started.cookie,
    );
    assertEquals(forged.status, 403);
    assertStringIncludes(await forged.text(), "did not confirm this approval");
    const after = await visitReturn(
      rig,
      rig.club.approveReturn(started.requestId),
      started.cookie,
    );
    assertEquals(after.headers.get("location"), null, "the sign-in was ended");
    await after.body?.cancel();
  });
});

Deno.test("mcp oauth: a swamp-club without the return path refuses MCP sign-in plainly", async () => {
  await withRig(async (rig) => {
    rig.club.features = [];
    const { client_id } = await (await register(rig)).json();
    const page = await rig.send(
      "GET",
      authorizePath(
        client_id,
        {},
        LOCAL_REDIRECT,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(page.status, 409);
    assertStringIncludes(await page.text(), "support MCP sign-in yet");
  });
});

Deno.test("mcp oauth: a refused swamp-club client, an unready team and an operator's integration are each refused plainly", async () => {
  await withRig(async (rig) => {
    const { client_id } = await (await register(rig)).json();
    const challenge = await pkceS256Challenge(VERIFIER);
    const path = authorizePath(client_id, {}, LOCAL_REDIRECT, challenge);

    rig.club.refuseClient = {
      status: 403,
      error: "client_not_collective",
      at: "start",
    };
    const club = await rig.send("GET", path);
    assertEquals(club.status, 409);
    assertStringIncludes(await club.text(), "owned by a collective");
    rig.club.refuseClient = undefined;

    rig.team.capability = { ok: false, instances: ["old-node"] };
    const team = await rig.send("GET", path);
    assertEquals(team.status, 503);
    await team.body?.cancel();
    rig.team.capability = { ok: true };

    await rig.integrationStore.createIfAbsent({
      id: "mcp-claude",
      name: "Hand registered",
      credentialHash: `sha256:${"c".repeat(64)}`,
      ceiling: { version: 1, ceiling: [] },
      ceilingDigest: "sha256:x",
      state: "active",
      createdAt: new Date().toISOString(),
    });
    const claude = await rig.send(
      "GET",
      authorizePath(
        "https://claude.ai/never-fetched",
        {},
        "https://claude.ai/api/mcp/auth_callback",
        challenge,
      ),
    );
    await claude.body?.cancel();
    const claudeRegistration = await (await register(rig, [
      "https://claude.ai/api/mcp/auth_callback",
    ])).json();
    const taken = await rig.send(
      "GET",
      authorizePath(
        claudeRegistration.client_id,
        {},
        "https://claude.ai/api/mcp/auth_callback",
        challenge,
      ),
    );
    assertEquals(taken.status, 403);
    assertStringIncludes(await taken.text(), "registered by an operator");
  });
});

Deno.test("mcp oauth: sign-ins are limited per address", async () => {
  await withRig(async (rig) => {
    const { client_id } = await (await register(rig)).json();
    const challenge = await pkceS256Challenge(VERIFIER);
    const path = authorizePath(client_id, {}, LOCAL_REDIRECT, challenge);
    for (let i = 0; i < 10; i++) {
      const ok = await rig.send("GET", path, { ip: "10.0.0.3" });
      assertEquals(ok.status, 200);
      const html = await ok.text();
      assert(!html.includes("<script"), "the page runs no script");
    }
    const limited = await rig.send("GET", path, { ip: "10.0.0.3" });
    assertEquals(limited.status, 429);
    await limited.body?.cancel();
  });
});

Deno.test("mcp oauth: addresses in one IPv6 /64 share one start limit, and another /64 has its own", async () => {
  await withRig(async (rig) => {
    const { client_id } = await (await register(rig)).json();
    const challenge = await pkceS256Challenge(VERIFIER);
    const path = authorizePath(client_id, {}, LOCAL_REDIRECT, challenge);
    for (let i = 1; i <= 10; i++) {
      const ok = await rig.send("GET", path, {
        ip: `2001:db8:1:2::${i.toString(16)}`,
      });
      assertEquals(ok.status, 200);
      await ok.body?.cancel();
    }
    const sameNetwork = await rig.send("GET", path, {
      ip: "2001:db8:1:2:aaaa:bbbb:cccc:dddd",
    });
    assertEquals(sameNetwork.status, 429);
    await sameNetwork.body?.cancel();
    const otherNetwork = await rig.send("GET", path, {
      ip: "2001:db8:1:3::1",
    });
    assertEquals(otherNetwork.status, 200);
    await otherNetwork.body?.cancel();
  });
});

Deno.test("mcp oauth: forged codes and refresh tokens from a shared address don't block a member's valid ones from it", async () => {
  const shared = "192.0.2.50";
  const forged = (prefix: string) =>
    `${prefix}.${crypto.randomUUID()}.${"ab".repeat(32)}`;
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const back = new URL(await approve(rig, started));
    const code = back.searchParams.get("code")!;
    const forgeCode = () =>
      rig.send("POST", "/oauth/token", {
        ...form({
          grant_type: "authorization_code",
          code: forged("swdc1"),
          code_verifier: VERIFIER,
          redirect_uri: LOCAL_REDIRECT,
          client_id: started.clientId,
        }),
        ip: shared,
      });
    for (let i = 0; i < 5; i++) {
      const refused = await forgeCode();
      assertEquals(refused.status, 400);
      await refused.body?.cancel();
    }
    const slowed = await forgeCode();
    assertEquals(slowed.status, 429);
    await slowed.body?.cancel();
    const exchanged = await rig.send("POST", "/oauth/token", {
      ...form({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: LOCAL_REDIRECT,
        client_id: started.clientId,
      }),
      ip: shared,
    });
    const tokens = await exchanged.json() as Record<string, string>;
    assertEquals(exchanged.status, 200, JSON.stringify(tokens));

    const forgeRefresh = () =>
      rig.send("POST", "/oauth/token", {
        ...form({
          grant_type: "refresh_token",
          refresh_token: forged("swdr1"),
          client_id: started.clientId,
        }),
        ip: shared,
      });
    for (let i = 0; i < 5; i++) {
      const refused = await forgeRefresh();
      assertEquals(refused.status, 400);
      await refused.body?.cancel();
    }
    const slowedRefresh = await forgeRefresh();
    assertEquals(slowedRefresh.status, 429);
    await slowedRefresh.body?.cancel();
    const refreshed = await rig.send("POST", "/oauth/token", {
      ...form({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
        client_id: started.clientId,
      }),
      ip: shared,
    });
    assertEquals(refreshed.status, 200, await refreshed.text());
  });
});

Deno.test("mcp oauth: with the directory not loaded, forged tokens still share one limit per address", async () => {
  const forged = () => `swdr1.${crypto.randomUUID()}.${"ab".repeat(32)}`;
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const send = () =>
      rig.send("POST", "/oauth/token", {
        ...form({
          grant_type: "refresh_token",
          refresh_token: forged(),
          client_id: started.clientId,
        }),
        ip: "192.0.2.60",
      });
    for (let i = 0; i < 5; i++) {
      const refused = await send();
      assertEquals(refused.status, 400);
      await refused.body?.cancel();
    }
    const slowed = await send();
    assertEquals(slowed.status, 429);
    await slowed.body?.cancel();
  }, {
    directoryView: (directory) => ({
      all: () => directory.all(),
      supersededBy: (id) => directory.supersededBy(id),
      known: false,
      standingOf: (id) => directory.standingOf(id),
    }),
  });
});

Deno.test("mcp oauth: a code whose record the directory hasn't caught up with still exchanges, since the store decides", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    await approveAndExchange(rig, started);
  }, {
    directoryView: (directory) => ({
      all: () => directory.all(),
      supersededBy: (id) => directory.supersededBy(id),
      known: true,
      standingOf: () => ({ kind: "unknown" }),
    }),
  });
});

Deno.test("mcp oauth: a refused redirect_uri with spaces and key= text can't add pairs to the audit detail", async () => {
  await withRig(async (rig) => {
    const hostile = "x reason=allowed client_id=claude";
    const response = await rig.send(
      "GET",
      `/oauth/authorize?client_id=nobody&redirect_uri=${
        encodeURIComponent(hostile)
      }`,
    );
    assertEquals(response.status, 400);
    await response.body?.cancel();
    const event = rig.audit.find((e) =>
      e.action === "mcp_oauth.authorize_refused"
    );
    const keys = (event?.detail ?? "").split(" ").map((pair) =>
      pair.split("=")[0]
    );
    assertEquals(keys, ["reason", "client_id", "redirect_uri"]);
  });
});

Deno.test("mcp oauth: a confidential client the allowlist no longer holds a secret for can't refresh", async () => {
  await withRig(async (rig) => {
    const secret = "enterprise-secret-value";
    const digest = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)),
      ),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const redirect = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const entry = {
      name: "gemini-enterprise",
      "redirect-uris": [redirect],
      "client-id": "ge-client",
    };
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{ ...entry, "client-secret-hash": `sha256:${digest}` }],
    });
    const started = await signIn(rig, "ge-client", redirect);
    const code = new URL(await approve(rig, started)).searchParams.get("code")!;
    const basic = `Basic ${btoa(`ge-client:${secret}`)}`;
    const issued = await (await rig.send("POST", "/oauth/token", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: redirect,
      }).toString(),
    })).json();
    rig.policy.current = McpOAuthClientPolicy.parse({ clients: [entry] });
    const refused = await rig.send(
      "POST",
      "/oauth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: issued.refresh_token,
        client_id: "ge-client",
      }),
    );
    assertEquals(refused.status, 400);
    assertEquals((await refused.json()).reason, "mismatch");
  });
});

Deno.test("mcp oauth: under a forwarded path prefix nothing is offered and /mcp keeps a bare challenge", async () => {
  await withRig(async (rig) => {
    const prefixed = new Request(
      `${ISSUER}/.well-known/oauth-authorization-server`,
      { headers: { "x-forwarded-prefix": "/w/ops" } },
    );
    assertEquals((await rig.oauth.handle(prefixed, "10.0.0.1"))?.status, 404);
    assertEquals(rig.oauth.base(prefixed), null);
  });
});

Deno.test("mcp oauth: no code, token, page secret, verifier or consent code reaches logs, audit or stored records", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: [], lowestLevel: "debug", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await withRig(async (rig) => {
      const started = await signIn(rig);
      const consentCode = "consent-code-secret";
      const tokens = await approveAndExchange(rig, started);
      const rotated = await (await rig.send(
        "POST",
        "/oauth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh,
          client_id: started.clientId,
        }),
      )).json();
      await rig.send(
        "POST",
        "/oauth/revoke",
        form({ token: rotated.access_token, client_id: started.clientId }),
      );
      const secrets = [
        started.cookie.split("=")[1]!,
        tokens.code,
        tokens.access,
        tokens.refresh,
        rotated.access_token,
        rotated.refresh_token,
        VERIFIER,
        consentCode,
      ];
      const stored: string[] = [];
      for await (
        const entry of walk(rig.repo.repoDir, { includeDirs: false })
      ) {
        stored.push(await Deno.readTextFile(entry.path).catch(() => ""));
      }
      const surfaces = [
        [
          "logs",
          records.map((r) =>
            JSON.stringify({
              message: r.message.map((part) => String(part)),
              properties: r.properties,
            })
          ).join("\n"),
        ],
        ["audit", JSON.stringify(rig.audit)],
        ["stored records", stored.join("\n")],
      ] as const;
      for (const [where, text] of surfaces) {
        for (const secret of secrets) {
          assert(!text.includes(secret), `a secret reached ${where}`);
        }
      }
    });
  } finally {
    await reset();
  }
});

Deno.test("mcp oauth: a pre-registered confidential client must present its secret and keeps its refresh token", async () => {
  await withRig(async (rig) => {
    const secret = "enterprise-secret-value";
    const digest = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)),
      ),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const redirect = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{
        name: "gemini-enterprise",
        "display-name": "Gemini Enterprise",
        "redirect-uris": [redirect],
        "client-id": "ge-client",
        "client-secret-hash": `sha256:${digest}`,
      }],
    });
    const started = await signIn(rig, "ge-client", redirect);
    const code = new URL(await approve(rig, started)).searchParams.get("code")!;
    const exchange = (auth: string | undefined) =>
      rig.send("POST", "/oauth/token", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(auth !== undefined ? { authorization: auth } : {}),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          redirect_uri: redirect,
          ...(auth === undefined ? { client_id: "ge-client" } : {}),
        }).toString(),
      });
    const noSecret = await exchange(undefined);
    assertEquals(noSecret.status, 401);
    await noSecret.body?.cancel();
    const basic = `Basic ${btoa(`ge-client:${secret}`)}`;
    const issued = await (await exchange(basic)).json();
    assert(typeof issued.refresh_token === "string", JSON.stringify(issued));
    const refreshed = await (await rig.send("POST", "/oauth/token", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: issued.refresh_token,
      }).toString(),
    })).json();
    assertEquals(refreshed.refresh_token, undefined);
    assertEquals(await toolNames(await rig.mcp(refreshed.access_token)), [
      "deploy",
    ]);
    const again = await rig.send("POST", "/oauth/token", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: issued.refresh_token,
      }).toString(),
    });
    assertEquals(
      again.status,
      200,
      "a confidential client's refresh token is reused",
    );
    await again.body?.cancel();
  });
});

Deno.test("mcp oauth: a follower's forwarded issuer is honoured only from a verified team peer", async () => {
  await withRig(async (rig) => {
    const forwarded = () =>
      new Request(
        "http://10.0.0.9:8080/.well-known/oauth-authorization-server",
        {
          headers: { "x-swamp-oauth-issuer": "https://mcp.example.com" },
        },
      );
    const fromPeer = await (await rig.oauth.handle(forwarded(), "10.0.0.1", {
      fromTeamPeer: true,
    }))!.json();
    assertEquals(fromPeer.issuer, "https://mcp.example.com");
    const fromCaller = await rig.oauth.handle(forwarded(), "10.0.0.1");
    assertEquals(
      fromCaller?.status,
      404,
      "an untrusted Host offers nothing, and the header is ignored",
    );
    await fromCaller?.body?.cancel();
  });
});

Deno.test("mcp oauth: a follower forwards with the caller's address, so the leader limits each caller", async () => {
  const forwards: {
    clientIp?: string;
    nameLeader?: boolean;
    issuer: string;
  }[] = [];
  const leaderLink = {
    forward: (req: Request, opts: ForwardOptions = {}) => {
      forwards.push({
        clientIp: opts.clientIp,
        nameLeader: opts.nameLeader,
        issuer: req.headers.get("x-swamp-oauth-issuer") ?? "",
      });
      return Promise.resolve(new Response("from leader", { status: 200 }));
    },
  } as unknown as LeaderLink;
  const followerGate: FollowerGate = {
    role: "follower",
    leader: () => undefined,
    isStale: () => false,
  };
  await withRig(async (rig) => {
    for (const ip of ["198.51.100.7", "198.51.100.8"]) {
      const answer = await rig.send("POST", "/oauth/token", {
        body: "grant_type=refresh_token&refresh_token=x",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        ip,
      });
      assertEquals(await answer.text(), "from leader");
    }
    const returned = await rig.send(
      "GET",
      "/oauth/consent/return?link_request=r&outcome=approved",
      { ip: "198.51.100.9" },
    );
    assertEquals(await returned.text(), "from leader");
    assertEquals(forwards, [
      {
        clientIp: "198.51.100.7",
        nameLeader: false,
        issuer: "http://serve.test",
      },
      {
        clientIp: "198.51.100.8",
        nameLeader: false,
        issuer: "http://serve.test",
      },
      {
        clientIp: "198.51.100.9",
        nameLeader: false,
        issuer: "http://serve.test",
      },
    ]);
  }, { links: { followerGate, leaderLink } });
});

Deno.test("mcp oauth: the return page checks with swamp-club at most a limited number of times per address", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const path =
      `/oauth/consent/return?link_request=${started.requestId}&outcome=approved&return_token=forged`;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const answer = await rig.send("GET", path, { ip: "203.0.113.5" });
      statuses.push(answer.status);
      await answer.body?.cancel();
    }
    assertEquals(statuses.slice(0, 10), Array(10).fill(403));
    assertEquals(statuses.slice(10), [429, 429]);
    assertEquals(rig.club.redeemCalls, 10);
    const elsewhere = await rig.send("GET", path, { ip: "203.0.113.6" });
    assertEquals(elsewhere.status, 403, "another address is not held back");
    await elsewhere.body?.cancel();
  });
});

Deno.test("mcp oauth: a second visit to the return page never issues a second code", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const returnUrl = rig.club.approveReturn(started.requestId);
    const first = await visitReturn(rig, returnUrl, started.cookie);
    assertEquals(first.status, 302);
    assertStringIncludes(first.headers.get("set-cookie") ?? "", "Max-Age=0");
    // the browser dropped the cleared cookie, as Back or a reload sends it
    const second = await visitReturn(rig, returnUrl);
    assertEquals(second.status, 409);
    assertStringIncludes(await second.text(), "already finished");
    const code = new URL(first.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const exchanged = await rig.send(
      "POST",
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: LOCAL_REDIRECT,
        client_id: started.clientId,
      }),
    );
    assertEquals(exchanged.status, 200);
    await exchanged.body?.cancel();
  });
});

Deno.test("mcp oauth: claude.ai signs in with its client ID metadata document under the claude entry", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig, CLAUDE_AI_DOC, CLAUDE_AI_CALLBACK);
    assertEquals(rig.fetched, [CLAUDE_AI_DOC]);
    assertStringIncludes(started.page, "Claude wants to act as you");
    const tokens = await approveAndExchange(rig, started, CLAUDE_AI_CALLBACK);
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
    assertEquals(
      (await rig.integrationStore.read("mcp-claude"))?.mcpOAuthEntry,
      "claude",
    );
  });
});

Deno.test("mcp oauth: Antigravity signs in with its client ID metadata document under builtin antigravity, held to the document's redirect", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig, ANTIGRAVITY_DOC, ANTIGRAVITY_CALLBACK);
    assertEquals(rig.fetched, [ANTIGRAVITY_DOC]);
    assertStringIncludes(
      started.page,
      "Google Antigravity wants to act as you",
    );
    const tokens = await approveAndExchange(
      rig,
      started,
      ANTIGRAVITY_CALLBACK,
    );
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
    assertEquals(
      (await rig.integrationStore.read("mcp-antigravity"))?.mcpOAuthEntry,
      "antigravity",
    );

    const offDocument = await rig.send(
      "GET",
      authorizePath(
        ANTIGRAVITY_DOC,
        {},
        "https://antigravity.google/other-callback",
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(offDocument.status, 400);
    assertEquals(offDocument.headers.get("location"), null);
    await offDocument.body?.cancel();
  });
});

Deno.test("mcp oauth: without builtin antigravity, Antigravity's document is refused on a page and never fetched", async () => {
  await withRig(async (rig) => {
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED.filter((entry) => entry.builtin !== "antigravity"),
    });
    const response = await rig.send(
      "GET",
      authorizePath(
        ANTIGRAVITY_DOC,
        {},
        ANTIGRAVITY_CALLBACK,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(response.status, 400);
    assertEquals(response.headers.get("location"), null);
    await response.body?.cancel();
    assertEquals(rig.fetched, []);
  });
});

Deno.test("mcp oauth: an approval whose browser never returns is never recorded from the poll", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    rig.club.approveReturn(started.requestId);
    await rig.pass();
    await rig.pass();
    assertEquals(rig.club.statusPolls, 0, "serve doesn't poll an MCP sign-in");
    assertEquals(rig.club.reports, 0, "nothing is recorded on swamp-club");
    const record = rig.delegations.all().find((r) =>
      r.club.requestId === started.requestId
    );
    assertEquals(record?.phase, "awaiting_consent");
  });
});

Deno.test("mcp oauth: a reload after serve lost its redemption reply still finishes", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const returnUrl = rig.club.approveReturn(started.requestId);
    // serve's first redemption reached swamp-club but its reply was lost
    const token = new URL(returnUrl).searchParams.get("return_token")!;
    await fetch(
      `${rig.club.url}/api/v1/serve/links/${started.requestId}/return-token`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      },
    ).then((r) => r.body?.cancel());
    const back = await visitReturn(rig, returnUrl, started.cookie);
    assertEquals(back.status, 302, await back.clone().text());
    assert(new URL(back.headers.get("location")!).searchParams.has("code"));
  });
});

Deno.test("mcp oauth: a request id or a denial from a browser that didn't start the sign-in ends nothing", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const bare = await visitReturn(
      rig,
      `${ISSUER}/oauth/consent/return?link_request=${started.requestId}&outcome=approved`,
    );
    assertEquals(bare.status, 403);
    assertStringIncludes(await bare.text(), "didn&#39;t start this sign-in");
    const deny = await visitReturn(
      rig,
      `${ISSUER}/oauth/consent/return?link_request=${started.requestId}&outcome=denied`,
    );
    assertEquals(deny.status, 200);
    await deny.body?.cancel();
    assertEquals(
      rig.audit.filter((e) => e.action.startsWith("delegation.oauth_")).length,
      0,
      "nothing was ended or audited as ended",
    );
    const tokens = await approveAndExchange(rig, started);
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
  });
});

Deno.test("mcp oauth: a history visit to the return URL after the app has tokens leaves them working", async () => {
  await withRig(async (rig) => {
    const started = await signIn(rig);
    const returnUrl = rig.club.approveReturn(started.requestId);
    const first = await visitReturn(rig, returnUrl, started.cookie);
    const code = new URL(first.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const issued = await (await rig.send(
      "POST",
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: LOCAL_REDIRECT,
        client_id: started.clientId,
      }),
    )).json();
    const history = await visitReturn(rig, returnUrl);
    assertEquals(history.status, 409);
    await history.body?.cancel();
    assertEquals(await toolNames(await rig.mcp(issued.access_token)), [
      "deploy",
    ]);
  });
});

Deno.test("mcp oauth: a narrowed allowlist ceiling applies to the next sign-in, and a wider one than the integration's is refused", async () => {
  await withRig(async (rig) => {
    await signIn(rig);
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": {
        version: 1,
        ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
      },
    });
    const narrowed = await signIn(rig);
    assertStringIncludes(narrowed.page, "workflow:deploy");
    assert(!narrowed.page.includes("workflow:*"), "the old ceiling is gone");

    await rig.integrationStore.createIfAbsent({
      id: "mcp-claude",
      name: "Claude",
      credentialHash: `sha256:${"c".repeat(64)}`,
      ceiling: {
        version: 1,
        ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
      },
      ceilingDigest: "sha256:x",
      state: "active",
      createdAt: new Date().toISOString(),
      mcpOAuthEntry: "claude",
    });
    rig.policy.current = listedPolicy();
    const { client_id } = await (await register(rig, [CLAUDE_AI_CALLBACK]))
      .json();
    const wider = await rig.send(
      "GET",
      authorizePath(
        client_id,
        {},
        CLAUDE_AI_CALLBACK,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(wider.status, 403);
    assertStringIncludes(
      await wider.text(),
      "more than integration mcp-claude allows",
    );
  });
});

Deno.test("mcp oauth: the token endpoint never fetches a client ID metadata document", async () => {
  await withRig(async (rig) => {
    for (let i = 0; i < 3; i++) {
      const response = await rig.send(
        "POST",
        "/oauth/token",
        form({
          grant_type: "refresh_token",
          refresh_token: `swdr1.${crypto.randomUUID()}.${"0".repeat(64)}`,
          client_id:
            `https://chatgpt.com/oauth/${crypto.randomUUID()}/client.json`,
        }),
      );
      await response.body?.cancel();
    }
    assertEquals(rig.fetched, []);
  });
});

Deno.test("mcp oauth: a confidential pre-registered app can't be signed in through a registered client id", async () => {
  await withRig(async (rig) => {
    const redirect = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{
        name: "gemini-enterprise",
        "redirect-uris": [redirect],
        "client-id": "ge-client",
        "client-secret-hash": `sha256:${"d".repeat(64)}`,
      }],
    });
    const registered = await register(rig, [redirect]);
    assertEquals(registered.status, 400);
    await registered.body?.cancel();
    const page = await rig.send(
      "GET",
      authorizePath(
        "gemini-enterprise.AAAAAAAAAAAAAAAAAAAAAA",
        {},
        redirect,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(page.status, 400);
    assertEquals(page.headers.get("location"), null);
    await page.body?.cancel();
  });
});

const DEPLOY_ONLY = {
  version: 1,
  ceiling: [{ resource: "workflow:deploy", actions: ["read"] }],
};

async function refreshOnce(rig: Rig, refresh: string) {
  const rec = rig.delegations.all().find((r) =>
    r.oauth !== undefined && r.phase === "issued"
  )!;
  const answer = await rig.send(
    "POST",
    "/oauth/token",
    form({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: rec.oauth!.clientId,
    }),
  );
  const body = await answer.json();
  assertEquals(answer.status, 200, JSON.stringify(body));
  return { id: rec.id, access: body.access_token as string, body };
}

Deno.test("mcp oauth: a narrowed allowlist reaches an existing sign-in at its next request and refresh, and a removed app's token is refused until it is listed again", async () => {
  await withRig(async (rig) => {
    const wide = await approveAndExchange(rig, await signIn(rig));
    assertEquals(
      (await toolNames(await rig.mcp(wide.access))).sort(),
      ["deploy", "secret"],
    );

    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": DEPLOY_ONLY,
    });
    await rig.oauth.applyPolicy();
    assertEquals(
      await toolNames(await rig.mcp(wide.access)),
      ["deploy"],
      "the access token issued before the reload",
    );
    const narrowed = rig.audit.find((e) =>
      e.action === "integration.mcp_narrowed"
    );
    assertEquals(narrowed?.resourceName, "mcp-local");

    const refreshed = await refreshOnce(rig, wide.refresh);
    assertEquals(await toolNames(await rig.mcp(refreshed.access)), ["deploy"]);
    assertEquals(
      rig.delegations.recordOf(refreshed.id)?.ceiling,
      Ceiling.parse(DEPLOY_ONLY).toDocument(),
      "the sign-in itself is narrowed for good",
    );

    const listed = rig.policy.current;
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{
        name: "other",
        "redirect-uris": ["https://other.example/cb"],
      }],
    });
    const removed = await rig.mcp(refreshed.access);
    assertEquals(removed.status, 401);
    const ended = await rig.mcp(`${refreshed.access.slice(0, -4)}0000`);
    assertEquals(await removed.text(), await ended.text());

    rig.policy.current = listed;
    assertEquals(await toolNames(await rig.mcp(refreshed.access)), ["deploy"]);
  }, { grantPattern: "*" });
});

Deno.test("mcp oauth: widening the allowlist again widens neither the integration nor a sign-in, and a new sign-in waits for the operator", async () => {
  await withRig(async (rig) => {
    const first = await approveAndExchange(rig, await signIn(rig));
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": DEPLOY_ONLY,
    });
    await rig.oauth.applyPolicy();
    const refreshed = await refreshOnce(rig, first.refresh);

    rig.policy.current = listedPolicy();
    await rig.oauth.applyPolicy();
    const standing = rig.integrations.standingOf("mcp-local");
    assert(
      standing.kind === "active" &&
        standing.ceiling.equals(Ceiling.parse(DEPLOY_ONLY)),
    );
    assertEquals(await toolNames(await rig.mcp(refreshed.access)), ["deploy"]);

    const page = await rig.send(
      "GET",
      authorizePath(
        (await (await register(rig)).json()).client_id,
        {},
        LOCAL_REDIRECT,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(page.status, 403);
    assertStringIncludes(await page.text(), "more than integration mcp-local");
  }, { grantPattern: "*" });
});

Deno.test("mcp oauth: a narrowing the reload never wrote is written at the sign-in's next refresh", async () => {
  await withRig(async (rig) => {
    const wide = await approveAndExchange(rig, await signIn(rig));
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": DEPLOY_ONLY,
    });
    await refreshOnce(rig, wide.refresh);
    const standing = rig.integrations.standingOf("mcp-local");
    assert(
      standing.kind === "active" &&
        standing.ceiling.equals(Ceiling.parse(DEPLOY_ONLY)),
    );
    assertEquals(await toolNames(await rig.mcp(wide.access)), ["deploy"]);
  }, { grantPattern: "*" });
});

Deno.test("mcp oauth: a follower's applyPolicy writes nothing, since the leader's narrowing reaches it by replication", async () => {
  const gate = {
    role: "leader" as "leader" | "follower",
    leader: () => undefined,
    isStale: () => false,
  };
  await withRig(async (rig) => {
    await approveAndExchange(rig, await signIn(rig));
    gate.role = "follower";
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": DEPLOY_ONLY,
    });
    await rig.oauth.applyPolicy();
    const standing = rig.integrations.standingOf("mcp-local");
    assert(standing.kind === "active");
    assert(!standing.ceiling.equals(Ceiling.parse(DEPLOY_ONLY)));
  }, { links: { followerGate: gate } });
});

Deno.test("mcp oauth: a narrowing too large for one ceiling still lets the sign-in refresh, held to the entry's ceiling", async () => {
  await withRig(async (rig) => {
    const wide = await approveAndExchange(rig, await signIn(rig));
    const hundred = Ceiling.parse({
      version: 1,
      ceiling: [
        ...Array.from({ length: 99 }, (_, i) => ({
          resource: `workflow:x${i}`,
          actions: ["read"],
        })),
        { resource: "workflow:y*", actions: ["read"] },
      ],
    });
    await rig.integrationStore.narrowMcpCeiling("mcp-local", "local", hundred);
    const entry = {
      version: 1,
      ceiling: [
        { resource: "workflow:x*", actions: ["read"] },
        { resource: "workflow:y1", actions: ["read"] },
        { resource: "workflow:y2", actions: ["read"] },
      ],
    };
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: LISTED,
      "default-ceiling": entry,
    });
    await rig.oauth.applyPolicy();
    const refreshed = await refreshOnce(rig, wide.refresh);
    assertEquals(
      rig.delegations.recordOf(refreshed.id)?.ceiling,
      Ceiling.parse(entry).toDocument(),
    );
  });
});

async function refreshWith(rig: Rig, clientId: string, refresh: string) {
  return await rig.send(
    "POST",
    "/oauth/token",
    form({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
    }),
  );
}

Deno.test("mcp oauth: another tenant's Gemini or ChatGPT redirect or document can't sign in as that app", async () => {
  await withRig(async (rig) => {
    for (
      const redirect of [
        "https://oauth-redirect.googleusercontent.com/r/attacker-project-123",
        "https://oauth-redirect.googleusercontent.com/a/attacker-project-123",
        "https://chatgpt.com/connector/oauth/attacker-connector-id",
      ]
    ) {
      const refused = await register(rig, [redirect]);
      assertEquals(refused.status, 400, redirect);
      assertEquals((await refused.json()).error, "invalid_redirect_uri");
    }
    const foreign = await rig.send(
      "GET",
      authorizePath(
        "https://chatgpt.com/oauth/attacker-connector-id/client.json",
        {},
        "https://chatgpt.com/connector/oauth/attacker-connector-id",
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(foreign.status, 400);
    assertStringIncludes(await foreign.text(), "mcp-oauth.clients");

    for (const redirect of [OWN_GEMINI, OWN_CONNECTOR]) {
      const { client_id } = await (await register(rig, [redirect])).json();
      const page = await rig.send(
        "GET",
        authorizePath(
          client_id,
          {},
          redirect,
          await pkceS256Challenge(VERIFIER),
        ),
      );
      assertEquals(page.status, 200, redirect);
      await page.body?.cancel();
    }
    const own = await rig.send(
      "GET",
      authorizePath(
        "https://chatgpt.com/oauth/own-connector/client.json",
        {},
        OWN_CONNECTOR,
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(own.status, 200);
    await own.body?.cancel();
  });
});

Deno.test("mcp oauth: with no clients list no app can register or sign in", async () => {
  await withRig(async (rig) => {
    rig.policy.current = McpOAuthClientPolicy.parse(undefined);
    const registered = await register(rig);
    assertEquals(registered.status, 400);
    assertStringIncludes(
      (await registered.json()).error_description,
      "mcp-oauth.clients",
    );
    const page = await rig.send(
      "GET",
      authorizePath(
        CLAUDE_CODE_DOC,
        {},
        "http://localhost:4000/callback",
        await pkceS256Challenge(VERIFIER),
      ),
    );
    assertEquals(page.status, 400);
    assertStringIncludes(await page.text(), "mcp-oauth.clients");
    assertEquals(rig.club.starts, 0);
  });
});

Deno.test("mcp oauth: a sign-in through a redirect its entry no longer lists stops at /mcp and at refresh, and listing it again restores it", async () => {
  await withRig(async (rig) => {
    const { client_id } = await (await register(rig, [OWN_GEMINI])).json();
    const started = await signIn(rig, client_id, OWN_GEMINI);
    const tokens = await approveAndExchange(rig, started, OWN_GEMINI);
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);

    const listed = rig.policy.current;
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{
        builtin: "gemini",
        "redirect-uris": [
          "https://oauth-redirect.googleusercontent.com/r/other-partner",
        ],
      }],
    });
    const refused = await rig.mcp(tokens.access);
    assertEquals(refused.status, 401);
    await refused.body?.cancel();
    const noRefresh = await refreshWith(rig, client_id, tokens.refresh);
    assertEquals(noRefresh.status, 401);
    assertEquals((await noRefresh.json()).reason, "client_not_allowed");

    rig.policy.current = listed;
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
    const refreshed = await refreshWith(rig, client_id, tokens.refresh);
    assertEquals(refreshed.status, 200);
    await refreshed.body?.cancel();
  });
});

Deno.test("mcp oauth: a sign-in through a ChatGPT connector document stops once the connector is no longer listed", async () => {
  await withRig(async (rig) => {
    const doc = "https://chatgpt.com/oauth/own-connector/client.json";
    const started = await signIn(rig, doc, OWN_CONNECTOR);
    const tokens = await approveAndExchange(rig, started, OWN_CONNECTOR);
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);

    const listed = rig.policy.current;
    rig.policy.current = McpOAuthClientPolicy.parse({
      clients: [{ builtin: "chatgpt" }],
    });
    const refused = await rig.mcp(tokens.access);
    assertEquals(refused.status, 401);
    await refused.body?.cancel();
    const noRefresh = await refreshWith(rig, doc, tokens.refresh);
    assertEquals(noRefresh.status, 401);
    assertEquals((await noRefresh.json()).reason, "client_not_allowed");

    rig.policy.current = listed;
    assertEquals(await toolNames(await rig.mcp(tokens.access)), ["deploy"]);
  });
});
