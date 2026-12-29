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
import {
  computeAnalysisFactors,
  countFencedCodeBlocks,
  hasFencedCodeBlock,
} from "./analysis.ts";
import type {
  DocumentationMeasurement,
  EntrypointDocumentation,
} from "../documentation/measure.ts";
import { stripAnsi } from "../text.ts";

function entry(
  path: string,
  hasModuleDoc: boolean,
  exportedSymbols: number,
  documentedSymbols: number,
): EntrypointDocumentation {
  return { path, hasModuleDoc, exportedSymbols, documentedSymbols };
}

function measured(
  ...entrypoints: EntrypointDocumentation[]
): DocumentationMeasurement {
  return { entrypoints, failure: null };
}

Deno.test("stripAnsi removes colour codes", () => {
  const input = "\x1b[31merror\x1b[0m";
  assertEquals(stripAnsi(input), "error");
});

Deno.test("hasFencedCodeBlock: true when markdown has a fence", () => {
  assertEquals(hasFencedCodeBlock("# hi\n```ts\nconsole.log(1)\n```\n"), true);
});

Deno.test("hasFencedCodeBlock: false when no fence", () => {
  assertEquals(hasFencedCodeBlock("# hi\njust text\n"), false);
});

Deno.test("countFencedCodeBlocks: counts complete fences", () => {
  const md = "# hi\n```\nA\n```\n\n```ts\nB\n```\n";
  assertEquals(countFencedCodeBlocks(md), 2);
});

Deno.test("countFencedCodeBlocks: 0 when empty", () => {
  assertEquals(countFencedCodeBlocks(""), 0);
});

Deno.test("[parity] hasFencedCodeBlock - triple-backtick block matches", () => {
  const md = "# Title\n\n```ts\nconst x = 1;\n```\n";
  assertEquals(hasFencedCodeBlock(md), true);
});

Deno.test("[parity] hasFencedCodeBlock - fenced block with language tag", () => {
  const md = "preamble\n\n```yaml\nkey: value\n```\n";
  assertEquals(hasFencedCodeBlock(md), true);
});

Deno.test("[parity] hasFencedCodeBlock - no fence returns false", () => {
  const md = "# Title\n\nSome prose.\n\nMore prose.";
  assertEquals(hasFencedCodeBlock(md), false);
});

Deno.test("[parity] hasFencedCodeBlock - inline backticks are not a block", () => {
  const md = "Use `foo()` to do it.";
  assertEquals(hasFencedCodeBlock(md), false);
});

Deno.test("[parity] countFencedCodeBlocks - counts multiple blocks", () => {
  const md = "# Title\n\n```ts\nconst x = 1;\n```\n\nSome prose.\n\n" +
    "```yaml\nfoo: bar\n```\n";
  assertEquals(countFencedCodeBlocks(md), 2);
});

Deno.test("[parity] countFencedCodeBlocks - returns 0 when there are no fences", () => {
  assertEquals(countFencedCodeBlocks("# Plain markdown"), 0);
});

Deno.test("[parity] countFencedCodeBlocks - single block counts as 1", () => {
  const md = "```ts\nconst x = 1;\n```\n";
  assertEquals(countFencedCodeBlocks(md), 1);
});

Deno.test("computeAnalysisFactors: all clean", () => {
  const f = computeAnalysisFactors({
    readme: "# title\n\n" + "abc ".repeat(200) +
      "\n\n```ts\nusage\n```\n\n```ts\nmore\n```\n",
    hasLicenseFile: true,
    documentation: measured(entry("models/a.ts", true, 1, 1)),
  });
  assertEquals(f.hasReadme, true);
  assertEquals(f.hasReadmeExamples, true);
  assertEquals(f.allEntrypointsDocs, true);
  assertEquals(f.percentageDocumentedSymbols, 1);
  assertEquals(f.allFastCheck, true);
  assertEquals(f.hasLicenseFile, true);
  assert(f.readmeLength !== null && f.readmeLength > 500);
  assertEquals(f.readmeCodeBlockCount, 2);
});

Deno.test("computeAnalysisFactors: hasReadme is true when only a module doc is present", () => {
  const f = computeAnalysisFactors({
    readme: null,
    hasLicenseFile: false,
    documentation: measured(entry("models/a.ts", true, 0, 0)),
  });
  assertEquals(f.hasReadme, true);
  assertEquals(f.hasReadmeExamples, false);
  assertEquals(f.allEntrypointsDocs, true);
  assertEquals(f.readmeLength, null);
  assertEquals(f.readmeCodeBlockCount, null);
});

Deno.test("computeAnalysisFactors: every entrypoint needs a module doc", () => {
  const f = computeAnalysisFactors({
    readme: null,
    hasLicenseFile: false,
    documentation: measured(
      entry("models/a.ts", true, 0, 0),
      entry("models/b.ts", false, 0, 0),
    ),
  });
  assertEquals(f.hasReadme, true);
  assertEquals(f.allEntrypointsDocs, false);
});

Deno.test("computeAnalysisFactors: zero entrypoints = percentage 1 (vacuous)", () => {
  const f = computeAnalysisFactors({
    readme: "# hi",
    hasLicenseFile: false,
    documentation: measured(),
  });
  assertEquals(f.percentageDocumentedSymbols, 1);
  assertEquals(f.allEntrypointsDocs, false);
});

Deno.test("computeAnalysisFactors: symbols are summed across entrypoints and rounded to 4 places", () => {
  const f = computeAnalysisFactors({
    readme: null,
    hasLicenseFile: false,
    documentation: measured(
      entry("models/a.ts", false, 2, 1),
      entry("models/b.ts", false, 1, 0),
    ),
  });
  assertEquals(f.percentageDocumentedSymbols, 0.3333);
});

Deno.test("computeAnalysisFactors: a failed measurement documents nothing and has no module docs", () => {
  const f = computeAnalysisFactors({
    readme: null,
    hasLicenseFile: false,
    documentation: {
      entrypoints: [entry("models/a.ts", true, 1, 1)],
      failure: "Could not parse models/a.ts: Unexpected token (1:13)",
    },
  });
  assertEquals(f.hasReadme, false);
  assertEquals(f.allEntrypointsDocs, false);
  assertEquals(f.percentageDocumentedSymbols, 0);
});

Deno.test("computeAnalysisFactors: the retired slow-types check always passes", () => {
  const f = computeAnalysisFactors({
    readme: null,
    hasLicenseFile: false,
    documentation: measured(entry("models/a.ts", false, 3, 0)),
  });
  assertEquals(f.allFastCheck, true);
});
