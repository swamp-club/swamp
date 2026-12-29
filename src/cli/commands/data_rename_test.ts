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

Deno.test("dataRenameCommand module loads", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  assertEquals(dataRenameCommand.getName(), "rename");
});

Deno.test("dataRenameCommand has correct description", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const description = dataRenameCommand.getDescription();
  assertEquals(
    description.split("\n")[0],
    "Rename a data instance with backwards-compatible forwarding",
  );
  assertEquals(description.includes("lifecycle_reserved"), true);
});

Deno.test("dataRenameCommand is registered as subcommand of dataCommand", async () => {
  const { createDataCommand } = await import("./data.ts");
  const dataCommand = await createDataCommand();
  const commands = dataCommand.getCommands();
  const renameCmd = commands.find((c) => c.getName() === "rename");
  assertEquals(renameCmd !== undefined, true);
});

Deno.test("dataRenameCommand has --repo-dir option", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const options = dataRenameCommand.getOptions();
  const repoDirOpt = options.find((o) => o.name === "repo-dir");
  assertEquals(repoDirOpt !== undefined, true);
});

Deno.test("dataRenameCommand accepts three arguments", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const args = dataRenameCommand.getArguments();
  assertEquals(args.length, 3);
});

Deno.test("dataRenameCommand has --behavior option with its --model alias", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const options = dataRenameCommand.getOptions();
  const modelOpt = options.find((o) => o.name === "behavior");
  assertEquals(modelOpt?.flags, ["--behavior", "--model"]);
});

Deno.test("dataRenameCommand has --name option", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const options = dataRenameCommand.getOptions();
  const nameOpt = options.find((o) => o.name === "name");
  assertEquals(nameOpt !== undefined, true);
});

Deno.test("dataRenameCommand has --new-name option", async () => {
  const { dataRenameCommand } = await import("./data_rename.ts");
  const options = dataRenameCommand.getOptions();
  const newNameOpt = options.find((o) => o.name === "new-name");
  assertEquals(newNameOpt !== undefined, true);
});

Deno.test("dataRenameCommand has --behavior-type option", async () => {
  const mod = await import("./data_rename.ts");
  const command = Object.values(mod).find((v) =>
    typeof (v as { getOptions?: unknown }).getOptions === "function"
  ) as { getOptions: () => Array<{ name: string; flags: string[] }> };
  const option = command.getOptions().find((o) => o.name === "behavior-type");
  assertEquals(option?.flags, ["--behavior-type"]);
});
