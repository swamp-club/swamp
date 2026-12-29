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

import { join } from "@std/path";
import { assert, assertEquals } from "@std/assert";
import {
  HostedWorkspace,
  type HostedWorkspaceStart,
  type HostedWorkspaceWanted,
} from "../../domain/serve/hosted_workspace.ts";
import {
  type HostedWorkspaceHeldBy,
  NO_OWNER_REASON,
} from "../../domain/serve/workspace_held_by.ts";
import type { ObservedServeState } from "../../domain/serve/managed_serve.ts";
import {
  removeHostedWorkspaceStatus,
  writeHostedWorkspaceFacts,
  writeHostedWorkspaceRepo,
  writeHostedWorkspaceRetry,
  writeHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import {
  statusFileName,
  wantedFileName,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import { assertCompletes, assertErrors, collect } from "../testing.ts";
import { hostedWorkspaceCreate } from "./create.ts";
import { hostedWorkspaceGet, type HostedWorkspaceGetEvent } from "./get.ts";
import {
  ALICE,
  ctx,
  OAUTH_ACCESS,
  testHost,
} from "./hosted_workspace_test_helpers.ts";

Deno.test("hostedWorkspaceGet: reports the state and restarts, and describes the host's reason without repeating it", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  const raw = "error: cannot open /srv/workspaces/edge-dns/secret.yaml";
  const cases: Array<{
    state: ObservedServeState;
    wanted: HostedWorkspaceWanted;
    reason: string | null;
    shown: string | null;
  }> = [
    {
      state: "failed",
      wanted: "active",
      reason: raw,
      shown:
        "Its serve kept exiting, so the host stopped restarting it. Resume it to try again; run swamp serve host status on the host's machine for the details.",
    },
    {
      state: "backoff",
      wanted: "active",
      reason: raw,
      shown: "Its serve exited, and the host starts it again shortly.",
    },
    {
      state: "stopped",
      wanted: "deleted",
      reason: raw,
      shown:
        "Removing it failed, and the host tries again at every rescan; run swamp serve host status on the host's machine for the details.",
    },
    {
      state: "starting",
      wanted: "active",
      reason: raw,
      shown:
        "The host reported a problem with it; run swamp serve host status on the host's machine for the details.",
    },
    { state: "ready", wanted: "active", reason: null, shown: null },
  ];
  for (const { state, wanted, reason, shown } of cases) {
    await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
      state,
      wanted,
      restarts: 5,
      reason,
      updatedAt: "2026-11-17T10:00:00.000Z",
    });
    await assertCompletes<HostedWorkspaceGetEvent>(
      hostedWorkspaceGet(ctx, deps, { name: "edge-dns" }),
      {
        kind: "completed",
        data: {
          name: "edge-dns",
          address: "https://host.example/w/edge-dns",
          wanted: "suspended",
          state,
          restarts: 5,
          reason: shown,
          owner: "host",
        },
      },
    );
  }
});

Deno.test("hostedWorkspaceGet: a name with neither a folder nor a wanted file is not found", async () => {
  await using host = await testHost();
  const error = await assertErrors<HostedWorkspaceGetEvent>(
    hostedWorkspaceGet(ctx, host.deps(), { name: "edge-dns" }),
    "not_found",
  );
  assertEquals(error.message, "No hosted workspace named edge-dns.");
  await assertErrors<HostedWorkspaceGetEvent>(
    hostedWorkspaceGet(ctx, host.deps(), { name: "../x" }),
    "user_error",
  );
});

