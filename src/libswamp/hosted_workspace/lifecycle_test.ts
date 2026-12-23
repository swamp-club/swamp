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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { UserError } from "../../domain/errors.ts";
import { assertErrors, collect } from "../testing.ts";
import { createHostedWorkspaceDeps, OPERATOR_WORKSPACE_CODE } from "./deps.ts";
import {
  hostedWorkspaceCreate,
  type HostedWorkspaceCreateEvent,
} from "./create.ts";
import {
  hostedWorkspaceDelete,
  type HostedWorkspaceDeleteEvent,
} from "./delete.ts";
import {
  ALICE,
  ctx,
  OAUTH_ACCESS,
  type TestHost,
  testHost,
} from "./hosted_workspace_test_helpers.ts";
import { hostedWorkspaceList } from "./list.ts";
import {
  hostedWorkspaceResume,
  type HostedWorkspaceResumeEvent,
} from "./resume.ts";
import {
  hostedWorkspaceSuspend,
  type HostedWorkspaceSuspendEvent,
} from "./suspend.ts";

async function wantedFile(
  dir: string,
  name: string,
): Promise<Record<string, unknown>> {
  return parseYaml(
    await Deno.readTextFile(join(dir, `${name}.wanted.yaml`)),
  ) as Record<string, unknown>;
}

Deno.test("hostedWorkspaceSuspend/Resume/Delete: each writes the wanted file with a new changedAt and keeps the creator", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  const seen: unknown[] = [(await wantedFile(host.dir, "edge-dns")).changedAt];
  for (
    const [run, wanted] of [
      [
        () => hostedWorkspaceSuspend(ctx, deps, { name: "edge-dns" }),
        "suspended",
      ],
      [() => hostedWorkspaceResume(ctx, deps, { name: "edge-dns" }), "active"],
      // resuming what is active is how a failed workspace starts again
      [() => hostedWorkspaceResume(ctx, deps, { name: "edge-dns" }), "active"],
      [() => hostedWorkspaceDelete(ctx, deps, { name: "edge-dns" }), "deleted"],
    ] as const
  ) {
    const events = await collect<
      | HostedWorkspaceSuspendEvent
      | HostedWorkspaceResumeEvent
      | HostedWorkspaceDeleteEvent
    >(run());
    const last = events[events.length - 1];
    assertEquals(last.kind, "completed");
    const file = await wantedFile(host.dir, "edge-dns");
    assertEquals(file.wanted, wanted);
    assertEquals(file.creator, "user:sub-alice");
    assertEquals(seen.includes(file.changedAt), false);
    seen.push(file.changedAt);
  }
});

async function registerOutside(
  host: { dir: string; store: TestHost["store"] },
  name: string,
): Promise<string> {
  const made = join(host.dir, "..", "projects", name);
  await Deno.mkdir(made, { recursive: true });
  await Deno.writeTextFile(join(made, ".swamp.yaml"), "");
  const folder = await Deno.realPath(made);
  await host.store.registry.update((registry) => {
    registry.register({
      name,
      path: folder,
      createdAt: "2026-11-17T10:00:00.000Z",
    });
  });
  return folder;
}

Deno.test("hostedWorkspaceSuspend/Resume: a root admin's resume and suspend of a registered repo name its folder", async () => {
  await using host = await testHost();
  const folder = await registerOutside(host, "outside");

  await collect(
    hostedWorkspaceResume(ctx, host.deps(), {
      name: "outside",
      rootAdmin: true,
    }),
  );
  assertEquals(await wantedFile(host.dir, "outside"), {
    wanted: "active",
    creator: null,
    changedAt: (await wantedFile(host.dir, "outside")).changedAt,
    folder,
  });
  await collect(
    hostedWorkspaceSuspend(ctx, host.deps(), {
      name: "outside",
      rootAdmin: true,
    }),
  );
  assertEquals((await wantedFile(host.dir, "outside")).wanted, "suspended");
  assertEquals((await wantedFile(host.dir, "outside")).folder, folder);
});

