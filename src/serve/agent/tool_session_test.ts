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

import { assert, assertEquals } from "@std/assert";
import type { ServeReply, ServerRequestType } from "../request_dispatch.ts";
import type { AgentRequester } from "./agent_request.ts";
import { jsonBytes } from "./reply_limit.ts";
import { CATALOG_TOOLS } from "./request_catalog.ts";
import {
  AgentToolSession,
  MAX_TOOL_REPLY_BYTES,
  REPO_SEARCH,
} from "./tool_session.ts";
import { repoOverview } from "./vocabulary.ts";

type Sent = { type: ServerRequestType; payload: Record<string, unknown> };

function answering(
  answers: Partial<Record<ServerRequestType, ServeReply>>,
): { request: AgentRequester; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    request: (type, payload) => {
      sent.push({ type, payload });
      return Promise.resolve(
        answers[type] ?? { ok: true, payload: { data: { results: [] } } },
      );
    },
  };
}

const sessionOn = (request: AgentRequester) => new AgentToolSession(request);

const results = (entries: unknown[]): ServeReply => ({
  ok: true,
  payload: { data: { results: entries } },
});

Deno.test("AgentToolSession: sends defaults the model may override, and fixed arguments it may not", async () => {
  const { request, sent } = answering({});
  const session = sessionOn(request);
  await session.call("data_query", { predicate: "true" });
  await session.call("data_query", { predicate: "true", limit: 3 });
  await session.call("data_get", { modelIdOrName: "a", dataName: "b" });
  const fixed = await session.call("data_get", { includeContent: false });
  assertEquals(sent.map((s) => s.payload), [
    { limit: 25, predicate: "true" },
    { limit: 3, predicate: "true" },
    { modelIdOrName: "a", dataName: "b", includeContent: true },
  ]);
  assertEquals(fixed.ok, false);
});

Deno.test("AgentToolSession: dropped fields go from the record, never from a person's own data", async () => {
  const { request } = answering({
    "data.query": results([{
      name: "disk",
      size: 10,
      path: "/srv/repo/x",
      attributes: { size: 500, path: "/var", id: "vol-1" },
    }]),
  });
  const reply = await sessionOn(request).call("data_query", {
    predicate: "true",
  });
  assertEquals(JSON.parse(reply.text).data.results, [{
    name: "disk",
    attributes: { size: 500, path: "/var", id: "vol-1" },
  }]);
});

Deno.test("AgentToolSession: a long reply is cut to the limit and says so", async () => {
  const { request } = answering({
    "data.query": results(
      Array.from({ length: 200 }, (_, i) => ({
        name: `item-${i}`,
        attributes: { text: "é".repeat(400) },
      })),
    ),
  });
  const reply = await sessionOn(request).call("data_query", {
    predicate: "true",
  });
  assert(reply.truncated);
  assert(new TextEncoder().encode(reply.text).length <= MAX_TOOL_REPLY_BYTES);
  const { truncated, reply: kept } = JSON.parse(reply.text);
  assert(truncated.includes("only part"));
  assertEquals(kept.data.results[0].name, "item-0");
});

Deno.test("AgentToolSession: a cut log keeps its last lines", async () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} padding`);
  const { request } = answering({
    "workflow.history.logs": {
      ok: true,
      payload: { data: { type: "log", log: { lines } } },
    },
  });
  const reply = await sessionOn(request).call("workflow_run_logs", {
    runIdOrWorkflow: "x",
  });
  assert(reply.truncated);
  assertEquals(
    JSON.parse(reply.text).reply.data.log.lines.at(-1),
    "line 1999 padding",
  );
});

Deno.test("AgentToolSession: every tool is offered from the start, and calls change none of them", async () => {
  const session = new AgentToolSession(answering({}).request);
  const before = session.definitions();
  assertEquals(
    before.map((d) => d.name),
    [REPO_SEARCH, ...CATALOG_TOOLS.map((tool) => tool.tool)],
  );
  await session.call(REPO_SEARCH, { query: "deploy" });
  await session.call("data_get", { modelIdOrName: "a", dataName: "b" });
  assertEquals(session.definitions(), before);
  const unknown = await session.call("workflow_run", {});
  assertEquals([unknown.ok, unknown.request], [false, undefined]);
});

Deno.test("AgentToolSession: repo_search says what it could not read, and nothing when it was refused", async () => {
  const failed = answering({
    "model.search": {
      ok: false,
      code: "still_working",
      message: "The read took too long",
    },
    "workflow.search": { ok: false, code: "unauthorized", message: "no" },
  });
  const reply = await sessionOn(failed.request).call(REPO_SEARCH, {
    query: "deploy",
  });
  assertEquals(JSON.parse(reply.text).notRead, ["behaviors"]);
  assertEquals((await repoOverview(failed.request)).notRead, ["behaviors"]);
});

Deno.test("repoOverview: a big repo is cut to size with whole counts", async () => {
  const { request } = answering({
    "model.search": results(
      Array.from({ length: 5000 }, (_, i) => ({
        id: `${i}`,
        name: `behavior-${i}`,
        type: `@acme/type-${i % 7}`,
      })),
    ),
    "workflow.search": results([{ name: "deploy" }]),
  });
  const overview = await repoOverview(request);
  assertEquals(overview.counts, { behaviors: 5000, workflows: 1 });
  assertEquals([overview.partial, overview.workflows], [true, ["deploy"]]);
  assertEquals(Object.keys(overview.behaviorTypes).length, 7);
  assert(jsonBytes(overview) < 5 * 1024);
});

Deno.test("AgentToolSession: every definition is an object schema that refuses unknown arguments", () => {
  const definitions = sessionOn(answering({}).request).definitions();
  assertEquals(definitions.length, CATALOG_TOOLS.length + 1);
  for (const { name, inputSchema } of definitions) {
    assertEquals(inputSchema.type, "object", name);
    assertEquals(inputSchema.additionalProperties, false, name);
  }
});
