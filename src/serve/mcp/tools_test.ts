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
  cutContent,
  DATA_REPLY_MAX_BYTES,
  HIDDEN_BEHAVIOR_TEXT,
  HIDDEN_DATA_TEXT,
  HIDDEN_LATEST_RUN_TEXT,
  HIDDEN_METHOD_RUN_TEXT,
  HIDDEN_RUN_TEXT,
  keptLines,
  LOG_MAX_BYTES,
  MCP_TOOLS,
  type McpRequestType,
  type McpToolDeps,
  NO_DATA_TEXT,
} from "./tools.ts";
import type { ServeReply } from "../request_dispatch.ts";

const CALLER: HttpCaller = {
  access: {
    principal: parsePrincipal("user:alice"),
    collectives: [],
    groups: [],
    sourceIp: "127.0.0.1",
    agent: undefined,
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

Deno.test("MCP_TOOLS: twenty-three tools with valid names, and only the run and decision tools write", () => {
  assertEquals(MCP_TOOLS.length, 23);
  for (const t of MCP_TOOLS) {
    assertEquals(/^[A-Za-z0-9_.-]{1,128}$/.test(t.name), true);
    assertEquals(t.annotations.openWorldHint, false);
    assertEquals(t.annotations.readOnlyHint, !t.annotations.destructiveHint);
  }
  assertEquals(
    MCP_TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)
      .sort(),
    [
      "behavior_run",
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
    warnings: [],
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
  const approveTool = tool("workflow_approve");
  const args = approveTool.inputSchema.parse({
    runId: RUN_ID,
    workflow: "deploy",
    step: "gate",
    job: "main",
    suspendedAt: "2026-11-01T00:00:00.000Z",
    reason: "ok",
    idempotencyKey: "receipt-1",
  });
  assertEquals(args.idempotencyKey, "receipt-1");
  await approveTool.run(
    args,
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
      idempotencyKey: "receipt-1",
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
      {
        waitId: "0b6a0f4e-7f53-4c4b-9a43-0c7a4f6d2b11",
        scope: "s",
        payload: 1,
      },
      { scope: "s", payload: 1 },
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
  await tool("workflow_signal").run(
    { workflow: "deploy", key: "k", scope: "CHG-1", payload: 1 },
    CALLER,
    deps,
  );
  assertEquals(deps.sent[1].payload, {
    workflow: "deploy",
    key: "k",
    scope: "CHG-1",
    payload: 1,
  });
});

Deno.test("workflow_signal: a scope out of form is refused by the tool's schema", () => {
  const { inputSchema } = tool("workflow_signal");
  const args = { workflow: "deploy", key: "k", payload: 1 };
  assertEquals(
    inputSchema.safeParse({ ...args, scope: "CHG-1" }).success,
    true,
  );
  for (const scope of ["", "a\nb", "x".repeat(257), 7]) {
    assertEquals(inputSchema.safeParse({ ...args, scope }).success, false);
  }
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

Deno.test("data_search: maps behavior to model, defaults the limit and answers metadata", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        query: "web",
        filters: {},
        results: [{ id: "d1", name: "web", modelName: "deploy" }],
        total: 1,
        limited: false,
      },
    },
  });
  const result = await tool("data_search").run(
    { query: "web", behavior: "deploy", tags: { env: "prod" } },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "data.search",
    payload: {
      query: "web",
      model: "deploy",
      tags: { env: "prod" },
      limit: 50,
    },
  }]);
  assertEquals(result.structuredContent, {
    results: [{ id: "d1", name: "web", modelName: "deploy" }],
    limited: false,
    truncated: false,
  });
});

Deno.test("data_search and data_query: the limit is capped by the schema at 200", () => {
  for (const name of ["data_search", "data_query"]) {
    const schema = tool(name).inputSchema;
    const base = name === "data_query" ? { predicate: "true" } : {};
    assertEquals(schema.safeParse({ ...base, limit: 200 }).success, true);
    assertEquals(schema.safeParse({ ...base, limit: 201 }).success, false);
  }
});

