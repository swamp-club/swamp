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
import {
  dataQueryTargets,
  detectUnscopedDataQueries,
  isUnscopedPredicate,
  MAX_DATA_QUERY_FILES,
} from "./unscoped_data_queries.ts";

const UNSCOPED = 'modelType == "@ns/t" && name == "a"';

Deno.test("isUnscopedPredicate: needs a modelType equality and a name equality or list, without specName", () => {
  assertEquals(isUnscopedPredicate(UNSCOPED), true);
  assertEquals(isUnscopedPredicate('modelType=="@ns/t"&&name=="a"'), true);
  assertEquals(
    isUnscopedPredicate('modelType == "@ns/t" && name in ["a"]'),
    true,
  );
  assertEquals(isUnscopedPredicate(`${UNSCOPED} && specName == "run"`), false);
  assertEquals(isUnscopedPredicate('modelType == "@ns/t"'), false);
  assertEquals(isUnscopedPredicate('name == "a"'), false);
  assertEquals(
    isUnscopedPredicate('modelType == "@ns/t" && modelName == "a"'),
    false,
  );
  assertEquals(
    isUnscopedPredicate('modelType == "@ns/t" && attributes.name == "a"'),
    false,
  );
  assertEquals(
    isUnscopedPredicate('modelType == "@ns/t" && name.startsWith("a")'),
    false,
  );
  assertEquals(
    isUnscopedPredicate('modelType == "@ns/t" && name index'),
    false,
  );
});

Deno.test("detectUnscopedDataQueries: reports each call at its own line, in source order", () => {
  const source = [
    "export async function run(context) {",
    `  await context.queryData('${UNSCOPED}');`,
    `  await context.queryData('${UNSCOPED} && specName == "run"');`,
    `  await context["queryData"]('${UNSCOPED}');`,
    `  await context.queryData!('${UNSCOPED}');`,
    "}",
  ].join("\n");
  const found = detectUnscopedDataQueries("models/m.ts", source);
  assertEquals(found.map((f) => f.line), [2, 4, 5]);
  assertStringIncludes(found[0].message, 'specName == "<spec>"');
});

Deno.test("detectUnscopedDataQueries: a call nested in another call's arguments is read", () => {
  const source = `await Promise.all([ctx.queryData(\`${UNSCOPED}\`)]);\n`;
  assertEquals(
    detectUnscopedDataQueries("models/m.ts", source).map((f) => f.line),
    [1],
  );
});

Deno.test("detectUnscopedDataQueries: predicate text in a comment or a plain string is not a call", () => {
  const source = [
    `// queryData('${UNSCOPED}')`,
    `const doc = "queryData('${UNSCOPED}')";`,
  ].join("\n");
  assertEquals(detectUnscopedDataQueries("models/m.ts", source), []);
});

Deno.test("detectUnscopedDataQueries: a module that never names queryData is not parsed", () => {
  assertEquals(detectUnscopedDataQueries("models/m.ts", "this is not ("), []);
});

