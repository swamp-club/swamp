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

Deno.test("dataDeleteCommand module loads", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  assertEquals(dataDeleteCommand.getName(), "delete");
});

Deno.test("dataDeleteCommand has correct description", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const description = dataDeleteCommand.getDescription();
  assertEquals(
    description.split("\n")[0],
    "Delete data artifacts: one by name, many by prefix, or all for a behavior",
  );
  assertEquals(description.includes("lifecycle_reserved"), true);
});

Deno.test("dataDeleteCommand is registered as subcommand of dataCommand", async () => {
  const { createDataCommand } = await import("./data.ts");
  const dataCommand = await createDataCommand();
  const commands = dataCommand.getCommands();
  const deleteCmd = commands.find((c) => c.getName() === "delete");
  assertEquals(deleteCmd !== undefined, true);
});

Deno.test("dataDeleteCommand has --repo-dir option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const repoDirOpt = options.find((o) => o.name === "repo-dir");
  assertEquals(repoDirOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --version option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const versionOpt = options.find((o) => o.name === "version");
  assertEquals(versionOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --force option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const forceOpt = options.find((o) => o.name === "force");
  assertEquals(forceOpt !== undefined, true);
});

Deno.test("dataDeleteCommand accepts two arguments", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const args = dataDeleteCommand.getArguments();
  assertEquals(args.length, 2);
});

Deno.test("dataDeleteCommand has --behavior option with its --model alias", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const modelOpt = options.find((o) => o.name === "behavior");
  assertEquals(modelOpt?.flags, ["--behavior", "--model"]);
});

Deno.test("dataDeleteCommand has --name option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const nameOpt = options.find((o) => o.name === "name");
  assertEquals(nameOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --prefix option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const prefixOpt = options.find((o) => o.name === "prefix");
  assertEquals(prefixOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --all option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const allOpt = options.find((o) => o.name === "all");
  assertEquals(allOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --dry-run option", async () => {
  const { dataDeleteCommand } = await import("./data_delete.ts");
  const options = dataDeleteCommand.getOptions();
  const dryRunOpt = options.find((o) => o.name === "dry-run");
  assertEquals(dryRunOpt !== undefined, true);
});

Deno.test("dataDeleteCommand has --behavior-type option", async () => {
  const mod = await import("./data_delete.ts");
  const command = Object.values(mod).find((v) =>
    typeof (v as { getOptions?: unknown }).getOptions === "function"
  ) as { getOptions: () => Array<{ name: string; flags: string[] }> };
  const option = command.getOptions().find((o) => o.name === "behavior-type");
  assertEquals(option?.flags, ["--behavior-type"]);
});