Deno.test("data_query: sends predicate, select, sort and cursor, and strips each record's path", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        predicate: "true",
        results: [{ id: "d1", name: "web", path: "/srv/repo/x" }],
        total: 1,
        limited: true,
        nextCursor: "c2",
      },
    },
  });
  const result = await tool("data_query").run(
    {
      predicate: 'modelName == "deploy"',
      sortBy: "createdAt",
      sortDirection: "asc",
      cursor: "c1",
      limit: 10,
    },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "data.query",
    payload: {
      predicate: 'modelName == "deploy"',
      sort: { field: "createdAt", direction: "asc" },
      cursor: "c1",
      limit: 10,
    },
  }]);
  assertEquals(result.structuredContent, {
    results: [{ id: "d1", name: "web" }],
    total: 1,
    limited: true,
    nextCursor: "c2",
    truncated: false,
  });
});

Deno.test("data_query: a cursor without sortBy is refused before serve is asked", async () => {
  const deps = depsAnswering({ ok: true, payload: {} });
  const result = await tool("data_query").run(
    { predicate: "true", cursor: "c1" },
    CALLER,
    deps,
  );
  assertEquals(result.isError, true);
  assertEquals(deps.sent.length, 0);
});

Deno.test("data_query: a projection answers its values", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        predicate: "true",
        select: "name",
        results: [],
        projected: { shape: "scalar", values: ["a", "b"] },
        total: 2,
        limited: false,
      },
    },
  });
  const result = await tool("data_query").run(
    { predicate: "true", select: "name" },
    CALLER,
    deps,
  );
  assertEquals(result.structuredContent?.values, ["a", "b"]);
});

Deno.test("data_query: a reply over the cap keeps whole records and is marked truncated", async () => {
  const big = "x".repeat(DATA_REPLY_MAX_BYTES / 4);
  const records = Array.from({ length: 6 }, (_, i) => ({
    id: `d${i}`,
    attributes: { big },
  }));
  const deps = depsAnswering({
    ok: true,
    payload: { data: { results: records, total: 6, limited: false } },
  });
  const result = await tool("data_query").run(
    { predicate: "true" },
    CALLER,
    deps,
  );
  const content = result.structuredContent!;
  assertEquals(content.truncated, true);
  assertEquals(content.kept, 3);
  assertEquals((content.results as unknown[]).length, 3);
  assertEquals(
    content.hint,
    "The reply was cut to fit; narrow it with select, a tighter predicate or a smaller limit.",
  );
  assertEquals(
    new TextEncoder().encode(JSON.stringify(content)).length <
      DATA_REPLY_MAX_BYTES + 1024,
    true,
  );
});

Deno.test("data_search: a reply over the cap names only what data_search accepts", async () => {
  const big = "x".repeat(DATA_REPLY_MAX_BYTES / 4);
  const records = Array.from({ length: 6 }, (_, i) => ({
    id: `d${i}`,
    attributes: { big },
  }));
  const result = await tool("data_search").run(
    {},
    CALLER,
    depsAnswering({
      ok: true,
      payload: { data: { results: records, limited: false } },
    }),
  );
  const content = result.structuredContent!;
  assertEquals(content.truncated, true);
  assertEquals(
    content.hint,
    "The reply was cut to fit; narrow it with a tighter query, behavior, workflow, type, tags or since, or a smaller limit.",
  );
});

Deno.test("data_query: a single record over the cap keeps its identity, without attributes or content", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        results: [{
          id: "d1",
          name: "huge",
          attributes: { big: "x".repeat(DATA_REPLY_MAX_BYTES) },
          content: "y",
        }],
        total: 1,
        limited: false,
      },
    },
  });
  const result = await tool("data_query").run(
    { predicate: "true" },
    CALLER,
    deps,
  );
  const [only] = result.structuredContent!.results as Record<string, unknown>[];
  assertEquals(only.id, "d1");
  assertEquals(only.attributes, undefined);
  assertEquals(only.content, undefined);
  assertStringIncludes(String(only.omitted), "data_get");
});

Deno.test("data_get: needs behavior or workflow, never both, runId only with workflow and behaviorType only with behavior", async () => {
  const deps = depsAnswering({ ok: true, payload: {} });
  for (
    const args of [
      { name: "x" },
      { name: "x", behavior: "a", workflow: "b" },
      { name: "x", behavior: "a", runId: crypto.randomUUID() },
      { name: "x", workflow: "b", behaviorType: "swamp/serve-share" },
    ]
  ) {
    const result = await tool("data_get").run(args, CALLER, deps);
    assertEquals(result.isError, true);
  }
  assertEquals(deps.sent.length, 0);
});

