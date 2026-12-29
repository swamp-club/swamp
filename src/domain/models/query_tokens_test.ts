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
  joinQueryArguments,
  printQueryFilter,
  printQueryTerm,
  printTagFilter,
  splitQueryTokens,
  TAG_PREFIX,
  WORKSPACE_PREFIX,
} from "./query_tokens.ts";

const PREFIXES = [TAG_PREFIX, WORKSPACE_PREFIX, "uses:"];

Deno.test("splitQueryTokens: splits on whitespace and reads known prefixes as filters", () => {
  assertEquals(
    splitQueryTokens(
      " deploy  uses:aws/ec2 workspace:infra tag:env=prod",
      PREFIXES,
    ),
    [
      { kind: "term", text: "deploy" },
      { kind: "filter", prefix: "uses:", value: "aws/ec2" },
      { kind: "filter", prefix: WORKSPACE_PREFIX, value: "infra" },
      { kind: "tag", filter: { key: "env", value: "prod" } },
    ],
  );
});

Deno.test("splitQueryTokens: a prefix in any case reads as its lowercase filter", () => {
  assertEquals(splitQueryTokens("USES:x Workspace:Infra TAG:k=v", PREFIXES), [
    { kind: "filter", prefix: "uses:", value: "x" },
    { kind: "filter", prefix: WORKSPACE_PREFIX, value: "Infra" },
    { kind: "tag", filter: { key: "k", value: "v" } },
  ]);
});

Deno.test("joinQueryArguments: a split filter part in any case stays a filter", () => {
  assertEquals(
    joinQueryArguments(["deploy", "USES:a b"], PREFIXES),
    'deploy uses:"a b"',
  );
});

Deno.test("printQueryTerm: quotes a term that starts with a prefix in any case", () => {
  assertEquals(printQueryTerm("Uses:x", PREFIXES), '"Uses:x"');
});

Deno.test("splitQueryTokens: a prefix the caller does not pass is free text", () => {
  assertEquals(splitQueryTokens("type:aws", PREFIXES), [
    { kind: "term", text: "type:aws" },
  ]);
  assertEquals(splitQueryTokens("tag:env", [WORKSPACE_PREFIX]), [
    { kind: "term", text: "tag:env" },
  ]);
});

Deno.test("splitQueryTokens: an empty filter value or tag part is free text", () => {
  assertEquals(splitQueryTokens("uses: tag: tag:=x tag:k=", PREFIXES), [
    { kind: "term", text: "uses:" },
    { kind: "term", text: "tag:" },
    { kind: "term", text: "tag:=x" },
    { kind: "term", text: "tag:k=" },
  ]);
});

Deno.test("splitQueryTokens: quotes keep words together and a quoted prefix is text", () => {
  assertEquals(
    splitQueryTokens('"deploy prod" "uses:x" uses:"a b" "half', PREFIXES),
    [
      { kind: "term", text: "deploy prod" },
      { kind: "term", text: "uses:x" },
      { kind: "filter", prefix: "uses:", value: "a b" },
      { kind: "term", text: "half" },
    ],
  );
});

Deno.test("splitQueryTokens: an empty quote pair inside a prefix quotes nothing, so the prefix is still a filter", () => {
  assertEquals(
    splitQueryTokens('uses"":x u""ses:y uses:z "uses":w', PREFIXES),
    [
      { kind: "filter", prefix: "uses:", value: "x" },
      { kind: "filter", prefix: "uses:", value: "y" },
      { kind: "filter", prefix: "uses:", value: "z" },
      { kind: "term", text: "uses:w" },
    ],
  );
});

Deno.test("splitQueryTokens: a backslash escapes a quote or backslash inside quotes", () => {
  assertEquals(splitQueryTokens('"a\\"b\\\\c"', PREFIXES), [
    { kind: "term", text: 'a"b\\c' },
  ]);
});

