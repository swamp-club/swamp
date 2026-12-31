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

import { assertEquals, assertThrows } from "@std/assert";
import type { HostRecordView } from "./attached_start.ts";
import { HostedWorkspace } from "./hosted_workspace.ts";
import {
  localServeLookup,
  type LocalServeLookupInput,
  localServeMark,
  serveAuthVerdict,
  tokenNeedsRenewal,
} from "./local_serve.ts";

const FOLDER = "/repos/shop";
const host = (
  liveness: "live" | "stopped" | "stale" = "live",
  state: "starting" | "listening" | "stopping" | "stopped" = "listening",
): HostRecordView => ({
  kind: "found",
  liveness,
  record: {
    pid: 7,
    version: "20261231.1.0",
    capabilities: [],
    address: "http://127.0.0.1:8080/",
    startedBy: "daemon",
    state,
  } as Extract<HostRecordView, { kind: "found" }>["record"],
});
const active = HostedWorkspace.active("shop").withFolder(FOLDER);
const input = (
  over: Partial<LocalServeLookupInput> = {},
): LocalServeLookupInput => ({
  folder: FOLDER,
  registeredName: "shop",
  mark: { name: "shop", folder: FOLDER, installedService: false },
  workspace: active,
  host: host(),
  ...over,
});

Deno.test("localServeLookup: a marked, active workspace on a live host is routed to", () => {
  assertEquals(localServeLookup(input()), {
    kind: "route",
    address: "http://127.0.0.1:8080/w/shop",
  });
});

for (
  const [what, over] of [
    ["no mark", { mark: null }],
    ["an unregistered repo", { registeredName: null }],
    ["a registry entry of another name", { registeredName: "other" }],
    ["no wanted file", { workspace: null }],
    ["a mark for another folder", {
      mark: { name: "shop", folder: "/repos/clone", installedService: false },
    }],
    ["a repo at another path than the mark's", { folder: "/repos/clone" }],
    ["a workspace written for another folder", {
      workspace: active.withFolder("/repos/clone"),
    }],
    ["a workspace written for no folder", {
      workspace: active.withFolder(null),
    }],
    ["a suspended workspace", { workspace: active.suspend(new Date(0)) }],
  ] as [string, Partial<LocalServeLookupInput>][]
) {
  Deno.test(`localServeLookup: ${what} routes nothing`, () => {
    assertEquals(localServeLookup(input(over)), { kind: "none" });
    assertEquals(
      localServeLookup(input({ ...over, host: host("stale") })),
      { kind: "none" },
    );
  });
}

for (
  const down of [
    { kind: "absent" } as const,
    { kind: "unreadable", reason: "x" } as const,
    host("stale"),
    host("stopped", "stopped"),
    host("live", "starting"),
    host("live", "stopping"),
  ]
) {
  Deno.test(`localServeLookup: a host ${JSON.stringify(down).slice(0, 60)} is down, never a direct write`, () => {
    assertEquals(localServeLookup(input({ host: down })), {
      kind: "host-down",
      name: "shop",
    });
  });
}

Deno.test("serveAuthVerdict: writes only where no file exists and the workspace is up's own", () => {
  assertEquals(serveAuthVerdict({ kind: "no-file" }, true), {
    kind: "write-token",
  });
  const refused = { kind: "refuse", why: "none", detail: null } as const;
  assertEquals(serveAuthVerdict({ kind: "no-file" }, false), refused);
  for (const ours of [true, false]) {
    assertEquals(serveAuthVerdict({ kind: "no-mode" }, ours), refused);
    assertEquals(
      serveAuthVerdict({ kind: "mode", mode: "none" }, ours),
      refused,
    );
    for (const mode of ["token", "oauth"] as const) {
      assertEquals(serveAuthVerdict({ kind: "mode", mode }, ours), {
        kind: "keep",
        mode,
      });
    }
    assertEquals(
      serveAuthVerdict({ kind: "unreadable", reason: "bad yaml" }, ours),
      { kind: "refuse", why: "unreadable", detail: "bad yaml" },
    );
  }
});

Deno.test("localServeMark: refuses a name that is no workspace name", () => {
  assertThrows(() =>
    localServeMark({ name: "../x", folder: FOLDER, installedService: false })
  );
});

Deno.test("tokenNeedsRenewal: once less than a third of the lifetime is left", () => {
  const day = 86_400_000;
  const token = {
    createdAt: new Date(0).toISOString(),
    expiresAt: new Date(30 * day).toISOString(),
  };
  assertEquals(tokenNeedsRenewal(token, new Date(20 * day)), false);
  assertEquals(tokenNeedsRenewal(token, new Date(20 * day + 1)), true);
  assertEquals(tokenNeedsRenewal(token, new Date(31 * day)), true);
  assertEquals(
    tokenNeedsRenewal({ ...token, expiresAt: "soon" }, new Date(0)),
    true,
  );
});
