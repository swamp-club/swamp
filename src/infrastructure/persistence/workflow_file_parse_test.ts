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

import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import {
  isPrimaryWorkflowFileName,
  parseWorkflowText,
} from "./workflow_file_parse.ts";
import { WorkflowSchemaError } from "../../domain/workflows/workflow_schema_error.ts";

const ID = "8f6f1f5e-3c39-4c39-9d5b-0a9f6d8f2b11";

const WORKFLOW_YAML = `id: ${ID}
name: deploy
version: 1
jobs:
  - name: main
    steps:
      - name: get
        task:
          type: model_method
          modelIdOrName: db
          methodName: get
`;

Deno.test("parseWorkflowText: a valid file is a workflow", () => {
  const parsed = parseWorkflowText(WORKFLOW_YAML);
  assert(parsed.kind === "workflow");
  assertEquals(parsed.workflow.id, ID);
  assertEquals(parsed.workflow.name, "deploy");
});

Deno.test("parseWorkflowText: YAML that parses to nothing is empty", () => {
  assertEquals(parseWorkflowText("").kind, "empty");
  assertEquals(parseWorkflowText("# only a comment\n").kind, "empty");
});

Deno.test("parseWorkflowText: unparseable YAML is broken, not thrown", () => {
  assertEquals(parseWorkflowText("this: is: not: valid: [").kind, "broken");
});

Deno.test("parseWorkflowText: a file failing the workflow schema is broken with the schema error", () => {
  const parsed = parseWorkflowText("name: deploy\n");
  assert(parsed.kind === "broken");
  assertInstanceOf(parsed.error, WorkflowSchemaError);
});

Deno.test("isPrimaryWorkflowFileName: only workflow-*.yaml names", () => {
  assert(isPrimaryWorkflowFileName("workflow-deploy.yaml"));
  assert(!isPrimaryWorkflowFileName("deploy.yaml"));
  assert(!isPrimaryWorkflowFileName("workflow-deploy.yml"));
  assert(!isPrimaryWorkflowFileName("workflow-deploy.yaml.bak"));
});

Deno.test("parseWorkflowText: requireJobs reads a document without a top-level jobs key as empty, and a workflow as before", () => {
  assertEquals(
    parseWorkflowText("name: x\nrows: [1]\n", { requireJobs: true }).kind,
    "empty",
  );
  assertEquals(
    parseWorkflowText("- jobs\n", { requireJobs: true }).kind,
    "empty",
  );
  assertEquals(
    parseWorkflowText(WORKFLOW_YAML, { requireJobs: true }).kind,
    "workflow",
  );
  assertEquals(parseWorkflowText("name: x\nrows: [1]\n").kind, "broken");
});
