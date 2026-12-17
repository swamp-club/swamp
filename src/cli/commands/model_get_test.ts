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

Deno.test("modelGetCommand module loads", async () => {
  const { modelGetCommand } = await import("./model_get.ts");
  assertEquals(modelGetCommand.getName(), "get");
});

Deno.test("modelGetCommand has correct description", async () => {
  const { modelGetCommand } = await import("./model_get.ts");
  assertEquals(
    modelGetCommand.getDescription(),
    "Show details of a model definition",
  );
});

Deno.test("modelGetCommand is registered as subcommand of the model group", async () => {
  const modelCommand = await (await import("./model.ts")).createModelCommand();
  const commands = modelCommand.getCommands();
  const getCmd = commands.find((c) => c.getName() === "get");
  assertEquals(getCmd !== undefined, true);
});

Deno.test("modelGetCommand: offers --with-lifecycle-graph on both surfaces", async () => {
  const { createModelGetCommand, BEHAVIOR_GET_SYNTAX, MODEL_GET_SYNTAX } =
    await import("./model_get.ts");
  for (const syntax of [BEHAVIOR_GET_SYNTAX, MODEL_GET_SYNTAX]) {
    const command = createModelGetCommand(syntax);
    assertEquals(
      command.getOption("with-lifecycle-graph")?.flags,
      ["--with-lifecycle-graph"],
      syntax.invocation,
    );
  }
});
