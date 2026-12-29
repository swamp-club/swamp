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
import type { z } from "zod";
import { serverRequestSchemas } from "../src/serve/connection.ts";
import { FOLLOWER_READ_REQUESTS } from "../src/serve/follower_requests.ts";
import {
  CATALOG_TOOLS,
  REQUEST_CATALOG,
} from "../src/serve/agent/request_catalog.ts";
import {
  toolArguments,
  toolInputSchema,
} from "../src/serve/agent/tool_schema.ts";
import { REPO_SEARCH } from "../src/serve/agent/tool_session.ts";

const typeOf = (schema: z.ZodType) =>
  ((schema as z.ZodObject).shape.type as z.ZodLiteral<string>).value;

Deno.test("agent catalog rules: every request type serve validates is exposed or withheld", () => {
  const served = new Set([
    ...serverRequestSchemas({ federationHub: true }).map(typeOf),
    ...serverRequestSchemas({ federationMember: true }).map(typeOf),
  ]);
  const listed = new Set(Object.keys(REQUEST_CATALOG));
  assertEquals([...served].filter((type) => !listed.has(type)), []);
  assertEquals([...listed].filter((type) => !served.has(type)), []);
  assert(served.size > 100, "the schema walk found too few request types");
});

// Adding one is a decision about what a model provider may be sent. Check that
// its handler only reads, with every argument an agent is offered
const EXPOSED = [
  "access.can-i",
  "data.get",
  "data.list",
  "data.query",
  "data.search",
  "data.versions",
  "execution.search",
  "model.get",
  "model.lifecycle.history",
  "model.method.describe",
  "model.method.history.logs",
  "model.output.data",
  "model.output.get",
  "model.output.search",
  "model.search",
  "model.type.describe",
  "model.type.search",
  "report.describe",
  "report.get",
  "report.search",
  "report.type.search",
  "workflow.approvals",
  "workflow.get",
  "workflow.history.get",
  "workflow.history.logs",
  "workflow.run.search",
  "workflow.search",
  "workflow.waits",
];

Deno.test("agent catalog rules: the exposed requests are a reviewed list, and a follower answers each", () => {
  assertEquals(CATALOG_TOOLS.map((tool) => tool.request).sort(), EXPOSED);
  for (const { request } of CATALOG_TOOLS) {
    assert(
      FOLLOWER_READ_REQUESTS.has(request),
      `${request} is not a read a follower answers`,
    );
  }
});

Deno.test("agent catalog rules: every tool has a name a provider accepts and every argument is explained", () => {
  const names = CATALOG_TOOLS.map((tool) => tool.tool);
  assertEquals(new Set(names).size, names.length);
  for (const tool of CATALOG_TOOLS) {
    assert(/^[a-z][a-z0-9_]{0,63}$/.test(tool.tool), tool.tool);
    const args = toolArguments(tool);
    // read from what the model is sent, where a conversion can lose either
    const sent = toolInputSchema(args).properties as Record<
      string,
      { description?: string; type?: string; anyOf?: unknown; enum?: unknown }
    >;
    const unexplained = Object.entries(sent)
      .filter(([, arg]) =>
        !arg.description || !(arg.type ?? arg.anyOf ?? arg.enum)
      )
      .map(([name]) => name);
    assertEquals(
      unexplained,
      [],
      `${tool.tool} offers arguments with no explanation. Describe each, or leave it out`,
    );
    const offered = new Set(Object.keys(args.shape));
    for (const name of Object.keys(tool.args ?? {})) {
      assert(offered.has(name), `${tool.tool} explains ${name}, which is gone`);
    }
  }
});

Deno.test("agent catalog rules: a description names only tools that exist", () => {
  const names = new Set([REPO_SEARCH, ...CATALOG_TOOLS.map((t) => t.tool)]);
  const named = CATALOG_TOOLS.flatMap((tool) =>
    [tool.description, ...Object.values(tool.args ?? {})].flatMap((text) =>
      text?.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []
    )
  );
  assert(named.includes("behavior_run_search"));
  assertEquals(named.filter((name) => !names.has(name)), []);
});

Deno.test("agent catalog rules: no offered argument runs code or reveals a stored definition", () => {
  const offered = CATALOG_TOOLS.flatMap((tool) =>
    Object.keys(toolArguments(tool).shape).map((name) => `${tool.tool}.${name}`)
  );
  for (
    const refused of [
      "behavior_search.adopt",
      "behavior_get.withDefinition",
      "workflow_get.withDefinition",
    ]
  ) assert(!offered.includes(refused), refused);
});
