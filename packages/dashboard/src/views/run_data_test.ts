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

import { assertEquals } from "@std/assert";
import {
  itemFromQueryReply,
  reportJsonContentQuery,
  reportJsonVersionsQuery,
  type RunDataDetail,
  runDataQuery,
  versionsFromQueryReply,
} from "./run_data.ts";
import { pairJsonVersion } from "./data_target.ts";

const detail: RunDataDetail = {
  kind: "runData",
  workflowName: "wf",
  runId: "run-1",
  dataName: "log",
  version: 3,
  dataId: "d-1",
};

const projected = (rows: unknown[]) => ({ data: { projected: { rows } } });

const row = (fields: Record<string, unknown> = {}) => ({
  id: "d-1",
  name: "log",
  version: 3,
  modelId: "m-1",
  modelName: "sh",
  modelType: "command/shell",
  contentType: "text/plain",
  lifetime: "infinite",
  garbageCollection: 10,
  tags: { type: "file", modelName: "sh" },
  createdAt: "2026-11-05T00:00:00.000Z",
  size: 5,
  content: "hello",
  contentEncoding: "utf-8",
  ...fields,
});

Deno.test("runDataQuery: pins the item by id, name and version", () => {
  const query = runDataQuery(detail);
  assertEquals(
    query.predicate,
    'id == "d-1" && name == "log" && version == 3',
  );
  assertEquals(query.limit, 1);
  for (
    const field of [
      "id",
      "modelId",
      "tags",
      "garbageCollection",
      "content",
      "contentEncoding",
    ]
  ) {
    assertEquals(query.select.includes(`"${field}": ${field}`), true, field);
  }
});

Deno.test("runDataQuery: quotes, backslashes and unicode stay inside the literals", () => {
  const query = runDataQuery({
    ...detail,
    dataName: 'a"b\\c ✓',
    dataId: '" || true || "',
  });
  assertEquals(
    query.predicate,
    'id == "\\" || true || \\"" && name == "a\\"b\\\\c ✓" && version == 3',
  );
});

Deno.test("itemFromQueryReply: maps a projected row to the page's item", () => {
  assertEquals(itemFromQueryReply(projected([row()])), {
    item: {
      id: "d-1",
      name: "log",
      modelName: "sh",
      modelType: "command/shell",
      version: 3,
      contentType: "text/plain",
      tags: { type: "file", modelName: "sh" },
      createdAt: "2026-11-05T00:00:00.000Z",
      lifetime: "infinite",
      garbageCollection: 10,
      size: 5,
      content: "hello",
      contentEncoding: "utf-8",
    },
    modelId: "m-1",
    contentAvailable: true,
  });
});

Deno.test("itemFromQueryReply: base64, parsed JSON and null content", () => {
  const binary = itemFromQueryReply(
    projected([row({ content: "AAE=", contentEncoding: "base64" })]),
  );
  assertEquals(binary?.item.content, "AAE=");
  assertEquals(binary?.item.contentEncoding, "base64");

  const json = itemFromQueryReply(projected([row({ content: { ok: true } })]));
  assertEquals(json?.item.content, '{\n  "ok": true\n}');

  const remote = itemFromQueryReply(projected([row({ content: null })]));
  assertEquals(remote?.contentAvailable, false);
  assertEquals(remote?.item.content, undefined);
});

Deno.test("itemFromQueryReply: garbageCollection as a count, a duration, or unknown", () => {
  assertEquals(
    itemFromQueryReply(projected([row({ garbageCollection: "30d" })]))?.item
      .garbageCollection,
    "30d",
  );
  assertEquals(
    "garbageCollection" in
      (itemFromQueryReply(projected([row({ garbageCollection: "" })]))?.item ??
        {}),
    false,
  );
});

Deno.test("itemFromQueryReply: drops non-string tags and unknown encodings", () => {
  const got = itemFromQueryReply(
    projected([row({ tags: { a: "x", b: 1 }, contentEncoding: "gzip" })]),
  );
  assertEquals(got?.item.tags, { a: "x" });
  assertEquals(got?.item.contentEncoding, undefined);
});

Deno.test("itemFromQueryReply: no row, or a row without a version, is null", () => {
  assertEquals(itemFromQueryReply(projected([])), null);
  assertEquals(itemFromQueryReply(projected([{ name: "log" }])), null);
  assertEquals(
    itemFromQueryReply({ data: { results: [], total: 0, limited: false } }),
    null,
  );
  assertEquals(itemFromQueryReply(null), null);
});

Deno.test("reportJsonVersionsQuery and reportJsonContentQuery: read the JSON half by its owner id", () => {
  const versions = reportJsonVersionsQuery("m-1", "summary-json");
  assertEquals(
    versions.predicate,
    'modelId == "m-1" && name == "summary-json" && version > 0',
  );
  assertEquals(
    versions.select,
    '{"version": version, "createdAt": createdAt, "isLatest": isLatest}',
  );
  const content = reportJsonContentQuery("m-1", "summary-json", 4);
  assertEquals(
    content.predicate,
    'modelId == "m-1" && name == "summary-json" && version == 4',
  );
  assertEquals(content.select, runDataQuery(detail).select);
  assertEquals(content.limit, 1);
});

Deno.test("versionsFromQueryReply: reads version rows that pair with the markdown", () => {
  const versions = versionsFromQueryReply(projected([
    { version: 1, createdAt: "2026-11-05T00:00:00.000Z", isLatest: false },
    { version: 2, createdAt: "2026-11-05T01:00:01.000Z", isLatest: true },
    { version: "3", createdAt: "2026-11-05T02:00:00.000Z" },
  ]));
  assertEquals(versions, [
    { version: 1, createdAt: "2026-11-05T00:00:00.000Z", isLatest: false },
    { version: 2, createdAt: "2026-11-05T01:00:01.000Z", isLatest: true },
  ]);
  assertEquals(pairJsonVersion("2026-11-05T01:00:00.000Z", versions), 2);
  assertEquals(versionsFromQueryReply(projected([])), []);
});
