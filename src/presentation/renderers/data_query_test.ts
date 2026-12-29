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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import type { DataQueryData } from "../../libswamp/data/query.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  createDataQueryRenderer,
  renderQueryResultsMarkdown,
  renderQueryResultsTerminal,
} from "./data_query.ts";

function makeRecord(
  overrides: Partial<DataRecord> = {},
): DataRecord {
  return {
    id: "record-1",
    name: "result",
    version: 1,
    isLatest: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    namespace: "",
    attributes: {},
    tags: { type: "resource", specName: "result", modelName: "test" },
    modelName: "test",
    modelId: "model-1",
    modelType: "test-model",
    specName: "result",
    dataType: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    lifecycle: "active",
    ownerType: "model-method",
    streaming: false,
    size: 100,
    content: "",
    path: "",
    ownerRef: "model-1",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
    ...overrides,
  };
}

function collectingSink() {
  const parts: Uint8Array[] = [];
  return {
    writes: () => parts.length,
    sink: (bytes: Uint8Array) => {
      parts.push(bytes.slice());
      return Promise.resolve(bytes.length);
    },
    text: () => {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let offset = 0;
      for (const p of parts) {
        all.set(p, offset);
        offset += p.length;
      }
      return new TextDecoder().decode(all);
    },
  };
}

async function renderText(
  mode: "json" | "log",
  data: DataQueryData,
  options: Parameters<typeof createDataQueryRenderer>[2] = {},
): Promise<string> {
  const out = collectingSink();
  await createDataQueryRenderer(mode, false, { ...options, sink: out.sink })
    .handlers().completed({ kind: "completed", data });
  return out.text();
}

async function renderJsonOutput(
  data: DataQueryData,
): Promise<Record<string, unknown>> {
  return JSON.parse(await renderText("json", data));
}

async function renderLog(data: DataQueryData): Promise<string> {
  return stripAnsiCode(await renderText("log", data)).trimEnd();
}

Deno.test("renderJson: JSON record maps attributes to content", async () => {
  const record = makeRecord({
    attributes: { hostname: "worker-01", os: "linux" },
    contentType: "application/json",
    content: "",
  });

  const output = await renderJsonOutput({
    predicate: 'modelName == "test"',
    results: [record],
    total: 1,
    limited: false,
  });

  assertEquals(output.predicate, 'modelName == "test"');
  assertEquals(output.total, 1);
  assertEquals(output.limited, false);

  const results = output.results as Record<string, unknown>[];
  assertEquals(results.length, 1);
  assertEquals(results[0].content, { hostname: "worker-01", os: "linux" });
  assertEquals(results[0].attributes, undefined);
});

Deno.test("renderJson: non-JSON record gets empty content", async () => {
  const record = makeRecord({
    contentType: "text/plain",
    attributes: {},
    content: "",
  });

  const output = await renderJsonOutput({
    predicate: 'modelName == "test"',
    results: [record],
    total: 1,
    limited: false,
  });

  const results = output.results as Record<string, unknown>[];
  assertEquals(results[0].content, "");
  assertEquals(results[0].attributes, undefined);
});

Deno.test("renderJson: projected query is unaffected", async () => {
  const output = await renderJsonOutput({
    predicate: 'modelName == "test"',
    results: [],
    projected: {
      shape: "map",
      columns: ["name", "status"],
      rows: [{ name: "result", status: "ok" }],
    },
    total: 1,
    limited: false,
  });

  const results = output.results as Record<string, unknown>[];
  assertEquals(results.length, 1);
  assertEquals(results[0], { name: "result", status: "ok" });
});

Deno.test("renderJson: empty attributes produce empty content object", async () => {
  const record = makeRecord({
    contentType: "application/json",
    attributes: {},
    content: "",
  });

  const output = await renderJsonOutput({
    predicate: "true",
    results: [record],
    total: 1,
    limited: false,
  });

  const results = output.results as Record<string, unknown>[];
  assertEquals(results[0].content, {});
  assertEquals(results[0].attributes, undefined);
});