Deno.test("data_get: sends one whole data.get and drops server paths and CLI hints", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        id: "d1",
        name: "web",
        modelName: "deploy",
        contentType: "application/json",
        contentPath: "/srv/repo/.swamp/data/x",
        content: '{"a":1}',
        contentEncoding: "utf-8",
        warnings: ["use data query"],
        replacementQuery: "swamp data query ...",
        latestRunQuery: "swamp data query ...",
        alternatives: [{ modelName: "other", replacementQuery: "q" }],
      },
    },
  });
  const result = await tool("data_get").run(
    { name: "web", behavior: "deploy", version: 2 },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "data.get",
    payload: {
      dataName: "web",
      modelIdOrName: "deploy",
      version: 2,
      includeContent: true,
    },
  }]);
  assertEquals(result.structuredContent, {
    id: "d1",
    name: "web",
    modelName: "deploy",
    contentType: "application/json",
    alternatives: [{ modelName: "other" }],
    content: '{"a":1}',
    truncated: false,
    contentLength: 7,
  });
});

Deno.test("data_get: sends behaviorType as the data.get model type", async () => {
  const deps = depsAnswering({ ok: true, payload: { data: { id: "d1" } } });
  await tool("data_get").run(
    { name: "web", behavior: "edge-1", behaviorType: "swamp/serve-share" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "data.get",
    payload: {
      dataName: "web",
      modelIdOrName: "edge-1",
      modelType: "swamp/serve-share",
      includeContent: true,
    },
  }]);
});

Deno.test("data_get: binary content is not returned", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: { id: "d1", content: "AAEC", contentEncoding: "base64" },
    },
  });
  const result = await tool("data_get").run(
    { name: "img", behavior: "deploy" },
    CALLER,
    deps,
  );
  assertEquals(result.structuredContent?.content, undefined);
  assertStringIncludes(
    String(result.structuredContent?.contentOmitted),
    "Binary",
  );
});

Deno.test("cutContent: cuts at the cap on a character boundary and gives the full length", () => {
  const text = "a".repeat(DATA_REPLY_MAX_BYTES - 1) + "é" + "tail";
  const cut = cutContent(text);
  assertEquals(cut.truncated, true);
  assertEquals(cut.content, "a".repeat(DATA_REPLY_MAX_BYTES - 1));
  assertEquals(cut.contentLength, new TextEncoder().encode(text).length);
  assertEquals(cutContent("short"), {
    content: "short",
    truncated: false,
    contentLength: 5,
  });
});

Deno.test("data_get: refused and missing read alike; consent and other refusals keep their own text", async () => {
  for (
    const code of [
      "unauthorized",
      "forbidden",
      "permission_denied",
      "access_not_configured",
      "not_found",
    ]
  ) {
    const result = await tool("data_get").run(
      { name: "x", behavior: "secret" },
      CALLER,
      depsAnswering({ ok: false, code, message: "data:secret is denied" }),
    );
    assertEquals(result.content[0].text, HIDDEN_DATA_TEXT, code);
  }
  const consent = await tool("data_get").run(
    { name: "x", behavior: "b" },
    CALLER,
    depsAnswering({
      ok: false,
      code: "consent_required",
      message: "Ask the member to connect again",
    }),
  );
  assertEquals(
    consent.content[0].text,
    "consent_required: Ask the member to connect again",
  );
  const failed = await tool("data_get").run(
    { name: "x", behavior: "b" },
    CALLER,
    depsAnswering({
      ok: false,
      code: "data_get_failed",
      message: "Version 9 not found",
    }),
  );
  assertEquals(failed.content[0].text, "data_get_failed: Version 9 not found");
});

