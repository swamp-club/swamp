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
import { emptyBehaviorQuery } from "../../domain/models/behavior_query.ts";
import { createBehaviorSummary } from "../../domain/models/behavior_summary.ts";
import { emptyWorkflowQuery } from "../../domain/workflows/workflow_query.ts";
import { createWorkflowSummary } from "../../domain/workflows/workflow_summary.ts";
import {
  behaviorFtsExpression,
  behaviorIndexedText,
  ftsAnswerableTerm,
  MAX_FTS_CHARACTERS,
  MAX_FTS_FRAGMENT_LENGTH,
  MAX_FTS_TERMS,
  MAX_INDEXED_USES,
  workflowFtsExpression,
  workflowIndexedReferences,
  workflowIndexedText,
  workflowUsesLookups,
} from "./behavior_index_text.ts";

function terms(...values: string[]) {
  return { ...emptyBehaviorQuery, terms: values };
}

Deno.test("behaviorFtsExpression: binds each term as a lowercased FTS5 string joined with AND", () => {
  assertEquals(
    behaviorFtsExpression(terms("Web", "server")),
    '"server" AND "web"',
  );
});

Deno.test("behaviorFtsExpression: doubles inner double quotes so query text is never syntax", () => {
  assertEquals(
    behaviorFtsExpression(terms('a" OR "b')),
    '"a"" or ""b"',
  );
  assertEquals(behaviorFtsExpression(terms('"""')), '""""""""');
});

Deno.test("behaviorFtsExpression: leaves out terms FTS5 cannot answer as matchBehavior does", () => {
  assertEquals(behaviorFtsExpression(terms("ab", "x")), undefined);
  assertEquals(behaviorFtsExpression(terms("İnfra", "café")), undefined);
  assertEquals(behaviorFtsExpression(terms("ab\0c", "a\tbc")), undefined);
  assertEquals(behaviorFtsExpression(terms("\uD800ab")), undefined);
  assertEquals(behaviorFtsExpression(terms("ab", "web")), '"web"');
});

Deno.test("behaviorFtsExpression: undefined for a query with no terms, whatever its filters", () => {
  assertEquals(behaviorFtsExpression(emptyBehaviorQuery), undefined);
  assertEquals(
    behaviorFtsExpression({
      terms: [],
      types: ["aws/ec2"],
      tags: [{ key: "env", value: "prod" }],
      workspaces: ["infra"],
    }),
    undefined,
  );
});

Deno.test("behaviorFtsExpression: keeps the longest terms, ties in query order, up to the cap", () => {
  const many = Array.from(
    { length: MAX_FTS_TERMS + 3 },
    (_, i) => `t${String(i).padStart(2, "0")}`,
  );
  many.push("longest-term");
  const expression = behaviorFtsExpression(terms(...many));
  const kept = expression?.split(" AND ").map((t) => t.slice(1, -1));
  assertEquals(kept, [
    "longest-term",
    ...many.slice(0, MAX_FTS_TERMS - 1),
  ]);
});

Deno.test("behaviorFtsExpression: sends only a prefix of a long term", () => {
  const long = "abcdefghij".repeat(30);
  assertEquals(
    behaviorFtsExpression(terms(long.toUpperCase())),
    `"${long.slice(0, MAX_FTS_FRAGMENT_LENGTH)}"`,
  );
});

Deno.test("behaviorFtsExpression: drops repeats and terms inside a kept one", () => {
  assertEquals(
    behaviorFtsExpression(terms("web", "WEB", "server", "erv", "web")),
    '"server" AND "web"',
  );
  const repeated = Array(MAX_FTS_TERMS * 4).fill("the ".repeat(64));
  assertEquals(
    behaviorFtsExpression(terms(...repeated)),
    `"${"the ".repeat(64).slice(0, MAX_FTS_FRAGMENT_LENGTH)}"`,
  );
});

Deno.test("behaviorFtsExpression: sends at most the character budget, longest first", () => {
  const fragments = ["a", "b", "c", "d", "e"].map((c) =>
    c.repeat(MAX_FTS_FRAGMENT_LENGTH)
  );
  const expression = behaviorFtsExpression(terms(...fragments, "xyz"));
  const kept = expression?.split(" AND ").map((t) => t.slice(1, -1)) ?? [];
  assert(kept.join("").length <= MAX_FTS_CHARACTERS);
  assertEquals(
    kept,
    fragments.slice(
      0,
      Math.floor(MAX_FTS_CHARACTERS / MAX_FTS_FRAGMENT_LENGTH),
    ),
  );
  assertEquals(
    behaviorFtsExpression(
      terms(..."abcdefg".split("").map((c) => c.repeat(15)), "xyz"),
    ),
    ["a", "b", "c"].map((c) => `"${c.repeat(15)}"`).concat('"xyz"').join(
      " AND ",
    ),
  );
});

