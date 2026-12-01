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
  HIDDEN_RUN_TEXT,
  keptLines,
  LOG_MAX_BYTES,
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

Deno.test("MCP_TOOLS: fourteen tools with valid names, and only workflow_* tools write", () => {
  assertEquals(MCP_TOOLS.length, 14);
  for (const t of MCP_TOOLS) {
    assertEquals(/^[A-Za-z0-9_.-]{1,128}$/.test(t.name), true);
    assertEquals(t.annotations.openWorldHint, false);
    assertEquals(t.annotations.readOnlyHint, !t.annotations.destructiveHint);
  }
  assertEquals(
    MCP_TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)
      .sort(),
    [
      "workflow_approve",
      "workflow_cancel",
      "workflow_reject",
      "workflow_resume",
      "workflow_run",
      "workflow_signal",
    ],
  );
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

const RUN_ID = "0b6a0f4e-7f53-4c4b-9a43-0c7a4f6d2b11";
const OTHER_RUN = "7c1d1f7e-2b2a-4c55-8a1c-5d0e7f9a3c22";

Deno.test("workflow_run: makes up an idempotency key when none is given, and returns it", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: { runId: RUN_ID, workflowName: "deploy", replayed: false },
  });
  const result = await tool("workflow_run").run(
    { workflow: "deploy" },
    CALLER,
    deps,
  );
  const key = deps.sent[0].payload.idempotencyKey;
  assertEquals(typeof key, "string");
  assertEquals(result.structuredContent?.idempotencyKey, key);
  assertEquals(result.structuredContent?.runId, RUN_ID);
});

Deno.test("workflow_run: inputs over the action route's body limit are refused before any request", async () => {
  const deps = depsAnswering({ ok: true, payload: {} });
  const result = await tool("workflow_run").run(
    { workflow: "deploy", inputs: { big: "x".repeat(129 * 1024) } },
    CALLER,
    deps,
  );
  assertEquals(result.isError, true);
  assertStringIncludes(result.content[0].text, "invalid_request");
  assertEquals(deps.sent, []);
});

Deno.test("workflow_run_get: a run id must be a full id", () => {
  const schema = tool("workflow_run_get").inputSchema;
  assertEquals(schema.safeParse({ runId: RUN_ID }).success, true);
  assertEquals(schema.safeParse({ runId: "0b6a0f4e" }).success, false);
});

Deno.test("workflow_run_logs: sends a bounded tail and answers the lines without the server path", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        type: "log",
        log: { lines: ["a", "b"], path: "/srv/repo/.swamp/run.log" },
      },
    },
  });
  const result = await tool("workflow_run_logs").run(
    { runId: RUN_ID },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "workflow.history.logs",
    payload: { runIdOrWorkflow: RUN_ID, tail: 200 },
  }]);
  assertEquals(result.structuredContent, {
    runId: RUN_ID,
    lines: ["a", "b"],
    truncated: false,
  });
  assertEquals(
    tool("workflow_run_logs").inputSchema.safeParse({
      runId: RUN_ID,
      tail: 1001,
    }).success,
    false,
  );
});

Deno.test("keptLines: keeps whole lines from the end within the byte limit and says it cut", () => {
  const line = "x".repeat(1023);
  const lines = Array.from({ length: 100 }, (_, i) => `${i}${line}`);
  const kept = keptLines(lines);
  assertEquals(kept.truncated, true);
  assertEquals(kept.lines.at(-1), lines.at(-1));
  const bytes = kept.lines.reduce((n, l) => n + l.length + 1, 0);
  assertEquals(bytes <= LOG_MAX_BYTES, true);
  assertEquals(kept.lines.every((l) => lines.includes(l)), true);
  assertEquals(keptLines(["a"]), { lines: ["a"], truncated: false });
});

Deno.test("workflow_run_list: names the workflow exactly and answers runs and total", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: { data: { results: [{ runId: RUN_ID }] }, total: 1 },
  });
  const result = await tool("workflow_run_list").run(
    { workflow: "deploy", status: "suspended" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent[0].payload, {
    workflows: ["deploy"],
    status: "suspended",
    limit: 20,
  });
  assertEquals(result.structuredContent, {
    runs: [{ runId: RUN_ID }],
    total: 1,
  });
});

