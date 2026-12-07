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
import { waitFor } from "@swamp-club/swamp-testing";
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { IntegrationLookup } from "../src/domain/access/integration_directory.ts";
import type { DelegationLookup } from "../src/domain/access/delegation_directory.ts";
import type { DelegationRecord } from "../src/domain/models/access/delegation_model.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createMcpRoute } from "../src/serve/mcp/mcp_route.ts";
import {
  HIDDEN_BEHAVIOR_RUN_TEXT,
  HIDDEN_BEHAVIOR_TEXT,
  HIDDEN_METHOD_RUN_TEXT,
} from "../src/serve/mcp/tools.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import type { ServerTokenAuthResult } from "../src/serve/token_auth.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  saveModel,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const MODERN = "2026-07-28";

function callerToken(
  extra: Partial<ServerTokenAuthResult> = {},
): ServerTokenAuthResult {
  return {
    ok: true,
    principalId: `${CALLER.kind}:${CALLER.id}`,
    collectives: [],
    groups: [],
    tokenName: "mcp-behavior-test",
    tokenCreatedAt: "2026-11-01T00:00:00.000Z",
    client: "direct:token",
    ...extra,
  } as ServerTokenAuthResult;
}

type ToolResult = {
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type Caller = (
  name: string,
  args: Record<string, unknown>,
) => Promise<ToolResult>;

function mcpFor(
  ctx: ConnectionContext,
  token: ServerTokenAuthResult = callerToken(),
): Caller {
  const route = createMcpRoute({
    ctx,
    enabled: () => true,
    authenticate: () => Promise.resolve(token),
    origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
    readHealth: () => Promise.resolve({ activeRuns: [] }),
  });
  return async (name, args) => {
    const response = await route.handle(
      new Request("http://127.0.0.1:8080/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer mcp-behavior-test.secret",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MODERN,
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MODERN,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      "10.0.0.11",
    );
    assertEquals(response.status, 200);
    return (await response.json()).result as ToolResult;
  };
}

async function withBehaviors(
  grants: Grant[],
  fn: (repo: ServeRepo, ctx: ConnectionContext) => Promise<void>,
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    await saveModel(repo, "open");
    await saveModel(repo, "secret");
    const ctx = createServeCtx(repo, grants, { detached: true });
    try {
      await fn(repo, ctx);
    } finally {
      await waitFor(
        () => (ctx.activeRunRegistry?.size ?? 0) === 0,
        "detached runs finished",
      );
    }
  });
}

const READ_AND_RUN_OPEN = [
  grant({
    actions: ["read", "run"],
    resource: { kind: "model", pattern: "open" },
  }),
];

Deno.test("serve /mcp behaviors: behavior_search lists only the behaviors the grants let the token read", async () => {
  await withBehaviors(READ_AND_RUN_OPEN, async (_repo, ctx) => {
    const result = await mcpFor(ctx)("behavior_search", {});
    assertEquals(result.isError, undefined);
    assertEquals(
      (result.structuredContent?.results as { name: string }[]).map((b) =>
        b.name
      ),
      ["open"],
    );
  });
});

Deno.test("serve /mcp behaviors: behavior_get describes a readable behavior and its methods, and a refused one reads as missing", async () => {
  await withBehaviors(READ_AND_RUN_OPEN, async (_repo, ctx) => {
    const call = mcpFor(ctx);
    const open = await call("behavior_get", { behavior: "open" });
    assertEquals(open.isError, undefined);
    assertEquals(
      (open.structuredContent?.methods as { name: string }[]).map((m) =>
        m.name
      ),
      ["noop"],
    );
    const secret = await call("behavior_get", { behavior: "secret" });
    const missing = await call("behavior_get", { behavior: "nobody" });
    assertEquals(secret.content[0].text, HIDDEN_BEHAVIOR_TEXT);
    assertEquals(missing.content[0].text, HIDDEN_BEHAVIOR_TEXT);
  });
});

Deno.test("serve /mcp behaviors: behavior_run starts a method and behavior_run_get reads its result by the run id", async () => {
  await withBehaviors(READ_AND_RUN_OPEN, async (_repo, ctx) => {
    const call = mcpFor(ctx);
    const started = await call("behavior_run", {
      behavior: "open",
      method: "noop",
    });
    assertEquals(started.isError, undefined);
    const runId = String(started.structuredContent?.runId);
    // polling the tool would spend the caller's request rate
    await waitFor(
      () => (ctx.activeRunRegistry?.size ?? 0) === 0,
      "the run finished",
    );
    const got = await call("behavior_run_get", { runId });
    assertEquals(got.structuredContent?.id, runId);
    assertEquals(got.structuredContent?.status, "succeeded");
    assertEquals(got.structuredContent?.methodName, "noop");

    const logs = await call("behavior_run_logs", { runId });
    assertEquals(logs.isError, undefined);
    assertEquals(logs.content[0].text.includes(_repo.repoDir), false);
  });
});

Deno.test("serve /mcp behaviors: behavior_run on a behavior the grants do not let the token run is refused", async () => {
  await withBehaviors(READ_AND_RUN_OPEN, async (_repo, ctx) => {
    const result = await mcpFor(ctx)("behavior_run", {
      behavior: "secret",
      method: "noop",
    });
    assertEquals(result.isError, true);
    assertEquals(result.content[0].text, HIDDEN_BEHAVIOR_RUN_TEXT);
  });
});

