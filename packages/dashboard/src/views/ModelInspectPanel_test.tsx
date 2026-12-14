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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelInspectPanel } from "./ModelInspectPanel.tsx";
import type { ModelInfo } from "../components/model_diagram_spec.ts";

const model: ModelInfo = {
  name: "planner",
  type: "@acme/proof",
  globalArgumentsSchema: {
    type: "object",
    properties: {
      region: { type: "string", description: "Where it runs" },
      token: { type: "string", default: "s3cr3t", sensitive: true },
    },
  },
  globalArguments: { region: "eu-west-1" },
  methods: [{
    name: "plan",
    arguments: { type: "object", properties: { region: { type: "string" } } },
  }],
};

function render(name: string): string {
  return renderToStaticMarkup(
    <ModelInspectPanel
      model={model}
      target={{ kind: "argument", name }}
      outputs={[]}
      rangeText="Last 7 days"
      onClose={() => {}}
      onInspect={() => {}}
    />,
  );
}

Deno.test("ModelInspectPanel: an argument shows its type, description and definition value", () => {
  const html = render("region");
  assertStringIncludes(html, '<span class="mi-kind">Argument</span>');
  assertStringIncludes(html, "Where it runs");
  assertStringIncludes(html, "<code>eu-west-1</code>");
  assertStringIncludes(html, "every method of this behavior runs with it");
  assertStringIncludes(html, ">plan()</button>");
  assertStringIncludes(html, 'aria-label="Close details"');
});

Deno.test("ModelInspectPanel: a sensitive default is shown as set", () => {
  const html = render("token");
  assertStringIncludes(html, "set (sensitive)");
  assert(!html.includes("s3cr3t"));
});

Deno.test("ModelInspectPanel: a stale link to a missing argument says so", () => {
  assertStringIncludes(render("gone"), "has no argument of that name");
});
