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
import { ContentProjection, pruneValue } from "./content_projection.ts";
import { type JsonBuildStats, projectJson } from "./json_projector.ts";

const encoder = new TextEncoder();

async function* chunksOf(text: string, size: number) {
  const bytes = encoder.encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}

const doc = {
  phase: "running",
  history: Array.from({ length: 50 }, (_, i) => ({
    id: i,
    payload: { lines: Array.from({ length: 20 }, (_, j) => `line ${j}`) },
  })),
  config: { region: "x", nested: { deep: [1, 2, 3] } },
};
const text = JSON.stringify(doc);

Deno.test("projectJson: keeps only the projected paths", async () => {
  const projection = ContentProjection.of(["phase", "history[*].id"]);
  const { value } = await projectJson(chunksOf(text, 7), projection);
  assertEquals(value, pruneValue(doc, projection.root));
});

Deno.test("projectJson: never builds a value outside the projection", async () => {
  const stats: JsonBuildStats = { valuesBuilt: 0 };
  await projectJson(
    chunksOf(text, 64),
    ContentProjection.of(["phase"]),
    { stats },
  );
  // the root object and the one string
  assertEquals(stats.valuesBuilt, 2);
});

Deno.test("projectJson: a scalar where the projection reaches deeper is dropped", async () => {
  const { value } = await projectJson(
    chunksOf('{"a":5,"b":[1,{"c":2}]}', 3),
    ContentProjection.of(["a.x", "b[*].c"]),
  );
  assertEquals(
    value,
    pruneValue(
      { a: 5, b: [1, { c: 2 }] },
      ContentProjection.of(["a.x", "b[*].c"]).root,
    ),
  );
});

Deno.test("projectJson: a duplicate key that ends as a dropped scalar removes the earlier value", async () => {
  const input = '{"a":{"x":1},"a":5}';
  const projection = ContentProjection.of(["a.x"]);
  const { value } = await projectJson(chunksOf(input, 2), projection);
  assertEquals(value, pruneValue(JSON.parse(input), projection.root));
  assertEquals(value, {});
});

Deno.test("projectJson: empty input reports no value", async () => {
  const result = await projectJson(
    chunksOf("", 1),
    ContentProjection.everything(),
  );
  assertEquals(result, { value: undefined, bytes: 0 });
});
