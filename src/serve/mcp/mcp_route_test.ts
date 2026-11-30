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
import type { ServeAuthConfig } from "../../domain/access/serve_auth_config.ts";
import type { Principal } from "../../domain/access/principal.ts";
import type { handleMessage } from "../connection.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import type { ServerTokenAuthResult } from "../token_auth.ts";
import { createMcpRoute, type McpRouteDeps } from "./mcp_route.ts";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

function ctxOf(mode: "none" | "token"): ConnectionContext {
  const authConfig = {
    mode,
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
  } satisfies ServeAuthConfig;
  return { authConfig } as unknown as ConnectionContext;
}

function tokenFor(principalId: string): ServerTokenAuthResult {
  return {
    ok: true,
    principalId,
    collectives: [],
    groups: [],
    tokenName: `token-${crypto.randomUUID()}`,
    tokenCreatedAt: "2026-11-01T00:00:00.000Z",
    client: "direct:token",
  };
}

/** answers each serve request with the frames a handler would send */
function stubDispatch(
  answer: (type: string, payload: unknown) => Record<string, unknown>,
  seen: { type: string; principal: Principal | null }[] = [],
): typeof handleMessage {
  return (socket, _ctx, _active, event, principal) => {
    const frame = JSON.parse(String(event.data)) as {
      type: string;
      id: string;
      payload: unknown;
    };
    seen.push({ type: frame.type, principal: principal ?? null });
    socket.send(
      JSON.stringify({ id: frame.id, ...answer(frame.type, frame.payload) }),
    );
    return Promise.resolve();
  };
}

function routeOf(overrides: Partial<McpRouteDeps> = {}) {
  return createMcpRoute({
    ctx: ctxOf("token"),
    enabled: () => true,
    authenticate: () =>
      Promise.resolve(tokenFor(`user:${crypto.randomUUID()}`)),
    origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
    readHealth: () => Promise.resolve({ status: "ok", activeRuns: [] }),
    dispatch: stubDispatch((type) => ({
      type,
      payload: { data: { results: [{ id: "w1", name: "deploy" }] }, total: 1 },
    })),
    ...overrides,
  });
}

function uniqueIp(): string {
  return `ip-${crypto.randomUUID()}`;
}

