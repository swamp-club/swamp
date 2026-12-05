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
import { fromFileUrl } from "@std/path";
import { FOLLOWER_READ_REQUESTS } from "../src/serve/follower_requests.ts";
import {
  MCP_READ_REQUEST_TYPES,
  MCP_REQUEST_TYPES,
  MCP_TOOLS,
  MCP_WRITE_REQUEST_TYPES,
} from "../src/serve/mcp/tools.ts";

const SERVE_COMMAND = fromFileUrl(
  new URL("../src/cli/commands/serve.ts", import.meta.url),
);

Deno.test("serve mcp rules: serve.ts answers MCP_PATH only through the MCP route", async () => {
  const source = await Deno.readTextFile(SERVE_COMMAND);
  const compares = source.match(/===\s*MCP_PATH\b/g) ?? [];
  assertEquals(
    compares.length,
    1,
    "serve.ts should compare against MCP_PATH once",
  );
  assert(
    /pathname === MCP_PATH\)\s*\{\s*return await mcpRoute\.handle\(/.test(
      source,
    ),
    "serve.ts must hand /mcp straight to mcpRoute.handle",
  );
});

Deno.test("serve mcp rules: a read an MCP tool sends is one a follower answers, and a write one it forwards", () => {
  for (const type of MCP_READ_REQUEST_TYPES) {
    assert(
      FOLLOWER_READ_REQUESTS.has(type),
      `${type} is sent by an MCP read tool but a follower would refuse it`,
    );
  }
  for (const type of MCP_WRITE_REQUEST_TYPES) {
    assert(
      !FOLLOWER_READ_REQUESTS.has(type),
      `${type} is a write but a follower would run it itself`,
    );
  }
  assertEquals(
    new Set(MCP_REQUEST_TYPES).size,
    MCP_READ_REQUEST_TYPES.length + MCP_WRITE_REQUEST_TYPES.length,
  );
});

Deno.test("serve mcp rules: only a tool that sends a write is marked as writing", () => {
  const writers = MCP_TOOLS.filter((t) => !t.annotations.readOnlyHint)
    .map((t) => t.name).sort();
  assertEquals(writers, [
    "behavior_run",
    "workflow_approve",
    "workflow_cancel",
    "workflow_reject",
    "workflow_resume",
    "workflow_run",
    "workflow_signal",
  ]);
});
