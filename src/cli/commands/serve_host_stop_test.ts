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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import {
  HostRecord,
  type HostRecordFields,
} from "../../domain/serve/host_record.ts";
import { join } from "@std/path";
import { hostStopRequestPath } from "../../infrastructure/persistence/host_stop_request_file.ts";
import type { HostStatusRecord } from "../../serve/host/host_status.ts";
import {
  defaultHostStopDeps,
  type HostStopDeps,
  runServeHostStop,
} from "./serve_host_stop.ts";

const LISTENING = HostRecord.starting({
  pid: 4242,
  version: "20261211.0.0",
  capabilities: [],
  address: "http://127.0.0.1:8080",
  startedBy: "foreground",
}).listening();

function found(
  fields: HostRecordFields,
  liveness: "live" | "stopped" | "stale",
): HostStatusRecord {
  return { kind: "found", record: fields, liveness };
}

/** answers each read with the next record, repeating the last */
function fakeDeps(
  reads: HostStatusRecord[],
  lockHeld: () => boolean = () => false,
): HostStopDeps & {
  requests: number;
  sleeps: number;
} {
  let clock = 0;
  const deps = {
    requests: 0,
    sleeps: 0,
    readRecord: () =>
      Promise.resolve(reads.length > 1 ? reads.shift()! : reads[0]),
    requestStop: () => {
      deps.requests++;
      return Promise.resolve();
    },
    hostLockHeld: () => Promise.resolve(lockHeld()),
    sleep: (ms: number) => {
      deps.sleeps++;
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return deps;
}

Deno.test("runServeHostStop: requests a stop and waits until the record says stopped", async () => {
  const deps = fakeDeps([
    found(LISTENING.fields, "live"),
    found(LISTENING.stopping("stop").fields, "live"),
    found(LISTENING.stopping("stop").fields, "live"),
    found(LISTENING.stopped("stop").fields, "stopped"),
  ]);
  const result = await runServeHostStop("/s", 120, deps);
  assertEquals(result, {
    outcome: "stopped",
    pid: 4242,
    stopReason: "stop",
    stateDir: "/s",
  });
  assertEquals(deps.requests, 1);
  assertEquals(deps.sleeps, 2);
});

Deno.test("runServeHostStop: no record, a stopped one or a stale one writes no request", async () => {
  for (
    const [read, host] of [
      [{ kind: "absent" }, "none"],
      [found(LISTENING.stopped("stop").fields, "stopped"), "stopped"],
      [found(LISTENING.fields, "stale"), "stale"],
    ] as const
  ) {
    const deps = fakeDeps([read]);
    const result = await runServeHostStop("/s", 120, deps);
    assert(result.outcome === "not-running");
    assertEquals(result.host, host);
    assertEquals(deps.requests, 0);
  }
});

Deno.test("runServeHostStop: a held lock with no live record is refused after 2 s, never reported as not running", async () => {
  for (
    const read of [
      { kind: "absent" },
      found(LISTENING.stopped("stop").fields, "stopped"),
      found(LISTENING.fields, "stale"),
    ] as const
  ) {
    const deps = fakeDeps([read], () => true);
    const error = await assertRejects(
      () => runServeHostStop("/s", 120, deps),
      UserError,
    );
    assertStringIncludes(error.message, "A host holds /s");
    assertStringIncludes(error.message, "SIGTERM");
    assertEquals(deps.requests, 0);
    assertEquals(deps.sleeps, 8);
  }
});

Deno.test("runServeHostStop: a host whose record appears while its lock is held is stopped", async () => {
  const deps = fakeDeps([
    { kind: "absent" },
    found(LISTENING.fields, "live"),
    found(LISTENING.stopped("stop").fields, "stopped"),
  ], () => true);
  const result = await runServeHostStop("/s", 120, deps);
  assertEquals(result.outcome, "stopped");
  assertEquals(deps.requests, 1);
});

Deno.test("runServeHostStop: a host that lets go of its lock while it ends is not running", async () => {
  let checks = 0;
  const deps = fakeDeps(
    [found(LISTENING.stopped("stop").fields, "stopped")],
    () => ++checks < 3,
  );
  const result = await runServeHostStop("/s", 120, deps);
  assertEquals(result, {
    outcome: "not-running",
    host: "stopped",
    stateDir: "/s",
  });
});

Deno.test("runServeHostStop: a lock that cannot be checked is refused, since a host may run", async () => {
  const deps = fakeDeps([{ kind: "absent" }], () => {
    throw new Error("permission denied");
  });
  const error = await assertRejects(
    () => runServeHostStop("/s", 120, deps),
    UserError,
  );
  assertStringIncludes(error.message, "permission denied");
});

Deno.test("runServeHostStop: a daemon-run host is refused, naming daemon disable", async () => {
  const daemon = HostRecord.starting({
    ...LISTENING.fields,
    startedBy: "daemon",
  }).listening();
  const deps = fakeDeps([found(daemon.fields, "live")]);
  const error = await assertRejects(
    () => runServeHostStop("/s", 120, deps),
    UserError,
  );
  assertStringIncludes(
    error.message,
    "swamp serve host daemon disable, adding --user",
  );
  assertEquals(deps.requests, 0);
});

Deno.test("runServeHostStop: an unreadable record is refused, since no host can be told apart", async () => {
  const deps = fakeDeps([{ kind: "unreadable", reason: "not JSON" }]);
  const error = await assertRejects(
    () => runServeHostStop("/s", 120, deps),
    UserError,
  );
  assertStringIncludes(error.message, "not JSON");
  assertEquals(deps.requests, 0);
});

Deno.test("runServeHostStop: a host still draining at the timeout fails, naming its pid", async () => {
  const deps = fakeDeps([
    found(LISTENING.fields, "live"),
    found(LISTENING.stopping("stop").fields, "live"),
  ]);
  const error = await assertRejects(
    () => runServeHostStop("/s", 1, deps),
    UserError,
  );
  assertStringIncludes(error.message, "4242");
  assertStringIncludes(error.message, "--timeout");
  assertEquals(deps.requests, 1);
});

Deno.test("runServeHostStop: a host whose process goes before it records stopped has exited", async () => {
  const deps = fakeDeps([
    found(LISTENING.fields, "live"),
    found(LISTENING.stopping("stop").fields, "stale"),
  ]);
  assertEquals(await runServeHostStop("/s", 120, deps), {
    outcome: "exited",
    pid: 4242,
    stateDir: "/s",
  });
});

Deno.test("runServeHostStop: a record of another pid, or none, means this host is gone", async () => {
  const other = HostRecord.starting({ ...LISTENING.fields, pid: 9 })
    .listening();
  for (
    const after of [found(other.fields, "live"), { kind: "absent" } as const]
  ) {
    const deps = fakeDeps([found(LISTENING.fields, "live"), after]);
    const result = await runServeHostStop("/s", 120, deps);
    assertEquals(result.outcome, "exited");
  }
});

Deno.test("runServeHostStop: a request that cannot be written is refused, naming its path", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const stateDir = join(dir, "serve-host");
    await Deno.mkdir(join(stateDir, "stop-requested"), { recursive: true });
    await Deno.writeTextFile(join(stateDir, "stop-requested", "x"), "");
    const deps = {
      ...fakeDeps([found(LISTENING.fields, "live")]),
      requestStop: defaultHostStopDeps(stateDir).requestStop,
    };
    const error = await assertRejects(
      () => runServeHostStop(stateDir, 120, deps),
      UserError,
    );
    assertStringIncludes(error.message, hostStopRequestPath(stateDir));
    assertStringIncludes(error.message, "pid 4242");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
