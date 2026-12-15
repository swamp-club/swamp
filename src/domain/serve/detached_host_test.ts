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
import { DETACHED_START_WAIT_MS, launchWaitVerdict } from "./detached_host.ts";

const attach = {
  kind: "attach",
  address: "http://127.0.0.1:8080",
  otherVersion: null,
} as const;

Deno.test("launchWaitVerdict: a listening host is attached to, whoever started it", () => {
  for (const launchedExited of [false, true]) {
    assertEquals(
      launchWaitVerdict({ host: attach, launchedExited, elapsedMs: 1_000 }),
      { kind: "attach", address: "http://127.0.0.1:8080" },
    );
  }
});

Deno.test("launchWaitVerdict: a launched host that exited while another holds the lock or is starting is a lost race, so the wait goes on", () => {
  for (const why of ["starting", "no-record-yet"] as const) {
    assertEquals(
      launchWaitVerdict({
        host: { kind: "wait", why },
        launchedExited: true,
        elapsedMs: 1_000,
      }),
      { kind: "wait" },
    );
  }
});

Deno.test("launchWaitVerdict: with no host on its way, the launched one is waited for while it runs and is a failure once it exits", () => {
  assertEquals(
    launchWaitVerdict({
      host: { kind: "start" },
      launchedExited: false,
      elapsedMs: 1_000,
    }),
    { kind: "wait" },
  );
  assertEquals(
    launchWaitVerdict({
      host: { kind: "start" },
      launchedExited: true,
      elapsedMs: 1_000,
    }),
    { kind: "fail", why: "exited" },
  );
});

Deno.test("launchWaitVerdict: the wait ends at 30 s whatever is on its way", () => {
  for (
    const host of [
      { kind: "start" },
      { kind: "wait", why: "starting" },
      { kind: "wait", why: "no-record-yet" },
    ] as const
  ) {
    assertEquals(
      launchWaitVerdict({
        host,
        launchedExited: false,
        elapsedMs: DETACHED_START_WAIT_MS,
      }),
      { kind: "fail", why: "timeout" },
    );
  }
});

Deno.test("launchWaitVerdict: a refusal hostVerdict reaches, such as a lock held with no record, is passed on", () => {
  const refusal = { kind: "refuse", why: "old", detail: null } as const;
  assertEquals(
    launchWaitVerdict({ host: refusal, launchedExited: true, elapsedMs: 0 }),
    refusal,
  );
});

Deno.test("launchWaitVerdict: a restart in progress is not a host on its way, so a launched host that exits fails at once", () => {
  const host = { kind: "wait", why: "restarting" } as const;
  assertEquals(
    launchWaitVerdict({ host, launchedExited: false, elapsedMs: 1_000 }),
    { kind: "wait" },
  );
  assertEquals(
    launchWaitVerdict({ host, launchedExited: true, elapsedMs: 1_000 }),
    { kind: "fail", why: "exited" },
  );
});
