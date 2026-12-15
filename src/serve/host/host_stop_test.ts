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
import {
  ATTACHED_START_CAPABILITY,
  type HostRecordLiveness,
  type HostState,
  type HostStopReason,
} from "../../domain/serve/host_record.ts";
import type { HostStatusRecord } from "./host_status.ts";
import { type HostStopDeps, stopHostAndWait } from "./host_stop.ts";

function record(
  liveness: HostRecordLiveness,
  state: HostState,
  stopReason?: HostStopReason,
): HostStatusRecord {
  return {
    kind: "found",
    liveness,
    record: {
      pid: 42,
      version: "20261215.100000.0-sha.abc",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy: "detached",
      state,
      ...(stopReason !== undefined ? { stopReason } : {}),
    },
  };
}

function fakeDeps(reads: HostStatusRecord[]): {
  deps: HostStopDeps;
  requested: HostStopReason[];
} {
  const requested: HostStopReason[] = [];
  let clock = 0;
  let i = 0;
  return {
    requested,
    deps: {
      readRecord: () => Promise.resolve(reads[Math.min(i++, reads.length - 1)]),
      requestStop: (reason) => {
        requested.push(reason);
        return Promise.resolve();
      },
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    },
  };
}

Deno.test("stopHostAndWait: writes the reason it is given and waits for the record to stop", async () => {
  for (const reason of ["stop", "restart"] as const) {
    const { deps, requested } = fakeDeps([
      record("live", "listening"),
      record("live", "stopping", reason),
      record("stopped", "stopped", reason),
    ]);
    assertEquals(await stopHostAndWait(reason, 10_000, deps), {
      kind: "stopped",
      pid: 42,
      stopReason: reason,
    });
    assertEquals(requested, [reason]);
  }
});

Deno.test("stopHostAndWait: a host already stopping for a restart is waited on without a second request", async () => {
  const { deps, requested } = fakeDeps([
    record("live", "stopping", "restart"),
    record("stale", "stopping", "restart"),
  ]);
  assertEquals(await stopHostAndWait("restart", 10_000, deps), {
    kind: "exited",
    pid: 42,
  });
  assertEquals(requested, []);
});

Deno.test("stopHostAndWait: a stop is still written to a host stopping for a restart", async () => {
  const { deps, requested } = fakeDeps([
    record("live", "stopping", "restart"),
    record("stopped", "stopped", "stop"),
  ]);
  await stopHostAndWait("stop", 10_000, deps);
  assertEquals(requested, ["stop"]);
});

Deno.test("stopHostAndWait: a daemon-run host, no live host and a drain past the timeout are reported, not thrown", async () => {
  const listening = record("live", "listening");
  const daemon: HostStatusRecord = listening.kind === "found"
    ? { ...listening, record: { ...listening.record, startedBy: "daemon" } }
    : listening;
  assertEquals(
    await stopHostAndWait("restart", 10_000, fakeDeps([daemon]).deps),
    { kind: "daemon-run", pid: 42 },
  );
  assertEquals(
    await stopHostAndWait(
      "restart",
      10_000,
      fakeDeps([{ kind: "absent" }]).deps,
    ),
    { kind: "not-running", host: "none" },
  );
  assertEquals(
    await stopHostAndWait(
      "restart",
      1_000,
      fakeDeps([record("live", "listening")]).deps,
    ),
    { kind: "still-draining", pid: 42 },
  );
});

Deno.test("stopHostAndWait: a live host other than the one expected is reported as changed and not asked to stop", async () => {
  const { deps, requested } = fakeDeps([record("live", "listening")]);
  assertEquals(await stopHostAndWait("restart", 10_000, deps, 7), {
    kind: "changed",
    pid: 42,
  });
  assertEquals(requested, []);
});
