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
import { join } from "@std/path";
import {
  collectImportEdges,
  extractImports,
  isUnder,
  productionSourceFiles,
  repoRelative,
  resolveImport,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const MCP_DIR = "src/serve/mcp";

Deno.test("mcp boundary rules: only src/serve/mcp imports the MCP SDK", async () => {
  const outside: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const rel = repoRelative(filePath);
    if (isUnder(rel, MCP_DIR)) continue;
    const source = await Deno.readTextFile(filePath);
    if (
      extractImports(source).some((spec) =>
        spec.startsWith("@modelcontextprotocol/") ||
        spec.startsWith("npm:@modelcontextprotocol/")
      )
    ) outside.push(rel);
  }
  assertEquals(outside, [], "move MCP SDK use behind src/serve/mcp");
});

Deno.test("mcp boundary rules: MCP tools reach serve through its request path, never a handler module", async () => {
  const edges = await collectImportEdges(
    join(SRC_DIR, "serve", "mcp"),
    (filePath, importPath) => {
      const rel = resolveImport(filePath, importPath);
      return rel !== undefined &&
        /^src\/serve\/handlers\/.+_handlers\.ts$/.test(rel);
    },
  );
  assertEquals(edges, []);
});

Deno.test("mcp boundary rules: the CLI uses the MCP module only through its routes and setting", async () => {
  const edges = await collectImportEdges(
    join(SRC_DIR, "cli"),
    (filePath, importPath) => {
      const rel = resolveImport(filePath, importPath);
      return rel !== undefined && isUnder(rel, MCP_DIR);
    },
  );
  assertEquals(edges, [
    "src/cli/commands/serve.ts -> src/serve/mcp/mcp_route.ts",
    "src/cli/commands/serve.ts -> src/serve/mcp/mcp_setting.ts",
    "src/cli/commands/serve.ts -> src/serve/mcp/oauth/oauth_route.ts",
    "src/cli/commands/serve_check_config.ts -> src/serve/mcp/mcp_setting.ts",
  ]);
});
