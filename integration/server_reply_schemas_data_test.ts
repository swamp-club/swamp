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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { MalformedServerReplyError } from "../src/cli/remote_run.ts";
import { requestRemoteDataGet } from "../src/cli/commands/data_get.ts";
import { requestRemoteQuery } from "../src/cli/commands/data_query.ts";
import { requestRemoteOutputData } from "../src/cli/commands/model_output_data.ts";
import {
  DataGetReplySchema,
  DataQueryReplySchema,
  DataVersionsReplySchema,
} from "../src/serve/reply_schemas.ts";

await initializeLogging({});

function serveAnswering(frames: (id: string) => Record<string, unknown>[]) {
  return {
    server: "ws://serve.test:9090",
    remoteIndicator: false as const,
    fetch: ((_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      return Promise.resolve(
        new Response(
          frames(request.id).map((f) => JSON.stringify(f) + "\n").join(""),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        ),
      );
    }) as typeof fetch,
  };
}

const dataGetRecord = {
  name: "main",
  version: 1,
  modelName: "m",
  modelType: "t",
  contentType: "text/plain",
  lifetime: "infinite",
  garbageCollection: 10,
  tags: {},
  ownerDefinition: { ownerType: "model-method", ownerRef: "m" },
  createdAt: "2026-01-01T00:00:00Z",
  contentPath: "p",
  content: "",
};

const querySummary = {
  predicate: "true",
  results: [],
  projected: { shape: "scalar", values: [] },
  total: 2,
  limited: false,
};

