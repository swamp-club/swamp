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
  DefinitionTypeLookup,
  typesThroughDefinitions,
} from "./definition_types.ts";
import { createWorkflowSummary } from "./workflow_summary.ts";

const WEB_ID = "5f0c6a9e-2b1d-4c3e-8f7a-1b2c3d4e5f60";

function resolved(
  definitions: string[],
  lookup: DefinitionTypeLookup,
  types: string[] = [],
): string[] {
  const { references } = createWorkflowSummary({
    id: "wf",
    name: "wf",
    references: { definitions, types },
  });
  return typesThroughDefinitions(references, lookup);
}

Deno.test("typesThroughDefinitions: a definition named by a step gives its normalized type", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "@swamp/AWS::EC2" },
  ]);
  assertEquals(resolved(["web"], lookup), ["@swamp/aws/ec2"]);
});

Deno.test("typesThroughDefinitions: a UUID reference resolves by id, in any case", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "@swamp/aws/ec2" },
  ]);
  assertEquals(resolved([WEB_ID.toUpperCase()], lookup), ["@swamp/aws/ec2"]);
});

Deno.test("typesThroughDefinitions: a name never matches by id unless it is a UUID", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: "not-a-uuid", name: "web", type: "@swamp/aws/ec2" },
  ]);
  assertEquals(resolved(["not-a-uuid"], lookup), []);
});

Deno.test("typesThroughDefinitions: names match exactly, as a run looks them up", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "@swamp/aws/ec2" },
  ]);
  assertEquals(resolved(["Web"], lookup), []);
  assertEquals(resolved(["missing"], lookup), []);
});

Deno.test("typesThroughDefinitions: a name resolves by name before an id equal to it", () => {
  const otherId = "6a1d7b0f-3c2e-4d4f-9a8b-2c3d4e5f6071";
  const lookup = DefinitionTypeLookup.of([
    { id: otherId, name: WEB_ID, type: "command/shell" },
    { id: WEB_ID, name: "web", type: "@swamp/aws/ec2" },
  ]);
  assertEquals(resolved([WEB_ID], lookup), ["command/shell"]);
});

Deno.test("typesThroughDefinitions: a primary definition shadows an auto-definition of the same name", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "command/shell", auto: true },
    {
      id: "6a1d7b0f-3c2e-4d4f-9a8b-2c3d4e5f6071",
      name: "web",
      type: "@swamp/aws/ec2",
    },
  ]);
  assertEquals(resolved(["web"], lookup), ["@swamp/aws/ec2"]);
  const autoOnly = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "command/shell", auto: true },
  ]);
  assertEquals(resolved(["web"], autoOnly), ["command/shell"]);
});

Deno.test("typesThroughDefinitions: a name shared by primary definitions of two types gives both", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "command/shell" },
    {
      id: "6a1d7b0f-3c2e-4d4f-9a8b-2c3d4e5f6071",
      name: "web",
      type: "@swamp/aws/ec2",
    },
  ]);
  assertEquals(resolved(["web"], lookup), ["@swamp/aws/ec2", "command/shell"]);
});

Deno.test("typesThroughDefinitions: leaves out types the steps name directly, and sorts the rest", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "@swamp/aws/ec2" },
    {
      id: "6a1d7b0f-3c2e-4d4f-9a8b-2c3d4e5f6071",
      name: "db",
      type: "@swamp/aws/rds",
    },
    {
      id: "7b2e8c1a-4d3f-4e5a-8b9c-3d4e5f607182",
      name: "sh",
      type: "command/shell",
    },
  ]);
  assertEquals(
    resolved(["web", "sh", "db"], lookup, ["@swamp/aws/ec2"]),
    ["@swamp/aws/rds", "command/shell"],
  );
});

Deno.test("typesThroughDefinitions: an entry whose type normalizes to nothing is ignored", () => {
  const lookup = DefinitionTypeLookup.of([
    { id: WEB_ID, name: "web", type: "::" },
  ]);
  assertEquals(resolved(["web"], lookup), []);
});
