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

Deno.test("projectJson: the watch sees only what is kept, and a string before it is decoded", async () => {
  const input = JSON.stringify({
    skipped: "s".repeat(5000),
    kept: "k".repeat(2000),
  });
  const growths: number[] = [];
  const watch = {
    stepBytes: 1000,
    onGrowth: (built: number, growth: number) => {
      assertEquals(built >= growth, true);
      growths.push(growth);
    },
  };
  await projectJson(chunksOf(input, 100), ContentProjection.of(["none"]), {
    watch,
  });
  assertEquals(growths, []);
  await projectJson(chunksOf(input, 100), ContentProjection.of(["kept"]), {
    watch,
  });
  assertEquals(growths.at(-1)! >= 2000, true);
});

Deno.test("projectJson: a long string is checked by all it holds so far, before the rest is read", async () => {
  let read = 0;
  async function* counted() {
    for await (
      const chunk of chunksOf(JSON.stringify({ k: "x".repeat(10_000) }), 100)
    ) {
      read += chunk.length;
      yield chunk;
    }
  }
  const growths: number[] = [];
  await assertRejects(
    () =>
      projectJson(counted(), ContentProjection.of(["k"]), {
        watch: {
          stepBytes: 1000,
          onGrowth: (_built, growth) => {
            growths.push(growth);
            if (growth > 3000) throw new Error("no room");
          },
        },
      }),
    Error,
    "no room",
  );
  assertEquals(growths, growths.toSorted((a, b) => a - b));
  assertEquals(read < 5000, true);
});

Deno.test("projectJson: a watch that throws stops the read there", async () => {
  let chunks = 0;
  async function* counted() {
    for await (const chunk of chunksOf(text, 16)) {
      chunks++;
      yield chunk;
    }
  }
  await assertRejects(
    () =>
      projectJson(counted(), ContentProjection.of(["history"]), {
        watch: {
          stepBytes: 200,
          onGrowth: () => {
            throw new Error("no room");
          },
        },
      }),
    Error,
    "no room",
  );
  assertEquals(chunks < 100, true);
});