const DETECTION: {
  name: string;
  path: string;
  source: string;
  lines: number[];
}[] = [
  {
    name: "template predicate on modelType and name",
    path: "models/m.ts",
    source:
      'export async function run(context, id) {\n  return await context.queryData(`modelType == "@ns/t" && name == "${id}"`);\n}\n',
    lines: [2],
  },
  {
    name: "the same predicate naming its spec",
    path: "models/m.ts",
    source:
      'export async function run(context, id) {\n  return await context.queryData(`modelType == "@ns/t" && name == "${id}" && specName == "run"`);\n}\n',
    lines: [],
  },
  {
    name: "a predicate held in a variable",
    path: "models/m.ts",
    source:
      'export async function run(context, id) {\n  const p = `modelType == "@ns/t" && name == "${id}"`;\n  return await context.queryData(p);\n}\n',
    lines: [],
  },
  {
    name: "a predicate built by a function",
    path: "models/m.ts",
    source:
      'const byName = (id) => `modelType == "@ns/t" && name == "${id}"`;\nexport async function run(context, id) {\n  return await context.queryData(byName(id));\n}\n',
    lines: [],
  },
  {
    name: "a predicate on modelType alone",
    path: "models/m.ts",
    source:
      "export async function run(context) {\n  return await context.queryData('modelType == \"@ns/t\"');\n}\n",
    lines: [],
  },
  {
    name: "a plain string predicate with name in a list",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData(\n    \'modelType == "@ns/t" && name in ["a", "b"]\',\n  );\n}\n',
    lines: [2],
  },
  {
    name: "an optional call and an as-const argument",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData?.(\n    \'modelType == "@ns/t" && name == "a"\' as const,\n  );\n}\n',
    lines: [2],
  },
  {
    name: "a bare queryData identifier and a parenthesised argument",
    path: "models/m.ts",
    source:
      'export async function run({ queryData }) {\n  return await queryData((\'modelType == "@ns/t" && name == "a"\'));\n}\n',
    lines: [2],
  },
  {
    name: "specName via tags counts as scoped",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData(\'modelType == "@ns/t" && name == "a" && tags.specName == "run"\');\n}\n',
    lines: [],
  },
  {
    name: "a negated specName clause counts as scoped",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData(\'modelType == "@ns/t" && name == "a" && specName != "old"\');\n}\n',
    lines: [],
  },
  {
    name: "modelName is not name",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData(\'modelType == "@ns/t" && modelName == "a"\');\n}\n',
    lines: [],
  },
  {
    name: "a field only a placeholder names is not read",
    path: "models/m.ts",
    source:
      'export async function run(context, field) {\n  return await context.queryData(`modelType == "@ns/t" && ${field} == "a"`);\n}\n',
    lines: [],
  },
  {
    name: "a module that does not parse",
    path: "models/m.ts",
    source:
      'export async function run(context) {\n  return await context.queryData(\'modelType == "@ns/t" && name == "a"\'\n',
    lines: [],
  },
  {
    name: "a JavaScript module",
    path: "models/m.js",
    source:
      'export async function run(context) {\n  return await context.queryData(\'modelType == "@ns/t" && name == "a"\');\n}\n',
    lines: [2],
  },
  {
    name: "another method of the same name",
    path: "models/m.ts",
    source:
      'export async function run(client) {\n  return await client.queryDataset(\'modelType == "@ns/t" && name == "a"\');\n}\n',
    lines: [],
  },
];

for (const c of DETECTION) {
  Deno.test(`detectUnscopedDataQueries: ${c.name}`, () => {
    assertEquals(
      detectUnscopedDataQueries(c.path, c.source).map((f) => f.line),
      c.lines,
    );
  });
}

Deno.test("dataQueryTargets: source modules, not tests, bundles or docs", () => {
  assertEquals(
    dataQueryTargets([
      { "path": "models/m.ts", "size": 10 },
      { "path": "models/m_test.ts", "size": 10 },
      { "path": "bundles/m.js", "size": 10 },
      { "path": "vault-bundles/v.js", "size": 10 },
      { "path": "README.md", "size": 10 },
      { "path": "files/helper.js", "size": 10 },
      { "path": "vaults/v.ts", "size": 10 },
    ]),
    {
      "targets": ["files/helper.js", "models/m.ts", "vaults/v.ts"],
      "unread": [],
    },
  );
});

Deno.test("dataQueryTargets: a module over the size cap is unread and truncates", () => {
  assertEquals(
    dataQueryTargets([{ "path": "models/big.ts", "size": 1048577 }, {
      "path": "models/m.ts",
      "size": 10,
    }]),
    { "targets": ["models/m.ts"], "unread": ["models/big.ts"] },
  );
});

Deno.test("dataQueryTargets: past the file cap, the rest are unread", () => {
  const files = Array.from(
    { length: MAX_DATA_QUERY_FILES + 1 },
    (_, i) => ({ path: `models/m${String(i).padStart(6, "0")}.ts`, size: 1 }),
  );
  const { targets, unread } = dataQueryTargets(files);
  assertEquals(targets.length, MAX_DATA_QUERY_FILES);
  assertEquals(unread, [files[files.length - 1].path]);
});
