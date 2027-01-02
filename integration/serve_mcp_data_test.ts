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
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { IntegrationLookup } from "../src/domain/access/integration_directory.ts";
import type { DelegationLookup } from "../src/domain/access/delegation_directory.ts";
import type { DelegationRecord } from "../src/domain/models/access/delegation_model.ts";
import { Data } from "../src/domain/data/data.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import { createMcpRoute } from "../src/serve/mcp/mcp_route.ts";
import {
  HIDDEN_DATA_TEXT,
  MCP_TOOLS,
  NO_DATA_TEXT,
} from "../src/serve/mcp/tools.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import type { ServerTokenAuthResult } from "../src/serve/token_auth.ts";
import {
  CALLER,
  createServeCtx,
  grant,
  saveData,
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
    tokenName: "mcp-data-test",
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

async function callTool(
  repo: ServeRepo,
  grants: Grant[],
  name: string,
  args: Record<string, unknown>,
  options: {
    token?: ServerTokenAuthResult;
    integrations?: IntegrationLookup;
    delegations?: DelegationLookup;
  } = {},
): Promise<ToolResult> {
  const route = createMcpRoute({
    ctx: createServeCtx(repo, grants, {
      ...(options.integrations && { integrations: options.integrations }),
      ...(options.delegations && { delegations: options.delegations }),
    }),
    enabled: () => true,
    authenticate: () => Promise.resolve(options.token ?? callerToken()),
    origin: () => ({ bindHost: "127.0.0.1", tlsEnabled: false }),
    readHealth: () => Promise.resolve({}),
  });
  const response = await route.handle(
    new Request("http://127.0.0.1:8080/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer mcp-data-test.secret",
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
    "10.0.0.9",
  );
  assertEquals(response.status, 200);
  return (await response.json()).result as ToolResult;
}

const SENSITIVE_REF = "${{ vault.get('team', 'db-password') }}";

async function withData(
  fn: (
    repo: ServeRepo,
    models: { open: Definition; secret: Definition },
  ) => Promise<void>,
): Promise<void> {
  resetRateLimitState();
  await withServeRepo(async (repo) => {
    const open = await saveModel(repo, "open");
    const secret = await saveModel(repo, "secret");
    await saveData(repo, open, "status");
    await saveData(repo, secret, "status");
    const sensitive = Data.create({
      name: "creds",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: {
        type: "resource",
        modelName: open.name,
        "_swamp.sensitiveFields": "password",
      },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${repo.modelType.normalized}:${open.id}`,
      },
    });
    await repo.repoContext.unifiedDataRepo.save(
      repo.modelType,
      open.id,
      sensitive,
      new TextEncoder().encode(
        JSON.stringify({ user: "app", password: SENSITIVE_REF }),
      ),
    );
    await fn(repo, { open, secret });
  });
}

const READS_OPEN_DATA = [
  grant({ actions: ["read"], resource: { kind: "data", pattern: "open" } }),
];

function namesOf(result: ToolResult, key = "results"): string[] {
  return (result.structuredContent?.[key] as { modelName: string }[])
    .map((r) => r.modelName).sort();
}

Deno.test("serve /mcp data: data_search lists only the data the grants let the token read", async () => {
  await withData(async (repo) => {
    const result = await callTool(repo, READS_OPEN_DATA, "data_search", {});
    assertEquals(result.isError, undefined);
    assertEquals(namesOf(result), ["open", "open"]);
  });
});

Deno.test("serve /mcp data: data_search's limit and limited count only readable items", async () => {
  await withData(async (repo, { secret }) => {
    for (let i = 0; i < 3; i++) await saveData(repo, secret, `later-${i}`);

    const page = await callTool(repo, READS_OPEN_DATA, "data_search", {
      limit: 2,
    });
    assertEquals(namesOf(page), ["open", "open"]);
    assertEquals(page.structuredContent?.limited, false);

    const cut = await callTool(repo, READS_OPEN_DATA, "data_search", {
      limit: 1,
    });
    assertEquals(namesOf(cut), ["open"]);
    assertEquals(cut.structuredContent?.limited, true);

    const search = async (query: string) =>
      (await callTool(repo, READS_OPEN_DATA, "data_search", {
        query,
        limit: 1,
      })).structuredContent;
    assertEquals(await search("later"), await search("no-such-text"));
  });
});

Deno.test("serve /mcp data: data_query matches only readable data, and never another behavior's", async () => {
  await withData(async (repo) => {
    const all = await callTool(repo, READS_OPEN_DATA, "data_query", {
      predicate: 'name == "status"',
    });
    assertEquals(all.isError, undefined);
    assertEquals(namesOf(all), ["open"]);
    assertEquals(all.structuredContent?.total, 1);

    const aimed = await callTool(repo, READS_OPEN_DATA, "data_query", {
      predicate: 'modelName == "secret"',
    });
    assertEquals(aimed.structuredContent?.results, []);
  });
});

Deno.test("serve /mcp data: data_get reads a readable item, and a refused one reads the same as a missing one", async () => {
  await withData(async (repo) => {
    const readable = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "open",
      name: "status",
    });
    assertEquals(readable.isError, undefined);
    assertEquals(
      JSON.parse(String(readable.structuredContent?.content)),
      { value: "status" },
    );
    assertEquals(readable.structuredContent?.contentPath, undefined);
    assertEquals(readable.content[0].text.includes(repo.repoDir), false);

    const refused = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "secret",
      name: "status",
    });
    const missing = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "nobody",
      name: "status",
    });
    assertEquals(refused.content[0].text, HIDDEN_DATA_TEXT);
    assertEquals(missing.content[0].text, HIDDEN_DATA_TEXT);
  });
});

Deno.test("serve /mcp data: a token with no data grant is refused every data tool", async () => {
  await withData(async (repo) => {
    const workflowsOnly = [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
      }),
    ];
    for (
      const [name, args] of [
        ["data_search", {}],
        ["data_query", { predicate: "true" }],
      ] as const
    ) {
      const result = await callTool(repo, workflowsOnly, name, args);
      assertEquals(result.content[0].text, NO_DATA_TEXT, name);
    }
    const get = await callTool(repo, workflowsOnly, "data_get", {
      behavior: "open",
      name: "status",
    });
    assertEquals(get.content[0].text, HIDDEN_DATA_TEXT);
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

Deno.test("serve /mcp data: a delegated token under a ceiling that names no data is refused data the member may read", async () => {
  await withData(async (repo) => {
    const token = callerToken({
      client: "integration:claude",
      delegation: "claude",
    });
    const query = await callTool(repo, READS_OPEN_DATA, "data_query", {
      predicate: "true",
    }, { token, integrations: WORKFLOW_ONLY_CEILING });
    assertEquals(query.isError, true);
    const get = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "open",
      name: "status",
    }, { token, integrations: WORKFLOW_ONLY_CEILING });
    assertEquals(get.isError, true);
  });
});

Deno.test("serve /mcp data: a sensitive field reads as its vault reference, never a secret", async () => {
  await withData(async (repo) => {
    const query = await callTool(repo, READS_OPEN_DATA, "data_query", {
      predicate: 'name == "creds"',
      select: "attributes.password",
    });
    assertEquals(query.structuredContent?.values, [SENSITIVE_REF]);
    const get = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "open",
      name: "creds",
    });
    assertStringIncludes(String(get.structuredContent?.content), SENSITIVE_REF);
  });
});

Deno.test("serve /mcp data: every data tool is read-only", () => {
  for (const t of MCP_TOOLS.filter((t) => t.name.startsWith("data_"))) {
    assertEquals(t.annotations.readOnlyHint, true, t.name);
  }
});

// one ceiling serves as both the integration's standing and the delegation's
function underCeiling(resource: string) {
  const ceiling = Ceiling.parse({
    version: 1,
    ceiling: [{ actions: ["read"], resource }],
  });
  return {
    token: callerToken({ client: "integration:claude", delegation: "claude" }),
    integrations: {
      standingOf: () => ({ kind: "active", ceiling }),
    } as IntegrationLookup,
    delegations: {
      standingOf: () => ({ kind: "standing", ceiling }),
      recordOf: (id: string) => ({ integrationId: id }) as DelegationRecord,
    } as DelegationLookup,
  };
}

const READS_ALL_DATA = [
  grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
];

Deno.test("serve /mcp data: a delegated token whose ceiling names a data read reads matching data, and not data outside the ceiling", async () => {
  await withData(async (repo) => {
    const options = underCeiling("data:open");
    const query = await callTool(repo, READS_ALL_DATA, "data_query", {
      predicate: 'name == "status"',
    }, options);
    assertEquals(query.isError, undefined);
    assertEquals(namesOf(query), ["open"]);
    const open = await callTool(repo, READS_ALL_DATA, "data_get", {
      behavior: "open",
      name: "status",
    }, options);
    assertEquals(open.isError, undefined);
    const secret = await callTool(repo, READS_ALL_DATA, "data_get", {
      behavior: "secret",
      name: "status",
    }, options);
    assertEquals(secret.content[0].text, HIDDEN_DATA_TEXT);
  });
});

Deno.test("serve /mcp data: a delegated token whose ceiling names every data read still reads only what the member may", async () => {
  await withData(async (repo) => {
    const options = underCeiling("data:*");
    const search = await callTool(
      repo,
      READS_OPEN_DATA,
      "data_search",
      {},
      options,
    );
    assertEquals(namesOf(search), ["open", "open"]);
    const secret = await callTool(repo, READS_OPEN_DATA, "data_get", {
      behavior: "secret",
      name: "status",
    }, options);
    assertEquals(secret.content[0].text, HIDDEN_DATA_TEXT);
  });
});
