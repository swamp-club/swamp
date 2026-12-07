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

Deno.test("joinQueryArguments: a part holding whitespace stays one term", () => {
  const text = joinQueryArguments(["deploy", "web tier", "tag:team=platform"]);
  assertEquals(text, 'deploy "web tier" tag:team=platform');
  assertEquals(splitQueryTokens(text, PREFIXES), [
    { kind: "term", text: "deploy" },
    { kind: "term", text: "web tier" },
    { kind: "tag", filter: { key: "team", value: "platform" } },
  ]);
});

Deno.test("joinQueryArguments: one part is the whole query, unchanged", () => {
  assertEquals(joinQueryArguments(["deploy prod"]), "deploy prod");
  assertEquals(
    joinQueryArguments(['deploy "web tier"']),
    'deploy "web tier"',
  );
  assertEquals(joinQueryArguments([]), "");
});
