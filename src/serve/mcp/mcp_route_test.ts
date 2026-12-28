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

import { configure, type LogRecord, reset } from "@logtape/logtape";
import { assertEquals, assertStringIncludes } from "@std/assert";
import type { ServeAuthConfig } from "../../domain/access/serve_auth_config.ts";
import type { Principal } from "../../domain/access/principal.ts";
import type { handleMessage } from "../connection.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import type { ServerTokenAuthResult } from "../token_auth.ts";
import { createMcpRoute, type McpRouteDeps } from "./mcp_route.ts";
import { MCP_INSTRUCTIONS } from "./tools.ts";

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

function runningCtx(extra: Record<string, unknown> = {}): ConnectionContext {
  return {
    ...ctxOf("token"),
    activeRunRegistry: {},
    ...extra,
  } as unknown as ConnectionContext;
}

function call(name: string, args: Record<string, unknown>): Request {
  return modern("tools/call", { name, arguments: args }, name);
}

const RUN_ID = "0b6a0f4e-7f53-4c4b-9a43-0c7a4f6d2b11";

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

const READ_TOOLS = [
  "behavior_get",
  "behavior_run_get",
  "behavior_run_logs",
  "behavior_search",
  "behavior_type_search",
  "data_get",
  "data_query",
  "data_search",
  "health",
  "workflow_approval_list",
  "workflow_get",
  "workflow_run_get",
  "workflow_run_list",
  "workflow_run_logs",
  "workflow_search",
  "workflow_wait_list",
];

const WRITE_TOOLS = [
  "behavior_run",
  "workflow_approve",
  "workflow_cancel",
  "workflow_reject",
  "workflow_resume",
  "workflow_run",
  "workflow_signal",
];