Deno.test("hostedWorkspaceGet: a repo no request created is the operator's own, stopped until resumed", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({
      name: "outside",
      path: outside,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  await assertCompletes<HostedWorkspaceGetEvent>(
    hostedWorkspaceGet(ctx, host.deps(), { name: "outside" }),
    {
      kind: "completed",
      data: {
        name: "outside",
        address: "https://host.example/w/outside",
        wanted: "suspended",
        state: null,
        restarts: null,
        reason: null,
        owner: "operator",
      },
    },
  );
});

Deno.test("hostedWorkspaceGet: the root's repo is never one of the workspaces, though registered", async () => {
  await using host = await testHost();
  const root = join(host.dir, "..", "root");
  await Deno.mkdir(root);
  await Deno.writeTextFile(join(root, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({
      name: "main",
      path: root,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  await assertErrors<HostedWorkspaceGetEvent>(
    hostedWorkspaceGet(ctx, host.deps({ rootRepo: root }), { name: "main" }),
    "not_found",
  );
});

const CHANGED_AT = "2026-11-17T09:00:00.000Z";
const OBSERVED_AT = "2026-11-17T10:00:00.000Z";

async function getData(
  deps: Parameters<typeof hostedWorkspaceGet>[1],
  name: string,
  rootAdmin?: boolean,
): Promise<Record<string, unknown>> {
  const events = await collect(
    hostedWorkspaceGet(ctx, deps, { name, rootAdmin }),
  );
  const last = events.at(-1);
  assert(last?.kind === "completed");
  return { ...last.data };
}

Deno.test("hostedWorkspaceGet: a gated root says who holds the workspace, from its wanted and status files", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  const cases: Array<{
    start: HostedWorkspaceStart | null;
    wanted: HostedWorkspaceWanted;
    /** undefined writes no status file */
    reason: string | null | undefined;
    heldBy: HostedWorkspaceHeldBy;
  }> = [
    { start: null, wanted: "active", reason: null, heldBy: "background" },
    {
      start: "attached",
      wanted: "active",
      reason: undefined,
      heldBy: "not_running",
    },
    {
      start: "attached",
      wanted: "suspended",
      reason: NO_OWNER_REASON,
      heldBy: "stopped_by_terminal",
    },
    {
      start: "attached",
      wanted: "active",
      reason: NO_OWNER_REASON,
      heldBy: "terminal_closed",
    },
    { start: "attached", wanted: "active", reason: null, heldBy: "terminal" },
    { start: null, wanted: "suspended", reason: null, heldBy: "not_running" },
    { start: null, wanted: "deleted", reason: null, heldBy: "not_running" },
    {
      start: "attached",
      wanted: "deleted",
      reason: null,
      heldBy: "not_running",
    },
  ];
  for (const { start, wanted, reason, heldBy } of cases) {
    await deps.repository.save(HostedWorkspace.fromRecord({
      name: "edge-dns",
      creator: ALICE.principal,
      wanted,
      changedAt: CHANGED_AT,
      start,
    }));
    if (reason === undefined) {
      await removeHostedWorkspaceStatus(host.dir, "edge-dns");
    } else {
      await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
        state: "stopped",
        wanted: "suspended",
        restarts: 0,
        reason,
        updatedAt: OBSERVED_AT,
      });
    }
    const data = await getData(deps, "edge-dns");
    assertEquals(
      {
        start: data.start,
        heldBy: data.heldBy,
        changedAt: data.changedAt,
        observedAt: data.observedAt,
      },
      {
        start,
        heldBy,
        changedAt: CHANGED_AT,
        observedAt: reason === undefined ? null : OBSERVED_AT,
      },
    );
  }
});

Deno.test("hostedWorkspaceGet: a status of no owner is described as a closed terminal", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
    state: "stopped",
    wanted: "suspended",
    restarts: 0,
    reason: NO_OWNER_REASON,
    updatedAt: "2026-11-17T10:00:00.000Z",
  });
  const data = await getData(deps, "edge-dns");
  assertEquals(data.reason, "Its terminal closed, so the host stopped it.");
});

Deno.test("hostedWorkspaceGet: a failed workspace whose reason became no owner is described as one that kept exiting", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await deps.repository.save(HostedWorkspace.fromRecord({
    name: "edge-dns",
    creator: ALICE.principal,
    wanted: "active",
    changedAt: CHANGED_AT,
    start: "attached",
  }));
  await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
    state: "failed",
    wanted: "active",
    restarts: 5,
    reason: NO_OWNER_REASON,
    updatedAt: "2026-11-17T10:00:00.000Z",
  });
  const data = await getData(deps, "edge-dns");
  assertEquals(
    data.reason,
    "Its serve kept exiting, so the host stopped restarting it. Resume it to try again; run swamp serve host status on the host's machine for the details.",
  );
  assertEquals(data.heldBy, "terminal_closed");
});