Deno.test("renderQueryResultsMarkdown: renders more list rows than fit in a spread call", () => {
  // spreading rows into Math.max throws RangeError on very large results, and
  // data query is unlimited by default
  const count = 150_000;
  const rows = Array.from({ length: count }, (_, i) => [i]);
  rows[count - 1] = [1, 2, 3];

  const md = renderQueryResultsMarkdown({
    predicate: "true",
    results: [],
    projected: { shape: "list", rows },
    total: count,
    limited: false,
  });

  const lines = md.split("\n");
  assertEquals(lines[0], "| 1 | 2 | 3 |");
  assertEquals(lines.length, count + 2);
});

function listWithFailedProjections(): DataQueryData {
  return {
    predicate: "true",
    select: "attributes.items",
    results: [],
    // a failed projection is null and a mistyped one a scalar at runtime
    projected: {
      shape: "list",
      rows: [["a", "b"], null, ["c"], "solo"] as unknown as unknown[][],
    },
    total: 4,
    limited: false,
  };
}

Deno.test("renderQueryResultsMarkdown: a failed list projection renders as an empty row", () => {
  const lines = renderQueryResultsMarkdown(listWithFailedProjections())
    .split("\n");
  assertEquals(lines, [
    "| 1 | 2 |",
    "| --- | --- |",
    "| a | b |",
    "|  |",
    "| c |",
    "| solo |",
  ]);
});

Deno.test("renderQueryResultsTerminal: a failed list projection keeps every row", () => {
  const output = stripAnsiCode(
    renderQueryResultsTerminal(listWithFailedProjections()),
  );
  const bodyRows = output.split("\n").filter((l) => l.startsWith("│"));
  assertEquals(bodyRows, [
    "│ 1    │ 2 │",
    "│ a    │ b │",
    "│      │   │",
    "│ c    │   │",
    "│ solo │   │",
  ]);
});

Deno.test("renderJson: a failed list projection stays null", async () => {
  const output = await renderJsonOutput(listWithFailedProjections());
  assertEquals(output.results, [["a", "b"], null, ["c"], "solo"]);
});

async function renderSingle(data: DataQueryData): Promise<unknown> {
  return JSON.parse(await renderText("json", data, { single: true }));
}

Deno.test("renderJson: single prints the bare record that the envelope carries as results[0]", async () => {
  const record = makeRecord({ attributes: { hostname: "worker-01" } });
  const data: DataQueryData = {
    predicate: 'name == "result"',
    results: [record],
    total: 1,
    limited: false,
  };

  const single = await renderSingle(data);
  const envelope = await renderJsonOutput(data);

  assertEquals(single, (envelope.results as unknown[])[0]);
  assertEquals(
    (single as Record<string, unknown>).content,
    { hostname: "worker-01" },
  );
});

Deno.test("renderJson: single prints a bare scalar projection", async () => {
  const output = await renderSingle({
    predicate: "true",
    select: "name",
    results: [],
    projected: { shape: "scalar", values: ["result"] },
    total: 1,
    limited: false,
  });

  assertEquals(output, "result");
});

Deno.test("renderJson: single prints a bare map projection", async () => {
  const output = await renderSingle({
    predicate: "true",
    select: "attributes",
    results: [],
    projected: {
      shape: "map",
      columns: ["status"],
      rows: [{ status: "ok" }],
    },
    total: 1,
    limited: false,
  });

  assertEquals(output, { status: "ok" });
});

Deno.test("renderJson: single prints null when the one projection failed", async () => {
  const output = await renderSingle({
    predicate: "true",
    select: "attributes.missing",
    results: [],
    projected: { shape: "scalar", values: [null] },
    total: 1,
    limited: false,
  });

  assertEquals(output, null);
});

Deno.test("createDataQueryRenderer: error throws UserError carrying the error code", () => {
  const handlers = createDataQueryRenderer("json", false, { single: true })
    .handlers();

  const error = assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "QUERY_NO_MATCH", message: "no match" },
      }),
    UserError,
    "no match",
  );
  assertEquals(error.code, "QUERY_NO_MATCH");
});