Deno.test("serve /mcp behaviors: run without read starts the method but cannot read the run back", async () => {
  const runOnly = [
    grant({ actions: ["run"], resource: { kind: "model", pattern: "open" } }),
  ];
  await withBehaviors(runOnly, async (_repo, ctx) => {
    const call = mcpFor(ctx);
    const started = await call("behavior_run", {
      behavior: "open",
      method: "noop",
    });
    assertEquals(started.isError, undefined);
    const runId = String(started.structuredContent?.runId);
    await waitFor(
      () => (ctx.activeRunRegistry?.size ?? 0) === 0,
      "the run finished",
    );
    const got = await call("behavior_run_get", { runId });
    assertEquals(got.content[0].text, HIDDEN_METHOD_RUN_TEXT);
    assertStringIncludes(got.content[0].text, "not only run");
  });
});

const WORKFLOW_ONLY_CEILING: IntegrationLookup = {
  standingOf: () => ({
    kind: "active",
    ceiling: Ceiling.parse({
      version: 1,
      ceiling: [{ actions: ["read", "run"], resource: "workflow:*" }],
    }),
  }),
};

Deno.test("serve /mcp behaviors: a delegated token under a ceiling that names no behavior is refused behaviors the member may read and run", async () => {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    await saveModel(repo, "open");
    const ctx = createServeCtx(repo, READ_AND_RUN_OPEN, {
      detached: true,
      integrations: WORKFLOW_ONLY_CEILING,
    });
    const call = mcpFor(
      ctx,
      callerToken({ client: "integration:claude", delegation: "claude" }),
    );
    const got = await call("behavior_get", { behavior: "open" });
    assertEquals(got.isError, true);
    const run = await call("behavior_run", {
      behavior: "open",
      method: "noop",
    });
    assertEquals(run.isError, true);
    assertEquals(ctx.activeRunRegistry?.size ?? 0, 0);
  });
});

function ceilingCtx(
  repo: ServeRepo,
  grants: Grant[],
  entries: { actions: string[]; resource: string }[],
): ConnectionContext {
  const ceiling = Ceiling.parse({ version: 1, ceiling: entries });
  return createServeCtx(repo, grants, {
    detached: true,
    integrations: { standingOf: () => ({ kind: "active", ceiling }) },
    delegations: {
      standingOf: () => ({ kind: "standing", ceiling }),
      recordOf: (id) => ({ integrationId: id }) as DelegationRecord,
    } as DelegationLookup,
  });
}

const DELEGATED = callerToken({
  client: "integration:claude",
  delegation: "claude",
});

const READ_AND_RUN_ALL = [
  grant({
    actions: ["read", "run"],
    resource: { kind: "model", pattern: "*" },
  }),
];

Deno.test("serve /mcp behaviors: a delegated token whose ceiling names a behavior reads and runs it, and not one outside the ceiling", async () => {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    await saveModel(repo, "open");
    await saveModel(repo, "secret");
    const ctx = ceilingCtx(repo, READ_AND_RUN_ALL, [
      { actions: ["read", "run"], resource: "model:open" },
    ]);
    try {
      const call = mcpFor(ctx, DELEGATED);
      const search = await call("behavior_search", {});
      assertEquals(
        (search.structuredContent?.results as { name: string }[]).map((b) =>
          b.name
        ),
        ["open"],
      );
      const secret = await call("behavior_get", { behavior: "secret" });
      assertEquals(secret.content[0].text, HIDDEN_BEHAVIOR_TEXT);
      const refused = await call("behavior_run", {
        behavior: "secret",
        method: "noop",
      });
      assertEquals(refused.content[0].text, HIDDEN_BEHAVIOR_RUN_TEXT);

      const started = await call("behavior_run", {
        behavior: "open",
        method: "noop",
      });
      assertEquals(started.isError, undefined);
      const runId = String(started.structuredContent?.runId);
      await waitFor(
        () => (ctx.activeRunRegistry?.size ?? 0) === 0,
        "the run finished",
      );
      const got = await call("behavior_run_get", { runId });
      assertEquals(got.structuredContent?.status, "succeeded");
      const logs = await call("behavior_run_logs", { runId });
      assertEquals(logs.isError, undefined);
    } finally {
      await waitFor(
        () => (ctx.activeRunRegistry?.size ?? 0) === 0,
        "detached runs finished",
      );
    }
  });
});

Deno.test("serve /mcp behaviors: a delegated token whose ceiling names a behavior for read only cannot run it", async () => {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    await saveModel(repo, "open");
    const ctx = ceilingCtx(repo, READ_AND_RUN_ALL, [
      { actions: ["read"], resource: "model:open" },
    ]);
    const call = mcpFor(ctx, DELEGATED);
    const got = await call("behavior_get", { behavior: "open" });
    assertEquals(got.isError, undefined);
    const run = await call("behavior_run", {
      behavior: "open",
      method: "noop",
    });
    assertEquals(run.content[0].text, HIDDEN_BEHAVIOR_RUN_TEXT);
    assertEquals(ctx.activeRunRegistry?.size ?? 0, 0);
  });
});

Deno.test("serve /mcp behaviors: a delegated token whose ceiling names every behavior still runs only what the member may", async () => {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    await saveModel(repo, "open");
    await saveModel(repo, "secret");
    const ctx = ceilingCtx(repo, READ_AND_RUN_OPEN, [
      { actions: ["read", "run"], resource: "model:*" },
    ]);
    const call = mcpFor(ctx, DELEGATED);
    const run = await call("behavior_run", {
      behavior: "secret",
      method: "noop",
    });
    assertEquals(run.content[0].text, HIDDEN_BEHAVIOR_RUN_TEXT);
    assertEquals(ctx.activeRunRegistry?.size ?? 0, 0);
  });
});
