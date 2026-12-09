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
import type { CommandResult } from "./schtasks.ts";
import { RUN_KEY, RunKey, runTaskAtSignIn } from "./windows_run_key.ts";

Deno.test("RunKey: writes, finds and deletes a value in the current user's Run key", async () => {
  const values = new Map<string, string>();
  const calls: string[][] = [];
  const key = new RunKey((command, args) => {
    calls.push([command, ...args]);
    const name = args[args.indexOf("/v") + 1];
    const ok: CommandResult = { success: true, stdout: "", stderr: "" };
    if (args[0] === "add") values.set(name, args[args.indexOf("/d") + 1]);
    if (args[0] === "delete") values.delete(name);
    if (args[0] === "query" && !values.has(name)) {
      return Promise.resolve({ ...ok, success: false });
    }
    return Promise.resolve(ok);
  });
  await key.set("swamp-serve", "conhost.exe --headless x");
  assertEquals(await key.exists("swamp-serve"), true);
  await key.delete("swamp-serve");
  assertEquals(await key.exists("swamp-serve"), false);
  await key.delete("swamp-serve");
  assertEquals(calls[0], [
    "reg",
    "add",
    RUN_KEY,
    "/v",
    "swamp-serve",
    "/t",
    "REG_SZ",
    "/d",
    "conhost.exe --headless x",
    "/f",
  ]);
  assertEquals(calls.filter((call) => call[1] === "delete").length, 1);
});

Deno.test("RunKey: a refused write says which entry could not be added", async () => {
  const key = new RunKey(() =>
    Promise.resolve({ success: false, stdout: "", stderr: "ERROR: denied" })
  );
  await assertRejects(
    () => key.set("swamp-serve", "x"),
    UserError,
    "swamp-serve",
  );
});

Deno.test("runTaskAtSignIn: starts the task through a hidden console", () => {
  assertEquals(
    runTaskAtSignIn("swamp-serve-S-1-5-21-1"),
    "conhost.exe --headless schtasks.exe /Run /TN swamp-serve-S-1-5-21-1",
  );
});