// Bytes 0..255 repeated: base64 using every character of its alphabet.
const BASE64_CONTENT = Uint8Array.from({ length: 3000 }, (_, i) => i % 256)
  .toBase64();

Deno.test("renderQueryResultsTerminal: base64 content survives log output unchanged", () => {
  const output = renderQueryResultsTerminal({
    predicate: 'name == "logo"',
    select: "content",
    results: [],
    projected: { shape: "scalar", values: [BASE64_CONTENT] },
    total: 1,
    limited: false,
  });
  // deno-lint-ignore no-control-regex
  assertEquals(output.replace(/\x1b\[[0-9;]*m/g, "").trim(), BASE64_CONTENT);
});

Deno.test("renderQueryResultsTerminal: a multi-megabyte scalar is written unchanged", () => {
  // a single line this long overflows marked's stack
  const content = "A".repeat(14_000_000);
  const output = renderQueryResultsTerminal({
    predicate: 'name == "screenshot"',
    select: "content",
    results: [],
    projected: { shape: "scalar", values: [content] },
    total: 1,
    limited: false,
  });
  assertEquals(output.length, content.length);
  assertEquals(output === content, true);
});

Deno.test("renderQueryResultsTerminal: markdown syntax in a scalar is not rendered", () => {
  const content =
    "# Title\n\n*emphasis* and __bold__ with a_b_c and `code`\n- item";
  const output = renderQueryResultsTerminal({
    predicate: 'name == "notes"',
    select: "content",
    results: [],
    projected: { shape: "scalar", values: [content] },
    total: 1,
    limited: false,
  });
  assertEquals(output, content);
});

Deno.test("renderQueryResultsTerminal: null scalars print as empty lines and objects as JSON", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "attributes.value",
    results: [],
    projected: { shape: "scalar", values: ["first", null, { a: 1 }, 2] },
    total: 4,
    limited: false,
  });
  assertEquals(output, 'first\n\n{\n  "a": 1\n}\n2');
});

Deno.test("renderQueryResultsTerminal: scalar limit footer is plain text", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "name",
    results: [],
    projected: { shape: "scalar", values: ["a", "b"] },
    total: 2,
    limited: true,
  });
  assertEquals(output, "a\nb\n\nShowing 2 results (limit reached)");
});

const INVENTORY = {
  host: "ubuntu-1",
  packages: Array.from({ length: 8 }, (_, i) => ({
    name: `pkg-${i}`,
    version: `1.${i}.0`,
  })),
};

Deno.test("renderQueryResultsTerminal: a map projection with a nested array prints as indented JSON", () => {
  const output = renderQueryResultsTerminal({
    predicate: 'name == "installed"',
    select: "content",
    results: [],
    projected: {
      shape: "map",
      columns: Object.keys(INVENTORY),
      rows: [INVENTORY],
    },
    total: 1,
    limited: false,
  });
  assertEquals(output, JSON.stringify(INVENTORY, null, 2));
  for (const line of output.split("\n")) {
    assertEquals(line.length <= 80, true, `line wider than 80: ${line}`);
  }
});

Deno.test("renderQueryResultsTerminal: a list projection with a nested object prints as indented JSON", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "attributes.pair",
    results: [],
    projected: { shape: "list", rows: [["a", { b: 1 }], ["c", 2]] },
    total: 2,
    limited: false,
  });
  assertEquals(
    output,
    '[\n  "a",\n  {\n    "b": 1\n  }\n]\n\n[\n  "c",\n  2\n]',
  );
});

Deno.test("renderQueryResultsTerminal: a flat map projection still prints a table", () => {
  const output = stripAnsiCode(renderQueryResultsTerminal({
    predicate: "true",
    select: '{"name": name, "version": version}',
    results: [],
    projected: {
      shape: "map",
      columns: ["name", "version"],
      rows: [{ name: "a", version: 1 }, { name: "b", version: 2 }],
    },
    total: 2,
    limited: false,
  }));
  assertStringIncludes(output, "name");
  assertStringIncludes(output, "version");
  assertStringIncludes(output, "│");
  assertEquals(output.includes("{"), false);
});