Deno.test("hostedWorkspaceGet: a gated root sends a null holder for a file it cannot read", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await deps.repository.save(HostedWorkspace.fromRecord({
    name: "edge-dns",
    creator: ALICE.principal,
    wanted: "active",
    changedAt: CHANGED_AT,
    start: "attached",
  }));
  await Deno.writeTextFile(join(host.dir, statusFileName("edge-dns")), "[");
  const unreadableStatus = await getData(deps, "edge-dns");
  assertEquals(
    {
      start: unreadableStatus.start,
      heldBy: unreadableStatus.heldBy,
      changedAt: unreadableStatus.changedAt,
      observedAt: unreadableStatus.observedAt,
    },
    {
      start: "attached",
      heldBy: null,
      changedAt: CHANGED_AT,
      observedAt: null,
    },
  );

  await Deno.writeTextFile(join(host.dir, wantedFileName("edge-dns")), "[");
  const unreadableWanted = await getData(deps, "edge-dns");
  assertEquals(
    {
      start: unreadableWanted.start,
      heldBy: unreadableWanted.heldBy,
      changedAt: unreadableWanted.changedAt,
      observedAt: unreadableWanted.observedAt,
    },
    { start: null, heldBy: null, changedAt: null, observedAt: null },
  );
});

Deno.test("hostedWorkspaceGet: an ungated root sends no start, holder, change time, creator or fact, even to a root admin", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await deps.repository.save(HostedWorkspace.fromRecord({
    name: "edge-dns",
    creator: ALICE.principal,
    wanted: "active",
    changedAt: CHANGED_AT,
    start: "attached",
  }));
  const data = await getData(deps, "edge-dns", true);
  for (
    const key of [
      "start",
      "heldBy",
      "changedAt",
      "observedAt",
      "retryAt",
      "creator",
      "authMode",
      "upSince",
      "lastExit",
      "refusal",
      "registeredAt",
      "folder",
      "repo",
    ]
  ) {
    assert(!(key in data), `${key} is sent`);
  }
});

Deno.test("hostedWorkspaceGet: a gated root sends when the host tries a backoff again, and null once it has moved on", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  assertEquals((await getData(deps, "edge-dns")).retryAt, null);
  const backoff = {
    state: "backoff",
    wanted: "active",
    restarts: 1,
    reason: "exited with code 1",
    updatedAt: "2026-11-17T10:00:00.000Z",
  } as const;
  const retryAt = "2026-11-17T10:00:08.000Z";
  await writeHostedWorkspaceRetry(host.dir, "edge-dns", {
    retryAt,
    updatedAt: backoff.updatedAt,
  });
  await writeHostedWorkspaceStatus(host.dir, "edge-dns", backoff);
  assertEquals((await getData(deps, "edge-dns")).retryAt, retryAt);
  assert(!("retryAt" in await getData(host.deps(), "edge-dns")));

  await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
    ...backoff,
    state: "starting",
    reason: null,
    updatedAt: "2026-11-17T10:00:08.500Z",
  });
  assertEquals((await getData(deps, "edge-dns")).retryAt, null);
});

Deno.test("hostedWorkspaceGet: a gated root says a registered repo with no wanted file is not running", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({
      name: "outside",
      path: outside,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  const data = await getData(host.deps({ attachedStart: true }), "outside");
  assertEquals(
    { start: data.start, heldBy: data.heldBy, changedAt: data.changedAt },
    { start: null, heldBy: "not_running", changedAt: null },
  );
  assertEquals(data.wanted, "suspended");
});

Deno.test("hostedWorkspaceGet: a gated root names who created a workspace created here", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  const data = await getData(deps, "edge-dns");
  assertEquals({ owner: data.owner, creator: data.creator }, {
    owner: "host",
    creator: ALICE.principal,
  });
});