Deno.test("requestRemoteDataGet: a content part that is not text is refused as a reply this client cannot read", async () => {
  const error = await assertRejects(
    () =>
      requestRemoteDataGet(
        serveAnswering((id) => [
          { type: "data.get.part", id, payload: { content: "a" } },
          { type: "data.get.part", id, payload: { content: 7 } },
          {
            type: "data.get",
            id,
            payload: { data: dataGetRecord, contentParts: 2, contentLength: 2 },
          },
        ]),
        { modelIdOrName: "m", dataName: "main" },
      ),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at part.1.content"), error.message);
});

Deno.test("requestRemoteDataGet: a whole reply without a field the renderer reads is refused", async () => {
  const { tags: _tags, ...withoutTags } = dataGetRecord;
  const error = await assertRejects(
    () =>
      requestRemoteDataGet(
        serveAnswering((id) => [
          { type: "data.get", id, payload: { data: withoutTags } },
        ]),
        { modelIdOrName: "m", dataName: "main" },
      ),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at data.tags"), error.message);
});

Deno.test("requestRemoteQuery: a part without a list of matches is refused as a reply this client cannot read", async () => {
  const error = await assertRejects(
    () =>
      requestRemoteQuery(
        serveAnswering((id) => [
          { type: "data.query.part", id, payload: { items: ["a"] } },
          { type: "data.query.part", id, payload: { items: "b" } },
          {
            type: "data.query",
            id,
            payload: { data: querySummary, partItems: 2 },
          },
        ]),
        { predicate: "true", select: "name" },
      ),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at part.1.items"), error.message);
});

Deno.test("requestRemoteOutputData: a part that is not text is refused as a reply this client cannot read", async () => {
  const error = await assertRejects(
    () =>
      requestRemoteOutputData(
        serveAnswering((id) => [
          { type: "model.output.data.part", id, payload: {} },
          {
            type: "model.output.data",
            id,
            payload: { data: { data: null }, dataParts: 1, dataLength: 2 },
          },
        ]),
        { outputIdArg: "out-1" },
      ),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at part.0.content"), error.message);
});

Deno.test("reply schemas: a data get reply with only one of the part counts is refused", () => {
  assert(
    DataGetReplySchema.safeParse({
      data: dataGetRecord,
      contentParts: 1,
      contentLength: 1,
    }).success,
  );
  assert(
    !DataGetReplySchema.safeParse({ data: dataGetRecord, contentParts: 1 })
      .success,
  );
  assert(
    !DataGetReplySchema.safeParse({ data: dataGetRecord, contentLength: 1 })
      .success,
  );
});

const dataVersionsRecord = {
  dataName: "result",
  modelId: "def-1",
  modelName: "m",
  modelType: "command/shell",
  versions: [
    {
      version: 2,
      createdAt: "2026-12-14T18:45:32.994Z",
      size: 118,
      checksum: "000d9619b059",
      isLatest: true,
    },
    { version: 1, createdAt: "2026-12-14T18:45:32.036Z", isLatest: false },
  ],
  total: 2,
};

Deno.test("reply schemas: a data versions reply is accepted with or without size and checksum", () => {
  assert(
    DataVersionsReplySchema.safeParse({ data: dataVersionsRecord }).success,
  );
});

Deno.test("reply schemas: a data versions reply without a field the renderer reads, or with one of the wrong type, is refused", () => {
  const [latest, ...rest] = dataVersionsRecord.versions;
  const { createdAt: _createdAt, ...latestWithoutCreatedAt } = latest;
  const { total: _total, ...withoutTotal } = dataVersionsRecord;
  const { versions: _versions, ...withoutVersions } = dataVersionsRecord;
  const refused = [
    withoutVersions,
    { ...dataVersionsRecord, versions: "v2" },
    {
      ...dataVersionsRecord,
      versions: [{ ...latest, version: "\x1b]0;title\x07" }, ...rest],
    },
    { ...dataVersionsRecord, versions: [latestWithoutCreatedAt, ...rest] },
    withoutTotal,
  ];
  for (const data of refused) {
    assert(
      !DataVersionsReplySchema.safeParse({ data }).success,
      JSON.stringify(data),
    );
  }
});

Deno.test("reply schemas: a null query a data get filters only for undefined is refused", () => {
  for (const field of ["replacementQuery", "latestRunQuery"]) {
    const reply = { data: { ...dataGetRecord, [field]: null } };
    assert(!DataGetReplySchema.safeParse(reply).success, field);
  }
});

Deno.test("reply schemas: a data query summary of parts is accepted, and a wrong-typed count refused", () => {
  assert(
    DataQueryReplySchema.safeParse({ data: querySummary, partItems: 2 })
      .success,
  );
  assert(
    !DataQueryReplySchema.safeParse({ data: querySummary, partItems: "2" })
      .success,
  );
});

Deno.test("reply schemas: a data query projection of a shape this client does not know, or a null map row, is refused", () => {
  const projected = (value: unknown) => ({
    data: { ...querySummary, projected: value },
  });
  assertEquals(
    DataQueryReplySchema.safeParse(
      projected({ shape: "map", columns: ["a"], rows: [{ a: 1 }, "x"] }),
    ).success,
    true,
  );
  assert(
    !DataQueryReplySchema.safeParse(
      projected({ shape: "map", columns: ["a"], rows: [null] }),
    ).success,
  );
  assert(
    !DataQueryReplySchema.safeParse(projected({ shape: "table", rows: [] }))
      .success,
  );
});

Deno.test("requestRemoteQuery: a record sent in parts is checked once placed, as a whole reply's is", async () => {
  const record = {
    name: "n",
    modelName: "m",
    specName: "s",
    dataType: "resource",
    version: 1,
    size: 1,
  };
  const summary = { predicate: "true", results: [], total: 2, limited: false };
  const send = (second: Record<string, unknown>) =>
    requestRemoteQuery(
      serveAnswering((id) => [
        { type: "data.query.part", id, payload: { items: [record] } },
        { type: "data.query.part", id, payload: { items: [second] } },
        { type: "data.query", id, payload: { data: summary, partItems: 2 } },
      ]),
      { predicate: "true" },
    );
  assertEquals((await send(record)).results.length, 2);
  const { version: _version, ...withoutVersion } = record;
  const error = await assertRejects(
    () => send(withoutVersion),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at data.results.1.version"), error.message);
});

Deno.test("requestRemoteQuery: a summary of parts with a null projection is refused before assembly", async () => {
  const error = await assertRejects(
    () =>
      requestRemoteQuery(
        serveAnswering((id) => [
          { type: "data.query.part", id, payload: { items: ["a"] } },
          {
            type: "data.query",
            id,
            payload: {
              data: { ...querySummary, projected: null },
              partItems: 1,
            },
          },
        ]),
        { predicate: "true", select: "name" },
      ),
    MalformedServerReplyError,
  );
  assert(error.message.includes("at data.projected"), error.message);
});
