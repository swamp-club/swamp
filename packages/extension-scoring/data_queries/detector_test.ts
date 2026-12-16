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
  MAX_STORED_DATA_QUERY_FINDINGS,
  summarizeDataQueries,
} from "./detector.ts";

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

Deno.test("dataQueryTargets: past the file cap, the rest are unread", () => {
  const files = Array.from(
    { length: MAX_DATA_QUERY_FILES + 1 },
    (_, i) => ({ path: `models/m${String(i).padStart(6, "0")}.ts`, size: 1 }),
  );
  const { targets, truncated, unread } = dataQueryTargets(files);
  assertEquals(targets.length, MAX_DATA_QUERY_FILES);
  assertEquals(truncated, true);
  assertEquals(unread, [files[files.length - 1].path]);
});

Deno.test("summarizeDataQueries: passes only with no findings and a full scan, and stores a capped list", () => {
  assertEquals(summarizeDataQueries([], false).passed, true);
  assertEquals(summarizeDataQueries([], true).passed, false);
  const many = Array.from(
    { length: MAX_STORED_DATA_QUERY_FINDINGS + 5 },
    (_, i) => ({ file: "models/m.ts", line: i + 1, message: "m" }),
  );
  const result = summarizeDataQueries(many, false);
  assertEquals(result.passed, false);
  assertEquals(result.count, MAX_STORED_DATA_QUERY_FINDINGS + 5);
  assertEquals(result.findings.length, MAX_STORED_DATA_QUERY_FINDINGS);
});
