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

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("dataVersionsCommand module loads", async () => {
  const { dataVersionsCommand } = await import("./data_versions.ts");
  assertEquals(dataVersionsCommand.getName(), "versions");
});

Deno.test("dataVersionsCommand has correct description", async () => {
  const { dataVersionsCommand } = await import("./data_versions.ts");
  assertEquals(
    dataVersionsCommand.getDescription(),
    "List all versions of specific data",
  );
});

Deno.test("dataVersionsCommand is registered as subcommand of dataCommand", async () => {
  const { createDataCommand } = await import("./data.ts");
  const dataCommand = await createDataCommand();
  const commands = dataCommand.getCommands();
  const versionsCmd = commands.find((c) => c.getName() === "versions");
  assertEquals(versionsCmd !== undefined, true);
});

Deno.test("dataVersionsCommand has --behavior option with its --model alias", async () => {
  const { dataVersionsCommand } = await import("./data_versions.ts");
  const options = dataVersionsCommand.getOptions();
  const modelOpt = options.find((o) => o.name === "behavior");
  assertEquals(modelOpt?.flags, ["--behavior", "--model"]);
});

Deno.test("dataVersionsCommand has --name option", async () => {
  const { dataVersionsCommand } = await import("./data_versions.ts");
  const options = dataVersionsCommand.getOptions();
  const nameOpt = options.find((o) => o.name === "name");
  assertEquals(nameOpt !== undefined, true);
});

Deno.test("dataVersionsCommand has --behavior-type option", async () => {
  const mod = await import("./data_versions.ts");
  const command = Object.values(mod).find((v) =>
    typeof (v as { getOptions?: unknown }).getOptions === "function"
  ) as { getOptions: () => Array<{ name: string; flags: string[] }> };
  const option = command.getOptions().find((o) => o.name === "behavior-type");
  assertEquals(option?.flags, ["--behavior-type"]);
});