Deno.test("ftsAnswerableTerm: three or more printable ASCII characters, of any length", () => {
  assertEquals(ftsAnswerableTerm("abc"), true);
  assertEquals(ftsAnswerableTerm("a".repeat(10_000)), true);
  assertEquals(ftsAnswerableTerm("a b"), true);
  assertEquals(ftsAnswerableTerm("ab"), false);
  assertEquals(ftsAnswerableTerm("abç"), false);
  assertEquals(ftsAnswerableTerm("ab\n"), false);
});

Deno.test("behaviorIndexedText: lowercases the free-text fields as matchBehavior does", () => {
  const text = behaviorIndexedText(createBehaviorSummary({
    id: "ID-1",
    name: "Zzİ",
    type: "@Swamp/AWS",
    tags: { env: "Prod", team: "Ops" },
  }));
  assertEquals(text, {
    id: "id-1",
    name: "zzi̇",
    type: "@swamp/aws",
    description: "",
    tags: "prod\nops",
  });
});

Deno.test("behaviorIndexedText: replaces NUL, which SQLite text may cut at", () => {
  const text = behaviorIndexedText(createBehaviorSummary({
    id: "a",
    name: "a",
    type: "a",
    description: "web\0server",
  }));
  assertEquals(text.description, "web�server");
});

Deno.test("workflowFtsExpression: selects terms exactly as behaviorFtsExpression does", () => {
  const values = ["Web", "server", "ab", "naïve", 'say "hi"', "web"];
  assertEquals(
    workflowFtsExpression({ ...emptyWorkflowQuery, terms: values }),
    behaviorFtsExpression(terms(...values)),
  );
  assertEquals(workflowFtsExpression(emptyWorkflowQuery), undefined);
});

Deno.test("workflowIndexedText: lowercases id, name, description and tag values, and replaces NUL", () => {
  const text = workflowIndexedText(createWorkflowSummary({
    id: "ID-1",
    name: "Deploy\0X",
    tags: { Env: "PROD", team: "Ops" },
  }));
  assertEquals(text, {
    id: "id-1",
    name: "deploy\ufffdx",
    description: "",
    tags: "prod\nops",
  });
});

Deno.test("workflowIndexedReferences: one key per distinct name or type, lowercased", () => {
  const keys = workflowIndexedReferences(createWorkflowSummary({
    id: "i",
    name: "n",
    references: {
      definitions: ["DB", "db"],
      types: ["@swamp/AWS/s3"],
      workflows: ["db", "Child"],
    },
  }));
  assertEquals(
    keys.map((k) => `${k.kind}:${k.value}`).sort(),
    ["name:child", "name:db", "type:@swamp/aws/s3"],
  );
});

Deno.test("workflowIndexedReferences: a lone surrogate is stored as the lookup sends it", () => {
  const [key] = workflowIndexedReferences(createWorkflowSummary({
    id: "i",
    name: "n",
    references: { definitions: ["a\ud800"] },
  }));
  const [lookup] = workflowUsesLookups({
    ...emptyWorkflowQuery,
    uses: ["A\ud800"],
  });
  assertEquals(key.value, lookup.name);
  assertEquals(key.value, "a\ufffd");
});

Deno.test("workflowUsesLookups: a name key always, and a normalized type key when there is one", () => {
  assertEquals(
    workflowUsesLookups({
      ...emptyWorkflowQuery,
      uses: ["@Swamp/AWS::S3", "::"],
    }),
    [
      { name: "@swamp/aws::s3", type: "@swamp/aws/s3" },
      { name: "::" },
    ],
  );
});

Deno.test("workflowUsesLookups: at most the cap, longest first, repeats dropped", () => {
  const uses = Array.from(
    { length: MAX_INDEXED_USES + 3 },
    (_, i) => "u".repeat(i + 1),
  );
  const lookups = workflowUsesLookups({
    ...emptyWorkflowQuery,
    uses: [...uses, uses[0]],
  });
  assertEquals(lookups.length, MAX_INDEXED_USES);
  assertEquals(lookups[0].name, uses[uses.length - 1]);
  assert(lookups.every((l) => l.name.length > 3));
});
