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
  type BehaviorQuery,
  behaviorQueryTextOf,
  emptyBehaviorQuery,
  parseBehaviorQuery,
  printBehaviorQuery,
} from "./behavior_query.ts";

function query(partial: Partial<BehaviorQuery>): BehaviorQuery {
  return { ...emptyBehaviorQuery, ...partial };
}

Deno.test("parseBehaviorQuery: an empty or blank string is the empty query", () => {
  assertEquals(parseBehaviorQuery(""), emptyBehaviorQuery);
  assertEquals(parseBehaviorQuery("  \t\n "), emptyBehaviorQuery);
});

Deno.test("parseBehaviorQuery: splits free text into terms on whitespace", () => {
  assertEquals(
    parseBehaviorQuery("  prod   web\tServer "),
    query({ terms: ["prod", "web", "Server"] }),
  );
});

Deno.test("parseBehaviorQuery: reads type, tag and workspace filters", () => {
  assertEquals(
    parseBehaviorQuery(
      "aws type:@swamp/aws/ec2 tag:env=prod tag:team workspace:infra",
    ),
    query({
      terms: ["aws"],
      types: ["@swamp/aws/ec2"],
      tags: [{ key: "env", value: "prod" }, { key: "team" }],
      workspaces: ["infra"],
    }),
  );
});

Deno.test("parseBehaviorQuery: filter prefixes ignore case", () => {
  assertEquals(
    parseBehaviorQuery("Type:x TAG:a=b WORKSPACE:Infra"),
    query({
      types: ["x"],
      tags: [{ key: "a", value: "b" }],
      workspaces: ["Infra"],
    }),
  );
});

Deno.test("parseBehaviorQuery: a quoted prefix in any case stays free text", () => {
  assertEquals(
    parseBehaviorQuery('"TAG:a=b" "Type:x"'),
    query({ terms: ["TAG:a=b", "Type:x"] }),
  );
});

Deno.test("parseBehaviorQuery: only ASCII letters fold, so a Kelvin sign is not a k", () => {
  assertEquals(
    parseBehaviorQuery("wor\u212Aspace:x"),
    query({ terms: ["wor\u212Aspace:x"] }),
  );
});

Deno.test("printBehaviorQuery: quotes a term that starts with a prefix in any case", () => {
  assertEquals(
    printBehaviorQuery(query({ terms: ["TAG:a=b"] })),
    '"TAG:a=b"',
  );
});

Deno.test("parseBehaviorQuery: quotes group whitespace into one term", () => {
  assertEquals(
    parseBehaviorQuery('"prod web" x"y z"'),
    query({ terms: ["prod web", "xy z"] }),
  );
});

Deno.test("parseBehaviorQuery: a backslash escapes a quote or backslash inside quotes", () => {
  assertEquals(
    parseBehaviorQuery(String.raw`"a\"b\\c"`),
    query({ terms: ['a"b\\c'] }),
  );
});

Deno.test("parseBehaviorQuery: a backslash before any other character inside quotes is kept", () => {
  assertEquals(
    parseBehaviorQuery(String.raw`workspace:"C:\work\infra" "a\b"`),
    query({ terms: ["a\\b"], workspaces: ["C:\\work\\infra"] }),
  );
});

Deno.test("parseBehaviorQuery: a backslash outside quotes is literal", () => {
  assertEquals(parseBehaviorQuery(String.raw`a\b`), query({ terms: ["a\\b"] }));
});

Deno.test("parseBehaviorQuery: a quoted filter prefix is free text", () => {
  assertEquals(
    parseBehaviorQuery('"type:x" "tag":a=b'),
    query({ terms: ["type:x", "tag:a=b"] }),
  );
});

Deno.test("parseBehaviorQuery: a filter value may be quoted", () => {
  assertEquals(
    parseBehaviorQuery('type:"a b" tag:"k=1"="v w" workspace:"my ws"'),
    query({
      types: ["a b"],
      tags: [{ key: "k=1", value: "v w" }],
      workspaces: ["my ws"],
    }),
  );
});