Deno.test("data_search and data_query: a caller with no data read is told so without naming anything", async () => {
  for (
    const [name, args] of [
      ["data_search", {}],
      ["data_query", { predicate: "true" }],
    ] as const
  ) {
    const result = await tool(name).run(
      args,
      CALLER,
      depsAnswering({
        ok: false,
        code: "unauthorized",
        message: "does not have 'read' on data:*",
      }),
    );
    assertEquals(result.content[0].text, NO_DATA_TEXT, name);
  }
  const cel = await tool("data_query").run(
    { predicate: "nope(" },
    CALLER,
    depsAnswering({
      ok: false,
      code: "data_query_failed",
      message: "Syntax error at 5",
    }),
  );
  assertEquals(cel.content[0].text, "data_query_failed: Syntax error at 5");
  const server = await tool("data_query").run(
    { predicate: "true" },
    CALLER,
    depsAnswering({ ok: false, code: "internal_error", message: "/srv/x" }),
  );
  assertEquals(
    server.content[0].text,
    "internal_error: The server could not answer; its log has the cause.",
  );
});

function depsRouting(
  replies: Partial<Record<McpRequestType, ServeReply>>,
  extra: Partial<McpToolDeps> = {},
): McpToolDeps & {
  sent: { type: McpRequestType; payload: Record<string, unknown> }[];
} {
  const sent: { type: McpRequestType; payload: Record<string, unknown> }[] = [];
  return {
    sent,
    dispatch: (_caller, type, payload) => {
      sent.push({ type, payload });
      return Promise.resolve(
        replies[type] ?? { ok: false, code: "not_found", message: "none" },
      );
    },
    health: () => Promise.resolve({ activeRuns: [] }),
    ...extra,
  };
}

Deno.test("behavior_search: pages serve's full list itself", async () => {
  const results = Array.from({ length: 5 }, (_, i) => ({ name: `b${i}` }));
  const deps = depsAnswering({
    ok: true,
    payload: { data: { query: "", results } },
  });
  const result = await tool("behavior_search").run(
    { query: "b", limit: 2, offset: 1 },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{ type: "model.search", payload: { query: "b" } }]);
  assertEquals(result.structuredContent, {
    results: [{ name: "b1" }, { name: "b2" }],
    total: 5,
    warnings: [],
  });
});

Deno.test("behavior_search: state and adopt reach serve's search, whose read and run rules apply", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: { data: { query: "", results: [] } },
  });
  await tool("behavior_search").run(
    { state: ["draft"], adopt: true },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "model.search",
    payload: { state: ["draft"], adopt: true },
  }]);
});

Deno.test("behavior_search: a warning names the other workspace's endpoint, not a CLI flag or the refused workspace argument", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        query: "workspace:apps",
        results: [],
        warnings: [
          {
            code: "workspace_not_searched",
            workspace: "apps",
            scope: "current_repo",
            currentWorkspace: "infra",
          },
          { code: "from_a_newer_serve", workspace: "x" },
        ],
      },
    },
  });
  const result = await tool("behavior_search").run(
    { query: "workspace:apps" },
    CALLER,
    deps,
  );
  assertEquals(result.structuredContent?.warnings, [{
    code: "workspace_not_searched",
    workspace: "apps",
    scope: "current_repo",
    currentWorkspace: "infra",
    message:
      'workspace:apps only filters the workspace this endpoint answers for, "infra"; connect to that workspace\'s own address to search that workspace',
  }]);
  assertEquals(result.content[0].text.includes("--workspace"), false);
});

Deno.test("workflow_search: passes serve's warnings through, worded for MCP", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        results: [],
        warnings: [{
          code: "foreign_filter",
          term: "type:aws",
          prefix: "type:",
          understoodBy: "behavior",
        }],
      },
      total: 0,
    },
  });
  const result = await tool("workflow_search").run(
    { query: "type:aws" },
    CALLER,
    deps,
  );
  assertEquals(
    (result.structuredContent?.warnings as { message: string }[])[0].message,
    'type: filters behavior search only, so "type:aws" was matched as text; try behavior_search',
  );
});

Deno.test("behavior_type_search: filters by query in the tool, since serve answers every type", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        query: "",
        results: [
          { raw: "@a/http", normalized: "@a/http" },
          { raw: "@a/shell", normalized: "@a/shell" },
        ],
      },
    },
  });
  const result = await tool("behavior_type_search").run(
    { query: "HTTP" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent[0].payload, {});
  assertEquals(result.structuredContent?.results, [{
    raw: "@a/http",
    normalized: "@a/http",
  }]);
});

