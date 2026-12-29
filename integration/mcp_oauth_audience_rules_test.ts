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
import {
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

const AUDIENCE = /\baudience\b/g;

// an MCP sign-in's token passes only where an audience is passed, so a new
// transport that passed one would accept those tokens
Deno.test("mcp oauth audience rules: only the /mcp route passes an audience to token authentication", async () => {
  const files: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(filePath);
    if (AUDIENCE.test(source)) files.push(repoRelative(filePath));
    AUDIENCE.lastIndex = 0;
  }
  assertEquals(files.sort(), [
    "src/cli/commands/serve.ts",
    "src/serve/delegated_token_auth.ts",
    "src/serve/mcp/mcp_route.ts",
    "src/serve/token_auth.ts",
  ]);

  const serve = await Deno.readTextFile(
    fromFileUrl(new URL("../src/cli/commands/serve.ts", import.meta.url)),
  );
  const start = serve.indexOf("createMcpRoute({");
  const end = serve.indexOf("\n    });", start);
  assert(start >= 0 && end > start, "serve.ts builds the /mcp route");
  for (const match of serve.matchAll(AUDIENCE)) {
    assert(
      match.index! > start && match.index! < end,
      "serve.ts passes an audience only inside the /mcp route",
    );
  }
});
