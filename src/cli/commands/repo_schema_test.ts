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
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({});

Deno.test("repoSchemaCommand: registers get under schema", async () => {
  const { repoSchemaCommand } = await import("./repo_schema.ts");
  assertEquals(repoSchemaCommand.getName(), "schema");
  assertEquals(
    repoSchemaCommand.getCommands().map((c) => c.getName()),
    ["get"],
  );
});

Deno.test("repoCommand: lists schema beside init, upgrade and prune", async () => {
  const { repoCommand } = await import("./repo_init.ts");
  assertEquals(
    repoCommand.getCommands().map((c) => c.getName()).includes("schema"),
    true,
  );
});
