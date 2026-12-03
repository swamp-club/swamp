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

Deno.test("modelSearchCommand module loads", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  assertEquals(modelSearchCommand.getName(), "search");
});

Deno.test("modelSearchCommand has correct description", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  assertEquals(
    modelSearchCommand.getDescription(),
    "Search for model definitions",
  );
});

Deno.test("modelSearchCommand is registered as subcommand of the model group", async () => {
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  const commands = modelCommand.getCommands();
  const searchCmd = commands.find((c) => c.getName() === "search");
  assertEquals(searchCmd !== undefined, true);
});

Deno.test("modelSearchCommand has --all option", async () => {
  const { modelSearchCommand } = await import("./model_search.ts");
  const options = modelSearchCommand.getOptions();
  const allOption = options.find((o) => o.name === "all");
  assertEquals(allOption !== undefined, true);
});

Deno.test("model list alias has --all option", async () => {
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  const listCmd = modelCommand.getCommand("list", true);
  assertEquals(listCmd !== undefined, true);
  const options = listCmd!.getOptions();
  const allOption = options.find((o) => o.name === "all");
  assertEquals(allOption !== undefined, true);
});