Deno.test("renderQueryResultsTerminal: a nested value under a key only a later row has switches the whole result to JSON", () => {
  const rows = [{ name: "a" }, { name: "b", extra: [1, 2] }];
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "attributes",
    results: [],
    projected: { shape: "map", columns: ["name"], rows },
    total: 2,
    limited: false,
  });
  assertEquals(
    output,
    rows.map((r) => JSON.stringify(r, null, 2)).join("\n\n"),
  );
});

Deno.test("renderQueryResultsTerminal: a failed map projection prints as {} in its position among nested rows", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "attributes",
    results: [],
    projected: {
      shape: "map",
      columns: ["items"],
      rows: [{ items: [1] }, {}, { items: [2] }],
    },
    total: 3,
    limited: false,
  });
  assertEquals(
    output,
    '{\n  "items": [\n    1\n  ]\n}\n\n{}\n\n{\n  "items": [\n    2\n  ]\n}',
  );
});

Deno.test("renderQueryResultsTerminal: the limit footer on nested output is plain text", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "attributes",
    results: [],
    projected: { shape: "map", columns: ["a"], rows: [{ a: { b: 1 } }] },
    total: 1,
    limited: true,
  });
  assertEquals(
    output,
    '{\n  "a": {\n    "b": 1\n  }\n}\n\nShowing 1 results (limit reached)',
  );
});

Deno.test("renderQueryResultsTerminal: a very large nested array renders and parses back to its input", () => {
  const content = {
    packages: Array.from({ length: 100_000 }, (_, i) => `pkg-${i}`),
  };
  const output = renderQueryResultsTerminal({
    predicate: 'name == "installed"',
    select: "content",
    results: [],
    projected: { shape: "map", columns: ["packages"], rows: [content] },
    total: 1,
    limited: false,
  });
  assertEquals(JSON.parse(output), content);
});

Deno.test("renderJson: projected base64 content and its encoding pass through", async () => {
  const output = await renderJsonOutput({
    predicate: 'name == "logo"',
    results: [],
    projected: {
      shape: "map",
      columns: ["content", "contentEncoding"],
      rows: [{ content: BASE64_CONTENT, contentEncoding: "base64" }],
    },
    total: 1,
    limited: false,
  });
  assertEquals(output.results, [
    { content: BASE64_CONTENT, contentEncoding: "base64" },
  ]);
});

const hintData = {
  predicate: 'name == "classification"',
  results: [],
  total: 0,
  limited: false,
  specNameHint: {
    suggestedPredicate: 'specName == "classification"',
    otherFiltersDropped: false,
  },
};

Deno.test("createDataQueryRenderer: log mode prints the spec-name hint as a pasteable command", async () => {
  const output = await renderLog(hintData);

  assertStringIncludes(output, "No matching data found.");
  assertStringIncludes(
    output,
    "No data matched that instance name, but data with that spec name exists",
  );
  assertEquals(output.includes("not carried over"), false);
  assertStringIncludes(
    output,
    `swamp data query 'specName == "classification"'`,
  );
});

Deno.test("createDataQueryRenderer: log mode notes conditions that were not carried over", async () => {
  const output = await renderLog({
    ...hintData,
    specNameHint: {
      ...hintData.specNameHint,
      otherFiltersDropped: true,
    },
  });

  assertStringIncludes(
    output,
    "(some conditions from your query were not carried over)",
  );
});

Deno.test("createDataQueryRenderer: log mode prints no hint without one", async () => {
  const output = await renderLog({ ...hintData, specNameHint: undefined });

  assertEquals(output, "No matching data found.");
});

Deno.test("renderJson: specNameHint is included only when present", async () => {
  const withHint = await renderJsonOutput(hintData);
  assertEquals(withHint.specNameHint, hintData.specNameHint);

  const projected = await renderJsonOutput({
    ...hintData,
    select: "name",
    projected: { shape: "scalar", values: [] },
  });
  assertEquals(projected.specNameHint, hintData.specNameHint);

  const without = await renderJsonOutput({
    ...hintData,
    specNameHint: undefined,
  });
  assertEquals("specNameHint" in without, false);
});