Deno.test("mcp route: both versions list every tool, sorted, reads marked read-only and writes destructive", async () => {
  for (const req of [modern("tools/list"), legacy("tools/list")]) {
    const response = await routeOf().handle(req, uniqueIp());
    assertEquals(response.status, 200);
    const { tools } = (await rpcOf(response)).result as {
      tools: { name: string; annotations: Record<string, unknown> }[];
    };
    assertEquals(
      tools.map((t) => t.name),
      [...READ_TOOLS, ...WRITE_TOOLS].sort(),
    );
    for (const t of tools) {
      assertEquals(
        t.annotations,
        READ_TOOLS.includes(t.name)
          ? { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
          : {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
          },
        t.name,
      );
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
      warnings: [],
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

Deno.test("mcp route: a tool that throws is logged as an MCP request, under serve's mcp category", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [
      { category: [], lowestLevel: "error", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    const response = await routeOf({
      dispatch: () => Promise.reject(new Error("the disk is full")),
    }).handle(
      modern(
        "tools/call",
        { name: "workflow_get", arguments: { workflow: "w" } },
        "workflow_get",
      ),
      uniqueIp(),
    );
    await response.body?.cancel();
  } finally {
    await reset();
  }
  assertEquals(
    records.map((r) => [r.category.slice(-2), r.message.join("")]),
    [[["serve", "mcp"], "MCP request workflow.get failed: the disk is full"]],
  );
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

Deno.test("mcp route: workflow_run answers the run id once the run starts, while the run carries on", async () => {
  const runEnds = Promise.withResolvers<void>();
  let frame: { type: string; payload: Record<string, unknown> } | undefined;
  const route = routeOf({
    ctx: runningCtx(),
    dispatch: async (socket, _ctx, _active, event) => {
      const sent = JSON.parse(String(event.data));
      frame = sent;
      socket.send(JSON.stringify({
        type: "event",
        id: sent.id,
        event: { kind: "started", runId: RUN_ID, workflowName: "deploy" },
      }));
      await runEnds.promise;
    },
  });
  try {
    const result = await resultOf(
      await route.handle(
        call("workflow_run", { workflow: "deploy", inputs: { n: 1 } }),
        uniqueIp(),
      ),
    );
    assertEquals(result.isError, undefined);
    const answered = result.structuredContent as Record<string, unknown>;
    assertEquals(answered.runId, RUN_ID);
    assertEquals(answered.workflowName, "deploy");
    assertEquals(answered.replayed, false);
    assertEquals(answered.idempotencyKey, frame?.payload.idempotencyKey);
    assertEquals(frame?.type, "workflow.run");
    assertEquals(frame?.payload.inputs, { n: 1 });
  } finally {
    runEnds.resolve();
  }
});

Deno.test("mcp route: workflow_run is refused when serve cannot keep a run going", async () => {
  const seen: { type: string; principal: Principal | null }[] = [];
  const result = await resultOf(
    await routeOf({ dispatch: stubDispatch(() => ({}), seen) }).handle(
      call("workflow_run", { workflow: "deploy" }),
      uniqueIp(),
    ),
  );
  assertEquals(result.isError, true);
  assertStringIncludes(result.content[0].text, "runs_unavailable");
  assertEquals(seen, []);
});

Deno.test("mcp route: behavior_run answers the run id on run.accepted, while the method carries on", async () => {
  const runEnds = Promise.withResolvers<void>();
  let frame: { type: string; payload: Record<string, unknown> } | undefined;
  const route = routeOf({
    ctx: runningCtx(),
    dispatch: async (socket, _ctx, _active, event) => {
      const sent = JSON.parse(String(event.data));
      frame = sent;
      socket.send(JSON.stringify({
        type: "event",
        id: sent.id,
        event: { kind: "model_resolved", seq: 1 },
      }));
      socket.send(JSON.stringify({
        type: "event",
        id: sent.id,
        event: { kind: "run.accepted", runId: RUN_ID, seq: 2 },
      }));
      await runEnds.promise;
    },
  });
  try {
    const result = await resultOf(
      await route.handle(
        call("behavior_run", {
          behavior: "deploy",
          method: "rollout",
          inputs: { n: 1 },
        }),
        uniqueIp(),
      ),
    );
    assertEquals(result.isError, undefined);
    assertEquals(result.structuredContent, {
      runId: RUN_ID,
      behavior: "deploy",
      method: "rollout",
    });
    assertEquals(frame?.type, "model.method.run");
    assertEquals(frame?.payload.literalInputs, true);
  } finally {
    runEnds.resolve();
  }
});

Deno.test("mcp route: behavior_run is refused when serve cannot keep a run going", async () => {
  const seen: { type: string; principal: Principal | null }[] = [];
  const result = await resultOf(
    await routeOf({ dispatch: stubDispatch(() => ({}), seen) }).handle(
      call("behavior_run", { behavior: "deploy", method: "rollout" }),
      uniqueIp(),
    ),
  );
  assertEquals(result.isError, true);
  assertStringIncludes(result.content[0].text, "runs_unavailable");
  assertEquals(seen, []);
});

Deno.test("mcp route: behavior_run refused before the run starts answers the refusal", async () => {
  const result = await resultOf(
    await routeOf({
      ctx: runningCtx(),
      dispatch: stubDispatch(() => ({
        type: "error",
        error: { code: "unauthorized", message: "no run on model:deploy" },
      })),
    }).handle(
      call("behavior_run", { behavior: "deploy", method: "rollout" }),
      uniqueIp(),
    ),
  );
  assertEquals(result.isError, true);
  assertStringIncludes(result.content[0].text, "that you may run");
});

Deno.test("mcp route: past the deadline a write says it may have taken effect and names the key to retry with", async () => {
  const release = Promise.withResolvers<void>();
  const route = routeOf({
    ctx: runningCtx(),
    deadlineMs: 5,
    dispatch: () => release.promise,
  });
  try {
    const result = await resultOf(
      await route.handle(
        call("workflow_run", { workflow: "deploy", idempotencyKey: "k-1" }),
        uniqueIp(),
      ),
    );
    assertEquals(result.isError, true);
    assertStringIncludes(result.content[0].text, "still_working");
    assertStringIncludes(result.content[0].text, "idempotencyKey k-1");
  } finally {
    release.resolve();
  }
});

Deno.test("mcp route: past the deadline a read is abandoned and asks for a retry", async () => {
  const release = Promise.withResolvers<void>();
  const route = routeOf({ deadlineMs: 5, dispatch: () => release.promise });
  try {
    const result = await resultOf(
      await route.handle(
        call("workflow_run_get", { runId: RUN_ID }),
        uniqueIp(),
      ),
    );
    assertEquals(result.isError, true);
    assertStringIncludes(result.content[0].text, "still_working");
  } finally {
    release.resolve();
  }
});

Deno.test("mcp route: action requests carry the fields serve sets itself, as the action route builds them", async () => {
  const frames: Record<string, Record<string, unknown>> = {};
  const route = routeOf({
    ctx: runningCtx(),
    dispatch: (socket, _ctx, _active, event) => {
      const sent = JSON.parse(String(event.data));
      frames[sent.type] = sent.payload ?? {};
      socket.send(
        JSON.stringify({
          type: "error",
          id: sent.id,
          error: { code: "not_found", message: "x" },
        }),
      );
      return Promise.resolve();
    },
  });
  const gate = {
    runId: RUN_ID,
    workflow: "deploy",
    step: "gate",
    suspendedAt: "2026-11-01T00:00:00.000Z",
  };
  await resultOf(
    await route.handle(call("workflow_approve", gate), uniqueIp()),
  );
  await resultOf(
    await route.handle(
      call("workflow_resume", { runId: RUN_ID, workflow: "deploy" }),
      uniqueIp(),
    ),
  );
  await resultOf(
    await route.handle(call("workflow_run_get", { runId: RUN_ID }), uniqueIp()),
  );
  assertEquals(frames["workflow.approve"].strictGate, true);
  assertEquals(frames["workflow.approve"].stepName, "gate");
  assertEquals(frames["workflow.resume"].suspendedOnly, true);
  assertEquals(frames["workflow.history.get"], {
    workflowIdOrName: RUN_ID,
    exactRun: true,
  });
});

Deno.test("mcp route: a missing and a refused run read the same", async () => {
  const texts: string[] = [];
  for (const code of ["not_found", "unauthorized"]) {
    const route = routeOf({
      dispatch: stubDispatch(() => ({
        type: "error",
        error: { code, message: `Run ${RUN_ID} of secret-deploy` },
      })),
    });
    const result = await resultOf(
      await route.handle(
        call("workflow_run_get", { runId: RUN_ID }),
        uniqueIp(),
      ),
    );
    assertEquals(result.isError, true);
    texts.push(result.content[0].text);
  }
  assertEquals(texts[0], texts[1]);
  assertEquals(texts[0].includes("secret-deploy"), false);
});

function followerCtx(
  forwarded: Request[],
  barrier: { waited: number },
): ConnectionContext {
  return runningCtx({
    followerGate: {
      role: "follower",
      leader: () => undefined,
      isStale: () => false,
    },
    leaderLink: {
      forward: (req: Request) => {
        forwarded.push(req);
        return Promise.resolve(Response.json({ forwarded: true }));
      },
    },
    feedBarrier: () => {
      barrier.waited++;
      return Promise.resolve();
    },
  });
}

Deno.test("mcp route: on a follower a write tool call goes to the leader with the issuer, and waits for the feed", async () => {
  const forwarded: Request[] = [];
  const barrier = { waited: 0 };
  const seen: { type: string; principal: Principal | null }[] = [];
  const response = await routeOf({
    ctx: followerCtx(forwarded, barrier),
    oauthBase: () => ({
      issuer: "https://serve.acme.internal",
      resource: "https://serve.acme.internal/mcp",
    }),
    dispatch: stubDispatch(() => ({}), seen),
  }).handle(call("workflow_run", { workflow: "deploy" }), uniqueIp());
  assertEquals(await response.json(), { forwarded: true });
  assertEquals(forwarded.length, 1);
  assertEquals(
    forwarded[0].headers.get("x-swamp-oauth-issuer"),
    "https://serve.acme.internal",
  );
  assertEquals(
    (await forwarded[0].json()).params.name,
    "workflow_run",
  );
  assertEquals(barrier.waited, 1);
  assertEquals(seen, []);
});

Deno.test("mcp route: on a follower a read tool call is answered here", async () => {
  const forwarded: Request[] = [];
  const barrier = { waited: 0 };
  const result = await resultOf(
    await routeOf({ ctx: followerCtx(forwarded, barrier) }).handle(
      call("workflow_search", { query: "dep" }),
      uniqueIp(),
    ),
  );
  assertEquals(result.isError, undefined);
  assertEquals(forwarded, []);
});

Deno.test("mcp route: the forwarded issuer sets the audience only on a team peer's forward", async () => {
  const audiences: (string | undefined)[] = [];
  const route = routeOf({
    authenticate: (_token, _ip, audience) => {
      audiences.push(audience);
      return Promise.resolve(tokenFor("user:alice"));
    },
    oauthBase: () => ({
      issuer: "http://127.0.0.1:8080",
      resource: "http://127.0.0.1:8080/mcp",
    }),
  });
  const withIssuer = () => {
    const req = call("health", {});
    req.headers.set("x-swamp-oauth-issuer", "https://serve.acme.internal");
    return req;
  };
  await (await route.handle(withIssuer(), uniqueIp(), { fromTeamPeer: true }))
    .body?.cancel();
  await (await route.handle(withIssuer(), uniqueIp())).body?.cancel();
  assertEquals(audiences, [
    "https://serve.acme.internal/mcp",
    "http://127.0.0.1:8080/mcp",
  ]);
});

Deno.test("mcp route: on a follower with no sign-in base, a caller's own issuer header never reaches the leader", async () => {
  const forwarded: Request[] = [];
  const barrier = { waited: 0 };
  const req = call("workflow_run", { workflow: "deploy" });
  req.headers.set("x-swamp-oauth-issuer", "https://serve-b.acme.internal");
  const response = await routeOf({
    ctx: followerCtx(forwarded, barrier),
    oauthBase: () => null,
  }).handle(req, uniqueIp());
  await response.body?.cancel();
  assertEquals(forwarded.length, 1);
  assertEquals(forwarded[0].headers.get("x-swamp-oauth-issuer"), null);
});

Deno.test("mcp route: a forwarded write leaves the browser's Origin behind, which this node already checked", async () => {
  const forwarded: Request[] = [];
  const req = call("workflow_run", { workflow: "deploy" });
  req.headers.set("origin", "http://127.0.0.1:8080");
  const response = await routeOf({
    ctx: followerCtx(forwarded, { waited: 0 }),
  }).handle(req, uniqueIp());
  await response.body?.cancel();
  assertEquals(forwarded.length, 1);
  assertEquals(forwarded[0].headers.get("origin"), null);
});

Deno.test("mcp route: on a follower with no leader link, a write is not forwarded and an unauthenticated caller learns nothing of the leader", async () => {
  const response = await routeOf({
    ctx: runningCtx({
      followerGate: {
        role: "follower",
        leader: () => ({
          instanceId: "leader-1",
          address: "https://leader.acme.internal",
        }),
        isStale: () => false,
      },
    }),
    authenticate: () =>
      Promise.resolve({
        ok: false,
        error: "Unauthorized: invalid token",
        reason: "secret-mismatch",
      } as ServerTokenAuthResult),
  }).handle(call("workflow_run", { workflow: "deploy" }), uniqueIp());
  assertEquals(response.status, 401);
  assertEquals((await response.text()).includes("leader.acme.internal"), false);
});

Deno.test("mcp route: a forwarded write's reply is read to its end before the feed barrier, so an SSE reply cannot pass it early", async () => {
  const order: string[] = [];
  const ctx = runningCtx({
    followerGate: {
      role: "follower",
      leader: () => undefined,
      isStale: () => false,
    },
    leaderLink: {
      forward: () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              // pulled only when read, so the order shows who read it first
              pull(controller) {
                order.push("body");
                controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
                controller.close();
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        ),
    },
    feedBarrier: () => {
      order.push("barrier");
      return Promise.resolve();
    },
  });
  const response = await routeOf({ ctx }).handle(
    call("workflow_run", { workflow: "deploy" }),
    uniqueIp(),
  );
  assertEquals(await response.text(), "data: {}\n\n");
  assertEquals(response.headers.get("content-type"), "text/event-stream");
  assertEquals(order, ["body", "barrier"]);
});

Deno.test("mcp route: on a follower an unauthenticated write is refused here and never reaches the leader", async () => {
  const forwarded: Request[] = [];
  const response = await routeOf({
    ctx: followerCtx(forwarded, { waited: 0 }),
    authenticate: () =>
      Promise.resolve({
        ok: false,
        error: "Unauthorized: invalid token",
        reason: "secret-mismatch",
      } as ServerTokenAuthResult),
  }).handle(call("workflow_run", { workflow: "deploy" }), uniqueIp());
  await response.body?.cancel();
  assertEquals(response.status, 401);
  assertEquals(forwarded, []);
});

Deno.test("mcp route: both versions send the server instructions at connect", async () => {
  const discover = (await rpcOf(
    await routeOf().handle(modern("server/discover"), uniqueIp()),
  )).result as { instructions?: string };
  assertEquals(discover.instructions, MCP_INSTRUCTIONS);

  const initialize = (await rpcOf(
    await routeOf().handle(
      legacy("initialize", {
        protocolVersion: LEGACY,
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
      uniqueIp(),
    ),
  )).result as { instructions?: string };
  assertEquals(initialize.instructions, MCP_INSTRUCTIONS);
});

Deno.test("MCP_INSTRUCTIONS: names the tools it points at, stays under 512 characters, and asks for workflow_get only on first use", () => {
  assertEquals(MCP_INSTRUCTIONS.length <= 512, true);
  for (
    const tool of [
      "data_search",
      "data_query",
      "data_get",
      "workflow_search",
      "workflow_get",
      "workflow_run",
      "behavior_search",
      "behavior_get",
      "behavior_run",
      "behavior_run_get",
    ]
  ) {
    assertStringIncludes(MCP_INSTRUCTIONS, tool);
  }
  assertStringIncludes(MCP_INSTRUCTIONS, "offer the workflows that fit");
  assertStringIncludes(MCP_INSTRUCTIONS, "on first use call workflow_get");
});
