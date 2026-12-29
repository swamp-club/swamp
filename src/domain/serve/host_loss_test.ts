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
import type { HostRecordView } from "./attached_start.ts";
import {
  HOST_DEATH_WINDOW_MS,
  HOST_LOSS_WAIT_MS,
  type HostLossExit,
  type HostLossVerdict,
  hostLossVerdict,
} from "./host_loss.ts";
import {
  ATTACHED_START_CAPABILITY,
  type HostRecordLiveness,
  type HostStartedBy,
  type HostState,
  type HostStopReason,
} from "./host_record.ts";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

function found(
  liveness: HostRecordLiveness,
  state: HostState,
  over: { stopReason?: HostStopReason; startedBy?: HostStartedBy } = {},
): HostRecordView {
  return {
    kind: "found",
    liveness,
    record: {
      pid: 42,
      version: "20261215.100000.0-sha.abc",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy: over.startedBy ?? "detached",
      state,
      ...(over.stopReason !== undefined ? { stopReason: over.stopReason } : {}),
    },
  };
}

function verdict(
  record: HostRecordView,
  downForMs = 0,
  deaths: number[] = [],
): HostLossVerdict {
  return hostLossVerdict({ record, downForMs, deaths, now: NOW });
}

const exit = (
  why: HostLossExit,
  detail: string | null = null,
): HostLossVerdict => ({ kind: "exit", why, detail });

Deno.test("hostLossVerdict: a stop exits the owner in any state, for a host not run by a daemon", () => {
  for (const startedBy of ["detached", "foreground"] as const) {
    assertEquals(
      verdict(found("live", "stopping", { stopReason: "stop", startedBy })),
      exit("stopped"),
    );
    assertEquals(
      verdict(found("stopped", "stopped", { stopReason: "stop", startedBy })),
      exit("stopped"),
    );
    assertEquals(
      verdict(found("stale", "stopping", { stopReason: "stop", startedBy })),
      exit("stopped"),
    );
  }
});

Deno.test("hostLossVerdict: a daemon-run host's stop, which its service manager also sends to restart it, is waited on for 30 s", () => {
  const daemon = { stopReason: "stop", startedBy: "daemon" } as const;
  assertEquals(verdict(found("live", "stopping", daemon)), {
    kind: "wait",
    why: "daemon",
  });
  for (const liveness of ["stopped", "stale"] as const) {
    const state = liveness === "stopped" ? "stopped" : "stopping";
    assertEquals(verdict(found(liveness, state, daemon), 29_999), {
      kind: "wait",
      why: "daemon",
    });
    assertEquals(
      verdict(found(liveness, state, daemon), HOST_LOSS_WAIT_MS),
      exit("daemon"),
    );
  }
});

Deno.test("hostLossVerdict: a restart is waited on while it drains, and for 30 s once it has stopped", () => {
  assertEquals(
    verdict(
      found("live", "stopping", { stopReason: "restart" }),
      HOST_LOSS_WAIT_MS * 10,
    ),
    { kind: "wait", why: "restart" },
  );
  for (const liveness of ["stopped", "stale"] as const) {
    const state = liveness === "stopped" ? "stopped" : "stopping";
    assertEquals(
      verdict(
        found(liveness, state, { stopReason: "restart" }),
        HOST_LOSS_WAIT_MS - 1,
      ),
      { kind: "wait", why: "restart" },
    );
  }
});

Deno.test("hostLossVerdict: a restart that brings no host within 30 s is judged as a death by who started the host", () => {
  const record = (startedBy: HostStartedBy) =>
    found("stale", "stopping", { stopReason: "restart", startedBy });
  assertEquals(verdict(record("detached"), HOST_LOSS_WAIT_MS), {
    kind: "restart",
  });
  assertEquals(verdict(record("daemon"), HOST_LOSS_WAIT_MS), exit("daemon"));
  assertEquals(
    verdict(record("foreground"), HOST_LOSS_WAIT_MS),
    exit("foreground"),
  );
});

Deno.test("hostLossVerdict: a detached host that dies is restarted once, and a second death within 10 minutes exits", () => {
  const dead = found("stale", "listening");
  assertEquals(verdict(dead), { kind: "restart" });
  assertEquals(
    verdict(dead, 0, [NOW - HOST_DEATH_WINDOW_MS + 1]),
    exit("second-death"),
  );
  assertEquals(verdict(dead, 0, [NOW - HOST_DEATH_WINDOW_MS]), {
    kind: "restart",
  });
});

Deno.test("hostLossVerdict: a daemon-run host is waited on for 30 s, then the owner exits", () => {
  const dead = found("stale", "listening", { startedBy: "daemon" });
  assertEquals(verdict(dead, HOST_LOSS_WAIT_MS - 1), {
    kind: "wait",
    why: "daemon",
  });
  assertEquals(verdict(dead, HOST_LOSS_WAIT_MS), exit("daemon"));
});

Deno.test("hostLossVerdict: a host run in a terminal is never restarted by an owner", () => {
  assertEquals(
    verdict(found("stale", "starting", { startedBy: "foreground" })),
    exit("foreground"),
  );
});

Deno.test("hostLossVerdict: a live host that is not stopping is back, and no record or an unreadable one exits", () => {
  assertEquals(verdict(found("live", "starting")), { kind: "back" });
  assertEquals(verdict(found("live", "listening")), { kind: "back" });
  assertEquals(verdict({ kind: "absent" }), exit("gone"));
  assertEquals(
    verdict({ kind: "unreadable", reason: "not JSON" }),
    exit("unreadable", "not JSON"),
  );
});
