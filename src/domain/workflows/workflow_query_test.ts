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
  emptyWorkflowQuery,
  parseWorkflowQuery,
  printWorkflowQuery,
  queryNeedsDefinitionTypes,
  type WorkflowQuery,
  workflowQueryTextOf,
} from "./workflow_query.ts";

function query(partial: Partial<WorkflowQuery>): WorkflowQuery {
  return { ...emptyWorkflowQuery, ...partial };
}

Deno.test("parseWorkflowQuery: an empty or blank string is the empty query", () => {
  assertEquals(parseWorkflowQuery(""), emptyWorkflowQuery);
  assertEquals(parseWorkflowQuery(" \t\n"), emptyWorkflowQuery);
});

Deno.test("parseWorkflowQuery: reads terms and the tag, workspace and uses filters", () => {
  assertEquals(
    parseWorkflowQuery(
      "deploy prod tag:env=prod tag:team workspace:infra uses:@swamp/aws",
    ),
    query({
      terms: ["deploy", "prod"],
      tags: [{ key: "env", value: "prod" }, { key: "team" }],
      workspaces: ["infra"],
      uses: ["@swamp/aws"],
    }),
  );
});

Deno.test("parseWorkflowQuery: type: is free text, since a workflow has no type", () => {
  assertEquals(
    parseWorkflowQuery("type:aws"),
    query({ terms: ["type:aws"] }),
  );
});

Deno.test("parseWorkflowQuery: a quoted phrase is one term and a quoted filter is text", () => {
  assertEquals(
    parseWorkflowQuery('"deploy prod" "uses:x"'),
    query({ terms: ["deploy prod", "uses:x"] }),
  );
});

Deno.test("printWorkflowQuery: quotes a term that would read as a filter", () => {
  const q = query({ terms: ["uses:x", "type:y", "a b"], uses: ["c d"] });
  assertEquals(printWorkflowQuery(q), '"uses:x" type:y "a b" uses:"c d"');
  assertEquals(parseWorkflowQuery(printWorkflowQuery(q)), q);
});

function fromArgs(args: string[]): WorkflowQuery {
  return parseWorkflowQuery(workflowQueryTextOf(args));
}

Deno.test("workflowQueryTextOf: a filter value or phrase with a space survives however it was quoted", () => {
  const tier = query({
    terms: ["deploy"],
    tags: [{ key: "tier", value: "web tier" }],
  });
  // deploy tag:tier="web tier", after the shell strips the quotes
  assertEquals(fromArgs(["deploy", "tag:tier=web tier"]), tier);
  // deploy 'tag:tier="web tier"'
  assertEquals(fromArgs(["deploy", 'tag:tier="web tier"']), tier);
  const phrase = query({ terms: ["deploy", "web tier"] });
  assertEquals(fromArgs(["deploy", '"web tier"']), phrase);
  assertEquals(fromArgs(["deploy", "web tier"]), phrase);
  assertEquals(
    fromArgs(["deploy", "uses:my thing"]),
    query({ terms: ["deploy"], uses: ["my thing"] }),
  );
});

Deno.test("workflowQueryTextOf: type: is not a workflow filter, so a split type: part is one phrase", () => {
  assertEquals(
    fromArgs(["a", "type:x y"]),
    query({ terms: ["a", "type:x y"] }),
  );
});

Deno.test("workflowQueryTextOf: a stray double quote in one argument stays in that argument", () => {
  assertEquals(
    fromArgs(['say"hi', "deploy", "tag:env=prod"]),
    query({
      terms: ['say"hi', "deploy"],
      tags: [{ key: "env", value: "prod" }],
    }),
  );
  assertEquals(
    fromArgs(['"web', "tier", "uses:db"]),
    query({ terms: ['"web', "tier"], uses: ["db"] }),
  );
});

Deno.test("queryNeedsDefinitionTypes: only a query with a uses: filter", () => {
  const needs = (text: string) =>
    queryNeedsDefinitionTypes(parseWorkflowQuery(text));
  assertEquals(needs(""), false);
  assertEquals(needs("deploy web"), false);
  assertEquals(needs("tag:team=platform workspace:infra"), false);
  assertEquals(needs('"uses:db"'), false);
  assertEquals(needs("uses:db-server"), true);
  assertEquals(needs("deploy uses:@swamp/aws"), true);
});