Deno.test("parseBehaviorQuery: a tag splits at the first unquoted equals sign", () => {
  assertEquals(
    parseBehaviorQuery("tag:a=b=c"),
    query({ tags: [{ key: "a", value: "b=c" }] }),
  );
});

Deno.test("parseBehaviorQuery: a filter with an empty value is free text", () => {
  assertEquals(
    parseBehaviorQuery('type: workspace: tag: tag:=v tag:k= type:""'),
    query({
      terms: ["type:", "workspace:", "tag:", "tag:=v", "tag:k=", "type:"],
    }),
  );
});

Deno.test("parseBehaviorQuery: a bare empty quoted token is dropped", () => {
  assertEquals(parseBehaviorQuery('a "" b'), query({ terms: ["a", "b"] }));
});

Deno.test("parseBehaviorQuery: an unclosed quote runs to the end of the text", () => {
  assertEquals(
    parseBehaviorQuery('web "prod us'),
    query({ terms: ["web", "prod us"] }),
  );
  assertEquals(
    parseBehaviorQuery('tag:env="us east'),
    query({ tags: [{ key: "env", value: "us east" }] }),
  );
  assertEquals(parseBehaviorQuery('"'), emptyBehaviorQuery);
  assertEquals(parseBehaviorQuery('"a\\'), query({ terms: ["a\\"] }));
});

Deno.test("printBehaviorQuery: prints terms, then type, tag and workspace filters", () => {
  assertEquals(
    printBehaviorQuery(query({
      terms: ["aws", "web"],
      types: ["@swamp/aws/ec2"],
      tags: [{ key: "env", value: "prod" }, { key: "team" }],
      workspaces: ["infra"],
    })),
    "aws web type:@swamp/aws/ec2 tag:env=prod tag:team workspace:infra",
  );
});

Deno.test("printBehaviorQuery: quotes only where the text needs it", () => {
  assertEquals(
    printBehaviorQuery(query({
      terms: ["prod web", 'a"b', "c\\d", "type:x", "workspace:"],
      types: ["a b"],
      tags: [{ key: "k=1", value: "x=y" }, { key: "k", value: "v w" }],
    })),
    String
      .raw`"prod web" "a\"b" "c\\d" "type:x" "workspace:" type:"a b" tag:"k=1"=x=y tag:k="v w"`,
  );
});

Deno.test("printBehaviorQuery: the empty query prints as an empty string", () => {
  assertEquals(printBehaviorQuery(emptyBehaviorQuery), "");
});

function fromArgs(args: string[]): BehaviorQuery {
  return parseBehaviorQuery(behaviorQueryTextOf(args));
}

Deno.test("behaviorQueryTextOf: a filter value or phrase with a space survives however it was quoted", () => {
  const tier = query({
    terms: ["aws"],
    tags: [{ key: "tier", value: "web tier" }],
  });
  // aws tag:tier="web tier", after the shell strips the quotes
  assertEquals(fromArgs(["aws", "tag:tier=web tier"]), tier);
  // aws 'tag:tier="web tier"'
  assertEquals(fromArgs(["aws", 'tag:tier="web tier"']), tier);
  const phrase = query({ terms: ["aws", "web tier"] });
  assertEquals(fromArgs(["aws", "web tier"]), phrase);
  assertEquals(fromArgs(["aws", '"web tier"']), phrase);
});

Deno.test("behaviorQueryTextOf: a split type: or workspace: part stays a filter", () => {
  assertEquals(
    fromArgs(["aws", "type:x y", "workspace:my infra"]),
    query({ terms: ["aws"], types: ["x y"], workspaces: ["my infra"] }),
  );
});

Deno.test("behaviorQueryTextOf: a stray double quote in one argument stays in that argument", () => {
  assertEquals(
    fromArgs(['say"hi', "aws", "tag:env=prod"]),
    query({
      terms: ['say"hi', "aws"],
      tags: [{ key: "env", value: "prod" }],
    }),
  );
});

Deno.test("behaviorQueryTextOf: one argument is the whole query, unchanged", () => {
  assertEquals(behaviorQueryTextOf(["web tier"]), "web tier");
  assertEquals(
    behaviorQueryTextOf(['aws tag:tier="web tier"']),
    'aws tag:tier="web tier"',
  );
});
