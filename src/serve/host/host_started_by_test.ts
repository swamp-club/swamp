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
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import type { ServiceStatus } from "../../domain/serve/service_scheduler.ts";
import {
  type HostStartedByDeps,
  resolveHostStartedBy,
} from "./host_started_by.ts";

const PID = 4242;
const PPID = 4200;
type Mode = "agent" | "daemon";
type Answer = () => Promise<ServiceStatus>;

const runs = (pid?: number): Answer => () =>
  Promise.resolve({ installed: true, enabled: true, running: true, pid });
const absent: Answer = () =>
  Promise.resolve({ installed: false, enabled: false, running: false });

function world(
  services: Partial<Record<Mode, Answer>>,
  over: Partial<HostStartedByDeps> = {},
) {
  const asked: Mode[] = [];
  let sleeps = 0;
  const deps: HostStartedByDeps = {
    env: () => undefined,
    stdinIsTerminal: false,
    os: "linux",
    pid: PID,
    ppid: PPID,
    service: (mode) => {
      asked.push(mode);
      return Promise.resolve({ status: services[mode] ?? absent });
    },
    sleep: () => {
      sleeps++;
      return Promise.resolve();
    },
    ...over,
  };
  return { deps, asked, sleeps: () => sleeps };
}

Deno.test("resolveHostStartedBy: the marker decides, and no service manager is asked", async () => {
  for (const marker of ["daemon", "detached"] as const) {
    const w = world({ agent: runs(PID) }, {
      env: (name) => name === HOST_STARTED_BY_VARIABLE ? marker : undefined,
    });
    assertEquals(await resolveHostStartedBy(w.deps), marker);
    assertEquals(w.asked, []);
  }
});

Deno.test("resolveHostStartedBy: a host started in a terminal is foreground, and no service manager is asked", async () => {
  const w = world({ agent: runs(PID) }, { stdinIsTerminal: true });
  assertEquals(await resolveHostStartedBy(w.deps), "foreground");
  assertEquals(w.asked, []);
});

Deno.test("resolveHostStartedBy: without a marker, the user's or the system's service that runs this pid makes it daemon", async () => {
  for (const mode of ["agent", "daemon"] as const) {
    const w = world({ [mode]: runs(PID) });
    assertEquals(await resolveHostStartedBy(w.deps), "daemon", mode);
    assertEquals(w.asked, ["agent", "daemon"]);
  }
});

Deno.test("resolveHostStartedBy: a service that runs another pid, none, or this one's parent off Windows leaves it foreground", async () => {
  for (const answer of [runs(PID + 1), runs(), runs(PPID), absent]) {
    const w = world({ agent: answer });
    assertEquals(await resolveHostStartedBy(w.deps), "foreground");
    assertEquals(w.sleeps(), 0);
  }
});

Deno.test("resolveHostStartedBy: on Windows the supervisor's pid counts, and a child pid not recorded yet is waited for", async () => {
  const supervisor = world({ agent: runs(PPID) }, { os: "windows" });
  assertEquals(await resolveHostStartedBy(supervisor.deps), "daemon");

  let asked = 0;
  const late = world({
    agent: () => runs(++asked < 3 ? undefined : PID)(),
  }, { os: "windows" });
  assertEquals(await resolveHostStartedBy(late.deps), "daemon");
  assertEquals(late.sleeps(), 2);

  const never = world({ agent: runs() }, { os: "windows" });
  assertEquals(await resolveHostStartedBy(never.deps), "foreground");
  assertEquals(never.sleeps(), 8);
});

Deno.test("resolveHostStartedBy: a service manager that fails or never answers leaves the other's answer, else foreground", async () => {
  const fails: Answer = () => Promise.reject(new Error("no systemctl"));
  const hangs: Answer = () => new Promise(() => {});
  for (const broken of [fails, hangs]) {
    const alone = world({ agent: broken }, { limitMs: 1 });
    assertEquals(await resolveHostStartedBy(alone.deps), "foreground");
    const other = world({ agent: broken, daemon: runs(PID) }, { limitMs: 50 });
    assertEquals(await resolveHostStartedBy(other.deps), "daemon");
  }
  const unsupported = world({}, {
    service: () => Promise.reject(new Error("no scheduler here")),
  });
  assertEquals(await resolveHostStartedBy(unsupported.deps), "foreground");
});