Deno.test("behavior_get: a refused behavior reads the same as a missing one", async () => {
  for (const code of ["unauthorized", "not_found", "access_not_configured"]) {
    const result = await tool("behavior_get").run(
      { behavior: "secret" },
      CALLER,
      depsAnswering({ ok: false, code, message: "model:secret denied" }),
    );
    assertEquals(result.content[0].text, HIDDEN_BEHAVIOR_TEXT, code);
  }
  const deps = depsAnswering({
    ok: true,
    payload: { data: { name: "deploy", methods: [{ name: "rollout" }] } },
  });
  const got = await tool("behavior_get").run(
    { behavior: "deploy" },
    CALLER,
    deps,
  );
  assertEquals(deps.sent[0], {
    type: "model.get",
    payload: { modelIdOrName: "deploy" },
  });
  assertEquals(got.structuredContent?.methods, [{ name: "rollout" }]);
});

Deno.test("behavior_run: sends literal inputs and answers the run id with what it ran", async () => {
  const runId = crypto.randomUUID();
  const deps = depsAnswering({ ok: true, payload: { runId } });
  const result = await tool("behavior_run").run(
    { behavior: "deploy", method: "rollout", inputs: { v: "${{ x }}" } },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "model.method.run",
    payload: {
      modelIdOrName: "deploy",
      methodName: "rollout",
      inputs: { v: "${{ x }}" },
      literalInputs: true,
    },
  }]);
  assertEquals(result.structuredContent, {
    runId,
    behavior: "deploy",
    method: "rollout",
  });
});

Deno.test("behavior_run: past the deadline says to read the latest run before retrying", async () => {
  const result = await tool("behavior_run").run(
    { behavior: "deploy", method: "rollout" },
    CALLER,
    depsAnswering({ ok: false, code: "still_working", message: "" }),
  );
  assertStringIncludes(result.content[0].text, "behavior_run_get");
  assertStringIncludes(result.content[0].text, "deploy");
});

Deno.test("behavior_run: inputs over the action body limit are refused before serve is asked", async () => {
  const deps = depsAnswering({ ok: true, payload: {} });
  const result = await tool("behavior_run").run(
    {
      behavior: "deploy",
      method: "rollout",
      inputs: { big: "x".repeat(200 * 1024) },
    },
    CALLER,
    deps,
  );
  assertEquals(result.isError, true);
  assertEquals(deps.sent.length, 0);
});

Deno.test("behavior_run_get: reads the output by run id, or the behavior's latest", async () => {
  const runId = crypto.randomUUID();
  const deps = depsRouting({
    "model.output.get": {
      ok: true,
      payload: { data: { id: runId, status: "succeeded" } },
    },
  });
  const byRun = await tool("behavior_run_get").run({ runId }, CALLER, deps);
  assertEquals(byRun.structuredContent, { id: runId, status: "succeeded" });
  await tool("behavior_run_get").run({ behavior: "deploy" }, CALLER, deps);
  assertEquals(deps.sent.map((s) => s.payload.outputIdOrModelName), [
    runId,
    "deploy",
  ]);
  const neither = await tool("behavior_run_get").run({}, CALLER, deps);
  assertEquals(neither.isError, true);
});

Deno.test("behavior_run_get: a failed run answers its error message without the stack", async () => {
  const runId = crypto.randomUUID();
  const deps = depsRouting({
    "model.output.get": {
      ok: true,
      payload: {
        data: {
          id: runId,
          methodName: "rollout",
          status: "failed",
          error: {
            message: "bucket missing",
            stack:
              "Error: bucket missing\n    at /tmp/deno-compile-swamp/src/x.ts:1:1",
          },
        },
      },
    },
  });
  const expected = {
    id: runId,
    methodName: "rollout",
    status: "failed",
    error: { message: "bucket missing" },
  };
  const byRun = await tool("behavior_run_get").run({ runId }, CALLER, deps);
  assertEquals(byRun.structuredContent, expected);
  const byBehavior = await tool("behavior_run_get").run(
    { behavior: "deploy" },
    CALLER,
    deps,
  );
  assertEquals(byBehavior.structuredContent, expected);
});

