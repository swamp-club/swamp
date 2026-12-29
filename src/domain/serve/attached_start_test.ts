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
  existingVerdict,
  followVerdict,
  type HostRecordView,
  hostVerdict,
  type ObservedWorkspace,
  stopVerdict,
} from "./attached_start.ts";
import { ATTACHED_START_CAPABILITY, type HostState } from "./host_record.ts";
import { HostedWorkspace } from "./hosted_workspace.ts";

const T0 = new Date("2026-12-01T10:00:00.000Z");
const T1 = new Date("2026-12-01T10:00:01.000Z");
const BEFORE = "2026-12-01T09:59:00.000Z";
const AFTER = "2026-12-01T10:00:05.000Z";

function live(
  state: HostState,
  over: { version?: string; capabilities?: string[] } = {},
): HostRecordView {
  return {
    kind: "found",
    liveness: "live",
    record: {
      pid: 42,
      version: over.version ?? "1.0.0",
      capabilities: over.capabilities ?? [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy: "foreground",
      state,
      ...(state === "stopping" ? { stopReason: "stop" as const } : {}),
    },
  };
}

const base = { waitedEnough: false, version: "1.0.0" };

Deno.test("hostVerdict: a listening host of this version is attached to, and another version is attached to with its version", () => {
  assertEquals(hostVerdict({ ...base, record: live("listening") }), {
    kind: "attach",
    address: "http://127.0.0.1:8080",
    otherVersion: null,
  });
  assertEquals(
    hostVerdict({
      ...base,
      record: live("listening", { version: "0.9.0" }),
    }),
    {
      kind: "attach",
      address: "http://127.0.0.1:8080",
      otherVersion: "0.9.0",
    },
  );
});

Deno.test("hostVerdict: a host without attached-start is refused as old, whatever its state", () => {
  for (const state of ["starting", "listening"] as const) {
    assertEquals(
      hostVerdict({ ...base, record: live(state, { capabilities: [] }) }),
      { kind: "refuse", why: "old", detail: "1.0.0" },
    );
  }
});

Deno.test("hostVerdict: a starting host is waited for, then refused; a stopping one is refused", () => {
  assertEquals(hostVerdict({ ...base, record: live("starting") }), {
    kind: "wait",
    why: "starting",
  });
  assertEquals(
    hostVerdict({ ...base, waitedEnough: true, record: live("starting") }),
    { kind: "refuse", why: "still-starting", detail: null },
  );
  assertEquals(hostVerdict({ ...base, record: live("stopping") }), {
    kind: "refuse",
    why: "stopping",
    detail: null,
  });
});

Deno.test("hostVerdict: with no live record the lock decides: free starts a host, held is a record still to come and then an old host", () => {
  const records: HostRecordView[] = [
    { kind: "absent" },
    { ...live("listening"), liveness: "stale" } as HostRecordView,
  ];
  for (const record of records) {
    assertEquals(hostVerdict({ ...base, record }), { kind: "probe-lock" });
    assertEquals(hostVerdict({ ...base, record, hostLockHeld: false }), {
      kind: "start",
    });
    assertEquals(hostVerdict({ ...base, record, hostLockHeld: true }), {
      kind: "wait",
      why: "no-record-yet",
    });
    assertEquals(
      hostVerdict({ ...base, record, hostLockHeld: true, waitedEnough: true }),
      { kind: "refuse", why: "old", detail: null },
    );
  }
});

Deno.test("hostVerdict: as PID 1, no host is refused rather than started, and a running one is still attached", () => {
  assertEquals(
    hostVerdict({
      ...base,
      record: { kind: "absent" },
      hostLockHeld: false,
      pidOne: true,
    }),
    { kind: "refuse", why: "pid-one", detail: null },
  );
  assertEquals(
    hostVerdict({ ...base, record: live("listening"), pidOne: true }).kind,
    "attach",
  );
});

Deno.test("hostVerdict: a shell signed in with a bare key starts no host, but still attaches to or waits for one", () => {
  assertEquals(
    hostVerdict({
      ...base,
      record: { kind: "absent" },
      hostLockHeld: false,
      bareApiKey: true,
    }),
    { kind: "refuse", why: "api-key", detail: null },
  );
  assertEquals(
    hostVerdict({ ...base, record: live("listening"), bareApiKey: true }).kind,
    "attach",
  );
  assertEquals(
    hostVerdict({
      ...base,
      record: { kind: "absent" },
      hostLockHeld: true,
      bareApiKey: true,
    }),
    { kind: "wait", why: "no-record-yet" },
  );
});

Deno.test("hostVerdict: as PID 1 with a bare key, the PID 1 refusal is the one given", () => {
  assertEquals(
    hostVerdict({
      ...base,
      record: { kind: "absent" },
      hostLockHeld: false,
      pidOne: true,
      bareApiKey: true,
    }),
    { kind: "refuse", why: "pid-one", detail: null },
  );
});

Deno.test("hostVerdict: a live host whose binary an update replaced is refused with its pid, starting or listening", () => {
  for (const state of ["starting", "listening"] as const) {
    assertEquals(
      hostVerdict({ ...base, record: live(state), hostReplaced: true }),
      { kind: "refuse", why: "replaced", detail: "42" },
    );
  }
});

Deno.test("hostVerdict: a stopping or too-old host is refused for that, not as replaced", () => {
  assertEquals(
    hostVerdict({ ...base, record: live("stopping"), hostReplaced: true }),
    { kind: "refuse", why: "stopping", detail: null },
  );
  assertEquals(
    hostVerdict({
      ...base,
      record: live("listening", { capabilities: [] }),
      hostReplaced: true,
    }),
    { kind: "refuse", why: "old", detail: "1.0.0" },
  );
});

Deno.test("hostVerdict: an unreadable record is refused with its reason", () => {
  assertEquals(
    hostVerdict({ ...base, record: { kind: "unreadable", reason: "bad" } }),
    { kind: "refuse", why: "unreadable", detail: "bad" },
  );
});

const status = (
  state: ObservedWorkspace["state"],
  updatedAt = AFTER,
  wanted: ObservedWorkspace["wanted"] = "active",
): ObservedWorkspace => ({ state, wanted, reason: `why ${state}`, updatedAt });

Deno.test("existingVerdict: none, suspended or failed is owned; attached is taken over; a resumed running one is reported; deleted is refused", () => {
  const ws = HostedWorkspace.active("edge-dns");
  const attached = ws.attach("/srv/edge-dns", T0);
  assertEquals(existingVerdict(null, null), { kind: "own", takeover: false });
  assertEquals(existingVerdict(attached.detach(T1), status("ready")), {
    kind: "own",
    takeover: false,
  });
  assertEquals(existingVerdict(attached, status("ready")), {
    kind: "own",
    takeover: true,
  });
  const resumed = ws.resume(T0);
  for (const state of ["ready", "starting", "backoff", "stopped"] as const) {
    assertEquals(existingVerdict(resumed, status(state)), { kind: "report" });
  }
  assertEquals(existingVerdict(resumed, null), { kind: "report" });
  assertEquals(existingVerdict(resumed, status("failed")), {
    kind: "own",
    takeover: false,
  });
  assertEquals(existingVerdict(ws.markDeleted(T0), null), {
    kind: "refuse-deleted",
  });
});

const mine = HostedWorkspace.active("edge-dns").attach("/srv/edge-dns", T0);
const follow = {
  record: mine,
  status: status("starting"),
  hostLive: true,
  mine: T0.toISOString(),
  readyBefore: false,
};

Deno.test("followVerdict: a status newer than the owner's record decides; an older one waits unless the serve was ready before the write", () => {
  assertEquals(followVerdict({ ...follow, status: status("ready") }), {
    kind: "ready",
  });
  assertEquals(followVerdict({ ...follow, status: status("backoff") }), {
    kind: "backoff",
    reason: "why backoff",
  });
  assertEquals(followVerdict({ ...follow, status: status("failed") }), {
    kind: "failed",
    reason: "why failed",
  });
  assertEquals(
    followVerdict({ ...follow, status: status("ready", BEFORE) }),
    { kind: "waiting", state: "ready", reason: null },
  );
  assertEquals(
    followVerdict({
      ...follow,
      readyBefore: true,
      status: status("ready", BEFORE),
    }),
    { kind: "ready" },
  );
  assertEquals(
    followVerdict({ ...follow, status: status("failed", BEFORE) }),
    { kind: "waiting", state: "failed", reason: null },
  );
});

Deno.test("followVerdict: ready is not final; a newer stopped status puts a takeover back to waiting", () => {
  assertEquals(
    followVerdict({ ...follow, readyBefore: true, status: status("stopped") }),
    { kind: "waiting", state: "stopped", reason: "why stopped" },
  );
});

Deno.test("followVerdict: the host gone, or a record not the owner's, ends the follow; an unreadable record or status waits", () => {
  assertEquals(followVerdict({ ...follow, hostLive: false }), {
    kind: "host-gone",
  });
  assertEquals(followVerdict({ ...follow, record: null }), {
    kind: "replaced",
    wanted: null,
  });
  assertEquals(followVerdict({ ...follow, record: mine.resume(T1) }), {
    kind: "replaced",
    wanted: "active",
  });
  assertEquals(followVerdict({ ...follow, record: mine.suspend(T1) }), {
    kind: "replaced",
    wanted: "suspended",
  });
  assertEquals(
    followVerdict({ ...follow, record: undefined, status: status("ready") }),
    { kind: "ready" },
  );
  assertEquals(followVerdict({ ...follow, status: undefined }), {
    kind: "waiting",
    state: null,
    reason: null,
  });
});

const detached = mine.detach(T1);
const stop = {
  record: detached,
  status: status("ready", AFTER, "active"),
  hostLive: true,
  mine: T1.toISOString(),
  unreadableTooLong: false,
};

Deno.test("stopVerdict: waits for a stopped status of the suspend, and ends on a replaced record, a gone host, no status or one unreadable too long", () => {
  assertEquals(stopVerdict(stop), { kind: "wait" });
  assertEquals(
    stopVerdict({ ...stop, status: status("stopped", AFTER, "suspended") }),
    { kind: "done", why: "stopped" },
  );
  assertEquals(stopVerdict({ ...stop, hostLive: false }), {
    kind: "done",
    why: "host-gone",
  });
  assertEquals(stopVerdict({ ...stop, record: detached.resume(T1) }), {
    kind: "done",
    why: "replaced",
  });
  assertEquals(stopVerdict({ ...stop, status: null }), {
    kind: "done",
    why: "stopped",
  });
  assertEquals(stopVerdict({ ...stop, status: undefined }), { kind: "wait" });
  assertEquals(
    stopVerdict({ ...stop, status: undefined, unreadableTooLong: true }),
    { kind: "done", why: "unreadable" },
  );
});

const OLD = "20261201.100000.0-sha.aaa";
const NEW = "20261215.100000.0-sha.bbb";

function hostOf(
  liveness: "live" | "stopped" | "stale",
  state: HostState,
  over: {
    version?: string;
    stopReason?: "stop" | "restart";
    startedBy?: "detached" | "daemon" | "foreground";
  } = {},
): HostRecordView {
  return {
    kind: "found",
    liveness,
    record: {
      pid: 42,
      version: over.version ?? OLD,
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy: over.startedBy ?? "detached",
      state,
      ...(over.stopReason !== undefined ? { stopReason: over.stopReason } : {}),
    },
  };
}

const upgrade = { waitedEnough: false, version: NEW, upgradeIdle: true };

Deno.test("hostVerdict: a host stopping for a restart is waited on, and one stopping for a stop is refused", () => {
  assertEquals(
    hostVerdict({
      ...base,
      record: hostOf("live", "stopping", { stopReason: "restart" }),
    }),
    { kind: "wait", why: "restarting" },
  );
  assertEquals(
    hostVerdict({
      ...base,
      record: hostOf("live", "stopping", { stopReason: "stop" }),
    }),
    { kind: "refuse", why: "stopping", detail: null },
  );
});

Deno.test("hostVerdict: a host stopped for a restart is waited on for 30 s, then read as no host", () => {
  for (const liveness of ["stopped", "stale"] as const) {
    const record = hostOf(
      liveness,
      liveness === "stopped" ? "stopped" : "stopping",
      { stopReason: "restart" },
    );
    assertEquals(hostVerdict({ ...base, record }), {
      kind: "wait",
      why: "restarting",
    });
    assertEquals(
      hostVerdict({ ...base, record, restartSeenForMs: 29_999 }),
      { kind: "wait", why: "restarting" },
    );
    assertEquals(
      hostVerdict({ ...base, record, restartSeenForMs: 30_000 }),
      { kind: "probe-lock" },
    );
  }
});

Deno.test("hostVerdict: an idle, older, detached host is restarted, also when an update replaced its binary", () => {
  for (const hostReplaced of [false, true]) {
    assertEquals(
      hostVerdict({
        ...upgrade,
        record: hostOf("live", "listening"),
        hostReplaced,
      }),
      { kind: "restart", hostVersion: OLD },
    );
  }
});

Deno.test("hostVerdict: a host that is newer, the same age, busy, not detached, starting or not CalVer is never restarted", () => {
  const attachTo = (otherVersion: string | null) => ({
    kind: "attach",
    address: "http://127.0.0.1:8080",
    otherVersion,
  });
  const cases: [Partial<Parameters<typeof hostVerdict>[0]>, unknown][] = [
    [{
      record: hostOf("live", "listening", {
        version: "20261231.000000.0-sha.c",
      }),
    }, attachTo("20261231.000000.0-sha.c")],
    [
      { record: hostOf("live", "listening", { version: NEW }) },
      attachTo(null),
    ],
    [
      { record: hostOf("live", "listening"), upgradeIdle: false },
      attachTo(OLD),
    ],
    [
      { record: hostOf("live", "listening"), upgradeIdle: undefined },
      attachTo(OLD),
    ],
    [
      { record: hostOf("live", "listening", { startedBy: "daemon" }) },
      attachTo(OLD),
    ],
    [
      { record: hostOf("live", "listening", { startedBy: "foreground" }) },
      attachTo(OLD),
    ],
    [{ record: hostOf("live", "starting") }, {
      kind: "wait",
      why: "starting",
    }],
    [{ record: hostOf("live", "listening"), version: "dev" }, attachTo(OLD)],
  ];
  for (const [over, expected] of cases) {
    assertEquals(
      hostVerdict({ ...upgrade, ...over } as Parameters<typeof hostVerdict>[0]),
      expected,
    );
  }
});

Deno.test("hostVerdict: a replaced host that cannot be restarted is still refused as replaced", () => {
  assertEquals(
    hostVerdict({
      ...upgrade,
      upgradeIdle: false,
      record: hostOf("live", "listening"),
      hostReplaced: true,
    }),
    { kind: "refuse", why: "replaced", detail: "42" },
  );
});

Deno.test("followVerdict: once a host came back, a status written before then waits, whatever it says", () => {
  const RESTARTED = "2026-12-01T10:00:03.000Z";
  assertEquals(
    followVerdict({
      ...follow,
      readyBefore: true,
      freshAfter: RESTARTED,
      status: status("ready", "2026-12-01T10:00:02.000Z"),
    }),
    { kind: "waiting", state: null, reason: null },
  );
  assertEquals(
    followVerdict({
      ...follow,
      freshAfter: RESTARTED,
      status: status("ready", AFTER),
    }),
    { kind: "ready" },
  );
});

Deno.test("hostVerdict: a shell signed in with a bare key attaches to an older host instead of restarting it", () => {
  assertEquals(
    hostVerdict({
      ...upgrade,
      bareApiKey: true,
      record: hostOf("live", "listening"),
    }),
    {
      kind: "attach",
      address: "http://127.0.0.1:8080",
      otherVersion: OLD,
    },
  );
});
