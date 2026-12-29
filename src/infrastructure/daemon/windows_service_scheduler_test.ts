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
import { UserError } from "../../domain/errors.ts";
import type {
  ServiceRestartOutcome,
  ServiceStatus,
} from "../../domain/serve/service_scheduler.ts";
import {
  serviceDaemonStatus,
  WindowsExclusiveScheduler,
} from "./windows_service_scheduler.ts";

class FakeScheduler {
  enabled: string[] = [];
  constructor(
    public status_: ServiceStatus = { enabled: false, running: false },
  ) {}
  enable(config: string): Promise<void> {
    this.enabled.push(config);
    return Promise.resolve();
  }
  disable(): Promise<void> {
    return Promise.resolve();
  }
  status(): Promise<ServiceStatus> {
    return Promise.resolve(this.status_);
  }
  restart(): Promise<ServiceRestartOutcome> {
    return Promise.resolve("restarted");
  }
}

Deno.test("serviceDaemonStatus: a service gone from the SCM and disk reads as not enabled", () => {
  assertEquals(
    serviceDaemonStatus({
      installed: false,
      registered: false,
      running: false,
      logPath: "x",
    }),
    { enabled: false, running: false },
  );
});

Deno.test("serviceDaemonStatus: a registered service with no spec is a leftover", () => {
  assertEquals(
    serviceDaemonStatus({
      installed: false,
      registered: true,
      running: true,
      pid: 7,
      logPath: "x",
    }),
    { enabled: false, running: true, pid: 7, logPath: "x", leftover: true },
  );
});

Deno.test("WindowsExclusiveScheduler.enable: refuses while the other kind of the daemon is installed", async () => {
  const primary = new FakeScheduler();
  const other = new FakeScheduler({ enabled: true, running: true });
  const scheduler = new WindowsExclusiveScheduler(
    "swamp serve daemon",
    primary,
    {
      kind: "user",
      status: () => other.status(),
      disableCommand: "swamp serve daemon disable --user",
    },
  );
  const error = await assertRejects(() => scheduler.enable("cfg"), UserError);
  assertStringIncludes(error.message, "per-user sign-in task");
  assertStringIncludes(error.message, "swamp serve daemon disable --user");
  assertEquals(primary.enabled, []);
});

Deno.test("WindowsExclusiveScheduler.enable: a leftover of the other kind also blocks", async () => {
  const other = new FakeScheduler({
    enabled: false,
    running: false,
    leftover: true,
  });
  const scheduler = new WindowsExclusiveScheduler(
    "swamp serve daemon",
    new FakeScheduler(),
    {
      kind: "system",
      status: () => other.status(),
      disableCommand:
        "swamp serve daemon disable, run from an elevated shell with the swamp installed for all users",
    },
  );
  await assertRejects(
    () => scheduler.enable("cfg"),
    UserError,
    "system-wide Windows service",
  );
});

Deno.test("WindowsExclusiveScheduler.enable: goes ahead when the other kind is absent", async () => {
  const primary = new FakeScheduler();
  const scheduler = new WindowsExclusiveScheduler(
    "swamp serve daemon",
    primary,
    {
      kind: "user",
      status: () => new FakeScheduler().status(),
      disableCommand: "x",
    },
  );
  await scheduler.enable("cfg");
  assertEquals(primary.enabled, ["cfg"]);
});

Deno.test("WindowsExclusiveScheduler.status: names the other kind when it is installed, and tolerates it failing", async () => {
  const primary = new FakeScheduler({ enabled: true, running: true });
  const present = new WindowsExclusiveScheduler("d", primary, {
    kind: "system",
    status: () => Promise.resolve({ enabled: true, running: false }),
    disableCommand: "x",
  });
  assertEquals((await present.status()).alsoInstalledAs, "system");
  const failing = new WindowsExclusiveScheduler("d", primary, {
    kind: "system",
    status: () => Promise.reject(new Error("access denied")),
    disableCommand: "x",
  });
  assertEquals((await failing.status()).alsoInstalledAs, undefined);
});

Deno.test("WindowsExclusiveScheduler.assertCanEnable: names elevation before anything else", async () => {
  const other = new FakeScheduler({ enabled: true, running: true });
  const primary = Object.assign(new FakeScheduler(), {
    requireElevatedToEnable: () => {
      throw new UserError("needs an elevated shell");
    },
  });
  const scheduler = new WindowsExclusiveScheduler(
    "swamp serve host daemon",
    primary,
    {
      kind: "user",
      status: () => other.status(),
      disableCommand: "swamp serve host daemon disable --user",
    },
  );
  await assertRejects(
    () => scheduler.assertCanEnable(),
    UserError,
    "elevated shell",
  );
});