Deno.test("behavior_run_get: a run still going answers running from serve's active runs", async () => {
  const runId = crypto.randomUUID();
  const deps = depsRouting({}, {
    health: () =>
      Promise.resolve({
        activeRuns: [{
          runId,
          kind: "method-run",
          resourceName: "deploy",
          methodName: "rollout",
        }],
      }),
  });
  const result = await tool("behavior_run_get").run({ runId }, CALLER, deps);
  assertEquals(result.structuredContent, {
    id: runId,
    modelName: "deploy",
    methodName: "rollout",
    status: "running",
  });
});

Deno.test("behavior_run_get: by behavior, a run still going answers before the last finished one", async () => {
  const older = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const deps = depsRouting({
    "model.output.get": {
      ok: true,
      payload: { data: { id: crypto.randomUUID(), status: "succeeded" } },
    },
  }, {
    health: () =>
      Promise.resolve({
        activeRuns: [
          {
            runId: older,
            kind: "method-run",
            resourceName: "deploy",
            durationMs: 9000,
          },
          {
            runId: newer,
            kind: "method-run",
            resourceName: "deploy",
            methodName: "rollout",
            durationMs: 1000,
          },
          {
            runId: crypto.randomUUID(),
            kind: "method-run",
            resourceName: "other",
            durationMs: 10,
          },
        ],
      }),
  });
  const result = await tool("behavior_run_get").run(
    { behavior: "deploy" },
    CALLER,
    deps,
  );
  assertEquals(result.structuredContent, {
    id: newer,
    modelName: "deploy",
    methodName: "rollout",
    status: "running",
  });
  assertEquals(deps.sent, []);
});

Deno.test("behavior_run_get: by behavior id, a run still going is found by the behavior's name", async () => {
  const runId = crypto.randomUUID();
  const behaviorId = crypto.randomUUID();
  const deps = depsRouting({
    "model.get": {
      ok: true,
      payload: { data: { id: behaviorId, name: "deploy" } },
    },
  }, {
    health: () =>
      Promise.resolve({
        activeRuns: [{
          runId,
          kind: "method-run",
          resourceName: "deploy",
          durationMs: 5,
        }],
      }),
  });
  const result = await tool("behavior_run_get").run(
    { behavior: behaviorId },
    CALLER,
    deps,
  );
  assertEquals(result.structuredContent, {
    id: runId,
    modelName: "deploy",
    status: "running",
  });
  assertEquals(deps.sent, [{
    type: "model.get",
    payload: { modelIdOrName: behaviorId },
  }]);
});

Deno.test("behavior_run_get: by behavior, a missing, refused or never-run behavior reads the same", async () => {
  for (const code of ["not_found", "unauthorized", "forbidden"]) {
    const result = await tool("behavior_run_get").run(
      { behavior: "deploy" },
      CALLER,
      depsRouting({
        "model.output.get": { ok: false, code, message: "x" },
      }),
    );
    assertEquals(result.content[0].text, HIDDEN_LATEST_RUN_TEXT, code);
  }
});

Deno.test("behavior_run_get: a missing and a refused run read the same, and say run alone is not enough", async () => {
  for (const code of ["not_found", "unauthorized"]) {
    const result = await tool("behavior_run_get").run(
      { runId: crypto.randomUUID() },
      CALLER,
      depsRouting({
        "model.output.get": { ok: false, code, message: "x" },
      }),
    );
    assertEquals(result.content[0].text, HIDDEN_METHOD_RUN_TEXT, code);
  }
});

Deno.test("behavior_run_logs: answers the run log's last lines, without its server path", async () => {
  const runId = crypto.randomUUID();
  const deps = depsRouting({
    "model.method.history.logs": {
      ok: true,
      payload: {
        data: { type: "log", log: { lines: ["a", "b"], path: "/srv/x.log" } },
      },
    },
  });
  const result = await tool("behavior_run_logs").run(
    { runId, tail: 5 },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "model.method.history.logs",
    payload: { outputIdOrModelName: runId, tail: 5 },
  }]);
  assertEquals(result.structuredContent, {
    runId,
    lines: ["a", "b"],
    truncated: false,
  });
});

