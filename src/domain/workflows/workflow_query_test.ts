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
  type WorkflowQuery,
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