function modern(
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
): Request {
  return new Request("http://127.0.0.1:8080/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(name !== undefined && { "mcp-name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

function legacy(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Request {
  return new Request("http://127.0.0.1:8080/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(method !== "initialize" && { "mcp-protocol-version": LEGACY }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** a JSON body, or the message in an SSE stream's data line */
async function rpcOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? text : data.slice("data: ".length));
}

type ToolResult = {
  content: { text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
};

async function resultOf(response: Response): Promise<ToolResult> {
  return (await rpcOf(response)).result as ToolResult;
}

Deno.test("mcp route: turned off, /mcp answers 404 before reading any credential", async () => {
  let authenticated = false;
  const route = routeOf({
    enabled: () => false,
    authenticate: () => {
      authenticated = true;
      return Promise.resolve(tokenFor("user:a"));
    },
  });
  const response = await route.handle(modern("tools/list"), uniqueIp());
  assertEquals(response.status, 404);
  assertEquals(authenticated, false);
  await response.body?.cancel();
});

Deno.test("mcp route: under auth mode none, /mcp answers 404 even when turned on", async () => {
  const response = await routeOf({ ctx: ctxOf("none") }).handle(
    modern("tools/list"),
    uniqueIp(),
  );
  assertEquals(response.status, 404);
  await response.body?.cancel();
});

Deno.test("mcp route: a foreign Origin is refused with 403 before the token is checked", async () => {
  let authenticated = false;
  const req = modern("tools/list");
  req.headers.set("origin", "https://evil.example");
  const response = await routeOf({
    authenticate: () => {
      authenticated = true;
      return Promise.resolve(tokenFor("user:a"));
    },
  }).handle(req, uniqueIp());
  assertEquals(response.status, 403);
  assertEquals(authenticated, false);
  await response.body?.cancel();
});

Deno.test("mcp route: no token answers 401 with a Bearer challenge", async () => {
  const req = modern("tools/list");
  req.headers.delete("authorization");
  const response = await routeOf().handle(req, uniqueIp());
  assertEquals(response.status, 401);
  assertEquals(response.headers.get("www-authenticate"), "Bearer");
  await response.body?.cancel();
});

Deno.test("mcp route: a refused token answers 401 with a Bearer challenge", async () => {
  const response = await routeOf({
    authenticate: () =>
      Promise.resolve(
        {
          ok: false,
          error: "Unauthorized: invalid token",
          reason: "secret-mismatch",
        },
      ),
  }).handle(modern("tools/list"), uniqueIp());
  assertEquals(response.status, 401);
  assertEquals(response.headers.get("www-authenticate"), "Bearer");
  assertEquals((await response.json()).code, "unauthorized");
});

Deno.test("mcp route: a dashboard session cookie with no bearer token is not a credential", async () => {
  const req = modern("tools/list");
  req.headers.delete("authorization");
  req.headers.set("cookie", "swamp_dashboard_session=abc");
  const response = await routeOf().handle(req, uniqueIp());
  assertEquals(response.status, 401);
  await response.body?.cancel();
});

Deno.test("mcp route: a worker's token is refused with 403", async () => {
  const response = await routeOf({
    authenticate: () => Promise.resolve(tokenFor("worker:w1")),
  }).handle(modern("tools/list"), uniqueIp());
  assertEquals(response.status, 403);
  await response.body?.cancel();
});

Deno.test("mcp route: 2026-07-28 server/discover lists the version and fixed tools", async () => {
  const response = await routeOf().handle(
    modern("server/discover"),
    uniqueIp(),
  );
  assertEquals(response.status, 200);
  const result = (await rpcOf(response)).result as {
    supportedVersions: string[];
    capabilities: { tools: { listChanged: boolean } };
  };
  assertEquals(result.supportedVersions.includes(MODERN), true);
  assertEquals(result.capabilities.tools.listChanged, false);
});

Deno.test("mcp route: both versions list the three tools, sorted and read-only", async () => {
  for (const req of [modern("tools/list"), legacy("tools/list")]) {
    const response = await routeOf().handle(req, uniqueIp());
    assertEquals(response.status, 200);
    const { tools } = (await rpcOf(response)).result as {
      tools: {
        name: string;
        annotations: { readOnlyHint: boolean; openWorldHint: boolean };
      }[];
    };
    assertEquals(tools.map((t) => t.name), [
      "health",
      "workflow_get",
      "workflow_search",
    ]);
    for (const t of tools) {
      assertEquals(t.annotations, { readOnlyHint: true, openWorldHint: false });
    }
  }
});

Deno.test("mcp route: 2025-11-25 initialize answers without a session id", async () => {
  const response = await routeOf().handle(
    legacy("initialize", {
      protocolVersion: LEGACY,
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    }),
    uniqueIp(),
  );
  assertEquals(response.status, 200);
  assertEquals(response.headers.get("mcp-session-id"), null);
  const result = (await rpcOf(response)).result as { protocolVersion: string };
  assertEquals(result.protocolVersion, LEGACY);
});

Deno.test("mcp route: tools/call runs the request as the authenticated caller, under both versions", async () => {
  for (
    const req of [
      modern("tools/call", {
        name: "workflow_search",
        arguments: { query: "dep" },
      }, "workflow_search"),
      legacy("tools/call", {
        name: "workflow_search",
        arguments: { query: "dep" },
      }),
    ]
  ) {
    const seen: { type: string; principal: Principal | null }[] = [];
    const response = await routeOf({
      authenticate: () => Promise.resolve(tokenFor("user:alice")),
      dispatch: stubDispatch((type) => ({
        type,
        payload: {
          data: { results: [{ id: "w1", name: "deploy" }] },
          total: 1,
        },
      }), seen),
    }).handle(req, uniqueIp());
    const result = await resultOf(response);
    assertEquals(result.isError, undefined);
    assertEquals(result.structuredContent, {
      results: [{ id: "w1", name: "deploy" }],
      total: 1,
    });
    assertEquals(seen, [{
      type: "workflow.search",
      principal: { kind: "user", id: "alice" },
    }]);
  }
});

Deno.test("mcp route: health answers what readHealth gives for the caller's client and delegation", async () => {
  let asked: unknown;
  const response = await routeOf({
    authenticate: () =>
      Promise.resolve({
        ...tokenFor("user:alice"),
        client: "integration:slack",
        delegation: "d1",
      }),
    readHealth: (principal) => {
      asked = principal;
      return Promise.resolve({ activeRuns: [] });
    },
  }).handle(
    modern("tools/call", { name: "health", arguments: {} }, "health"),
    uniqueIp(),
  );
  assertEquals((await resultOf(response)).structuredContent, {
    activeRuns: [],
  });
  assertEquals(asked, {
    ok: true,
    principalId: "user:alice",
    collectives: [],
    groups: [],
    client: "integration:slack",
    delegation: "d1",
  });
});

Deno.test("mcp route: a serve error frame becomes a tool error", async () => {
  const response = await routeOf({
    dispatch: stubDispatch(() => ({
      type: "error",
      error: { code: "not_found", message: "Workflow not found: nope" },
    })),
  }).handle(
    modern("tools/call", {
      name: "workflow_get",
      arguments: { workflow: "nope" },
    }, "workflow_get"),
    uniqueIp(),
  );
  const result = await resultOf(response);
  assertEquals(result.isError, true);
  assertEquals(result.content[0].text, "not_found: Workflow not found: nope");
});

Deno.test("mcp route: a tool that throws answers a generic tool error, never the exception's text", async () => {
  const response = await routeOf({
    dispatch: () => Promise.reject(new Error("ENOENT /srv/repo/.swamp/secret")),
  }).handle(
    modern(
      "tools/call",
      { name: "workflow_get", arguments: { workflow: "w" } },
      "workflow_get",
    ),
    uniqueIp(),
  );
  const result = await resultOf(response);
  assertEquals(result.isError, true);
  assertEquals(result.content[0].text.includes("/srv/repo"), false);
  assertStringIncludes(result.content[0].text, "could not answer");
});

Deno.test("mcp route: GET answers 405, since the endpoint keeps no stream", async () => {
  const response = await routeOf().handle(
    new Request("http://127.0.0.1:8080/mcp", {
      method: "GET",
      headers: { authorization: "Bearer t", accept: "text/event-stream" },
    }),
    uniqueIp(),
  );
  assertEquals(response.status, 405);
  await response.body?.cancel();
});

Deno.test("mcp route: a body over 1 MiB is refused with 413", async () => {
  const response = await routeOf().handle(
    new Request("http://127.0.0.1:8080/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer t",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN,
      },
      body: JSON.stringify({ pad: "x".repeat(1024 * 1024 + 1) }),
    }),
    uniqueIp(),
  );
  assertEquals(response.status, 413);
  await response.body?.cancel();
});
