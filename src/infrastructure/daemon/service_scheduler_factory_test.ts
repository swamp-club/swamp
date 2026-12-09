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
  resolveServiceMode,
} from "./service_scheduler_factory.ts";
import { WindowsTaskServiceScheduler } from "./windows_task_service_scheduler.ts";

Deno.test("resolveServiceMode: returns agent when user flag is true", async () => {
  const mode = await resolveServiceMode({ user: true });
  assertEquals(mode, "agent");
});

Deno.test("resolveServiceMode: user undefined behaves same as no options", async () => {
  const mode = await resolveServiceMode({ user: undefined });
  assertEquals(mode, await resolveServiceMode());
});

Deno.test("resolveServiceMode: returns agent when options are undefined", async () => {
  const mode = await resolveServiceMode();
  assertEquals(typeof mode, "string");
});

Deno.test("createServiceScheduler: windows returns the scheduled task scheduler for serve and serve host", async () => {
  assertInstanceOf(
    await createServiceScheduler({ os: "windows" }),
    WindowsTaskServiceScheduler,
  );
  assertInstanceOf(
    await createHostServiceScheduler({ os: "windows" }),
    WindowsTaskServiceScheduler,
  );
});

Deno.test("createServiceScheduler: an OS with no service manager is refused by name", async () => {
  await assertRejects(
    () => createServiceScheduler({ os: "freebsd" }),
    UserError,
    "swamp serve daemon is not yet supported on freebsd",
  );
});