Deno.test("hostedWorkspaceSuspend/Resume/Delete: a registered repo refuses a caller who is not a root admin, and refuses delete to everyone, writing nothing", async () => {
  await using host = await testHost();
  await registerOutside(host, "outside");
  for (
    const events of [
      hostedWorkspaceResume(ctx, host.deps(), { name: "outside" }),
      hostedWorkspaceSuspend(ctx, host.deps(), {
        name: "outside",
        rootAdmin: false,
      }),
    ]
  ) {
    const error = await errorOf(events);
    assertEquals(error.code, OPERATOR_WORKSPACE_CODE);
    assert(error.message.includes("root's admins"), error.message);
  }
  const refused = await errorOf<HostedWorkspaceDeleteEvent>(
    hostedWorkspaceDelete(ctx, host.deps(), { name: "outside" }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assert(
    refused.message.includes("swamp workspace remove outside"),
    refused.message,
  );
  assert(!refused.message.includes(host.dir), "names no host path");
  assertEquals(await exists(join(host.dir, "outside.wanted.yaml")), false);
});

Deno.test("hostedWorkspaceResume: refuses a workspace being deleted, an unknown name and an unreadable wanted file", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await Deno.writeTextFile(
    join(host.dir, "going.wanted.yaml"),
    "wanted: deleted\n",
  );
  const deleting = await assertErrors<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, deps, { name: "going", rootAdmin: true }),
    "user_error",
  );
  assertEquals(deleting.message.includes("being deleted"), true);
  await assertErrors<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, deps, { name: "missing" }),
    "not_found",
  );
  await Deno.writeTextFile(join(host.dir, "broken.wanted.yaml"), "{");
  const unreadable = await assertErrors<HostedWorkspaceSuspendEvent>(
    hostedWorkspaceSuspend(ctx, deps, { name: "broken" }),
    "wanted_unreadable",
  );
  assertEquals(unreadable.message.includes(host.dir), false);
  assertEquals(
    await Deno.readTextFile(join(host.dir, "broken.wanted.yaml")),
    "{",
  );
});

Deno.test("createHostedWorkspaceDeps: a change that cannot get the lock says the workspace is busy and names no host path", async () => {
  await using host = await testHost();
  const deps = createHostedWorkspaceDeps({
    workspacesDir: host.dir,
    placement: host.deps().placement,
    provisioner: { provision: () => Promise.resolve() },
    addressOf: (name) => name,
    workspaceStore: host.store,
    lockWaitMs: 50,
  });
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const holding = deps.withLock("edge-dns", () => {
    entered.resolve();
    return held.promise;
  });
  // racing holding fails the test, rather than hanging it, if the holder cannot lock
  await Promise.race([entered.promise, holding]);
  try {
    const error = await assertRejects(
      () => deps.withLock("edge-dns", () => Promise.resolve()),
      UserError,
    );
    assertEquals(error.code, "busy");
    assertEquals(
      error.message,
      "Workspace edge-dns is busy with another change. Retry in a moment.",
    );
  } finally {
    held.resolve();
    await holding;
  }
});

Deno.test("hostedWorkspaceSuspend/Create: a file-system error becomes an error event that names no host path", async () => {
  await using host = await testHost();
  const denied = () =>
    Promise.reject(
      new Deno.errors.PermissionDenied(
        `Permission denied (os error 13): open '${host.dir}/edge-dns.wanted.yaml'`,
      ),
    );
  const deps = host.deps({
    repository: {
      findByName: denied,
      save: denied,
      remove: denied,
    },
  });
  for (
    const error of [
      await assertErrors<HostedWorkspaceSuspendEvent>(
        hostedWorkspaceSuspend(ctx, deps, { name: "edge-dns" }),
        "host_error",
      ),
      await assertErrors<HostedWorkspaceCreateEvent>(
        hostedWorkspaceCreate(ctx, deps, {
          name: "edge-dns",
          caller: ALICE,
          access: OAUTH_ACCESS,
        }),
        "host_error",
      ),
    ]
  ) {
    assertEquals(
      error.message,
      "The host could not complete the request. The host's log has the details.",
    );
    assert(error.cause instanceof Deno.errors.PermissionDenied);
  }
});

