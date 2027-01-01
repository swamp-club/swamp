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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import type { HostRecordView } from "./attached_start.ts";
import { HostedWorkspace } from "./hosted_workspace.ts";
import {
  datastoreServedRefusal,
  datastoreSignInHint,
  localDatastoreRefusal,
  localHostLasts,
  type LocalServeFacts,
  localServeHealth,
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

const HEALTHY: LocalServeFacts = {
  name: "shop",
  wantedActive: true,
  hostLive: true,
  state: "ready",
  stateReason: null,
  listening: { enabled: true, looked: true, types: ["@shop/order"] },
  unreachable: null,
  declaredTypes: ["@shop/order"],
  triggerProblems: [],
  signIn: {
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-31T00:00:00.000Z",
  },
  datastoreServe: null,
  datastoreUnreadable: null,
  signInHint: null,
};
const ANN = {
  holder: "ann@laptop-1",
  pid: 4121,
  onThisComputer: false,
  address: null,
};
const LISTENING = HEALTHY.listening!;

for (
  const [what, over, kind] of [
    ["everything in order", {}, "healthy"],
    ["no lifecycle with triggers", {
      declaredTypes: [],
      listening: { ...LISTENING, types: [] },
    }, "healthy"],
    ["a sign-in of the user's own", { signIn: null }, "healthy"],
    ["not served", { name: null }, "stopped"],
    ["suspended", { wantedActive: false }, "stopped"],
    ["a dead host whose files say ready", { hostLive: false }, "unhealthy"],
    ["no status yet", { state: null }, "starting"],
    ["a serve in backoff", { state: "backoff" }, "unhealthy"],
    ["a serve that leads its own datastore", {
      datastoreServe: { ...ANN, onThisComputer: true },
    }, "healthy"],
    ["a serve whose datastore another computer took", {
      datastoreServe: ANN,
    }, "unhealthy"],
    ["a start that another computer's serve keeps waiting", {
      state: "starting",
      datastoreServe: ANN,
    }, "unhealthy"],
    ["a serve whose datastore this shell cannot read", {
      datastoreUnreadable: "no access",
    }, "unhealthy"],
    ["a serve that does not answer", { listening: null }, "unhealthy"],
    ["triggers turned off", {
      listening: { ...LISTENING, enabled: false },
    }, "unhealthy"],
    ["no look yet", {
      listening: { enabled: true, looked: false, types: [] },
    }, "starting"],
    ["a type the serve does not know", {
      declaredTypes: ["@shop/order", "@shop/refund"],
    }, "unhealthy"],
    ["a trigger that would be refused", {
      triggerProblems: ["no grant"],
    }, "unhealthy"],
    ["a problem found before the first look", {
      listening: { enabled: true, looked: false, types: [] },
      triggerProblems: ["no grant"],
    }, "unhealthy"],
  ] as [string, Partial<LocalServeFacts>, string][]
) {
  Deno.test(`localServeHealth: ${what} is ${kind}`, () => {
    assertEquals(
      localServeHealth({ ...HEALTHY, ...over }, new Date("2026-01-10")).kind,
      kind,
    );
  });
}

Deno.test("localServeHealth: an ended sign-in is not healthy", () => {
  assertEquals(
    localServeHealth(HEALTHY, new Date("2026-02-01")).kind,
    "unhealthy",
  );
});

Deno.test("localDatastoreRefusal: refuses only a shared datastore in format 2, and names its setting", () => {
  const own = { type: "filesystem", path: "/repos/shop/.swamp", shared: false };
  for (const format of [2, 3] as const) {
    assertEquals(localDatastoreRefusal({ ...own, format }), null);
  }
  for (
    const [datastore, setting] of [
      [
        { type: "filesystem", path: "/mnt/team", shared: true },
        "path: /mnt/team",
      ],
      [
        { type: "@swamp/s3-datastore", path: null, shared: true },
        "type: @swamp/s3-datastore",
      ],
    ] as const
  ) {
    const refusal = localDatastoreRefusal({ ...datastore, format: 2 })!;
    assertStringIncludes(refusal, setting);
    assertStringIncludes(refusal, "swamp datastore migrate-v3");
    assertEquals(localDatastoreRefusal({ ...datastore, format: 3 }), null);
  }
});

Deno.test("localHostLasts: speaks only of a host whose starter is certain", () => {
  const lasts = (
    startedBy: "daemon" | "detached" | "foreground",
    installedService: boolean,
    lingering: boolean | null = null,
  ) =>
    localHostLasts({
      record: {
        kind: "found",
        liveness: "live",
        record: { startedBy },
      } as unknown as HostRecordView,
      installedService,
      lingering,
    });
  assertEquals(lasts("daemon", true, true), "survives-restart");
  assertEquals(lasts("daemon", true, null), "survives-restart");
  assertEquals(lasts("daemon", true, false), "while-signed-in");
  assertEquals(lasts("detached", false, false), "until-restart");
  // a service the user installed, a terminal's host, and one that up's own service may replace
  assertEquals(lasts("daemon", false, false), null);
  assertEquals(lasts("foreground", false), null);
  assertEquals(lasts("foreground", true), null);
  assertEquals(lasts("detached", true), null);
  const dead = {
    kind: "found",
    liveness: "stale",
    record: { startedBy: "daemon" },
  } as unknown as HostRecordView;
  for (const record of [{ kind: "absent" } as const, dead]) {
    assertEquals(
      localHostLasts({ record, installedService: true, lingering: false }),
      null,
    );
  }
});

Deno.test("localServeHealth: a serve that is down names who leads the datastore, or how to give it a sign-in", () => {
  const reasons = (over: Partial<LocalServeFacts>) => {
    const health = localServeHealth({
      ...HEALTHY,
      state: "backoff",
      stateReason: "no credentials",
      signInHint: "see serve.env",
      ...over,
    }, new Date("2026-01-10"));
    return health.kind === "unhealthy" ? health.reasons.join("\n") : "";
  };
  assertStringIncludes(reasons({}), "no credentials\nsee serve.env");
  for (const onThisComputer of [true, false]) {
    const waiting = reasons({ datastoreServe: { ...ANN, onThisComputer } });
    assertStringIncludes(waiting, "waiting: ann@laptop-1 (pid 4121)");
    // the sign-in is not what is wrong
    assertEquals(waiting.includes("serve.env"), false);
  }
});

Deno.test("datastoreServedRefusal: names the holder, and an address only when it is known", () => {
  const remote = datastoreServedRefusal(ANN, "swamp serve local up");
  assertStringIncludes(remote, "ann@laptop-1, pid 4121");
  assertStringIncludes(remote, "--server <address>");
  assertStringIncludes(remote, "half a minute");
  // anyone who can write the datastore can name themselves
  const odd = datastoreServedRefusal(
    { ...ANN, holder: "ann\u001b[2J\nPASS" },
    "swamp serve local up",
  );
  assertEquals(odd.includes("\u001b"), false);
  assertEquals(odd.split("\n").length, remote.split("\n").length);
  const own = datastoreServedRefusal({
    ...ANN,
    onThisComputer: true,
    address: "http://127.0.0.1:8080/w/shop",
  }, "swamp serve local up");
  assertStringIncludes(own, "--server http://127.0.0.1:8080/w/shop");
  assertEquals(own.includes("half a minute"), false);
});

Deno.test("datastoreSignInHint: names the repo's own file, and nothing for a folder", () => {
  const hint = datastoreSignInHint({ path: null }, "/repos/shop")!;
  assertStringIncludes(hint, "/repos/shop/.swamp/serve.env");
  assertStringIncludes(hint, "AWS_PROFILE");
  assertEquals(datastoreSignInHint({ path: "/mnt/team" }, "/repos/shop"), null);
});
