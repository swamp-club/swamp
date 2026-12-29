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
import { createWorkspaceCommand } from "./workspace.ts";
import { workspacePromoteCommand } from "./workspace_promote.ts";

await initializeLogging({});

Deno.test("workspace promote: is shown only with SWAMP_EXPERIMENTAL_PROMOTION=1, and takes no token", () => {
  const shown = (value: string | undefined) =>
    createWorkspaceCommand((name) =>
      name === "SWAMP_EXPERIMENTAL_PROMOTION" ? value : undefined
    ).getCommands(true).map((command: { getName(): string }) =>
      command.getName()
    ).includes("promote");
  assertEquals(shown(undefined), false);
  assertEquals(shown("true"), false);
  assertEquals(shown("1"), true);
  assertEquals(
    workspacePromoteCommand.getOptions(true).map(({ name }) => name)
      .filter((name) => name !== "help" && name !== "version").sort(),
    [
      "ca-cert",
      "drop-pause",
      "dry-run",
      "existing",
      "name",
      "send",
      "server",
      "yes",
    ],
  );
});

Deno.test("workspace promote: says what a dry run can write", () => {
  const description = workspacePromoteCommand.getDescription();
  assertEquals(/save a token/.test(description), true);
  assertEquals(/caches/.test(description), true);
});

async function refused(...args: string[]): Promise<string | undefined> {
  const error = await assertRejects(
    () =>
      workspacePromoteCommand.noExit().throwErrors().parse([
        "edge",
        "--server",
        "not an address",
        ...args,
      ]),
    UserError,
  );
  return error.code;
}

Deno.test("workspace promote: --dry-run goes with neither --yes nor --drop-pause", async () => {
  assertEquals(await refused("--dry-run", "--yes"), "invalid_options");
  assertEquals(
    await refused("--dry-run", "--drop-pause", "nightly"),
    "invalid_options",
  );
});