Deno.test("hostedWorkspaceGet: a gated root names no creator for the operator's own repo", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({
      name: "outside",
      path: outside,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  const data = await getData(host.deps({ attachedStart: true }), "outside");
  assertEquals({ owner: data.owner, creator: data.creator }, {
    owner: "operator",
    creator: null,
  });
});

Deno.test("hostedWorkspaceGet: a gated root names no creator when the wanted file cannot be read", async () => {
  await using host = await testHost();
  const deps = host.deps({ attachedStart: true });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await Deno.writeTextFile(join(host.dir, wantedFileName("edge-dns")), "[");
  const data = await getData(deps, "edge-dns");
  assertEquals(data.creator, null);
});

Deno.test("hostedWorkspaceGet: a gated root sends the host's facts, and the folder to a root admin alone", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  const createdAt = "2026-11-17T10:00:00.000Z";
  await host.store.registry.update((registry) => {
    registry.register({ name: "outside", path: outside, createdAt });
  });
  const deps = host.deps({ attachedStart: true });
  const factsOf = (data: Record<string, unknown>) => ({
    authMode: data.authMode,
    upSince: data.upSince,
    lastExit: data.lastExit,
    refusal: data.refusal,
    registeredAt: data.registeredAt,
  });
  assertEquals(factsOf(await getData(deps, "outside")), {
    authMode: null,
    upSince: null,
    lastExit: null,
    refusal: null,
    registeredAt: createdAt,
  });
  const updatedAt = "2026-11-17T11:00:00.000Z";
  const facts = {
    authMode: "none",
    upSince: null,
    lastExit: { code: 0, at: "2026-11-17T10:59:59.000Z" },
    refusal: "auth_none",
  } as const;
  await writeHostedWorkspaceFacts(host.dir, "outside", updatedAt, facts);
  await writeHostedWorkspaceStatus(host.dir, "outside", {
    state: "stopped",
    wanted: "suspended",
    restarts: 0,
    reason: "set auth.mode, or edit /etc/swamp/host.yaml",
    updatedAt,
  });
  const data = await getData(deps, "outside");
  assertEquals(factsOf(data), { ...facts, registeredAt: createdAt });
  const real = await Deno.realPath(outside);
  assert(!("folder" in data), "folder is sent");
  assert(!JSON.stringify(data).includes("host.yaml"));
  assertEquals((await getData(deps, "outside", true)).folder, real);
});

Deno.test("hostedWorkspaceGet: a registry time that is not one is not repeated", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({ name: "outside", path: outside, createdAt: "t" });
  });
  const data = await getData(host.deps({ attachedStart: true }), "outside");
  assertEquals(data.registeredAt, null);
});

Deno.test("hostedWorkspaceGet: a gated root sends how the repo is set up with no status file needed, never the folder it was written for, and null once the name has another folder", async () => {
  await using host = await testHost();
  const outside = join(host.dir, "..", "projects", "outside");
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(outside, ".swamp.yaml"), "");
  await host.store.registry.update((registry) => {
    registry.register({
      name: "outside",
      path: outside,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  const deps = host.deps({ attachedStart: true });
  assertEquals((await getData(deps, "outside")).repo, null);
  const facts = {
    deploymentMode: "local",
    datastoreKind: "filesystem",
    datastoreFormat: "v2",
    vaultKinds: ["local_encryption"],
    extensions: [{ name: "@swamp/git", version: "2026.10.23.1" }],
    extensionsTotal: 1,
  };
  const reportedAt = "2026-11-17T11:00:00.000Z";
  const folder = await Deno.realPath(outside);
  const report = { facts: HostedRepoFacts.parse(facts)!, reportedAt };
  await writeHostedWorkspaceRepo(host.dir, "outside", folder, report);
  const data = await getData(deps, "outside");
  assertEquals(data.repo, { ...facts, reportedAt });
  assert(!JSON.stringify(data).includes(folder));

  await writeHostedWorkspaceRepo(host.dir, "outside", "/elsewhere", report);
  assertEquals((await getData(deps, "outside")).repo, null);
});