Deno.test("createDataQueryRenderer: a sorted page carries nextCursor in json and a next-page hint in log mode (swamp-club#4177)", async () => {
  const data = {
    predicate: "true",
    results: [makeRecord()],
    total: 1,
    limited: true,
    nextCursor: "eyJ2IjoxfQ",
  };
  const json = await renderJsonOutput(data);
  assertEquals(json.nextCursor, "eyJ2IjoxfQ");
  const projected = await renderJsonOutput({
    ...data,
    results: [],
    projected: { shape: "scalar", values: ["a"] },
  });
  assertEquals(projected.nextCursor, "eyJ2IjoxfQ");

  const log = await renderLog(data);
  assertStringIncludes(log, "Next page: re-run with --cursor eyJ2IjoxfQ");
});

Deno.test("createDataQueryRenderer: an unsorted page prints no cursor (swamp-club#4177)", async () => {
  const data = {
    predicate: "true",
    results: [makeRecord()],
    total: 1,
    limited: true,
  };
  const json = await renderJsonOutput(data);
  assertEquals("nextCursor" in json, false);
  const log = await renderLog(data);
  assertEquals(log.includes("--cursor"), false);
});

Deno.test("renderJson: the bytes written are JSON.stringify of the envelope with two-space indent and a newline", async () => {
  const record = makeRecord({ attributes: { host: "a", tags: ["x", "y"] } });
  const hint = {
    suggestedPredicate: 'specName == "r"',
    otherFiltersDropped: true,
  };
  const cases: { data: DataQueryData; single?: boolean; expected: unknown }[] =
    [
      {
        data: {
          predicate: "true",
          results: [record, makeRecord({ contentType: "text/plain" })],
          total: 2,
          limited: true,
          nextCursor: "abc",
        },
        expected: {
          predicate: "true",
          results: [
            (({ attributes: _a, content: _c, ...rest }) => ({
              ...rest,
              content: record.attributes,
            }))(record),
            (({ attributes: _a, content: _c, ...rest }) => ({
              ...rest,
              content: "",
            }))(makeRecord({ contentType: "text/plain" })),
          ],
          total: 2,
          limited: true,
          nextCursor: "abc",
        },
      },
      {
        data: {
          predicate: "true",
          results: [],
          projected: {
            shape: "map",
            columns: ["a"],
            rows: [{ a: { b: [1] } }],
          },
          total: 1,
          limited: false,
          specNameHint: hint,
        },
        expected: {
          results: [{ a: { b: [1] } }],
          total: 1,
          limited: false,
          specNameHint: hint,
        },
      },
      {
        data: {
          predicate: "true",
          results: [],
          projected: { shape: "list", rows: [[1, "two"], []] },
          total: 2,
          limited: false,
        },
        expected: { results: [[1, "two"], []], total: 2, limited: false },
      },
      {
        data: {
          predicate: "true",
          results: [],
          projected: { shape: "scalar", values: ["s", null, 3] },
          total: 3,
          limited: false,
        },
        expected: { results: ["s", null, 3], total: 3, limited: false },
      },
      {
        data: {
          predicate: "true",
          results: [],
          projected: { shape: "map", columns: ["a"], rows: [{ a: 1 }] },
          total: 1,
          limited: false,
        },
        single: true,
        expected: { a: 1 },
      },
    ];
  for (const { data, single, expected } of cases) {
    assertEquals(
      await renderText("json", data, { single }),
      JSON.stringify(expected, null, 2) + "\n",
    );
  }
});

Deno.test("renderJson: a multi-megabyte result reaches the sink as many bounded writes", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    items: Array.from({ length: 2_000 }, (_, j) => ({ id: j, v: `${i}-${j}` })),
  }));
  const data: DataQueryData = {
    predicate: "true",
    select: "content",
    results: [],
    projected: { shape: "map", columns: ["items"], rows },
    total: rows.length,
    limited: false,
  };
  const out = collectingSink();
  await createDataQueryRenderer("json", false, { sink: out.sink }).handlers()
    .completed({ kind: "completed", data });

  const text = out.text();
  assertEquals(text.length > 4 * 1024 * 1024, true);
  assertEquals(out.writes() > 50, true);
  assertEquals(JSON.parse(text).results, rows);
});