async function errorOf<E extends { kind: string }>(
  events: AsyncIterable<E>,
): Promise<{ code: string; message: string }> {
  for (const event of await collect(events)) {
    if (event.kind === "error") {
      return (event as unknown as { error: { code: string; message: string } })
        .error;
    }
  }
  throw new Error("expected an error event");
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test("hostedWorkspaceSuspend/Resume/Delete: while the registry cannot be read, a name the host cannot place gets the operator's rules", async () => {
  await using host = await testHost();
  const folder = await registerOutside(host, "personal");
  await collect(
    hostedWorkspaceSuspend(ctx, host.deps(), {
      name: "personal",
      rootAdmin: true,
    }),
  );
  await Deno.writeTextFile(
    join(host.dir, "..", "config", "workspaces.json"),
    "{not json",
  );

  const refused = await errorOf<HostedWorkspaceDeleteEvent>(
    hostedWorkspaceDelete(ctx, host.deps(), { name: "personal" }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assert(refused.message.includes("registry"), refused.message);
  const resume = await errorOf<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, host.deps(), { name: "personal" }),
  );
  assertEquals(resume.code, OPERATOR_WORKSPACE_CODE);
  assertEquals((await wantedFile(host.dir, "personal")).wanted, "suspended");

  await collect(
    hostedWorkspaceResume(ctx, host.deps(), {
      name: "personal",
      rootAdmin: true,
    }),
  );
  assertEquals(await wantedFile(host.dir, "personal"), {
    wanted: "active",
    creator: null,
    changedAt: (await wantedFile(host.dir, "personal")).changedAt,
    folder,
  });
});

Deno.test("hostedWorkspaceResume: a root admin resumes a registered repo whose wanted file says deleted", async () => {
  await using host = await testHost();
  const folder = await registerOutside(host, "personal");
  await Deno.writeTextFile(
    join(host.dir, "personal.wanted.yaml"),
    `wanted: deleted\nfolder: ${folder}\n`,
  );
  await collect(
    hostedWorkspaceResume(ctx, host.deps(), {
      name: "personal",
      rootAdmin: true,
    }),
  );
  assertEquals((await wantedFile(host.dir, "personal")).wanted, "active");
});

Deno.test("hostedWorkspaceSuspend/Resume/Delete: a name with no entry whose wanted file names a folder gets the operator's rules", async () => {
  await using host = await testHost();
  const folder = await registerOutside(host, "personal");
  await collect(
    hostedWorkspaceSuspend(ctx, host.deps(), {
      name: "personal",
      rootAdmin: true,
    }),
  );
  await Deno.remove(join(host.dir, "..", "config", "workspaces.json"));
  const resume = await errorOf<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, host.deps(), { name: "personal" }),
  );
  assertEquals(resume.code, OPERATOR_WORKSPACE_CODE);
  const refused = await errorOf<HostedWorkspaceDeleteEvent>(
    hostedWorkspaceDelete(ctx, host.deps(), { name: "personal" }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assertEquals((await wantedFile(host.dir, "personal")).wanted, "suspended");
  assertEquals((await wantedFile(host.dir, "personal")).folder, folder);
});

Deno.test("hostedWorkspaceResume: a name with nothing is not found, whatever the registry", async () => {
  await using host = await testHost();
  await Deno.mkdir(join(host.dir, "..", "config"), { recursive: true });
  await Deno.writeTextFile(
    join(host.dir, "..", "config", "workspaces.json"),
    "{not json",
  );
  await assertErrors<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, host.deps(), { name: "nothing" }),
    "not_found",
  );
});