Deno.test("workflow_approval_list and workflow_wait_list: narrowed to one run when asked", async () => {
  const approvals = await tool("workflow_approval_list").run(
    { runId: RUN_ID.toUpperCase() },
    CALLER,
    depsAnswering({
      ok: true,
      payload: { approvals: [{ runId: RUN_ID }, { runId: OTHER_RUN }] },
    }),
  );
  assertEquals(approvals.structuredContent, {
    approvals: [{ runId: RUN_ID }],
  });
  const waits = await tool("workflow_wait_list").run(
    { runId: OTHER_RUN },
    CALLER,
    depsAnswering({
      ok: true,
      payload: { data: { waits: [{ runId: RUN_ID }, { runId: OTHER_RUN }] } },
    }),
  );
  assertEquals(waits.structuredContent, { waits: [{ runId: OTHER_RUN }] });
});

Deno.test("workflow_approve: sends the gate the approval list named", async () => {
  const deps = depsAnswering({ ok: true, payload: { autoResumed: true } });
  await tool("workflow_approve").run(
    {
      runId: RUN_ID,
      workflow: "deploy",
      step: "gate",
      job: "main",
      suspendedAt: "2026-11-01T00:00:00.000Z",
      reason: "ok",
    },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "workflow.approve",
    payload: {
      workflowIdOrName: "deploy",
      runId: RUN_ID,
      stepName: "gate",
      jobName: "main",
      suspendedAt: "2026-11-01T00:00:00.000Z",
      reason: "ok",
    },
  }]);
});

Deno.test("workflow_signal: takes a wait id, or a workflow and key, never both or neither", async () => {
  const deps = depsAnswering({ ok: true, payload: { data: {} } });
  for (
    const args of [
      { payload: 1 },
      { waitId: "w", workflow: "deploy", key: "k", payload: 1 },
      { workflow: "deploy", payload: 1 },
      { waitId: "0b6a0f4e-7f53-4c4b-9a43-0c7a4f6d2b11", key: "k", payload: 1 },
    ]
  ) {
    const result = await tool("workflow_signal").run(args, CALLER, deps);
    assertEquals(result.isError, true, JSON.stringify(args));
  }
  assertEquals(deps.sent, []);
  await tool("workflow_signal").run(
    { workflow: "deploy", key: "k", payload: { ok: true } },
    CALLER,
    deps,
  );
  assertEquals(deps.sent[0].payload, {
    workflow: "deploy",
    key: "k",
    payload: { ok: true },
  });
});

Deno.test("workflow_cancel: a missing or refused run reads as hidden, any other refusal as not cancellable", async () => {
  const hidden = await tool("workflow_cancel").run(
    { runId: RUN_ID },
    CALLER,
    depsAnswering({
      ok: false,
      code: "workflow_cancel_failed",
      message: `No cancellable run with id ${RUN_ID}`,
    }),
  );
  assertEquals(hidden.content[0].text, HIDDEN_RUN_TEXT);
  const done = await tool("workflow_cancel").run(
    { runId: RUN_ID },
    CALLER,
    depsAnswering({
      ok: false,
      code: "workflow_cancel_failed",
      message: "Run is not suspended",
    }),
  );
  assertEquals(
    done.content[0].text,
    "run_not_cancellable: Run is not suspended",
  );
});

Deno.test("workflow_resume: a refusal naming the gate the run waits at says which gate", async () => {
  const result = await tool("workflow_resume").run(
    { runId: RUN_ID, workflow: "deploy" },
    CALLER,
    depsAnswering({
      ok: false,
      code: "awaiting_approval",
      message: "decide the gate instead of resuming",
      details: { gate: { job: "main", step: "gate" } },
    }),
  );
  assertStringIncludes(result.content[0].text, "awaiting_approval");
  assertStringIncludes(result.content[0].text, "job main, step gate");
});
