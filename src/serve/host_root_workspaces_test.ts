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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../domain/errors.ts";
import { HostRecord } from "../domain/serve/host_record.ts";
import {
  currentProcessStart,
  writeHostRecord,
} from "../infrastructure/persistence/host_record_file.ts";
import {
  hostRootWorkspaces,
  hostWorkspacePlacement,
  provisionEnv,
} from "./host_root_workspaces.ts";
import { hostWorkspaceStore } from "./host/workspace_registration.ts";

// paths only: nothing in these tests writes the registry
const STORE = () =>
  hostWorkspaceStore({ dataDir: "/host/data", configDir: "/host/config" });
const NEVER = () => {
  throw new Error("a serve that is not a host's root builds no registry store");
};
const PLACEMENT = () =>
  hostWorkspacePlacement({ dataDir: "/host/data", configDir: "/host/config" });

const ACCESS = () => ({
  mode: "none" as const,
  oauthProvider: null,
  allowedUsers: [],
  allowedCollectives: [],
  nameCache: {},
});

Deno.test("hostRootWorkspaces: a serve given neither flag is not a host's root", () => {
  assertEquals(hostRootWorkspaces({}, {}, ACCESS, NEVER, NEVER), undefined);
});

Deno.test("hostRootWorkspaces: the root's services work on the state folder, create in the workspace location and name each workspace under the host's address", () => {
  const root = hostRootWorkspaces(
    {
      dir: "/host/workspaces",
      address: "https://serve.example",
    },
    {},
    ACCESS,
    STORE,
    PLACEMENT,
  );
  assertEquals(root?.services.workspacesDir, "/host/workspaces");
  assertEquals(root?.services.workspaceStore.dataDir, "/host/data");
  assertEquals(
    root?.services.addressOf("edge-dns"),
    "https://serve.example/w/edge-dns",
  );
  assertEquals(root?.rootAccess(), ACCESS());
  assert(root?.services.placement !== undefined);
});

Deno.test("hostRootWorkspaces: one flag without the other refuses to start", () => {
  for (
    const flags of [
      { dir: "/host/workspaces" },
      { address: "https://serve.example" },
      { dir: "", address: "https://serve.example" },
    ]
  ) {
    assertThrows(
      () => hostRootWorkspaces(flags, {}, ACCESS, NEVER, NEVER),
      UserError,
      "together",
    );
  }
});

Deno.test("hostRootWorkspaces: the host console comes only with the root's two flags", () => {
  assertThrows(
    () => hostRootWorkspaces({ console: true }, {}, ACCESS, NEVER, NEVER),
    UserError,
    "--host-console",
  );
  assertEquals(
    hostRootWorkspaces({ console: false }, {}, ACCESS, NEVER, NEVER),
    undefined,
  );
});

Deno.test("hostRootWorkspaces: a root given the host console says so, and one without it does not", () => {
  const flags = { dir: "/host/workspaces", address: "https://serve.example" };
  assertEquals(
    hostRootWorkspaces(
      { ...flags, console: true },
      {},
      ACCESS,
      STORE,
      PLACEMENT,
    )?.console,
    true,
  );
  assertEquals(
    hostRootWorkspaces(flags, {}, ACCESS, STORE, PLACEMENT)?.console,
    false,
  );
});

Deno.test("hostRootWorkspaces: only a console root's summaries say who holds a workspace", () => {
  const flags = { dir: "/host/workspaces", address: "https://serve.example" };
  assertEquals(
    hostRootWorkspaces(
      { ...flags, console: true },
      {},
      ACCESS,
      STORE,
      PLACEMENT,
    )?.services.attachedStart,
    true,
  );
  assertEquals(
    hostRootWorkspaces(flags, {}, ACCESS, STORE, PLACEMENT)?.services
      .attachedStart,
    false,
  );
});

Deno.test("hostRootWorkspaces: the host console does not excuse one flag without the other", () => {
  assertThrows(
    () =>
      hostRootWorkspaces(
        { dir: "/host/workspaces", console: true },
        {},
        ACCESS,
        NEVER,
        NEVER,
      ),
    UserError,
    "together",
  );
});

Deno.test("provisionEnv: drops the repo and datastore names, in any case, and keeps the rest", () => {
  assertEquals(
    provisionEnv({
      SWAMP_REPO_DIR: "/operator/repo",
      swamp_datastore: "s3://bucket",
      SWAMP_HOME: "/pinned/home",
      PATH: "/usr/bin",
    }),
    { SWAMP_HOME: "/pinned/home", PATH: "/usr/bin" },
  );
});

Deno.test("hostRootWorkspaces: only a console root reads the host record", () => {
  const flags = { dir: "/host/workspaces", address: "https://serve.example" };
  assertEquals(
    hostRootWorkspaces(flags, {}, ACCESS, STORE, PLACEMENT)?.hostRecord,
    undefined,
  );
  assert(
    hostRootWorkspaces(
      { ...flags, console: true },
      {},
      ACCESS,
      STORE,
      PLACEMENT,
    )
      ?.hostRecord !== undefined,
  );
});

Deno.test("hostRootWorkspaces: a console root reads the record in its state folder", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = hostRootWorkspaces(
      { dir, address: "https://serve.example", console: true },
      {},
      ACCESS,
      STORE,
      PLACEMENT,
    );
    assertEquals(await root?.hostRecord?.(), { kind: "absent" });
    const processStart = currentProcessStart();
    await writeHostRecord(
      dir,
      HostRecord.starting({
        pid: Deno.pid,
        ...(processStart !== undefined ? { processStart } : {}),
        version: "20261217.0.0",
        capabilities: [],
        address: "https://serve.example",
        startedBy: "foreground",
      }).listening(),
    );
    const read = await root?.hostRecord?.();
    assert(read?.kind === "found");
    assertEquals(read.live, true);
    assertEquals(read.state, "listening");
    assertEquals(read.address, "https://serve.example");
    assertEquals("pid" in read, false);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("hostRootWorkspaces: only a console root reads its workspaces' logs", () => {
  const flags = { dir: "/host/workspaces", address: "https://serve.example" };
  assertEquals(
    hostRootWorkspaces(flags, {}, ACCESS, STORE, PLACEMENT)?.services.logs,
    undefined,
  );
  assert(
    hostRootWorkspaces(
      { ...flags, console: true },
      {},
      ACCESS,
      STORE,
      PLACEMENT,
    )?.services.logs !== undefined,
  );
});
