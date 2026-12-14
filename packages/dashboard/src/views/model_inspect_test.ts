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
  argumentDetails,
  argumentRows,
  methodDetails,
  valueText,
} from "./model_inspect.ts";
import { inspectParam, parseInspect } from "../components/inspect_target.ts";
import type { ModelInfo } from "../components/model_diagram_spec.ts";
import type { ModelOutput } from "./model_executions.ts";

const model: ModelInfo = {
  name: "planner",
  type: "@acme/proof",
  globalArgumentsSchema: {
    type: "object",
    properties: {
      region: { type: "string", description: "Where it runs" },
      token: { type: "string", default: "s3cr3t", sensitive: true },
    },
    required: ["region"],
  },
  globalArguments: { region: "eu-west-1", token: "***" },
  methods: [
    {
      name: "plan",
      description: "Plan the recheck",
      kind: "action",
      arguments: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            default: 5,
            description: "Cases needing an AI reviewer, not every case",
          },
          budget: { type: "number", description: "0 means uncapped" },
          region: { type: "string" },
        },
        required: ["budget"],
      },
    },
    { name: "apply", arguments: { type: "object", properties: {} } },
  ],
  configuredMethods: { plan: { arguments: { budget: 0 } } },
};

function output(id: string, methodName: string): ModelOutput {
  return {
    id,
    methodName,
    status: "succeeded",
    startedAt: "2026-12-14T10:00:00.000Z",
  };
}

Deno.test("parseInspect: reads method and argument targets and nothing else", () => {
  assertEquals(parseInspect("method:plan"), { kind: "method", name: "plan" });
  assertEquals(parseInspect("arg:region"), {
    kind: "argument",
    name: "region",
  });
  assertEquals(parseInspect("method:"), null);
  assertEquals(parseInspect("data:x"), null);
  assertEquals(parseInspect(null), null);
});

Deno.test("inspectParam: round-trips through parseInspect", () => {
  for (const raw of ["method:plan", "arg:a:b"]) {
    assertEquals(inspectParam(parseInspect(raw)), raw);
  }
  assertEquals(inspectParam(null), null);
});

Deno.test("argumentRows: type, required, default, description and the definition's value", () => {
  const rows = methodDetails(model, "plan", [])!.arguments;
  assertEquals(rows.map((r) => r.name), ["limit", "budget", "region"]);
  assertEquals(rows[0], {
    name: "limit",
    type: "number",
    required: false,
    description: "Cases needing an AI reviewer, not every case",
    defaultText: "5",
    defaultHidden: false,
    sensitive: false,
  });
  assertEquals(rows[1].required, true);
  assertEquals(rows[1].setInDefinition, "0");
  assertEquals(rows[1].defaultText, undefined);
});

Deno.test("argumentRows: a sensitive field's default is shown as set, never printed", () => {
  const token = argumentRows(model.globalArgumentsSchema, {})
    .find((r) => r.name === "token")!;
  assertEquals(token.defaultHidden, true);
  assertEquals(token.defaultText, undefined);
  assertEquals(JSON.stringify(token).includes("s3cr3t"), false);
});

Deno.test("argumentRows: no schema gives no rows", () => {
  assertEquals(argumentRows(undefined), []);
  assertEquals(argumentRows({ type: "object" }), []);
});

Deno.test("methodDetails: lists only this method's runs", () => {
  const details = methodDetails(model, "plan", [
    output("1", "plan"),
    output("2", "apply"),
    output("3", "plan"),
  ])!;
  assertEquals(details.recentRuns.map((o) => o.id), ["1", "3"]);
  assertEquals(details.kind, "action");
  assertEquals(details.description, "Plan the recheck");
});

Deno.test("methodDetails: an unknown method gives nothing", () => {
  assertEquals(methodDetails(model, "gone", []), null);
});

Deno.test("argumentDetails: a global argument names the methods that also declare it", () => {
  const region = argumentDetails(model, "region")!;
  assertEquals(region.required, true);
  assertEquals(region.description, "Where it runs");
  assertEquals(region.setInDefinition, "eu-west-1");
  assertEquals(region.alsoDeclaredBy, ["plan"]);
});

Deno.test("argumentDetails: without the type's schema an argument shows only that it is set", () => {
  const details = argumentDetails(
    { globalArguments: { extra: { a: 1 } } },
    "extra",
  )!;
  assertEquals(details.type, "any");
  assertEquals(details.setInDefinition, "set (object)");
  assertEquals(argumentDetails({}, "missing"), null);
});

Deno.test("valueText: strings stay as they are, other values read as JSON", () => {
  assertEquals(valueText("eu"), "eu");
  assertEquals(valueText(5), "5");
  assertEquals(valueText(false), "false");
  assertEquals(valueText(null), "null");
});

Deno.test("argumentRows: a default holding a nested sensitive field is shown as set", () => {
  const [row] = argumentRows({
    type: "object",
    properties: {
      auth: {
        type: "object",
        default: { user: "u", token: "s3cr3t" },
        properties: { token: { type: "string", sensitive: true } },
      },
    },
  });
  assertEquals(row.defaultHidden, true);
  assertEquals(row.defaultText, undefined);
});