Deno.test("createDataQueryRenderer: log mode writes plain values in pieces, matching renderQueryResultsTerminal", async () => {
  const nested: DataQueryData = {
    predicate: "true",
    select: "content",
    results: [],
    projected: {
      shape: "map",
      columns: ["items"],
      rows: Array.from({ length: 20 }, (_, i) => ({
        items: Array.from({ length: 5_000 }, (_, j) => `${i}-${j}`),
      })),
    },
    total: 20,
    limited: true,
  };
  const scalars: DataQueryData = {
    predicate: "true",
    select: "name",
    results: [],
    projected: { shape: "scalar", values: ["a", null, { b: 1 }, 2] },
    total: 4,
    limited: false,
  };
  for (const data of [nested, scalars]) {
    const out = collectingSink();
    await createDataQueryRenderer("log", false, { sink: out.sink }).handlers()
      .completed({ kind: "completed", data });
    assertEquals(out.text(), renderQueryResultsTerminal(data) + "\n");
  }

  const out = collectingSink();
  await createDataQueryRenderer("log", false, { sink: out.sink }).handlers()
    .completed({ kind: "completed", data: nested });
  assertEquals(out.writes() > 1, true);
});

Deno.test("renderQueryResultsTerminal: a string row among map rows prints every value, not a table that drops it (swamp-club#5054)", () => {
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "content",
    results: [],
    projected: {
      shape: "map",
      columns: ["exitCode"],
      rows: [{ exitCode: 0 }, "log text" as unknown as Record<string, unknown>],
    },
    total: 2,
    limited: false,
  });
  assertEquals(output, '{\n  "exitCode": 0\n}\n\nlog text');
});

Deno.test("renderQueryResultsTerminal: a list row longer than V8 can enumerate prints the rows as values (swamp-club#5054)", () => {
  // past V8's 2^27 array limit, so listing its characters would throw
  const long = "y".repeat(135_000_000);
  const output = renderQueryResultsTerminal({
    predicate: "true",
    select: "[name]",
    results: [],
    projected: { shape: "list", rows: [["a"], long as unknown as unknown[]] },
    total: 2,
    limited: false,
  });
  const values = '[\n  "a"\n]\n\n';
  assertEquals(output.slice(0, values.length + 3), values + "yyy");
  assertEquals(output.length, values.length + long.length);
});

Deno.test("renderQueryResultsTerminal: a cell over 1 MiB prints the rows as values, one at 1 MiB stays a table", () => {
  const limit = 1024 * 1024;
  const table = (cell: string) =>
    renderQueryResultsTerminal({
      predicate: "true",
      select: "content",
      results: [],
      projected: {
        shape: "map",
        columns: ["exitCode", "stdout"],
        rows: [{ exitCode: 0, stdout: cell }],
      },
      total: 1,
      limited: false,
    });
  assertStringIncludes(stripAnsiCode(table("z".repeat(limit))), "│ exitCode");
  const over = "z".repeat(limit + 1);
  assertEquals(
    table(over),
    `{\n  "exitCode": 0,\n  "stdout": "${over}"\n}`,
  );
});

Deno.test("createDataQueryRenderer: a string row longer than V8 can enumerate prints after a flat row (swamp-club#5054)", async () => {
  // past V8's 2^27 array limit, so listing its characters would throw
  const log = "x".repeat(135_000_000);
  const data: DataQueryData = {
    predicate: "true",
    select: "content",
    results: [],
    projected: {
      shape: "map",
      columns: ["exitCode"],
      rows: [{ exitCode: 0 }, log as unknown as Record<string, unknown>],
    },
    total: 2,
    limited: false,
  };
  const out = collectingSink();
  await createDataQueryRenderer("log", false, { sink: out.sink }).handlers()
    .completed({ kind: "completed", data });
  const text = out.text();
  const flat = '{\n  "exitCode": 0\n}\n\n';
  assertEquals(text.slice(0, flat.length + 3), flat + "xxx");
  assertEquals(text.length, flat.length + log.length + 1);
});