Deno.test("behavior_run_logs: a run with no log file answers no lines", async () => {
  const runId = crypto.randomUUID();
  const result = await tool("behavior_run_logs").run(
    { runId },
    CALLER,
    depsRouting({
      "model.method.history.logs": {
        ok: true,
        payload: { data: { type: "no_log_file", info: { outputId: runId } } },
      },
    }),
  );
  assertEquals(result.structuredContent?.lines, []);
});

Deno.test("behavior_run_logs: a run the token may not read stays hidden, and a running one says so", async () => {
  const runId = crypto.randomUUID();
  const hidden = await tool("behavior_run_logs").run(
    { runId },
    CALLER,
    depsRouting({
      "model.method.history.logs": {
        ok: false,
        code: "unauthorized",
        message: "x",
      },
    }),
  );
  assertEquals(hidden.content[0].text, HIDDEN_METHOD_RUN_TEXT);
  const running = await tool("behavior_run_logs").run(
    { runId },
    CALLER,
    depsRouting({}, {
      health: () =>
        Promise.resolve({
          activeRuns: [{ runId, kind: "method-run", resourceName: "deploy" }],
        }),
    }),
  );
  assertStringIncludes(running.content[0].text, "run_running");
});

Deno.test("behavior_search: on a host, a warning names the other workspace's /mcp endpoint", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        results: [],
        warnings: [{
          code: "workspace_not_searched",
          workspace: "apps",
          scope: "current_repo",
        }],
      },
    },
  }, { workspace: "infra", hostAddress: "https://host.example" });
  const result = await tool("behavior_search").run({}, CALLER, deps);
  assertStringIncludes(
    (result.structuredContent?.warnings as { message: string }[])[0].message,
    "connect to https://host.example/w/apps/mcp",
  );
});

Deno.test("behavior_search: a workspace name in the endpoint hint is URL-encoded", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        results: [],
        warnings: [{
          code: "workspace_not_searched",
          workspace: "a b/../c",
          scope: "current_repo",
        }],
      },
    },
  }, { workspace: "infra", hostAddress: "https://host.example" });
  const result = await tool("behavior_search").run({}, CALLER, deps);
  assertStringIncludes(
    (result.structuredContent?.warnings as { message: string }[])[0].message,
    "connect to https://host.example/w/a%20b%2F..%2Fc/mcp",
  );
});

Deno.test("workflow decision tools: schemas retain receipt keys and cancel does not advertise one", async () => {
  const args = {
    runId: RUN_ID,
    workflow: "deploy",
    step: "gate",
    suspendedAt: "2026-11-01T00:00:00.000Z",
    idempotencyKey: "receipt-1",
  };
  for (const name of ["workflow_approve", "workflow_reject"]) {
    const decision = tool(name);
    const parsed = decision.inputSchema.parse(args);
    assertEquals(parsed.idempotencyKey, "receipt-1");
    const deps = depsAnswering({ ok: true, payload: { data: {} } });
    await decision.run(parsed, CALLER, deps);
    assertEquals(deps.sent[0].payload.idempotencyKey, "receipt-1");
  }
  assertEquals(
    "idempotencyKey" in tool("workflow_cancel").inputSchema.parse(args),
    false,
  );
});

Deno.test("behavior_search: includeAuto reaches serve's search, and what it left out is worded without a CLI flag", async () => {
  const deps = depsAnswering({
    ok: true,
    payload: {
      data: {
        query: "",
        results: [{ name: "a", autoCreated: true }],
        warnings: [
          { code: "adopt_left_out_auto", count: 1 },
          { code: "types_not_installed", types: ["@test/gone"] },
        ],
      },
    },
  });
  const result = await tool("behavior_search").run(
    { includeAuto: true },
    CALLER,
    deps,
  );
  assertEquals(deps.sent, [{
    type: "model.search",
    payload: { includeAuto: true },
  }]);
  assertEquals(result.structuredContent?.results, [
    { name: "a", autoCreated: true },
  ]);
  assertEquals(
    (result.structuredContent?.warnings as { message: string }[])
      .map((warning) => warning.message),
    [
      "adopt was not run for 1 behavior created by running a type, so a state shown with no record is the initial one",
      "Behaviors of these types are left out, because the types are not installed and their states cannot be read: @test/gone",
    ],
  );
});
