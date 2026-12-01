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
import { parsePrincipal } from "../../domain/access/principal.ts";
import type { HttpCaller } from "../http_caller_auth.ts";
import {
  MCP_TOOLS,
  type McpRequestType,
  type McpToolDeps,
  type ServeReply,
} from "./tools.ts";

const CALLER: HttpCaller = {
  access: {
    principal: parsePrincipal("user:alice"),
    collectives: [],
    groups: [],
    sourceIp: "127.0.0.1",
  },
  principal: "user:alice",
};

function tool(name: string) {
  const found = MCP_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function depsAnswering(
  reply: ServeReply,
  extra: Partial<McpToolDeps> = {},
): McpToolDeps & {
  sent: { type: McpRequestType; payload: Record<string, unknown> }[];
} {
  const sent: { type: McpRequestType; payload: Record<string, unknown> }[] = [];
  return {
    sent,
    dispatch: (_caller, type, payload) => {
      sent.push({ type, payload });
      return Promise.resolve(reply);
    },
    health: () => Promise.resolve({ status: "ok" }),
    ...extra,
  };
}

Deno.test("MCP_TOOLS: three tools, each read-only by its name and schema", () => {
  assertEquals(
    MCP_TOOLS.map((t) => t.name).sort(),
    ["health", "workflow_get", "workflow_search"],
  );
  for (const t of MCP_TOOLS) {
    assertEquals(/^[A-Za-z0-9_.-]{1,128}$/.test(t.name), true);
    assertEquals(
      t.inputSchema.safeParse({}).success || t.name === "workflow_get",
      true,
    );
  }
});

Deno.test("workflow_search: sends workflow.search with a default limit and answers results and total", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: { data: { results: [{ id: "w1", name: "deploy" }] }, total: 1 },
  });
  const result = await tool("workflow_search").run(
    { query: "dep" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "workflow.search",
    payload: { query: "dep", limit: 50 },
  }]);
  assertEquals(result.isError, undefined);
  assertEquals(result.structuredContent, {
    results: [{ id: "w1", name: "deploy" }],
    total: 1,
  });
  assertEquals(JSON.parse(result.content[0].text), result.structuredContent);
});

Deno.test("workflow_search: the limit is capped by the schema", () => {
  const schema = tool("workflow_search").inputSchema;
  assertEquals(schema.safeParse({ limit: 200 }).success, true);
  assertEquals(schema.safeParse({ limit: 201 }).success, false);
});

Deno.test("workflow_get: sends the workflow as workflowIdOrName and answers its data", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: { data: { name: "deploy" } },
  });
  const result = await tool("workflow_get").run(
    { workflow: "deploy" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "workflow.get",
    payload: { workflowIdOrName: "deploy" },
  }]);
  assertEquals(result.structuredContent, { name: "deploy" });
});

Deno.test("workflow_get: a refusal is a tool error carrying serve's code and message", async () => {
  const result = await tool("workflow_get").run(
    { workflow: "secret-deploy" },
    CALLER,
    depsAnswering({
      ok: false,
      code: "permission_denied",
      message: "Permission denied: read workflow",
    }),
  );
  assertEquals(result.isError, true);
  assertEquals(
    result.content[0].text,
    "permission_denied: Permission denied: read workflow",
  );
});

Deno.test("workflow_search: a server failure's message is replaced, so no internal detail reaches the caller", async () => {
  const result = await tool("workflow_search").run(
    {},
    CALLER,
    depsAnswering({
      ok: false,
      code: "workflow_search_failed",
      message: "ENOENT /srv/repo/.swamp/x",
    }),
  );
  assertEquals(result.isError, true);
  assertEquals(result.content[0].text.includes("/srv/repo"), false);
  assertStringIncludes(result.content[0].text, "workflow_search_failed");
});

Deno.test("health: answers the narrowed snapshot the deps give for the caller", async () => {
  let asked: HttpCaller | undefined;
  const result = await tool("health").run(
    {},
    CALLER,
    depsAnswering(
      { ok: true, payload: null },
      {
        health: (caller) => {
          asked = caller;
          return Promise.resolve({ activeRuns: [] });
        },
      },
    ),
  );
  assertEquals(asked, CALLER);
  assertEquals(result.structuredContent, { activeRuns: [] });
});

Deno.test("workspace: omitted or naming this serve's own workspace, the tool answers", async () => {
  const deps = depsAnswering({ ok: true, payload: { data: {} } }, {
    workspace: "edge-dns",
  });
  const named = await tool("workflow_get").run(
    { workflow: "w", workspace: "edge-dns" },
    CALLER,
    deps,
  );
  const omitted = await tool("workflow_get").run(
    { workflow: "w" },
    CALLER,
    deps,
  );
  assertEquals(named.isError, undefined);
  assertEquals(omitted.isError, undefined);
  assertEquals(deps.sent.length, 2);
});

Deno.test("workspace: another workspace is refused before any request, naming its own /mcp address", async () => {
  const deps = depsAnswering({ ok: true, payload: {} }, {
    workspace: "edge-dns",
    hostAddress: "https://serve.acme.internal",
  });
  const result = await tool("workflow_search").run(
    { workspace: "cost-reports" },
    CALLER,
    deps,
  );
  assertEquals(result.isError, true);
  assertStringIncludes(
    result.content[0].text,
    "https://serve.acme.internal/w/cost-reports/mcp",
  );
  assertEquals(deps.sent, []);
});

Deno.test("workspace: a bare serve refuses any workspace name, since it has none", async () => {
  const deps = depsAnswering({ ok: true, payload: {} });
  const result = await tool("health").run(
    { workspace: "edge-dns" },
    CALLER,
    deps,
  );
  assertEquals(result.isError, true);
  assertStringIncludes(result.content[0].text, "this server's own workspace");
});
