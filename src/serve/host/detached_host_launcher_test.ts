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
import { join } from "@std/path";
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import { DETACHED_START_WAIT_MS } from "../../domain/serve/detached_host.ts";
import {
  ATTACHED_START_CAPABILITY,
  type HostState,
} from "../../domain/serve/host_record.ts";
import { HOST_LOCK_RETRY_MS } from "../../infrastructure/persistence/host_state_lock.ts";
import {
  type DetachedHostLauncherDeps,
  readLogTail,
  startDetachedHost,
} from "./detached_host_launcher.ts";

function live(state: HostState, pid = 42): HostRecordView {
  return {
    kind: "found",
    liveness: "live",
    record: {
      pid,
      version: "1.0.0",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy: "detached",
      state,
    },
  };
}

/** each poll reads the next step; the last one repeats */
interface Step {
  readonly record: HostRecordView;
  readonly lockHeld?: boolean;
  readonly exited?: boolean;
}

function fakeLaunch(steps: readonly Step[]) {
  let clock = 0;
  let poll = 0;
  const step = () => steps[Math.min(poll, steps.length - 1)];
  const launches: number[] = [];
  const deps: DetachedHostLauncherDeps = {
    version: "1.0.0",
    readHostRecord: () => Promise.resolve(step().record),
    probeHostLock: () => Promise.resolve(step().lockHeld ?? false),
    launch: () => {
      launches.push(clock);
      return { pid: 7, exited: () => step().exited ?? false };
    },
    readLogTail: () => Promise.resolve(["listen tcp 127.0.0.1:8080: in use"]),
    sleep: (ms) => {
      clock += ms;
      poll++;
      return Promise.resolve();
    },
    now: () => new Date(clock),
    signal: new AbortController().signal,
  };
  return { deps, launches, elapsed: () => clock };
}

Deno.test("startDetachedHost: launches once and returns when the host listens", async () => {
  const f = fakeLaunch([
    { record: { kind: "absent" } },
    { record: live("starting") },
    { record: live("listening") },
  ]);
  assertEquals(await startDetachedHost(f.deps), { kind: "listening" });
  assertEquals(f.launches, [0]);
});

Deno.test("startDetachedHost: a launched host that lost the lock to another is not a failure; the winner is waited for", async () => {
  const f = fakeLaunch([
    { record: { kind: "absent" }, lockHeld: true, exited: true },
    { record: live("starting", 99), exited: true },
    { record: live("listening", 99), exited: true },
  ]);
  assertEquals(await startDetachedHost(f.deps), { kind: "listening" });
});

Deno.test("startDetachedHost: a host that exits with no other on its way fails with the end of its log", async () => {
  const f = fakeLaunch([
    { record: { kind: "absent" } },
    { record: { kind: "absent" }, exited: true },
  ]);
  assertEquals(await startDetachedHost(f.deps), {
    kind: "fail",
    why: "exited",
    logTail: ["listen tcp 127.0.0.1:8080: in use"],
  });
});

Deno.test("startDetachedHost: a race winner that crashes before listening fails the loser's launcher too", async () => {
  const stale = {
    ...live("starting", 99),
    liveness: "stale",
  } as HostRecordView;
  const f = fakeLaunch([
    { record: { kind: "absent" }, lockHeld: true, exited: true },
    { record: stale, lockHeld: false, exited: true },
  ]);
  const outcome = await startDetachedHost(f.deps);
  assertEquals(outcome.kind, "fail");
});

Deno.test("startDetachedHost: a process that cannot be started is reported with its reason, not thrown", async () => {
  const f = fakeLaunch([{ record: { kind: "absent" } }]);
  const deps = {
    ...f.deps,
    launch: () => {
      throw new Deno.errors.NotFound("conhost.exe");
    },
  };
  assertEquals(await startDetachedHost(deps), {
    kind: "unstarted",
    reason: "conhost.exe",
  });
});

Deno.test("startDetachedHost: a host that never listens times out at 30 s", async () => {
  const f = fakeLaunch([{ record: live("starting") }]);
  const outcome = await startDetachedHost(f.deps);
  assertEquals(outcome.kind === "fail" && outcome.why, "timeout");
  assertEquals(f.elapsed(), DETACHED_START_WAIT_MS);
});

Deno.test("startDetachedHost: a lock held with no record past the retry window is an old host, refused at once rather than after 30 s", async () => {
  const f = fakeLaunch([
    { record: { kind: "absent" }, lockHeld: true, exited: true },
  ]);
  assertEquals(await startDetachedHost(f.deps), {
    kind: "refuse",
    why: "old",
    detail: null,
  });
  assertEquals(f.elapsed() < DETACHED_START_WAIT_MS, true);
  assertEquals(f.elapsed() >= HOST_LOCK_RETRY_MS, true);
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

Deno.test("readLogTail: the last lines, none for a missing log, and never a partial first line from a cut", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "host.log");
    assertEquals(await readLogTail(path), []);
    await Deno.writeTextFile(path, "one\ntwo\nthree\n");
    assertEquals(await readLogTail(path, 2), ["two", "three"]);
    const long = `${"x".repeat(70 * 1024)}\nlast\n`;
    await Deno.writeTextFile(path, long);
    assertEquals(await readLogTail(path), ["last"]);
  });
});
