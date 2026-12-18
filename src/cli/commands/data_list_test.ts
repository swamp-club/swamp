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

Deno.test("dataListCommand module loads", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  assertEquals(dataListCommand.getName(), "list");
});

Deno.test("dataListCommand has correct description", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  assertEquals(
    dataListCommand.getDescription(),
    "List all data for a behavior or workflow, grouped by type",
  );
});

Deno.test("dataListCommand is registered as subcommand of dataCommand", async () => {
  const { createDataCommand } = await import("./data.ts");
  const dataCommand = await createDataCommand();
  const commands = dataCommand.getCommands();
  const listCmd = commands.find((c) => c.getName() === "list");
  assertEquals(listCmd !== undefined, true);
});

Deno.test("dataListCommand has --workflow option", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  const options = dataListCommand.getOptions();
  const workflowOpt = options.find((o) => o.name === "workflow");
  assertEquals(workflowOpt !== undefined, true);
});

Deno.test("dataListCommand has --run option", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  const options = dataListCommand.getOptions();
  const runOpt = options.find((o) => o.name === "run");
  assertEquals(runOpt !== undefined, true);
});

Deno.test("dataListCommand accepts optional model argument", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  const args = dataListCommand.getArguments();
  assertEquals(args.length > 0, true);
});

Deno.test("dataListCommand has --behavior option with its --model alias", async () => {
  const { dataListCommand } = await import("./data_list.ts");
  const options = dataListCommand.getOptions();
  const modelOpt = options.find((o) => o.name === "behavior");
  assertEquals(modelOpt?.flags, ["--behavior", "--model"]);
});

Deno.test("dataListCommand has --behavior-type option", async () => {
  const mod = await import("./data_list.ts");
  const command = Object.values(mod).find((v) =>
    typeof (v as { getOptions?: unknown }).getOptions === "function"
  ) as { getOptions: () => Array<{ name: string; flags: string[] }> };
  const option = command.getOptions().find((o) => o.name === "behavior-type");
  assertEquals(option?.flags, ["--behavior-type"]);
});
