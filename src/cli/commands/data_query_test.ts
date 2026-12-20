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

import { assertEquals, assertRejects } from "@std/assert";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import type { DataQueryData } from "../../libswamp/data/query.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("dataQueryCommand has --single option", async () => {
  const { dataQueryCommand } = await import("./data_query.ts");
  const option = dataQueryCommand.getOption("single");
  assertEquals(option !== undefined, true);
});

Deno.test("dataQueryCommand --single conflicts with --limit, --sort and --cursor", async () => {
  const { dataQueryCommand } = await import("./data_query.ts");
  assertEquals(dataQueryCommand.getOption("single")?.conflicts, [
    "limit",
    "sort",
    "cursor",
  ]);
});

Deno.test("dataQueryCommand: --cursor depends on --sort (swamp-club#4177)", async () => {
  const { dataQueryCommand } = await import("./data_query.ts");
  assertEquals(dataQueryCommand.getOption("cursor")?.depends, ["sort"]);
});

Deno.test("dataQueryCommand: an invalid --sort fails before the query runs (swamp-club#4177)", async () => {
  const { dataQueryCommand } = await import("./data_query.ts");
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command("query", dataQueryCommand);

  await assertRejects(
    () => root.parse(["query", "true", "--sort", "name:desc"]),
    UserError,
    "Cannot sort by",
  );
});

Deno.test("remoteQueryPayload: carries the sort and cursor to the server (swamp-club#4177)", async () => {
  const { remoteQueryPayload } = await import("./data_query.ts");
  const sort = { field: "tags.startedAt", direction: "desc" } as const;
  assertEquals(
    remoteQueryPayload("true", { limit: 5, single: false, sort, cursor: "c" }),
    { predicate: "true", limit: 5, select: undefined, sort, cursor: "c" },
  );
});

Deno.test("dataQueryCommand: --single without a predicate fails before opening the TUI", async () => {
  const { dataQueryCommand } = await import("./data_query.ts");
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command("query", dataQueryCommand);

  await assertRejects(
    () => root.parse(["query", "--single"]),
    UserError,
    "A CEL predicate is required with --single",
  );
});

Deno.test("remoteQueryPayload: a single-result query asks the server for two matches", async () => {
  const { remoteQueryPayload } = await import("./data_query.ts");
  assertEquals(
    remoteQueryPayload("true", { select: "name", single: true }),
    { predicate: "true", limit: 2, select: "name" },
  );
  assertEquals(
    remoteQueryPayload("true", { limit: 7, single: false }),
    { predicate: "true", limit: 7, select: undefined },
  );
});

Deno.test("renderRemoteQueryResponse: --single prints the one match as an object", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const out: Uint8Array[] = [];
  const sink = (bytes: Uint8Array) => {
    out.push(bytes.slice());
    return Promise.resolve(bytes.length);
  };
  await renderRemoteQueryResponse(
    "true",
    {
      predicate: "true",
      results: [{
        id: "record-1",
        name: "state",
        contentType: "application/json",
        attributes: { ok: true },
      } as unknown as DataRecord],
      total: 1,
      limited: false,
    },
    "json",
    true,
    sink,
  );
  const text = out.map((b) => new TextDecoder().decode(b)).join("");
  const output = JSON.parse(text) as Record<string, unknown>;
  assertEquals(output.name, "state");
  assertEquals(output.content, { ok: true });
});

Deno.test("renderRemoteQueryResponse: --single rejects several matches with their code", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const error = await assertRejects(
    () =>
      renderRemoteQueryResponse(
        "true",
        {
          predicate: "true",
          results: [
            { id: "a" } as unknown as DataRecord,
            { id: "b" } as unknown as DataRecord,
          ],
          total: 2,
          limited: true,
        },
        "json",
        true,
      ),
    UserError,
    "More than one",
  );
  assertEquals(error.code, "QUERY_MULTIPLE_MATCHES");
});

Deno.test("renderRemoteQueryResponse: --single rejects a response with no count", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const error = await assertRejects(
    () =>
      renderRemoteQueryResponse(
        "true",
        {} as unknown as DataQueryData,
        "json",
        true,
      ),
    UserError,
  );
  assertEquals(error.code, "QUERY_NO_MATCH");
});

Deno.test("renderRemoteQueryResponse: --single rejects a count of one that carries no record", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const error = await assertRejects(
    () =>
      renderRemoteQueryResponse(
        "true",
        { predicate: "true", results: [], total: 1, limited: false },
        "json",
        true,
      ),
    UserError,
    "No data artifact matched",
  );
  assertEquals(error.code, "QUERY_NO_MATCH");
});