Deno.test("printQueryTerm: quotes a term with a known prefix, spaces or quotes", () => {
  assertEquals(printQueryTerm("uses:x", PREFIXES), '"uses:x"');
  assertEquals(printQueryTerm("type:x", PREFIXES), "type:x");
  assertEquals(printQueryTerm("a b", PREFIXES), '"a b"');
  assertEquals(printQueryTerm('a"b', PREFIXES), '"a\\"b"');
});

Deno.test("printQueryFilter and printTagFilter: quote values that need it", () => {
  assertEquals(printQueryFilter("uses:", "a b"), 'uses:"a b"');
  assertEquals(printTagFilter({ key: "a=b", value: "c d" }), 'tag:"a=b"="c d"');
  assertEquals(printTagFilter({ key: "team" }), "tag:team");
});

Deno.test("joinQueryArguments: a part the shell split is quoted again as one term", () => {
  const text = joinQueryArguments(
    ["deploy", "web tier", "tag:team=platform"],
    PREFIXES,
  );
  assertEquals(text, 'deploy "web tier" tag:team=platform');
});

Deno.test("joinQueryArguments: a split filter quotes only its value", () => {
  assertEquals(
    joinQueryArguments(["deploy", "tag:tier=web tier"], PREFIXES),
    'deploy tag:tier="web tier"',
  );
  assertEquals(
    joinQueryArguments(["deploy", "uses:my thing"], PREFIXES),
    'deploy uses:"my thing"',
  );
  assertEquals(
    joinQueryArguments(["deploy", "tag:a b"], PREFIXES),
    'deploy tag:"a b"',
  );
});

Deno.test("joinQueryArguments: a part that already reads as one token is kept as typed", () => {
  assertEquals(
    joinQueryArguments(["deploy", 'tag:tier="web tier"'], PREFIXES),
    'deploy tag:tier="web tier"',
  );
  assertEquals(
    joinQueryArguments(["deploy", '"web tier"'], PREFIXES),
    'deploy "web tier"',
  );
});

Deno.test("joinQueryArguments: a split part with an unknown or empty prefix is one phrase", () => {
  assertEquals(
    joinQueryArguments(["a", "type:x y"], PREFIXES),
    'a "type:x y"',
  );
  assertEquals(
    joinQueryArguments(["a", "uses: x"], PREFIXES),
    'a "uses: x"',
  );
  assertEquals(
    joinQueryArguments(["a", "tag:=x y"], PREFIXES),
    'a "tag:=x y"',
  );
});

Deno.test("joinQueryArguments: one part is the whole query, unchanged", () => {
  assertEquals(joinQueryArguments(["deploy prod"], PREFIXES), "deploy prod");
  assertEquals(
    joinQueryArguments(['deploy "web tier"'], PREFIXES),
    'deploy "web tier"',
  );
  assertEquals(joinQueryArguments([], PREFIXES), "");
});

Deno.test("joinQueryArguments: a part with an unclosed quote is quoted again, so it cannot swallow the parts after it", () => {
  const text = joinQueryArguments(['say"hi', "deploy", "uses:x"], PREFIXES);
  assertEquals(text, '"say\\"hi" deploy uses:x');
  assertEquals(splitQueryTokens(text, PREFIXES), [
    { kind: "term", text: 'say"hi' },
    { kind: "term", text: "deploy" },
    { kind: "filter", prefix: "uses:", value: "x" },
  ]);
  assertEquals(
    splitQueryTokens(
      joinQueryArguments(['tag:a="b', "deploy"], PREFIXES),
      PREFIXES,
    ),
    [
      { kind: "tag", filter: { key: "a", value: '"b' } },
      { kind: "term", text: "deploy" },
    ],
  );
});

Deno.test("joinQueryArguments: an escaped quote inside a closed quote is balanced and kept as typed", () => {
  assertEquals(
    joinQueryArguments(['"a\\"b"', "deploy"], PREFIXES),
    '"a\\"b" deploy',
  );
});
