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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import { bootstrapJob, stopLoadedJob } from "./launchd_job.ts";

const TARGET = "gui/501/club.swamp.serve";
const LOADED = { stdout: "state = running", code: 0 };
const NOT_FOUND = { stdout: "", stderr: "Could not find service", code: 113 };

function leavesAfter(prints: number, bootoutCode = 0) {
  let asked = 0;
  return (_command: string, args: string[]) => {
    if (args[0] === "print") return asked++ < prints ? LOADED : NOT_FOUND;
    return { stdout: "", stderr: "busy", code: bootoutCode };
  };
}

Deno.test("stopLoadedJob: leaves a job that is not loaded alone", async () => {
  const { calls } = await withMockedCommand(
    leavesAfter(0),
    () => stopLoadedJob(TARGET, { pollIntervalMs: 0 }),
  );
  assertEquals(calls.map((c) => c.args), [["print", TARGET]]);
});

Deno.test("stopLoadedJob: boots the job out and polls until it has gone", async () => {
  const { calls } = await withMockedCommand(
    leavesAfter(3),
    () => stopLoadedJob(TARGET, { pollIntervalMs: 0 }),
  );
  assertEquals(calls.map((c) => c.args[0]), [
    "print",
    "bootout",
    "print",
    "print",
    "print",
  ]);
  assertEquals(calls[1].args, ["bootout", TARGET]);
});

Deno.test("stopLoadedJob: a failed bootout does not matter once the job has gone", async () => {
  await withMockedCommand(
    leavesAfter(2, 37),
    () => stopLoadedJob(TARGET, { pollIntervalMs: 0 }),
  );
});

Deno.test("stopLoadedJob: refuses at once when bootout is not permitted", async () => {
  const { calls } = await withMockedCommand(
    leavesAfter(Infinity, 1),
    async () => {
      const error = await assertRejects(
        () => stopLoadedJob(TARGET, { pollIntervalMs: 0 }),
        UserError,
        "Not permitted to stop the running daemon",
      );
      assertEquals(error.message.includes("sudo"), false);
    },
  );
  assertEquals(calls.map((c) => c.args[0]), ["print", "bootout"]);
});

Deno.test("stopLoadedJob: points a refused system job at sudo", async () => {
  await withMockedCommand(
    leavesAfter(Infinity, 1),
    () =>
      assertRejects(
        () => stopLoadedJob("system/club.swamp.serve", { pollIntervalMs: 0 }),
        UserError,
        "with sudo",
      ),
  );
});

Deno.test("stopLoadedJob: gives up on a job that never leaves, with bootout's reason", async () => {
  await withMockedCommand(leavesAfter(Infinity, 5), async () => {
    const error = await assertRejects(
      () => stopLoadedJob(TARGET, { pollIntervalMs: 0 }),
      UserError,
      "did not stop within 70 s",
    );
    assertStringIncludes(error.message, "launchctl bootout: busy");
  });
});

Deno.test("bootstrapJob: refuses with launchctl's reason", async () => {
  await withMockedCommand(
    () => ({ stdout: "", stderr: "Bootstrap failed: 5\n", code: 5 }),
    () =>
      assertRejects(
        () => bootstrapJob("gui/501", "/tmp/job.plist"),
        UserError,
        "exit code 5: Bootstrap failed: 5",
      ),
  );
});
