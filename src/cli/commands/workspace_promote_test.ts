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

import { assertEquals, assertRejects } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { workspaceCommand } from "./workspace.ts";
import { workspacePromoteCommand } from "./workspace_promote.ts";

await initializeLogging({});

Deno.test("workspace promote: is hidden, and takes no token", () => {
  const names = (hidden: boolean) =>
    workspaceCommand.getCommands(hidden).map((command) => command.getName());
  assertEquals(names(false).includes("promote"), false);
  assertEquals(names(true).includes("promote"), true);
  assertEquals(
    workspacePromoteCommand.getOptions(true).map(({ name }) => name)
      .filter((name) => name !== "help" && name !== "version").sort(),
    ["ca-cert", "dry-run", "existing", "name", "server"],
  );
});

Deno.test("workspace promote: says what a dry run can write", () => {
  const description = workspacePromoteCommand.getDescription();
  assertEquals(/save a token/.test(description), true);
  assertEquals(/caches/.test(description), true);
  assertEquals(/local copy/.test(description), true);
});

Deno.test("workspace promote: without --dry-run it refuses before anything else", async () => {
  const error = await assertRejects(
    () =>
      workspacePromoteCommand.noExit().throwErrors().parse([
        "edge",
        "--server",
        "not an address",
      ]),
    UserError,
    "not built",
  );
  assertEquals(error.code, "not_built");
});