await initializeLogging({ noColor: true });

async function captureLog(fn: () => unknown): Promise<string> {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((m) => [m, console[m]] as const);
  for (const [m] of originals) {
    console[m] = (...args: unknown[]) => {
      lines.push(
        args.map((a) => typeof a === "string" ? a : String(a)).join(" "),
      );
    };
  }
  try {
    await fn();
  } finally {
    for (const [m, orig] of originals) {
      console[m] = orig;
    }
  }
  return stripAnsiCode(lines.join("\n"));
}

const collisionWarning =
  'The query matched records of more than one spec under one data name: "run-{1}" has specs "host" (from "b"), "run" (from "a").';

const collisionData: DataQueryData = {
  predicate: 'name == "run-{1}"',
  results: [
    makeRecord({ name: "run-{1}", specName: "run", modelName: "a" }),
    makeRecord({ name: "run-{1}", specName: "host", modelName: "b" }),
  ],
  total: 2,
  limited: false,
  warnings: [collisionWarning],
};

Deno.test("createDataQueryRenderer: log mode logs each warning, braces included, and keeps it out of the results", async () => {
  let output = "";
  const logged = await captureLog(async () => {
    output = await renderLog(collisionData);
  });

  assertStringIncludes(logged, collisionWarning);
  assertEquals(output.includes("more than one spec"), false);
});

Deno.test("renderJson: warnings are included only when present", async () => {
  const withWarning = await renderJsonOutput(collisionData);
  assertEquals(withWarning.warnings, [collisionWarning]);

  const projected = await renderJsonOutput({
    ...collisionData,
    results: [],
    select: "name",
    projected: { shape: "scalar", values: ["run-{1}", "run-{1}"] },
  });
  assertEquals(projected.warnings, [collisionWarning]);

  const without = await renderJsonOutput({
    ...collisionData,
    warnings: undefined,
  });
  assertEquals("warnings" in without, false);
});

Deno.test("createDataQueryRenderer: a history suggestion changes only stderr", async () => {
  const predicate = 'workflowRunId == "old"';
  const data = { predicate, results: [], total: 0, limited: false };
  for (const mode of ["log", "json"] as const) {
    const err = collectingSink();
    const output = await renderText(mode, data, {
      predicate,
      stderr: err.sink,
    });
    assertEquals(output, await renderText(mode, data));
    assertEquals(
      err.text(),
      "Hint: Queries search only the latest versions by default. Add && version >= 0 to include historical versions.\n",
    );
  }
});

Deno.test("createDataQueryRenderer: skips pages, explicit history, unrelated filters and matches", async () => {
  const predicate = 'workflowRunId == "old"';
  const data = { predicate, results: [], total: 0, limited: false };
  const err = collectingSink();
  for (
    const options of [
      { predicate, limit: 0 },
      { predicate, cursor: "next" },
      { predicate: predicate + " && version >= 0" },
      { predicate: "true" },
      { predicate: "(" },
    ]
  ) {
    await renderText("json", data, { ...options, stderr: err.sink });
  }
  await renderText("json", { ...data, total: 1, results: [makeRecord()] }, {
    predicate,
    stderr: err.sink,
  });
  assertEquals(err.text(), "");
});

Deno.test("createDataQueryRenderer: unavailable stderr preserves the JSON result", async () => {
  const predicate = 'workflowRunId == "old"';
  const data = { predicate, results: [], total: 0, limited: false };
  let attempts = 0;
  const output = await renderText("json", data, {
    predicate,
    stderr: () => {
      attempts++;
      return Promise.reject(new Deno.errors.BadResource("closed"));
    },
  });
  assertEquals(attempts, 1);
  assertEquals(output, await renderText("json", data));
});