Deno.test("renderRemoteQueryResponse: --single counts projected values", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const out: Uint8Array[] = [];
  const sink = (bytes: Uint8Array) => {
    out.push(bytes.slice());
    return Promise.resolve(bytes.length);
  };
  await renderRemoteQueryResponse(
    "true",
    {
      predicate: "true",
      select: "name",
      results: [],
      projected: { shape: "scalar", values: ["state"] },
      total: 1,
      limited: false,
    },
    "json",
    true,
    sink,
  );
  const text = out.map((b) => new TextDecoder().decode(b)).join("");
  assertEquals(JSON.parse(text), "state");
});

Deno.test("renderRemoteQueryResponse: --single carries the server's spec-name hint into the no-match error", async () => {
  const { renderRemoteQueryResponse } = await import("./data_query.ts");
  const error = await assertRejects(
    () =>
      renderRemoteQueryResponse(
        'name == "classification"',
        {
          predicate: 'name == "classification"',
          results: [],
          total: 0,
          limited: false,
          specNameHint: {
            suggestedPredicate: 'specName == "classification"',
            otherFiltersDropped: false,
          },
        },
        "json",
        true,
      ),
    UserError,
    'specName == "classification"',
  );
  assertEquals(error.code, "QUERY_NO_MATCH");
});

function serveAnswering(
  frames: (id: string) => Record<string, unknown>[],
): {
  server: string;
  remoteIndicator: false;
  fetch: typeof fetch;
  sent: unknown[];
} {
  const sent: unknown[] = [];
  return {
    server: "ws://serve.test:9090",
    remoteIndicator: false,
    sent,
    fetch: ((_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      sent.push(request.payload);
      return Promise.resolve(
        new Response(
          frames(request.id).map((f) => JSON.stringify(f) + "\n").join(""),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        ),
      );
    }) as typeof fetch,
  };
}

const summary = {
  predicate: "true",
  select: "name",
  results: [],
  projected: { shape: "scalar", values: [] },
  total: 3,
  limited: false,
};

Deno.test("requestRemoteQuery: asks for parts and rebuilds the reply from them", async () => {
  const { requestRemoteQuery } = await import("./data_query.ts");
  const serve = serveAnswering((id) => [
    { type: "data.query.part", id, payload: { items: ["a", "b"] } },
    { type: "data.query.part", id, payload: { items: ["c"] } },
    { type: "data.query", id, payload: { data: summary, partItems: 3 } },
  ]);
  const data = await requestRemoteQuery(serve, {
    predicate: "true",
    select: "name",
  });
  assertEquals(serve.sent, [{
    predicate: "true",
    select: "name",
    inParts: true,
  }]);
  assertEquals(data.projected, { shape: "scalar", values: ["a", "b", "c"] });
  assertEquals(data.total, 3);
});

Deno.test("requestRemoteQuery: a serve that predates parts is read from its single reply", async () => {
  const { requestRemoteQuery } = await import("./data_query.ts");
  const whole = { ...summary, projected: { shape: "scalar", values: ["a"] } };
  const data = await requestRemoteQuery(
    serveAnswering((
      id,
    ) => [{ type: "data.query", id, payload: { data: whole } }]),
    { predicate: "true", select: "name" },
  );
  assertEquals(data, whole as unknown as DataQueryData);
});

Deno.test("requestRemoteQuery: a reply missing parts is refused, never shown short", async () => {
  const { requestRemoteQuery } = await import("./data_query.ts");
  await assertRejects(
    () =>
      requestRemoteQuery(
        serveAnswering((id) => [
          { type: "data.query.part", id, payload: { items: ["a"] } },
          { type: "data.query", id, payload: { data: summary, partItems: 3 } },
        ]),
        { predicate: "true", select: "name" },
      ),
    UserError,
    "sent 1 of the 3 query results",
  );
});

Deno.test("renderRemoteQueryResponse: hints on a projected miss without another request", async () => {
  const { requestRemoteQuery, renderRemoteQueryResponse } = await import(
    "./data_query.ts"
  );
  const predicate = 'workflowRunId == "old"';
  const serve = serveAnswering((id) => [
    { type: "data.query", id, payload: { data: { ...summary, total: 0 } } },
  ]);
  const data = await requestRemoteQuery(serve, { predicate, select: "name" });
  let hint = "";
  await renderRemoteQueryResponse(
    predicate,
    data,
    "json",
    false,
    (bytes) => Promise.resolve(bytes.length),
    {
      stderr: (bytes) => {
        hint += new TextDecoder().decode(bytes);
        return Promise.resolve(bytes.length);
      },
    },
  );
  assertEquals(hint.includes("&& version >= 0"), true);
  assertEquals(serve.sent.length, 1);
});
