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

import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import {
  createHostServiceScheduler,
  createServiceScheduler,
  otherKindAfterDisable,
  resolveServiceMode,
  windowsModeForOwner,
} from "./service_scheduler_factory.ts";
import { WindowsTaskServiceScheduler } from "./windows_task_service_scheduler.ts";
import {
  WindowsExclusiveScheduler,
  WindowsServiceScheduler,
} from "./windows_service_scheduler.ts";

Deno.test("resolveServiceMode: returns agent when user flag is true", async () => {
  const mode = await resolveServiceMode({ user: true });
  assertEquals(mode, "agent");
});

// the Windows branch reads the real binary's owner and spawns whoami, so these stay on the POSIX branch
Deno.test("resolveServiceMode: user undefined behaves same as no user flag", async () => {
  const mode = await resolveServiceMode({ user: undefined, os: "linux" });
  assertEquals(mode, await resolveServiceMode({ os: "linux" }));
});

Deno.test("resolveServiceMode: resolves a mode with no user flag", async () => {
  const mode = await resolveServiceMode({ os: "linux" });
  assertEquals(typeof mode, "string");
});

Deno.test("createServiceScheduler: windows installs the sign-in task per user and the service system-wide, for serve and serve host", async () => {
  for (const create of [createServiceScheduler, createHostServiceScheduler]) {
    const user = await create({ os: "windows", mode: "agent" });
    assertInstanceOf(user, WindowsExclusiveScheduler);
    assertInstanceOf(user.primary, WindowsTaskServiceScheduler);
    const system = await create({ os: "windows", mode: "daemon" });
    assertInstanceOf(system, WindowsExclusiveScheduler);
    assertInstanceOf(system.primary, WindowsServiceScheduler);
  }
});

Deno.test("windowsModeForOwner: an administrator-owned binary is system-wide, the user's own is per-user", () => {
  const user = "S-1-5-21-1-2-3-1001";
  assertEquals(windowsModeForOwner("S-1-5-32-544", user), "daemon");
  assertEquals(windowsModeForOwner("S-1-5-18", user), "daemon");
  assertEquals(
    windowsModeForOwner(
      "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
      user,
    ),
    "daemon",
  );
  assertEquals(windowsModeForOwner(user, user), "agent");
  assertEquals(windowsModeForOwner("S-1-5-21-1-2-3-1002", user), "foreign");
});

Deno.test("otherKindAfterDisable: names the other kind on Windows only", async () => {
  const scheduler = {
    status: () => Promise.resolve({ alsoInstalledAs: "user" as const }),
  };
  assertEquals(
    await otherKindAfterDisable(scheduler, "swamp serve daemon", "windows"),
    { as: "user", command: "swamp serve daemon" },
  );
  assertEquals(
    await otherKindAfterDisable(scheduler, "swamp serve daemon", "linux"),
    undefined,
  );
  assertEquals(
    await otherKindAfterDisable(
      { status: () => Promise.reject(new Error("x")) },
      "swamp serve daemon",
      "windows",
    ),
    undefined,
  );
});

Deno.test("createServiceScheduler: an OS with no service manager is refused by name", async () => {
  await assertRejects(
    () => createServiceScheduler({ os: "freebsd" }),
    UserError,
    "swamp serve daemon is not yet supported on freebsd",
  );
});
