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
import {
  type CommandResult,
  type CommandRunner,
  currentUserSid,
  Schtasks,
} from "./schtasks.ts";

function recorder(
  answer: (args: readonly string[]) => CommandResult,
): {
  run: CommandRunner;
  calls: { command: string; args: readonly string[] }[];
} {
  const calls: { command: string; args: readonly string[] }[] = [];
  return {
    calls,
    run: (command, args) => {
      calls.push({ command, args });
      return Promise.resolve(answer(args));
    },
  };
}

const ok: CommandResult = { success: true, stdout: "", stderr: "" };

Deno.test("Schtasks: passes each verb the arguments schtasks expects", async () => {
  const { run, calls } = recorder(() => ok);
  const schtasks = new Schtasks(run);
  await schtasks.create("swamp-serve-S-1", "C:\\d\\task.xml");
  await schtasks.start("swamp-serve-S-1");
  await schtasks.end("swamp-serve-S-1");
  await schtasks.delete("swamp-serve-S-1");
  assertEquals(await schtasks.exists("swamp-serve-S-1"), true);
  assertEquals(calls.map((call) => [call.command, ...call.args]), [
    [
      "schtasks",
      "/Create",
      "/TN",
      "swamp-serve-S-1",
      "/XML",
      "C:\\d\\task.xml",
      "/F",
    ],
    ["schtasks", "/Run", "/TN", "swamp-serve-S-1"],
    ["schtasks", "/End", "/TN", "swamp-serve-S-1"],
    ["schtasks", "/Delete", "/TN", "swamp-serve-S-1", "/F"],
    ["schtasks", "/Query", "/TN", "swamp-serve-S-1"],
  ]);
});

Deno.test("Schtasks: a failed create names the task and carries schtasks' own reason", async () => {
  const { run } = recorder(() => ({
    success: false,
    stdout: "",
    stderr: "ERROR: Access is denied.",
  }));
  await assertRejects(
    () => new Schtasks(run).create("swamp-serve-S-1", "task.xml"),
    UserError,
    "Failed to register the scheduled task swamp-serve-S-1: ERROR: Access is denied.",
  );
});

Deno.test("Schtasks: exists decides on the exit code alone, not the localized text", async () => {
  const { run } = recorder(() => ({
    success: false,
    stdout: "",
    stderr: "FEHLER: Das System kann die angegebene Datei nicht finden.",
  }));
  assertEquals(await new Schtasks(run).exists("swamp-serve-S-1"), false);
});

Deno.test("currentUserSid: reads the SID from whoami's CSV", async () => {
  const { run } = recorder(() => ({
    success: true,
    stdout:
      '"desktop-1\\r&d user","S-1-5-21-2810194347-3553369359-1129176208-1000"',
    stderr: "",
  }));
  assertEquals(
    await currentUserSid(run),
    "S-1-5-21-2810194347-3553369359-1129176208-1000",
  );
});

Deno.test("currentUserSid: refuses when whoami gives no SID", async () => {
  const { run } = recorder(() => ({
    success: false,
    stdout: "",
    stderr: "boom",
  }));
  await assertRejects(() => currentUserSid(run), UserError, "boom");
});