Deno.test("hostedWorkspaceDelete: while the registry cannot be read, no workspace is deleted, the host's own included", async () => {
  await using host = await testHost();
  await collect(hostedWorkspaceCreate(ctx, host.deps(), {
    name: "delta",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  await Deno.writeTextFile(
    join(host.dir, "..", "config", "workspaces.json"),
    "{not json",
  );
  const refused = await errorOf<HostedWorkspaceDeleteEvent>(
    hostedWorkspaceDelete(ctx, host.deps(), { name: "delta" }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assert(refused.message.includes("registry"), refused.message);
  assertEquals((await wantedFile(host.dir, "delta")).wanted, "suspended");
});

Deno.test("hostedWorkspaceSuspend/Resume: a root admin resumes and suspends a registered repo, naming its folder, and a grant holder is refused", async () => {
  await using host = await testHost();
  const deps = host.deps();
  const folder = await registerOutside(host, "outside");
  const refused = await errorOf<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, deps, { name: "outside" }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assertEquals(await exists(join(host.dir, "outside.wanted.yaml")), false);

  await collect(
    hostedWorkspaceResume(ctx, deps, { name: "outside", rootAdmin: true }),
  );
  assertEquals((await wantedFile(host.dir, "outside")).wanted, "active");
  assertEquals((await wantedFile(host.dir, "outside")).folder, folder);
  await collect(
    hostedWorkspaceSuspend(ctx, deps, { name: "outside", rootAdmin: true }),
  );
  assertEquals((await wantedFile(host.dir, "outside")).wanted, "suspended");
});

Deno.test("hostedWorkspaceSuspend/Resume/Delete: a wanted file a create wrote for another repo at the same folder makes it the operator's, and a root admin's resume drops its creator and repoId", async () => {
  await using host = await testHost();
  const deps = host.deps();
  const folder = await registerOutside(host, "reused");
  await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: repo-new\n");
  await Deno.writeTextFile(
    join(host.dir, "reused.wanted.yaml"),
    `wanted: suspended\ncreator: alice\nfolder: ${folder}\nrepoId: repo-old\n`,
  );
  const resume = await errorOf<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, deps, { name: "reused" }),
  );
  assertEquals(resume.code, OPERATOR_WORKSPACE_CODE);
  const deleted = await errorOf<HostedWorkspaceDeleteEvent>(
    hostedWorkspaceDelete(ctx, deps, { name: "reused" }),
  );
  assertEquals(deleted.code, OPERATOR_WORKSPACE_CODE);
  assertEquals((await wantedFile(host.dir, "reused")).wanted, "suspended");

  await collect(
    hostedWorkspaceResume(ctx, deps, { name: "reused", rootAdmin: true }),
  );
  assertEquals(await wantedFile(host.dir, "reused"), {
    wanted: "active",
    creator: null,
    changedAt: (await wantedFile(host.dir, "reused")).changedAt,
    folder,
  });
  assertEquals(await exists(join(folder, ".swamp.yaml")), true);
});

Deno.test("hostedWorkspaceSuspend/Resume: a stray wanted file with no folder is the operator's, never opened to a grant holder", async () => {
  await using host = await testHost();
  const deps = host.deps();
  await Deno.writeTextFile(
    join(host.dir, "stray.wanted.yaml"),
    "wanted: suspended\n",
  );
  const refused = await errorOf<HostedWorkspaceResumeEvent>(
    hostedWorkspaceResume(ctx, deps, { name: "stray", rootAdmin: false }),
  );
  assertEquals(refused.code, OPERATOR_WORKSPACE_CODE);
  assertEquals((await wantedFile(host.dir, "stray")).wanted, "suspended");
});

interface ActionScenario {
  readonly label: string;
  readonly name: string;
  readonly setUp: (host: TestHost) => Promise<void>;
}

const corruptRegistry = (host: TestHost) =>
  Deno.writeTextFile(
    join(host.dir, "..", "config", "workspaces.json"),
    "{not json",
  );

const createdHere = (host: TestHost, name: string) =>
  collect(hostedWorkspaceCreate(ctx, host.deps(), {
    name,
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));

const ACTION_SCENARIOS: readonly ActionScenario[] = [
  {
    label: "created here",
    name: "edge-dns",
    setUp: async (host) => {
      await createdHere(host, "edge-dns");
    },
  },
  {
    label: "registered repo",
    name: "outside",
    setUp: async (host) => {
      await registerOutside(host, "outside");
    },
  },
  {
    label: "registered repo whose wanted file says deleted",
    name: "outside",
    setUp: async (host) => {
      const folder = await registerOutside(host, "outside");
      await Deno.writeTextFile(
        join(host.dir, "outside.wanted.yaml"),
        `wanted: deleted\nfolder: ${folder}\n`,
      );
    },
  },
  {
    label: "created here and being deleted",
    name: "going",
    setUp: async (host) => {
      await createdHere(host, "going");
      await collect(hostedWorkspaceDelete(ctx, host.deps(), { name: "going" }));
    },
  },
  {
    label: "created here with an unreadable wanted file",
    name: "broken",
    setUp: async (host) => {
      await createdHere(host, "broken");
      await Deno.writeTextFile(join(host.dir, "broken.wanted.yaml"), "{");
    },
  },
  {
    label: "created here while the registry cannot be read",
    name: "delta",
    setUp: async (host) => {
      await createdHere(host, "delta");
      await corruptRegistry(host);
    },
  },
  {
    label: "registered repo while the registry cannot be read",
    name: "personal",
    setUp: async (host) => {
      await registerOutside(host, "personal");
      await collect(
        hostedWorkspaceSuspend(ctx, host.deps(), {
          name: "personal",
          rootAdmin: true,
        }),
      );
      await corruptRegistry(host);
    },
  },
];

const ACTIONS = ["suspend", "resume", "delete"] as const;

async function allowedListed(
  host: TestHost,
  name: string,
  caller: {
    rootAdmin: boolean;
    adminOn: (name: string) => boolean;
    mayApprove: (name: string) => boolean;
  },
) {
  const events = await collect(
    hostedWorkspaceList(ctx, host.deps({ attachedStart: true }), { caller }),
  );
  const last = events.at(-1);
  assert(last?.kind === "completed");
  return last.data.workspaces.find((w) => w.name === name)?.allowed;
}

async function requestSucceeds(
  host: TestHost,
  action: typeof ACTIONS[number],
  name: string,
  rootAdmin: boolean,
): Promise<boolean> {
  const deps = host.deps({ attachedStart: true });
  const events = action === "suspend"
    ? await collect(hostedWorkspaceSuspend(ctx, deps, { name, rootAdmin }))
    : action === "resume"
    ? await collect(hostedWorkspaceResume(ctx, deps, { name, rootAdmin }))
    : await collect(hostedWorkspaceDelete(ctx, deps, { name }));
  return events.at(-1)?.kind === "completed";
}

Deno.test("hostedWorkspaceList: a gated root's allowed is what each request would do for the caller", async () => {
  const seen = new Map<string, Set<boolean>>();
  for (const scenario of ACTION_SCENARIOS) {
    for (const rootAdmin of [true, false]) {
      let allowed;
      {
        await using host = await testHost();
        await scenario.setUp(host);
        allowed = await allowedListed(host, scenario.name, {
          rootAdmin,
          adminOn: () => true,
          mayApprove: () => true,
        });
      }
      assert(allowed !== undefined, `${scenario.label}: no allowed`);
      for (const action of ACTIONS) {
        await using host = await testHost();
        await scenario.setUp(host);
        const did = await requestSucceeds(
          host,
          action,
          scenario.name,
          rootAdmin,
        );
        assertEquals(
          allowed[action],
          did,
          `${scenario.label}, ${action}, rootAdmin ${rootAdmin}`,
        );
        seen.set(action, (seen.get(action) ?? new Set()).add(did));
      }
    }
  }
  for (const action of ACTIONS) {
    assertEquals(seen.get(action)?.size, 2, `${action} is never both`);
  }
});

Deno.test("hostedWorkspaceList: allowed is false without admin on the workspace, and only a gated root with a caller sends it", async () => {
  await using host = await testHost();
  await createdHere(host, "edge-dns");
  assertEquals(
    await allowedListed(host, "edge-dns", {
      rootAdmin: true,
      adminOn: (name) => name !== "edge-dns",
      mayApprove: () => false,
    }),
    { suspend: false, resume: false, delete: false, approve: false },
  );
  const caller = {
    rootAdmin: true,
    adminOn: () => true,
    mayApprove: () => true,
  };
  for (
    const events of [
      await collect(hostedWorkspaceList(ctx, host.deps(), { caller })),
      await collect(
        hostedWorkspaceList(ctx, host.deps({ attachedStart: true })),
      ),
    ]
  ) {
    const last = events.at(-1);
    assert(last?.kind === "completed");
    for (const summary of last.data.workspaces) {
      assert(!("allowed" in summary), "allowed is sent");
    }
  }
});
